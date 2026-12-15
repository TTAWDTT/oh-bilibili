//! 编排层：把 B 站、曲库、声卡、歌词缝成 UI 能用的命令面。
//!
//! 两条纪律：
//! 1. 扛锁绝不跨 await，所以每个锁都在 await 之前释放。
//! 2. 后台变化发事件，命令成功直接返回结果，UI 不用猜。

use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use bilimusic_audio::{probe_audio, AudioError, Media, Player, PreparedAudio};
use bilimusic_bili::client::SessionCookies;
use bilimusic_bili::media::{MediaPrefix, RemoteMedia};
use bilimusic_bili::{AudioStream, PageRef, Source};
use bilimusic_model::{Millis, Quality, SearchQuery, Track, TrackKey};
use bilimusic_store::{Library, Reaction, ReactionKind, ReactionState, StoredDownload, WatchProgress};

use crate::lyrics::{self, LyricDoc};
use crate::series_audio::{AudioProfile, SeriesAudio};
use crate::state::{LoadToken, PlayerState, Prepared, Queue};
use crate::wire::{
    AppEvent, AuthSnapshot, AuthUser, HistoryEntry, HistoryResume, PlayerSnapshot, QueueView,
    SleepTimer, SyncOutcome, WatchView, WireError,
};

pub mod download_space;
mod next_page;
#[cfg(test)]
mod reliability_tests;
mod output_route;
pub use next_page::VideoHint;
pub use output_route::OutputRoute;

const LOCAL_AUDIO_DECODE_ERROR: &str = "本地音频无法解码，请重试下载";
const WATCH_REFRESH_AFTER_PAUSE: std::time::Duration = std::time::Duration::from_secs(30 * 60);

pub use crate::wire::DownloadView;

pub(crate) fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn unix_time_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

/// 观看页打开的代际门。详情查询可能比后来的打开慢，旧请求不能改队列、
/// 分P、续播点，也不能起播。
#[derive(Default)]
struct WatchGate {
    state: Mutex<WatchGateState>,
}

#[derive(Default)]
struct WatchGateState {
    generation: u64,
    pending: Option<WatchSession>,
    active: Option<WatchSession>,
}

struct WatchSession {
    generation: u64,
    key: String,
    session: Option<String>,
    backup_line: bool,
}

struct WatchOpening<'a> {
    gate: &'a WatchGate,
    generation: u64,
}

impl WatchOpening<'_> {
    fn is_current(&self) -> bool {
        lock(&self.gate.state).pending.as_ref()
            .is_some_and(|open| open.generation == self.generation)
    }

    fn commit<T>(&self, apply: impl FnOnce() -> Result<T, WireError>) -> Result<T, WireError> {
        let mut state = lock(&self.gate.state);
        let pending = state.pending.take_if(|open| open.generation == self.generation)
            .ok_or_else(|| WireError::internal("打开已过期，用户已经切走"))?;
        let value = apply()?;
        state.active = Some(pending);
        Ok(value)
    }
}

impl Drop for WatchOpening<'_> {
    fn drop(&mut self) {
        lock(&self.gate.state).pending.take_if(|open| open.generation == self.generation);
    }
}

impl WatchGate {
    fn begin(&self, key: &str, backup_line: bool, session: Option<String>) -> WatchOpening<'_> {
        let mut state = lock(&self.state);
        state.generation += 1;
        let generation = state.generation;
        state.pending = Some(WatchSession { generation, key: key.to_owned(), session, backup_line });
        WatchOpening { gate: self, generation }
    }

    fn is_key(&self, key: &str) -> bool {
        lock(&self.state).active.as_ref().is_some_and(|open| open.key == key)
    }

    fn backup_line(&self, key: &TrackKey) -> Option<bool> {
        lock(&self.state).active.as_ref()
            .filter(|open| open.key == key.as_opaque())
            .map(|open| open.backup_line)
    }

    fn needs_audio_refresh(&self, playback: &PlayerState, now: std::time::Instant) -> bool {
        let track = match playback {
            PlayerState::Faulted { track, .. } => track,
            PlayerState::Paused { track, since, .. }
                if now.duration_since(*since) >= WATCH_REFRESH_AFTER_PAUSE => track,
            _ => return false,
        };
        self.is_key(track.as_opaque())
    }

    fn cancel(&self) {
        let mut state = lock(&self.state);
        state.pending = None;
        state.active = None;
    }
}

#[cfg(test)]
mod watch_gate_tests {
    use super::{LoadToken, PlayerState, Prepared, WatchGate, WATCH_REFRESH_AFTER_PAUSE};
    use crate::state::Fault;
    use bilimusic_model::{Millis, Quality, TrackKey};
    use std::time::{Duration, Instant};

    #[test]
    fn 旧的打开不能提交且待打开的页面不替换当前页面() {
        let gate = WatchGate::default();
        let first = gate.begin("BV1A", true, None);
        let a = TrackKey::from_provider("BV1A");
        let b = TrackKey::from_provider("BV1B");
        assert!(first.is_current());
        first.commit(|| Ok(())).unwrap();
        assert!(gate.is_key("BV1A"));
        assert_eq!(gate.backup_line(&a), Some(true));

        let second = gate.begin("BV1B", false, None);
        assert!(first.commit::<()>(|| panic!("旧请求仍有效")).is_err());
        assert!(second.is_current());
        assert!(gate.is_key("BV1A"));
        assert!(!gate.is_key("BV1B"));
        assert_eq!(gate.backup_line(&b), None);

        second.commit(|| Ok(())).unwrap();
        assert!(!gate.is_key("BV1A"));
        assert!(gate.is_key("BV1B"));
        assert_eq!(gate.backup_line(&b), Some(false));
    }

    #[test]
    fn 关闭全部会取消当前() {
        let gate = WatchGate::default();
        let generation = gate.begin("BV1A", false, None);
        gate.cancel();
        assert!(!generation.is_current());
        assert!(!gate.is_key("BV1A"));
    }

    #[test]
    fn 当前观看页暂停满三十分钟才重取媒体() {
        let gate = WatchGate::default();
        let track = TrackKey::from_provider("BV1A");
        let generation = gate.begin(track.as_opaque(), true, None);
        generation.commit(|| Ok(())).unwrap();
        let since = Instant::now();
        let paused = PlayerState::Paused {
            token: LoadToken(1),
            track,
            prepared: Prepared { quality: Quality::BEST, duration: Millis(60_000) },
            since,
        };
        let expiry = since + WATCH_REFRESH_AFTER_PAUSE;
        assert!(!gate.needs_audio_refresh(&paused, expiry - Duration::from_millis(1)));
        assert!(gate.needs_audio_refresh(&paused, expiry));
        assert!(!gate.needs_audio_refresh(&paused.clone().play(), expiry));
        let generation = gate.begin("BV1B", false, None);
        generation.commit(|| Ok(())).unwrap();
        assert!(!gate.needs_audio_refresh(&paused, expiry));
    }

    #[test]
    fn 当前观看音轨失败后按播放会沿原线路重取媒体() {
        let gate = WatchGate::default();
        let track = TrackKey::from_provider("BV1A");
        let generation = gate.begin(track.as_opaque(), true, None);
        generation.commit(|| Ok(())).unwrap();
        let faulted = PlayerState::Idle
            .begin_load(LoadToken(1), track.clone())
            .fail(Fault::Network("地址过期".into()));
        assert!(gate.needs_audio_refresh(&faulted, Instant::now()));
        assert_eq!(gate.backup_line(&track), Some(true));
        let generation = gate.begin("BV1B", false, None);
        generation.commit(|| Ok(())).unwrap();
        assert!(!gate.needs_audio_refresh(&faulted, Instant::now()));
    }
}

#[cfg(test)]
mod download_restore_tests {
    include!("engine/download_space_tests.rs");
    use super::{download_key_of, lock, restored_download, Engine};
    use std::time::{Duration, Instant};
    use bilimusic_model::{Track, TrackKey};
    use bilimusic_store::Library;

    fn track(key: &str) -> Track {
        Track {
            key: TrackKey::from_provider(key),
            title: format!("歌 {key}"),
            artist: "某人".into(),
            duration: None,
            cover: None,
            accent: None,
            views: None,
            danmaku: None,
            up_avatar: None,
            up_mid: None,
            tname: None,
            typeid: None,
            pages: None,
        }
    }

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "bilimusic-core-{tag}-{}-{stamp}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 下载完成要过解码探测，测试里落盘的必须是真音频。
    fn audio_fixture() -> &'static [u8] {
        include_bytes!("../../audio/tests/fixtures/fragmented.m4s")
    }

    #[test]
    fn 首次暂停打开分集后退出保存断点并尊重已删历史() {
        use crate::state::Prepared;
        use crate::wire::PlayMode;
        use bilimusic_bili::PageRef;
        use bilimusic_model::{Millis, Quality};

        for delete_history in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let db = dir.path().join("library.sqlite");
            let engine = Engine::open(&db).unwrap();
            let video = track("BVFirstPaused");
            let key = video.key.as_opaque();
            engine.remember(&video);
            *lock(&engine.mode) = PlayMode::Watch;
            *lock(&engine.page) = Some((video.key.clone(), PageRef {
                no: 2, cid: 2, title: "第二集".into(), duration_ms: 45_000,
            }));
            let token = engine.begin_load(&video, false);
            *lock(&engine.pending_resume) = Some((video.key.clone(), 18_000));
            engine.start_paused(
                &mut lock(&engine.state), &video.key, token,
                Prepared { quality: Quality::BEST, duration: Millis(45_000) }, 18_000,
            );
            assert_eq!(engine.snapshot().phase, "paused");
            if delete_history {
                engine.history_delete(key).unwrap();
            }
            engine.shutdown();
            drop(engine);

            let library = Library::open(&db).unwrap();
            let progress = library.watch_progress(&[key.into()]).unwrap();
            if delete_history {
                assert!(progress.is_empty());
                assert_eq!(library.history_resume(key).unwrap(), None);
            } else {
                assert_eq!(progress[key].parts[0].position_ms, 18_000);
                assert_eq!(library.history_resume(key).unwrap(), Some((Some(2), 18_000)));
            }
        }
    }

    #[test]
    fn 打开曲库和设置音量不占用输出设备() {
        let dir = temp_dir("browse-before-audio");
        let engine = Engine::open(&dir.join("library.sqlite")).unwrap();
        assert_eq!(engine.snapshot().phase, "idle");
        engine.set_volume(0.35);
        let player = lock(&engine.player);
        assert_eq!(player.volume(), 0.35);
        assert_eq!(player.device_rate(), 0);
        assert_eq!(player.clock().position_ms(), 0);
        drop(player);
        drop(engine);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[tokio::test]
    #[ignore = "需要真实声卡输出"]
    async fn 本地音频设备错误后可用播放按钮重试() {
        let folder = temp_dir("retry-local-output");
        let db = folder.join("library.sqlite");
        let audio = folder.join("saved.m4s");
        std::fs::write(&audio, audio_fixture()).unwrap();
        let song = track("BVRetryLocal");
        let library = Library::open(&db).unwrap();
        library
            .save_download(&song, audio.to_str(), "done", None)
            .unwrap();
        let engine = Engine::open(&db).unwrap();
        engine.restore_downloads();
        engine.set_volume(0.0);
        engine.remember(&song);
        engine.begin_load(&song, true);
        {
            let mut state = lock(&engine.state);
            *state = std::mem::replace(&mut *state, crate::state::PlayerState::Idle)
                .fail(crate::state::Fault::Decode("没有可用的输出设备".into()));
        }
        assert_eq!(engine.snapshot().phase, "faulted");
        let retry = engine.toggle_or_load().await.unwrap();
        assert_eq!(retry.phase, "loading");
        assert!(retry.local);
        assert_eq!(retry.track.unwrap().key, song.key);
        wait_for(|| engine.promote_loading()).await;
        assert_eq!(engine.snapshot().phase, "playing");
        engine.pause();
        assert_eq!(engine.snapshot().phase, "paused");
        drop(engine);
        std::fs::remove_dir_all(folder).unwrap();
    }

    #[tokio::test]
    async fn 离线本地搜索只读保存会话对应的账号() {
        let dir = temp_dir("local-search-account");
        let engine = Engine::open(&dir.join("library.sqlite")).unwrap();
        let groups = vec![crate::wire::SearchGroup { label: "收藏 · 物理".into(), tracks: vec![track("BVNOTE")] }];
        let serialized = serde_json::to_string(&groups).unwrap();
        engine.library.set_setting("local_search_cloud_17", &serialized).unwrap();
        engine.source.import_cookies(&[("DedeUserID".into(), "17".into()), ("SESSDATA".into(), "fixture".into())]);
        engine.library.upsert_track(&track("BVNOTE")).unwrap();
        engine.mark_search_cloud_changed();
        let found = engine.local_search_catalog(vec!["BVNOTE".into()]).unwrap();
        assert_eq!(found.cloud.unwrap()[0].label, "收藏 · 物理");
        assert!(found.cloud_changed);
        assert_eq!(found.note_tracks[0].key.as_opaque(), "BVNOTE");
        assert!(engine.save_local_search_cloud(18, groups).is_err());
        engine.auth_logout().await;
        assert!(engine.local_search_catalog(Vec::new()).unwrap().cloud.is_none());
        engine.source.import_cookies(&[("DedeUserID".into(), "18".into()), ("SESSDATA".into(), "fixture".into())]);
        assert!(engine.local_search_catalog(Vec::new()).unwrap().cloud.is_none());
        drop(engine);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn 下载记录重开后按磁盘现状恢复() {
        let dir = temp_dir("download-restore");
        let db = dir.join("library.sqlite");
        let audio = dir.join("晴天 [BV1xx411c7mD].m4a");
        std::fs::write(&audio, b"audio").unwrap();
        let gone = dir.join("海底 [BV1yy411c7mE].m4a");

        {
            let library = Library::open(&db).unwrap();
            library
                .save_download(
                    &track("BV1xx411c7mD"),
                    Some(audio.to_str().unwrap()),
                    "done",
                    None,
                )
                .unwrap();
            library
                .save_download(
                    &track("BV1yy411c7mE"),
                    Some(gone.to_str().unwrap()),
                    "done",
                    None,
                )
                .unwrap();
            library
                .save_download(&track("BV1zz411c7mF"), None, "running", None)
                .unwrap();
        }

        let library = Library::open(&db).unwrap();
        let views: Vec<_> = library
            .downloads()
            .unwrap()
            .iter()
            .map(restored_download)
            .collect();
        assert_eq!(views.len(), 3);
        assert_eq!(views[0].state, "done");
        assert_eq!(views[0].path.as_deref(), audio.to_str());
        assert_eq!(views[1].state, "missing");
        assert_eq!(views[2].state, "failed");
        assert_eq!(views[2].error.as_deref(), Some("上次下载被中断"));
        std::fs::remove_dir_all(&dir).ok();
    }

    async fn wait_for(mut ready: impl FnMut() -> bool) {
        let deadline = Instant::now() + Duration::from_secs(15);
        while !ready() {
            assert!(Instant::now() < deadline, "音频操作超时");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    #[tokio::test]
    #[ignore = "需要声卡输出"]
    async fn 合集声音设置重启后随离线音轨恢复() {
        use crate::wire::AudioEffect;
        use bilimusic_bili::{SeasonEpisode, SeasonRef, TrackDetail};
        let folder = temp_dir("series-audio");
        let db = folder.join("library.sqlite");
        let audio = folder.join("voice.m4a");
        std::fs::write(&audio, audio_fixture()).unwrap();
        let first = track("BV1A");
        let second = track("BV1B");
        let standalone = track("BV1C");
        {
            let library = Library::open(&db).unwrap();
            for video in [&first, &second, &standalone] {
                library.save_download(video, audio.to_str(), "done", None).unwrap();
            }
        }

        let engine = Engine::open(&db).unwrap();
        engine.import_default_speed(1.25).unwrap();
        let detail = TrackDetail {
            track: first.clone(), aid: 1, cid: 1, pages: vec![], meta: Default::default(), staff: vec![],
            season: Some(SeasonRef {
                id: 17, title: "访谈".into(), work_count: Some(2),
                episodes: vec![SeasonEpisode {
                    published_at: None,
                    bvid: second.key.as_opaque().into(), title: second.title.clone(),
                    cover: None, duration_ms: 0, views: None,
                }],
            }),
        };
        engine.select_online_audio(&detail);
        assert_eq!(engine.snapshot().speed, 1.25);
        engine.set_audio_effect(AudioEffect::Normalize, true).unwrap();
        engine.set_audio_effect(AudioEffect::Voice, true).unwrap();
        engine.set_speed(1.5).unwrap();
        drop(engine);

        let engine = Engine::open(&db).unwrap();
        engine.restore_downloads();
        engine.set_volume(0.0);
        let same_series = engine.play_local(&second.key).unwrap();
        assert!(same_series.local && same_series.normalize && same_series.voice);
        assert_eq!(same_series.speed, 1.5);
        wait_for(|| engine.promote_loading()).await;
        let other = engine.play_local(&standalone.key).unwrap();
        assert!(!other.normalize && !other.voice);
        assert_eq!(other.speed, 1.25);
        assert_eq!(engine.play_local(&first.key).unwrap().speed, 1.5);
        drop(engine);
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[tokio::test]
    #[ignore = "需要声卡输出"]
    async fn 在线音轨播完后能重播并从拖动位置继续() {
        use crate::state::Prepared;
        use crate::wire::AppEvent;
        use bilimusic_audio::Media;
        use bilimusic_model::{Millis, Quality};

        let dir = temp_dir("online-replay");
        let engine = Engine::open(&dir.join("library.sqlite")).unwrap();
        engine.set_volume(0.0);
        let mut song = track("online-fixture");
        song.duration = Some(Millis(30_000));
        engine.remember(&song);
        engine.select_listen_track(&song);
        let token = engine.begin_load(&song, false);
        engine.load_media(Media::new(std::io::Cursor::new(audio_fixture())), false).unwrap();
        *lock(&engine.pending_prepared) = Some((token, Prepared {
            duration: song.duration.unwrap(),
            quality: Quality::BEST,
        }));
        wait_for(|| engine.promote_loading()).await;

        for restart_by_dragging in [false, true] {
            engine.seek(4_000);
            wait_for(|| engine.reached_track_end()).await;
            engine.finish_track().await;
            assert_eq!(engine.snapshot().phase, "ended");
            engine.next().await.unwrap();
            assert!(matches!(*lock(&engine.state), crate::state::PlayerState::Ended { .. }));
            let rejected = engine.seek_async(25_000).await;
            assert!(rejected.is_err(), "实际音轨只有约 5 秒，不能声称跳到了 25 秒");
            assert_eq!(engine.snapshot().phase, "ended");
            assert!(!lock(&engine.player).clock().is_playing());
            let resumed = if restart_by_dragging {
                engine.seek(2_000)
            } else {
                engine.toggle_or_load().await.unwrap()
            };
            let target = if restart_by_dragging { 2_000 } else { 0 };
            assert_eq!(resumed.phase, "playing");
            assert!((target..target + 300).contains(&resumed.position_ms));
            wait_for(|| engine.snapshot().position_ms > target + 300).await;
        }
        engine.pause();
        let mut events = engine.subscribe();
        let (first, last) = tokio::join!(engine.seek_async(1_800), engine.seek_async(1_000));
        first.unwrap();
        let paused = last.unwrap();
        assert_eq!((paused.phase.as_str(), paused.position_ms), ("paused", 1_000));
        assert_eq!(engine.snapshot().position_ms, 1_000);
        while let Ok(event) = events.try_recv() {
            assert!(!matches!(event, AppEvent::State { .. }), "旧的跳转不能广播到界面");
        }
        drop(engine);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(unix)]
    fn download_helper(_dir: &std::path::Path) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        use std::sync::OnceLock;

        // 复用单一确定路径的进程内测试脚本，避免 macOS 对每次新建可执行脚本做串行 syspolicyd 扫描，
        // 也不在 TMPDIR 留下按 PID/时间戳累积的孤儿目录。
        // download::audio 在 `<dir>/.oh-bilibili-downloads/job-XXX` 下运行，故 `../../source` 指向 `<dir>/source`。
        static HELPER: OnceLock<std::path::PathBuf> = OnceLock::new();
        HELPER
            .get_or_init(|| {
                let helper = std::env::temp_dir().join("oh-bilibili-test-yt-dlp.sh");
                let body = b"#!/bin/sh\nset -e\n[ -f audio ] || cp ../../source audio\nprintf '%s\\n' '\"audio\"'\n";
                if std::fs::read(&helper).ok().as_deref() != Some(body.as_slice()) {
                    let tmp = std::env::temp_dir().join(format!(
                        "oh-bilibili-test-yt-dlp-{}.tmp",
                        std::process::id()
                    ));
                    std::fs::write(&tmp, body).unwrap();
                    std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755)).unwrap();
                    let _ = std::fs::rename(&tmp, &helper);
                    let _ = std::fs::remove_file(&tmp);
                }
                helper
            })
            .clone()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn 合集批量下载在异步入口按顺序完成() {
        use crate::season_follow;

        let dir = temp_dir("season-download-batch");
        let db = dir.join("library.sqlite");
        let helper = dir.join("yt-dlp");
        std::fs::write(
            &helper,
            "#!/bin/sh\nset -e\nsleep 1\n[ -f audio ] || cp \"$(dirname \"$0\")/source\" audio\nprintf '%s\\n' '\"audio\"'\n",
        )
        .unwrap();
        std::fs::set_permissions(
            &helper,
            std::os::unix::fs::PermissionsExt::from_mode(0o755),
        )
        .unwrap();
        std::fs::write(dir.join("source"), include_bytes!("../tests/fixtures/local-playback.m4a"))
            .unwrap();
        let first = track("BV1BATCH");
        let second = track("BV2BATCH");
        let season = crate::wire::SeasonView {
            id: 7,
            title: "批量下载测试".into(),
            work_count: Some(2),
            episodes: [first.clone(), second.clone()]
                .iter()
                .map(|track| crate::wire::SeasonEpisodeView {
                    published_at: None,
                    key: track.key.as_opaque().into(),
                    title: track.title.clone(),
                    cover: None,
                    duration_ms: 60_000,
                    views: None,
                    current: false,
                })
                .collect(),
        };
        let mut follows = Vec::new();
        season_follow::upsert(
            &mut follows,
            &season,
            "UP",
            None,
            first.key.as_opaque(),
            1_000,
        )
        .unwrap();
        season_follow::save(&Library::open(&db).unwrap(), &follows).unwrap();

        let engine = Engine::open(&db).unwrap();
        let first_batch = engine.season_follow_download_remaining_in(7, helper.clone(), dir.clone());
        let second_batch = engine.season_follow_download_remaining_in(7, helper, dir.clone());
        let (first, second) = tokio::join!(first_batch, second_batch);
        assert_eq!(first.unwrap(), 2);
        assert_eq!(second.unwrap(), 0, "同一合集不能重复启动下载任务");
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let downloads = engine.downloads();
                if downloads.len() == 2
                    && downloads
                        .iter()
                        .all(|download| download.state == "done")
                {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("两条合集音频都应下载完成");
        assert_eq!(engine.library.downloads().unwrap().len(), 2);
        drop(engine);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn 删除进行中的下载不会卡住合集后续任务() {
        use crate::season_follow;

        let dir = temp_dir("season-download-remove-running");
        let db = dir.join("library.sqlite");
        let helper = dir.join("yt-dlp");
        std::fs::write(
            &helper,
            "#!/bin/sh\nset -e\ncase \"$*\" in *BV1SLOW*) sleep 2;; esac\n[ -f audio ] || cp \"$(dirname \"$0\")/source\" audio\nprintf '%s\\n' '\"audio\"'\n",
        )
        .unwrap();
        std::fs::set_permissions(
            &helper,
            std::os::unix::fs::PermissionsExt::from_mode(0o755),
        )
        .unwrap();
        std::fs::write(dir.join("source"), include_bytes!("../tests/fixtures/local-playback.m4a"))
            .unwrap();
        let first = track("BV1SLOW");
        let second = track("BV2FAST");
        let season = crate::wire::SeasonView {
            id: 8,
            title: "删除下载测试".into(),
            work_count: Some(2),
            episodes: [first.clone(), second.clone()]
                .iter()
                .map(|track| crate::wire::SeasonEpisodeView {
                    published_at: None,
                    key: track.key.as_opaque().into(),
                    title: track.title.clone(),
                    cover: None,
                    duration_ms: 60_000,
                    views: None,
                    current: false,
                })
                .collect(),
        };
        let mut follows = Vec::new();
        season_follow::upsert(
            &mut follows,
            &season,
            "UP",
            None,
            first.key.as_opaque(),
            1_000,
        )
        .unwrap();
        season_follow::save(&Library::open(&db).unwrap(), &follows).unwrap();

        let engine = Engine::open(&db).unwrap();
        let batch_engine = engine.clone();
        let batch_dir = dir.clone();
        let batch = tokio::spawn(async move {
            batch_engine
                .season_follow_download_remaining_in(8, helper, batch_dir)
                .await
        });
        wait_for(|| {
            engine
                .downloads()
                .iter()
                .any(|download| download.key == first.key.as_opaque() && download.state == "running")
        })
        .await;
        engine
            .download_remove_record(first.key.as_opaque())
            .unwrap();
        let count = tokio::time::timeout(Duration::from_secs(8), batch)
            .await
            .expect("删除运行中的记录后，后续下载不能卡住")
            .unwrap()
            .unwrap();
        assert_eq!(count, 2);
        tokio::time::timeout(Duration::from_secs(8), async {
            while !engine.downloads().iter().any(|download| {
                download.key == second.key.as_opaque() && download.state == "done"
            }) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("后续视频应在后台继续下载完成");
        assert!(
            engine
                .downloads()
                .iter()
                .any(|download| download.key == second.key.as_opaque() && download.state == "done")
        );
        tokio::time::sleep(Duration::from_millis(2_500)).await;
        drop(engine);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn 退出终止下载进程并清理暂存() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::process::Command;

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let stale = crate::download::prepare_staging(root).unwrap().keep();
        fs::write(stale.join("incomplete.part"), b"unfinished").unwrap();
        let own_audio = root.join("私有下载.m4a");
        fs::write(&own_audio, b"keep").unwrap();
        crate::download::clean_staging(root).unwrap();
        assert!(!stale.exists());
        assert_eq!(fs::read(&own_audio).unwrap(), b"keep");
        let helper = root.join("yt-dlp");
        fs::write(&helper, r#"#!/bin/sh
printf incomplete > fragment.part
/bin/sleep 30 &
downloader=$!
printf '%s\n%s\n' "$$" "$downloader" > "$(dirname "$0")/pids"
wait "$downloader"
"#).unwrap();
        fs::set_permissions(&helper, fs::Permissions::from_mode(0o755)).unwrap();
        let db = root.join("library.sqlite");
        let engine = Engine::open(&db).unwrap();
        engine.enqueue_download_with(&track("BV1SHUTDOWN"), helper, root.to_path_buf(), "https://example.com".into()).unwrap();
        let pid_file = root.join("pids");
        wait_for(|| fs::read_to_string(&pid_file).is_ok_and(|text| text.lines().count() == 2)).await;
        let pids = fs::read_to_string(pid_file).unwrap();
        let alive = |pid: &str| {
            let ps = Command::new("ps").args(["-p", pid, "-o", "stat="]).output().unwrap();
            ps.status.success() && !String::from_utf8_lossy(&ps.stdout).trim().starts_with('Z')
        };
        assert!(pids.lines().all(alive));
        engine.shutdown();
        assert!(!pids.lines().any(alive), "退出后下载进程仍在运行");
        assert_eq!(fs::read_dir(root.join(".oh-bilibili-downloads")).unwrap().count(), 0);
        let reopened = Library::open(&db).unwrap();
        assert_eq!(reopened.downloads().unwrap()[0].state, "failed");
        assert_eq!(fs::read(&own_audio).unwrap(), b"keep");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn 取消下载终止进程组清理暂存且保护已完成与重试路径() {
        use std::fs;
        use std::os::unix::fs::PermissionsExt;
        use std::process::Command;

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let helper = root.join("yt-dlp");
        fs::write(&helper, r#"#!/bin/sh
printf incomplete > fragment.part
/bin/sleep 30 &
downloader=$!
printf '%s\n%s\n' "$$" "$downloader" > "$(dirname "$0")/pids"
wait "$downloader"
"#).unwrap();
        fs::set_permissions(&helper, fs::Permissions::from_mode(0o755)).unwrap();
        let db = root.join("library.sqlite");
        let engine = Engine::open(&db).unwrap();

        // 1. 取消进行中的首次下载：终止子进程组、删掉记录、清理暂存目录
        engine
            .enqueue_download_with(&track("BV1CANCELRUN"), helper.clone(), root.to_path_buf(), "https://example.com".into())
            .unwrap();
        let pid_file = root.join("pids");
        wait_for(|| fs::read_to_string(&pid_file).is_ok_and(|text| text.lines().count() == 2)).await;
        let pids = fs::read_to_string(&pid_file).unwrap();
        let alive = |pid: &str| {
            let ps = Command::new("ps").args(["-p", pid, "-o", "stat="]).output().unwrap();
            ps.status.success() && !String::from_utf8_lossy(&ps.stdout).trim().starts_with('Z')
        };
        assert!(pids.lines().all(alive));

        let after_cancel = engine.download_cancel("BV1CANCELRUN").unwrap();
        assert!(after_cancel.is_empty(), "取消未完成下载后列表应移除该记录");
        assert!(!pids.lines().any(alive), "取消后下载子进程组必须退出");
        wait_for(|| fs::read_dir(root.join(".oh-bilibili-downloads")).is_ok_and(|mut it| it.next().is_none())).await;
        assert!(engine.library.downloads().unwrap().is_empty());

        // 2. 对已完成记录调用取消：不删文件也不删记录
        let done_path = root.join("done.m4a");
        fs::write(&done_path, audio_fixture()).unwrap();
        let done_track = track("BV1DONEKEEP");
        engine.library.save_download(&done_track, done_path.to_str(), "done", None).unwrap();
        engine.restore_downloads_in(root);
        let after_done = engine.download_cancel("BV1DONEKEEP").unwrap();
        assert_eq!(after_done.len(), 1);
        assert_eq!(after_done[0].state, "done");
        assert!(done_path.is_file(), "已完成文件不能被取消操作删除");

        // 3. 取消失败重试：保留原有 retry_path 并退回 failed，避免孤立坏文件阻塞后续重试
        let broken = root.join("broken [BV1RETRYCANCEL].m4a");
        fs::write(&broken, b"broken").unwrap();
        let retry_track = track("BV1RETRYCANCEL");
        engine.library.save_download(&retry_track, broken.to_str(), "failed", Some("旧错误")).unwrap();
        engine.restore_downloads_in(root);
        let _ = fs::remove_file(&pid_file);
        engine
            .enqueue_download_with(&retry_track, helper, root.to_path_buf(), "https://example.com".into())
            .unwrap();
        wait_for(|| fs::read_to_string(&pid_file).is_ok_and(|text| text.lines().count() == 2)).await;
        let after_retry_cancel = engine.download_cancel("BV1RETRYCANCEL").unwrap();
        let restored = after_retry_cancel.iter().find(|d| d.key == "BV1RETRYCANCEL").expect("重试取消应保留失败记录");
        assert_eq!(restored.state, "failed");
        assert_eq!(restored.path.as_deref(), broken.to_str());
        assert_eq!(restored.error.as_deref(), Some("下载已取消"));
        engine.shutdown();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn 重试下载生成新文件名后移除原来的坏文件() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("library.sqlite");
        let old = dir.path().join("旧标题 [BVRetry].m4a");
        let new = dir.path().join("audio");
        let song = track("BVRetry");
        std::fs::write(&old, b"broken audio").unwrap();
        std::fs::write(dir.path().join("source"), audio_fixture()).unwrap();
        let engine = Engine::open(&db).unwrap();
        engine.library.save_download(&song, old.to_str(), "failed", None).unwrap();
        engine.restore_downloads();
        engine.enqueue_download_in(&song.key, download_helper(dir.path()), dir.path().to_owned()).unwrap();
        wait_for(|| engine.downloads()[0].state == "done").await;
        assert_eq!(engine.downloads()[0].path.as_deref(), new.to_str());
        assert!(!old.exists());
        assert_eq!(std::fs::read(&new).unwrap(), audio_fixture());
        drop(engine);
        let record = Library::open(&db).unwrap().downloads().unwrap().remove(0);
        assert_eq!((record.state.as_str(), record.path.as_deref()), ("done", new.to_str()));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn 重试无法解码的下载会替换损坏文件() {
        use crate::wire::AppEvent;

        let dir = temp_dir("download-completion");
        let output = dir.join("audio");
        let source = dir.join("source");
        std::fs::write(&source, b"not an audio file").unwrap();
        let helper = download_helper(&dir);
        let engine = Engine::open(&dir.join("library.sqlite")).unwrap();
        let track = track("BV1LOCAL");
        let mut events = engine.subscribe();
        let aac = include_bytes!("../tests/fixtures/local-playback.m4a");
        for expected_state in ["failed", "failed", "done"] {
            let expected_bytes = if expected_state == "done" {
                std::fs::write(&source, aac).unwrap();
                aac.as_slice()
            } else {
                b"not an audio file"
            };
            let running = engine
                .enqueue_download_with(
                    &track,
                    helper.clone(),
                    dir.clone(),
                    format!("https://www.bilibili.com/video/{}", track.key.as_opaque()),
                )
                .unwrap();
            assert_eq!(running.state, "running");
            assert!(matches!(
                events.try_recv().unwrap(),
                AppEvent::Download { view } if view.state == "running"
            ));
            let event = tokio::time::timeout(Duration::from_secs(15), events.recv())
                .await
                .expect("下载完成超时")
                .unwrap();
            let AppEvent::Download { view } = event else {
                panic!("缺少下载完成事件");
            };
            assert_eq!(view.state, expected_state);
            assert_eq!(view.path.as_deref(), output.to_str());
            assert_eq!(std::fs::read(&output).unwrap(), expected_bytes);

            let records = engine.library.downloads().unwrap();
            assert_eq!(records.len(), 1);
            let record = &records[0];
            assert_eq!(record.state, expected_state);
            assert_eq!(record.path.as_deref(), output.to_str());
            if expected_state == "failed" {
                assert!(view.error.as_deref().unwrap().contains("请重试下载"));
                assert_eq!(record.error.as_deref(), view.error.as_deref());
            } else {
                assert!(view.error.is_none());
                assert!(record.error.is_none());
            }
        }
        drop(engine);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn 重试保留可解码文件和完成项并重新下载缺失项() {
        let aac = include_bytes!("../tests/fixtures/local-playback.m4a").as_slice();
        let invalid = b"not an audio file".as_slice();
        for (tag, state, existing, source, expected) in [
            ("retry-valid", "failed", Some(aac), invalid, aac),
            ("retry-done", "done", Some(invalid), aac, invalid),
            ("retry-missing", "failed", None, aac, aac),
            ("retry-missing-done", "done", None, aac, aac),
        ] {
            let dir = temp_dir(tag);
            let output = dir.join("audio");
            if let Some(bytes) = existing {
                std::fs::write(&output, bytes).unwrap();
            }
            std::fs::write(dir.join("source"), source).unwrap();
            let helper = download_helper(&dir);
            let engine = Engine::open(&dir.join("library.sqlite")).unwrap();
            let track = track("BV1LOCAL");
            engine
                .library
                .save_download(&track, output.to_str(), state, None)
                .unwrap();
            engine.restore_downloads();

            let view = engine
                .enqueue_download_with(
                    &track,
                    helper,
                    dir.clone(),
                    format!("https://www.bilibili.com/video/{}", track.key.as_opaque()),
                )
                .unwrap();
            if state == "done" && existing.is_some() {
                assert_eq!(view.state, "done", "{tag}");
            } else {
                assert_eq!(view.state, "running", "{tag}");
                wait_for(|| engine.downloads()[0].state != "running").await;
            }
            assert_eq!(engine.downloads()[0].state, "done", "{tag}");
            assert_eq!(engine.library.downloads().unwrap()[0].state, "done", "{tag}");
            assert_eq!(std::fs::read(&output).unwrap(), expected, "{tag}");
            drop(engine);
            std::fs::remove_dir_all(&dir).unwrap();
        }
    }

    #[tokio::test]
    #[ignore = "需要声卡输出"]
    async fn 本地下载重开后可播放暂停跳转并结束() {
        let dir = temp_dir("local-playback");
        let db = dir.join("library.sqlite");
        let path = dir.join("本地音频.m4a");
        std::fs::write(&path, include_bytes!("../tests/fixtures/local-playback.m4a")).unwrap();
        let local = track("BV1LOCAL");
        let queued = [local.clone(), track("BV2QUEUE")];
        let saved_position = 1_200;
        {
            let library = Library::open(&db).unwrap();
            library
                .save_download(&local, Some(path.to_str().unwrap()), "done", None)
                .unwrap();
            let id = library.upsert_track(&local).unwrap();
            library.push_history(id, saved_position, None).unwrap();
            library
                .save_queue(
                    &serde_json::json!({
                        "tracks": queued,
                        "index": 0,
                        "position_ms": saved_position,
                    })
                    .to_string(),
                )
                .unwrap();
        }
        let engine = Engine::open(&db).unwrap();
        engine.restore_queue();
        engine.restore_downloads();
        engine.set_volume(0.0);

        assert_eq!(engine.downloads()[0].state, "done");
        let loading = engine.play_local(&local.key).unwrap();
        assert_eq!(loading.phase, "loading");
        assert!(loading.local);
        assert_eq!(loading.track.as_ref().unwrap().key, local.key);
        wait_for(|| engine.promote_loading()).await;
        let playing = engine.snapshot();
        assert!(engine.lyrics_get(&local.key).await.is_ok());
        assert_eq!(playing.phase, "playing");
        assert!((saved_position..saved_position + 500).contains(&playing.position_ms));
        assert!(lock(&engine.player).is_started());
        assert!((4_000..=4_200).contains(&playing.duration_ms));
        assert_eq!(playing.track.unwrap().duration, None);
        assert_eq!(engine.history(1).unwrap()[0].key, local.key);
        assert_eq!(
            engine.history_position(local.key.as_opaque()).unwrap(),
            Some(saved_position)
        );

        assert_eq!(engine.pause().phase, "paused");
        let at_end = engine.seek(playing.duration_ms);
        assert_eq!(at_end.phase, "paused");
        assert_eq!(at_end.position_ms, playing.duration_ms - 1);
        let sought = engine.seek(2_200);
        assert_eq!(sought.phase, "paused");
        assert_eq!(sought.position_ms, 2_200);
        assert_eq!(engine.snapshot().position_ms, 2_200);

        let resumed = engine.play_local(&local.key).unwrap();
        assert_eq!(resumed.phase, "playing");
        assert!((2_200..2_450).contains(&resumed.position_ms));
        wait_for(|| engine.snapshot().position_ms > 2_400).await;
        let repeated = engine.play_local(&local.key).unwrap();
        assert_eq!(repeated.phase, "playing");
        assert!(repeated.position_ms > 2_400);

        let sought = engine.seek(1_200);
        assert_eq!(sought.phase, "playing");
        assert!((1_200..1_450).contains(&sought.position_ms));
        wait_for(|| engine.snapshot().position_ms > 1_400).await;
        assert_eq!(engine.pause().phase, "paused");
        wait_for(|| !lock(&engine.player).clock().is_playing()).await;
        assert_eq!(engine.toggle_or_load().await.unwrap().phase, "playing");

        engine.persist_history_progress();
        engine
            .queue_move(queued[1].key.as_opaque(), Some(local.key.as_opaque()))
            .unwrap();
        let saved_queue: serde_json::Value =
            serde_json::from_str(&engine.library.load_queue().unwrap().unwrap()).unwrap();
        assert!(saved_queue["position_ms"].as_u64().unwrap() > 0);
        assert_eq!(saved_queue["index"], 1);
        assert!(engine.history_position(local.key.as_opaque()).unwrap().unwrap() > 0);

        wait_for(|| engine.reached_track_end()).await;
        engine
            .library
            .set_history_position(local.key.as_opaque(), 0, None)
            .unwrap();
        engine.finish_track().await;
        assert_eq!(engine.snapshot().phase, "ended");
        assert!(
            engine.history_position(local.key.as_opaque()).unwrap().unwrap()
                >= playing.duration_ms - 1_000,
            "自然播完必须写入最终进度"
        );
        assert_eq!(engine.queue_view().items, [queued[1].clone(), local.clone()]);
        assert_eq!(engine.queue_view().index, Some(1));

        std::fs::rename(&path, dir.join("移走.m4a")).unwrap();
        assert_eq!(engine.downloads()[0].state, "missing");
        assert!(engine.play_local(&local.key).is_err());
        assert_eq!(engine.snapshot().phase, "ended");
        drop(engine);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    #[ignore = "需要声卡输出"]
    async fn 睡眠定时到期暂停并清空_播完当前停住不重播() {
        use crate::wire::SleepTimer;
        use crate::engine::unix_time_ms;

        let dir = temp_dir("sleep-timer");
        let path = dir.join("本地音频.m4a");
        std::fs::write(&path, include_bytes!("../tests/fixtures/local-playback.m4a")).unwrap();
        let local = track("BV1SLEEP");
        {
            let library = Library::open(&dir.join("library.sqlite")).unwrap();
            library
                .save_download(&local, Some(path.to_str().unwrap()), "done", None)
                .unwrap();
        }
        let engine = Engine::open(&dir.join("library.sqlite")).unwrap();
        engine.restore_downloads();
        engine.set_volume(0.0);
        engine.play_local(&local.key).unwrap();
        wait_for(|| engine.promote_loading()).await;
        assert_eq!(engine.snapshot().phase, "playing");

        let soon = unix_time_ms() as u64 + 60_000;
        assert_eq!(
            engine.set_sleep(Some(SleepTimer::Minutes { ends_at_ms: soon })).sleep,
            Some(SleepTimer::Minutes { ends_at_ms: soon }),
        );
        assert_eq!(engine.snapshot().phase, "playing", "未到点不打断播放");

        let passed = unix_time_ms() as u64 - 1;
        let fired = engine.set_sleep(Some(SleepTimer::Minutes { ends_at_ms: passed }));
        assert_eq!(fired.sleep, None, "到点后清掉定时");
        assert_eq!(fired.phase, "paused", "到点后暂停");
        engine.heartbeat();
        assert_eq!(engine.snapshot().phase, "paused", "心跳不会重复触发");

        engine.set_sleep(Some(SleepTimer::Minutes { ends_at_ms: passed }));
        assert_eq!(engine.snapshot().sleep, None, "本来就暂停时到期也只清掉定时");

        engine.set_repeat("one");
        engine.set_sleep(Some(SleepTimer::EndOfTrack));
        engine.play_local(&local.key).unwrap();
        wait_for(|| engine.reached_track_end()).await;
        engine.finish_track().await;
        let stopped = engine.snapshot();
        assert_eq!(stopped.phase, "ended", "播完当前后停住");
        assert_eq!(stopped.sleep, None, "播完当前后清掉定时");
        assert_eq!(
            engine.toggle().phase, "playing",
            "停住后按播放可以从头重播"
        );

        engine.set_repeat("off");
        drop(engine);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    async fn 睡眠定时渐弱不覆盖音量且取消和到期均恢复() {
        use crate::wire::SleepTimer;
        use crate::engine::unix_time_ms;
        use bilimusic_model::Millis;

        let dir = temp_dir("sleep-fade");
        let engine = Engine::open(&dir.join("library.sqlite")).unwrap();
        let mut song = track("BV1SLEEPFADE");
        song.duration = Some(Millis(120_000));
        engine.remember(&song);
        engine.select_listen_track(&song);
        engine.begin_load(&song, false);
        engine.set_volume(0.8);
        let output = || lock(&engine.player).volume();

        let deadline = unix_time_ms() as u64 + 60_000;
        engine.set_sleep(Some(SleepTimer::Minutes { ends_at_ms: deadline }));
        assert_eq!(output(), 0.8);
        engine.update_sleep_timer(deadline - 15_000);
        assert_eq!(output(), 0.4);
        engine.set_volume(0.0);
        assert_eq!(output(), 0.0);
        assert_eq!(engine.set_volume(0.6).volume, 0.6);
        assert_eq!(output(), 0.3);
        engine.set_sleep(None);
        assert_eq!(output(), 0.6);

        engine.set_speed(2.0).unwrap();
        *lock(&engine.pending_resume) = Some((song.key.clone(), 90_000));
        engine.set_sleep(Some(SleepTimer::EndOfTrack));
        assert_eq!(output(), 0.3, "剩余 30 秒内容在 2 倍速下只有 15 秒");
        engine.set_sleep(Some(SleepTimer::Minutes { ends_at_ms: deadline }));
        assert_eq!(output(), 0.6);
        engine.update_sleep_timer(deadline);
        assert_eq!(engine.snapshot().sleep, None);
        assert_eq!(output(), 0.6);
        engine.set_sleep(Some(SleepTimer::EndOfTrack));
        engine.finish_track().await;
        assert_eq!(engine.snapshot().sleep, None);
        assert_eq!(output(), 0.6, "重播时采用用户的音量");
        drop(engine);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn 睡眠定时_没在播时到期只清掉定时() {
        use crate::engine::unix_time_ms;
        use crate::wire::SleepTimer;

        let dir = temp_dir("sleep-idle");
        let engine = Engine::open(&dir.join("library.sqlite")).unwrap();
        let soon = unix_time_ms() as u64 + 60_000;
        assert_eq!(
            engine.set_sleep(Some(SleepTimer::Minutes { ends_at_ms: soon })).sleep,
            Some(SleepTimer::Minutes { ends_at_ms: soon })
        );
        engine.heartbeat();
        assert_eq!(
            engine.snapshot().sleep,
            Some(SleepTimer::Minutes { ends_at_ms: soon }),
            "没到点心跳不动定时"
        );

        let passed = unix_time_ms() as u64 - 1;
        let fired = engine.set_sleep(Some(SleepTimer::Minutes { ends_at_ms: passed }));
        assert_eq!(fired.sleep, None, "已过期的定时不保留");
        assert_eq!(fired.phase, "idle", "没在播时到期不改相位");
        assert_eq!(engine.set_sleep(Some(SleepTimer::EndOfTrack)).sleep, Some(SleepTimer::EndOfTrack));
        assert_eq!(engine.set_sleep(None).sleep, None, "可以取消");

        drop(engine);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    #[ignore = "需要声卡输出"]
    async fn 本地下载无法解码时通知界面重试() {
        let dir = temp_dir("local-playback-bad-file");
        let db = dir.join("library.sqlite");
        let path = dir.join("本地音频.m4a");
        std::fs::write(&path, b"not an audio file").unwrap();
        let local = track("BV1LOCAL");
        Library::open(&db)
            .unwrap()
            .save_download(&local, Some(path.to_str().unwrap()), "done", None)
            .unwrap();

        let engine = Engine::open(&db).unwrap();
        engine.restore_downloads();
        let mut events = engine.subscribe();
        assert_eq!(engine.downloads()[0].state, "done");

        engine.play_local(&local.key).unwrap();
        wait_for(|| engine.promote_loading()).await;
        assert_eq!(engine.snapshot().phase, "faulted");
        assert_eq!(engine.downloads()[0].state, "failed");
        assert_eq!(engine.library.downloads().unwrap()[0].state, "failed");
        assert!(std::iter::from_fn(|| events.try_recv().ok()).any(|event| {
            matches!(event, crate::wire::AppEvent::Download { view } if view.state == "failed")
        }));
        drop(engine);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[tokio::test]
    #[ignore = "需要声卡输出"]
    async fn 离线队列按顺序连播并在重启后继续() {
        let dir = temp_dir("offline-queue-playback");
        let db = dir.join("library.sqlite");
        let first = track("BV1LOCAL");
        let second = track("BV2LOCAL");
        let first_path = dir.join("第一集.m4a");
        let second_path = dir.join("第二集.m4a");
        let bytes = include_bytes!("../tests/fixtures/local-playback.m4a");
        std::fs::write(&first_path, bytes).unwrap();
        std::fs::write(&second_path, bytes).unwrap();
        Library::open(&db)
            .unwrap()
            .save_download(&first, first_path.to_str(), "done", None)
            .unwrap();
        Library::open(&db)
            .unwrap()
            .save_download(&second, second_path.to_str(), "done", None)
            .unwrap();

        let engine = Engine::open(&db).unwrap();
        engine.restore_downloads();
        engine.set_volume(0.0);
        engine.remember(&first);
        engine.remember(&second);
        let keys = [first.key.as_opaque(), second.key.as_opaque()].map(str::to_string);
        engine.play_local_context(&keys, 0).await.unwrap();
        wait_for(|| engine.promote_loading()).await;
        assert_eq!(engine.snapshot().track.unwrap().key, first.key);
        assert!(engine.snapshot().local);

        let duration = engine.snapshot().duration_ms;
        engine.pause();
        engine.seek(duration);
        engine.toggle_or_load().await.unwrap();
        wait_for(|| engine.reached_track_end()).await;
        engine.finish_track().await;
        wait_for(|| engine.promote_loading()).await;
        let next = engine.snapshot();
        assert_eq!(next.phase, "playing");
        assert_eq!(next.track.unwrap().key, second.key);
        assert!(next.local, "下一条也必须读取本地文件");

        engine.pause();
        engine.shutdown();
        drop(engine);

        let restarted = Engine::open(&db).unwrap();
        restarted.restore_queue();
        restarted.restore_downloads();
        restarted.set_volume(0.0);
        restarted.toggle_or_load().await.unwrap();
        assert!(
            lock(&restarted.pending_prepared).is_some(),
            "恢复后缺少待就绪音频，状态为 {:?}",
            restarted.snapshot()
        );
        tokio::time::timeout(Duration::from_secs(20), async {
            while !restarted.promote_loading() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("恢复后的音频就绪超时");
        let restored = restarted.snapshot();
        assert_eq!(restored.phase, "playing");
        assert_eq!(restored.track.unwrap().key, second.key);
        assert!(restored.local, "重启后仍从本地文件继续");
        restarted.pause();
        restarted.play_queue_index(0).await.unwrap();
        wait_for(|| restarted.promote_loading()).await;
        let selected = restarted.snapshot();
        assert_eq!(selected.track.unwrap().key, first.key);
        assert!(selected.local, "队列点选后仍读本地文件");
        assert_eq!(lock(&restarted.queue).offline_flags(), [true, true]);
        restarted.play_local(&first.key).unwrap();
        assert_eq!(
            lock(&restarted.queue).offline_flags(),
            [true, true],
            "点击当前本地曲目不能清掉合集连播"
        );
        restarted.play_local(&second.key).unwrap();
        assert_eq!(
            lock(&restarted.queue).offline_flags(),
            [false, false],
            "播放另一首本地单曲不能继承合集自动连播"
        );
        drop(restarted);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn 从_yt_dlp_文件名认出键与标题() {
        let path = std::path::Path::new("/tmp/晴天 [BV1xx411c7mD].m4a");
        assert_eq!(
            download_key_of(path),
            Some(("BV1xx411c7mD".into(), "晴天".into()))
        );
        assert_eq!(
            download_key_of(std::path::Path::new("/tmp/晴天.m4a")),
            None
        );
        assert_eq!(
            download_key_of(std::path::Path::new("/tmp/晴天 [BV1xx411c7mD].part")),
            None
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn 升级后重试与删除只操作同一条首集下载() {
        use super::Engine;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let dir = temp_dir("download-legacy-p1");
        let db = dir.join("library.sqlite");
        let video = track("BV1vs411n7TH");
        let legacy = track("BV1vs411n7TH_p1");
        let p2 = track("BV1vs411n7TH_p2");
        let audio = dir.join("歌 [BV1vs411n7TH_p1].m4a");
        let audio_p2 = dir.join("歌 [BV1vs411n7TH_p2].m4a");
        std::fs::write(&audio, audio_fixture()).unwrap();
        std::fs::write(&audio_p2, audio_fixture()).unwrap();
        {
            let library = Library::open(&db).unwrap();
            library.upsert_track(&video).unwrap();
            library
                .save_download(&legacy, audio.to_str(), "done", None)
                .unwrap();
            library
                .save_download(&p2, audio_p2.to_str(), "done", None)
                .unwrap();
        }

        let helper = dir.join("yt-dlp");
        std::fs::write(
            &helper,
            "#!/bin/sh\nprintf '\"歌 [BV1vs411n7TH_p1].m4a\"\\n'\n",
        )
        .unwrap();
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).unwrap();

        let engine = Engine::new(&db).unwrap();
        let restored_keys: Vec<_> = engine
            .downloads()
            .into_iter()
            .map(|item| item.key)
            .collect();
        let enqueued = engine
            .enqueue_download_in(&video.key, helper.clone(), dir.clone())
            .unwrap();
        let legacy_enqueued = engine
            .enqueue_download_in(&legacy.key, helper, dir.clone())
            .unwrap();
        let items = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let items = engine.downloads();
                if items.iter().all(|item| item.state != "running") {
                    break items;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let same_file: Vec<_> = items
            .iter()
            .filter(|item| item.path.as_deref() == audio.to_str())
            .map(|item| item.key.as_str())
            .collect();
        assert_eq!(
            same_file,
            [video.key.as_opaque()],
            "P1 records for the same file"
        );
        assert!(restored_keys.contains(&enqueued.key));
        assert_eq!(legacy_enqueued.key, enqueued.key);
        assert!(!restored_keys
            .iter()
            .any(|key| key == legacy.key.as_opaque()));
        assert_eq!(enqueued.state, "done");
        assert_eq!(std::fs::read(&audio).unwrap(), audio_fixture());

        let rows = Library::open(&db).unwrap().downloads().unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().any(|item| item.key == video.key));
        assert!(rows.iter().any(|item| item.key == p2.key));

        drop(engine);
        let restarted = Engine::new(&db).unwrap();
        assert_eq!(restarted.downloads().len(), 2);
        assert!(restarted
            .downloads()
            .iter()
            .any(|item| item.key == enqueued.key && item.state == "done"));
        restarted.download_delete_audio(&enqueued.key).unwrap();
        drop(restarted);
        assert!(!audio.exists());
        assert!(audio_p2.is_file());

        let restarted = Engine::new(&db).unwrap();
        let items = restarted.downloads();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].key, p2.key.as_opaque());
        assert_eq!(items[0].state, "done");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn 旧首集键从曲库入队时只写一条裸键记录() {
        use super::Engine;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let dir = temp_dir("download-legacy-p1-metadata");
        let helper = dir.join("yt-dlp");
        std::fs::write(
            &helper,
            "#!/bin/sh\ndir=$(dirname \"$0\")\ncp \"$dir/fixture.m4s\" audio.m4a\nprintf '\"audio.m4a\"\\n'\n",
        )
        .unwrap();
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(dir.join("fixture.m4s"), audio_fixture()).unwrap();

        let mut video = track("BV1vs411n7TH");
        video.cover = Some("https://example.com/cover.jpg".into());
        let legacy = track("BV1vs411n7TH_p1");
        let startup_download = track("BV1xx411c7mD");
        for (case, tracks, expected) in [
            ("legacy", [&legacy].as_slice(), &legacy),
            ("canonical", [&video].as_slice(), &video),
            ("both", [&video, &legacy].as_slice(), &video),
        ] {
            let db = dir.join(format!("{case}.sqlite"));
            let library = Library::open(&db).unwrap();
            for track in tracks {
                library.upsert_track(track).unwrap();
            }
            library
                .save_download(&startup_download, None, "failed", None)
                .unwrap();
            let engine = Engine::new(&db).unwrap();
            engine
                .download_remove_record(startup_download.key.as_opaque())
                .unwrap();

            let view = engine
                .enqueue_download_in(&legacy.key, helper.clone(), dir.clone())
                .unwrap();
            assert_eq!(view.key, video.key.as_opaque(), "{case}");
            assert_eq!(view.title, expected.title, "{case}");
            assert_eq!(view.cover, expected.cover, "{case}");
            let items = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let items = engine.downloads();
                    if items.iter().all(|item| item.state != "running") {
                        break items;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            assert_eq!(items.len(), 1, "{case}");
            assert_eq!(items[0].state, "done", "{case}: {:?}", items[0].error);
            let rows = library.downloads().unwrap();
            assert_eq!(rows.len(), 1, "{case}");
            assert_eq!(rows[0].key, video.key, "{case}");
            drop(engine);
            let reopened = Engine::new(&db).unwrap();
            assert_eq!(reopened.downloads()[0].cover, expected.cover, "{case}");
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn 首集旧键与裸键同时存在时保留现有文件() {
        use super::Engine;

        let dir = temp_dir("download-legacy-p1-collision");
        let db = dir.join("library.sqlite");
        let library = Library::open(&db).unwrap();
        let cases = [
            ("BV1xx411c7mD", Some(true), true),
            ("BV1yy411c7mE", Some(false), true),
            ("BV1zz411c7mF", Some(true), false),
            ("BV1cc411c7mG", None, true),
        ];
        let mut expected = Vec::new();
        for (key, canonical_exists, legacy_exists) in cases {
            let audio = dir.join(format!("歌 [{key}_p1].m4a"));
            let missing = dir.join("missing.m4a");
            std::fs::write(&audio, key.as_bytes()).unwrap();
            if let Some(canonical_exists) = canonical_exists {
                let canonical_path = if canonical_exists { &audio } else { &missing };
                library
                    .save_download(&track(key), canonical_path.to_str(), "done", None)
                    .unwrap();
            }
            let legacy_path = if legacy_exists { &audio } else { &missing };
            library
                .save_download(
                    &track(&format!("{key}_p1")),
                    legacy_path.to_str(),
                    "done",
                    None,
                )
                .unwrap();
            expected.push((key, audio));
        }
        let engine = Engine::new(&db).unwrap();
        let views = engine.downloads();
        let rows = library.downloads().unwrap();
        assert_eq!(views.len(), expected.len());
        assert_eq!(rows.len(), expected.len());
        for (key, audio) in expected {
            let view = views.iter().find(|view| view.key == key).unwrap();
            assert_eq!(view.state, "done");
            assert_eq!(view.path.as_deref(), audio.to_str());
            let row = rows.iter().find(|row| row.key.as_opaque() == key).unwrap();
            assert_eq!(row.path.as_deref(), audio.to_str());
            assert_eq!(std::fs::read(&audio).unwrap(), key.as_bytes());
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn 下载分集后恢复并独立删除() {
        use super::Engine;
        use std::os::unix::fs::PermissionsExt;
        use std::time::Duration;

        let dir = temp_dir("download-pages");
        let db = dir.join("library.sqlite");
        let legacy = track("BV1xx411c7mD");
        let legacy_audio = dir.join("晴天 [BV1xx411c7mD].m4a");
        std::fs::write(&legacy_audio, audio_fixture()).unwrap();
        let video = track("BV1vs411n7TH");
        {
            let library = Library::open(&db).unwrap();
            library.upsert_track(&video).unwrap();
            library
                .save_download(&legacy, legacy_audio.to_str(), "done", None)
                .unwrap();
        }
        let helper = dir.join("yt-dlp");
        std::fs::write(dir.join("fixture.m4s"), audio_fixture()).unwrap();
        std::fs::write(
            &helper,
            r#"#!/bin/sh
dir=$(dirname "$0")
for url do :; done
printf '%s\n' "$url" >> "$dir/urls"
case "$url" in
    *'?p=2') id=BV1vs411n7TH_p2 ;;
    *) id=BV1vs411n7TH_p1 ;;
esac
printf '%s\n' "$id" >> "$dir/ids"
file="歌 [$id].m4a"
cp "$dir/fixture.m4s" "$file"
printf '"%s"\n' "$file"
"#,
        )
        .unwrap();
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).unwrap();

        let engine = Engine::new(&db).unwrap();
        let mut paths = Vec::new();
        for page in [1, 2] {
            let key = if page == 1 {
                video.key.clone()
            } else {
                TrackKey::from_provider("BV1vs411n7TH_p2")
            };
            let view = engine
                .enqueue_download_in(&key, helper.clone(), dir.clone())
                .unwrap();
            assert_eq!(view.key, key.as_opaque());
            let finished = tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let item = engine
                        .downloads()
                        .into_iter()
                        .find(|item| item.key == view.key)
                        .unwrap();
                    if item.state != "running" {
                        break item;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .unwrap();
            assert_eq!(finished.state, "done", "{:?}", finished.error);
            let path = std::path::PathBuf::from(finished.path.unwrap());
            let urls = std::fs::read_to_string(dir.join("urls")).unwrap();
            let expected_url = if page == 1 {
                "https://www.bilibili.com/video/BV1vs411n7TH"
            } else {
                "https://www.bilibili.com/video/BV1vs411n7TH?p=2"
            };
            assert_eq!(urls.lines().last(), Some(expected_url), "P{page} 的下载地址");
            let ids = std::fs::read_to_string(dir.join("ids")).unwrap();
            let expected_id = format!("BV1vs411n7TH_p{page}");
            assert_eq!(ids.lines().last(), Some(expected_id.as_str()), "P{page} 的解析结果");
            assert_eq!(
                std::fs::read(&path).unwrap(),
                audio_fixture(),
                "P{page} 落的应该是真音频"
            );
            assert_eq!(download_key_of(&path).unwrap().0, key.as_opaque());
            paths.push((view.key, path));
        }
        assert_ne!(paths[0].0, paths[1].0);
        assert_ne!(paths[0].1, paths[1].1);

        let restored = Engine::new(&db).unwrap();
        let items = restored.downloads();
        assert_eq!(items.len(), 3);
        for (key, path) in &paths {
            let item = items.iter().find(|item| &item.key == key).unwrap();
            assert_eq!(item.state, "done");
            assert_eq!(item.path.as_deref(), path.to_str());
        }
        assert!(items.iter().any(|item| {
            item.key == legacy.key.as_opaque()
                && item.state == "done"
                && item.path.as_deref() == legacy_audio.to_str()
        }));
        let remaining = restored.download_delete_audio(&paths[1].0).unwrap();
        assert_eq!(remaining.len(), 2);
        let p1 = remaining.iter().find(|item| item.key == paths[0].0).unwrap();
        assert_eq!(p1.state, "done");
        assert_eq!(p1.path.as_deref(), paths[0].1.to_str());
        assert!(paths[0].1.is_file());
        assert!(!paths[1].1.exists());
        let remaining = Library::open(&db).unwrap().downloads().unwrap();
        assert_eq!(remaining.len(), 2);
        assert!(remaining.iter().any(|item| item.key.as_opaque() == paths[0].0));
        assert!(remaining.iter().all(|item| item.key.as_opaque() != paths[1].0));
        std::fs::remove_dir_all(&dir).ok();
    }
}

#[cfg(test)]
mod queue_restore_tests {
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::{replace_queue_if_untouched, Engine};
    use crate::state::Queue;
    use bilimusic_model::{Track, TrackKey};
    use bilimusic_store::Library;

    fn track(key: &str) -> Track {
        Track {
            key: TrackKey::from_provider(key),
            title: key.into(),
            artist: String::new(),
            duration: None,
            cover: None,
            accent: None,
            views: None,
            danmaku: None,
            up_avatar: None,
            up_mid: None,
            tname: None,
            typeid: None,
            pages: None,
        }
    }

    fn keys(items: &[Track]) -> Vec<String> {
        items
            .iter()
            .map(|t| t.key.as_opaque().to_string())
            .collect()
    }

    struct SavedQueue(PathBuf);

    impl SavedQueue {
        fn new(tracks: &[Track]) -> Self {
            static NEXT_ID: AtomicU64 = AtomicU64::new(0);
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "bilimusic-queue-restore-{}-{stamp}-{id}",
                std::process::id()
            ));
            std::fs::create_dir(&dir).unwrap();
            let saved = Self(dir);
            let snapshot = serde_json::json!({
                "tracks": tracks,
                "index": 0,
                "position_ms": 65_000,
            });
            Library::open(&saved.db())
                .unwrap()
                .save_queue(&snapshot.to_string())
                .unwrap();
            saved
        }

        fn db(&self) -> PathBuf {
            self.0.join("library.sqlite")
        }

        fn persisted(&self) -> serde_json::Value {
            let json = Library::open(&self.db())
                .unwrap()
                .load_queue()
                .unwrap()
                .unwrap();
            serde_json::from_str(&json).unwrap()
        }
    }

    impl Drop for SavedQueue {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn 重启后续播队列的原分集() {
        use super::{lock, PageRef};

        let song = track("BV1Tb4y1a7sZ");
        let saved = SavedQueue::new(std::slice::from_ref(&song));
        let p2 = PageRef {
            no: 2,
            cid: 22,
            title: "镜音双子版".into(),
            duration_ms: 192_000,
        };
        let restart = || {
            let engine = Engine::open(&saved.db()).unwrap();
            engine.restore_queue();
            engine
        };
        let engine = restart();
        assert_eq!(engine.snapshot().page, None);
        assert_eq!(engine.snapshot().position_ms, 65_000);
        *lock(&engine.page) = Some((song.key.clone(), p2.clone()));
        engine.seek(30_000);
        drop(engine);

        let restarted = restart();
        let snapshot = restarted.snapshot();
        assert_eq!(snapshot.page.as_ref(), Some(&p2));
        assert_eq!(snapshot.position_ms, 30_000);
        assert_eq!(snapshot.duration_ms, 192_000);
        *lock(&restarted.listen_bookmark) = Some(restarted.listen_queue_bookmark());
        *lock(&restarted.page) = None;
        restarted.persist_queue();
        drop(restarted);

        let after_temporary_watch = restart().snapshot();
        assert_eq!(after_temporary_watch.page, Some(p2));
        assert_eq!(after_temporary_watch.position_ms, 30_000);
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "真实网络与声卡"]
    async fn 临时观看后继续听原分集() {
        use super::{lock, WatchOptions};
        use crate::wire::PlayMode;
        use std::time::Duration;

        let saved = SavedQueue::new(&[]);
        let engine = Engine::new(&saved.db()).unwrap();
        engine.set_volume(0.0);
        let x = TrackKey::from_provider("BV1ZRihBkE8m");
        let y = TrackKey::from_provider("BV1GJ411x7h7");
        let origin = "http://127.0.0.1:9";
        let wait_for_phase = |phase| {
            let engine = engine.clone();
            async move {
                tokio::time::timeout(Duration::from_secs(20), async {
                    while engine.snapshot().phase != phase {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                })
                .await
                .unwrap();
            }
        };
        let view = engine
            .open_watch_page_with_pause(&x, origin, Some(2), Some(193_000), true)
            .await
            .unwrap();
        let p2 = view.pages.iter().find(|p| p.no == 2).unwrap();
        assert_ne!(p2.cid, view.pages[0].cid);
        wait_for_phase("paused").await;
        engine
            .set_mode(PlayMode::Listen, Some(193_000), Some(&x))
            .await
            .unwrap();
        engine.close_watch(Some(&x));

        let before = engine.snapshot();
        let audio_load = lock(&engine.state).token();
        let reopened = engine.open_watch_page_with_options(
            &x, origin, Some(2), Some(before.position_ms),
            WatchOptions { continue_audio: true, paused: true, ..Default::default() },
        ).await.unwrap();
        let after = engine.snapshot();
        assert_eq!(reopened.current_page, 2);
        assert_eq!(after.page.as_ref(), Some(p2));
        assert_eq!(after.duration_ms, p2.duration_ms);
        assert_eq!(after.position_ms, before.position_ms);
        assert_eq!(after.phase, "paused");
        assert_eq!(lock(&engine.state).token(), audio_load);
        engine.set_mode(PlayMode::Listen, None, Some(&x)).await.unwrap();
        engine.close_watch(Some(&x));

        let temporary = engine
            .open_watch_page_with_options(
                &y,
                origin,
                None,
                Some(10_000),
                WatchOptions { paused: true, preserve_listen_queue: true, ..Default::default() },
            )
            .await
            .unwrap();
        wait_for_phase("paused").await;
        assert_eq!(engine.active_page(&y).unwrap(), temporary.pages[0]);
        let restored = engine.close_watch(Some(&y));
        assert_eq!(restored.track.unwrap().key, x);
        assert_eq!(restored.position_ms, 193_000);

        engine.toggle_or_load().await.unwrap();
        wait_for_phase("playing").await;
        let resumed = engine.pause();
        assert_eq!(resumed.track.unwrap().key, x);
        assert!((193_000..=196_000).contains(&resumed.position_ms));
        assert_eq!(engine.active_page(&x).as_ref(), Some(p2));
        for at in [254_000, 130_000] {
            let sought = engine.seek(at);
            assert_eq!(sought.phase, "paused");
            assert_eq!(sought.position_ms, at, "暂停时跳转回执应包含解码后的进度");
            assert_eq!(lock(&engine.player).clock().position_ms(), at);
        }
        println!(
            "X P1={} P2={} / Y={} / 恢复位置={}ms",
            view.pages[0].cid, p2.cid, temporary.pages[0].cid, resumed.position_ms
        );
    }

    #[test]
    fn 收件箱追加队列去重并保留当前曲目的续播点() {
        let current = track("BV1");
        let next = track("BV2");
        let last = track("BV3");
        let saved = SavedQueue::new(std::slice::from_ref(&current));
        let engine = Engine::new(&saved.db()).unwrap();
        engine.set_shuffle(true);
        let queue = engine.queue_append(vec![next.clone(), current.clone(), next.clone(), last.clone()]);
        assert_eq!(queue.items, [current.clone(), next.clone(), last]);
        assert_eq!(queue.index, Some(0));
        assert_eq!(engine.track_of(&next.key).unwrap(), next);
        assert!(engine.snapshot().shuffle);
        assert_eq!(engine.snapshot().phase, "idle");
        drop(engine);
        let restored = Engine::new(&saved.db()).unwrap();
        assert_eq!(restored.queue_view().items, queue.items);
        assert_eq!(restored.snapshot().track, Some(current));
        assert_eq!(restored.snapshot().position_ms, 65_000);
        assert!(restored.snapshot().shuffle, "重启后应保持随机播放开关");
        restored.shutdown();
    }

    #[test]
    fn 循环与随机偏好重启后保持() {
        let a = track("BV1");
        let b = track("BV2");
        let saved = SavedQueue::new(&[a.clone(), b.clone()]);
        let engine = Engine::new(&saved.db()).unwrap();
        let snap = engine.set_repeat("one");
        assert_eq!(snap.repeat, "one");
        let snap = engine.set_shuffle(true);
        assert!(snap.shuffle);
        engine.shutdown();
        drop(engine);

        let reopened = Engine::new(&saved.db()).unwrap();
        let snap = reopened.snapshot();
        assert_eq!(snap.repeat, "one", "单曲循环应在重启后保留");
        assert!(snap.shuffle, "随机播放应在重启后保留");
        reopened.queue_clear().unwrap();
        assert!(reopened.snapshot().shuffle, "清空队列后随机偏好仍应保持");
        reopened.queue_undo_clear().unwrap();
        assert!(reopened.snapshot().shuffle, "撤销清空后随机状态仍应保持");
        reopened.shutdown();
    }

    #[test]
    fn 播放前重排其他曲目保持续播点() {
        let a = track("BV1");
        let b = track("BV2");
        let c = track("BV3");
        let saved = SavedQueue::new(&[a.clone(), b.clone(), c.clone()]);
        let db = saved.db();

        let engine = Engine::new(&db).unwrap();
        let before = engine.snapshot();
        let reordered = engine
            .queue_move(c.key.as_opaque(), Some(b.key.as_opaque()))
            .unwrap();
        let after = engine.snapshot();
        let persisted = saved.persisted();
        drop(engine);
        let restarted = Engine::new(&db).unwrap().snapshot();

        assert_eq!(before.phase, "idle");
        assert_eq!(reordered.items, [a.clone(), c, b]);
        assert_eq!(reordered.index, Some(0));
        assert_eq!(persisted["tracks"], serde_json::json!(reordered.items));
        assert_eq!(persisted["index"], serde_json::json!(reordered.index));
        assert_eq!(persisted["position_ms"], 65_000, "重排后落盘的续播点");
        assert_eq!(before.position_ms, 65_000);
        assert_eq!(after.track.as_ref(), Some(&a));
        assert_eq!(after.position_ms, 65_000);
        assert_eq!(restarted.track, Some(a));
        assert_eq!(restarted.position_ms, 65_000);
    }

    #[test]
    fn 当前曲目移到队尾后重启仍从原处续播() {
        let first = track("BV1");
        let second = track("BV2");
        let third = track("BV3");
        let saved = SavedQueue::new(&[first.clone(), second.clone(), third.clone()]);
        let db = saved.db();
        let engine = Engine::new(&db).unwrap();

        let reordered = engine.queue_move(first.key.as_opaque(), None).unwrap();
        assert_eq!(reordered.items, [second, third, first.clone()]);
        assert_eq!(reordered.index, Some(2));
        drop(engine);

        let restarted = Engine::new(&db).unwrap().snapshot();
        assert_eq!(restarted.track, Some(first));
        assert_eq!(restarted.position_ms, 65_000);
    }

    #[test]
    fn 队列快照保存离线标记并兼容旧格式() {
        use super::lock;

        let a = track("BV1OFFLINE");
        let b = track("BV2ONLINE");
        let saved = SavedQueue::new(&[a.clone(), b.clone()]);
        let engine = Engine::new(&saved.db()).unwrap();
        lock(&engine.queue).set_offline(true);
        engine.persist_queue();

        let snapshot: serde_json::Value =
            serde_json::from_str(&engine.library.load_queue().unwrap().unwrap()).unwrap();
        assert_eq!(snapshot["offline"], serde_json::json!([true, true]));

        drop(engine);
        let restarted = Engine::new(&saved.db()).unwrap();
        restarted.restore_queue();
        assert_eq!(lock(&restarted.queue).offline_flags(), [true, true]);

        restarted
            .library
            .save_queue(
                &serde_json::json!({
                    "tracks": [a, b],
                    "index": 0,
                    "position_ms": 0
                })
                .to_string(),
            )
            .unwrap();
        restarted.restore_queue();
        assert_eq!(lock(&restarted.queue).offline_flags(), [false, false]);

        restarted
            .library
            .save_queue(
                &serde_json::json!({
                    "tracks": [a, b],
                    "index": 0,
                    "position_ms": 0,
                    "offline": ["x", true]
                })
                .to_string(),
            )
            .unwrap();
        restarted.restore_queue();
        assert_eq!(
            lock(&restarted.queue).offline_flags(),
            [false, true],
            "异常快照值不能让后续标记错位"
        );
    }

    #[tokio::test]
    async fn 追更列表读取真实历史_取消后保留历史和下载() {
        use crate::season_follow;
        use super::lock;
        let dir = std::env::temp_dir().join(format!(
            "bilimusic-season-follow-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("library.sqlite");
        let first = track("BV1FOLLOW");
        let second = track("BV2FOLLOW");
        let season = crate::wire::SeasonView {
            id: 7,
            title: "追更测试".into(),
            work_count: Some(2),
            episodes: vec![
                crate::wire::SeasonEpisodeView {
                    published_at: None,
                    key: first.key.as_opaque().into(),
                    title: first.title.clone(),
                    cover: None,
                    duration_ms: 60_000,
                    views: None,
                    current: false,
                },
                crate::wire::SeasonEpisodeView {
                    published_at: None,
                    key: second.key.as_opaque().into(),
                    title: second.title.clone(),
                    cover: None,
                    duration_ms: 60_000,
                    views: None,
                    current: false,
                },
            ],
        };
        let mut follows = Vec::new();
        season_follow::upsert(
            &mut follows,
            &season,
            "UP",
            None,
            first.key.as_opaque(),
            1_000,
        )
        .unwrap();
        let library = Library::open(&db).unwrap();
        season_follow::save(&library, &follows).unwrap();
        let audio = dir.join("保留音频.m4a");
        std::fs::write(&audio, b"audio").unwrap();
        let first_id = library.upsert_track(&first).unwrap();
        let second_id = library.upsert_track(&second).unwrap();
        library.push_history(first_id, 60_000, None).unwrap();
        library.push_history(second_id, 30_000, None).unwrap();
        library
            .save_download(&first, audio.to_str(), "done", None)
            .unwrap();

        drop(library);
        let engine = Engine::open(&db).unwrap();
        engine.restore_downloads();
        let mut rich = first.clone();
        rich.pages = Some(3);
        engine.remember(&rich);
        let summaries = engine.season_follow_list().await.unwrap();
        assert_eq!(
            lock(&engine.known).get(first.key.as_opaque()).unwrap().pages,
            Some(3),
            "追更目录不能覆盖已有多 P 信息"
        );
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].watched_count, 1);
        assert_eq!(summaries[0].next.as_ref().unwrap().key, second.key.as_opaque());
        assert_eq!(summaries[0].next.as_ref().unwrap().resume_ms, Some(30_000));

        assert!(engine.season_follow_remove(7).await.unwrap().is_empty());
        assert!(season_follow::load(&engine.library).unwrap().is_empty());
        assert_eq!(
            engine
                .history_positions(&[first.key.as_opaque(), second.key.as_opaque()].map(str::to_string))
                .unwrap(),
            vec![(first.key.as_opaque().to_string(), 60_000), (second.key.as_opaque().to_string(), 30_000)]
        );
        assert_eq!(engine.downloads()[0].state, "done");
        drop(engine);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn 移除当前曲目后新曲目从头开始() {
        let a = track("BV1");
        let b = track("BV2");
        let saved = SavedQueue::new(&[a.clone(), b.clone()]);
        let engine = Engine::new(&saved.db()).unwrap();
        assert_eq!(engine.snapshot().position_ms, 65_000);

        let queue = engine.queue_remove(a.key.as_opaque()).unwrap();
        let snapshot = engine.snapshot();
        let persisted = saved.persisted();
        assert_eq!(queue.items, [b.clone()]);
        assert_eq!(queue.index, Some(0));
        assert_eq!(snapshot.track, Some(b));
        assert_eq!(snapshot.position_ms, 0);
        assert_eq!(persisted["tracks"], serde_json::json!(queue.items));
        assert_eq!(persisted["index"], 0);
        assert_eq!(persisted["position_ms"], 0);
    }

    #[test]
    fn 移除加载中的曲目保持续播点() {
        let a = track("BV1");
        let b = track("BV2");
        let c = track("BV3");
        let saved = SavedQueue::new(&[a.clone(), b.clone(), c.clone()]);
        let engine = Engine::open(&saved.db()).unwrap();
        engine.restore_queue();
        assert_eq!(engine.snapshot().position_ms, 65_000);

        engine.begin_load(&a, false);
        assert_eq!(engine.snapshot().phase, "loading");

        let queue = engine.queue_remove(a.key.as_opaque()).unwrap();
        let snapshot = engine.snapshot();
        let persisted = saved.persisted();
        assert_eq!(queue.items, [b.clone(), c]);
        assert_eq!(queue.index, Some(0));
        assert_eq!(persisted["tracks"], serde_json::json!(queue.items));
        assert_eq!(persisted["index"], serde_json::json!(queue.index));
        assert_eq!(persisted["position_ms"], 0);
        assert_eq!(snapshot.phase, "loading");
        assert_eq!(snapshot.track, Some(a));
        assert_eq!(snapshot.position_ms, 65_000);
        assert_eq!(engine.seek(18_000).position_ms, 18_000);
        assert_eq!(saved.persisted()["position_ms"], 0);

        engine.begin_load(&b, false);
        let snapshot = engine.snapshot();
        assert_eq!(snapshot.phase, "loading");
        assert_eq!(snapshot.track.as_ref(), Some(&b));
        assert_eq!(snapshot.position_ms, 0);
    }

    #[test]
    fn 撤销清空恢复待续播位置() {
        let a = track("BV1");
        let saved = SavedQueue::new(std::slice::from_ref(&a));
        let engine = Engine::new(&saved.db()).unwrap();

        let cleared = engine.queue_clear().unwrap();
        assert!(cleared.items.is_empty());
        assert_eq!(cleared.index, None);
        assert_eq!(engine.snapshot().position_ms, 0);
        let persisted = saved.persisted();
        assert_eq!(persisted["tracks"], serde_json::json!([]));
        assert_eq!(persisted["index"], serde_json::Value::Null);
        assert_eq!(persisted["position_ms"], 0);

        let restored = engine.queue_undo_clear().unwrap();
        let snapshot = engine.snapshot();
        let persisted = saved.persisted();
        assert_eq!(restored.items, [a.clone()]);
        assert_eq!(restored.index, Some(0));
        assert_eq!(snapshot.track, Some(a));
        assert_eq!(snapshot.position_ms, 65_000);
        assert_eq!(persisted["position_ms"], 65_000);
    }

    #[test]
    fn 播放前跳转更新待续播位置() {
        let a = track("BV1");
        let saved = SavedQueue::new(std::slice::from_ref(&a));
        let engine = Engine::new(&saved.db()).unwrap();

        assert_eq!(engine.seek(18_000).position_ms, 18_000);
        assert_eq!(saved.persisted()["position_ms"], 18_000);
        assert_eq!(engine.seek(0).position_ms, 0);
        assert_eq!(saved.persisted()["position_ms"], 0);

        let restarted = Engine::new(&saved.db()).unwrap().snapshot();
        assert_eq!(restarted.track, Some(a));
        assert_eq!(restarted.position_ms, 0);
    }

    #[test]
    fn 后台补全只在队列没被动过时替换() {
        let a = track("BV1");
        let b = track("BV2");
        let c = track("BV3");
        // 旧格式恢复时本地全未命中，补全从空队列开始。
        let mut queue = Queue::from_tracks(&[], 0);
        let generation = queue.generation();

        assert!(replace_queue_if_untouched(
            &mut queue,
            generation,
            &[a.clone(), b.clone(), c.clone()],
            1
        ));
        assert_eq!(queue.items().len(), 3);
        assert_eq!(queue.index(), Some(1), "补全后光标还停在原来那一首");
    }

    #[test]
    fn 用户清空重排或切歌后补全不覆盖() {
        let a = track("BV1");
        let b = track("BV2");
        let c = track("BV3");
        let filled = [a.clone(), b.clone(), c.clone()];

        let mut cleared = Queue::from_tracks(&[a.clone(), b.clone()], 1);
        let generation = cleared.generation();
        cleared.replace_from_tracks(&[], 0);
        assert!(!replace_queue_if_untouched(
            &mut cleared,
            generation,
            &filled,
            1
        ));
        assert_eq!(cleared.items().len(), 0, "清空后不能被补全带回来");

        let mut reordered = Queue::from_tracks(&[b.clone(), a.clone()], 0);
        let generation = reordered.generation();
        let b_id = reordered.entry_id_of("BV2").expect("队列里有 BV2");
        let a_id = reordered.entry_id_of("BV1").expect("队列里有 BV1");
        reordered.move_entry(a_id, Some(b_id));
        assert!(!replace_queue_if_untouched(
            &mut reordered,
            generation,
            &filled,
            0
        ));
        assert_eq!(
            keys(&reordered.items()),
            keys(&[a.clone(), b.clone()]),
            "重排后保持用户顺序"
        );

        let mut switched = Queue::from_tracks(&[a.clone(), b.clone()], 0);
        let generation = switched.generation();
        let b_id = switched.entry_id_of("BV2").expect("队列里有 BV2");
        switched.jump(b_id);
        assert!(!replace_queue_if_untouched(
            &mut switched,
            generation,
            &filled,
            0
        ));
        assert_eq!(switched.index(), Some(1), "切歌后的光标不能被拨回去");
    }

    #[test]
    fn 补全等待期间换歌再清空_迟到的曲目不能落回() {
        let mut queue = Queue::from_tracks(&[], 0);
        let generation = queue.generation();
        // 用户换到 X，再清空；当前值又回到空队列。
        let x_id = queue.push_back(track("BVX"));
        queue.jump(x_id);
        queue.replace_from_tracks(&[], 0);

        assert!(!replace_queue_if_untouched(
            &mut queue,
            generation,
            &[track("BV1"), track("BV2")],
            0
        ));
        assert!(queue.is_empty(), "迟到的 A/B 不能把清空后的队列填回来");
    }

    #[test]
    fn 没补到任何曲目就不替换() {
        let a = track("BV1");
        let mut queue = Queue::from_tracks(&[a], 0);
        let generation = queue.generation();
        assert!(!replace_queue_if_untouched(
            &mut queue,
            generation,
            &[],
            0
        ));
        assert_eq!(queue.items().len(), 1);
    }
}

#[derive(Default)]
pub struct WatchOptions {
    pub backup_line: bool,
    pub paused: bool,
    pub preserve_listen_queue: bool,
    pub continue_audio: bool,
    pub refresh_media: bool,
    pub session: Option<String>,
}

fn watch_start<'a>(
    pages: &'a [PageRef],
    requested: Option<u32>,
    requested_at: Option<u64>,
    history: Option<(Option<u32>, u64)>,
    progress: &WatchProgress,
) -> (Option<&'a PageRef>, u64) {
    let find = |no| pages.iter().find(|p| p.no == no);
    let current = match requested {
        Some(no) => find(no),
        None => progress.last_page.and_then(find),
    }
    .or_else(|| pages.first());
    let no = current.map_or(1, |p| p.no);
    let saved = progress.parts.iter().find(|saved| saved.page == no);
    let at = requested_at
        .filter(|_| requested.map_or(true, |page| page == no))
        .or_else(|| saved.map(|point| point.position_ms))
        .or_else(|| match history {
            Some((None, at)) if requested.is_none() && no == 1 => Some(at),
            _ => None,
        })
        .unwrap_or(0);
    (current, at)
}

fn next_video_part(track: &Track, page: Option<&PageRef>) -> Option<u32> {
    let no = page?.no;
    (no < track.pages.unwrap_or(1)).then(|| no + 1)
}

#[derive(PartialEq, Eq)]
struct PlaybackProgress {
    token: LoadToken,
    key: TrackKey,
    cid: Option<u64>,
    seconds: u64,
}

#[derive(Clone)]
struct QueueBookmark {
    current: Option<(TrackKey, u64)>,
    page: Option<(TrackKey, PageRef)>,
}

struct DecoderSeek {
    receipt: std::sync::mpsc::Receiver<Result<(), AudioError>>,
    token: LoadToken,
    restart: bool,
}

impl DecoderSeek {
    fn wait(self) -> Result<(LoadToken, bool), WireError> {
        self.receipt.recv()
            .map_err(|error| WireError::internal(error.to_string()))?
            .map_err(|error| WireError::internal(error.to_string()))?;
        Ok((self.token, self.restart))
    }
}

struct SeasonDownloadGuard {
    engine: Arc<Engine>,
    id: u64,
}

impl Drop for SeasonDownloadGuard {
    fn drop(&mut self) {
        lock(&self.engine.season_downloads).remove(&self.id);
    }
}

struct PlaybackVolume {
    level: f32,
    sleep_gain: f32,
}

type Recording = (TrackKey, Option<u64>);

enum LyricLookup {
    Pending(Vec<tokio::sync::oneshot::Sender<LyricDoc>>),
    Cached {
        doc: LyricDoc,
        expires_at: Option<std::time::Instant>,
    },
}

struct LyricTask {
    engine: Arc<Engine>,
    recording: Recording,
    result: Option<(LyricDoc, bool)>,
}

impl Drop for LyricTask {
    fn drop(&mut self) {
        let mut cache = lock(&self.engine.lyrics_cache);
        let Some(LyricLookup::Pending(waiters)) = cache.remove(&self.recording) else {
            return;
        };
        let Some((doc, cacheable)) = self.result.take() else { return };
        if cacheable {
            let expires_at = doc.lines.is_empty().then(|| {
                std::time::Instant::now() + std::time::Duration::from_secs(5 * 60)
            });
            cache.insert(self.recording.clone(), LyricLookup::Cached { doc: doc.clone(), expires_at });
        }
        drop(cache);
        for waiter in waiters {
            let _ = waiter.send(doc.clone());
        }
    }
}

pub struct Engine {
    /// 登录 cookie 的落盘位置。凭据只在本机，不上传任何地方。
    cookie_file: std::path::PathBuf,
    source: Source,
    library: Library,
    database_backup: Option<PathBuf>,
    player: Mutex<Player>,
    queue: Mutex<Queue>,
    state: Mutex<PlayerState>,
    local_track: Mutex<Option<TrackKey>>,
    known: Mutex<HashMap<String, Track>>,
    lyrics_cache: Mutex<HashMap<Recording, LyricLookup>>,
    #[cfg(test)]
    lyric_search_url: String,
    token: AtomicU64,
    /// 已经取到、但还没等到声卡首批样本的这一次加载。
    /// 音轨就绪前状态保持 loading，看门狗看到 `is_started()` 后才迁到 playing。
    pending_prepared: Mutex<Option<(LoadToken, Prepared)>>,
    volume: Mutex<PlaybackVolume>,
    audio_profiles: Mutex<SeriesAudio>,
    pending_resume: Mutex<Option<(TrackKey, u64)>>,
    stopped_resume: Mutex<Option<(TrackKey, u64)>>,
    listen_bookmark: Mutex<Option<QueueBookmark>>,
    /// 看模式下当前 P 的 cid。`detail.cid` 永远是第一 P，多 P 视频取音轨
    /// 必须换成用户正在看的那一 P，否则每一集放的都是 P1 的声音。
    page: Mutex<Option<(TrackKey, PageRef)>>,
    repeat: Mutex<String>,
    shuffle_pref: Mutex<bool>,
    sleep: Mutex<Option<SleepTimer>>,
    events: tokio::sync::broadcast::Sender<AppEvent>,
    http: reqwest::Client,
    downloads: Mutex<Vec<DownloadView>>,
    download_jobs: crate::download::DownloadJobs,
    season_follow_gate: tokio::sync::Mutex<()>,
    season_downloads: Mutex<HashSet<u64>>,
    /// 会话当前的渲染目标。看与听共用位置，只有画面这一项不同。
    mode: Mutex<crate::wire::PlayMode>,
    /// 本机代理的票据表。谁能被代理转发的唯一决定处。
    tickets: crate::tickets::Tickets,
    /// 引擎启动时刻，用来给进度事件打时间戳。
    started_at: std::time::Instant,
    playback_started: Mutex<u64>,
    /// 最近一次 load、seek 或续播动作。看门狗在这之后留出缓冲，避免把
    /// 大跨度 seek 的解码停顿误判成网络卡死，然后重载回 0。
    last_transport_at: Mutex<std::time::Instant>,
    /// 队列恢复进度：(已补, 总数)。为 None 表示没有在恢复。
    restoring: Mutex<Option<(usize, usize)>>,
    /// 最近一次清空前的完整队列。只保留一层，供界面上的「撤销」使用。
    cleared_queue: Mutex<Option<Queue>>,
    preloaded_page: Mutex<Option<next_page::PreloadedPage>>,
    watch_gate: WatchGate,
    stopped: AtomicBool,
}

fn direct_seqno(raw: &str) -> Result<u64, WireError> {
    raw.parse::<u64>()
        .ok()
        .filter(|value| *value > 0)
        .ok_or_else(|| WireError::input("cursor", "私信位置无效"))
}

impl Engine {
    pub fn new(db_path: &Path) -> Result<Arc<Engine>, WireError> {
        Self::new_with_source(db_path, Source::new()?)
    }

    fn new_with_source(db_path: &Path, source: Source) -> Result<Arc<Engine>, WireError> {
        let engine = Self::open_with_source(db_path, source)?;
        engine.start_session_refresh();
        engine.restore_queue();
        engine.restore_downloads();
        engine.start_progress_persist();
        engine.start_progress_report();
        engine.start_cookie_persist();
        engine.start_track_end_watch();
        Ok(engine)
    }

    pub fn open(db_path: &Path) -> Result<Arc<Engine>, WireError> {
        Self::open_with_source(db_path, Source::new()?)
    }

    fn open_with_source(db_path: &Path, source: Source) -> Result<Arc<Engine>, WireError> {
        let (library, database_backup) = Library::open_recovering(db_path)?;
        let audio_profiles = SeriesAudio::load(&library)?;
        let initial_repeat = match library.get_setting("player_repeat")?.as_deref() {
            Some("all") => "all",
            Some("one") => "one",
            _ => "off",
        };
        let initial_shuffle = library.get_setting("player_shuffle")?.as_deref() == Some("1");
        let mut initial_queue = Queue::default();
        if initial_shuffle {
            initial_queue.set_shuffle(true);
        }
        let cookie_file = db_path.with_file_name("cookies.json");
        load_cookies(&source, &cookie_file);
        let (events, _) = tokio::sync::broadcast::channel(256);
        Ok(Arc::new(Engine {
            cookie_file,
            source,
            library,
            database_backup,
            player: Mutex::new(Player::default()),
            queue: Mutex::new(initial_queue),
            state: Mutex::new(PlayerState::Idle),
            local_track: Mutex::new(None),
            known: Mutex::new(HashMap::new()),
            lyrics_cache: Mutex::new(HashMap::new()),
            #[cfg(test)]
            lyric_search_url: lyrics::LRCLIB_SEARCH_URL.to_owned(),
            token: AtomicU64::new(0),
            pending_prepared: Mutex::new(None),
            volume: Mutex::new(PlaybackVolume { level: 0.7, sleep_gain: 1.0 }),
            audio_profiles: Mutex::new(audio_profiles),
            pending_resume: Mutex::new(None),
            stopped_resume: Mutex::new(None),
            listen_bookmark: Mutex::new(None),
            page: Mutex::new(None),
            repeat: Mutex::new(initial_repeat.into()),
            shuffle_pref: Mutex::new(initial_shuffle),
            sleep: Mutex::new(None),
            events,
            http: reqwest::Client::builder()
                .connect_timeout(std::time::Duration::from_secs(5))
                .timeout(std::time::Duration::from_secs(12))
                .build()
                .map_err(|error| WireError::internal(error.to_string()))?,
            downloads: Mutex::new(Vec::new()),
            download_jobs: crate::download::DownloadJobs::default(),
            season_follow_gate: tokio::sync::Mutex::new(()),
            season_downloads: Mutex::new(HashSet::new()),
            restoring: Mutex::new(None),
            cleared_queue: Mutex::new(None),
            mode: Mutex::new(crate::wire::PlayMode::Listen),
            tickets: crate::tickets::Tickets::new(),
            started_at: std::time::Instant::now(),
            playback_started: Mutex::default(),
            last_transport_at: Mutex::new(std::time::Instant::now()),
            preloaded_page: Mutex::new(None),
            watch_gate: WatchGate::default(),
            stopped: AtomicBool::new(false),
        }))
    }

    /// 启动后异步补一次设备指纹与登录态。
    ///
    /// 这一步不能塞进 `Engine::new`：断网时网络请求会把 Tauri setup 一起拖住，
    /// 本地曲库也跟着打不开。失败就保持默认的未登录快照，等下一次业务请求
    /// 或用户手动刷新。
    fn start_session_refresh(self: &Arc<Self>) {
        let engine = self.clone();
        std::thread::Builder::new()
            .name("bilimusic-session".into())
            .spawn(move || {
                let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build()
                else {
                    return;
                };
                let _ = rt.block_on(engine.refresh_session());
            })
            .ok();
    }

    /// 进度心跳。只在真的在播时发，UI 不用自己算时间。
    pub fn emit_progress(&self) {
        let snap = self.snapshot();
        if snap.phase == "playing" {
            self.emit(AppEvent::Progress {
                position_ms: snap.position_ms,
                duration_ms: snap.duration_ms,
                level: lock(&self.player).clock().level(),
                sent_at_ms: self.started_at.elapsed().as_millis() as u64,
            });
        }
    }

    pub fn subscribe(&self) -> tokio::sync::broadcast::Receiver<AppEvent> {
        self.events.subscribe()
    }

    fn emit(&self, event: AppEvent) {
        let _ = self.events.send(event);
    }

    /// 系统媒体控制等进程内调用方没有事件发送端，用这个入口报错。
    pub fn emit_public(&self, event: AppEvent) {
        self.emit(event);
    }

    /// 把封面拉到本地，给系统媒体面板用。它只认文件路径，且不会带 B 站要求的 Referer。
    pub async fn cache_cover(&self, url: &str, dir: &Path) -> Option<PathBuf> {
        let local = url.trim_start_matches("file://");
        if !url.starts_with("http") {
            return Some(PathBuf::from(local));
        }
        let url = reqwest::Url::parse(url).ok()?;
        let file_name = url
            .path_segments()?
            .next_back()
            .filter(|name| !name.is_empty())?;
        let path = dir.join(file_name);
        let mut prefix = [0; 12];
        if let Ok(mut file) = File::open(&path) {
            use std::io::Read;
            if file.read_exact(&mut prefix).is_ok() && image_extension(&prefix).is_some() {
                return Some(path);
            }
        }
        let response = self
            .http
            .get(url)
            .header("Referer", bilimusic_bili::client::REFERER)
            .send()
            .await
            .ok()?;
        if !response.status().is_success() {
            return None;
        }
        let bytes = response.bytes().await.ok()?;
        if image_extension(&bytes).is_none() {
            return None;
        }
        std::fs::create_dir_all(dir).ok()?;
        let mut temp = tempfile::Builder::new()
            .prefix(".cover-")
            .tempfile_in(dir)
            .ok()?;
        std::io::Write::write_all(&mut temp, &bytes).ok()?;
        temp.persist(&path).ok()?;
        prune_covers(dir, &path);
        Some(path)
    }

    pub async fn save_original_image(&self, url: &str, dir: &Path) -> Result<PathBuf, WireError> {
        let url = reqwest::Url::parse(url).map_err(|_| WireError::input("url", "图片地址无效"))?;
        if !matches!(url.scheme(), "http" | "https")
            || !url.domain().is_some_and(|host| host.ends_with(".hdslb.com") || host.ends_with(".biliimg.com")) {
            return Err(WireError::input("url", "仅支持保存哔哩哔哩图床的图片"));
        }
        let bytes = self.http.get(url).header("Referer", bilimusic_bili::client::REFERER)
            .send().await.and_then(|response| response.error_for_status())
            .map_err(|e| WireError::internal(format!("下载原图失败：{e}")))?
            .bytes().await.map_err(|e| WireError::internal(format!("读取原图失败：{e}")))?;
        save_image_bytes(&bytes, dir)
    }

    /// 推一次完整快照。相位或模式变了就调它，界面不必轮询。
    fn emit_state(&self) {
        self.emit(AppEvent::State {
            snapshot: self.snapshot(),
        });
    }

    fn remember(&self, track: &Track) {
        lock(&self.known).insert(track.key.as_opaque().to_string(), track.clone());
    }

    fn remember_persisted(&self, track: &Track) {
        lock(&self.known)
            .entry(track.key.as_opaque().to_string())
            .or_insert_with(|| track.clone());
    }

    fn find_track(&self, key: &TrackKey) -> Result<Option<Track>, WireError> {
        if let Some(t) = lock(&self.known).get(key.as_opaque()).cloned() {
            return Ok(Some(t));
        }
        Ok(self.library.track_by_key(key)?)
    }

    fn track_of(&self, key: &TrackKey) -> Result<Track, WireError> {
        self.find_track(key)?
            .ok_or_else(|| WireError::input("key", "这个键还没有对应的曲目"))
    }

    fn next_token(&self) -> LoadToken {
        LoadToken(self.token.fetch_add(1, Ordering::SeqCst) + 1)
    }

    pub async fn search(&self, query: &str, page: u32) -> Result<Vec<Track>, WireError> {
        self.search_ordered(query, page, bilimusic_model::SearchOrder::TotalRank)
            .await
    }

    /// 按分区补齐搜索结果。
    ///
    /// B 站搜索接口已不收 tids，只能靠翻页凑够数量。这里最多翻 `max_pages` 页，
    /// 把命中的都收集起来；频道用不到全量时不至于打爆限速队列。
    /// 按一级分区搜索。`tid` 为 None 表示全站。
    pub async fn search_in_partition(
        &self,
        query: &str,
        page: u32,
        order: bilimusic_model::SearchOrder,
        tid: Option<u32>,
    ) -> Result<Vec<Track>, WireError> {
        self.search_scoped(query, page, order, tid, None).await
    }

    /// 带分区与时长的搜索。
    pub async fn search_scoped(
        &self,
        query: &str,
        page: u32,
        order: bilimusic_model::SearchOrder,
        tid: Option<u32>,
        duration: Option<u32>,
    ) -> Result<Vec<Track>, WireError> {
        Ok(self.search_page(query, page, order, tid, duration).await?.tracks)
    }

    pub async fn search_page(
        &self,
        query: &str,
        page: u32,
        order: bilimusic_model::SearchOrder,
        tid: Option<u32>,
        duration: Option<u32>,
    ) -> Result<bilimusic_model::SearchPage, WireError> {
        let q = SearchQuery::parse(query, page)
            .map_err(|e| WireError::input("query", e.to_string()))?;
        let result = self.source.search_page(&q, order, tid, duration).await?;
        for track in &result.tracks {
            self.remember(track);
        }
        Ok(result)
    }

    #[allow(dead_code)]
    pub async fn search_by_partition(
        &self,
        query: &str,
        page: u32,
        order: bilimusic_model::SearchOrder,
        partition_ids: &[u32],
        max_pages: u32,
    ) -> Result<Vec<Track>, WireError> {
        if partition_ids.is_empty() {
            return self.search_ordered(query, page, order).await;
        }
        let mut out: Vec<Track> = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for extra in 0..max_pages.clamp(1, 4) {
            let p = page + extra;
            let tracks = self.search_ordered(query, p, order).await?;
            if tracks.is_empty() {
                break;
            }
            let before = out.len();
            for t in tracks {
                let hit = t.typeid.map(|id| partition_ids.contains(&id)).unwrap_or(false);
                if hit && seen.insert(t.key.as_opaque().to_string()) {
                    self.remember(&t);
                    out.push(t);
                }
            }
            // 这一页一条都没新增，说明后面也很难再命中，提前收手。
            if out.len() == before {
                break;
            }
        }
        Ok(out)
    }

    pub async fn search_ordered(
        &self,
        query: &str,
        page: u32,
        order: bilimusic_model::SearchOrder,
    ) -> Result<Vec<Track>, WireError> {
        let q = SearchQuery::parse(query, page)
            .map_err(|e| WireError::input("query", e.to_string()))?;
        let tracks = self.source.search_ordered(&q, order).await?;
        for t in &tracks {
            self.remember(t);
        }
        Ok(tracks)
    }

    fn begin_load(&self, track: &Track, local: bool) -> LoadToken {
        lock(&self.audio_profiles).select(track.key.as_opaque());
        *lock(&self.last_transport_at) = std::time::Instant::now();
        let mut state = lock(&self.state);
        {
            let player = lock(&self.player);
            player.stop();
            player.reset_clock();
        }
        self.begin_playback_state(&mut state, track, local)
    }

    fn begin_playback_state(&self, state: &mut PlayerState, track: &Track, local: bool) -> LoadToken {
        let token = self.next_token();
        *lock(&self.pending_prepared) = None;
        *lock(&self.stopped_resume) = None;
        *lock(&self.playback_started) = unix_time_ms() as u64 / 1000;
        *lock(&self.local_track) = local.then(|| track.key.clone());
        *state = std::mem::replace(state, PlayerState::Idle).begin_load(token, track.key.clone());
        token
    }

    /// 播放一首，或换到某一首。取流失败会落进 Faulted 并发 notice。
    pub async fn play_key(self: &Arc<Self>, key: &TrackKey) -> Result<PlayerSnapshot, WireError> {
        self.play_queue_track(key, None).await
    }

    async fn play_queue_track(
        self: &Arc<Self>, key: &TrackKey, resume: Option<HistoryResume>,
    ) -> Result<PlayerSnapshot, WireError> {
        let track = self.track_of(key)?;
        self.persist_history_progress();
        self.watch_gate.cancel();
        *lock(&self.mode) = crate::wire::PlayMode::Listen;
        self.restore_queue_bookmark();
        if !lock(&self.queue).jump_by_key(key) {
            let mut queue = lock(&self.queue);
            queue.set_offline(false);
            let id = queue.insert_next(track.clone());
            queue.jump(id);
        }
        if lock(&self.queue).current().is_some_and(|entry| entry.offline) {
            let snapshot = self.start_local(key, true)?;
            self.persist_queue();
            return Ok(snapshot);
        }
        self.start_playback(&track, None, resume, false).await
    }

    pub async fn play_queue_index(
        self: &Arc<Self>,
        index: usize,
    ) -> Result<PlayerSnapshot, WireError> {
        let key = lock(&self.queue)
            .jump_index(index)
            .cloned()
            .ok_or_else(|| WireError::input("index", "队列位置无效"))?;
        let snapshot = self.play_queue_track(&key, None).await?;
        self.persist_queue();
        Ok(snapshot)
    }

    async fn start_playback(
        self: &Arc<Self>,
        track: &Track,
        watch_duration: Option<Millis>,
        history_resume: Option<HistoryResume>,
        backup_line: bool,
    ) -> Result<PlayerSnapshot, WireError> {
        let token = self.begin_online_playback(track);
        let result = self.fetch_and_load(&track.key, token, history_resume.map(|r| r.page), backup_line).await;
        self.finish_playback(track, token, watch_duration, history_resume, result)
    }

    fn begin_online_playback(&self, track: &Track) -> LoadToken {
        self.discard_resume_for_other_track(Some(&track.key));
        let token = self.begin_load(track, false);
        self.emit(AppEvent::Buffering {
            track: track.clone(),
            position_ms: self.pending_resume_for(&track.key).unwrap_or(0),
        });
        token
    }

    fn finish_playback(
        self: &Arc<Self>,
        track: &Track,
        token: LoadToken,
        watch_duration: Option<Millis>,
        history_resume: Option<HistoryResume>,
        result: Result<Prepared, WireError>,
    ) -> Result<PlayerSnapshot, WireError> {
        let key = &track.key;
        let mut state = lock(&self.state);
        if state.token() != Some(token) {
            return Err(WireError::internal("加载已过期，用户点了别的"));
        }
        match result {
            Ok(prepared) => {
                let resume = match history_resume {
                    Some(target) if self.active_page(key).is_some_and(|p| p.no == target.page) => target.position_ms,
                    Some(_) => 0,
                    None => self.pending_resume_for(key).unwrap_or(0),
                };
                // 夹到曲目时长以内：快照是外部输入，旧版本写坏过的位置（实测存过
                // 42:02 而歌只有 2:17）不该把播放器 seek 到不存在的地方。
                let bounded = match (watch_duration, prepared.duration) {
                    (Some(d), _) if d.0 > 0 => resume.min(d.0),
                    (_, d) if d.0 > 0 => resume.min(d.0.saturating_sub(1000)),
                    _ => resume,
                };
                if history_resume.is_some() {
                    *lock(&self.pending_resume) = Some((key.clone(), bounded));
                }
                if bounded > 0 {
                    lock(&self.player).seek(bounded);
                }
                *lock(&self.last_transport_at) = std::time::Instant::now();
                // 取流完成不等于声卡已经出声。状态先留在 loading，看门狗看到
                // `Player::is_started()` 后才迁到 playing；否则首段等待期间
                // 就会显示「正在播放」而位置一直是 0。
                *lock(&self.pending_prepared) = Some((token, prepared));
                drop(state);

                self.announce_playback(track);
                self.emit_state();
                Ok(self.snapshot())
            }
            Err(err) => {
                *state = std::mem::replace(&mut *state, PlayerState::Idle)
                    .fail(crate::state::Fault::Network(err.message().to_string()));
                drop(state);
                self.emit_state();
                self.emit(AppEvent::Notice {
                    error: err.clone(),
                    op: "播放".into(),
                });
                Err(err)
            }
        }
    }

    fn announce_playback(self: &Arc<Self>, track: &Track) {
        let engine = self.clone();
        let key = track.key.clone();
        tokio::spawn(async move {
            let _ = engine.lyrics_get(&key).await;
        });
        self.emit(AppEvent::NowPlaying {
            track: track.clone(),
            index: {
                let queue = lock(&self.queue);
                queue.current()
                    .filter(|entry| entry.track.key == track.key)
                    .and_then(|entry| queue.position_of(entry.id))
            },
        });
    }

    pub fn play_local(&self, key: &TrackKey) -> Result<PlayerSnapshot, WireError> {
        if self.is_local_track(key) && !lock(&self.player).peek_ended() {
            let mut state = lock(&self.state);
            match *state {
                PlayerState::Loading { .. } | PlayerState::Playing { .. } => {
                    drop(state);
                    return Ok(self.snapshot());
                }
                PlayerState::Paused { .. } => {
                    lock(&self.player).play();
                    *state = std::mem::replace(&mut *state, PlayerState::Idle).play();
                    drop(state);
                    self.emit_state();
                    return Ok(self.snapshot());
                }
                _ => {}
            }
        }
        lock(&self.queue).set_offline(false);
        self.start_local(key, true)
    }

    fn start_local(&self, key: &TrackKey, resume: bool) -> Result<PlayerSnapshot, WireError> {
        let download = lock(&self.downloads)
            .iter()
            .find(|d| d.key == key.as_opaque() && matches!(d.state.as_str(), "done" | "missing"))
            .cloned()
            .ok_or_else(|| WireError::input("key", "这条记录还没有下载完成"))?;
        let file = open_download_file(download.path.as_deref())
            .ok_or_else(|| WireError::input("key", "本地音频无法读取，请重试下载"))?;
        let track = self.track_of(key)?;
        self.remember(&track);
        if !self.restore_queue_bookmark() {
            self.save_queue_resume_before_local();
        }
        self.watch_gate.cancel();
        *lock(&self.mode) = crate::wire::PlayMode::Listen;
        *lock(&self.page) = None;
        let stopped_at = if resume { self.stopped_resume_for(key) } else { None };
        let token = self.begin_load(&track, true);
        if let Err(err) = self.load_media(Media::new(file), true) {
            let mut st = lock(&self.state);
            *st = std::mem::replace(&mut *st, PlayerState::Idle)
                .fail(crate::state::Fault::Decode(err.message().to_string()));
            drop(st);
            self.emit_state();
            return Err(err);
        }
        if let Some(at) = stopped_at {
            if at > 0 {
                lock(&self.player).seek(at);
            }
        } else if resume {
            if let Some(saved) = self.library.history_position(key.as_opaque())? {
                let duration = lock(&self.player).duration_ms();
                let at = if duration > 0 {
                    (saved > 0 && saved < duration.saturating_sub(1_000)).then_some(saved)
                } else {
                    (saved > 0).then_some(saved)
                };
                if let Some(at) = at {
                    lock(&self.player).seek(at);
                }
            }
        }
        *lock(&self.pending_prepared) = Some((
            token,
            Prepared {
                quality: Quality::BEST,
                duration: track.duration.unwrap_or(Millis::ZERO),
            },
        ));
        self.emit_state();
        Ok(self.snapshot())
    }

    fn save_queue_resume_before_local(&self) {
        if lock(&self.local_track).is_some() {
            return;
        }
        let current = lock(&self.queue).current().map(|entry| entry.track.key.clone());
        let state = lock(&self.state).clone();
        if let Some(key) = current.filter(|key| state.track() == Some(key)) {
            let position = self.position_for(&key, &state);
            *lock(&self.pending_resume) = Some((key, position));
            self.persist_queue();
        }
    }

    fn is_local_track(&self, key: &TrackKey) -> bool {
        lock(&self.local_track).as_ref() == Some(key)
    }

    /// 打开观看页。一次调用给齐画面需要的东西，前端看不到任何远端地址。
    ///
    /// 只合成视频轨的 MPD。音频仍由音频引擎出声，所以视频元素上没有音轨，
    /// 不会出现两路声音，也不重复解码。
    /// `proxy_origin` 是本机代理的源，形如 `http://127.0.0.1:52194`。
    /// 端口只有外壳知道，所以由它传进来，引擎不猜。
    pub async fn open_watch(
        self: &Arc<Self>,
        key: &TrackKey,
        proxy_origin: &str,
    ) -> Result<WatchView, WireError> {
        self.open_watch_page(key, proxy_origin, None, None).await
    }

    /// 显式分 P 与定位优先；从普通卡片打开时恢复历史里仍存在的分 P。
    pub async fn open_watch_page(
        self: &Arc<Self>,
        key: &TrackKey,
        proxy_origin: &str,
        page: Option<u32>,
        resume_at_ms: Option<u64>,
    ) -> Result<WatchView, WireError> {
        self.open_watch_page_with_pause(key, proxy_origin, page, resume_at_ms, false)
            .await
    }

    pub async fn open_watch_page_with_pause(
        self: &Arc<Self>,
        key: &TrackKey,
        proxy_origin: &str,
        page: Option<u32>,
        resume_at_ms: Option<u64>,
        paused: bool,
    ) -> Result<WatchView, WireError> {
        self.open_watch_page_with_options(
            key,
            proxy_origin,
            page,
            resume_at_ms,
            WatchOptions { paused, ..Default::default() },
        )
        .await
    }

    pub async fn open_watch_page_with_options(
        self: &Arc<Self>,
        key: &TrackKey,
        proxy_origin: &str,
        page: Option<u32>,
        resume_at_ms: Option<u64>,
        options: WatchOptions,
    ) -> Result<WatchView, WireError> {
        let opening = self.watch_gate.begin(key.as_opaque(), options.backup_line, options.session);
        let detail = self.source.detail(key).await?;
        if !opening.is_current() {
            return Err(WireError::internal("打开已过期，用户已经切走"));
        }
        self.persist_history_progress();
        let saved = self.watch_progress(&[key.as_opaque().to_owned()])?
            .remove(key.as_opaque())
            .unwrap_or_default();
        let (current, at) = watch_start(
            &detail.pages,
            page,
            resume_at_ms,
            self.library.history_resume(key.as_opaque())?,
            &saved,
        );
        let cid = current.map_or(detail.cid, |page| page.cid);
        let duration = current
            .filter(|page| page.duration_ms > 0)
            .map(|page| Millis(page.duration_ms))
            .or(detail.track.duration)
            .unwrap_or(Millis::ZERO);
        let page_no = current.map_or(1, |page| page.no);
        let resume_ms = if duration.0 > 0 { at.min(duration.0) } else { at };
        let cached = lock(&self.preloaded_page).as_ref()
            .filter(|page| !options.refresh_media && page.matches(key, cid))
            .map(|page| (page.video.clone(), page.audio.clone(), page.audio_prefix.clone()));
        let (video, audio, prefix) = match cached {
            Some(streams) => streams,
            None => {
                let (video, audio) = self.source.page_streams(key, cid).await?;
                (video, audio, None)
            }
        };
        let backup = bilimusic_bili::dash::backup_tracks(&video);
        let has_backup = !backup.is_empty();
        let on_backup = options.backup_line && has_backup;
        let video = if on_backup { backup } else { video };
        let continuing = if options.continue_audio && self.active_page(key).as_ref().map(|page| page.cid) == current.map(|page| page.cid) {
            let state = lock(&self.state);
            match &*state {
                PlayerState::Loading { token, track }
                | PlayerState::Playing { token, track, .. }
                | PlayerState::Paused { token, track, .. } if track == key => Some(*token),
                _ => None,
            }
        } else {
            None
        };
        if !opening.is_current() {
            return Err(WireError::internal("打开已过期，用户已经切走"));
        }
        let prepared = if continuing.is_none() {
            let quality = audio.quality;
            let media = self.open_online_audio(audio, prefix, options.backup_line).await?;
            let engine = Arc::clone(self);
            let audio = tokio::task::spawn_blocking(move || {
                let audio = PreparedAudio::open(media, resume_ms)?;
                lock(&engine.player).connect_output()?;
                Ok::<_, AudioError>(audio)
            })
            .await
            .map_err(|error| WireError::internal(error.to_string()))?
            .map_err(|error| WireError::internal(error.to_string()))?;
            Some((audio, Prepared { quality, duration }))
        } else {
            None
        };

        let resume_ms = prepared.as_ref().map_or(resume_ms, |(audio, _)| audio.position_ms());
        let origin = proxy_origin.trim_end_matches('/');
        let (manifest_url, audio_quality) = opening.commit(|| {
            let bookmark = options.preserve_listen_queue.then(|| self.listen_queue_bookmark());
            let mut state = lock(&self.state);
            let (audio, audio_quality) = if let Some((audio, prepared)) = prepared {
                // 先预览并应用目标作品的声音档案再替换音轨，失败时回滚到旧档案，不污染 audio_profiles。
                let (prev_profile, next_profile) = {
                    let profiles = lock(&self.audio_profiles);
                    (
                        profiles.current(),
                        profiles.profile_for(
                            detail.track.key.as_opaque(),
                            detail.pages.len(),
                            detail.season.as_ref(),
                        ),
                    )
                };
                let player = lock(&self.player);
                next_profile.apply(&player);
                if let Err(error) = player.load_prepared(audio, options.paused) {
                    prev_profile.apply(&player);
                    return Err(WireError::internal(error.to_string()));
                }
                drop(player);
                let kbps = Some(prepared.quality.kbps());
                (Some(prepared), kbps)
            } else {
                if state.token() != continuing
                    || !matches!(*state, PlayerState::Loading { .. } | PlayerState::Playing { .. } | PlayerState::Paused { .. })
                {
                    return Err(WireError::internal("原音轨已停止，请重试"));
                }
                let kbps = state
                    .prepared()
                    .filter(|_| lock(&self.local_track).is_none())
                    .map(|p| p.quality.kbps());
                (None, kbps)
            };
            self.select_online_audio(&detail);
            if options.refresh_media {
                self.discard_preloaded_page(key, cid);
            }
            if let Some(bookmark) = bookmark {
                lock(&self.listen_bookmark).get_or_insert(bookmark);
            } else {
                self.restore_queue_bookmark();
                self.select_listen_track(&detail.track);
            }
            self.remember(&detail.track);
            *lock(&self.mode) = crate::wire::PlayMode::Watch;
            *lock(&self.page) = current.map(|page| (key.clone(), page.clone()));
            if let Some(prepared) = audio {
                *lock(&self.last_transport_at) = std::time::Instant::now();
                *lock(&self.pending_resume) = (!options.paused).then(|| (key.clone(), resume_ms));
                let token = self.begin_playback_state(&mut state, &detail.track, false);
                if options.paused {
                    self.start_paused(&mut state, key, token, prepared, resume_ms);
                } else {
                    *lock(&self.pending_prepared) = Some((token, prepared));
                    self.emit(AppEvent::Buffering { track: detail.track.clone(), position_ms: resume_ms });
                }
                self.announce_playback(&detail.track);
            }

            let local = |payload| format!("{origin}/m/{}", self.tickets.mint_payload(payload, Some(opening.generation)));
            let mpd = crate::dash_bridge::video_mpd(&video, duration.0, |url| {
                local(crate::tickets::Payload::Url(url.to_owned()))
            });
            Ok((local(crate::tickets::Payload::Doc(mpd)), audio_quality))
        })?;

        self.emit_state();
        let qualities = crate::dash_bridge::quality_list(&video);
        Ok(WatchView {
            key: key.as_opaque().to_string(),
            desc: detail.meta.desc.clone(),
            owner: detail.track.artist.clone(),
            owner_mid: detail.track.up_mid,
            owner_avatar: detail.track.up_avatar.clone(),
            stats: crate::wire::WatchStats {
                views: detail.meta.views,
                danmaku: detail.meta.danmaku,
                likes: detail.meta.likes,
                coins: detail.meta.coins,
                favorites: detail.meta.favorites,
                shares: detail.meta.shares,
                replies: detail.meta.replies,
            },
            pubdate: detail.meta.pubdate,
            tname: detail.track.tname.clone(),
            pages: detail.pages.clone(),
            current_page: page_no,
            page_progress: saved.parts,
            resume_ms,
            season: season_view(detail.season.as_ref(), key),
            staff: detail
                .staff
                .iter()
                .map(|member| crate::wire::StaffView {
                    mid: member.mid,
                    name: member.name.clone(),
                    face: member.face.clone(),
                    title: member.title.clone(),
                })
                .collect(),
            manifest_url,
            has_backup,
            on_backup,
            duration_ms: duration.0,
            qualities,
            audio_quality,
        })
    }

    fn discard_preloaded_page(&self, key: &TrackKey, cid: u64) {
        let mut preload = lock(&self.preloaded_page);
        if preload.as_ref().is_some_and(|page| page.matches(key, cid)) {
            *preload = None;
        }
    }

    fn select_listen_track(&self, track: &Track) {
        let mut queue = lock(&self.queue);
        if !queue.jump_by_key(&track.key) {
            let id = queue.push_back(track.clone());
            queue.jump(id);
        }
    }

    fn listen_queue_bookmark(&self) -> QueueBookmark {
        let key = lock(&self.queue).current().map(|entry| entry.track.key.clone());
        let current = key.map(|key| {
            let at = self.listen_queue_position(&key);
            (key, at)
        });
        QueueBookmark { current, page: lock(&self.page).clone() }
    }

    fn restore_queue_bookmark(&self) -> bool {
        if let Some(bookmark) = lock(&self.listen_bookmark).take() {
            *lock(&self.pending_resume) = bookmark.current;
            *lock(&self.page) = bookmark.page;
            true
        } else {
            false
        }
    }

    pub fn close_watch(&self, key: Option<&TrackKey>) -> PlayerSnapshot {
        self.close_watch_session(key, None)
    }

    /// 有页面标识时，同一个 BV 的旧页面只会关闭自己的打开请求或播放。
    pub fn close_watch_session(&self, key: Option<&TrackKey>, session: Option<&str>) -> PlayerSnapshot {
        let mut gate = lock(&self.watch_gate.state);
        let matches = |open: &mut WatchSession| {
            key.is_none_or(|key| open.key == key.as_opaque())
                && session.is_none_or(|session| open.session.as_deref() == Some(session))
        };
        gate.pending.take_if(matches);
        let closed = gate.active.take_if(matches).is_some();
        if !closed || *lock(&self.mode) != crate::wire::PlayMode::Watch {
            return self.snapshot();
        }
        lock(&self.player).pause();
        let snapshot = self.snapshot();
        self.persist_history_progress();
        let restore = self.restore_queue_bookmark();
        let mut state = lock(&self.state);
        *lock(&self.pending_prepared) = None;
        lock(&self.player).stop();
        *state = if restore {
            *lock(&self.mode) = crate::wire::PlayMode::Listen;
            *lock(&self.stopped_resume) = None;
            PlayerState::Idle
        } else {
            self.stopped_state(&mut state, &snapshot)
        };
        drop(state);
        drop(gate);
        self.emit_state();
        self.snapshot()
    }

    pub async fn set_mode(
        self: &Arc<Self>,
        mode: crate::wire::PlayMode,
        at_ms: Option<u64>,
        key: Option<&TrackKey>,
    ) -> Result<PlayerSnapshot, WireError> {
        self.set_mode_with_continuation(mode, at_ms, key, None).await
    }

    pub async fn set_mode_with_continuation(
        self: &Arc<Self>,
        mode: crate::wire::PlayMode,
        at_ms: Option<u64>,
        key: Option<&TrackKey>,
        continuation: Option<crate::wire::WatchContinuation>,
    ) -> Result<PlayerSnapshot, WireError> {
        if mode == crate::wire::PlayMode::Watch {
            *lock(&self.mode) = mode;
            let snapshot = self.snapshot();
            // 模式本身也是快照的一部分。同一条已经加载好时不会走 play_key，
            // 没有这条事件，界面就会一直以为还在看。
            self.emit_state();
            return Ok(snapshot);
        }

        let watch_handoff = continuation.is_some();
        if let Some(key) = key {
            self.select_listen_track(&self.track_of(key)?);
            *lock(&self.listen_bookmark) = None;
            if let Some(context) = continuation {
                let following = context.following.as_deref();
                for track in following.unwrap_or_default() {
                    self.remember_persisted(track);
                }
                lock(&self.queue).continue_watching(following, context.autoplay);
                self.persist_queue();
            }
        }
        self.watch_gate.cancel();
        *lock(&self.mode) = mode;

        // 要听哪一条：调用方给了就用它，否则用队列当前项。
        // 只看「有没有在放」不够——正在放 A 却要看 B 的时候，
        // 那样会继续放 A，用户看到 B 听到 A。实测踩到过。
        // 比的是「实际加载的那一条」，不是队列当前项：观看时队列当前项
        // 已经被改成目标了，拿它比会得出「不用加载」，结果继续放旧的。
        let loaded = self.snapshot().track.map(|t| t.key);
        let target = key.cloned().or_else(|| lock(&self.queue).current().map(|e| e.track.key.clone()));
        let needs_load = match (&target, &loaded) {
            (Some(t), Some(l)) => t != l,
            (Some(_), None) => true,
            (None, _) => false,
        } || matches!(lock(&self.state).phase(), "idle" | "faulted" | "ended" | "stopped");

        if needs_load {
            let Some(t) = target else {
                return Err(WireError::input("queue", "队列是空的"));
            };
            let ended = watch_handoff && matches!(&*lock(&self.state), PlayerState::Ended { track, .. } if *track == t);
            let at_ms = if ended {
                *lock(&self.pending_resume) = None;
                Some(0)
            } else {
                at_ms
            };
            let snapshot = self.play_key(&t).await?;
            if let Some(at) = at_ms.filter(|v| *v > 0) {
                self.seek_async(at).await?;
            }
            self.emit_state();
            return Ok(snapshot);
        }
        if !watch_handoff {
            if let Some(at) = at_ms.filter(|v| *v > 0) {
                self.seek_async(at).await?;
            }
        }
        let snapshot = self.snapshot();
        self.emit_state();
        Ok(snapshot)
    }

    /// 给测试与手动触发用的进度上报。
    pub async fn report_progress_public(
        &self,
        key: &TrackKey,
        played_secs: u64,
        start_ts: u64,
    ) -> Result<(), WireError> {
        Ok(self.source.report_progress(key, self.active_page(key).map(|page| page.cid), played_secs, start_ts).await?)
    }

    /// UP 主投稿。`order`：pubdate 最新、click 最多播放、stow 最多收藏。
    pub async fn space_videos(
        &self,
        mid: u64,
        page: u32,
        order: &str,
        keyword: &str,
    ) -> Result<(Vec<bilimusic_model::Track>, u32), WireError> {
        let (tracks, total) = self.source.search_space_videos(mid, page, order, keyword).await?;
        for t in &tracks {
            self.remember(t);
        }
        Ok((tracks, total))
    }

    pub async fn space_catalog_order(&self, mid: u64) -> Result<Vec<u64>, WireError> {
        Ok(self.source.space_catalog_order(mid).await?)
    }

    pub async fn space_catalog(
        &self, mid: u64, catalog: crate::wire::Catalog, page: u32, offset: Option<&str>,
    ) -> Result<crate::wire::CatalogPage, WireError> {
        let result = self.source.space_catalog(mid, catalog, page, offset).await?;
        if let crate::wire::CatalogPage::Public { items, .. } = &result {
            for item in items {
                if let bilimusic_bili::space_catalog::Destination::Video { track } = &item.destination {
                    self.remember(track);
                }
            }
        }
        Ok(result)
    }

    pub async fn space_picks(
        &self,
        mid: u64,
        kind: crate::wire::SpacePick,
    ) -> Result<Vec<Track>, WireError> {
        let tracks = self.source.space_picks(mid, kind).await?;
        for track in &tracks {
            self.remember(track);
        }
        Ok(tracks)
    }

    pub async fn space_collections(
        &self,
        mid: u64,
        page: u32,
    ) -> Result<(Vec<crate::wire::SpaceCollection>, u64), WireError> {
        Ok(self.source.space_collections(mid, page).await?)
    }

    pub async fn space_collection_works(
        &self,
        mid: u64,
        kind: crate::wire::CollectionKind,
        id: u64,
        page: u32,
    ) -> Result<(Vec<Track>, u64), WireError> {
        let (tracks, total) = self
            .source
            .space_collection_works(mid, kind, id, page)
            .await?;
        for track in &tracks {
            self.remember(track);
        }
        Ok((tracks, total))
    }

    /// UP 主粉丝与关注数。
    pub async fn space_stat(&self, mid: u64) -> Result<(u64, u64), WireError> {
        Ok(self.source.space_stat(mid).await?)
    }

    /// 我关注的人。返回列表与该页总数。
    pub async fn following(
        &self,
        page: u32,
    ) -> Result<(Vec<bilimusic_bili::sync::Followed>, u32), WireError> {
        Ok(self.source.following(page).await?)
    }

    /// 关注动态。
    pub async fn dynamic_feed(
        &self,
        offset: Option<String>,
    ) -> Result<crate::wire::DynamicPage, WireError> {
        Ok(self.source.dynamic_feed(offset).await?)
    }

    pub async fn space_dynamics(&self, mid: u64, offset: Option<String>) -> Result<crate::wire::DynamicPage, WireError> {
        Ok(self.source.space_dynamics(mid, offset).await?)
    }

    pub async fn message_unread(&self) -> Result<crate::wire::MessageUnread, WireError> {
        Ok(self.source.message_unread().await?)
    }

    pub async fn messages(
        &self,
        kind: crate::wire::MessageKind,
        cursor: Option<String>,
        page: u32,
    ) -> Result<crate::wire::MessagePage, WireError> {
        Ok(self.source.messages(kind, cursor, page).await?)
    }

    pub async fn direct_sessions(
        &self,
        cursor: Option<String>,
    ) -> Result<crate::wire::DirectSessions, WireError> {
        let cursor = cursor.as_deref().map(direct_seqno).transpose()?;
        Ok(self.source.direct_sessions(cursor).await?)
    }

    pub async fn direct_history(
        &self,
        mid: u64,
        cursor: Option<String>,
    ) -> Result<crate::wire::DirectHistory, WireError> {
        let owner = self.direct_participant(mid)?;
        let cursor = cursor.as_deref().map(direct_seqno).transpose()?;
        Ok(self.source.direct_history(owner, mid, cursor).await?)
    }

    pub async fn send_direct_text(
        &self,
        mid: u64,
        text: String,
    ) -> Result<crate::wire::DirectMessage, WireError> {
        let owner = self.direct_participant(mid)?;
        if text.trim().is_empty() {
            return Err(WireError::input("text", "请输入消息内容"));
        }
        let device = self.direct_device(owner)?;
        Ok(self
            .source
            .send_direct_text(owner, mid, text, &device)
            .await?)
    }

    pub async fn send_direct_image(
        &self,
        mid: u64,
        mime: String,
        encoded: String,
    ) -> Result<crate::wire::DirectMessage, WireError> {
        let owner = self.direct_participant(mid)?;
        let device = self.direct_device(owner)?;
        Ok(self
            .source
            .send_direct_image(owner, mid, &mime, &encoded, &device)
            .await?)
    }

    pub async fn direct_ack(&self, mid: u64, seqno: String) -> Result<(), WireError> {
        self.direct_participant(mid)?;
        Ok(self.source.direct_ack(mid, direct_seqno(&seqno)?).await?)
    }

    fn direct_participant(&self, mid: u64) -> Result<u64, WireError> {
        let owner = self
            .source
            .nav()
            .mid
            .ok_or_else(|| WireError::needs_login("请先登录 B 站账号"))?;
        if mid == 0 || mid == owner {
            return Err(WireError::input("mid", "请选择另一位用户"));
        }
        Ok(owner)
    }

    fn direct_device(&self, owner: u64) -> Result<String, WireError> {
        let key = format!("im.device.{owner}");
        if let Some(device) = self.library.get_setting(&key)? {
            return Ok(device);
        }
        let device = uuid::Uuid::new_v4()
            .hyphenated()
            .to_string()
            .to_ascii_uppercase();
        self.library.set_setting(&key, &device)?;
        Ok(device)
    }

    /// 稍后再看列表。
    pub async fn watch_later_list(&self) -> Result<Vec<bilimusic_model::Track>, WireError> {
        Ok(self.watch_later_entries().await?.into_iter().map(|entry| entry.track).collect())
    }

    pub async fn watch_later_entries(&self) -> Result<Vec<bilimusic_bili::sync::WatchLaterEntry>, WireError> {
        let entries = self.source.watch_later_entries().await?;
        for entry in &entries {
            self.remember(&entry.track);
        }
        Ok(entries)
    }

    /// 首页推荐。风控拒绝时返回空列表，界面显示「换一批」。
    pub async fn home_feed(&self, fresh: u32) -> Result<Vec<bilimusic_model::Track>, WireError> {
        let tracks = self.source.home_feed(fresh).await?;
        for t in &tracks {
            self.remember(t);
        }
        Ok(tracks)
    }

    /// 取一页评论。取不到不该挡住看视频。
    pub async fn comments(
        &self,
        key: &TrackKey,
        cursor: Option<&str>,
        hot: bool,
    ) -> Result<crate::wire::CommentPage, WireError> {
        Ok(self.source.comments(key, cursor, hot).await?)
    }

    /// 取一页楼中楼。
    pub async fn comment_replies(
        &self,
        key: &TrackKey,
        root: &str,
        cursor: Option<&str>,
    ) -> Result<crate::wire::CommentPage, WireError> {
        Ok(self.source.comment_replies(key, root, cursor).await?)
    }

    pub async fn comment_dialog(
        &self,
        key: &TrackKey,
        root: &str,
        dialog: &str,
        cursor: Option<&str>,
    ) -> Result<crate::wire::CommentPage, WireError> {
        Ok(self.source.comment_dialog(key, root, dialog, cursor).await?)
    }

    pub async fn search_suggest(&self, term: &str) -> Result<Vec<String>, WireError> {
        let term = term.trim();
        if term.is_empty() {
            return Ok(Vec::new());
        }
        Ok(self.source.search_suggest(term).await?)
    }

    /// 搜索页的热搜榜。取不到就返回空表，界面退回内置建议。
    pub async fn hot_search(&self) -> Vec<crate::wire::HotSearchItem> {
        self.source.hot_search().await.unwrap_or_default()
    }

    /// 发评论；`root` 与 `parent` 都为空时是评论，否则是回复。
    pub async fn comment_add(
        &self,
        key: &TrackKey,
        text: &str,
        root: Option<&str>,
        parent: Option<&str>,
    ) -> Result<String, WireError> {
        Ok(self.source.comment_add(key, text, root, parent).await?)
    }

    /// 删掉自己发的一条评论。
    pub async fn comment_del(&self, key: &TrackKey, rpid: &str) -> Result<(), WireError> {
        self.source.comment_del(key, rpid).await?;
        Ok(())
    }

    /// 给一条评论点赞或取消点赞。
    pub async fn comment_like(
        &self,
        key: &TrackKey,
        rpid: &str,
        like: bool,
    ) -> Result<(), WireError> {
        self.source.comment_like(key, rpid, like).await?;
        Ok(())
    }

    /// 给一条评论点踩或取消点踩。
    pub async fn comment_hate(
        &self,
        key: &TrackKey,
        rpid: &str,
        hate: bool,
    ) -> Result<(), WireError> {
        self.source.comment_hate(key, rpid, hate).await?;
        Ok(())
    }

    /// 把一条远端地址换成不透明句柄。句柄是前端能拿到的唯一地址形态。
    pub fn mint_stream(&self, url: impl Into<String>) -> String {
        self.tickets.mint(url)
    }

    /// 铸造一张指向本机文本的票，给 DASH 清单用。
    pub fn mint_doc(&self, doc: impl Into<String>) -> String {
        self.tickets.mint_doc(doc)
    }

    /// 代理兑换句柄。返回 None 就回 404。
    pub fn redeem_stream(&self, handle: &str) -> Option<crate::tickets::Payload> {
        let watch = if *lock(&self.mode) == crate::wire::PlayMode::Watch {
            let gate = lock(&self.watch_gate.state);
            gate.active.as_ref().map(|session| session.generation)
        } else {
            None
        };
        self.tickets.redeem_for_watch(handle, watch)
    }

    /// 这次加载还是不是当前那一次。
    fn load_is_current(&self, token: LoadToken) -> bool {
        lock(&self.state).token() == Some(token)
    }

    async fn fetch_and_load(
        &self,
        key: &TrackKey,
        token: LoadToken,
        resume_page: Option<u32>,
        backup_line: bool,
    ) -> Result<Prepared, WireError> {
        lock(&self.player)
            .connect_output()
            .map_err(|e| WireError::internal(e.to_string()))?;
        let mut detail = self.source.detail(key).await?;
        // 多 P 视频的 `detail.cid` 是第一 P。观看页切到第 N P 时音轨也得跟着换，
        // 否则听到的仍是 P1 的声音，播到 P1 结尾就当成整集播完。
        if let Some(no) = resume_page {
            if let Some(page) = detail.pages.iter().find(|part| part.no == no) {
                detail.cid = page.cid;
            }
        } else if let Some(page) = self.active_page(key) {
            detail.cid = page.cid;
        }
        // 详情是字段最全的一份（UP 主头像、分区名都在里面），把它写回 known。
        // 入库与卡片都从 known 取，不写回的话历史里的头像会一直是空的——
        // 队列里那份来自列表接口，字段没这么全。
        lock(&self.known).insert(key.as_opaque().to_string(), detail.track.clone());
        let cached = lock(&self.preloaded_page).as_ref()
            .filter(|page| page.matches(key, detail.cid))
            .map(|page| (page.audio.clone(), page.audio_prefix.clone()));
        let (best, prefix) = match cached {
            Some(audio) => audio,
            None => {
                let best = self.source.streams(&detail).await?.into_iter().next()
                    .ok_or_else(|| WireError::internal("没有可用音轨"))?;
                (best, None)
            }
        };
        let page = detail.pages.iter().find(|page| page.cid == detail.cid).cloned();
        let duration = page.as_ref()
            .filter(|page| page.duration_ms > 0)
            .map(|page| Millis(page.duration_ms))
            .or(detail.track.duration)
            .unwrap_or(Millis::ZERO);
        let prepared = self.load_online_audio((best, prefix), token, backup_line, duration, Some(&detail)).await?;
        let state = lock(&self.state);
        if state.token() == Some(token) {
            *lock(&self.page) = page.map(|page| (key.clone(), page));
        }
        Ok(prepared)
    }

    async fn load_online_audio(
        &self,
        (stream, prefix): (AudioStream, Option<MediaPrefix>),
        token: LoadToken,
        backup_line: bool,
        duration: Millis,
        detail: Option<&bilimusic_bili::TrackDetail>,
    ) -> Result<Prepared, WireError> {
        let quality = stream.quality;
        let media = self.open_online_audio(stream, prefix, backup_line).await?;
        let state = lock(&self.state);
        if state.token() != Some(token) {
            return Err(WireError::internal("加载已过期，用户点了别的"));
        }
        if let Some(detail) = detail {
            self.select_online_audio(detail);
        }
        self.load_media(media, false)?;
        Ok(Prepared { quality, duration })
    }

    async fn open_online_audio(
        &self, stream: AudioStream, prefix: Option<MediaPrefix>, backup_line: bool,
    ) -> Result<Media, WireError> {
        let (url, prefix) = match stream.backup.filter(|_| backup_line) {
            Some(url) => (url, None),
            None => (stream.url, prefix),
        };
        let headers = self.source.stream_headers();
        tokio::task::spawn_blocking(move || {
            RemoteMedia::open_with_prefix(url, headers, prefix).map(Media::new)
        })
        .await
        .map_err(|error| WireError::internal(error.to_string()))?
        .map_err(WireError::internal)
    }

    fn select_online_audio(&self, detail: &bilimusic_bili::TrackDetail) {
        let mut profiles = lock(&self.audio_profiles);
        let key = detail.track.key.as_opaque();
        if profiles.remember_series(key, detail.pages.len(), detail.season.as_ref()) {
            if let Err(error) = profiles.save(&self.library) {
                eprintln!("记录合集声音设置失败：{error}");
            }
        }
        profiles.select(key);
    }

    fn load_media(&self, media: Media, local: bool) -> Result<(), WireError> {
        let profile = lock(&self.audio_profiles).current();
        let player = lock(&self.player);
        profile.apply(&player);
        if local {
            player.load_local(media)
        } else {
            player.load(media)
        }
        .map_err(|e| WireError::internal(e.to_string()))?;
        Ok(())
    }

    fn resolve_context_tracks(&self, keys: &[String], index: usize) -> Result<(Vec<Track>, usize), WireError> {
        let mut tracks = Vec::with_capacity(keys.len());
        let mut matched_start = None;
        for (i, raw) in keys.iter().enumerate() {
            if let Some(track) = self.find_track(&TrackKey::from_provider(raw.clone()))? {
                if i == index {
                    matched_start = Some(tracks.len());
                }
                tracks.push(track);
            }
        }
        if tracks.is_empty() {
            return Ok((tracks, 0));
        }
        let start = matched_start.unwrap_or_else(|| index.min(tracks.len() - 1));
        Ok((tracks, start))
    }

    /// 按列表里的 key 组播放队列。
    ///
    /// keys 优先查内存缓存并回退到本地曲库；这里不逐条取详情，
    /// 否则从稍后再看播放全部会先发几十个详情请求。
    pub async fn play_context(
        self: &Arc<Self>,
        keys: &[String],
        index: usize,
        resume: Option<HistoryResume>,
    ) -> Result<PlayerSnapshot, WireError> {
        let (tracks, start) = self.resolve_context_tracks(keys, index)?;
        if tracks.is_empty() {
            return Err(WireError::input("keys", "队列是空的"));
        }
        let key = tracks[start].key.clone();
        {
            let mut q = lock(&self.queue);
            q.replace_from_tracks(&tracks, start);
            if *lock(&self.shuffle_pref) {
                q.set_shuffle(true);
            }
        }
        self.persist_queue();
        self.play_queue_track(&key, resume).await
    }

    /// 已下载音频按给定顺序连播。队列快照保留本地优先标记，重启后仍读本地文件。
    pub async fn play_local_context(
        self: &Arc<Self>,
        keys: &[String],
        index: usize,
    ) -> Result<PlayerSnapshot, WireError> {
        let (tracks, start) = self.resolve_context_tracks(keys, index)?;
        if tracks.is_empty() {
            return Err(WireError::input("keys", "离线队列是空的"));
        }
        let key = tracks[start].key.clone();
        {
            let mut queue = lock(&self.queue);
            queue.replace_from_tracks(&tracks, start);
            if *lock(&self.shuffle_pref) {
                queue.set_shuffle(true);
            }
            queue.set_offline(true);
        }
        self.persist_queue();
        self.play_queue_track(&key, None).await
    }

    /// 空闲但队列里有当前项时，把它真正加载起来。
    ///
    /// 队列是从快照恢复的，音频从未加载过；这种状态下 `player.play()` 是空操作，
    /// 用户点了播放键会觉得「点了没反应」。
    pub async fn toggle_or_load(self: &Arc<Self>) -> Result<PlayerSnapshot, WireError> {
        let watching = *lock(&self.mode) == crate::wire::PlayMode::Watch;
        let (phase, failed, refresh_watch) = {
            let state = lock(&self.state).clone();
            let failed = match &state {
                PlayerState::Faulted { track, .. } => Some(track.clone()),
                _ => None,
            };
            let refresh_watch = watching && self.watch_gate.needs_audio_refresh(&state, std::time::Instant::now());
            (state.phase(), failed, refresh_watch)
        };
        if refresh_watch {
            return self.refresh_online_audio(self.snapshot()).await;
        }
        if phase == "ended" {
            return self.replay().await;
        }
        if phase == "stopped" {
            let snapshot = self.snapshot();
            if let Some(track) = snapshot.track.as_ref() {
                if snapshot.local {
                    return self.start_local(&track.key, true);
                }
                return self.refresh_online_audio(snapshot).await;
            }
        }
        if let Some(key) = failed {
            if self.is_local_track(&key) {
                return self.start_local(&key, true);
            }
            let track = self.track_of(&key)?;
            return self.start_playback(&track, None, None, false).await;
        }
        // 先取出 key 再 await：MutexGuard 不能跨 await 存活。
        let idle_key = if phase == "idle" {
            lock(&self.queue)
                .current()
                .map(|entry| entry.track.key.clone())
        } else {
            None
        };
        if let Some(key) = idle_key {
            return self.play_key(&key).await;
        }
        Ok(self.toggle())
    }

    pub fn toggle(&self) -> PlayerSnapshot {
        if matches!(*lock(&self.state), PlayerState::Ended { .. }) {
            return self.seek(0);
        }
        let is_playing = lock(&self.player).clock().is_playing();
        {
            let player = lock(&self.player);
            if is_playing {
                player.pause();
            } else {
                player.play();
            }
        }
        {
            let mut st = lock(&self.state);
            let current = std::mem::replace(&mut *st, PlayerState::Idle);
            *st = if is_playing { current.pause() } else { current.play() };
        }
        self.emit_state();
        self.snapshot()
    }

    fn reconnect_output(&self) {
        let ready = lock(&self.player).reconnect_output();
        let _ = ready.recv();
    }

    pub fn theme_preference(&self, mode: Option<&str>) -> Result<String, WireError> {
        const MODES: [&str; 3] = ["light", "dark", "system"];
        let Some(mode) = mode else {
            return Ok(self.library.get_setting("ui_theme")?
                .filter(|saved| MODES.contains(&saved.as_str()))
                .unwrap_or_else(|| "system".into()));
        };
        if !MODES.contains(&mode) {
            return Err(WireError::input("mode", "主题只能是 light、dark 或 system"));
        }
        self.library.set_setting("ui_theme", mode)?;
        Ok(mode.into())
    }

    pub fn listen_awake_preference(&self, enabled: Option<bool>) -> Result<bool, WireError> {
        if let Some(enabled) = enabled {
            self.library.set_setting("listen_awake", if enabled { "1" } else { "0" })?;
            return Ok(enabled);
        }
        Ok(self.library.get_setting("listen_awake")?.as_deref() == Some("1"))
    }

    /// 只暂停，不切换播放态。离开观看页时用它收声音。
    ///
    /// 引擎不知道用户什么时候离开页面，早先实测退出后声音还在放，
    /// 而那时连播放条都不显示，等于声音失去控制。
    pub fn pause(&self) -> PlayerSnapshot {
        let clock_playing = lock(&self.player).clock().is_playing();
        let playing = clock_playing || lock(&self.state).phase() == "playing";
        // 取流期时钟还没开始，也要记住用户的暂停意图。否则 load 完成后
        // 会把音轨直接放出来，退出观看页时尤其明显。
        lock(&self.player).pause();
        if playing {
            {
                let mut st = lock(&self.state);
                let current = std::mem::replace(&mut *st, PlayerState::Idle);
                *st = current.pause();
            }
            // emit_state 内部会 snapshot()，那里还要再锁一次 state。
            // 在锁没放的时候调它，同一个线程会把自己锁死——实测整个界面
            // 冻住、CPU 0%，采样里所有线程都停在 snapshot 的第一把锁上。
            self.emit_state();
        }
        self.snapshot()
    }

    pub fn stop(&self) -> PlayerSnapshot {
        let mut gate = lock(&self.watch_gate.state);
        gate.pending = None;
        lock(&self.player).pause();
        self.persist_history_progress();
        let snapshot = self.snapshot();
        {
            let mut state = lock(&self.state);
            *lock(&self.pending_prepared) = None;
            lock(&self.player).stop();
            *state = self.stopped_state(&mut state, &snapshot);
        }
        drop(gate);
        self.persist_queue();
        self.emit_state();
        self.snapshot()
    }

    fn stopped_state(&self, state: &mut PlayerState, snapshot: &PlayerSnapshot) -> PlayerState {
        *lock(&self.stopped_resume) = state.track().cloned().map(|key| (key, snapshot.position_ms));
        std::mem::replace(state, PlayerState::Idle).stopped(snapshot.duration_ms)
    }

    fn watch_autoplay_for(&self, key: &TrackKey) -> Option<crate::state::WatchAutoplay> {
        lock(&self.queue).current()
            .filter(|entry| &entry.track.key == key)
            .and_then(|entry| entry.watch_autoplay)
    }

    pub async fn next(self: &Arc<Self>) -> Result<PlayerSnapshot, WireError> {
        // 单曲循环：播完重放同一首，而不是走到下一首。
        if *lock(&self.repeat) == "one" && lock(&self.local_track).is_none() {
            let current = lock(&self.queue).current().map(|e| e.track.key.clone());
            if let Some(key) = current {
                return self.play_key(&key).await;
            }
        }
        let snapshot = self.snapshot();
        if let Some(track) = snapshot.track {
            if !snapshot.local && self.watch_autoplay_for(&track.key).is_some() {
                if let Some(page) = next_video_part(&track, snapshot.page.as_ref()) {
                    let next_part = HistoryResume { page, position_ms: 0 };
                    return self.play_queue_track(&track.key, Some(next_part)).await;
                }
            }
        }
        let wrapped = *lock(&self.repeat) == "all";
        let next_key = {
            let mut q = lock(&self.queue);
            q.advance(wrapped).map(|e| e.track.key.clone())
        };
        match next_key {
            Some(k) => self.play_key(&k).await,
            None => {
                {
                    let player = lock(&self.player);
                    player.pause();
                }
                // 队列走到头要把状态挪出 playing，否则「一首放完」的检测会一直重试
                {
                    let mut st = lock(&self.state);
                    let current = std::mem::replace(&mut *st, PlayerState::Idle);
                    *st = current.ended();
                }
                self.emit(AppEvent::Stopped);
                Ok(self.snapshot())
            }
        }
    }

    pub async fn prev(self: &Arc<Self>) -> Result<PlayerSnapshot, WireError> {
        let prev_key = {
            let mut q = lock(&self.queue);
            q.retreat().map(|e| e.track.key.clone())
        };
        match prev_key {
            Some(k) => self.play_key(&k).await,
            None => Ok(self.snapshot()),
        }
    }

    pub fn seek(&self, position_ms: u64) -> PlayerSnapshot {
        match self.request_seek(position_ms).and_then(|request| request.map(DecoderSeek::wait).transpose()) {
            Ok(Some((token, restart))) => self.confirm_seek(token, restart),
            Err(error) => self.emit(AppEvent::Notice { error, op: "调整进度".into() }),
            Ok(None) => {}
        }
        self.snapshot()
    }

    pub async fn seek_async(&self, position_ms: u64) -> Result<PlayerSnapshot, WireError> {
        if let Some(request) = self.request_seek(position_ms)? {
            let (token, restart) = tokio::task::spawn_blocking(move || request.wait())
                .await
                .map_err(|error| WireError::internal(error.to_string()))??;
            self.confirm_seek(token, restart);
        }
        Ok(self.snapshot())
    }

    fn confirm_seek(&self, token: LoadToken, restart: bool) {
        let mut current = lock(&self.state);
        if current.token() != Some(token) {
            return;
        }
        if restart && matches!(*current, PlayerState::Ended { .. }) {
            lock(&self.player).play();
            *current = std::mem::replace(&mut *current, PlayerState::Idle).play();
        }
        if lock(&self.local_track).is_none() {
            let mut pending = lock(&self.pending_resume);
            if pending.as_ref().is_some_and(|(key, _)| current.track() == Some(key)) {
                *pending = None;
                drop(pending);
                drop(current);
                self.persist_queue();
            }
        }
    }

    fn request_seek(&self, position_ms: u64) -> Result<Option<DecoderSeek>, WireError> {
        let state = lock(&self.state);
        if matches!(*state, PlayerState::Faulted { .. }) {
            return Err(WireError::internal("音轨没有打开"));
        }
        *lock(&self.last_transport_at) = std::time::Instant::now();
        let track = self.snapshot_track(&state);
        let local = lock(&self.local_track).is_some();
        let duration = self.playback_duration(&state, track.as_ref(), local);
        // 分片标记的总时长可能比最后一帧稍晚，右端保留一秒交给解码器自然播完。
        let target = if local && duration > 0 {
            position_ms.min(duration - 1)
        } else if duration > 1000 && position_ms >= duration - 1000 {
            duration - 1000
        } else {
            position_ms
        };
        if let PlayerState::Stopped { track, .. } = &*state {
            let key = track.clone();
            *lock(&self.stopped_resume) = Some((key.clone(), target));
            drop(state);
            let page = self.active_page(&key).map(|page| (page.no, page.duration_ms));
            let _ = self.library.set_history_position(key.as_opaque(), target, page);
            self.persist_queue();
            return Ok(None);
        }
        if !local && matches!(*state, PlayerState::Idle | PlayerState::Loading { .. }) {
            drop(state);
            if let Some(track) = track {
                *lock(&self.pending_resume) = Some((track.key, target));
                lock(&self.player).seek(target);
                self.persist_queue();
            }
            return Ok(None);
        }
        let token = state.token().ok_or_else(|| WireError::internal("音轨没有打开"))?;
        Ok(Some(DecoderSeek {
            receipt: lock(&self.player).seek_with_receipt(target),
            token,
            restart: matches!(*state, PlayerState::Ended { .. }),
        }))
    }

    pub async fn replay(self: &Arc<Self>) -> Result<PlayerSnapshot, WireError> {
        if matches!(*lock(&self.state), PlayerState::Ended { .. }) {
            return self.seek_async(0).await;
        }
        let local = lock(&self.local_track).clone();
        if let Some(key) = local {
            return self.start_local(&key, false);
        }
        let track = self.snapshot().track;
        let Some(track) = track else { return Ok(self.snapshot()) };
        *lock(&self.pending_resume) = None;
        let snapshot = self.start_playback(&track, None, None, false).await?;
        let _ = self.library.set_history_position(track.key.as_opaque(), 0, self.active_page(&track.key).map(|p| (p.no, p.duration_ms)));
        Ok(snapshot)
    }

    pub fn set_volume(&self, volume: f32) -> PlayerSnapshot {
        self.update_output_volume(|output| output.level = volume.clamp(0.0, 1.0));
        self.snapshot()
    }

    fn update_output_volume(&self, change: impl FnOnce(&mut PlaybackVolume)) {
        let mut output = lock(&self.volume);
        change(&mut output);
        lock(&self.player).set_volume(output.level * output.sleep_gain);
    }

    /// 设置播放倍速 0.5..=2.0。
    pub fn set_speed(&self, speed: f32) -> Result<PlayerSnapshot, WireError> {
        self.change_audio_profile(|profile| profile.speed = speed.clamp(0.5, 2.0))
    }

    pub fn hold_speed(&self, held: bool) -> PlayerSnapshot {
        {
            let mut profiles = lock(&self.audio_profiles);
            profiles.holding_speed = held;
            lock(&self.player).set_speed(profiles.current().speed.into());
        }
        self.snapshot()
    }

    pub fn import_default_speed(&self, speed: f32) -> Result<PlayerSnapshot, WireError> {
        {
            let mut profiles = lock(&self.audio_profiles);
            profiles.import_speed(speed.clamp(0.5, 2.0));
            profiles.current().apply(&lock(&self.player));
            profiles.save(&self.library)?;
        }
        Ok(self.snapshot())
    }

    pub fn set_audio_effect(&self, effect: crate::wire::AudioEffect, enabled: bool) -> Result<PlayerSnapshot, WireError> {
        self.change_audio_profile(|profile| match effect {
            crate::wire::AudioEffect::Normalize => profile.normalize = enabled,
            crate::wire::AudioEffect::Voice => profile.voice = enabled,
        })
    }

    fn change_audio_profile(&self, change: impl FnOnce(&mut AudioProfile)) -> Result<PlayerSnapshot, WireError> {
        {
            let mut profiles = lock(&self.audio_profiles);
            profiles.update(change);
            profiles.current().apply(&lock(&self.player));
            profiles.save(&self.library)?;
        }
        Ok(self.snapshot())
    }

    pub fn set_repeat(&self, mode: &str) -> PlayerSnapshot {
        let normalized = match mode {
            "all" | "one" => mode,
            _ => "off",
        };
        *lock(&self.repeat) = normalized.to_string();
        let _ = self.library.set_setting("player_repeat", normalized);
        self.snapshot()
    }

    pub fn set_shuffle(&self, on: bool) -> PlayerSnapshot {
        *lock(&self.shuffle_pref) = on;
        lock(&self.queue).set_shuffle(on);
        let _ = self.library.set_setting("player_shuffle", if on { "1" } else { "0" });
        self.snapshot()
    }

    /// 设置或取消睡眠定时。截止时间已经过去的定时立即生效。
    pub fn set_sleep(&self, timer: Option<SleepTimer>) -> PlayerSnapshot {
        *lock(&self.sleep) = timer;
        self.update_sleep_timer(unix_time_ms() as u64);
        self.snapshot()
    }

    /// 引擎心跳：先看到没到睡眠定时，再发进度。
    pub fn heartbeat(&self) {
        self.update_sleep_timer(unix_time_ms() as u64);
        self.emit_progress();
    }

    fn update_sleep_timer(&self, now_ms: u64) {
        const FADE_MS: f32 = 30_000.0;
        let timer = *lock(&self.sleep);
        let remaining_ms = match timer {
            Some(SleepTimer::Minutes { ends_at_ms }) => {
                ends_at_ms.saturating_sub(now_ms) as f32
            }
            Some(SleepTimer::EndOfTrack) => {
                let snapshot = self.snapshot();
                if snapshot.duration_ms == 0 {
                    FADE_MS
                } else {
                    snapshot.duration_ms.saturating_sub(snapshot.position_ms) as f32 / snapshot.speed
                }
            }
            None => FADE_MS,
        };
        let gain = (remaining_ms / FADE_MS).min(1.0);
        self.update_output_volume(|output| output.sleep_gain = gain);
        if remaining_ms > 0.0 || !matches!(timer, Some(SleepTimer::Minutes { .. })) {
            return;
        }
        *lock(&self.sleep) = None;
        let clock_playing = lock(&self.player).clock().is_playing();
        let already_inactive = !clock_playing && lock(&self.state).phase() != "playing";
        self.pause();
        self.update_output_volume(|output| output.sleep_gain = 1.0);
        if already_inactive {
            self.emit_state();
        }
    }

    pub fn snapshot(&self) -> PlayerSnapshot {
        let profile = lock(&self.audio_profiles).current();
        let state = lock(&self.state).clone();
        let mut track = self.snapshot_track(&state);
        let position_ms = track
            .as_ref()
            .map_or(0, |track| self.position_for(&track.key, &state));
        let local = lock(&self.local_track).is_some();
        let duration_ms = self.playback_duration(&state, track.as_ref(), local);
        let quality = state.prepared().filter(|_| !local).map(|p| p.quality.kbps());
        if local {
            if let Some(track) = track.as_mut() {
                track.cover = None;
            }
        }
        PlayerSnapshot {
            page: track.as_ref().and_then(|t| self.active_page(&t.key)),
            phase: state.phase().to_string(),
            duration_ms,
            track,
            local,
            position_ms,
            volume: lock(&self.volume).level,
            speed: profile.speed,
            normalize: profile.normalize,
            voice: profile.voice,
            repeat: lock(&self.repeat).clone(),
            shuffle: {
                let q = lock(&self.queue);
                if q.is_empty() {
                    *lock(&self.shuffle_pref)
                } else {
                    q.shuffle()
                }
            },
            quality_kbps: quality,
            mode: *lock(&self.mode),
            sleep: *lock(&self.sleep),
        }
    }

    fn playback_duration(&self, state: &PlayerState, track: Option<&Track>, local: bool) -> u64 {
        if let PlayerState::Stopped { duration_ms, .. } = state {
            if *duration_ms > 0 {
                return *duration_ms;
            }
        }
        if local {
            let decoded_duration = lock(&self.player).duration_ms();
            if decoded_duration > 0 {
                return decoded_duration;
            }
        }
        track.map_or(0, |track| {
            self.active_page(&track.key)
                .map(|p| p.duration_ms)
                .filter(|d| *d > 0)
                .or(track.duration.map(|d| d.0))
                .unwrap_or(0)
        })
    }

    fn active_page(&self, key: &TrackKey) -> Option<PageRef> {
        lock(&self.page)
            .as_ref()
            .filter(|(k, _)| k == key)
            .map(|(_, page)| page.clone())
    }

    fn snapshot_track(&self, state: &PlayerState) -> Option<Track> {
        match state.track() {
            Some(key) => lock(&self.known).get(key.as_opaque()).cloned(),
            None => lock(&self.queue).current().map(|entry| entry.track.clone()),
        }
    }

    fn pending_resume_for(&self, key: &TrackKey) -> Option<u64> {
        lock(&self.pending_resume)
            .as_ref()
            .filter(|(track, _)| track == key)
            .map(|(_, at)| *at)
    }

    fn stopped_resume_for(&self, key: &TrackKey) -> Option<u64> {
        lock(&self.stopped_resume)
            .as_ref()
            .filter(|(track, _)| track == key)
            .map(|(_, at)| *at)
    }

    fn position_for(&self, key: &TrackKey, state: &PlayerState) -> u64 {
        if matches!(state, PlayerState::Stopped { track, .. } if track == key) {
            return self.stopped_resume_for(key).unwrap_or(0);
        }
        if let Some(at) = self.pending_resume_for(key).filter(|_| !self.is_local_track(key)) {
            at
        } else if state.track() == Some(key) {
            lock(&self.player).clock().position_ms()
        } else {
            0
        }
    }

    fn discard_resume_for_other_track(&self, key: Option<&TrackKey>) {
        let mut pending = lock(&self.pending_resume);
        if pending.as_ref().is_some_and(|(track, _)| Some(track) != key) {
            *pending = None;
        }
    }

    /// 把当前队列写成一行 JSON。队列是上下文，重启要能接上。
    /// 播放中每 5 秒把进度写一次。放退出事件里存是不够的——窗口被强杀就没有退出事件。
    fn start_progress_persist(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_secs(5));
            let Some(engine) = weak.upgrade() else {
                break;
            };
            if engine.stopped.load(Ordering::Acquire) {
                break;
            }
            let snapshot = engine.snapshot();
            if snapshot.phase == "playing" {
                engine.persist_queue();
            }
        });
    }

    /// 播放中每 20 秒向 B 站上报一次观看进度。
    ///
    /// 只有位置变了才报，避免暂停时反复发同样的数。未登录时直接跳过：
    /// 这不是核心功能，失败也不该影响本地播放。
    fn start_progress_report(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build() else {
            return;
        };
        std::thread::Builder::new()
            .name("bilimusic-progress-report".into())
            .spawn(move || {
                let mut last = None;
                loop {
                    std::thread::sleep(std::time::Duration::from_secs(20));
                    let Some(engine) = weak.upgrade() else {
                        break;
                    };
                    if engine.stopped.load(Ordering::Acquire) {
                        break;
                    }
                    if rt.block_on(engine.report_playback_progress(&mut last)).is_err()
                        && std::env::var_os("BILIMUSIC_AUDIO_TRACE").is_some()
                    {
                        eprintln!("[progress] 上报失败（不影响播放）");
                    }
                }
            })
            .ok();
    }

    async fn report_playback_progress(
        &self,
        last: &mut Option<PlaybackProgress>,
    ) -> Result<(), WireError> {
        let (progress, started) = {
            let state = lock(&self.state);
            let PlayerState::Playing { track, token, .. } = &*state else {
                return Ok(());
            };
            if self.is_local_track(track) {
                return Ok(());
            }
            let progress = PlaybackProgress {
                cid: self.active_page(track).map(|page| page.cid),
                seconds: self.position_for(track, &state) / 1000,
                key: track.clone(),
                token: *token,
            };
            (progress, *lock(&self.playback_started))
        };
        if progress.seconds == 0 || last.as_ref() == Some(&progress) {
            return Ok(());
        }
        self.source.report_progress(&progress.key, progress.cid, progress.seconds, started).await?;
        *last = Some(progress);
        Ok(())
    }

    /// cookie 变了就写盘。
    ///
    /// 登录只写一次是不够的：B 站会轮换 SESSDATA，只在内存里更新会导致
    /// 重启后拿旧 cookie 被判未登录——用户看到的就是「怎么又要重新登录」。
    fn start_cookie_persist(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_secs(10));
            let Some(engine) = weak.upgrade() else {
                break;
            };
            if engine.stopped.load(Ordering::Acquire) {
                break;
            }
            engine.persist_cookies(true);
        });
    }

    /// 一首放完自动下一首。
    ///
    /// 解码器到 EOF 时只把时钟停了，上层状态仍停在 playing：位置定在末尾、
    /// 也不切歌。一个音乐播放器不能这样，所以这里补一个结束看门狗。
    fn start_track_end_watch(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let spawned = std::thread::Builder::new()
            .name("bilimusic-track-end".into())
            .spawn(move || {
                let Ok(rt) = tokio::runtime::Builder::new_current_thread().enable_all().build()
                else {
                    return;
                };
                // 卡住的计数：连续几次发现「在播但时钟停了」才动手，避免误判
                let mut stalled = 0u32;
                // 每 5 秒把当前位置写回历史，卡片上的进度条才不会永远停在起点。
                let mut ticks = 0u32;
                loop {
                    std::thread::sleep(std::time::Duration::from_millis(400));
                    let Some(engine) = weak.upgrade() else {
                        break;
                    };
                    if engine.stopped.load(Ordering::Acquire) {
                        break;
                    }
                    ticks += 1;
                    if ticks >= 12 {
                        ticks = 0;
                        // seek 刚发出时时钟还在 0，这时候回写会清掉续播点。
                        if lock(&engine.last_transport_at).elapsed()
                            >= std::time::Duration::from_secs(5)
                        {
                            engine.persist_history_progress();
                        }
                    }
                    if engine.promote_loading() {
                        continue;
                    }
                    if engine.reached_track_end() {
                        rt.block_on(engine.finish_track());
                        stalled = 0;
                        continue;
                    }
                    // 没到末尾却停了，说明是卡住（网络断、解码出错）。
                    // 从当前位置原地续播，而不是当成播完跳下一首。
                    if lock(&engine.last_transport_at).elapsed() < std::time::Duration::from_secs(5) {
                        stalled = 0;
                        continue;
                    }
                    if !engine.stalled_midway() || lock(&engine.local_track).is_some() {
                        stalled = 0;
                        continue;
                    }
                    stalled += 1;
                    if stalled < 3 {
                        continue;
                    }
                    stalled = 0;
                    let _ = rt.block_on(engine.refresh_online_audio(engine.snapshot()));
                }
            });
        if let Err(e) = spawned {
            eprintln!("结束检测线程起不来: {e}");
        }
    }

    async fn refresh_online_audio(
        self: &Arc<Self>,
        snapshot: PlayerSnapshot,
    ) -> Result<PlayerSnapshot, WireError> {
        let Some(track) = snapshot.track else {
            return Ok(self.snapshot());
        };
        let line = if snapshot.mode == crate::wire::PlayMode::Watch {
            self.watch_gate.backup_line(&track.key)
        } else {
            None
        };
        if let Some(page) = &snapshot.page {
            self.discard_preloaded_page(&track.key, page.cid);
        }
        *lock(&self.pending_resume) = Some((track.key.clone(), snapshot.position_ms));
        let next = self.start_playback(
            &track,
            line.map(|_| Millis(snapshot.duration_ms)),
            None,
            line.unwrap_or(false),
        ).await?;
        if let Some(backup_line) = line {
            self.emit(AppEvent::WatchAudioRecovered {
                key: track.key.as_opaque().to_owned(),
                page: snapshot.page.map_or(1, |page| page.no),
                position_ms: snapshot.position_ms,
                backup_line,
            });
        }
        Ok(next)
    }

    fn persist_history_progress(&self) {
        let snapshot = self.snapshot();
        if !matches!(snapshot.phase.as_str(), "playing" | "paused") {
            return;
        }
        if let Some(track) = snapshot.track {
            let page = snapshot.page.map(|p| (p.no, p.duration_ms));
            let _ = self.library.set_history_position(track.key.as_opaque(), snapshot.position_ms, page);
        }
    }

    async fn finish_track(self: &Arc<Self>) {
        self.persist_history_progress();
        let snapshot = self.snapshot();
        if snapshot.mode == crate::wire::PlayMode::Watch {
            if let Some((track, page)) = snapshot.track.as_ref().zip(snapshot.page.as_ref()) {
                let _ = self.library.finish_watch_part(track.key.as_opaque(), page.no);
            }
        }
        // 「播完当前」排在单集循环和自动连播之前：这条播完就停，不再重播也不切下一首。
        if *lock(&self.sleep) == Some(SleepTimer::EndOfTrack) {
            *lock(&self.sleep) = None;
            lock(&self.player).pause();
            self.update_output_volume(|output| output.sleep_gain = 1.0);
            let mut st = lock(&self.state);
            *st = std::mem::replace(&mut *st, PlayerState::Idle).ended();
            drop(st);
            self.emit_state();
            return;
        }
        let local = lock(&self.local_track).clone();
        let repeat_one = *lock(&self.repeat) == "one";
        if let Some(key) = local.as_ref() {
            if repeat_one && self.start_local(key, false).is_ok() {
                return;
            }
        }
        let offline = snapshot.track.as_ref().is_some_and(|track| {
            lock(&self.queue).current().is_some_and(|entry| entry.offline && entry.track.key == track.key)
        });
        let stop_after_part = snapshot.track.as_ref().is_some_and(|track| {
            self.watch_autoplay_for(&track.key).is_some_and(|policy| {
                !policy.permits(next_video_part(track, snapshot.page.as_ref()).is_some())
            })
        });
        if (local.is_some() && !offline)
            || *lock(&self.mode) == crate::wire::PlayMode::Watch
            || (stop_after_part && !repeat_one)
        {
            lock(&self.player).pause();
            let mut st = lock(&self.state);
            *st = std::mem::replace(&mut *st, PlayerState::Idle).ended();
            drop(st);
            self.emit_state();
        } else if let Err(error) = self.next().await {
            self.emit(AppEvent::Notice {
                error,
                op: "播放下一首".into(),
            });
            let mut st = lock(&self.state);
            *st = std::mem::replace(&mut *st, PlayerState::Idle).ended();
        }
    }

    /// 时钟停了且状态还认为在播，说明解码器到了末尾。
    fn reached_track_end(&self) -> bool {
        if lock(&self.state).phase() != "playing" {
            return false;
        }
        // 只有解码器真的报「到末尾」才算播完。
        // 用位置数字判断不可靠：实测播到 5:13（时长 5:17）就 EOF 了，
        // 差 4 秒会被误判成「卡住」然后重播同一首。
        let ended = lock(&self.player).take_ended();
        ended
    }

    /// 取流完成、且声卡已经输出首批样本后，才把 loading 迁到 playing。
    fn promote_loading(&self) -> bool {
        let (token, track_key) = match &*lock(&self.state) {
            PlayerState::Loading { token, track } => (*token, track.clone()),
            _ => return false,
        };
        let local = self.is_local_track(&track_key);
        let (clock_playing, ended) = {
            let player = lock(&self.player);
            let ended = player.peek_ended();
            let started = player.is_started();
            if player.load_failed() || (local && ended && !started) {
                drop(player);
                if !self.load_is_current(token) {
                    return false;
                }
                *lock(&self.pending_prepared) = None;
                let mut st = lock(&self.state);
                *st = std::mem::replace(&mut *st, PlayerState::Idle)
                    .fail(crate::state::Fault::Decode("音轨打不开".into()));
                drop(st);
                let error = if local {
                    self.fail_local_download(&track_key)
                } else {
                    WireError::internal("音轨打不开，换一条或稍后重试")
                };
                self.emit(AppEvent::Notice {
                    error,
                    op: "播放".into(),
                });
                self.emit_state();
                return true;
            }
            let paused = player.ready_while_paused();
            if !started && !ended && !paused {
                return false;
            }
            (player.clock().is_playing() && !paused, ended)
        };
        let prepared = {
            let mut pending = lock(&self.pending_prepared);
            match pending.as_ref() {
                Some((pending_token, _)) if *pending_token == token => {
                    pending.take().map(|(_, prepared)| prepared)
                }
                _ => None,
            }
        };
        let Some(prepared) = prepared else {
            return false;
        };
        let mut st = lock(&self.state);
        let current = match &*st {
            PlayerState::Loading { token: current, .. } if *current == token => {
                std::mem::replace(&mut *st, PlayerState::Idle)
            }
            _ => return false,
        };
        {
            let mut pending = lock(&self.pending_resume);
            if !local && pending.as_ref().is_some_and(|(key, _)| key == &track_key) {
                *pending = None;
            }
        }
        let next = current.stream_ready(token, prepared);
        let watch_mode = *lock(&self.mode) == crate::wire::PlayMode::Watch;
        *st = if ended {
            // 极短音频可能在状态迁到 playing 之前就播完了。看模式下直接给
            // 结束面板；听模式留在 playing，让下一拍看门狗走正常的自动下一首。
            if watch_mode {
                next.ended()
            } else {
                next
            }
        } else if clock_playing {
            next
        } else {
            next.pause()
        };
        drop(st);
        if ended && watch_mode {
            lock(&self.player).pause();
            let _ = lock(&self.player).take_ended();
        }
        let at = if local { 0 } else { lock(&self.player).clock().position_ms() };
        self.record_history_start(&track_key, at);
        self.emit_state();
        true
    }

    fn start_paused(
        &self, state: &mut PlayerState, key: &TrackKey, token: LoadToken, prepared: Prepared, at: u64,
    ) {
        *state = std::mem::replace(state, PlayerState::Idle).stream_ready(token, prepared).pause();
        self.record_history_start(key, at);
    }

    fn record_history_start(&self, key: &TrackKey, at: u64) {
        let Ok(track) = self.track_of(key) else { return };
        let Ok(id) = self.library.upsert_track(&track) else { return };
        let page = self.active_page(key).map(|p| (p.no, p.duration_ms));
        let _ = self.library.push_history(id, at, page);
    }

    fn fail_local_download(&self, key: &TrackKey) -> WireError {
        let error = WireError::input("key", LOCAL_AUDIO_DECODE_ERROR);
        let mut downloads = lock(&self.downloads);
        if let Some(view) = downloads.iter_mut().find(|view| view.key == key.as_opaque()) {
            view.state = "failed".into();
            view.progress = 0.0;
            view.error = Some(error.message().into());
            let _ = self.library.update_download(
                &view.key,
                view.path.as_deref(),
                &view.state,
                view.error.as_deref(),
            );
            self.emit(AppEvent::Download {
                view: view.clone(),
            });
        }
        error
    }

    /// 状态说在播、时钟却停了，而且离末尾还远——这是卡住，不是播完。
    fn stalled_midway(&self) -> bool {
        if lock(&self.state).phase() != "playing" {
            return false;
        }
        let player = lock(&self.player);
        // 时钟还在走就不是卡住；自然播完也不算卡住（那条走 reached_track_end）
        !player.clock().is_playing() && !player.peek_ended()
    }

    fn persist_queue(&self) {
        let (tracks, index, current, offline) = {
            let queue = lock(&self.queue);
            let current = queue.current().map(|entry| entry.track.key.clone());
            (queue.items(), queue.index(), current, queue.offline_flags())
        };
        let bookmark = lock(&self.listen_bookmark).clone();
        let (position_ms, page) = current.as_ref().map_or((0, None), |key| {
            if let Some(bookmark) = &bookmark {
                let at = bookmark.current.as_ref()
                    .filter(|(current, _)| current == key)
                    .map_or(0, |(_, at)| *at);
                let page = bookmark.page.as_ref()
                    .filter(|(current, _)| current == key)
                    .map(|(_, page)| page.clone());
                (at, page)
            } else {
                (self.listen_queue_position(key), self.active_page(key))
            }
        });
        // 存完整曲目而不只是 key：恢复时不必重新拉 29 首详情，打开即用。
        // 进度也一起存，否则用户还得自己拖回去。
        let snapshot = serde_json::json!({
            "tracks": tracks,
            "index": index,
            "position_ms": position_ms,
            "page": page,
            "offline": offline,
        });
        if let Ok(json) = serde_json::to_string(&snapshot) {
            let _ = self.library.save_queue(&json);
        }
    }

    fn listen_queue_position(&self, key: &TrackKey) -> u64 {
        let state = lock(&self.state).clone();
        let local = lock(&self.local_track).clone();
        self.position_for(local.as_ref().unwrap_or(key), &state)
    }

    /// 启动时恢复上次的队列，缺的曲目在后台慢慢补齐。
    ///
    /// 先恢复能立刻拿到的，剩下的交给 [`Engine::backfill_queue`]，
    /// 启动不会被几十次网络请求拖住。
    fn restore_queue(self: &Arc<Self>) {
        let Ok(Some(raw)) = self.library.load_queue() else {
            return;
        };
        // 兼容旧格式：老版本存的是纯 key 数组。
        let parsed: serde_json::Value = match serde_json::from_str(&raw) {
            Ok(v) => v,
            Err(_) => return,
        };
        let saved_page = serde_json::from_value::<PageRef>(parsed["page"].clone()).ok();
        let offline = parsed["offline"]
            .as_array()
            .map(|values| values.iter().map(|value| value.as_bool().unwrap_or(false)).collect::<Vec<_>>())
            .unwrap_or_default();
        let (keys, saved_index, saved_ms, saved_tracks): (
            Vec<String>,
            usize,
            u64,
            Vec<Track>,
        ) = if parsed.is_array() {
            match serde_json::from_value::<Vec<String>>(parsed) {
                Ok(keys) => (keys, 0, 0, Vec::new()),
                Err(_) => return,
            }
        } else {
            let keys = parsed["keys"]
                .as_array()
                .map(|a| a.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
                .unwrap_or_default();
            let tracks = serde_json::from_value::<Vec<Track>>(parsed["tracks"].clone())
                .unwrap_or_default();
            (
                keys,
                parsed["index"].as_u64().unwrap_or(0) as usize,
                parsed["position_ms"].as_u64().unwrap_or(0),
                tracks,
            )
        };
        if keys.is_empty() && saved_tracks.is_empty() {
            return;
        }
        if !saved_tracks.is_empty() {
            // 新格式：曲目就在快照里，直接恢复，不用等网络。
            for t in &saved_tracks {
                self.remember(t);
            }
            let start = saved_index.min(saved_tracks.len().saturating_sub(1));
            let mut q = lock(&self.queue);
            q.replace_from_tracks(&saved_tracks, start);
            q.restore_offline_flags(&offline);
            let key = &saved_tracks[start].key;
            *lock(&self.pending_resume) = Some((key.clone(), saved_ms));
            *lock(&self.page) = saved_page.map(|page| (key.clone(), page));
            return;
        }
        let tracks = self.tracks_for(&keys);
        if !tracks.is_empty() {
            let start = saved_index.min(tracks.len().saturating_sub(1));
            let mut q = lock(&self.queue);
            q.replace_from_tracks(&tracks, start);
            q.restore_offline_flags(&offline);
        }
        let saved_key = TrackKey::from_provider(keys[saved_index.min(keys.len() - 1)].clone());
        *lock(&self.pending_resume) = Some((saved_key, saved_ms));

        // 有缺的就后台补，补完再整体替换队列。
        let already = tracks.len();
        if already < keys.len() {
            // 补全期间用户可能清空、重排、切歌或换了新队列。记下开始时的
            // 队列代数，回来时只要变过就不覆盖。
            let generation = lock(&self.queue).generation();
            let engine = self.clone();
            std::thread::spawn(move || {
                let rt = match tokio::runtime::Builder::new_current_thread().enable_all().build() {
                    Ok(rt) => rt,
                    Err(_) => return,
                };
                let total = keys.len();
                *lock(&engine.restoring) = Some((already, total));
                rt.block_on(async {
                    let mut done = already;
                    for key in &keys {
                        if !lock(&engine.known).contains_key(key) {
                            let track_key = TrackKey::from_provider(key.clone());
                            if let Ok(detail) = engine.source.detail(&track_key).await {
                                engine.remember(&detail.track);
                            }
                            // 限速队列本身会排队，这里只需要给彼此留点间隔。
                            tokio::time::sleep(std::time::Duration::from_millis(400)).await;
                        }
                        done += 1;
                        *lock(&engine.restoring) = Some((done, total));
                    }
                    let filled = engine.tracks_for(&keys);
                    replace_queue_if_untouched(
                        &mut lock(&engine.queue),
                        generation,
                        &filled,
                        saved_index,
                    );
                    *lock(&engine.restoring) = None;
                });
            });
        }
    }

    /// 按 key 列表取已知曲目，顺序保持。
    fn tracks_for(&self, keys: &[String]) -> Vec<Track> {
        let known = lock(&self.known);
        keys.iter().filter_map(|k| known.get(k).cloned()).collect()
    }

    pub fn queue_append(&self, tracks: Vec<Track>) -> QueueView {
        let mut queue = lock(&self.queue);
        for track in tracks {
            if queue.entry_id_of(track.key.as_opaque()).is_none() {
                self.remember_persisted(&track);
                queue.push_back(track);
            }
        }
        drop(queue);
        self.persist_queue();
        self.queue_view()
    }

    /// 从队列里移除一首。移除的是当前项时，光标落到原位置的下一首。
    pub fn queue_remove(&self, key: &str) -> Result<QueueView, WireError> {
        let player_idle = matches!(*lock(&self.state), PlayerState::Idle);
        let mut queue = lock(&self.queue);
        let id = queue
            .entry_id_of(key)
            .ok_or_else(|| WireError::input("key", "这一项不在队列里"))?;
        let was_current = queue.current().is_some_and(|entry| entry.id == id);
        queue.remove(id);
        if was_current && player_idle {
            self.discard_resume_for_other_track(queue.current().map(|entry| &entry.track.key));
        }
        drop(queue);
        self.persist_queue();
        let queue = lock(&self.queue);
        Ok(QueueView {
            items: queue.items(),
            index: queue.index(),
        })
    }

    /// 清空队列。
    pub fn queue_clear(&self) -> Result<QueueView, WireError> {
        let saved = lock(&self.queue).take_clear_snapshot();
        *lock(&self.cleared_queue) = saved;
        self.persist_queue();
        self.emit_state();
        Ok(QueueView {
            items: Vec::new(),
            index: None,
        })
    }

    /// 撤销最近一次清空：整个队列原样放回，随机顺序和当前项都不丢。
    pub fn queue_undo_clear(&self) -> Result<QueueView, WireError> {
        let saved = lock(&self.cleared_queue).take();
        let Some(saved) = saved else {
            return Err(WireError::input("queue", "没有可撤销的清空"));
        };
        {
            let mut q = lock(&self.queue);
            q.restore_from_snapshot(saved);
            let pref = *lock(&self.shuffle_pref);
            q.set_shuffle(pref);
        }
        self.persist_queue();
        self.emit_state();
        Ok(self.queue_view())
    }

    /// 队列内重排。`from` 与 `to` 都是条目身份，不是下标，所以重排后光标不会错位。
    pub fn queue_move(&self, from: &str, to: Option<&str>) -> Result<QueueView, WireError> {
        let mut queue = lock(&self.queue);
        let from_id = queue
            .entry_id_of(from)
            .ok_or_else(|| WireError::input("from", "这一项不在队列里"))?;
        let before = to.map(|key| queue.entry_id_of(key)
            .ok_or_else(|| WireError::input("to", "目标项不在队列里"))).transpose()?;
        if before != Some(from_id) {
            queue.move_entry(from_id, before);
        }
        drop(queue);
        self.persist_queue();
        let queue = lock(&self.queue);
        Ok(QueueView {
            items: queue.items(),
            index: queue.index(),
        })
    }

    /// 队列恢复进度。界面据此显示「正在恢复 n/m」。
    pub fn queue_restore_progress(&self) -> Option<(usize, usize)> {
        *lock(&self.restoring)
    }

    pub fn queue_view(&self) -> QueueView {
        let q = lock(&self.queue);
        QueueView {
            items: q.items(),
            index: q.index(),
        }
    }

    /// 播放历史，最近的在前。
    pub fn history(&self, limit: u32) -> Result<Vec<Track>, WireError> {
        let tracks = self.library.history(limit)?;
        for track in &tracks {
            self.remember_persisted(track);
        }
        Ok(tracks)
    }

    pub fn database_backup(&self) -> Option<&Path> {
        self.database_backup.as_deref()
    }

    pub fn watch_progress(&self, keys: &[String]) -> Result<HashMap<String, WatchProgress>, WireError> {
        Ok(self.library.watch_progress(keys)?)
    }

    pub fn import_watch_progress(&self, legacy: HashMap<String, WatchProgress>) -> Result<(), WireError> {
        Ok(self.library.import_watch_progress(&legacy)?)
    }

    pub fn clean_download_staging(&self) {
        if let Err(error) = crate::download::clean_staging(&downloads_dir()) {
            eprintln!("清理上次下载的暂存文件失败：{error}");
        }
    }

    pub fn shutdown(&self) {
        self.stopped.store(true, Ordering::Release);
        self.persist_history_progress();
        self.persist_queue();
        self.persist_cookies(true);
        self.download_jobs.shutdown();
    }

    /// 删掉某首歌的历史。
    pub fn history_delete(&self, key: &str) -> Result<(), WireError> {
        self.library.delete_history(key)?;
        self.emit(AppEvent::LibraryChanged);
        Ok(())
    }

    /// 清空历史。
    pub fn history_clear(&self) -> Result<(), WireError> {
        self.library.clear_history()?;
        self.emit(AppEvent::LibraryChanged);
        Ok(())
    }

    pub fn local_search_catalog(&self, note_keys: Vec<String>) -> Result<crate::wire::LocalSearchCatalog, WireError> {
        use crate::{season_follow, wire::{LocalSearchCatalog, SearchGroup}};
        let seasons = season_follow::load(&self.library)?.into_iter().map(|follow| SearchGroup {
            tracks: follow.episodes.iter().map(|episode| season_follow::episode_track(&follow, episode)).collect(),
            label: follow.title,
        }).collect();
        let mut note_tracks = Vec::new();
        for key in note_keys {
            if let Some(track) = self.find_track(&TrackKey::from_provider(key))? {
                note_tracks.push(track);
            }
        }
        let (cloud, cloud_changed) = if let Some(mid) = self.source.local_account_mid() {
            let cached = self.library.get_setting(&format!("local_search_cloud_{mid}"))?;
            let groups = cached.map(|json| serde_json::from_str(&json)).transpose()
                .map_err(|e| WireError::internal(e.to_string()))?;
            let changed = self.library.get_setting(&format!("local_search_dirty_{mid}"))?;
            (groups, changed.as_deref() == Some("1"))
        } else {
            (None, false)
        };
        let available: HashSet<_> = self.downloads().into_iter()
            .filter(|entry| entry.state == "done").map(|entry| entry.key).collect();
        let mut library = self.library.search_history_downloads()?;
        library.retain_mut(|row| {
            row.downloaded = available.contains(row.track.key.as_opaque());
            row.in_history || row.downloaded
        });
        Ok(LocalSearchCatalog { library, seasons, cloud, cloud_changed, note_tracks })
    }

    pub fn save_local_search_cloud(&self, mid: u64, groups: Vec<crate::wire::SearchGroup>) -> Result<(), WireError> {
        if self.auth().user.map(|user| user.mid) != Some(mid) {
            return Err(WireError::input("mid", "登录账号已改变，请重新同步"));
        }
        let json = serde_json::to_string(&groups).map_err(|e| WireError::internal(e.to_string()))?;
        self.library.set_setting(&format!("local_search_cloud_{mid}"), &json)?;
        self.library.set_setting(&format!("local_search_dirty_{mid}"), "0")?;
        Ok(())
    }

    fn mark_search_cloud_changed(&self) {
        if let Some(mid) = self.source.local_account_mid() {
            let _ = self.library.set_setting(&format!("local_search_dirty_{mid}"), "1");
        }
    }

    /// 带播放时间的历史，用于按日期分组。
    pub fn history_with_time(
        &self,
        limit: u32,
        before: Option<(i64, u64)>,
    ) -> Result<Vec<HistoryEntry>, WireError> {
        let entries = self
            .library
            .history_with_time(limit, before.map(|(played_at, id)| (played_at, id as i64)))?;
        for entry in &entries {
            self.remember_persisted(&entry.track);
        }
        Ok(entries)
    }

    /// 某条视频上次看到的位置，观看页打开时用来定位。
    pub fn history_position(&self, key: &str) -> Result<Option<u64>, WireError> {
        Ok(self.library.history_position(key)?)
    }

    /// 批量查历史进度，给右栏推荐画看过的进度。
    pub fn history_positions(&self, keys: &[String]) -> Result<Vec<(String, u64)>, WireError> {
        Ok(self.library.history_positions(keys)?)
    }

    fn map_playlist_error(err: bilimusic_store::StoreError) -> WireError {
        match err {
            bilimusic_store::StoreError::Invalid(message) => WireError::input("playlist", message),
            other => WireError::from(other),
        }
    }

    pub fn playlists(&self) -> Result<Vec<bilimusic_store::Playlist>, WireError> {
        Ok(self.library.playlists()?)
    }

    pub fn create_playlist(&self, name: &str) -> Result<bilimusic_store::Playlist, WireError> {
        let playlist = self
            .library
            .create_playlist(name)
            .map_err(Self::map_playlist_error)?;
        self.emit(AppEvent::LibraryChanged);
        Ok(playlist)
    }

    pub fn add_to_playlist(&self, playlist_id: i64, key: &TrackKey) -> Result<(), WireError> {
        let track = self.track_of(key)?;
        let id = self.library.upsert_track(&track)?;
        self.library.add_to_playlist(playlist_id, id)?;
        self.emit(AppEvent::LibraryChanged);
        Ok(())
    }

    pub fn playlist_tracks(&self, playlist_id: i64) -> Result<Vec<Track>, WireError> {
        let tracks = self.library.playlist_tracks(playlist_id)?;
        for track in &tracks {
            self.remember_persisted(track);
        }
        Ok(tracks)
    }

    pub fn rename_playlist(&self, playlist_id: i64, name: &str) -> Result<bilimusic_store::Playlist, WireError> {
        let playlist = self
            .library
            .rename_playlist(playlist_id, name)
            .map_err(Self::map_playlist_error)?;
        self.emit(AppEvent::LibraryChanged);
        Ok(playlist)
    }

    pub fn delete_playlist(&self, playlist_id: i64) -> Result<(), WireError> {
        self.library.delete_playlist(playlist_id)?;
        self.emit(AppEvent::LibraryChanged);
        Ok(())
    }

    pub fn remove_from_playlist(&self, playlist_id: i64, key: &TrackKey) -> Result<(), WireError> {
        self.library.remove_from_playlist(playlist_id, key)?;
        self.emit(AppEvent::LibraryChanged);
        Ok(())
    }

    pub fn reorder_playlist(
        &self,
        playlist_id: i64,
        key: &TrackKey,
        before_key: Option<&TrackKey>,
    ) -> Result<Vec<Track>, WireError> {
        let track_id = self
            .library
            .track_id_by_key(key)?
            .ok_or_else(|| WireError::input("key", "要移动的项不在这个歌单里"))?;
        let before_id = before_key
            .map(|target| {
                self.library
                    .track_id_by_key(target)?
                    .ok_or_else(|| WireError::input("before_key", "目标项不在这个歌单里"))
            })
            .transpose()?;
        self.library
            .reorder_playlist(playlist_id, track_id, before_id)
            .map_err(Self::map_playlist_error)?;
        self.emit(AppEvent::LibraryChanged);
        self.playlist_tracks(playlist_id)
    }

    fn record_pending_reaction(
        &self,
        key: &TrackKey,
        kind: ReactionKind,
        want: bool,
    ) -> Result<Option<Reaction>, WireError> {
        let Some(mid) = self
            .source
            .local_account_mid()
            .or_else(|| self.source.nav().mid)
        else {
            return Ok(None);
        };
        let Some(track) = self.find_track(key)? else {
            return Ok(None);
        };
        let id = self.library.upsert_track(&track)?;
        Ok(Some(self.library.set_reaction(id, mid, kind, want)?))
    }

    fn settle_reaction(
        &self,
        pending: Option<Reaction>,
        result: Result<(), bilimusic_bili::error::BiliError>,
    ) -> Result<(), WireError> {
        match result {
            Ok(()) => {
                if let Some(reaction) = pending {
                    if reaction.state == ReactionState::Pending {
                        self.library.mark_reaction(&reaction, ReactionState::Synced)?;
                    }
                }
                Ok(())
            }
            Err(err) => {
                let wire = WireError::from(err);
                if let Some(reaction) = pending {
                    if reaction.state == ReactionState::Pending
                        && Self::reaction_failure_state(&wire) == ReactionState::Rejected
                    {
                        self.library.mark_reaction(&reaction, ReactionState::Rejected)?;
                    }
                }
                Err(wire)
            }
        }
    }

    pub async fn like_set(&self, key: &TrackKey, liked: bool) -> Result<(), WireError> {
        let pending = self.record_pending_reaction(key, ReactionKind::Like, liked)?;
        let result = self.source.set_like(key, liked).await;
        self.settle_reaction(pending, result)
    }

    /// 投币。真实写进 B 站账号，失败会返回可读的错误。
    /// 批量读互动状态，用于把界面上的心/星点亮成账号里的真实状态。
    pub async fn relation_states(
        &self,
        keys: Vec<String>,
    ) -> Result<Vec<(String, bool, bool, u32)>, WireError> {
        let mut out = Vec::new();
        for key in keys {
            let track_key = TrackKey::from_provider(key.clone());
            match self.source.relation_state(&track_key).await {
                Ok((liked, faved, coin)) => out.push((key, liked, faved, coin)),
                // 未登录时整批都不会成功，直接返回错误让界面提示登录
                Err(bilimusic_bili::error::BiliError::NeedsLogin(m)) => {
                    return Err(WireError::needs_login(m))
                }
                // 单条失败跳过，不拖垮整批
                Err(_) => {}
            }
        }
        Ok(out)
    }

    pub async fn coin_set(&self, key: &TrackKey, count: u8, also_like: bool) -> Result<(), WireError> {
        self.source.add_coin(key, count, also_like).await?;
        Ok(())
    }

    pub async fn author_card(
        &self,
        mid: u64,
    ) -> Result<bilimusic_bili::sync::AuthorCard, WireError> {
        Ok(self.source.author_card(mid).await?)
    }

    pub async fn space_notice(&self, mid: u64) -> Result<Option<String>, WireError> {
        Ok(self.source.space_notice(mid).await?)
    }

    pub async fn space_room(&self, mid: u64) -> Result<Option<crate::wire::SpaceRoom>, WireError> {
        Ok(self.source.space_room(mid).await?)
    }

    pub async fn space_medal_wall(&self, mid: u64) -> Result<crate::wire::MedalWall, WireError> {
        Ok(self.source.space_medal_wall(mid).await?)
    }

    pub async fn space_profile(&self, mid: u64) -> Result<crate::wire::SpaceProfile, WireError> {
        Ok(self.source.space_profile(mid).await?)
    }

    /// 从某个收藏夹移出一条。
    pub async fn unfav_from(&self, key: &TrackKey, folder: i64) -> Result<(), WireError> {
        self.source.unfav_from(key, folder).await?;
        self.mark_search_cloud_changed();
        Ok(())
    }

    pub async fn fav_folders(&self, all: bool) -> Result<Vec<bilimusic_bili::sync::FavFolder>, WireError> {
        if all { Ok(self.source.all_fav_folders().await?) } else { Ok(self.source.fav_folders().await?) }
    }

    pub async fn fav_covers(&self, folder_id: i64, limit: u32) -> Result<Vec<String>, WireError> {
        Ok(self.source.fav_covers(folder_id, limit).await?)
    }

    pub async fn liked_videos(&self) -> Result<Vec<Track>, WireError> {
        let tracks = self.source.liked_videos().await?;
        for t in &tracks {
            self.remember(t);
        }
        Ok(tracks)
    }

    pub async fn video_tags(&self, key: &TrackKey) -> Result<Vec<String>, WireError> {
        Ok(self.source.video_tags(&key.as_opaque()).await?)
    }

    pub async fn comment_emotes(&self) -> Result<Vec<(String, String)>, WireError> {
        Ok(self.source.comment_emotes().await?)
    }

    pub async fn search_users(
        &self,
        keyword: &str,
        page: u32,
    ) -> Result<Vec<bilimusic_bili::sync::UserHit>, WireError> {
        Ok(self.source.search_users(keyword, page).await?)
    }

    pub async fn ranking(&self, rid: u32) -> Result<Vec<Track>, WireError> {
        let tracks = self.source.ranking(rid).await?;
        for t in &tracks {
            self.remember(t);
        }
        Ok(tracks)
    }

    /// 分区最新投稿。发现页的分区范围只换内容，不换页面。
    pub async fn region_new(&self, rid: u32, page: u32) -> Result<Vec<Track>, WireError> {
        let tracks = self.source.region_new(rid, page).await?;
        for t in &tracks {
            self.remember(t);
        }
        Ok(tracks)
    }

    pub async fn discovery_regions(&self) -> Result<Vec<crate::wire::DiscoveryRegion>, WireError> {
        Ok(self.source.discovery_regions().await?)
    }

    pub async fn discovery_region_feed(&self, rid: u32, page: u32) -> Result<Vec<Track>, WireError> {
        let tracks = self.source.discovery_region_feed(rid, page).await?;
        for track in &tracks {
            self.remember(track);
        }
        Ok(tracks)
    }

    /// 直播推荐位。
    pub async fn live_rooms(
        &self,
        count: u32,
        page: u32,
    ) -> Result<Vec<crate::wire::LiveRoomView>, WireError> {
        let rooms = self.source.live_rooms(count, page).await?;
        Ok(rooms
            .into_iter()
            .map(|room| crate::wire::LiveRoomView {
                url: format!("https://live.bilibili.com/{}", room.room_id),
                room_id: room.room_id,
                title: room.title,
                uname: room.uname,
                face: room.face,
                cover: room.cover,
                area: room.area,
                online: room.online,
            })
            .collect())
    }

    /// 番剧更新表。
    pub async fn bangumi_timeline(
        &self,
    ) -> Result<Vec<crate::wire::BangumiDayView>, WireError> {
        let days = self.source.bangumi_timeline().await?;
        Ok(days
            .into_iter()
            .map(|day| crate::wire::BangumiDayView {
                date: day.date,
                weekday: day.weekday,
                today: day.today,
                episodes: day
                    .episodes
                    .into_iter()
                    .map(|ep| crate::wire::BangumiEpisodeView {
                        url: format!("https://www.bilibili.com/bangumi/play/ss{}", ep.season_id),
                        season_id: ep.season_id,
                        title: ep.title,
                        cover: ep.cover,
                        pub_index: ep.pub_index,
                        pub_time: ep.pub_time,
                    })
                    .collect(),
            })
            .collect())
    }

    /// 番剧排行。
    pub async fn bangumi_rank(
        &self,
        count: usize,
        season_type: u32,
    ) -> Result<Vec<crate::wire::BangumiView>, WireError> {
        if !(1..=5).contains(&season_type) {
            return Err(WireError::input("season_type", "分类必须为 1 到 5"));
        }
        let list = self.source.bangumi_rank(count, season_type).await?;
        Ok(list.into_iter().map(bangumi_view).collect())
    }

    /// 当前账号的追番。
    pub async fn followed_bangumi(
        &self,
        page: u32,
    ) -> Result<(Vec<crate::wire::BangumiView>, u32), WireError> {
        let (list, total) = self.source.followed_bangumi(page).await?;
        Ok((list.into_iter().map(bangumi_view).collect(), total))
    }

    pub async fn popular(&self, page: u32) -> Result<crate::wire::PopularPage, WireError> {
        let (tracks, no_more, notes) = self.source.popular(page).await?;
        for t in &tracks {
            self.remember(t);
        }
        Ok(crate::wire::PopularPage {
            items: tracks
                .into_iter()
                .map(|track| crate::wire::PopularItemView {
                    note: notes.get(track.key.as_opaque()).cloned().unwrap_or_default(),
                    track,
                })
                .collect(),
            no_more,
        })
    }

    /// 每周必看的期数列表。
    pub async fn weekly_issues(&self) -> Result<Vec<crate::wire::WeeklyIssueView>, WireError> {
        let list = self.source.weekly_issues().await?;
        Ok(list
            .into_iter()
            .map(|issue| crate::wire::WeeklyIssueView {
                number: issue.number,
                subject: issue.subject,
                name: issue.name,
            })
            .collect())
    }

    /// 每周必看某一期的片单。
    pub async fn weekly_issue(&self, number: u32) -> Result<crate::wire::WeeklyPage, WireError> {
        let page = self.source.weekly_issue(number).await?;
        for t in &page.tracks {
            self.remember(t);
        }
        Ok(crate::wire::WeeklyPage {
            subject: page.subject,
            label: page.label,
            tracks: page.tracks,
            notes: page.notes,
        })
    }

    /// 入站必刷。返回标题、官方文案与带推荐语的条目。
    pub async fn precious(&self) -> Result<crate::wire::PreciousView, WireError> {
        let (title, explain, items) = self.source.precious().await?;
        for item in &items {
            self.remember(&item.track);
        }
        Ok(crate::wire::PreciousView {
            title,
            explain,
            items: items
                .into_iter()
                .map(|item| crate::wire::PreciousItemView {
                    track: item.track,
                    note: item.note,
                })
                .collect(),
        })
    }

    /// 观看页的元信息：在看人数与可用字幕轨。
    pub async fn watch_meta(&self, key: &TrackKey, cid: u64) -> Result<crate::wire::VideoMeta, WireError> {
        Ok(self.source.video_meta(&key.as_opaque(), cid).await?)
    }

    /// 这条视频的 AI 总结；没有总结的稿件返回 None。
    pub async fn watch_summary(
        &self,
        key: &TrackKey,
        cid: u64,
        up_mid: u64,
    ) -> Result<Option<crate::wire::VideoSummary>, WireError> {
        Ok(self
            .source
            .video_summary(&key.as_opaque(), cid, up_mid)
            .await?)
    }

    /// 一条字幕轨的全部台词。`lan` 为空时优先中文。
    pub async fn subtitle_cues(
        &self,
        key: &TrackKey,
        cid: Option<u64>,
        lan: Option<&str>,
    ) -> Result<Vec<crate::wire::SubtitleCue>, WireError> {
        Ok(self.source.subtitle_cues(key, cid, lan).await?)
    }

    /// 进度条悬停预览用的缩略图雪碧图。
    pub async fn video_shots(&self, key: &TrackKey, cid: u64) -> Result<crate::wire::VideoShots, WireError> {
        Ok(self.source.video_shots(&key.as_opaque(), cid).await?)
    }

    pub async fn fav_tracks(&self, folder_id: i64, page: u32) -> Result<crate::wire::FavTrackPage, WireError> {
        let tracks = self.source.fav_tracks(folder_id, page).await?;
        for t in &tracks.tracks {
            self.remember(t);
        }
        Ok(tracks)
    }

    pub async fn watch_later_set(&self, key: &TrackKey, on: bool) -> Result<(), WireError> {
        self.source.set_watch_later(key, on).await?;
        self.mark_search_cloud_changed();
        Ok(())
    }

    pub async fn follow_set(&self, mid: u64, on: bool) -> Result<(), WireError> {
        self.source.set_follow(mid, on).await?;
        Ok(())
    }

    pub async fn is_following(&self, mid: u64) -> Result<bool, WireError> {
        Ok(self.source.is_following(mid).await?)
    }

    pub async fn relation_followed_many(&self, mids: &[u64]) -> Result<Vec<(u64, bool)>, WireError> {
        Ok(self.source.relation_followed_many(mids).await?)
    }

    pub async fn fav_set(
        &self,
        key: &TrackKey,
        faved: bool,
        folder: Option<i64>,
    ) -> Result<(), WireError> {
        // reactions 表只记录默认收藏夹意图；指定自定义收藏夹时不写入默认夹待办，避免离线恢复后错改默认夹。
        let pending = if folder.is_none() {
            self.record_pending_reaction(key, ReactionKind::Fav, faved)?
        } else {
            None
        };
        let result = self.source.set_favorite(key, faved, folder).await;
        if result.is_ok() {
            self.mark_search_cloud_changed();
        }
        self.settle_reaction(pending, result)
    }

    pub async fn lyrics_get(self: &Arc<Self>, key: &TrackKey) -> Result<LyricDoc, WireError> {
        let track = self.track_of(key)?;
        if self.is_local_track(key) {
            return Ok(lyrics::from_local(&track).unwrap_or_else(LyricDoc::empty));
        }
        let page = self.active_page(key);
        let recording = (key.clone(), page.as_ref().map(|page| page.cid));
        let (send, result) = tokio::sync::oneshot::channel();
        {
            let mut cache = lock(&self.lyrics_cache);
            match cache.get_mut(&recording) {
                Some(LyricLookup::Cached { doc, expires_at })
                    if expires_at.is_none_or(|at| std::time::Instant::now() < at) => {
                        return Ok(doc.clone());
                    }
                Some(LyricLookup::Pending(waiters)) => waiters.push(send),
                _ => {
                    cache.insert(recording.clone(), LyricLookup::Pending(vec![send]));
                    self.spawn_lyric_lookup(recording, track, page);
                }
            }
        }
        result.await.map_err(|error| WireError::internal(error.to_string()))
    }

    fn spawn_lyric_lookup(
        self: &Arc<Self>, recording: Recording, mut track: Track, page: Option<PageRef>,
    ) -> tokio::task::JoinHandle<()> {
        let task = LyricTask { engine: Arc::clone(self), recording, result: None };
        tokio::spawn(async move {
            let mut task = task;
            if let Some(page) = page {
                if page.duration_ms > 0 {
                    track.duration = Some(Millis(page.duration_ms));
                }
                if track.pages.unwrap_or(1) > 1 && !page.title.is_empty() {
                    track.title = page.title;
                }
            }
            task.result = Some(task.engine.find_lyrics(&task.recording, &track).await);
        })
    }

    async fn find_lyrics(&self, recording: &Recording, track: &Track) -> (LyricDoc, bool) {
        match lyrics::from_local(track) {
            Some(doc) => (doc, true),
            None => {
                #[cfg(not(test))]
                let search_url = lyrics::LRCLIB_SEARCH_URL;
                #[cfg(test)]
                let search_url = &self.lyric_search_url;
                let (lyrics, subtitles) = tokio::join!(
                    lyrics::from_lrclib(&self.http, search_url, track),
                    self.source.subtitle_cues(&recording.0, recording.1, None)
                );
                match (lyrics, subtitles) {
                    (Ok(Some(doc)), _) => (doc, true),
                    (_, Ok(lines)) if !lines.is_empty() => (LyricDoc {
                        synced: true,
                        source: "bilibili-subtitle".into(),
                        lines: lines.into_iter()
                            .map(|cue| lyrics::LyricLine { at_ms: cue.at_ms, text: cue.text })
                            .collect(),
                    }, true),
                    (Ok(None), Ok(_)) => (LyricDoc::empty(), true),
                    _ => (LyricDoc::empty(), false),
                }
            }
        }
    }

    pub fn auth(&self) -> AuthSnapshot {
        let nav = self.source.nav();
        AuthSnapshot {
            logged_in: nav.is_login,
            user: nav.mid.map(|mid| AuthUser {
                mid,
                uname: nav.uname.unwrap_or_default(),
                avatar: nav.avatar,
                level: nav.level,
                coins: nav.coins,
            }),
        }
    }

    /// 重新拉一次设备指纹与登录态。网络恢复后由设置页触发，不用重启。
    pub async fn refresh_session(&self) -> Result<AuthSnapshot, WireError> {
        self.source
            .refresh_session_and_save(|session| self.write_cookies(session))
            .await?;
        let auth = self.auth();
        self.emit(AppEvent::AuthChanged { auth: auth.clone() });
        Ok(auth)
    }

    /// 把当前 cookie 写进应用数据目录。含登录令牌，只存本机。
    fn persist_cookies(&self, dirty_only: bool) {
        if let Err(error) = self.source.save_session(dirty_only, |session| self.write_cookies(session)) {
            eprintln!("保存登录状态失败：{error}");
        }
    }

    fn write_cookies(&self, session: &SessionCookies) -> std::io::Result<()> {
        let dir = self
            .cookie_file
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let mut file = tempfile::NamedTempFile::new_in(dir)?;
        serde_json::to_writer(&mut file, session)?;
        file.as_file().sync_all()?;
        file.persist(&self.cookie_file)?;
        Ok(())
    }

    pub async fn danmaku_colored(
        &self,
        key: &TrackKey,
        cid: Option<u64>,
    ) -> Result<Vec<crate::wire::DanmakuLine>, WireError> {
        Ok(self.source.danmaku_colored(key, cid).await?)
    }

    pub async fn danmaku_heat(
        &self,
        key: &TrackKey,
        buckets: usize,
        cid: Option<u64>,
    ) -> Result<Vec<u32>, WireError> {
        if self.is_local_track(key) {
            return Ok(Vec::new());
        }
        if let Some(page) = self.active_page(key).filter(|page| page.duration_ms > 0 && cid.is_none_or(|cid| cid == page.cid)) {
            return Ok(self.source.danmaku_heat_at(page.cid, buckets, page.duration_ms).await?);
        }
        Ok(self.source.danmaku_heat(key, buckets, cid).await?)
    }

    pub async fn video_meta(&self, key: &TrackKey) -> Result<bilimusic_bili::TrackDetail, WireError> {
        Ok(self.source.detail(key).await?)
    }

    /// 只取列表级信息（标题/封面/UP），给简介里的站内素材做紧凑预览。
    pub async fn video_brief(&self, key: &TrackKey) -> Result<Track, WireError> {
        Ok(self.source.detail(key).await?.track)
    }

    /// 这一稿所属的合集目录。详情带 `ugc_season` 才有内容，走同一份详情缓存。
    ///
    /// 列表页只在用户明确点开「所属合集」时调用，不在滚动时逐稿请求。
    pub async fn season_of(&self, key: &TrackKey) -> Result<Option<crate::wire::SeasonView>, WireError> {
        let detail = self.source.detail(key).await?;
        Ok(season_view(detail.season.as_ref(), key))
    }

    fn season_history(
        &self,
        follows: &[crate::season_follow::StoredSeasonFollow],
    ) -> Result<HashMap<String, u64>, WireError> {
        let keys = follows
            .iter()
            .flat_map(|follow| follow.episodes.iter())
            .map(|episode| episode.key.clone())
            .collect::<Vec<_>>();
        Ok(self
            .library
            .history_positions(&keys)?
            .into_iter()
            .collect())
    }

    fn season_summaries(
        &self,
        follows: &[crate::season_follow::StoredSeasonFollow],
    ) -> Result<Vec<crate::season_follow::SeasonFollowSummary>, WireError> {
        let history = self.season_history(follows)?;
        for follow in follows {
            for episode in &follow.episodes {
                let track = crate::season_follow::episode_track(follow, episode);
                self.remember_persisted(&track);
            }
        }
        Ok(follows
            .iter()
            .map(|follow| crate::season_follow::summary(follow, &history))
            .collect())
    }

    pub async fn season_follow_list(
        &self,
    ) -> Result<Vec<crate::season_follow::SeasonFollowSummary>, WireError> {
        let _guard = self.season_follow_gate.lock().await;
        let follows = crate::season_follow::load(&self.library)?;
        self.season_summaries(&follows)
    }

    pub async fn season_follow(
        &self,
        key: &TrackKey,
    ) -> Result<crate::season_follow::SeasonFollowDetail, WireError> {
        let _guard = self.season_follow_gate.lock().await;
        let detail = self.source.detail(key).await?;
        let season = season_view(detail.season.as_ref(), key)
            .ok_or_else(|| WireError::input("key", "这一稿没有可追更的合集"))?;
        let cover = detail
            .track
            .cover
            .as_deref()
            .or_else(|| season.episodes.iter().find_map(|episode| episode.cover.as_deref()));
        let mut follows = crate::season_follow::load(&self.library)?;
        let follow = crate::season_follow::upsert(
            &mut follows,
            &season,
            &detail.track.artist,
            cover,
            key.as_opaque(),
            unix_time_ms(),
        )?;
        let history = self.season_history(std::slice::from_ref(follow))?;
        let result = crate::season_follow::detail(follow, &history);
        self.season_summaries(std::slice::from_ref(follow))?;
        crate::season_follow::save(&self.library, &follows)?;
        Ok(result)
    }

    pub async fn season_follow_remove(
        &self,
        id: u64,
    ) -> Result<Vec<crate::season_follow::SeasonFollowSummary>, WireError> {
        let _guard = self.season_follow_gate.lock().await;
        let mut follows = crate::season_follow::load(&self.library)?;
        crate::season_follow::remove(&mut follows, id);
        crate::season_follow::save(&self.library, &follows)?;
        self.season_summaries(&follows)
    }

    pub async fn season_follow_refresh_all(
        &self,
    ) -> Result<crate::season_follow::SeasonFollowRefresh, WireError> {
        let _guard = self.season_follow_gate.lock().await;
        let mut follows = crate::season_follow::load(&self.library)?;
        let now = unix_time_ms();
        let mut changed = false;
        let mut failed = Vec::new();
        for follow in &mut follows {
            let key = TrackKey::from_provider(follow.anchor_key.clone());
            match self.source.refresh_detail(&key).await {
                Ok(detail) => {
                    if let Some(season) = season_view(detail.season.as_ref(), &key) {
                        if crate::season_follow::refresh(follow, &season, now) {
                            changed = true;
                        } else {
                            failed.push(follow.id);
                        }
                    } else {
                        failed.push(follow.id);
                    }
                }
                Err(error) => {
                    eprintln!("合集 {} 更新检查失败：{}", follow.id, error);
                    failed.push(follow.id);
                }
            }
        }
        if changed {
            crate::season_follow::save(&self.library, &follows)?;
            self.trim_older_downloads(&follows, self.download_policy()?.keep_recent)?;
        }
        Ok(crate::season_follow::SeasonFollowRefresh {
            items: self.season_summaries(&follows)?,
            failed,
        })
    }

    pub async fn season_follow_open(
        &self,
        id: u64,
    ) -> Result<crate::season_follow::SeasonFollowOpen, WireError> {
        let _guard = self.season_follow_gate.lock().await;
        let mut follows = crate::season_follow::load(&self.library)?;
        let index = follows
            .iter()
            .position(|follow| follow.id == id)
            .ok_or_else(|| WireError::input("id", "这个合集已经没有追更了"))?;
        let key = TrackKey::from_provider(follows[index].anchor_key.clone());
        let season = match self.source.refresh_detail(&key).await {
            Ok(detail) => season_view(detail.season.as_ref(), &key),
            Err(error) => {
                eprintln!("合集 {id} 目录刷新失败，使用本地快照：{error}");
                None
            }
        };
        let history = self.season_history(&follows)?;
        let open = crate::season_follow::open(
            &mut follows[index],
            season.as_ref(),
            unix_time_ms(),
            &history,
        );
        if open.refreshed {
            crate::season_follow::save(&self.library, &follows)?;
            self.trim_older_downloads(&follows, self.download_policy()?.keep_recent)?;
        }
        self.season_summaries(std::slice::from_ref(&follows[index]))?;
        Ok(open)
    }

    pub async fn season_follow_ack(
        &self,
        id: u64,
        episode_keys: &[String],
    ) -> Result<Vec<crate::season_follow::SeasonFollowSummary>, WireError> {
        let _guard = self.season_follow_gate.lock().await;
        let mut follows = crate::season_follow::load(&self.library)?;
        let follow = follows
            .iter_mut()
            .find(|follow| follow.id == id)
            .ok_or_else(|| WireError::input("id", "这个合集已经没有追更了"))?;
        crate::season_follow::acknowledge(follow, episode_keys, unix_time_ms());
        crate::season_follow::save(&self.library, &follows)?;
        self.season_summaries(&follows)
    }

    pub async fn season_follow_download_remaining(
        self: &Arc<Self>,
        id: u64,
    ) -> Result<usize, WireError> {
        let helper = crate::download::find_helper()
            .ok_or_else(|| WireError::internal("找不到 yt-dlp，请检查应用安装或 PATH"))?;
        self.season_follow_download_remaining_in(id, helper, downloads_dir())
            .await
    }

    async fn season_follow_download_remaining_in(
        self: &Arc<Self>,
        id: u64,
        helper: PathBuf,
        dir: PathBuf,
    ) -> Result<usize, WireError> {
        if !lock(&self.season_downloads).insert(id) {
            return Ok(0);
        }
        let guard = SeasonDownloadGuard {
            engine: self.clone(),
            id,
        };
        let follows = crate::season_follow::load(&self.library)?;
        let follow = follows
            .iter()
            .find(|follow| follow.id == id)
            .ok_or_else(|| WireError::input("id", "这个合集已经没有追更了"))?;
        let history = self.season_history(std::slice::from_ref(follow))?;
        let active_keys = self.downloads()
            .iter()
            .filter(|download| matches!(download.state.as_str(), "done" | "queued" | "running"))
            .map(|download| download.key.clone())
            .collect();
        let mut tracks = crate::season_follow::download_selection(follow, &history, &active_keys);
        let keep = self.download_policy()?.keep_recent;
        let older = download_space::older_episodes(&follows, keep);
        tracks.retain(|track| !older.contains(track.key.as_opaque()));
        for track in &tracks {
            self.remember_persisted(track);
        }
        if tracks.is_empty() {
            return Ok(0);
        }
        let engine = self.clone();
        let count = tracks.len();
        tokio::spawn(async move {
            let _guard = guard;
            let mut events = engine.subscribe();
            for track in tracks {
                let expected = track.key.as_opaque().to_string();
                let view = match engine.enqueue_download_in(
                    &track.key,
                    helper.clone(),
                    dir.clone(),
                ) {
                    Ok(view) => view,
                    Err(error) => {
                        eprintln!("合集第 {} 集下载未能启动：{}", track.key.as_opaque(), error);
                        engine.emit(AppEvent::Notice {
                            error,
                            op: "下载合集音频".into(),
                        });
                        continue;
                    }
                };
                if matches!(view.state.as_str(), "done" | "failed" | "missing") {
                    continue;
                }
                loop {
                    match tokio::time::timeout(std::time::Duration::from_millis(500), events.recv()).await {
                        Ok(Ok(AppEvent::Download { view }))
                            if view.key == expected
                                && matches!(view.state.as_str(), "done" | "failed" | "missing") =>
                        {
                            break;
                        }
                        Ok(Ok(_)) => {}
                        Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_)))
                        | Err(_) => {
                            let finished = lock(&engine.downloads).iter().find(|download| {
                                download.key == expected
                            }).map(|download| {
                                matches!(download.state.as_str(), "done" | "failed" | "missing")
                            }).unwrap_or(true);
                            if finished {
                                break;
                            }
                        }
                        Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) => break,
                    }
                }
            }
        });
        Ok(count)
    }

    pub fn season_follow_download_active(&self, id: u64) -> bool {
        lock(&self.season_downloads).contains(&id)
    }

    pub async fn related(&self, key: &TrackKey) -> Result<Vec<Track>, WireError> {
        if self.is_local_track(key) {
            return Ok(Vec::new());
        }
        let tracks = self.source.related(key).await?;
        for t in &tracks {
            self.remember(t);
        }
        Ok(tracks)
    }

    pub async fn danmaku(&self, key: &TrackKey) -> Result<Vec<String>, WireError> {
        Ok(self.source.danmaku(key).await?)
    }

    pub async fn mv_url(&self, key: &TrackKey) -> Result<String, WireError> {
        Ok(self.source.mv_url(key).await?)
    }

    pub async fn auth_qrcode(&self) -> Result<bilimusic_bili::auth::QrChallenge, WireError> {
        Ok(self.source.login_qr().await?)
    }

    /// 把文本渲染成二维码 SVG。分享面板的二维码只在本地生成。
    pub fn qr_svg(&self, text: &str) -> Result<String, WireError> {
        Ok(bilimusic_bili::auth::qr_svg(text)?)
    }

    pub async fn auth_poll(&self, key: &str) -> Result<(String, AuthSnapshot), WireError> {
        use bilimusic_bili::auth::QrStatus;
        let status = self.source.poll_qr(key).await?;
        let label = match status {
            QrStatus::Waiting => "waiting",
            QrStatus::Scanned => "scanned",
            QrStatus::Confirmed => "confirmed",
            QrStatus::Expired => "expired",
        };
        let auth = self.auth();
        if status == QrStatus::Confirmed {
            self.persist_cookies(false);
            self.emit(AppEvent::AuthChanged { auth: auth.clone() });
        }
        Ok((label.to_string(), auth))
    }

    pub async fn auth_logout(&self) -> AuthSnapshot {
        self.source.logout().await;
        let _ = std::fs::remove_file(&self.cookie_file);
        self.emit(AppEvent::AuthChanged {
            auth: self.auth(),
        });
        self.auth()
    }

    /// 只删索引记录，不碰磁盘。
    ///
    /// 启动时记为 missing 的条目，路径后来可能重新出现文件：用户可能接回了磁盘，
    /// 原路径上也可能是另一个同名文件。没有确认删除音频就不能动它。
    pub fn download_remove_record(&self, key: &str) -> Result<Vec<DownloadView>, WireError> {
        self.remove_download(key, false)
    }

    /// 取消排队中或下载中的任务：先更新库状态再中止子进程、清理暂存目录。
    /// 已完成的音频不受影响；如果是失败重试且旧文件仍在，退回 failed 保留 retry_path。
    pub fn download_cancel(&self, key: &str) -> Result<Vec<DownloadView>, WireError> {
        let cancelled = {
            let mut list = lock(&self.downloads);
            let active = list
                .iter()
                .find(|d| d.key == key)
                .is_some_and(|d| matches!(d.state.as_str(), "queued" | "running"));
            if !active {
                drop(list);
                return Ok(self.downloads());
            }
            let retry_path = self
                .library
                .downloads()?
                .into_iter()
                .find(|record| record.key.as_opaque() == key)
                .and_then(|record| record.path);
            if let Some(path) = retry_path {
                self.library
                    .update_download(key, Some(&path), "failed", Some("下载已取消"))?;
                if let Some(item) = list.iter_mut().find(|d| d.key == key) {
                    item.state = "failed".into();
                    item.progress = 0.0;
                    item.path = Some(path);
                    item.error = Some("下载已取消".into());
                }
            } else {
                self.library.delete_download(key)?;
                list.retain(|d| d.key != key);
            }
            self.download_jobs.cancel_key_detached(key)
        };
        drop(cancelled);
        self.emit(AppEvent::DownloadsChanged);
        Ok(self.downloads())
    }

    /// 确认删除音频：先删文件，再删记录。
    ///
    /// 文件已经被用户手动删掉时仍然把列表项去掉——用户点了删除，列表就不该再留着。
    pub fn download_delete_audio(&self, key: &str) -> Result<Vec<DownloadView>, WireError> {
        self.remove_download(key, true)
    }

    fn remove_download(
        &self,
        key: &str,
        delete_file: bool,
    ) -> Result<Vec<DownloadView>, WireError> {
        if delete_file {
            let path = {
                let list = lock(&self.downloads);
                list.iter()
                    .find(|d| d.key == key)
                    .and_then(|d| d.path.clone())
            };
            if let Some(p) = path {
                match std::fs::remove_file(&p) {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Err(e) => return Err(WireError::internal(format!("删不掉文件：{e}"))),
                }
            }
        }
        let cancelled = {
            let mut list = lock(&self.downloads);
            self.library.delete_download(key)?;
            list.retain(|d| d.key != key);
            self.download_jobs.cancel_key_detached(key)
        };
        drop(cancelled);
        self.emit(AppEvent::DownloadsChanged);
        Ok(self.downloads())
    }

    /// 发一条弹幕，落在 `progress_ms` 这一刻。
    pub async fn danmaku_send(
        &self,
        key: &TrackKey,
        cid: Option<u64>,
        text: &str,
        progress_ms: u64,
        mode: u64,
        color: u32,
    ) -> Result<(), WireError> {
        let trimmed = text.trim();
        if trimmed.is_empty() {
            return Err(WireError::input("text", "弹幕不能是空的"));
        }
        // B 站单条弹幕上限 100 字
        if trimmed.chars().count() > 100 {
            return Err(WireError::input("text", "弹幕最多 100 字"));
        }
        if !matches!(mode, 1 | 4 | 5) {
            return Err(WireError::input("mode", "弹幕位置只有滚动、顶部、底部"));
        }
        self.source
            .send_danmaku(key, cid, trimmed, progress_ms, mode, color)
            .await?;
        Ok(())
    }

    pub fn download_path(&self, key: &str) -> Option<String> {
        lock(&self.downloads).iter()
            .find(|download| download.key == key)
            .and_then(|download| download.path.clone())
    }

    pub fn downloads(&self) -> Vec<DownloadView> {
        let mut views = lock(&self.downloads).clone();
        for view in &mut views {
            view.refresh_file_state();
        }
        views
    }

    /// 启动时把上次的下载记录装回来。文件已经不在的完成项标成 missing，
    /// 上次没跑完的任务标成 failed，两者都能从界面重新发起。
    fn restore_downloads(&self) {
        self.restore_downloads_in(&downloads_dir());
    }

    fn restore_downloads_in(&self, dir: &Path) {
        if let Err(error) = self.library.migrate_legacy_downloads(|| legacy_downloads(dir)) {
            eprintln!("导入旧下载记录失败：{error}");
        }
        let records = match self.read_downloads() {
            Ok(records) => records,
            Err(e) => {
                eprintln!("读取下载记录失败：{e}");
                return;
            }
        };
        let mut views = Vec::with_capacity(records.len());
        for record in &records {
            if record.state != "done" && record.state != "failed" {
                let _ = self.library.update_download(
                    record.key.as_opaque(),
                    record.path.as_deref(),
                    "failed",
                    Some("上次下载被中断"),
                );
            }
            views.push(restored_download(record));
        }
        *lock(&self.downloads) = views;
    }

    fn read_downloads(&self) -> bilimusic_store::Result<Vec<StoredDownload>> {
        let records = self.library.downloads()?;
        let mut rekeyed = false;
        for record in &records {
            let key = record.key.as_opaque();
            let canonical = canonical_download_key(key);
            if key != canonical {
                self.library.rekey_download(key, canonical)?;
                rekeyed = true;
            }
        }
        if rekeyed {
            return self.library.downloads();
        }
        Ok(records)
    }

    /// 用 yt-dlp 把一首歌落到本地。任务在后台跑，进度靠事件与轮询列表两种方式看。
    pub async fn enqueue_download(
        self: &Arc<Self>,
        key: &TrackKey,
    ) -> Result<DownloadView, WireError> {
        let helper = crate::download::find_helper()
            .ok_or_else(|| WireError::internal("找不到 yt-dlp，请检查应用安装或 PATH"))?;
        self.enqueue_download_in(key, helper, downloads_dir())
    }

    fn enqueue_download_in(
        self: &Arc<Self>,
        key: &TrackKey,
        helper: std::path::PathBuf,
        dir: std::path::PathBuf,
    ) -> Result<DownloadView, WireError> {
        let (track, url) = self.download_target(key)?;
        self.enqueue_download_with(&track, helper, dir, url)
    }

    fn enqueue_download_with(
        self: &Arc<Self>,
        track: &Track,
        helper: PathBuf,
        dir: PathBuf,
        url: String,
    ) -> Result<DownloadView, WireError> {
        std::fs::create_dir_all(&dir)
            .map_err(|e| WireError::internal(format!("建不了下载目录：{e}")))?;

        let view = DownloadView {
            key: track.key.as_opaque().to_string(),
            title: track.title.clone(),
            cover: track.cover.clone(),
            state: "running".into(),
            progress: 0.0,
            path: None,
            error: None,
        };
        let (retry_path, available, job_id, superseded) = {
            let mut list = lock(&self.downloads);
            let existing = list.iter().find(|d| d.key == view.key);
            if let Some(existing) = existing {
                let mut current = existing.clone();
                current.refresh_file_state();
                if matches!(current.state.as_str(), "queued" | "running" | "done") {
                    return Ok(current);
                }
            }
            let available = self.allowed_download(&view.key, &list)?;
            if available == Some(0) { return Err(WireError::input("limit", "下载空间已满，请清理文件或调高上限")); }
            let retry_path = existing
                .filter(|d| d.state == "failed")
                .and_then(|d| d.path.clone());
            self.library.save_download(track, retry_path.as_deref(), "running", None)?;
            list.retain(|d| d.key != view.key);
            list.push(view.clone());
            let (job_id, superseded) = self.download_jobs.begin(&view.key);
            (retry_path, available, job_id, superseded)
        };
        drop(superseded);
        self.emit(AppEvent::Download { view: view.clone() });

        let engine = self.clone();
        let view_key = view.key.clone();

        tokio::task::spawn_blocking(move || engine.download_jobs.run_job(view_key.clone(), job_id, || {
            let staged = crate::download::prepare_staging(&dir);
            let result = if let Some(path) = retry_path.as_deref().filter(|path| {
                open_download_file(Some(path)).is_some_and(|file| probe_audio(Media::new(file)).is_ok())
            }) {
                Ok((PathBuf::from(path), false))
            } else {
                staged.as_ref().map_err(|error| error.to_string()).and_then(|staging| {
                    crate::download::audio(&engine.download_jobs, job_id, &helper, staging.path(), &url, available)
                        .map(|path| (path, true))
                        .map_err(|error| error.to_string())
                })
            };
            let mut list = lock(&engine.downloads);
            if engine.download_jobs.is_cancelled(job_id) {
                drop(list);
                drop(staged);
                return;
            }
            let result = result.and_then(|(path, staged)| {
                if !staged {
                    return Ok(path);
                }
                let target = dir.join(path.file_name().ok_or("没有音频文件名")?);
                if download_key_of(&target).is_some() && list.iter().any(|item| {
                    item.key != view_key && item.path.as_deref().is_some_and(|owned| Path::new(owned) == target)
                }) {
                    return Err("同名文件属于另一条下载，请先给它改名".into());
                }
                let retry = retry_path.as_deref().map(Path::new);
                let limit = engine.allowed_download(&view_key, &list).map_err(|error| error.to_string())?;
                download_space::accept_download(&path, target, limit, retry)
                    .map_err(|error| error.to_string())
            });
            drop(staged);
            let (state, path, error) = match result {
                Ok(path) => {
                    let result = File::open(&path)
                        .map_err(|e| AudioError::Open(e.to_string()))
                        .and_then(|file| probe_audio(Media::new(file)));
                    match result {
                        Ok(()) => ("done", Some(path), None),
                        Err(e) => {
                            eprintln!("下载的音频无法打开：{e}");
                            ("failed", Some(path), Some(LOCAL_AUDIO_DECODE_ERROR.into()))
                        }
                    }
                }
                Err(e) => {
                    eprintln!("下载失败：{e}");
                    ("failed", retry_path.map(PathBuf::from), Some(e))
                }
            };
            let path_text = path.map(|p| p.to_string_lossy().to_string());
            let _ = engine.library.update_download(
                &view_key,
                path_text.as_deref(),
                state,
                error.as_deref(),
            );
            if let Some(item) = list.iter_mut().find(|d| d.key == view_key) {
                item.state = state.to_string();
                item.progress = if state == "done" { 1.0 } else { 0.0 };
                item.path = path_text;
                item.error = error;
                let mut snapshot = item.clone();
                drop(list);
                snapshot.refresh_file_state();
                engine.emit(AppEvent::Download { view: snapshot });
            }
        }));

        Ok(view)
    }

    fn download_target(&self, key: &TrackKey) -> Result<(Track, String), WireError> {
        let id = key.as_opaque();
        let root = "https://www.bilibili.com/video";
        let Some((bvid, page)) = download_part(id) else {
            return Ok((self.track_of(key)?, format!("{root}/{id}")));
        };
        if page == 1 {
            let canonical_key = TrackKey::from_provider(bvid);
            let mut track = match self.find_track(&canonical_key)? {
                Some(track) => track,
                None => self.track_of(key)?,
            };
            track.key = canonical_key;
            return Ok((track, format!("{root}/{bvid}")));
        }
        let track = match self.library.track_by_key(key)? {
            Some(track) => track,
            None => {
                let mut track = self.track_of(&TrackKey::from_provider(bvid))?;
                track.key = key.clone();
                track.title = format!("{} · P{page}", track.title);
                track
            }
        };
        Ok((track, format!("{root}/{bvid}?p={page}")))
    }

    /// 网络、限流、登录态属于可重试，保留 pending；其余才是永久拒绝。
    fn reaction_failure_state(err: &WireError) -> ReactionState {
        match err {
            WireError::Retryable { .. }
            | WireError::RateLimited { .. }
            | WireError::NeedsLogin { .. } => ReactionState::Pending,
            _ => ReactionState::Rejected,
        }
    }

    /// 把待推的意图推到 B 站（点赞与默认收藏夹）。
    pub async fn sync_now(self: &Arc<Self>) -> Result<SyncOutcome, WireError> {
        let Some(mid) = self
            .source
            .nav()
            .mid
            .or_else(|| self.source.local_account_mid())
        else {
            return Err(WireError::needs_login("同步需要登录"));
        };
        let source = &self.source;
        sync_pending(&self.library, mid, |track, reaction| async move {
            match reaction.kind {
                ReactionKind::Like => source
                    .set_like(&track.key, reaction.want)
                    .await
                    .map_err(WireError::from),
                ReactionKind::Fav => {
                    source
                        .set_favorite(&track.key, reaction.want, None)
                        .await
                        .map_err(WireError::from)?;
                    self.mark_search_cloud_changed();
                    Ok(())
                }
            }
        })
        .await
    }
}

/// 推完当前账号全部的待办，返回本次真正发生的结果。
///
/// 待办在开始时就一次取全，暂时失败的条目仍留在 pending，但本次不再重试。
async fn sync_pending<F, Fut>(
    library: &Library,
    mid: u64,
    mut write: F,
) -> Result<SyncOutcome, WireError>
where
    F: FnMut(Track, Reaction) -> Fut,
    Fut: std::future::Future<Output = Result<(), WireError>>,
{
    let mut outcome = SyncOutcome {
        synced: 0,
        deferred: 0,
        rejected: 0,
        detail: None,
    };
    for reaction in library.pending_reactions_all(mid)? {
        let Some(track) = library.track_by_key_id(reaction.track_id)? else {
            library.mark_reaction(&reaction, ReactionState::Rejected)?;
            outcome.rejected += 1;
            outcome
                .detail
                .get_or_insert_with(|| "曲目已不在本地记录里".into());
            continue;
        };
        match write(track, reaction.clone()).await {
            Ok(()) => {
                library.mark_reaction(&reaction, ReactionState::Synced)?;
                outcome.synced += 1;
            }
            Err(err) => {
                let state = Engine::reaction_failure_state(&err);
                library.mark_reaction(&reaction, state)?;
                if state == ReactionState::Rejected {
                    outcome.rejected += 1;
                } else {
                    outcome.deferred += 1;
                }
                outcome.detail.get_or_insert_with(|| err.message().to_string());
            }
        }
    }
    Ok(outcome)
}

#[cfg(test)]
mod sync_state_tests {
    use super::{sync_pending, Engine, ReactionState};
    use crate::wire::WireError;
    use bilimusic_model::{Millis, Track, TrackKey};
    use bilimusic_store::{Library, ReactionKind};

    fn track(n: u32) -> Track {
        Track {
            key: TrackKey::from_provider(format!("BV{n}")),
            title: format!("歌 {n}"),
            artist: String::new(),
            duration: Some(Millis(200_000)),
            cover: None,
            accent: None,
            views: None,
            danmaku: None,
            up_avatar: None,
            up_mid: None,
            tname: None,
            typeid: None,
            pages: None,
        }
    }

    fn library_with_pending(count: u32) -> Library {
        let library = Library::open_in_memory().expect("内存库应该能开");
        for n in 0..count {
            let id = library.upsert_track(&track(n)).expect("存曲目");
            library
                .set_reaction(id, 42, ReactionKind::Like, true)
                .expect("记一条待办");
        }
        library
    }

    #[tokio::test]
    async fn 一次同步推完启动时的全部待办() {
        let library = library_with_pending(21);
        let mut pushed = Vec::new();
        let outcome = sync_pending(&library, 42, |track, _| {
            pushed.push(track.key.as_opaque().to_string());
            async { Ok::<(), WireError>(()) }
        })
        .await
        .expect("同步应该成功");

        assert_eq!(outcome.synced, 21, "21 条都要推");
        assert_eq!(pushed.len(), 21, "每条只推一次");
        assert!(
            library.pending_reactions(42, 50).unwrap().is_empty(),
            "没有遗留待办"
        );
    }

    #[tokio::test]
    async fn 同步中改了意图会留给下一轮() {
        let library = library_with_pending(1);
        sync_pending(&library, 42, |_, reaction| {
            let library = &library;
            async move {
                assert!(reaction.want);
                library.set_reaction(reaction.track_id, 42, ReactionKind::Like, false)?;
                Ok(())
            }
        })
        .await
        .unwrap();

        let pending = library.pending_reactions_all(42).unwrap();
        assert_eq!(pending.len(), 1);
        assert!(!pending[0].want);
    }

    #[tokio::test]
    async fn 暂时失败的条目同一轮不重试() {
        let library = library_with_pending(21);
        let mut calls = 0;
        let outcome = sync_pending(&library, 42, |track, _| {
            calls += 1;
            let fails = track.key.as_opaque() == "BV0";
            async move {
                if fails {
                    Err(WireError::Retryable {
                        message: "超时".into(),
                        retry_after_ms: None,
                    })
                } else {
                    Ok(())
                }
            }
        })
        .await
        .expect("同步应该成功");

        assert_eq!(calls, 21, "失败的那条本次不能再试一遍");
        assert_eq!(outcome.synced, 20);
        assert_eq!(outcome.deferred, 1);
        assert_eq!(
            library.pending_reactions(42, 50).unwrap().len(),
            1,
            "暂时失败留给下一轮"
        );
    }

    #[test]
    fn 短暂失败保留待办_明确拒绝才作废() {
        assert_eq!(
            Engine::reaction_failure_state(&WireError::Retryable {
                message: "超时".into(),
                retry_after_ms: None,
            }),
            ReactionState::Pending
        );
        assert_eq!(
            Engine::reaction_failure_state(&WireError::RateLimited {
                message: "限流".into(),
                retry_after_ms: 1000,
            }),
            ReactionState::Pending
        );
        assert_eq!(
            Engine::reaction_failure_state(&WireError::needs_login("登录失效")),
            ReactionState::Pending
        );
        assert_eq!(
            Engine::reaction_failure_state(&WireError::internal("业务拒绝")),
            ReactionState::Rejected
        );
    }
}

/// 后台补全回来时，只有队列代数还是发起补全时的那一代才替换。
///
/// 补全可能跨几秒到几十秒，期间用户可能清空、重排、切歌或换了新队列；
/// 只看曲目和下标不够——换到 X 再清空又会回到空队列。
fn replace_queue_if_untouched(
    queue: &mut Queue,
    generation: u64,
    filled: &[Track],
    saved_index: usize,
) -> bool {
    if filled.is_empty() || queue.generation() != generation {
        return false;
    }
    let start = saved_index.min(filled.len() - 1);
    queue.replace_from_tracks(filled, start);
    true
}

fn image_extension(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\xff\xd8\xff") { return Some(".jpg"); }
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") { return Some(".png"); }
    if bytes.starts_with(b"GIF8") { return Some(".gif"); }
    if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") { return Some(".webp"); }
    match bytes.get(4..12) {
        Some(b"ftypavif" | b"ftypavis") => Some(".avif"),
        Some(b"ftypheic") => Some(".heic"),
        _ => None,
    }
}

fn save_image_bytes(bytes: &[u8], dir: &Path) -> Result<PathBuf, WireError> {
    let extension = image_extension(bytes).ok_or_else(|| WireError::input("image", "原图格式无法识别"))?;
    let write = || -> std::io::Result<PathBuf> {
        std::fs::create_dir_all(dir)?;
        let mut file = tempfile::Builder::new().prefix("B站图片-").suffix(extension).tempfile_in(dir)?;
        std::io::Write::write_all(&mut file, bytes)?;
        Ok(file.keep()?.1)
    };
    write().map_err(|e| WireError::internal(format!("保存原图失败：{e}")))
}

const COVER_CACHE_LIMIT: usize = 200;

fn prune_covers(dir: &Path, current: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut other: Vec<_> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if path == current || entry.file_name().to_string_lossy().starts_with(".cover-") {
                return None;
            }
            let metadata = entry.metadata().ok()?;
            metadata.is_file().then(|| (metadata.modified().ok(), path))
        })
        .collect();
    let excess = (other.len() + 1).saturating_sub(COVER_CACHE_LIMIT);
    if excess > 0 {
        other.sort_unstable();
        for (_, path) in other.into_iter().take(excess) {
            let _ = std::fs::remove_file(path);
        }
    }
}

#[cfg(test)]
mod media_cover_tests {
    use super::*;
    use std::io::{Read, Write};

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";

    #[test]
    fn 保存原图保留字节和格式() {
        let dir = tempfile::tempdir().unwrap();
        let image = b"GIF89a\x01\0\x01\0\x80\0\0\0\0\0\xff\xff\xff,\0\0\0\0\x01\0\x01\0\0\x02\x02D\x01\0;";
        let path = save_image_bytes(image, dir.path()).unwrap();
        assert_eq!(path.extension().unwrap(), "gif");
        assert_eq!(std::fs::read(path).unwrap(), image.as_slice());
        assert!(save_image_bytes(b"<html>blocked</html>", dir.path()).is_err());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    fn cover_origin(status: &str, body: &'static [u8]) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/test.png", listener.local_addr().unwrap());
        let status = status.to_owned();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.read(&mut [0; 4096]).unwrap();
            write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            )
            .unwrap();
            stream.write_all(body).unwrap();
        });
        url
    }

    #[tokio::test]
    async fn 错误响应和空封面不落盘() {
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open(&dir.path().join("library.sqlite")).unwrap();
        let covers = dir.path().join("media-covers");
        for (status, body) in [
            ("403 Forbidden", PNG),
            ("404 Not Found", PNG),
            ("200 OK", b"<html>blocked</html>"),
            ("200 OK", b""),
        ] {
            assert!(engine
                .cache_cover(&cover_origin(status, body), &covers)
                .await
                .is_none());
            assert!(!covers.join("test.png").exists());
        }
    }

    #[tokio::test]
    async fn 原子替换封面并淘汰最旧文件() {
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open(&dir.path().join("library.sqlite")).unwrap();
        let covers = dir.path().join("media-covers");
        std::fs::create_dir(&covers).unwrap();
        for index in 0..COVER_CACHE_LIMIT {
            std::fs::write(covers.join(format!("cover-{index}")), PNG).unwrap();
        }
        let oldest = covers.join("cover-0");
        std::fs::OpenOptions::new()
            .write(true)
            .open(&oldest)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(std::time::SystemTime::UNIX_EPOCH))
            .unwrap();

        let expected = covers.join("test.png");
        #[cfg(unix)]
        let outside = {
            let outside = dir.path().join("old-response");
            std::fs::write(&outside, b"<html>blocked</html>").unwrap();
            std::os::unix::fs::symlink(&outside, &expected).unwrap();
            outside
        };
        let path = engine
            .cache_cover(&cover_origin("200 OK", PNG), &covers)
            .await
            .unwrap();
        assert_eq!(path, expected);
        assert_eq!(std::fs::read(path).unwrap(), PNG);
        assert!(!oldest.exists());
        assert_eq!(
            std::fs::read_dir(&covers).unwrap().count(),
            COVER_CACHE_LIMIT
        );
        #[cfg(unix)]
        assert_eq!(std::fs::read(outside).unwrap(), b"<html>blocked</html>");
    }
}

fn bangumi_view(item: bilimusic_bili::sync::BangumiItem) -> crate::wire::BangumiView {
    crate::wire::BangumiView {
        url: format!("https://www.bilibili.com/bangumi/play/ss{}", item.season_id),
        season_id: item.season_id,
        title: item.title,
        cover: item.cover,
        rank: item.rank,
        rating: item.rating,
        index_show: item.index_show,
        play_text: item.play_text,
    }
}

/// 启动时把上次的登录态装回去，否则每次重开都要重新扫码。
///
/// 读不到或格式不对就当没有登录态，不影响本地曲库。
fn load_cookies(source: &Source, path: &std::path::Path) {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return;
    };
    let Ok(session) = serde_json::from_str(&raw) else {
        return;
    };
    source.import_session(session);
}

#[cfg(test)]
mod saved_session_tests {
    use super::*;

    #[test]
    fn 登录文件写失败后仍保留原文件并可重试() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("library.sqlite");
        let file = dir.path().join("cookies.json");
        let old = r#"[["SESSDATA","fixture"]]"#;
        std::fs::write(&file, old).unwrap();
        let engine = Engine::open(&db).unwrap();
        let error = engine.source.save_session(true, |_| Err(std::io::Error::other("写入失败")));
        assert!(error.is_err());
        assert_eq!(std::fs::read_to_string(&file).unwrap(), old);
        engine.shutdown();
        let saved: serde_json::Value = serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap();
        assert_eq!(saved, serde_json::json!({ "cookies": [["SESSDATA", "fixture"]] }));
    }

    #[test]
    fn 登录文件兼容旧数组并保留新的续期令牌() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("library.sqlite");
        let file = dir.path().join("cookies.json");
        for (raw, expected_token) in [
            (r#"[["buvid3","guest"],["SESSDATA","old"]]"#, None),
            (
                r#"{"cookies":[["buvid3","guest"],["SESSDATA","old"]]}"#,
                None,
            ),
            (
                r#"{"cookies":[["buvid3","guest"],["SESSDATA","old"]],"refresh_token":"renew"}"#,
                Some("renew"),
            ),
        ] {
            std::fs::write(&file, raw).unwrap();
            let engine = Engine::open(&db).unwrap();
            let session = engine.source.export_session();
            assert_eq!(session.refresh_token.as_deref(), expected_token);
            assert!(session
                .cookies
                .iter()
                .any(|(name, value)| name == "SESSDATA" && value == "old"));
            assert!(session
                .cookies
                .iter()
                .any(|(name, value)| name == "buvid3" && value == "guest"));

            engine.persist_cookies(true);
            drop(engine);
            let reopened = Engine::open(&db).unwrap();
            assert_eq!(
                reopened.source.export_session().refresh_token.as_deref(),
                expected_token
            );
            assert!(!reopened
                .source
                .export_cookies()
                .iter()
                .any(|(name, _)| name == "refresh_token"));
        }
    }
}

/// 把一条落盘记录还原成界面状态。`missing` 只活在内存里：文件回来时
/// 下次启动会自动恢复成 done，不必把磁盘的暂时状态写进库。
fn restored_download(record: &StoredDownload) -> DownloadView {
    let (state, error) = match record.state.as_str() {
        state @ ("done" | "failed") => (state, record.error.clone()),
        _ => ("failed", Some("上次下载被中断".to_string())),
    };
    let mut view = DownloadView {
        key: record.key.as_opaque().to_string(),
        title: record.title.clone(),
        cover: record.cover.clone(),
        state: state.into(),
        progress: 0.0,
        path: record.path.clone(),
        error,
    };
    view.refresh_file_state();
    view
}

impl DownloadView {
    fn refresh_file_state(&mut self) {
        if matches!(self.state.as_str(), "done" | "missing") {
            let readable = open_download_file(self.path.as_deref()).is_some();
            self.state = if readable { "done" } else { "missing" }.into();
            self.progress = if readable { 1.0 } else { 0.0 };
        }
    }
}

fn open_download_file(path: Option<&str>) -> Option<File> {
    let path = Path::new(path?);
    if !path.is_file() {
        return None;
    }
    File::open(path).ok()
}

const AUDIO_EXTS: [&str; 7] = ["m4a", "webm", "opus", "mp3", "flac", "aac", "ogg"];

/// 详情里的合集目录转成界面契约。观看页与「所属合集」入口共用这一份，
/// 两处的集数、标题与「当前这一集」判定不会各说各话。
fn season_view(
    season: Option<&bilimusic_bili::SeasonRef>,
    key: &TrackKey,
) -> Option<crate::wire::SeasonView> {
    let season = season?;
    Some(crate::wire::SeasonView {
        work_count: season.work_count,
        id: season.id,
        title: season.title.clone(),
        episodes: season
            .episodes
            .iter()
            .map(|episode| crate::wire::SeasonEpisodeView {
                published_at: episode.published_at,
                key: episode.bvid.clone(),
                title: episode.title.clone(),
                cover: episode.cover.clone(),
                duration_ms: episode.duration_ms,
                views: episode.views,
                current: episode.bvid == key.as_opaque(),
            })
            .collect(),
    })
}

fn download_part(key: &str) -> Option<(&str, u32)> {
    let (bvid, part) = key.rsplit_once("_p")?;
    let page = part.parse::<std::num::NonZeroU32>().ok()?.get();
    bvid.starts_with("BV").then_some((bvid, page))
}

fn canonical_download_key(key: &str) -> &str {
    match download_part(key) {
        Some((bvid, 1)) => bvid,
        _ => key,
    }
}

/// yt-dlp 的 `-o` 模板是「标题 [id].扩展名」。只认这种文件名，
/// 半截的 .part 与目录里的其它文件不碰。
fn legacy_downloads(dir: &Path) -> std::io::Result<Vec<(TrackKey, String, String)>> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error),
    };
    let mut paths = entries.map(|entry| entry.map(|entry| entry.path())).collect::<std::io::Result<Vec<_>>>()?;
    paths.sort();
    let mut known = HashSet::new();
    let mut downloads = Vec::new();
    for path in paths.into_iter().filter(|path| path.is_file()) {
        if let Some((key, title)) = download_key_of(&path) {
            if known.insert(key.clone()) {
                downloads.push((TrackKey::from_provider(key), title, path.to_string_lossy().into_owned()));
            }
        }
    }
    Ok(downloads)
}

fn download_key_of(path: &std::path::Path) -> Option<(String, String)> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    if !AUDIO_EXTS.contains(&ext.as_str()) {
        return None;
    }
    let stem = path.file_stem()?.to_str()?;
    let open = stem.rfind(" [")?;
    let key = stem.get(open + 2..)?.strip_suffix(']')?;
    if key.is_empty() || key.contains(char::is_whitespace) {
        return None;
    }
    let title = stem[..open].trim();
    Some((
        canonical_download_key(key).to_string(),
        if title.is_empty() {
            stem.to_string()
        } else {
            title.to_string()
        },
    ))
}

/// 下载目录。界面上的「打开目录」用它，免得前端自己拼 HOME。
pub fn downloads_dir() -> std::path::PathBuf {
    dirs::audio_dir()
        .or_else(|| dirs::home_dir().map(|home| home.join("Music")))
        .unwrap_or_else(std::env::temp_dir)
        .join("BiliMusic")
}

#[cfg(test)]
mod offline_boot_tests {
    use super::{lock, Engine};
    use bilimusic_model::{Millis, Track, TrackKey};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, Instant};

    fn temp_db() -> std::path::PathBuf {
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let n = SEQ.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "bilimusic-offline-{}-{n}.sqlite",
            std::process::id()
        ))
    }

    #[test]
    fn 主题默认跟随系统并随数据库持久化() {
        let db = temp_db();
        let engine = Engine::new_with_source(&db, bilimusic_bili::Source::unreachable_fixture()).unwrap();
        assert_eq!(engine.theme_preference(None).unwrap(), "system");
        for mode in ["light", "dark", "system", "dark"] {
            assert_eq!(engine.theme_preference(Some(mode)).unwrap(), mode);
            assert_eq!(engine.theme_preference(None).unwrap(), mode);
        }
        assert!(engine.theme_preference(Some("auto")).is_err());
        drop(engine);

        let reopened = Engine::new_with_source(&db, bilimusic_bili::Source::unreachable_fixture()).unwrap();
        assert_eq!(reopened.theme_preference(None).unwrap(), "dark");
        reopened.library.set_setting("ui_theme", "auto").unwrap();
        assert_eq!(reopened.theme_preference(None).unwrap(), "system");
        drop(reopened);
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", db.display()));
        }
    }

    #[test]
    fn 断网时引擎仍能起来并读本地曲库() {
        let probe = bilimusic_bili::Source::unreachable_fixture();
        let probe_rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        assert!(
            probe_rt.block_on(probe.refresh_session()).is_err(),
            "不可达源应该让网络请求失败"
        );

        let db = temp_db();
        let started = Instant::now();
        let engine = Engine::new_with_source(&db, bilimusic_bili::Source::unreachable_fixture())
            .expect("断网不该挡住启动");
        // 这里检查启动是否等到 20 秒的 HTTP 超时。
        assert!(
            started.elapsed() < Duration::from_secs(15),
            "Engine::new 不该等网络，实际 {:?}",
            started.elapsed()
        );
        assert!(!engine.auth().logged_in, "断网时只该是未登录快照");
        assert!(engine.auth().user.is_none());
        assert!(
            probe_rt.block_on(engine.refresh_session()).is_err(),
            "断网时手动刷新应该报错，不能伪造登录态"
        );
        assert!(!engine.auth().logged_in);

        let playlist = engine.create_playlist("离线歌单").expect("本地写入应该可用");
        assert!(engine
            .playlists()
            .expect("读歌单")
            .iter()
            .any(|p| p.id == playlist.id));
        assert!(engine.history(10).expect("读历史").is_empty());

        drop(engine);
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", db.display()));
        }
    }

    #[test]
    fn 持久化歌单和历史读出后能直接组队列() {
        let db = temp_db();
        let engine = Engine::new_with_source(&db, bilimusic_bili::Source::unreachable_fixture())
            .expect("离线引擎");
        let playlist = engine.create_playlist("离线歌单").expect("本地写入应该可用");
        let track = Track {
            key: TrackKey::from_provider("BV1COLD"),
            title: "冷启动曲目".into(),
            artist: "测试".into(),
            duration: Some(Millis(200_000)),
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
        engine.add_to_playlist(playlist.id, &track.key).expect("加入歌单");
        let stored_id = engine.library.upsert_track(&track).expect("写入曲目");
        engine.library.push_history(stored_id, 12_000, None).expect("写入历史");

        lock(&engine.known).clear();
        let playlist_tracks = engine.playlist_tracks(playlist.id).expect("读歌单");
        let keys = [playlist_tracks[0].key.as_opaque().to_string()];
        assert_eq!(engine.tracks_for(&keys).len(), 1, "歌单曲目没有进入播放缓存");
        assert_eq!(engine.playlist_tracks(playlist.id).expect("重复读歌单").len(), 1);

        lock(&engine.known).clear();
        assert_eq!(engine.history(10).expect("读历史").len(), 1);
        assert!(
            lock(&engine.known).contains_key(track.key.as_opaque()),
            "旧历史接口没有进入播放缓存"
        );

        lock(&engine.known).clear();
        assert_eq!(engine.history_with_time(10, None).expect("读带时间历史").len(), 1);
        assert!(
            lock(&engine.known).contains_key(track.key.as_opaque()),
            "带时间历史没有进入播放缓存"
        );

        let mut detailed = track.clone();
        detailed.views = Some(123);
        detailed.tname = Some("音乐".into());
        let readers: [Box<dyn Fn(&Engine)>; 3] = [
            Box::new(|engine: &Engine| {
                engine.playlist_tracks(playlist.id).expect("读歌单");
            }),
            Box::new(|engine: &Engine| {
                engine.history(10).expect("读历史");
            }),
            Box::new(|engine: &Engine| {
                engine.history_with_time(10, None).expect("读带时间历史");
            }),
        ];
        for read in readers {
            lock(&engine.known).clear();
            engine.remember(&detailed);
            read(&engine);
            let cached = lock(&engine.known);
            let cached = cached.get(track.key.as_opaque()).expect("缓存仍在");
            assert_eq!(cached.views, Some(123), "持久化旧值覆盖了已知详情");
            assert_eq!(cached.tname.as_deref(), Some("音乐"), "持久化旧值覆盖了分区");
        }

        drop(engine);
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", db.display()));
        }
    }

    #[test]
    fn 空队列时循环与随机偏好重启后同样保持() {
        let db = temp_db();
        let first = Engine::open(&db).unwrap();
        first.set_repeat("all");
        first.set_shuffle(true);
        drop(first);

        let second = Engine::open(&db).unwrap();
        assert_eq!(second.snapshot().repeat, "all");
        assert!(second.snapshot().shuffle);
        drop(second);
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", db.display()));
        }
    }

    #[test]
    fn 本地歌单支持重命名排序移除和删除() {
        let db = temp_db();
        let engine = Engine::open(&db).unwrap();
        let make = |key: &str| Track {
            key: TrackKey::from_provider(key),
            title: format!("曲目 {key}"),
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
        };
        let a = make("BV1A");
        let b = make("BV1B");
        engine.remember(&a);
        engine.remember(&b);

        let playlist = engine.create_playlist("原名").unwrap();
        engine.add_to_playlist(playlist.id, &a.key).unwrap();
        engine.add_to_playlist(playlist.id, &b.key).unwrap();

        let renamed = engine.rename_playlist(playlist.id, "新名字").unwrap();
        assert_eq!(renamed.name, "新名字");

        let reordered: Vec<_> = engine
            .reorder_playlist(playlist.id, &b.key, Some(&a.key))
            .unwrap()
            .into_iter()
            .map(|t| t.key.as_opaque().to_string())
            .collect();
        assert_eq!(reordered, vec!["BV1B", "BV1A"]);

        engine.remove_from_playlist(playlist.id, &b.key).unwrap();
        let left: Vec<_> = engine
            .playlist_tracks(playlist.id)
            .unwrap()
            .into_iter()
            .map(|t| t.key.as_opaque().to_string())
            .collect();
        assert_eq!(left, vec!["BV1A"]);

        engine.delete_playlist(playlist.id).unwrap();
        assert!(engine.playlists().unwrap().is_empty());

        drop(engine);
        for suffix in ["", "-wal", "-shm"] {
            let _ = std::fs::remove_file(format!("{}{suffix}", db.display()));
        }
    }
}
