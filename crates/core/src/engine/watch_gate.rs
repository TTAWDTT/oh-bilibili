//! 观看页打开代际门：隔离并发的详情请求与旧页面的关闭事件。

use std::sync::Mutex;

use bilimusic_model::TrackKey;

use super::lock;
use crate::state::PlayerState;
use crate::wire::WireError;

const WATCH_REFRESH_AFTER_PAUSE: std::time::Duration = std::time::Duration::from_secs(30 * 60);

/// 观看页打开的代际门。详情查询可能比后来的打开慢，旧请求不能改队列、
/// 分P、续播点，也不能起播。
#[derive(Default)]
pub(super) struct WatchGate {
    pub(super) state: Mutex<WatchGateState>,
}

#[derive(Default)]
pub(super) struct WatchGateState {
    pub(super) generation: u64,
    pub(super) pending: Option<WatchSession>,
    pub(super) active: Option<WatchSession>,
}

pub(super) struct WatchSession {
    pub(super) generation: u64,
    pub(super) key: String,
    pub(super) session: Option<String>,
    pub(super) backup_line: bool,
}

pub(super) struct WatchOpening<'a> {
    gate: &'a WatchGate,
    pub(super) generation: u64,
}

impl WatchOpening<'_> {
    pub(super) fn is_current(&self) -> bool {
        self.gate.is_pending(self.generation)
    }

    #[cfg(test)]
    pub(super) fn commit<T>(&self, apply: impl FnOnce() -> Result<T, WireError>) -> Result<T, WireError> {
        self.gate.commit_generation(self.generation, apply)
    }
}

impl Drop for WatchOpening<'_> {
    fn drop(&mut self) {
        lock(&self.gate.state).pending.take_if(|open| open.generation == self.generation);
    }
}

impl WatchGate {
    pub(super) fn begin(&self, key: &str, backup_line: bool, session: Option<String>) -> WatchOpening<'_> {
        let mut state = lock(&self.state);
        state.generation += 1;
        let generation = state.generation;
        state.pending = Some(WatchSession { generation, key: key.to_owned(), session, backup_line });
        WatchOpening { gate: self, generation }
    }

    pub(super) fn is_pending(&self, generation: u64) -> bool {
        lock(&self.state)
            .pending
            .as_ref()
            .is_some_and(|open| open.generation == generation)
    }

    pub(super) fn commit_generation<T>(
        &self,
        generation: u64,
        apply: impl FnOnce() -> Result<T, WireError>,
    ) -> Result<T, WireError> {
        let mut state = lock(&self.state);
        let pending = state
            .pending
            .take_if(|open| open.generation == generation)
            .ok_or_else(|| WireError::internal("打开已过期，用户已经切走"))?;
        let value = apply()?;
        state.active = Some(pending);
        Ok(value)
    }

    pub(super) fn is_key(&self, key: &str) -> bool {
        lock(&self.state).active.as_ref().is_some_and(|open| open.key == key)
    }

    pub(super) fn backup_line(&self, key: &TrackKey) -> Option<bool> {
        lock(&self.state).active.as_ref()
            .filter(|open| open.key == key.as_opaque())
            .map(|open| open.backup_line)
    }

    /// 仅从播放器状态提取可能需要重取媒体的候选键，不持有 `watch_gate.state` 锁。
    /// 调用方必须先释放 `Engine.state` 锁，再调用 [`Self::is_key`]，避免与
    /// `watch_gate.state -> Engine.state` 的锁序构成 AB-BA 死锁。
    pub(super) fn audio_refresh_candidate(
        playback: &PlayerState,
        now: std::time::Instant,
    ) -> Option<TrackKey> {
        match playback {
            PlayerState::Faulted { track, .. } => Some(track.clone()),
            PlayerState::Paused { track, since, .. }
                if now.duration_since(*since) >= WATCH_REFRESH_AFTER_PAUSE =>
            {
                Some(track.clone())
            }
            _ => None,
        }
    }

    #[cfg(test)]
    pub(super) fn needs_audio_refresh(&self, playback: &PlayerState, now: std::time::Instant) -> bool {
        Self::audio_refresh_candidate(playback, now)
            .is_some_and(|track| self.is_key(track.as_opaque()))
    }

    pub(super) fn cancel(&self) {
        let mut state = lock(&self.state);
        state.pending = None;
        state.active = None;
    }
}

#[cfg(test)]
mod watch_gate_tests {
    use super::{WatchGate, WATCH_REFRESH_AFTER_PAUSE};
    use crate::state::{LoadToken, PlayerState, Prepared};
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
