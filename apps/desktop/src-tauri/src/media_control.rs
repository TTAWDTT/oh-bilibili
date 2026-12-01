//! 系统媒体控制：Mac 控制中心与键盘媒体键、Windows 媒体浮层、Linux MPRIS。
//!
//! souvlaki 在 macOS 上用 NSImage 直接读封面 URL，B 站图床要 Referer，
//! 所以封面先由我们拉到缓存目录再交给它。

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use souvlaki::{
    MediaControlEvent, MediaControls, MediaMetadata, MediaPlayback, MediaPosition, PlatformConfig,
};
use tokio::sync::Mutex;

use bilimusic_core::engine::Engine;
use bilimusic_core::wire::{AppEvent, PlayerSnapshot};

pub struct MediaSession {
    controls: Mutex<MediaControls>,
    cache_dir: PathBuf,
    http: reqwest::Client,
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
        controls.attach(move |event| handle_event(event, engine.clone()))?;
        Ok(Self {
            controls: Mutex::new(controls),
            cache_dir,
            http: reqwest::Client::new(),
        })
    }

    pub async fn apply(&self, snapshot: &PlayerSnapshot) {
        let Some(track) = snapshot.track.as_ref() else {
            self.clear().await;
            return;
        };
        let cover_path = match track.cover.as_deref() {
            Some(cover) => self.cover_file(cover).await,
            None => None,
        };
        let cover_url = cover_path
            .as_ref()
            .and_then(|path| path.to_str())
            .map(|path| format!("file://{path}"));
        let progress = Some(MediaPosition(Duration::from_millis(snapshot.position_ms)));
        let playback = match snapshot.phase.as_str() {
            "playing" => MediaPlayback::Playing { progress },
            "paused" | "loading" => MediaPlayback::Paused { progress },
            _ => MediaPlayback::Stopped,
        };
        let mut controls = self.controls.lock().await;
        let _ = controls.set_metadata(MediaMetadata {
            title: Some(&track.title),
            album: None,
            artist: Some(&track.artist),
            cover_url: cover_url.as_deref(),
            duration: (snapshot.duration_ms > 0).then(|| Duration::from_millis(snapshot.duration_ms)),
        });
        let _ = controls.set_playback(playback);
    }

    pub async fn clear(&self) {
        let mut controls = self.controls.lock().await;
        let _ = controls.set_playback(MediaPlayback::Stopped);
    }

    async fn cover_file(&self, cover: &str) -> Option<PathBuf> {
        let local = cover.trim_start_matches("file://");
        if !cover.starts_with("http") {
            return Some(PathBuf::from(local));
        }
        let file_name = cover.rsplit('/').next().unwrap_or("cover");
        let path = self.cache_dir.join(file_name.split('?').next().unwrap_or(file_name));
        if path.exists() {
            return Some(path);
        }
        let _ = std::fs::create_dir_all(&self.cache_dir);
        let bytes = self
            .http
            .get(cover)
            .header("Referer", bilimusic_bili::client::REFERER)
            .send()
            .await
            .ok()?
            .bytes()
            .await
            .ok()?;
        std::fs::write(&path, &bytes).ok()?;
        Some(path)
    }
}

fn handle_event(event: MediaControlEvent, engine: Arc<Engine>) {
    match event {
        MediaControlEvent::Play => {
            if engine.snapshot().phase != "playing" {
                engine.toggle();
            }
        }
        MediaControlEvent::Pause => {
            engine.pause();
        }
        MediaControlEvent::Toggle => {
            engine.toggle();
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
        _ => {}
    }
}
