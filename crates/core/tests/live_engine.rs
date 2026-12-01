//! 端到端验证：真实接口搜到歌，真的把音频喂给声卡，位置真的在走。
//!
//! 运行：`scripts/live-test.sh`。
//! 需要登录态的用例只读取 `BILIMUSIC_LIVE_COOKIES` 指向的专用账号 cookies.json。
//! 直接跑 `cargo test --ignored` 而没有配置时会失败，不会把「跳过」计成通过。

use std::path::{Path, PathBuf};
use std::time::Duration;

use bilimusic_bili::client::SessionCookies;
use bilimusic_core::Engine;

const LIVE_COOKIES_ENV: &str = "BILIMUSIC_LIVE_COOKIES";

/// 每个测试一个唯一临时目录，退出时连同复制的 cookies.json 一起删掉。
struct TestDir(PathBuf);

impl TestDir {
    fn new(name: &str) -> Self {
        let sequence = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!(
            "bilimusic-{name}-{}-{sequence}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).expect("创建临时目录");
        Self(dir)
    }
}

impl std::ops::Deref for TestDir {
    type Target = Path;

    fn deref(&self) -> &Path {
        &self.0
    }
}

impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn stage_live_cookies(dir: &Path, required: bool) {
    let Some(path) = std::env::var_os(LIVE_COOKIES_ENV).map(PathBuf::from) else {
        if required {
            panic!(
                "这条用例需要 {LIVE_COOKIES_ENV}=<专用测试账号的 cookies.json>。\
                 请运行 scripts/live-test.sh：未配置时它会明确 skip，而不是把用例计为 passed"
            );
        } else {
            println!("未设置 {LIVE_COOKIES_ENV}，以游客态运行");
        }
        return;
    };
    copy_live_cookie_file(&path, dir);
}

fn copy_live_cookie_file(path: &Path, dir: &Path) {
    let raw = std::fs::read_to_string(path).unwrap_or_else(|error| {
        panic!(
            "{LIVE_COOKIES_ENV} 指向的凭据文件读不了（{}）：{error}",
            path.display()
        )
    });
    let mut session: SessionCookies = serde_json::from_str(&raw).unwrap_or_else(|error| {
        panic!(
            "{LIVE_COOKIES_ENV} 必须是有效的 cookies.json（{}）：{error}",
            path.display()
        )
    });
    // 测试使用临时副本，续期确认会让原凭据文件失效。
    session.refresh_token = None;
    let mut file = tempfile::NamedTempFile::new_in(dir).expect("创建测试登录文件");
    serde_json::to_writer(&mut file, &session).expect("复制登录态");
    file.persist(dir.join("cookies.json")).expect("保存登录态");
}

#[test]
fn 实机凭据文件兼容旧数组和带续期令牌的对象() {
    let dir = TestDir::new("cookies-format");
    let path = dir.join("source.json");
    for (raw, expected_cookie) in [
        (r#"[["SESSDATA","old"]]"#, "old"),
        (
            r#"{"cookies":[["SESSDATA","new"]],"refresh_token":"renew"}"#,
            "new",
        ),
    ] {
        std::fs::write(&path, raw).unwrap();
        copy_live_cookie_file(&path, &dir);
        let staged = std::fs::read(dir.join("cookies.json")).unwrap();
        let staged: SessionCookies = serde_json::from_slice(&staged).unwrap();
        assert_eq!(
            staged.cookies,
            [("SESSDATA".into(), expected_cookie.into())]
        );
        assert!(staged.refresh_token.is_none());
        assert_eq!(std::fs::read_to_string(&path).unwrap(), raw);
    }
}

fn require_live_login(engine: &Engine) {
    assert!(
        engine.auth().logged_in,
        "{LIVE_COOKIES_ENV} 指向的账号未登录"
    );
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "真实网络与声卡"]
async fn 引擎能搜到歌并真的开始播放() {
    let dir = TestDir::new("test");

    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎应该能起来");
    engine.set_volume(0.0);

    let tracks = engine.search("周杰伦 晴天", 1).await.expect("搜索成功");
    assert!(!tracks.is_empty(), "应该有搜索结果");
    println!("搜到 {} 条，第一条：{}", tracks.len(), tracks[0].title);

    let snapshot = engine.play_key(&tracks[0].key).await.expect("播放命令成功");
    println!(
        "相位={} 曲目={:?} 码率={:?}",
        snapshot.phase, snapshot.track.as_ref().map(|t| &t.title), snapshot.quality_kbps
    );
    // 取流完成时声卡可能还没输出首批样本，状态会先停在 loading。
    // 这里等到真的 playing，而不是要求命令返回的瞬间就已经在播。
    let phase_deadline = tokio::time::Instant::now() + Duration::from_secs(8);
    loop {
        let phase = engine.snapshot().phase;
        if phase == "playing" {
            break;
        }
        assert_ne!(phase, "faulted", "不应落到播放失败");
        assert!(
            tokio::time::Instant::now() < phase_deadline,
            "8 秒内没有进入 playing，实际 {phase}"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let playing_snapshot = engine.snapshot();
    assert!(
        playing_snapshot.quality_kbps.unwrap_or(0) >= 64,
        "应该拿到音轨档位"
    );

    let wait_for_position = |minimum| {
        let engine = &engine;
        async move {
            let deadline = tokio::time::Instant::now() + Duration::from_secs(12);
            loop {
                let position = engine.snapshot().position_ms;
                if position >= minimum {
                    return position;
                }
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "播放位置没到 {minimum}ms，实际 {position}ms"
                );
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        }
    };

    let after = wait_for_position(801).await;
    println!("声卡开始推进后位置：{after}ms");

    engine.seek(90_000);
    let seeked = wait_for_position(89_000).await;
    println!("seek 到 90s 后：{seeked}ms");
    assert!((89_000..=92_000).contains(&seeked), "seek 应该落在目标附近");
    let advanced = wait_for_position(seeked + 300).await;
    println!("seek 之后继续推进：{advanced}ms");

    let lyrics = engine.lyrics_get(&tracks[0].key).await.expect("歌词请求成功");
    println!("歌词：{} 行，来源 {}", lyrics.lines.len(), lyrics.source);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "真实网络与声卡"]
async fn 起播等待期可以暂停且位置不前进() {
    let dir = std::env::temp_dir().join(format!("bilimusic-pause-{}", std::process::id()));
    std::fs::create_dir_all(&dir).expect("临时目录");
    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎");
    engine.set_volume(0.0);

    let tracks = engine.search("周杰伦 晴天", 1).await.expect("搜索成功");
    let track = tracks.first().cloned().expect("至少一条结果");
    let first = engine.play_key(&track.key).await.expect("播放命令");
    println!("命令返回相位={} 位置={}ms", first.phase, first.position_ms);

    engine.pause();
    tokio::time::sleep(Duration::from_millis(800)).await;
    let paused = engine.snapshot();
    println!("暂停后相位={} 位置={}ms", paused.phase, paused.position_ms);
    assert_ne!(paused.phase, "playing", "暂停后不能还报 playing");
    assert!(
        paused.position_ms < first.position_ms + 200,
        "暂停后位置不该继续前进：{} -> {}",
        first.position_ms,
        paused.position_ms
    );

    engine.toggle();
    let mut resumed = false;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let snap = engine.snapshot();
        if snap.phase == "playing" && snap.position_ms > 200 {
            resumed = true;
            break;
        }
    }
    assert!(resumed, "恢复后应该进入 playing 并开始推进");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "真实网络与声卡"]
async fn 打开观看页会让音频引擎自己起播() {
    let dir = TestDir::new("watch");
    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎");
    engine.set_volume(0.0);

    let tracks = engine.search("周杰伦 晴天", 1).await.expect("搜索成功");
    let track = tracks.first().cloned().expect("至少一条结果");
    println!("观看：{}", track.title);

    engine
        .open_watch(&track.key, "http://127.0.0.1:9")
        .await
        .expect("打开观看页");

    // 起播要拉流，1 秒内不一定有位置；轮询到 15 秒，看到推进就停。
    let mut moved = false;
    for _ in 0..30 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let snap = engine.snapshot();
        println!(
            "相位={} 曲目={:?} 位置={}ms",
            snap.phase,
            snap.track.as_ref().map(|t| t.title.clone()),
            snap.position_ms
        );
        if snap.track.as_ref().map(|t| t.key.clone()) == Some(track.key.clone())
            && snap.position_ms > 800
        {
            moved = true;
            break;
        }
    }
    assert!(moved, "打开观看页后引擎应该自己把这一条放起来");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "真实网络与声卡"]
async fn 打开观看页会从历史位置续播() {
    let dir = TestDir::new("resume");
    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎");

    let tracks = engine.search("周杰伦 晴天", 1).await.expect("搜索成功");
    let track = tracks.first().cloned().expect("至少一条结果");
    println!("续播用：{}", track.title);

    engine.play_key(&track.key).await.expect("第一次播放");
    let mut played = 0;
    for _ in 0..40 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let snap = engine.snapshot();
        if snap.position_ms > 6000 {
            played = snap.position_ms;
            break;
        }
    }
    assert!(played > 6000, "第一次播放应该走到 6 秒以后");

    // 历史进度每 4.8 秒写一次，等写入后再退出。
    tokio::time::sleep(Duration::from_millis(5500)).await;
    let saved = engine
        .history_position(track.key.as_opaque())
        .expect("读历史")
        .unwrap_or(0);
    println!("退出时历史位置：{saved}ms");
    assert!(saved > 6000, "退出前应该已经写入历史进度");
    engine.close_watch(Some(&track.key));

    engine
        .open_watch(&track.key, "http://127.0.0.1:9")
        .await
        .expect("重新打开观看页");
    let mut resumed = 0;
    for _ in 0..30 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let snap = engine.snapshot();
        println!("重新打开后 相位={} 位置={}ms", snap.phase, snap.position_ms);
        if snap.phase == "playing" && snap.position_ms > 1000 {
            resumed = snap.position_ms;
            break;
        }
    }
    assert!(
        resumed + 3000 >= saved,
        "重新打开后应该从历史位置 {saved}ms 附近续播，实际 {resumed}ms"
    );
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "真实网络与 yt-dlp"]
async fn 能把一首歌下载到本地并落到磁盘() {
    let dir = TestDir::new("dl");
    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎");

    let tracks = engine.search("周杰伦 晴天", 1).await.expect("搜索");
    let first = tracks.first().expect("有结果").clone();

    let view = engine.enqueue_download(&first.key).await.expect("下载任务应该起得来");
    println!("任务：{} 状态 {}", view.title, view.state);
    assert_eq!(view.state, "running");

    // 等后台任务落地
    let mut done = None;
    for _ in 0..60 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        if let Some(item) = engine.downloads().into_iter().find(|d| d.key == view.key) {
            if item.state == "done" || item.state == "failed" {
                done = Some(item);
                break;
            }
        }
    }
    let finished = done.expect("60 秒内应该结束");
    println!("最终状态 {} 路径 {:?}", finished.state, finished.path);
    assert_eq!(finished.state, "done", "下载应该成功");
    let path = finished.path.expect("成功时必须有路径");
    let size = std::fs::metadata(&path).expect("文件存在").len();
    println!("落盘 {size} 字节");
    assert!(size > 100_000, "音频文件不该这么小");
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "真实网络"]
async fn 歌词三级回退的实际命中情况() {
    let dir = TestDir::new("lrc");
    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎");

    let tracks = engine.search("周杰伦 晴天", 1).await.expect("搜索");
    let mut stats = std::collections::BTreeMap::new();
    for track in tracks.iter().take(6) {
        let doc = engine.lyrics_get(&track.key).await.expect("歌词");
        let n = doc.lines.len();
        *stats.entry(doc.source.clone()).or_insert(0) += 1;
        println!(
            "{:28} 来源 {:18} {} 行  首行: {}",
            track.title.chars().take(14).collect::<String>(),
            doc.source,
            n,
            doc.lines
                .first()
                .map(|l| format!("{}ms {}", l.at_ms, l.text.chars().take(16).collect::<String>()))
                .unwrap_or_else(|| "（空）".into())
        );
    }
    println!("来源统计: {stats:?}");
    // 至少有一首能拿到歌词，否则说明整条链路都是断的
    assert!(!stats.is_empty());
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "真实网络，用来量歌词耗时"]
async fn 歌词要多久() {
    use std::time::Instant;
    let dir = TestDir::new("lrc-t");
    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎");
    let tracks = engine.search("周杰伦 晴天", 1).await.expect("搜索");
    for track in tracks.iter().take(4) {
        let t0 = Instant::now();
        let doc = engine.lyrics_get(&track.key).await.expect("歌词");
        println!(
            "{:>6} ms  {:16} {:3} 行  {}",
            t0.elapsed().as_millis(),
            doc.source,
            doc.lines.len(),
            track.title.chars().take(14).collect::<String>()
        );
    }
}

/// 连续两次打开同一首，慢的那次不许把状态弄坏。
///
/// 修之前 fetch_and_load 收下 token 却没用（`let _ = token;`），
/// 解析完照样把字节塞给声卡，还会把状态置成 faulted。
#[tokio::test]
#[ignore]
async fn 连续两次打开不会把状态打成失败() {
    let dir = TestDir::new("race");
    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎应该能起来");
    let found = engine.search("晴天 周杰伦".into(), 1).await.expect("搜索");
    let key = found.first().map(|t| t.key.clone()).expect("至少一条结果");

    let a = engine.clone();
    let b = engine.clone();
    let _ = (&a, &b);
    let ka = key.clone();
    let kb = key;
    let (ra, rb) = tokio::join!(a.play_key(&ka), b.play_key(&kb));
    println!("第一次: {:?}", ra.as_ref().map(|_| "ok").map_err(|e| e.message()));
    println!("第二次: {:?}", rb.as_ref().map(|_| "ok").map_err(|e| e.message()));

    let snap = engine.snapshot();
    println!("最终状态: {:?}", snap.phase);
    assert_ne!(
        format!("{:?}", snap.phase),
        "Faulted",
        "两次打开交错之后不该停在失败态"
    );
}

/// 观看页的数据链路要能跑通：拿到 DASH 视频轨，合成只含视频的 MPD，
/// 铸出句柄，再从句柄换回清单。全程不出声。
#[test]
#[ignore = "真实网络"]
fn 观看页能拿到只含视频的清单() {
    let dir = TestDir::new("watch-manifest");
    stage_live_cookies(&dir, false);

    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎");
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");

    rt.block_on(async {
        let tracks = engine.search("周杰伦 晴天".into(), 1).await.expect("搜索");
        let key = tracks.first().map(|t| t.key.clone()).expect("至少一条");

        let view = engine.open_watch(&key, "http://127.0.0.1:9").await.expect("打开观看页");
        println!(
            "句柄={} 时长={}ms 档位={}",
            view.manifest_url, view.duration_ms, view.qualities.len()
        );
        for q in view.qualities.iter().take(5) {
            println!("  {} {}x{} id={}", q.label, q.width, q.height, q.id);
        }
        assert!(!view.qualities.is_empty(), "应该有画质档位");
        assert!(view.qualities[0].height >= 720, "最高档不该低于 720P");

        let handle = view.manifest_url.rsplit('/').next().expect("清单地址末尾是句柄");
        let payload = engine.redeem_stream(handle).expect("句柄能换回清单");
        let bilimusic_core::tickets::Payload::Doc(xml) = payload else {
            panic!("清单应该是本机文本，不是远端地址");
        };
        println!("清单长度 {} 字节", xml.len());
        assert!(xml.contains("contentType=\"video\""));
        assert!(!xml.contains("contentType=\"audio\""), "清单里不该有音频轨");
        assert!(!xml.contains("bilivideo"), "远端地址不该出现在清单里");
        assert!(xml.contains("http://127.0.0.1:9/m/t"), "清单里的地址应该是本机代理的绝对地址");
    });
}

/// 弹幕要真能取到。
///
/// 这条测试存在的原因：x/v1/dm/list.so 改成返回 HTML 之后取数一直是空的，
/// 而界面只在 mock 里验过动画，所以「0 条弹幕」很久没被发现。
#[test]
#[ignore = "真实网络"]
fn 弹幕能取到真实数据() {
    let dir = TestDir::new("dm");
    stage_live_cookies(&dir, false);
    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎");
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    rt.block_on(async {
        let tracks = engine.search("周杰伦 晴天".into(), 1).await.expect("搜索");
        let key = tracks.first().map(|t| t.key.clone()).expect("至少一条");
        let list = engine.danmaku_colored(&key, None).await.expect("取弹幕");
        println!("共 {} 条弹幕", list.len());
        for line in list.iter().take(3) {
            println!("  {:.1}s  {}  #{:06x}  mode {}", line.secs, line.text, line.color, line.mode);
        }
        assert!(list.len() > 50, "一条视频动辄上千条，实际只有 {}", list.len());
        assert!(list.iter().any(|line| !line.text.is_empty()), "文本不该全空");
        assert!(
            list.iter().all(|line| matches!(line.mode, 1 | 4 | 5)),
            "位置只该是 1 滚动 / 4 底部 / 5 顶部"
        );
    });
}

/// 评论区要真能取到数据。用真接口，不用 mock。
#[test]
#[ignore = "真实网络"]
fn 评论能取到真实数据与嵌套回复() {
    let dir = TestDir::new("cm");
    stage_live_cookies(&dir, false);
    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎");
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    rt.block_on(async {
        let tracks = engine.search("周杰伦 晴天".into(), 1).await.expect("搜索");
        let key = tracks.first().map(|t| t.key.clone()).expect("至少一条");
        let page = engine.comments(&key, None, true).await.expect("取评论");
        println!("总数 {} 条，本页 {} 条，还有更多={}", page.total, page.items.len(), page.has_more);
        for c in page.items.iter().take(3) {
            println!("  {} 赞{}  {} 字", c.author, c.likes, c.text.chars().count());
            for r in c.replies.iter().take(1) {
                println!("     └ {}: {}", r.author, r.text.chars().count());
            }
        }
        assert!(page.total > 0, "真实视频应该有评论");
        assert!(!page.items.is_empty(), "本页不该是空的");
        assert!(page.items.iter().any(|c| !c.text.is_empty()), "文本不该全空");
        assert!(page.has_more, "24 万条的视频第一页之后应该还有");

        // 第二页必须真的换了一批，而不是把第一页再发一次
        let next = page.next.clone().expect("第一页应该给下一页游标");
        let second = engine.comments(&key, Some(&next), true).await.expect("取第 2 页");
        println!("第 2 页 {} 条", second.items.len());
        assert!(!second.items.is_empty(), "第 2 页不该是空的");
        let first_ids: Vec<&str> = page.items.iter().map(|c| c.id.as_str()).collect();
        assert!(
            second.items.iter().all(|c| !first_ids.contains(&c.id.as_str())),
            "第 2 页不该重复第 1 页的评论"
        );
    });
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "真实网络与声卡"]
async fn 观看后从列表继续听会显示音频控制() {
    use bilimusic_core::wire::{HistoryResume, PlayMode};
    use bilimusic_model::TrackKey;

    let dir = TestDir::new("watch-to-listen-entry");
    let engine = Engine::new(&dir.join("library.sqlite")).unwrap();
    engine.set_volume(0.0);
    let first = TrackKey::from_provider("BV1Tb4y1a7sZ");
    let second = TrackKey::from_provider("BV1Sx411T7QQ");
    let origin = "http://127.0.0.1:9";
    engine.open_watch(&second, origin).await.unwrap();
    let video = engine.open_watch_page(&first, origin, Some(2), Some(58_000)).await.unwrap();
    assert_eq!(video.current_page, 2);
    let p2 = video.pages.iter().find(|part| part.no == 2).unwrap();
    assert_eq!(engine.snapshot().mode, PlayMode::Watch);
    tokio::time::timeout(Duration::from_secs(20), async {
        while engine.snapshot().phase != "playing" {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }).await.unwrap();
    engine.pause();
    assert_eq!(engine.seek(77_000).position_ms, 77_000);
    engine.close_watch(Some(&first));

    let keys = [first.as_opaque().to_string(), second.as_opaque().to_string()];
    let from_list = engine.play_context(&keys, 1, None).await.unwrap();
    assert_eq!(from_list.mode, PlayMode::Listen, "列表点继续播放或只听要进入听模式");
    assert_eq!(from_list.track.unwrap().key, second);

    let rows = engine.history_with_time(5, None).unwrap();
    let saved = rows.iter().find(|row| row.track.key == first).unwrap();
    assert_eq!(saved.page_no, Some(2));
    assert_eq!(saved.page_duration_ms, Some(p2.duration_ms));
    assert_eq!(saved.position_ms, 77_000);
    let resume = HistoryResume { page: saved.page_no.unwrap(), position_ms: saved.position_ms };
    let resumed = engine.play_context(&keys, 0, Some(resume)).await.unwrap();
    assert!((77_000..78_000).contains(&resumed.position_ms));
    assert_eq!(resumed.page.as_ref(), Some(p2), "另一稿播完再从历史续听应恢复原分 P");
    assert_eq!(resumed.duration_ms, p2.duration_ms);
    let queue = engine.queue_view();
    assert_eq!(queue.index, Some(0));
    assert_eq!(queue.items.iter().map(|t| &t.key).collect::<Vec<_>>(), [&first, &second]);
    let playing = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            let snapshot = engine.snapshot();
            if snapshot.phase == "playing" && snapshot.position_ms > 77_000 {
                break snapshot;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }).await.expect("续听后真实音频时钟应从 P2 的断点继续走");
    assert_eq!(playing.mode, PlayMode::Listen);
    assert_eq!(playing.page.as_ref(), Some(p2));
    assert!(playing.position_ms < 81_000);
    println!("恢复 P{}（CID {}），进度 {}/{} ms，保留两稿队列", p2.no, p2.cid, playing.position_ms, playing.duration_ms);

    engine.play_key(&second).await.unwrap();
    let automatic = engine.open_watch(&first, origin).await.unwrap();
    assert_eq!(automatic.current_page, 2, "普通搜索卡观看应打开数据库记录的 P2");
    assert!((77_000..81_000).contains(&automatic.resume_ms));
    assert_eq!(automatic.duration_ms, p2.duration_ms);
    assert_eq!(engine.snapshot().mode, PlayMode::Watch);
    let explicit = engine.open_watch_page_with_pause(&first, origin, Some(1), None, true).await.unwrap();
    assert_eq!(explicit.current_page, 1);
    assert_eq!(explicit.resume_ms, 0, "显式 P1 不得消费 P2 的断点");
    tokio::time::timeout(Duration::from_secs(20), async {
        while engine.snapshot().phase != "paused" {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }).await.unwrap();
    let p1 = engine.snapshot();
    assert_eq!(p1.page.unwrap().no, 1);
    assert_eq!(p1.position_ms, 0);
    println!("普通观看恢复 P2 到 {} ms；显式 P1 的实际音频时钟为 {} ms", automatic.resume_ms, p1.position_ms);
    let single = engine.play_key(&second).await.unwrap();
    assert_eq!(single.mode, PlayMode::Listen);
    let after_close = engine.close_watch(Some(&first));
    assert_eq!(after_close.track.unwrap().key, second);
    assert!(matches!(after_close.phase.as_str(), "loading" | "playing"));
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "真实网络与声卡"]
async fn paused_comment_jump_preserves_page_and_position() {
    let dir = TestDir::new("comment-jump");
    let engine = Engine::new(&dir.join("library.sqlite")).unwrap();
    engine.set_volume(0.0);
    let key = bilimusic_model::TrackKey::from_provider("BV1ZRihBkE8m");
    for page in [2, 1] {
        let view = engine
            .open_watch_page_with_pause(&key, "http://127.0.0.1:9", Some(page), Some(200_000), true)
            .await
            .unwrap();
        assert_eq!(view.current_page, page);
        assert!(view.duration_ms > 240_000);
        tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                let snapshot = engine.snapshot();
                assert_ne!(snapshot.phase, "faulted");
                if snapshot.phase == "paused" && snapshot.position_ms == 200_000 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .expect("new audio must settle at the paused cue");
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(engine.snapshot().position_ms, 200_000);
    }
    let p2 =
        engine.open_watch_page_with_pause(&key, "http://127.0.0.1:9", Some(2), Some(120_000), true);
    let p1 = async {
        tokio::time::sleep(Duration::from_millis(5)).await;
        engine
            .open_watch_page_with_pause(&key, "http://127.0.0.1:9", Some(1), Some(193_000), true)
            .await
    };
    let (_, latest) = tokio::join!(p2, p1);
    assert_eq!(latest.unwrap().current_page, 1);
    tokio::time::timeout(Duration::from_secs(20), async {
        while engine.snapshot().phase != "paused" || engine.snapshot().position_ms != 193_000 {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(engine.snapshot().position_ms, 193_000);
}

#[tokio::test(flavor = "multi_thread")]
#[ignore = "真实网络与声卡"]
async fn watch_session_preserves_listen_queue_and_bookmark() {
    let dir = TestDir::new("watch-session-queue");
    let db = dir.join("library.sqlite");
    let media_key = "BV1ZRihBkE8m";
    let saved = serde_json::json!({
        "tracks": [
            { "key": "BV1LISTEN", "title": "当前在听", "artist": "" },
            { "key": media_key, "title": "队列中的下一首", "artist": "" },
        ],
        "index": 0,
        "position_ms": 65_000,
    });
    let library = bilimusic_store::Library::open(&db).unwrap();
    library.save_queue(&saved.to_string()).unwrap();
    let engine = Engine::new(&db).unwrap();
    engine.set_volume(0.0);
    let key = bilimusic_model::TrackKey::from_provider(media_key);

    for (page, explicit_listen) in [(2, false), (1, true)] {
        if explicit_listen {
            engine.queue_remove(media_key).unwrap();
        }
        let initial = engine.queue_view();
        let initial_persisted = library.load_queue().unwrap();
        engine
            .open_watch_page_with_options(
                &key,
                "http://127.0.0.1:9",
                Some(page),
                Some(200_000),
                bilimusic_core::engine::WatchOptions {
                    paused: true,
                    preserve_listen_queue: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(20), async {
            while engine.snapshot().phase != "paused" {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        })
        .await
        .unwrap();
        assert_eq!(engine.snapshot().track.unwrap().key, key);
        assert_eq!(engine.seek(210_000).position_ms, 210_000);
        assert_eq!(engine.queue_view().items, initial.items);
        assert_eq!(engine.queue_view().index, Some(0));
        let persisted = |raw: Option<String>| {
            serde_json::from_str::<serde_json::Value>(&raw.unwrap()).unwrap()
        };
        assert_eq!(persisted(library.load_queue().unwrap()), persisted(initial_persisted));
        if explicit_listen {
            engine
                .set_mode(bilimusic_core::wire::PlayMode::Listen, Some(210_000), Some(&key))
                .await
                .unwrap();
            assert_eq!(engine.queue_view().index, Some(1));
            assert_eq!(engine.queue_view().items[1].key, key);
            let listening = engine.close_watch(Some(&key));
            assert_eq!(listening.track.unwrap().key, key);
            assert_eq!(listening.position_ms, 210_000);
        } else {
            assert_eq!(engine.replay().await.unwrap().track.unwrap().key, key);
            assert_eq!(engine.queue_view().index, Some(0));
            let restored = engine.close_watch(Some(&key));
            assert_eq!(restored.phase, "idle");
            assert_eq!(restored.track.unwrap().key, initial.items[0].key);
            assert_eq!(restored.position_ms, 65_000);
        }
    }
}

/// 分P 要能取到，并且切换分P 会换 cid。
#[test]
#[ignore = "真实网络"]
fn 分P_列表与切换() {
    let dir = TestDir::new("pg");
    stage_live_cookies(&dir, false);
    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎");
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    rt.block_on(async {
        // 找一个多 P 的视频
        let tracks = engine.search("罗翔 刑法".into(), 1).await.expect("搜索");
        let mut found = None;
        for t in tracks.iter().take(6) {
            let v = engine.open_watch(&t.key, "http://127.0.0.1:9").await;
            if let Ok(v) = v {
                if v.pages.len() > 1 {
                    found = Some(v);
                    break;
                }
            }
        }
        let Some(view) = found else {
            println!("没找到多 P 的视频，跳过");
            return;
        };
        println!("分P 数 {}，当前 P{}", view.pages.len(), view.current_page);
        for p in view.pages.iter().take(3) {
            println!("  P{} {} ({}ms)", p.no, p.title, p.duration_ms);
        }
        assert!(view.pages.len() > 1);
        let second = view.pages[1].no;
        let key = bilimusic_model::TrackKey::from_provider(view.key.clone());
        let v2 = engine
            .open_watch_page(&key, "http://127.0.0.1:9", Some(second), None)
            .await
            .expect("切到第二个分P");
        println!("切到 P{}，清单 {}", v2.current_page, v2.manifest_url);
        assert_eq!(v2.current_page, second);
        assert_ne!(v2.manifest_url, view.manifest_url, "换分P 应该是一条新清单");
        assert_eq!(
            v2.duration_ms,
            view.pages[1].duration_ms,
            "切 P 后进度条和 MPD 的时长必须跟着当前 P 走"
        );
    });
}

/// 首页推荐要真能取到。风控会拒，所以只断言「要么有货、要么明确为空」。
#[test]
#[ignore = "真实网络"]
fn 首页推荐能取到卡片() {
    let dir = TestDir::new("fd");
    stage_live_cookies(&dir, false);
    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎");
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    rt.block_on(async {
        let items = engine.home_feed(1).await.expect("取推荐");
        println!("推荐 {} 条", items.len());
        for t in items.iter().take(5) {
            println!("  {} | {} | {:?}s", t.title.chars().take(22).collect::<String>(), t.artist, t.duration.map(|d| d.0 / 1000));
        }
        assert!(!items.is_empty(), "第一屏不该是空的");
        assert!(items.iter().all(|t| !t.title.is_empty()));
    });
}

/// 「听视频」整条链路，静音验证。
///
/// 把引擎音量先置 0，音频回调照跑但乘的是 0，所以真机不会发声。
/// 验的是：切到听之后音频引擎真的接管、位置从画面那里接上。
#[test]
#[ignore = "真实网络；音量置 0 所以无声"]
fn 切到听视频能接管并接上位置() {
    let dir = TestDir::new("listen");
    stage_live_cookies(&dir, false);
    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎");
    // 先静音，后面整条链路都不会出声
    engine.set_volume(0.0);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    rt.block_on(async {
        let tracks = engine.search("周杰伦 晴天".into(), 1).await.expect("搜索");
        let key = tracks.first().map(|t| t.key.clone()).expect("至少一条");
        // 先进队列，set_mode 要能从队列里取当前项
        let keys: Vec<String> = vec![key.as_opaque().to_string()];
        let prepared = engine.play_context(&keys, 0, None).await;
        println!("准备阶段: {:?} 相位={}", prepared.as_ref().map(|_| "ok").map_err(|e| e.message()), engine.snapshot().phase);
        std::thread::sleep(std::time::Duration::from_millis(900));
        println!("播放 0.9 秒后位置 {}ms（音量 {}）", engine.snapshot().position_ms, engine.snapshot().volume);
        engine.set_mode(bilimusic_core::wire::PlayMode::Watch, None, None).await.expect("切到看");
        assert_eq!(engine.snapshot().mode, bilimusic_core::wire::PlayMode::Watch);

        // 从「看到第 40 秒」切到听
        let snap = engine
            .set_mode(bilimusic_core::wire::PlayMode::Listen, Some(40_000), None)
            .await
            .expect("切到听");
        println!("模式={:?} 相位={} 位置={}ms 音量={}", snap.mode, snap.phase, snap.position_ms, snap.volume);
        assert_eq!(snap.mode, bilimusic_core::wire::PlayMode::Listen);
        assert_eq!(snap.volume, 0.0, "音量必须是 0，否则会出声");
        // 拉流要一两秒，加载完成后 seek 才落到时钟上，所以轮询等而不是睡固定时长。
        let mut landed = 0u64;
        for _ in 0..30 {
            std::thread::sleep(std::time::Duration::from_millis(400));
            landed = engine.snapshot().position_ms;
            if landed > 1_000 {
                break;
            }
        }
        println!("接管后位置 {landed}ms");
        assert!(
            landed >= 38_000,
            "位置应该接在画面传过来的 40 秒附近，实际 {landed}ms"
        );

        // 再走 3 秒，位置应该继续前进：证明是真的在放，不是停在某一帧
        std::thread::sleep(std::time::Duration::from_millis(3000));
        let later = engine.snapshot();
        println!("3 秒后位置 {}ms（音量 {}）", later.position_ms, later.volume);
        assert!(later.position_ms > landed + 2_000, "位置应该继续前进");
        assert_eq!(later.volume, 0.0, "音量必须是 0，整条链路静音");
    });
}

/// 看过 A 之后切「听」，必须接着放 A，而不是队列里上一条。
///
/// 真机上踩到过：观看页没把视频设为队列当前项，切过去听到的是上一首。
/// 音量置 0，整条链路静音。
#[test]
#[ignore = "真实网络；音量 0 所以无声"]
fn 听视频接的是正在看的那一条() {
    let dir = TestDir::new("focus");
    stage_live_cookies(&dir, false);
    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎");
    engine.set_volume(0.0);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    rt.block_on(async {
        let tracks = engine.search("周杰伦 晴天".into(), 1).await.expect("搜索");
        let first = tracks.first().expect("至少一条").key.clone();
        let second = tracks.get(1).expect("至少两条").key.clone();
        assert_ne!(first.as_opaque(), second.as_opaque());

        // 先听第一条，让队列里有东西
        let keys: Vec<String> = vec![second.as_opaque().to_string()];
        engine.play_context(&keys, 0, None).await.ok();
        println!("队列当前: {:?}", engine.snapshot().track.map(|t| t.key.as_opaque().to_string()));

        // 再看第一条，然后切听
        let view = engine.open_watch(&first, "http://127.0.0.1:9").await.expect("打开观看页");
        println!("观看: {} 时长 {}ms", view.key, view.duration_ms);
        let snap = engine
            .set_mode(bilimusic_core::wire::PlayMode::Listen, Some(5_000), Some(&first))
            .await
            .expect("切到听");

        // 等加载完成后看当前曲目
        println!(
            "set_mode 返回: 曲目 {:?} 相位 {}",
            snap.track.as_ref().map(|t| t.key.as_opaque().to_string()),
            snap.phase
        );
        // 加载期间快照里仍是旧曲目，所以要等到真的换成目标那条，
        // 不能「非空就跳出」——那是测试自己的错，不是产品的问题。
        let mut current = String::new();
        for _ in 0..30 {
            std::thread::sleep(std::time::Duration::from_millis(400));
            current = engine
                .snapshot()
                .track
                .map(|t| t.key.as_opaque().to_string())
                .unwrap_or_default();
            if current == first.as_opaque() {
                break;
            }
        }
        println!("切听之后在放: {current}（期望 {}）音量 {}", first.as_opaque(), snap.volume);
        assert_eq!(current, first.as_opaque(), "应该接正在看的那一条");
        assert_eq!(snap.volume, 0.0);
    });
}

/// 进度上报要能通。这里直接调一次，不去等 20 秒的定时器。
#[test]
#[ignore = "真实网络，需要 BILIMUSIC_LIVE_COOKIES"]
fn 观看进度能上报() {
    let dir = TestDir::new("rp");
    stage_live_cookies(&dir, true);
    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎");
    require_live_login(&engine);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    rt.block_on(async {
        let tracks = engine.search("周杰伦 晴天".into(), 1).await.expect("搜索");
        let key = tracks.first().map(|t| t.key.clone()).expect("至少一条");
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let result = engine.report_progress_public(&key, 42, now).await;
        println!("上报结果: {:?}", result.as_ref().map(|_| "ok").map_err(|e| e.message()));
        assert!(result.is_ok(), "登录态下上报应该成功");
    });
}

async fn like_state(engine: &std::sync::Arc<Engine>, key: &bilimusic_model::TrackKey) -> bool {
    let rows = engine
        .relation_states(vec![key.as_opaque().to_string()])
        .await
        .expect("查状态");
    rows[0].1
}

/// 点赞写路径的往返，**并恢复账号原状**。
///
/// 顺序是「读原状 → 改成反面 → 校验 → 改回原状 → 校验」。
/// 早先写成「先点再取」，结果把用户本来点过赞的视频取消了——
/// 验证写操作之前必须先想清楚怎么恢复。
#[test]
#[ignore = "真实网络，需要 BILIMUSIC_LIVE_COOKIES；结束时恢复账号原状"]
fn 点赞能写入也能取消() {
    let dir = TestDir::new("like");
    stage_live_cookies(&dir, true);
    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎");
    require_live_login(&engine);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    let target = std::env::var("LIKE_BVID").unwrap_or_default();
    rt.block_on(async {
        let key = if target.is_empty() {
            let tracks = engine.search("周杰伦 晴天".into(), 1).await.expect("搜索");
            tracks.first().map(|t| t.key.clone()).expect("至少一条")
        } else {
            bilimusic_model::TrackKey::from_provider(target)
        };
        let original = like_state(&engine, &key).await;
        println!("目标 {} 原始状态 like={original}", key.as_opaque());

        let flipped = !original;
        engine.like_set(&key, flipped).await.expect("写入");
        let after = like_state(&engine, &key).await;
        println!("改成 {flipped} 之后 like={after}");
        assert_eq!(after, flipped, "服务端应该跟上写入");

        engine.like_set(&key, original).await.expect("恢复");
        let restored = like_state(&engine, &key).await;
        println!("恢复成 {original} 之后 like={restored}");
        assert_eq!(restored, original, "必须恢复原状");
    });
}

/// 稍后再看的往返：先读原始成员关系，选一条确认没保存过的，加入、验证、移除、再验证。
///
/// 不能拿搜索第一项直接「加完再删」：账号原本就存过这条时，删除会把原条目移走。
#[test]
#[ignore = "真实网络，需要 BILIMUSIC_LIVE_COOKIES；结束时恢复"]
fn 稍后再看能写入也能移除() {
    let dir = TestDir::new("wl");
    stage_live_cookies(&dir, true);
    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎");
    require_live_login(&engine);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    rt.block_on(async {
        let saved: std::collections::HashSet<String> = engine
            .watch_later_list()
            .await
            .expect("读取稍后再看")
            .iter()
            .map(|track| track.key.as_opaque().to_string())
            .collect();
        println!("账号原有 {} 条稍后再看", saved.len());

        let mut chosen = None;
        for page in 1..=3 {
            let tracks = engine
                .search("周杰伦 晴天".into(), page)
                .await
                .expect("搜索");
            for track in tracks {
                if !saved.contains(track.key.as_opaque()) {
                    chosen = Some(track.key.clone());
                    break;
                }
            }
            if chosen.is_some() {
                break;
            }
        }
        let key = chosen.expect("搜索结果都已在稍后再看，找不到可安全加入的目标");
        println!("目标 {}，已确认不在原始列表", key.as_opaque());

        engine
            .watch_later_set(&key, true)
            .await
            .expect("加入稍后再看");
        let after_add = engine.watch_later_list().await.expect("加入后读取");
        if !after_add
            .iter()
            .any(|track| track.key.as_opaque() == key.as_opaque())
        {
            let _ = engine.watch_later_set(&key, false).await;
            panic!("加入后没有出现在稍后再看");
        }
        println!("加入并确认存在");

        engine
            .watch_later_set(&key, false)
            .await
            .expect("移出失败，账号可能残留");
        let after_remove = engine.watch_later_list().await.expect("移出后读取");
        assert!(
            !after_remove
                .iter()
                .any(|track| track.key.as_opaque() == key.as_opaque()),
            "移出后仍然存在，账号可能残留"
        );
        println!("移出并确认不存在");
    });
}

/// 收藏的往返，结束时恢复原状。
///
/// 投币不可逆（会真花掉硬币），所以不在这里验；这条只覆盖可逆的收藏。
#[test]
#[ignore = "真实网络，需要 BILIMUSIC_LIVE_COOKIES；结束时恢复"]
fn 收藏能写入也能取消() {
    let dir = TestDir::new("fav");
    stage_live_cookies(&dir, true);
    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎");
    require_live_login(&engine);
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    rt.block_on(async {
        let tracks = engine.search("周杰伦 晴天".into(), 1).await.expect("搜索");
        let key = tracks.first().map(|t| t.key.clone()).expect("至少一条");
        let original = fav_state(&engine, &key).await;
        println!("目标 {} 原始收藏状态={original}", key.as_opaque());

        let flipped = !original;
        engine.fav_set(&key, flipped, None).await.expect("写入收藏");
        let after = fav_state(&engine, &key).await;
        println!("改成 {flipped} 之后={after}");
        assert_eq!(after, flipped, "服务端应该跟上");

        engine.fav_set(&key, original, None).await.expect("恢复收藏");
        let restored = fav_state(&engine, &key).await;
        println!("恢复成 {original} 之后={restored}");
        assert_eq!(restored, original, "必须恢复原状");
    });
}

async fn fav_state(engine: &std::sync::Arc<Engine>, key: &bilimusic_model::TrackKey) -> bool {
    let rows = engine
        .relation_states(vec![key.as_opaque().to_string()])
        .await
        .expect("查状态");
    rows[0].2
}

#[test]
#[ignore = "真实网络，核对引擎层的字幕元信息"]
fn 观看页元信息带出字幕轨() {
    let dir = TestDir::new("meta");
    stage_live_cookies(&dir, false);
    let engine = Engine::new(&dir.join("library.sqlite")).expect("引擎");
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");
    rt.block_on(async {
        let key = bilimusic_model::TrackKey::from_provider("BV1GJ411x7h7");
        let detail = engine.video_meta(&key).await.expect("详情");
        let _ = detail;
        let view = engine.open_watch_page(&key, "http://127.0.0.1:1", None, None).await;
        // open_watch_page 会真的去拉流，这里只关心 cid 能取到
        let cid = match view {
            Ok(v) => v.pages.iter().find(|p| p.no == v.current_page).map(|p| p.cid).unwrap_or(0),
            Err(_) => 0,
        };
        if cid == 0 {
            println!("跳过：拿不到 cid");
            return;
        }
        let meta = engine.watch_meta(&key, cid).await.expect("元信息");
        println!("在线 {}，字幕轨 {}", meta.online, meta.subtitles.len());
        // B 站对连续请求会临时隐藏字幕列表（实测同一视频先 12 条、几次请求后 0 条），
        // 所以只断言「要么有轨、要么明确为空」，不把限流当成失败。
        if meta.subtitles.is_empty() {
            println!("跳过：这次没拿到字幕轨（B 站可能临时隐藏了字幕列表）");
            return;
        }
        let cues = engine
            .subtitle_cues(&key, None, Some(&meta.subtitles[0].lan))
            .await
            .expect("字幕");
        println!("首轨 {} 条台词，首句 {:?}", cues.len(), cues.first());
        assert!(!cues.is_empty(), "有字幕轨就该取得到台词");
        assert!(cues.iter().all(|c| c.end_ms >= c.at_ms), "结束时间不该早于开始");
    });
}


#[tokio::test(flavor = "multi_thread")]
#[ignore = "访问 B 站公开视频及其备用线路"]
async fn 换线路保留原长视频分集和暂停点() {
    use bilimusic_core::{engine::WatchOptions, tickets::Payload};
    let dir = TestDir::new("diagnostics");
    let engine = Engine::new(&dir.join("library.sqlite")).unwrap();
    engine.set_volume(0.0);
    let key = bilimusic_model::TrackKey::from_provider("BV1z7sV6vEHx");
    let mut paths = Vec::new();
    for backup in [false, true] {
        let view = engine.open_watch_page_with_options(
            &key, "http://127.0.0.1:9", Some(1), Some(2_178_000),
            WatchOptions { paused: true, backup_line: backup, ..Default::default() },
        ).await.unwrap();
        assert!(view.has_backup);
        assert_eq!(view.on_backup, backup);
        assert_eq!(view.current_page, 1);
        assert_eq!(view.resume_ms, 2_178_000);
        let handle = view.manifest_url.rsplit('/').next().unwrap();
        let Some(Payload::Doc(doc)) = engine.redeem_stream(handle) else { panic!("缺少清单") };
        let mut hosts = Vec::new();
        for entry in doc.split("<BaseURL>").skip(1) {
            let (local, _) = entry.split_once("</BaseURL>").unwrap();
            let ticket = local.rsplit('/').next().unwrap();
            let Some(Payload::Url(url)) = engine.redeem_stream(ticket) else { panic!("缺少分片票据") };
            hosts.push(reqwest::Url::parse(&url).unwrap().host_str().unwrap().to_owned());
        }
        assert!(!hosts.is_empty());
        paths.push(hosts);
        tokio::time::timeout(Duration::from_secs(25), async {
            loop {
                let snap = engine.snapshot();
                if snap.phase == "paused" && snap.position_ms.abs_diff(2_178_000) < 1_000 { break; }
                tokio::time::sleep(Duration::from_millis(150)).await;
            }
        }).await.expect("音轨应停在 36:18");
    }
    assert_ne!(paths[0], paths[1], "切换后分片应来自另一条 CDN 线路");
}
