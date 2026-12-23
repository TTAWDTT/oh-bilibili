use super::*;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::sync::Notify;

const AUDIO: &[u8] = include_bytes!("../../tests/fixtures/local-playback.m4a");

async fn fixture(
    mut respond: impl FnMut(&str, &str) -> (u16, Value) + Send + 'static,
) -> (Source, String) {
    Source::local_fixture(move |path, _, form| {
        let (status, payload) = match path {
            "/x/frontend/finger/spi" => (200, json!({"code": 0, "data": {"b_3": "fixture"}})),
            "/x/web-interface/nav" => (
                200,
                json!({
                    "code": 0,
                    "data": {"wbi_img": {
                        "img_url": format!("https://img.invalid/{}.png", "a".repeat(32)),
                        "sub_url": format!("https://img.invalid/{}.png", "b".repeat(32)),
                    }},
                }),
            ),
            _ => respond(path, form),
        };
        (status, vec![], payload.to_string())
    })
    .await
}

fn detail() -> Value {
    json!({
        "code": 0,
        "data": {
            "aid": 42, "title": "FixtureSong", "cid": 101, "duration": 660,
            "pages": [
                {"page": 1, "cid": 101, "part": "第一集", "duration": 60},
                {"page": 2, "cid": 202, "part": "第二集", "duration": 600}
            ]
        }
    })
}

fn video_tracks() -> Value {
    let fixture: Value =
        serde_json::from_str(include_str!("../../../bili/tests/fixtures/dash.json")).unwrap();
    fixture["video"].clone()
}

fn dash(video: Value, audio_url: &str) -> Value {
    json!({"code": 0, "data": {"dash": {
        "video": video,
        "audio": [{"id": 30280, "baseUrl": audio_url, "bandwidth": 192_000}]
    }}})
}

struct AudioFixture {
    origin: String,
    requests: Arc<Mutex<Vec<String>>>,
    slow_requested: Arc<Notify>,
    release_slow: tokio::sync::watch::Sender<bool>,
}

async fn serve_audio() -> AudioFixture {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let requests = Arc::new(Mutex::new(Vec::new()));
    let slow_requested = Arc::new(Notify::new());
    let (release_slow, released) = tokio::sync::watch::channel(false);
    tokio::spawn({
        let requests = requests.clone();
        let slow_requested = slow_requested.clone();
        async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let requests = requests.clone();
                let slow_requested = slow_requested.clone();
                let mut released = released.clone();
                tokio::spawn(async move {
                    let mut reader = BufReader::new(stream);
                    let mut request = String::new();
                    reader.read_line(&mut request).await.unwrap();
                    let path = request.split_whitespace().nth(1).unwrap();
                    lock(&requests).push(path.to_owned());

                    let mut headers = String::new();
                    while !headers.ends_with("\r\n\r\n") {
                        assert_ne!(reader.read_line(&mut headers).await.unwrap(), 0);
                    }
                    let stream = reader.get_mut();
                    if path == "/blocked" {
                        stream.write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await.unwrap();
                        return;
                    }
                    if path == "/slow" {
                        slow_requested.notify_one();
                        released.wait_for(|released| *released).await.unwrap();
                    }
                    let bytes = if path == "/invalid" { b"not audio".as_slice() } else { AUDIO };
                    let range = headers.lines().find_map(|header| {
                        let (name, value) = header.split_once(':')?;
                        name.eq_ignore_ascii_case("range").then(|| {
                            let (start, end) = value.trim().strip_prefix("bytes=").unwrap().split_once('-').unwrap();
                            (start.parse::<usize>().unwrap(), end.parse::<usize>().unwrap().min(bytes.len() - 1))
                        })
                    });
                    let (response, body) = if let Some((start, end)) = range {
                        let body = &bytes[start..=end];
                        (format!(
                            "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{end}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            bytes.len(), body.len(),
                        ), body)
                    } else {
                        (format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            bytes.len(),
                        ), bytes)
                    };
                    stream.write_all(response.as_bytes()).await.unwrap();
                    let _ = stream.write_all(body).await;
                });
            }
        }
    });
    AudioFixture { origin, requests, slow_requested, release_slow }
}

async fn wait_for(mut ready: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(4), async {
        while !ready() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }).await.expect("音频操作超时");
}

fn mark_position(
    engine: &Engine,
    detail: &bilimusic_bili::TrackDetail,
    part: usize,
    position_ms: u64,
) {
    let track = &detail.track;
    engine.remember(track);
    let token = engine.begin_load(track, false);
    *lock(&engine.page) = Some((track.key.clone(), detail.pages[part].clone()));
    *lock(&engine.pending_resume) = Some((track.key.clone(), position_ms));
    let mut state = lock(&engine.state);
    *state = std::mem::replace(&mut *state, PlayerState::Idle).stream_ready(
        token,
        Prepared {
            quality: Quality::BEST,
            duration: Millis(detail.pages[part].duration_ms),
        },
    );
}

#[tokio::test]
async fn 观看缺视频轨或音轨时保持原状() {
    let requests = Arc::new(Mutex::new(Vec::new()));
    let observed = requests.clone();
    let (source, origin) = fixture(move |path, _| {
        if path.starts_with("/x/web-interface/wbi/view?") {
            return (200, detail());
        }
        assert!(path.starts_with("/x/player/wbi/playurl?"), "{path}");
        lock(&observed).push(path.to_owned());
        let video = if path.contains("cid=202") { video_tracks() } else { json!([]) };
        (200, dash(video, ""))
    })
    .await;
    let folder = tempfile::tempdir().unwrap();
    let engine = Engine::open_with_source(&folder.path().join("library.sqlite"), source).unwrap();
    let key = TrackKey::from_provider("BVWatch");
    let mut events = engine.subscribe();

    for page in [1, 2] {
        assert!(engine.open_watch_page(&key, &origin, Some(page), None).await.is_err());
        assert_eq!(engine.snapshot().mode, crate::wire::PlayMode::Listen);
        assert!(engine.snapshot().track.is_none());
        assert!(lock(&engine.queue).current().is_none());
        assert!(events.try_recv().is_err());
    }
    assert_eq!(lock(&requests).len(), 2);
}

#[tokio::test]
#[ignore = "需要声卡输出"]
async fn 观看音轨冷开和命中预热且失败时保留原播放() {
    let media = serve_audio().await;
    let paths = Arc::new(Mutex::new(Vec::new()));
    let report = paths.clone();
    let cdn = media.origin.clone();
    let (source, origin) = fixture(move |path, _| {
        if path.starts_with("/x/web-interface/wbi/view?") {
            return (200, detail());
        }
        if path.starts_with("/x/player/wbi/v2?") {
            return (200, json!({"code": 0, "data": {}}));
        }
        assert!(path.starts_with("/x/player/wbi/playurl?"), "{path}");
        lock(&report).push(path.to_owned());
        let audio_path = if path.contains("bvid=BVBlocked") {
            "/blocked"
        } else if path.contains("bvid=BVInvalid") {
            "/invalid"
        } else if path.contains("cid=202") {
            "/p2"
        } else {
            "/p1"
        };
        let mut video = if path.contains("bvid=BVEmptyVideo") { json!([]) } else { video_tracks() };
        for track in video.as_array_mut().unwrap() {
            track["baseUrl"] = json!(format!("{cdn}/video"));
        }
        (200, dash(video, &format!("{cdn}{audio_path}")))
    })
    .await;
    let folder = tempfile::tempdir().unwrap();
    let engine = Engine::open_with_source(&folder.path().join("library.sqlite"), source).unwrap();
    engine.set_volume(0.0);
    let key = TrackKey::from_provider("BVWatch");
    let listen = engine.source.detail(&TrackKey::from_provider("BVListen")).await.unwrap();
    engine.select_listen_track(&listen.track);
    let watch = engine.open_watch_page_with_options(
        &key, &origin, Some(1), Some(400),
        WatchOptions { preserve_listen_queue: true, ..Default::default() },
    )
        .await.unwrap();
    assert_eq!(watch.current_page, 1);
    let handle = watch.manifest_url.rsplit('/').next().unwrap();
    let Some(crate::tickets::Payload::Doc(mpd)) = engine.redeem_stream(handle) else {
        panic!("观看清单无法兑换");
    };
    assert!(mpd.contains("PT60.000S"));
    wait_for(|| engine.promote_loading()).await;
    assert_eq!(engine.snapshot().phase, "playing");
    assert!(engine.snapshot().position_ms >= 400);
    assert!(lock(&media.requests).iter().any(|path| path == "/p1"));
    let before = engine.snapshot();
    let old_token = lock(&engine.state).token();
    let queue = lock(&engine.queue).generation();
    let mut events = engine.subscribe();

    for failed in ["BVBlocked", "BVInvalid", "BVEmptyVideo"] {
        let key = TrackKey::from_provider(failed);
        assert!(engine.open_watch_page(&key, &origin, Some(1), None).await.is_err());
        let after = engine.snapshot();
        assert_eq!(after.phase, "playing");
        assert_eq!(after.mode, before.mode);
        assert_eq!(after.track, before.track);
        assert_eq!(after.page, before.page);
        assert_eq!(lock(&engine.state).token(), old_token);
        assert_eq!(lock(&engine.queue).generation(), queue);
        assert!(engine.redeem_stream(handle).is_some());
        assert!(lock(&engine.watch_gate.state).pending.is_none());
        assert!(events.try_recv().is_err());
    }
    wait_for(|| engine.snapshot().position_ms >= before.position_ms + 100).await;

    engine.preload_next_page(
        &key, 1, Some(VideoHint { height: 720, bandwidth: 1_000_000 }),
    ).await.unwrap();
    assert!(lock(&engine.preloaded_page).as_ref().unwrap().audio_prefix.is_some());
    let requests_before = lock(&media.requests).iter().filter(|path| *path == "/p2").count();
    assert_eq!(requests_before, 1);
    let watch = engine.open_watch_page_with_options(
        &key, &origin, Some(2), Some(1_000), WatchOptions { paused: true, preserve_listen_queue: true, ..Default::default() }
    ).await.unwrap();
    assert_eq!(watch.current_page, 2);
    assert_eq!(watch.resume_ms, 1_000);
    assert_eq!(watch.duration_ms, 600_000);
    assert_eq!(engine.snapshot().phase, "paused");
    assert_eq!(engine.snapshot().position_ms, 1_000);
    assert_eq!(lock(&media.requests).iter().filter(|path| *path == "/p2").count(), requests_before);
    assert_eq!(lock(&paths).iter().filter(|path| path.contains("cid=202")).count(), 1);
    assert_eq!(lock(&paths).iter().filter(|path| path.contains("bvid=BVWatch") && path.contains("cid=101") && path.contains("fnval=4048")).count(), 1);

    for requested in [5_000, 60_000] {
        let watch = engine.open_watch_page_with_options(
            &key, &origin, Some(2), Some(requested),
            WatchOptions { paused: true, preserve_listen_queue: true, ..Default::default() },
        ).await.unwrap();
        assert_eq!(watch.resume_ms, 0);
        assert_eq!(engine.snapshot().position_ms, watch.resume_ms);
        assert_eq!(lock(&engine.player).clock().position_ms(), watch.resume_ms);
    }

    let restored = engine.close_watch(Some(&key));
    assert_eq!(restored.mode, crate::wire::PlayMode::Listen);
    assert_eq!(restored.track.unwrap().key, listen.track.key);
}

#[tokio::test]
async fn 切回听模式不会因观看门重入死锁() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open_offline(&dir.path().join("library.sqlite"), dir.path().join("dl"))
        .unwrap();
    let _ = engine.set_mode(crate::wire::PlayMode::Watch, None, None).await.unwrap();
    let _ = engine.watch_gate.begin("BV1DEADLOCK", false, Some("s1".into()));
    let result = tokio::time::timeout(
        std::time::Duration::from_secs(2),
        engine.set_mode(crate::wire::PlayMode::Listen, None, None),
    )
    .await
    .expect("set_mode(Listen) 不应死锁");
    assert!(matches!(result, Err(WireError::Input { field: Some(ref f), .. }) if f == "queue"));
    assert_eq!(engine.snapshot().mode, crate::wire::PlayMode::Listen);
    assert!(lock(&engine.watch_gate.state).pending.is_none());
    assert!(lock(&engine.watch_gate.state).active.is_none());
}

#[tokio::test]
#[ignore = "需要声卡输出"]
async fn 较新的观看打开在旧音轨仍准备时接管() {
    let media = serve_audio().await;
    let cdn = media.origin.clone();
    let (source, origin) = fixture(move |path, _| {
        if path.starts_with("/x/web-interface/wbi/view?") {
            return (200, detail());
        }
        if path.starts_with("/x/player/wbi/v2?") {
            return (200, json!({"code": 0, "data": {}}));
        }
        assert!(path.starts_with("/x/player/wbi/playurl?"), "{path}");
        let audio = if path.contains("bvid=BVOlder") { "/slow" } else { "/new" };
        (200, dash(video_tracks(), &format!("{cdn}{audio}")))
    }).await;
    let folder = tempfile::tempdir().unwrap();
    let engine = Engine::open_with_source(&folder.path().join("library.sqlite"), source).unwrap();
    engine.set_volume(0.0);
    let older = TrackKey::from_provider("BVOlder");
    let newer = TrackKey::from_provider("BVNewer");

    let old_request = tokio::spawn({
        let engine = engine.clone();
        let origin = origin.clone();
        async move { engine.open_watch_page(&older, &origin, Some(1), None).await }
    });
    tokio::time::timeout(Duration::from_secs(4), media.slow_requested.notified()).await.unwrap();
    let watch = engine.open_watch_page(&newer, &origin, Some(2), None).await.unwrap();
    wait_for(|| engine.promote_loading()).await;
    let token = lock(&engine.state).token();
    media.release_slow.send(true).unwrap();
    let error = old_request.await.unwrap().err().expect("旧请求仍提交了观看清单");
    assert!(error.message().contains("过期"), "{error:?}");
    assert_eq!(engine.snapshot().track.unwrap().key, newer);
    assert_eq!(engine.snapshot().page.unwrap().no, 2);
    assert_eq!(lock(&engine.state).token(), token);
    assert_eq!(lock(&engine.queue).current().unwrap().track.key, newer);
    assert!(engine.redeem_stream(watch.manifest_url.rsplit('/').next().unwrap()).is_some());
}

#[test]
fn 同一视频旧页面的关闭不能取消新页面() {
    let folder = tempfile::tempdir().unwrap();
    let engine = Engine::open(&folder.path().join("library.sqlite")).unwrap();
    let key = TrackKey::from_provider("BVSame");
    let old = engine.watch_gate.begin(key.as_opaque(), false, Some("old".into()));
    old.commit(|| Ok(())).unwrap();
    *lock(&engine.mode) = crate::wire::PlayMode::Watch;

    let new = engine.watch_gate.begin(key.as_opaque(), true, Some("new".into()));
    engine.close_watch_session(Some(&key), Some("old"));
    assert!(new.is_current());
    new.commit(|| Ok(())).unwrap();

    engine.close_watch_session(Some(&key), Some("old"));
    assert_eq!(engine.watch_gate.backup_line(&key), Some(true));
    engine.close_watch_session(Some(&key), Some("new"));
    assert_eq!(engine.watch_gate.backup_line(&key), None);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn 关闭时尚未收到取流响应则丢弃播放提交() {
    let requested = Arc::new(tokio::sync::Notify::new());
    let observed = requested.clone();
    let (source, origin) = fixture(move |path, _| {
        if path.starts_with("/x/web-interface/wbi/view?") {
            return (200, detail());
        }
        assert!(path.starts_with("/x/player/wbi/playurl?"), "{path}");
        observed.notify_one();
        std::thread::sleep(Duration::from_millis(120));
        (200, dash(video_tracks(), "http://127.0.0.1:1/audio"))
    })
    .await;
    let folder = tempfile::tempdir().unwrap();
    let engine = Engine::open_with_source(&folder.path().join("library.sqlite"), source).unwrap();
    let key = TrackKey::from_provider("BVClosing");
    let (opened, _) = tokio::join!(
        engine.open_watch_page(&key, &origin, Some(2), None),
        async {
            tokio::time::timeout(Duration::from_secs(3), requested.notified())
                .await
                .unwrap();
            engine.close_watch(Some(&key));
        }
    );
    assert!(opened.is_err());
    assert_eq!(engine.snapshot().mode, crate::wire::PlayMode::Listen);
    assert!(engine.snapshot().track.is_none());
}

#[tokio::test]
async fn 弹幕热度使用当前分集的时长与编号() {
    let (source, _) = Source::local_fixture(|path, _, _| {
        if path.starts_with("/x/web-interface/wbi/view?") {
            return (200, vec![], detail().to_string());
        }
        if path == "/x/web-interface/nav" {
            return (200, vec![], json!({"code": 0, "data": {"wbi_img": {
                "img_url": format!("https://img.invalid/{}.png", "a".repeat(32)),
                "sub_url": format!("https://img.invalid/{}.png", "b".repeat(32))
            }}}).to_string());
        }
        assert_eq!(path, "/202.xml");
        (200, vec![], r#"<i><d p="120,1,25,16777215">弹幕</d></i>"#.into())
    })
    .await;
    source.import_cookies(&[("buvid3".into(), "fixture".into())]);
    let folder = tempfile::tempdir().unwrap();
    let engine = Engine::open_with_source(&folder.path().join("library.sqlite"), source).unwrap();
    let key = TrackKey::from_provider("BVHeat");
    let pages = engine.source.detail(&key).await.unwrap().pages;
    for active_page in pages {
        *lock(&engine.page) = Some((key.clone(), active_page));
        assert_eq!(
            engine.danmaku_heat(&key, 11, Some(202)).await.unwrap(),
            [0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]
        );
    }
}

#[tokio::test]
async fn 心跳上报当前分集并允许相同秒数的新视频和新会话() {
    let forms = Arc::new(Mutex::new(Vec::new()));
    let received = forms.clone();
    let (source, _) = fixture(move |path, form| {
        if path.starts_with("/x/web-interface/wbi/view?") {
            let mut response = detail();
            if path.contains("bvid=BVSecond") {
                response["data"]["aid"] = json!(43);
            }
            return (200, response);
        }
        assert_eq!(path, "/x/click-interface/web/heartbeat");
        lock(&received).push(form.to_owned());
        (200, json!({"code": 0}))
    })
    .await;
    let folder = tempfile::tempdir().unwrap();
    let engine = Engine::open_with_source(&folder.path().join("library.sqlite"), source).unwrap();
    engine
        .source
        .import_cookies(&[("bili_jct".into(), "fixture".into())]);
    let first = engine
        .source
        .detail(&TrackKey::from_provider("BVFirst"))
        .await
        .unwrap();
    let second = engine
        .source
        .detail(&TrackKey::from_provider("BVSecond"))
        .await
        .unwrap();

    let mut last = None;
    mark_position(&engine, &first, 1, 12_000);
    engine.report_playback_progress(&mut last).await.unwrap();
    engine.report_playback_progress(&mut last).await.unwrap();
    tokio::time::sleep(Duration::from_secs(1)).await;
    *lock(&engine.pending_resume) = Some((first.track.key.clone(), 13_000));
    engine.report_playback_progress(&mut last).await.unwrap();
    mark_position(&engine, &second, 0, 13_000);
    engine.report_playback_progress(&mut last).await.unwrap();
    tokio::time::sleep(Duration::from_secs(1)).await;
    mark_position(&engine, &second, 0, 13_000);
    engine.report_playback_progress(&mut last).await.unwrap();

    let forms = lock(&forms);
    assert_eq!(forms.len(), 4);
    let expected = [
        ("aid=42&cid=202", "played_time=12"),
        ("aid=42&cid=202", "played_time=13"),
        ("aid=43&cid=101", "played_time=13"),
        ("aid=43&cid=101", "played_time=13"),
    ];
    let mut starts = Vec::new();
    for (form, (prefix, position)) in forms.iter().zip(expected) {
        assert!(form.starts_with(prefix), "{form}");
        assert!(form.contains(position), "{form}");
        starts.push(form.split('&').find_map(|field| field.strip_prefix("start_ts="))
            .unwrap().parse::<u64>().unwrap());
    }
    assert!(starts[0] > 0);
    assert_eq!(starts[0], starts[1]);
    assert!(starts[1] < starts[2]);
    assert!(starts[2] < starts[3]);
}

#[tokio::test]
async fn 追更刷新绕过详情缓存并保留失败前的目录() {
    let stage = Arc::new(AtomicUsize::new(0));
    let published = stage.clone();
    let (source, _) = fixture(move |path, _| {
        assert!(path.starts_with("/x/web-interface/wbi/view?"), "{path}");
        let stage = published.load(Ordering::Relaxed);
        if stage == 2 {
            return (503, json!({"code": -503}));
        }
        let mut response = detail();
        let mut episodes = vec![json!({"bvid": "BVSeason1", "title": "第一集"})];
        if stage == 1 {
            episodes.push(json!({"bvid": "BVSeason2", "title": "第二集"}));
        }
        response["data"]["ugc_season"] = json!({
            "id": 7, "title": "合集", "ep_count": episodes.len(),
            "sections": [{"episodes": episodes}]
        });
        (200, response)
    })
    .await;
    let folder = tempfile::tempdir().unwrap();
    let engine = Engine::open_with_source(&folder.path().join("library.sqlite"), source).unwrap();
    let key = TrackKey::from_provider("BVSeason1");
    assert_eq!(engine.season_follow(&key).await.unwrap().new_count, 0);
    stage.store(1, Ordering::Relaxed);
    assert_eq!(
        engine
            .season_of(&key)
            .await
            .unwrap()
            .unwrap()
            .episodes
            .len(),
        1
    );
    let updated = engine.season_follow_refresh_all().await.unwrap();
    assert!(updated.failed.is_empty());
    assert_eq!(updated.items[0].new_count, 1);
    assert_eq!(
        engine
            .season_of(&key)
            .await
            .unwrap()
            .unwrap()
            .episodes
            .len(),
        2
    );
    let saved = crate::season_follow::load(&engine.library).unwrap();
    stage.store(2, Ordering::Relaxed);
    let failed = engine.season_follow_open(7).await.unwrap();
    assert!(!failed.refreshed);
    assert_eq!(failed.detail.new_keys, ["BVSeason2"]);
    assert_eq!(crate::season_follow::load(&engine.library).unwrap(), saved);
}

fn lyric_fixture(source: Source, origin: &str, db: &Path) -> Arc<Engine> {
    let mut engine = Engine::open_with_source(db, source).unwrap();
    let owned = Arc::get_mut(&mut engine).unwrap();
    owned.lyric_search_url = format!("{origin}/api/search");
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert("x-bilimusic-test", reqwest::header::HeaderValue::from_static("1"));
    owned.http = reqwest::Client::builder().no_proxy().default_headers(headers).build().unwrap();
    engine
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn 歌词超时后重试且并发请求同一录音只查一次() {
    let lrclib = Arc::new(AtomicUsize::new(0));
    let subtitles = Arc::new(AtomicUsize::new(0));
    let lrclib_sent = lrclib.clone();
    let subtitles_sent = subtitles.clone();
    let (source, origin) = fixture(move |path, _| {
        if path.starts_with("/api/search?") {
            let request = lrclib_sent.fetch_add(1, Ordering::Relaxed);
            if request == 0 {
                std::thread::sleep(Duration::from_millis(2150));
            }
            return (
                200,
                json!([{
                    "trackName": "FixtureSong",
                    "artistName": "FixtureArtist",
                    "duration": 600.0,
                    "syncedLyrics": "[00:01.00]恢复"
                }]),
            );
        }
        assert!(path.starts_with("/x/player/wbi/v2?"), "{path}");
        assert!(path.contains("cid=202"), "{path}");
        subtitles_sent.fetch_add(1, Ordering::Relaxed);
        (503, json!({"code": -503}))
    })
    .await;
    let folder = tempfile::tempdir().unwrap();
    let engine = lyric_fixture(source, &origin, &folder.path().join("library.sqlite"));
    let song = TrackKey::from_provider("BVLyrics");
    let track = Track {
        key: song.clone(),
        title: "FixtureSong".into(),
        artist: "FixtureArtist".into(),
        duration: Some(Millis(600_000)),
        cover: None,
        accent: None,
        views: None,
        danmaku: None,
        up_avatar: None,
        up_mid: None,
        tname: None,
        typeid: None,
        pages: Some(1),
    };
    engine.remember(&track);
    *lock(&engine.page) = Some((
        song.clone(),
        PageRef {
            no: 2,
            cid: 202,
            title: String::new(),
            duration_ms: 600_000,
        },
    ));
    let (a, b) = tokio::join!(engine.lyrics_get(&song), engine.lyrics_get(&song));
    assert!(a.unwrap().lines.is_empty());
    assert!(b.unwrap().lines.is_empty());
    assert_eq!(lrclib.load(Ordering::Relaxed), 1);
    assert_eq!(subtitles.load(Ordering::Relaxed), 1);

    let (a, b) = tokio::join!(engine.lyrics_get(&song), engine.lyrics_get(&song));
    let a = a.unwrap();
    assert_eq!(a.lines[0].text, "恢复");
    assert_eq!(a, b.unwrap());
    assert_eq!(a, engine.lyrics_get(&song).await.unwrap());
    assert_eq!(lrclib.load(Ordering::Relaxed), 2);
    assert_eq!(subtitles.load(Ordering::Relaxed), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn 歌词任务中止会通知等待者且可重新请求() {
    let first_request = Arc::new(Notify::new());
    let observed = first_request.clone();
    let requests = Arc::new(AtomicUsize::new(0));
    let recorded = requests.clone();
    let (source, origin) = fixture(move |path, _| {
        if path.starts_with("/x/web-interface/wbi/view?") {
            return (200, detail());
        }
        if path.starts_with("/api/search?") {
            if recorded.fetch_add(1, Ordering::Relaxed) == 0 {
                observed.notify_one();
                std::thread::sleep(Duration::from_millis(200));
            }
            return (
                200,
                json!([{
                    "trackName": "FixtureSong",
                    "artistName": "FixtureArtist",
                    "duration": 660.0,
                    "syncedLyrics": "[00:01.00]重试成功"
                }]),
            );
        }
        assert!(path.starts_with("/x/player/wbi/v2?"), "{path}");
        (200, json!({"code": 0, "data": {}}))
    }).await;
    let folder = tempfile::tempdir().unwrap();
    let engine = lyric_fixture(source, &origin, &folder.path().join("library.sqlite"));
    let key = TrackKey::from_provider("BVLyricCancellation");
    let mut track = engine.source.detail(&key).await.unwrap().track;
    track.artist = "FixtureArtist".into();
    engine.remember(&track);
    let recording = (key.clone(), None);
    let (sender, waiting) = tokio::sync::oneshot::channel();
    lock(&engine.lyrics_cache).insert(recording.clone(), LyricLookup::Pending(vec![sender]));
    let task = engine.spawn_lyric_lookup(recording.clone(), track, None);
    tokio::time::timeout(Duration::from_secs(3), first_request.notified()).await.unwrap();

    task.abort();
    assert!(task.await.unwrap_err().is_cancelled());
    assert!(tokio::time::timeout(Duration::from_secs(5), waiting).await.unwrap().is_err());
    assert!(!lock(&engine.lyrics_cache).contains_key(&recording));

    let doc = tokio::time::timeout(Duration::from_secs(4), engine.lyrics_get(&key))
        .await.unwrap().unwrap();
    assert_eq!(doc.lines[0].text, "重试成功");
    assert_eq!(requests.load(Ordering::Relaxed), 2);
}

#[test]
fn 旧文件仅导入一次且删掉最后一条失败记录后不复活() {
    let folder = tempfile::tempdir().unwrap();
    let db = folder.path().join("library.sqlite");
    let audio = folder.path().join("旧音频 [BV1xx411c7mD].m4a");
    std::fs::write(&audio, "残留下载").unwrap();

    let engine = Engine::open(&db).unwrap();
    engine.restore_downloads_in(folder.path());
    let downloads = engine.downloads();
    assert_eq!(downloads.len(), 1);
    let key = &downloads[0].key;
    engine
        .library
        .update_download(key, audio.to_str(), "failed", Some("下载失败"))
        .unwrap();
    engine.restore_downloads_in(folder.path());
    assert_eq!(engine.downloads()[0].state, "failed");
    assert!(engine.download_remove_record(key).unwrap().is_empty());
    drop(engine);

    let restarted = Engine::open(&db).unwrap();
    restarted.restore_downloads_in(folder.path());
    assert!(restarted.downloads().is_empty());
    assert!(audio.is_file());
}

#[tokio::test]
async fn 停止保存当前分集断点并作废音频加载令牌() {
    let (source, _) = fixture(|path, _| {
        assert!(path.starts_with("/x/web-interface/wbi/view?"), "{path}");
        (200, detail())
    })
    .await;
    let folder = tempfile::tempdir().unwrap();
    let engine = Engine::open_with_source(&folder.path().join("library.sqlite"), source).unwrap();
    let key = TrackKey::from_provider("BVStop");
    let detail = engine.source.detail(&key).await.unwrap();
    mark_position(&engine, &detail, 1, 28_000);
    engine.record_history_start(&key, 0);
    let mut events = engine.subscribe();
    let stopped = engine.stop();
    assert_eq!(stopped.phase, "stopped");
    assert_eq!(stopped.position_ms, 28_000);
    assert_eq!(
        engine.library.history_resume(key.as_opaque()).unwrap(),
        Some((Some(2), 28_000))
    );
    assert_eq!(lock(&engine.state).token(), None);
    assert!(
        matches!(events.try_recv().unwrap(), AppEvent::State { snapshot } if snapshot.phase == "stopped")
    );
    let sought = engine.seek_async(32_000).await.unwrap();
    assert_eq!(sought.phase, "stopped");
    assert_eq!(sought.position_ms, 32_000);
    assert_eq!(
        engine.library.history_resume(key.as_opaque()).unwrap(),
        Some((Some(2), 32_000))
    );
}

#[tokio::test]
#[ignore = "需要声卡输出"]
async fn 本地音频停止后保持进度并从停止时的拖动位置续播() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("离线音轨.m4a");
    std::fs::write(&file, AUDIO).unwrap();
    let engine = Engine::open(&folder.path().join("library.sqlite")).unwrap();
    let track: Track = serde_json::from_value(json!({"key": "BVLocalStop", "title": "离线音轨", "artist": ""})).unwrap();
    engine.library.save_download(&track, file.to_str(), "done", None).unwrap();
    engine.restore_downloads_in(folder.path());
    engine.set_volume(0.0);
    engine.play_local(&track.key).unwrap();
    wait_for(|| engine.promote_loading()).await;
    assert_eq!(engine.seek_async(1_200).await.unwrap().phase, "playing");
    wait_for(|| engine.snapshot().position_ms >= 1_230).await;

    let stopped = engine.stop();
    assert!(stopped.local);
    assert_eq!(stopped.phase, "stopped");
    assert!(stopped.position_ms >= 1_230);
    assert!(stopped.duration_ms > 4_000);
    wait_for(|| lock(&engine.player).clock().position_ms() == 0).await;
    assert_eq!(engine.snapshot().position_ms, stopped.position_ms);
    assert_eq!(engine.snapshot().duration_ms, stopped.duration_ms);
    assert_eq!(engine.library.history_position(track.key.as_opaque()).unwrap(), Some(stopped.position_ms));

    let sought = engine.seek_async(2_200).await.unwrap();
    assert_eq!(sought.phase, "stopped");
    assert_eq!(sought.position_ms, 2_200);
    engine.toggle_or_load().await.unwrap();
    wait_for(|| engine.promote_loading()).await;
    let resumed = engine.snapshot();
    assert!(resumed.local);
    assert_eq!(resumed.phase, "playing");
    assert!((2_200..2_500).contains(&resumed.position_ms));
}

#[tokio::test]
async fn 离线或超时点赞收藏写入待办并在恢复后由_sync_now_推完() {
    let like_hits = Arc::new(AtomicUsize::new(0));
    let fav_hits = Arc::new(AtomicUsize::new(0));

    let (offline_source, _) = Source::local_fixture(|path, _, _| match path {
        "/x/frontend/finger/spi" => (
            200,
            vec![],
            json!({"code": 0, "data": {"b_3": "fixture"}}).to_string(),
        ),
        "/x/web-interface/nav" => (
            200,
            vec![],
            json!({
                "code": 0,
                "data": {"wbi_img": {
                    "img_url": format!("https://img.invalid/{}.png", "a".repeat(32)),
                    "sub_url": format!("https://img.invalid/{}.png", "b".repeat(32)),
                }},
            })
            .to_string(),
        ),
        path if path.starts_with("/x/web-interface/wbi/view?") => (200, vec![], detail().to_string()),
        "/x/web-interface/archive/like" => (412, vec![], "<html>blocked</html>".into()),
        "/x/v3/fav/resource/deal" => (412, vec![], "<html>blocked</html>".into()),
        other => panic!("离线阶段意外请求：{other}"),
    })
    .await;
    offline_source.import_cookies(&[
        ("SESSDATA".into(), "sess-ok".into()),
        ("DedeUserID".into(), "4242".into()),
        ("bili_jct".into(), "csrf-ok".into()),
    ]);

    let folder = tempfile::tempdir().unwrap();
    let engine =
        Engine::open_with_source(&folder.path().join("library.sqlite"), offline_source).unwrap();
    let track: Track = serde_json::from_value(json!({
        "key": "BV1REACTION",
        "title": "离线互动测试",
        "artist": "测试作者",
        "duration_ms": 180000
    }))
    .unwrap();
    engine.remember(&track);

    // 临时失败（如断网/风控拦截）时，点赞与默认收藏夹意图必须先落为 pending，再向前端报错；
    // 指定自定义收藏夹的操作不应错写入默认收藏夹待办。
    assert!(engine.like_set(&track.key, true).await.is_err());
    assert!(engine.fav_set(&track.key, true, None).await.is_err());
    assert!(engine.fav_set(&track.key, false, Some(999)).await.is_err());
    let pending = engine.library.pending_reactions_all(4242).unwrap();
    assert_eq!(pending.len(), 2, "点赞与默认收藏夹意图都应写入待办队列：{pending:?}");
    assert!(pending.iter().all(|r| r.want), "自定义收藏夹取消不应覆盖默认夹待办");
    drop(engine);

    // 网络恢复后，无需先手动 refresh_session，sync_now 也应按本地会话推完两条待办并标脏云端搜索缓存。
    let (recovered_source, _) = Source::local_fixture({
        let like_counter = like_hits.clone();
        let fav_counter = fav_hits.clone();
        move |path, _, _| match path {
            "/x/frontend/finger/spi" => (
                200,
                vec![],
                json!({"code": 0, "data": {"b_3": "fixture"}}).to_string(),
            ),
            "/x/web-interface/nav" => (
                200,
                vec![],
                json!({
                    "code": 0,
                    "data": {
                        "isLogin": true,
                        "mid": 4242,
                        "uname": "测试账号",
                        "wbi_img": {
                            "img_url": format!("https://img.invalid/{}.png", "a".repeat(32)),
                            "sub_url": format!("https://img.invalid/{}.png", "b".repeat(32)),
                        }
                    }
                })
                .to_string(),
            ),
            path if path.starts_with("/x/web-interface/wbi/view?") => {
                (200, vec![], detail().to_string())
            }
            "/x/web-interface/archive/like" => {
                like_counter.fetch_add(1, Ordering::Relaxed);
                (200, vec![], json!({ "code": 0 }).to_string())
            }
            path if path.starts_with("/x/v3/fav/folder/created/list-all?") => (
                200,
                vec![],
                json!({ "code": 0, "data": { "list": [{ "id": 77, "title": bilimusic_bili::sync::DEFAULT_FOLDER, "media_count": 0 }] } })
                    .to_string(),
            ),
            "/x/v3/fav/resource/deal" => {
                fav_counter.fetch_add(1, Ordering::Relaxed);
                (200, vec![], json!({ "code": 0 }).to_string())
            }
            other => panic!("恢复后意外请求：{other}"),
        }
    })
    .await;
    recovered_source.import_cookies(&[
        ("SESSDATA".into(), "sess-ok".into()),
        ("DedeUserID".into(), "4242".into()),
        ("bili_jct".into(), "csrf-ok".into()),
    ]);
    let recovered =
        Engine::open_with_source(&folder.path().join("library.sqlite"), recovered_source).unwrap();
    let outcome = recovered.sync_now().await.unwrap();
    assert!(recovered.library.pending_reactions_all(4242).unwrap().is_empty());
    assert_eq!(
        recovered
            .library
            .get_setting("local_search_dirty_4242")
            .unwrap()
            .as_deref(),
        Some("1")
    );
    assert_eq!(outcome.synced, 2);
    assert_eq!(outcome.deferred, 0);
    assert_eq!(outcome.rejected, 0);
    assert_eq!(like_hits.load(Ordering::Relaxed), 1);
    assert_eq!(fav_hits.load(Ordering::Relaxed), 1);
}

#[tokio::test]
async fn 卡顿恢复在用户暂停或切歌后立即放弃不覆盖状态() {
    let dir = tempfile::Builder::new()
        .prefix("bilimusic-stall-guard-")
        .tempdir()
        .unwrap();
    let engine = Engine::open_offline(&dir.path().join("library.sqlite"), dir.path().join("dl"))
        .unwrap();
    let key = TrackKey::from_provider("BV1STALL0001");
    let track = Track {
        key: key.clone(),
        title: "卡顿曲目".into(),
        artist: "作者".into(),
        duration: Some(Millis(60_000)),
        cover: None,
        accent: None,
        views: None,
        danmaku: None,
        up_avatar: None,
        up_mid: None,
        tname: None,
        typeid: None,
        pages: None,
    };
    engine.remember(&track);
    let token = LoadToken(7);
    let prepared = Prepared {
        quality: Quality::K132,
        duration: Millis(60_000),
    };
    *lock(&engine.state) = PlayerState::Idle
        .begin_load(token, key.clone())
        .stream_ready(token, prepared.clone());
    let mut stale = engine.snapshot();
    stale.position_ms = 12_345;
    assert!(
        stale.track.is_some(),
        "stale 快照必须包含曲目，避免命中空 track 早退分支"
    );

    // 情况 1：在看门狗触发前用户已暂停
    {
        let mut state = lock(&engine.state);
        *state = std::mem::replace(&mut *state, PlayerState::Idle).pause();
    }
    let snapshot = engine
        .refresh_online_audio(stale.clone(), Some(token))
        .await
        .unwrap();
    assert_eq!(snapshot.phase, "paused");
    assert!(lock(&engine.pending_resume).is_none());

    // 情况 2：在看门狗触发前已切到新令牌
    *lock(&engine.state) = PlayerState::Idle
        .begin_load(LoadToken(8), key)
        .stream_ready(LoadToken(8), prepared);
    let snapshot = engine
        .refresh_online_audio(stale, Some(token))
        .await
        .unwrap();
    assert_eq!(snapshot.phase, "playing");
    assert_eq!(lock(&engine.state).token(), Some(LoadToken(8)));
    assert!(
        lock(&engine.pending_resume).is_none(),
        "旧令牌的卡顿恢复不能覆写新曲目的 pending_resume"
    );
}

#[tokio::test]
async fn seek_async_在非播放态调整定位也会广播状态事件() {
    let dir = tempfile::Builder::new()
        .prefix("bilimusic-seek-emit-")
        .tempdir()
        .unwrap();
    let engine = Engine::open_offline(&dir.path().join("library.sqlite"), dir.path().join("dl"))
        .unwrap();
    engine.queue_append(vec![Track {
        key: TrackKey::from_provider("BV1SEEK00001"),
        title: "测试定位".into(),
        artist: "作者".into(),
        duration: Some(Millis(120_000)),
        cover: None,
        accent: None,
        views: None,
        danmaku: None,
        up_avatar: None,
        up_mid: None,
        tname: None,
        typeid: None,
        pages: None,
    }]);
    let mut rx = engine.subscribe();
    let snap = engine.seek_async(30_000).await.unwrap();
    assert_eq!(snap.position_ms, 30_000);
    let event = rx.try_recv().expect("seek_async 必须广播 AppEvent::State");
    assert!(matches!(event, AppEvent::State { snapshot } if snapshot.position_ms == 30_000));
}

#[test]
fn 异常倍速下的播完定时与非有限音量不会把输出音量变成无效值或静音() {
    let dir = tempfile::Builder::new()
        .prefix("bilimusic-sleep-nan-")
        .tempdir()
        .unwrap();
    let engine = Engine::open_offline(&dir.path().join("library.sqlite"), dir.path().join("dl"))
        .unwrap();
    let track = Track {
        key: TrackKey::from_provider("BV1SLEEP0001"),
        title: "定时测试".into(),
        artist: "作者".into(),
        duration: Some(Millis(60_000)),
        cover: None,
        accent: None,
        views: None,
        danmaku: None,
        up_avatar: None,
        up_mid: None,
        tname: None,
        typeid: None,
        pages: None,
    };
    engine.set_volume(0.8);
    {
        let player = lock(&engine.player);
        player.set_volume(f32::NAN);
        assert!((player.volume() - 0.8).abs() < 1e-6);
    }
    engine.remember(&track);
    let token = engine.begin_load(&track, false);
    engine.start_paused(
        &mut lock(&engine.state),
        &track.key,
        token,
        Prepared {
            quality: Quality::BEST,
            duration: Millis(60_000),
        },
        0,
    );
    assert_eq!(engine.snapshot().duration_ms, 60_000);
    *lock(&engine.sleep) = Some(SleepTimer::EndOfTrack);
    for bad_speed in [0.0f32, -1.0f32, f32::NAN] {
        lock(&engine.audio_profiles).update(|p| p.speed = bad_speed);
        engine.update_sleep_timer(1_000);
        let sleep_gain = lock(&engine.volume).sleep_gain;
        assert!(sleep_gain.is_finite() && sleep_gain > 0.99, "异常倍速 {bad_speed} 产生错误 sleep_gain：{sleep_gain}");
        let volume = lock(&engine.player).volume();
        assert!(volume.is_finite() && (0.0..=1.0).contains(&volume));
        assert!(volume > 0.79, "异常倍速 {bad_speed} 不得把音量变成静音或 NaN：{volume}");
    }
}
