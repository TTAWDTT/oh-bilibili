use super::*;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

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

fn dash(video: Value) -> Value {
    json!({"code": 0, "data": {"dash": {
        "video": video,
        "audio": [{"id": 30280, "baseUrl": "http://127.0.0.1:1/audio", "bandwidth": 192_000}]
    }}})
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
async fn 观看缺视频轨不启动音频且冷开只请求一次() {
    let paths = Arc::new(Mutex::new(Vec::new()));
    let report = paths.clone();
    let (source, origin) = fixture(move |path, _| {
        if path.starts_with("/x/web-interface/wbi/view?") {
            return (200, detail());
        }
        assert!(path.starts_with("/x/player/wbi/playurl?"), "{path}");
        lock(&report).push(path.to_owned());
        let video = if path.contains("cid=202") {
            video_tracks()
        } else {
            json!([])
        };
        (200, dash(video))
    })
    .await;
    let folder = tempfile::tempdir().unwrap();
    let engine = Engine::open_with_source(&folder.path().join("library.sqlite"), source).unwrap();
    let key = TrackKey::from_provider("BVWatch");
    let mut events = engine.subscribe();

    assert!(engine
        .open_watch_page(&key, &origin, Some(1), None)
        .await
        .is_err());
    assert_eq!(engine.snapshot().mode, crate::wire::PlayMode::Listen);
    assert!(engine.snapshot().track.is_none());
    assert!(lock(&engine.queue).current().is_none());
    assert!(events.try_recv().is_err());

    let listen = engine
        .source
        .detail(&TrackKey::from_provider("BVListen"))
        .await
        .unwrap();
    engine.select_listen_track(&listen.track);
    let watch = engine
        .open_watch_page_with_options(
            &key,
            &origin,
            Some(2),
            None,
            WatchOptions {
                preserve_listen_queue: true,
                ..Default::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(watch.current_page, 2);
    assert_eq!(watch.duration_ms, 600_000);
    let handle = watch.manifest_url.rsplit('/').next().unwrap();
    let Some(crate::tickets::Payload::Doc(mpd)) = engine.redeem_stream(handle) else {
        panic!("观看清单无法兑换");
    };
    assert!(mpd.contains("PT600.000S"));
    tokio::time::timeout(Duration::from_secs(3), async {
        while !matches!(events.recv().await.unwrap(), AppEvent::Notice { .. }) {}
    })
    .await
    .expect("音频测试地址应触发连接失败");

    let before = engine.snapshot();
    let failed_key = TrackKey::from_provider("BVFailed");
    assert!(engine
        .open_watch_page(&failed_key, &origin, Some(1), Some(9_000))
        .await
        .is_err());
    let after = engine.snapshot();
    assert_eq!(after.phase, before.phase);
    assert_eq!(after.mode, before.mode);
    assert_eq!(after.page, before.page);
    assert_eq!(after.position_ms, before.position_ms);
    assert!(engine.redeem_stream(handle).is_some());
    assert!(lock(&engine.watch_gate.state).pending.is_none());
    let restored = engine.close_watch(Some(&key));
    assert_eq!(restored.mode, crate::wire::PlayMode::Listen);
    assert_eq!(restored.track.unwrap().key, listen.track.key);
    let paths = lock(&paths);
    assert_eq!(paths.len(), 3, "{paths:?}");
    assert_eq!(
        paths
            .iter()
            .filter(|path| path.contains("cid=202") && path.contains("fnval=4048"))
            .count(),
        1
    );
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
        (200, dash(video_tracks()))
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
        assert_eq!(path, "/202.xml");
        (
            200,
            vec![],
            r#"<i><d p="120,1,25,16777215">弹幕</d></i>"#.into(),
        )
    })
    .await;
    source.import_cookies(&[("buvid3".into(), "fixture".into())]);
    let folder = tempfile::tempdir().unwrap();
    let engine = Engine::open_with_source(&folder.path().join("library.sqlite"), source).unwrap();
    let key = TrackKey::from_provider("BVHeat");
    *lock(&engine.page) = Some((
        key.clone(),
        PageRef {
            no: 2,
            cid: 202,
            title: String::new(),
            duration_ms: 600_000,
        },
    ));
    assert_eq!(
        engine.danmaku_heat(&key, 11, Some(202)).await.unwrap(),
        [0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]
    );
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
    engine.report_playback_progress(&mut last, 1).await.unwrap();
    engine.report_playback_progress(&mut last, 1).await.unwrap();
    mark_position(&engine, &second, 0, 12_000);
    engine.report_playback_progress(&mut last, 1).await.unwrap();
    mark_position(&engine, &second, 0, 12_000);
    engine.report_playback_progress(&mut last, 1).await.unwrap();

    let forms = lock(&forms);
    assert_eq!(forms.len(), 3);
    for (form, prefix) in forms
        .iter()
        .zip(["aid=42&cid=202", "aid=43&cid=101", "aid=43&cid=101"])
    {
        assert!(form.starts_with(prefix), "{form}");
        assert!(form.contains("played_time=12"));
    }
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
                json!([{"duration": 600.0, "syncedLyrics": "[00:01.00]恢复"}]),
            );
        }
        assert!(path.starts_with("/x/player/wbi/v2?"), "{path}");
        assert!(path.contains("cid=202"), "{path}");
        subtitles_sent.fetch_add(1, Ordering::Relaxed);
        (503, json!({"code": -503}))
    })
    .await;
    let folder = tempfile::tempdir().unwrap();
    let mut engine =
        Engine::open_with_source(&folder.path().join("library.sqlite"), source).unwrap();
    let owned = Arc::get_mut(&mut engine).unwrap();
    owned.lyric_search_url = format!("{origin}/api/search");
    let mut headers = reqwest::header::HeaderMap::new();
    headers.insert(
        "x-bilimusic-test",
        reqwest::header::HeaderValue::from_static("1"),
    );
    owned.http = reqwest::Client::builder()
        .no_proxy()
        .default_headers(headers)
        .build()
        .unwrap();
    let song = TrackKey::from_provider("BVLyrics");
    let track = Track {
        key: song.clone(),
        title: "FixtureSong".into(),
        artist: String::new(),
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
}
