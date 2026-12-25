use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use bilimusic_core::engine::{Engine, OutputRoute};
use bilimusic_core::wire::{PlayMode, PlayerSnapshot, WireError};

#[cfg(target_os = "macos")]
extern "C" {
    fn listen_route_start(callback: extern "C" fn(u32)) -> i32;
    fn listen_awake_create() -> u32;
    fn listen_awake_release(assertion: u32);
}

fn headphones(kind: u32) -> Option<bool> {
    match kind {
        0 => None,
        1 => Some(true),
        _ => Some(false),
    }
}

#[cfg(target_os = "macos")]
pub fn watch_output(engine: Arc<Engine>) {
    use std::sync::{mpsc, OnceLock};
    static ROUTES: OnceLock<mpsc::Sender<u32>> = OnceLock::new();
    extern "C" fn notify(route: u32) {
        if let Some(queue) = ROUTES.get() {
            let _ = queue.send(route);
        }
    }
    let (sender, receiver) = mpsc::channel();
    if ROUTES.set(sender).is_err() {
        return;
    }
    let status = unsafe { listen_route_start(notify) };
    if status != 0 {
        eprintln!("系统输出设备通知注册失败：{status}");
        return;
    }
    std::thread::spawn(move || {
        let mut route = OutputRoute::default();
        for event in receiver {
            route.apply(headphones(event), &engine);
        }
    });
}

#[cfg(any(windows, test))]
struct EndpointEvent {
    id: Option<Vec<u16>>,
    lost: bool,
    initial: bool,
}

#[cfg(any(windows, test))]
#[derive(Default)]
struct EndpointTracker {
    current: Option<Vec<u16>>,
    saw_live: bool,
    lost_before_initial: Vec<Vec<u16>>,
}

#[cfg(any(windows, test))]
impl EndpointEvent {
    fn update(self, state: &mut EndpointTracker) -> bool {
        if self.initial {
            if state.saw_live
                || self
                    .id
                    .as_ref()
                    .is_some_and(|id| state.lost_before_initial.contains(id))
            {
                return false;
            }
            state.current = self.id;
            state.lost_before_initial.clear();
            return true;
        }
        if self.lost {
            let matches_current = state.current.is_some() && self.id == state.current;
            if !state.saw_live {
                if let Some(id) = self.id {
                    if !state.lost_before_initial.contains(&id) {
                        state.lost_before_initial.push(id);
                    }
                }
            }
            if !matches_current {
                return false;
            }
            state.current = None;
        } else {
            state.saw_live = true;
            state.lost_before_initial.clear();
            state.current = self.id;
        }
        true
    }
}

#[cfg(windows)]
pub fn watch_output(engine: Arc<Engine>) {
    use std::sync::{mpsc, OnceLock};
    extern "C" {
        fn listen_route_start(callback: extern "C" fn(*const u16, usize, bool, bool)) -> i32;
        fn listen_endpoint_kind(id: *const u16) -> u32;
    }
    static ENDPOINTS: OnceLock<mpsc::Sender<EndpointEvent>> = OnceLock::new();
    extern "C" fn notify(id: *const u16, len: usize, lost: bool, initial: bool) {
        let Some(queue) = ENDPOINTS.get() else {
            return;
        };
        let endpoint = if id.is_null() {
            None
        } else {
            Some(unsafe { std::slice::from_raw_parts(id, len + 1) }.to_vec())
        };
        let _ = queue.send(EndpointEvent { id: endpoint, lost, initial });
    }
    let (sender, receiver) = mpsc::channel();
    if ENDPOINTS.set(sender).is_err() {
        return;
    }
    let status = unsafe { listen_route_start(notify) };
    if status != 0 {
        eprintln!("系统输出设备通知注册失败：{status}");
        return;
    }
    std::thread::spawn(move || {
        let mut route = OutputRoute::default();
        let mut state = EndpointTracker::default();
        for event in receiver {
            if !event.update(&mut state) {
                continue;
            }
            let id = state.current.as_ref().map_or(std::ptr::null(), |id| id.as_ptr());
            route.apply(headphones(unsafe { listen_endpoint_kind(id) }), &engine);
        }
    });
}

#[derive(Default)]
pub struct ListenPower {
    pref_lock: Mutex<()>,
    enabled: AtomicBool,
    seen_snapshot: AtomicBool,
    state: Mutex<PowerState>,
    // Held separately so IOKit power-assertion IPC never runs under `state`.
    // Lock order: `pref_lock` -> `state` (released) -> `assertion` -> `state`.
    assertion: Mutex<u32>,
}

#[derive(Default)]
struct PowerState {
    enabled: bool,
    seen_snapshot: bool,
    eligible: bool,
    closing: bool,
}

fn snapshot_eligible(snapshot: &PlayerSnapshot) -> bool {
    snapshot.mode == PlayMode::Listen && snapshot.phase == "playing"
}

impl ListenPower {
    pub fn new(engine: &Engine) -> Self {
        let enabled = engine.listen_awake_preference(None).unwrap_or(false);
        Self {
            pref_lock: Mutex::default(),
            enabled: AtomicBool::new(enabled),
            seen_snapshot: AtomicBool::new(false),
            state: Mutex::new(PowerState {
                enabled,
                ..PowerState::default()
            }),
            assertion: Mutex::new(0),
        }
    }

    pub fn preference(&self, engine: &Engine, enabled: Option<bool>) -> Result<bool, WireError> {
        let Some(enabled) = enabled else {
            return Ok(self.enabled.load(Ordering::Acquire));
        };
        let _pref_guard = self.pref_lock.lock().unwrap_or_else(|error| error.into_inner());
        let saved = engine.listen_awake_preference(Some(enabled))?;
        let fallback_snapshot = (!self.seen_snapshot.load(Ordering::Acquire))
            .then(|| engine.snapshot());
        let needs_sync = {
            let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
            let prev_active = state.desired_active();
            state.enabled = saved;
            self.enabled.store(saved, Ordering::Release);
            if !state.seen_snapshot {
                if let Some(snapshot) = fallback_snapshot {
                    state.eligible = snapshot_eligible(&snapshot);
                    state.seen_snapshot = true;
                    self.seen_snapshot.store(true, Ordering::Release);
                }
            }
            state.desired_active() != prev_active
        };
        if needs_sync {
            self.sync_assertion();
        }
        Ok(saved)
    }

    pub fn update(&self, snapshot: &PlayerSnapshot) {
        let needs_sync = {
            let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
            let prev_active = state.desired_active();
            let was_seen = state.seen_snapshot;
            state.apply(snapshot);
            if !was_seen {
                self.seen_snapshot.store(true, Ordering::Release);
            }
            state.desired_active() != prev_active
        };
        if needs_sync {
            self.sync_assertion();
        }
    }

    pub fn shutdown(&self) {
        {
            let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
            state.closing = true;
        }
        self.sync_assertion();
    }

    fn sync_assertion(&self) {
        let mut assertion = self.assertion.lock().unwrap_or_else(|error| error.into_inner());
        let active = self
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .desired_active();
        set_active(&mut assertion, active);
    }
}

impl PowerState {
    fn apply(&mut self, snapshot: &PlayerSnapshot) {
        self.seen_snapshot = true;
        self.eligible = snapshot_eligible(snapshot);
    }

    fn desired_active(&self) -> bool {
        !self.closing && self.enabled && self.eligible
    }
}

fn set_active(assertion: &mut u32, active: bool) {
    #[cfg(target_os = "macos")]
    match (active, *assertion) {
        (true, 0) => *assertion = unsafe { listen_awake_create() },
        (false, id) if id != 0 => {
            unsafe { listen_awake_release(id) };
            *assertion = 0;
        }
        _ => {}
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (active, assertion);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn losing_the_only_windows_endpoint_clears_the_route_once() {
        let mut state = EndpointTracker::default();
        let headphone = Some(vec![1, 0]);
        let other = Some(vec![2, 0]);
        // 无关设备在 initial 到达前断开，不能吞掉初始默认输出设备。
        assert!(!EndpointEvent {
            id: other.clone(),
            lost: true,
            initial: false,
        }
        .update(&mut state));
        assert!(EndpointEvent {
            id: headphone.clone(),
            lost: false,
            initial: true,
        }
        .update(&mut state));
        assert_eq!(state.current, headphone);
        assert!(EndpointEvent {
            id: headphone.clone(),
            lost: false,
            initial: false,
        }
        .update(&mut state));
        assert!(!EndpointEvent {
            id: other.clone(),
            lost: false,
            initial: true,
        }
        .update(&mut state));
        assert_eq!(state.current, headphone);
        assert!(!EndpointEvent {
            id: other,
            lost: true,
            initial: false,
        }
        .update(&mut state));
        assert_eq!(state.current, headphone);
        assert!(EndpointEvent {
            id: headphone.clone(),
            lost: true,
            initial: false,
        }
        .update(&mut state));
        assert_eq!(state.current, None);
        assert!(!EndpointEvent {
            id: headphone.clone(),
            lost: true,
            initial: false,
        }
        .update(&mut state));
        assert!(EndpointEvent {
            id: headphone.clone(),
            lost: false,
            initial: false,
        }
        .update(&mut state));
        assert_eq!(state.current, headphone);

        // 若 initial 对应设备本身在启动瞬间已断开，则忽略该陈旧 initial，且重复 lost 不膨胀列表。
        let mut lost_initial = EndpointTracker::default();
        assert!(!EndpointEvent {
            id: headphone.clone(),
            lost: true,
            initial: false,
        }
        .update(&mut lost_initial));
        assert!(!EndpointEvent {
            id: headphone.clone(),
            lost: true,
            initial: false,
        }
        .update(&mut lost_initial));
        assert_eq!(lost_initial.lost_before_initial.len(), 1);
        assert!(!EndpointEvent {
            id: headphone,
            lost: false,
            initial: true,
        }
        .update(&mut lost_initial));
        assert_eq!(lost_initial.current, None);
    }

    #[cfg(target_os = "macos")]
    #[test]
    #[ignore = "需要 Mac 声卡与系统电源管理"]
    fn listening_assertion_reaches_power_management_and_releases_on_pause() {
        let dir =
            std::env::temp_dir().join(format!("oh-bili-listening-power-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("library.sqlite");
        let engine = Engine::new(&path).unwrap();
        let mut power = PowerState::default();
        let mut assertion = 0;
        let mut snap = engine.snapshot();
        snap.phase = "playing".into();
        snap.mode = PlayMode::Listen;
        power.apply(&snap);
        set_active(&mut assertion, power.desired_active());
        assert_eq!(assertion, 0);
        power.enabled = true;
        power.apply(&snap);
        set_active(&mut assertion, power.desired_active());
        assert_ne!(assertion, 0);
        let holds_assertion = || {
            let pm = std::process::Command::new("/usr/bin/pmset")
                .args(["-g", "assertions"])
                .output()
                .unwrap();
            assert!(pm.status.success());
            let own = format!("pid {}(", std::process::id());
            String::from_utf8_lossy(&pm.stdout).lines().any(|line| {
                line.contains(&own)
                    && line.contains("PreventUserIdleSystemSleep")
                    && line.contains("oh-bilibili audio playback")
            })
        };
        assert!(holds_assertion());
        snap.phase = "paused".into();
        power.apply(&snap);
        set_active(&mut assertion, power.desired_active());
        assert_eq!(assertion, 0);
        assert!(!holds_assertion());
        snap.phase = "playing".into();
        snap.mode = PlayMode::Watch;
        power.apply(&snap);
        set_active(&mut assertion, power.desired_active());
        assert_eq!(assertion, 0);
        let settings = ListenPower::new(&engine);
        assert!(!settings.preference(&engine, None).unwrap());
        settings.preference(&engine, Some(true)).unwrap();
        drop(engine);
        let restored = Engine::new(&path).unwrap();
        assert!(ListenPower::new(&restored)
            .preference(&restored, None)
            .unwrap());
        drop(restored);
        std::fs::remove_dir_all(dir).unwrap();
    }
}
