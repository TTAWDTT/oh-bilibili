//! 系统媒体控制：Mac 控制中心与键盘媒体键、Windows 媒体浮层、Linux MPRIS。
//!
//! souvlaki 在 macOS 上用 NSImage 直接读封面 URL，B 站图床要 Referer，
//! 所以封面先由我们拉到缓存目录再交给它。

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use souvlaki::{
    MediaControlEvent, MediaControls, MediaMetadata, MediaPlayback, MediaPosition, PlatformConfig,
    SeekDirection,
};
use tokio::sync::broadcast::{error::RecvError, Receiver};
use tokio::task::JoinSet;

use bilimusic_core::engine::Engine;
use bilimusic_core::wire::{AppEvent, PlayerSnapshot};

pub struct MediaSession {
    controls: MediaControls,
    engine: Arc<Engine>,
    cache_dir: PathBuf,
}

impl MediaSession {
    pub fn new(
        engine: Arc<Engine>,
        cache_dir: PathBuf,
        hwnd: Option<*mut std::ffi::c_void>,
    ) -> Result<Self, souvlaki::Error> {
        let config = PlatformConfig {
            display_name: "oh-bilibili",
            dbus_name: "dev.bilimusic.oh",
            hwnd,
        };
        let mut controls = MediaControls::new(config)?;
        let seeks = Arc::new(SeekCoalescer::default());
        controls.attach({
            let engine = engine.clone();
            move |event| handle_event_with(event, engine.clone(), &seeks)
        })?;
        Ok(Self {
            controls,
            engine,
            cache_dir,
        })
    }

    pub async fn run(self, events: Receiver<AppEvent>) {
        let Self {
            mut controls,
            engine,
            cache_dir,
        } = self;
        follow_playback(engine, cache_dir, events, |snapshot, cover_url| {
            apply(&mut controls, snapshot, cover_url);
        })
        .await;
    }
}

fn apply(controls: &mut MediaControls, snapshot: Option<&PlayerSnapshot>, cover_url: Option<&str>) {
    let Some((snapshot, track)) =
        snapshot.and_then(|snap| snap.track.as_ref().map(|track| (snap, track)))
    else {
        let _ = controls.set_playback(MediaPlayback::Stopped);
        return;
    };
    let progress = Some(MediaPosition(Duration::from_millis(snapshot.position_ms)));
    let playback = match snapshot.phase.as_str() {
        "playing" => MediaPlayback::Playing { progress },
        "paused" | "loading" => MediaPlayback::Paused { progress },
        _ => MediaPlayback::Stopped,
    };
    let _ = controls.set_metadata(MediaMetadata {
        title: Some(&track.title),
        album: None,
        artist: Some(&track.artist),
        cover_url,
        duration: (snapshot.duration_ms > 0).then(|| Duration::from_millis(snapshot.duration_ms)),
    });
    let _ = controls.set_playback(playback);
}

fn cover_file_url(path: &std::path::Path) -> Option<String> {
    #[cfg(not(windows))]
    {
        reqwest::Url::from_file_path(path).ok().map(String::from)
    }
    #[cfg(windows)]
    {
        // souvlaki 0.9 Windows SMTC 实现直接执行 `url.trim_start_matches("file://")` 并交给
        // WinRT `StorageFile::GetFileFromPathAsync`；RFC 8089 的 `file:///C:/...` 百分号编码会触发 E_INVALIDARG。
        Some(format!("file://{}", path.to_str()?))
    }
}

async fn follow_playback(
    engine: Arc<Engine>,
    cache_dir: PathBuf,
    mut events: Receiver<AppEvent>,
    mut apply: impl FnMut(Option<&PlayerSnapshot>, Option<&str>),
) {
    let mut snapshot: Option<PlayerSnapshot> = None;
    let mut cover_source = None;
    let mut cover_url = None;
    let mut covers = JoinSet::new();
    loop {
        let next = tokio::select! {
            event = events.recv() => match event {
                Ok(AppEvent::State { snapshot }) => Some(snapshot),
                Ok(AppEvent::Stopped) => None,
                Ok(_) => continue,
                Err(RecvError::Lagged(_)) => {
                    events = events.resubscribe();
                    Some(engine.snapshot())
                }
                Err(RecvError::Closed) => break,
            },
            Some(result) = covers.join_next(), if !covers.is_empty() => {
                cover_url = result.ok().flatten();
                if cover_url.is_some() {
                    if let Some(prev) = snapshot.as_mut() {
                        let live = engine.snapshot();
                        if prev.track.is_some()
                            && live.track.as_ref().map(|t| &t.key)
                                == prev.track.as_ref().map(|t| &t.key)
                            && live.phase == prev.phase
                        {
                            *prev = live;
                        }
                    }
                    apply(snapshot.as_ref(), cover_url.as_deref());
                }
                continue;
            }
        };

        let next_cover = next
            .as_ref()
            .and_then(|snap| snap.track.as_ref())
            .and_then(|track| track.cover.as_ref());
        if cover_source.as_ref() != next_cover {
            covers = JoinSet::new();
            cover_url = None;
            cover_source = next_cover.cloned();
            if let Some(url) = cover_source.clone() {
                let engine = engine.clone();
                let cache_dir = cache_dir.clone();
                covers.spawn(async move {
                    let path = engine.cache_cover(&url, &cache_dir).await?;
                    cover_file_url(&path)
                });
            }
        }
        snapshot = next;
        apply(snapshot.as_ref(), cover_url.as_deref());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mv::tests::test_engine;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::{broadcast, mpsc};
    use tokio::time::timeout;

    #[cfg(not(windows))]
    #[test]
    fn 封面本地路径中的空格和中文会做_uri_编码() {
        let path = std::path::Path::new("/Users/test/Library/Application Support/oh-bilibili/封面 1.jpg");
        let uri = cover_file_url(path).expect("生成 file URI");
        assert!(uri.starts_with("file:///Users/test/Library/Application%20Support/"), "{uri}");
        assert!(!uri.contains(' '), "file URI 不应含未编码空格：{uri}");
    }

    #[test]
    fn 系统停止更新播放快照() {
        tauri::async_runtime::block_on(async {
            let (engine, dir) = test_engine();
            let mut events = engine.subscribe();

            handle_event(MediaControlEvent::Stop, engine.clone());

            let snapshot = timeout(Duration::from_secs(2), events.recv())
                .await
                .expect("系统停止事件未更新播放器")
                .unwrap();
            assert!(matches!(snapshot, AppEvent::State { snapshot } if snapshot.phase == "idle"));
            drop(engine);
            std::fs::remove_dir_all(dir).unwrap();
        });
    }

    #[test]
    fn 系统定位写回绝对和相对进度() {
        tauri::async_runtime::block_on(async {
            let (engine, dir) = test_engine();
            engine.queue_append(vec![serde_json::from_value(serde_json::json!({
                "key": "BVtestSeek", "title": "测试进度", "artist": "测试作者", "duration_ms": 90_000
            })).unwrap()]);
            let mut events = engine.subscribe();
            let limit = Duration::from_secs(2);
            for (event, expected) in [
                (MediaControlEvent::SetPosition(MediaPosition(Duration::from_secs(45))), 45_000),
                (MediaControlEvent::SeekBy(SeekDirection::Forward, Duration::from_secs(5)), 50_000),
                (MediaControlEvent::Seek(SeekDirection::Forward), 55_000),
                (MediaControlEvent::Seek(SeekDirection::Backward), 50_000),
                (MediaControlEvent::SeekBy(SeekDirection::Backward, Duration::from_secs(60)), 0),
            ] {
                handle_event(event, engine.clone());
                let snapshot = timeout(limit, async {
                    loop {
                        if let AppEvent::State { snapshot } = events.recv().await.unwrap() {
                            break snapshot;
                        }
                    }
                }).await.unwrap();
                assert_eq!(snapshot.position_ms, expected);
                assert_eq!(snapshot.phase, "idle");
            }
            timeout(limit, async {
                while Arc::strong_count(&engine) > 1 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("媒体定位任务未结束");
            drop(engine);
            std::fs::remove_dir_all(dir).unwrap();
        });
    }

    #[test]
    fn 系统媒体状态在事件积压或封面阻塞时仍更新() {
        tauri::async_runtime::block_on(async {
            let (engine, dir) = test_engine();
            engine.allow_loopback_images_for_test();
            let cache_dir = dir.join("media-covers");
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let cover = format!("http://{}/slow.png", listener.local_addr().unwrap());
            let (events, receiver) = broadcast::channel(2);
            for _ in 0..3 {
                events.send(AppEvent::Stopped).unwrap();
            }
            let (updates, mut observed) = mpsc::unbounded_channel();
            let media = tokio::spawn(follow_playback(
                engine.clone(),
                cache_dir,
                receiver,
                move |snapshot, art| {
                    updates
                        .send((
                            snapshot.map(|snap| snap.phase.clone()),
                            snapshot
                                .and_then(|snap| snap.track.as_ref())
                                .map(|track| track.title.clone()),
                            art.is_some(),
                        ))
                        .unwrap();
                },
            ));
            let limit = Duration::from_secs(2);
            assert_eq!(
                timeout(limit, observed.recv())
                    .await
                    .unwrap()
                    .unwrap()
                    .0
                    .as_deref(),
                Some("idle")
            );

            let mut snapshot = engine.snapshot();
            snapshot.phase = "playing".into();
            snapshot.track = Some(
                serde_json::from_value(serde_json::json!({
                    "key": "BVtestMedia",
                    "title": "测试曲目",
                    "artist": "测试作者",
                    "cover": cover,
                }))
                .unwrap(),
            );
            events
                .send(AppEvent::State {
                    snapshot: snapshot.clone(),
                })
                .unwrap();
            let (mut request, _) = timeout(limit, listener.accept()).await.unwrap().unwrap();
            request.read(&mut [0; 1024]).await.unwrap();
            assert_eq!(
                timeout(limit, observed.recv()).await.unwrap(),
                Some((Some("playing".into()), Some("测试曲目".into()), false)),
            );

            snapshot.phase = "paused".into();
            events.send(AppEvent::State { snapshot }).unwrap();
            assert_eq!(
                timeout(limit, observed.recv()).await.unwrap(),
                Some((Some("paused".into()), Some("测试曲目".into()), false)),
            );

            request.write_all(
                b"HTTP/1.1 200 OK\r\nContent-Length: 16\r\nConnection: close\r\n\r\n\x89PNG\r\n\x1a\n\0\0\0\rIHDR"
            ).await.unwrap();
            assert_eq!(
                timeout(limit, observed.recv()).await.unwrap(),
                Some((Some("paused".into()), Some("测试曲目".into()), true)),
            );
            events.send(AppEvent::Stopped).unwrap();
            assert_eq!(
                timeout(limit, observed.recv()).await.unwrap(),
                Some((None, None, false))
            );
            drop(events);
            media.await.unwrap();
            drop(engine);
            std::fs::remove_dir_all(dir).unwrap();
        });
    }

    #[test]
    fn 封面异步就绪时会读取最新播放进度而不是回弹旧快照() {
        tauri::async_runtime::block_on(async {
            let (engine, dir) = test_engine();
            engine.allow_loopback_images_for_test();
            let cache_dir = dir.join("media-covers");
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let cover = format!("http://{}/cover.png", listener.local_addr().unwrap());
            engine.queue_append(vec![serde_json::from_value(serde_json::json!({
                "key": "BVtestLivePos",
                "title": "进度不回弹",
                "artist": "测试作者",
                "duration_ms": 120_000,
                "cover": cover,
            }))
            .unwrap()]);

            let (events, receiver) = broadcast::channel(8);
            let (updates, mut observed) = mpsc::unbounded_channel();
            let media = tokio::spawn(follow_playback(
                engine.clone(),
                cache_dir,
                receiver,
                move |snapshot, art| {
                    updates
                        .send((snapshot.map(|s| s.position_ms), art.is_some()))
                        .unwrap();
                },
            ));

            let limit = Duration::from_secs(2);
            let initial = engine.snapshot();
            assert_eq!(initial.position_ms, 0);
            events.send(AppEvent::State { snapshot: initial }).unwrap();
            let (mut request, _) = timeout(limit, listener.accept()).await.unwrap().unwrap();
            request.read(&mut [0; 1024]).await.unwrap();
            assert_eq!(timeout(limit, observed.recv()).await.unwrap(), Some((Some(0), false)));

            // 在封面下载期间推进引擎实际位置，封面回来后必须带出最新位置 45_000。
            let _ = engine.seek_async(45_000).await.unwrap();
            request
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 16\r\nConnection: close\r\n\r\n\x89PNG\r\n\x1a\n\0\0\0\rIHDR",
                )
                .await
                .unwrap();
            assert_eq!(
                timeout(limit, observed.recv()).await.unwrap(),
                Some((Some(45_000), true)),
                "封面异步完成后应刷新 engine.snapshot() 以保留最新进度"
            );

            drop(events);
            media.await.unwrap();
            drop(engine);
            std::fs::remove_dir_all(dir).unwrap();
        });
    }
}

#[derive(Default)]
struct SeekCoalescer(std::sync::Mutex<SeekPending>);

#[derive(Default)]
struct SeekPending {
    target: Option<(Option<String>, u64)>,
    in_flight: Option<(Option<String>, u64)>,
    running: bool,
}

struct WorkerGuard {
    seeks: Arc<SeekCoalescer>,
    armed: bool,
}

impl Drop for WorkerGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let mut guard = self.seeks.0.lock().unwrap_or_else(|e| e.into_inner());
        guard.running = false;
        guard.in_flight = None;
        guard.target = None;
    }
}

#[cfg(test)]
fn handle_event(event: MediaControlEvent, engine: Arc<Engine>) {
    static TEST_SEEKS: std::sync::OnceLock<Arc<SeekCoalescer>> = std::sync::OnceLock::new();
    let seeks = TEST_SEEKS.get_or_init(|| Arc::new(SeekCoalescer::default()));
    handle_event_with(event, engine, seeks);
}

fn handle_event_with(event: MediaControlEvent, engine: Arc<Engine>, seeks: &Arc<SeekCoalescer>) {
    match event {
        MediaControlEvent::Play => {
            let phase = engine.snapshot().phase;
            if phase == "playing" || (phase == "loading" && !engine.is_paused()) {
                return;
            }
            tauri::async_runtime::spawn(async move {
                if let Err(error) = engine.toggle_or_load().await {
                    engine.emit_public(AppEvent::Notice { error, op: "播放".into() });
                }
            });
        }
        MediaControlEvent::Pause => {
            engine.pause();
        }
        MediaControlEvent::Stop => {
            engine.stop();
        }
        MediaControlEvent::Toggle => {
            tauri::async_runtime::spawn(async move {
                if let Err(error) = engine.toggle_or_load().await {
                    engine.emit_public(AppEvent::Notice { error, op: "播放".into() });
                }
            });
        }
        MediaControlEvent::Next => {
            tauri::async_runtime::spawn(async move {
                if let Err(error) = engine.next().await {
                    engine.emit_public(AppEvent::Notice {
                        error,
                        op: "播放下一首".into(),
                    });
                }
            });
        }
        MediaControlEvent::Previous => {
            tauri::async_runtime::spawn(async move {
                if let Err(error) = engine.prev().await {
                    engine.emit_public(AppEvent::Notice {
                        error,
                        op: "播放上一首".into(),
                    });
                }
            });
        }
        MediaControlEvent::SetPosition(MediaPosition(position)) => {
            let ms = u64::try_from(position.as_millis()).unwrap_or(u64::MAX);
            schedule_seek(engine, seeks, ms);
        }
        MediaControlEvent::Seek(direction) => {
            seek_by(engine, seeks, direction, Duration::from_secs(5));
        }
        MediaControlEvent::SeekBy(direction, step) => {
            seek_by(engine, seeks, direction, step);
        }
        _ => {}
    }
}

fn seek_by(engine: Arc<Engine>, seeks: &Arc<SeekCoalescer>, direction: SeekDirection, step: Duration) {
    let step_ms = u64::try_from(step.as_millis()).unwrap_or(u64::MAX);
    let (target_key, target_ms) = {
        let mut guard = seeks.0.lock().unwrap_or_else(|e| e.into_inner());
        let snapshot = engine.snapshot();
        let current_key = snapshot.track.as_ref().map(|track| track.key.as_opaque().to_owned());
        let base = guard
            .target
            .as_ref()
            .filter(|(key, _)| *key == current_key)
            .map(|(_, ms)| *ms)
            .or_else(|| {
                guard
                    .in_flight
                    .as_ref()
                    .filter(|(key, _)| *key == current_key)
                    .map(|(_, ms)| *ms)
            })
            .unwrap_or(snapshot.position_ms);
        let raw = match direction {
            SeekDirection::Forward => base.saturating_add(step_ms),
            SeekDirection::Backward => base.saturating_sub(step_ms),
        };
        let clamped = if snapshot.duration_ms > 0 {
            raw.min(snapshot.duration_ms)
        } else {
            raw
        };
        if guard.running {
            guard.target = Some((current_key, clamped));
            return;
        }
        guard.target = None;
        guard.in_flight = Some((current_key.clone(), clamped));
        guard.running = true;
        (current_key, clamped)
    };
    spawn_seek_worker(engine, Arc::clone(seeks), target_key, target_ms);
}

fn schedule_seek(engine: Arc<Engine>, seeks: &Arc<SeekCoalescer>, position_ms: u64) {
    let current_key = {
        let mut guard = seeks.0.lock().unwrap_or_else(|e| e.into_inner());
        let current_key = engine.snapshot().track.map(|track| track.key.as_opaque().to_owned());
        if guard.running {
            guard.target = Some((current_key, position_ms));
            return;
        }
        guard.target = None;
        guard.in_flight = Some((current_key.clone(), position_ms));
        guard.running = true;
        current_key
    };
    spawn_seek_worker(engine, Arc::clone(seeks), current_key, position_ms);
}

fn spawn_seek_worker(
    engine: Arc<Engine>,
    seeks: Arc<SeekCoalescer>,
    initial_key: Option<String>,
    initial_ms: u64,
) {
    tauri::async_runtime::spawn(async move {
        let mut drop_guard = WorkerGuard {
            seeks: Arc::clone(&seeks),
            armed: true,
        };
        let mut next = (initial_key, initial_ms);
        loop {
            let live_key = engine.snapshot().track.map(|track| track.key.as_opaque().to_owned());
            if live_key == next.0 {
                if let Err(error) = engine.seek_async(next.1).await {
                    engine.emit_public(AppEvent::Notice {
                        error,
                        op: "调整播放进度".into(),
                    });
                }
            }
            let maybe_next = {
                let mut guard = seeks.0.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(pending) = guard.target.take() {
                    guard.in_flight = Some(pending.clone());
                    Some(pending)
                } else {
                    guard.in_flight = None;
                    guard.running = false;
                    drop_guard.armed = false;
                    None
                }
            };
            match maybe_next {
                Some(item) => next = item,
                None => break,
            }
        }
    });
}
