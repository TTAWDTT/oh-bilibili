use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, Weak};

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
struct SyncWorker {
    pending: Mutex<SyncPending>,
    wake: Condvar,
}

#[derive(Default)]
struct SyncPending {
    dirty: bool,
    stopped: bool,
    handle: Option<std::thread::JoinHandle<()>>,
}

#[derive(Default)]
pub struct ListenPower {
    pref_lock: Mutex<()>,
    enabled: AtomicBool,
    seen_snapshot: AtomicBool,
    state: Mutex<PowerState>,
    // Held separately so IOKit power-assertion IPC never runs under `state`.
    // Lock order: `pref_lock` -> `state` (released) -> `assertion` -> `state`.
    // `worker.pending` is never acquired while holding `state` or `assertion`.
    assertion: Mutex<u32>,
    worker: Arc<SyncWorker>,
    #[cfg(test)]
    test_sync: Option<Arc<dyn Fn(bool) + Send + Sync>>,
}

impl Drop for ListenPower {
    fn drop(&mut self) {
        self.stop_worker();
    }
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
            worker: Arc::new(SyncWorker::default()),
            #[cfg(test)]
            test_sync: None,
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

    /// 记录最新快照状态，并在需要切换系统电源断言时通知单后台线程合并执行，
    /// 避免在 Tokio 异步事件转发任务中直接阻塞于 macOS IOKit Mach IPC。
    pub fn update(self: &Arc<Self>, snapshot: &PlayerSnapshot) {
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
            self.schedule_sync();
        }
    }

    fn schedule_sync(self: &Arc<Self>) {
        let mut pending = self
            .worker
            .pending
            .lock()
            .unwrap_or_else(|error| error.into_inner());
        if pending.stopped {
            return;
        }
        pending.dirty = true;
        if pending.handle.is_none() {
            let worker = Arc::clone(&self.worker);
            let power: Weak<Self> = Arc::downgrade(self);
            match std::thread::Builder::new()
                .name("bilimusic-listen-power".into())
                .spawn(move || Self::worker_loop(worker, power))
            {
                Ok(handle) => pending.handle = Some(handle),
                Err(error) => {
                    eprintln!("启动电源断言同步线程失败：{error}");
                    pending.dirty = false;
                }
            }
        }
        self.worker.wake.notify_one();
    }

    fn worker_loop(worker: Arc<SyncWorker>, power: Weak<Self>) {
        loop {
            {
                let mut pending = worker
                    .pending
                    .lock()
                    .unwrap_or_else(|error| error.into_inner());
                while !pending.dirty && !pending.stopped {
                    pending = worker
                        .wake
                        .wait(pending)
                        .unwrap_or_else(|error| error.into_inner());
                }
                if pending.stopped {
                    break;
                }
                pending.dirty = false;
            }
            let Some(power) = power.upgrade() else {
                break;
            };
            power.sync_assertion();
        }
    }

    fn stop_worker(&self) {
        let handle = {
            let mut pending = self
                .worker
                .pending
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            pending.stopped = true;
            pending.dirty = false;
            self.worker.wake.notify_all();
            pending.handle.take()
        };
        if let Some(handle) = handle {
            if handle.thread().id() != std::thread::current().id() {
                let _ = handle.join();
            }
        }
    }

    pub fn shutdown(&self) {
        {
            let mut state = self.state.lock().unwrap_or_else(|error| error.into_inner());
            state.closing = true;
        }
        self.stop_worker();
        self.sync_assertion();
    }

    fn sync_assertion(&self) {
        let mut assertion = self.assertion.lock().unwrap_or_else(|error| error.into_inner());
        let active = self
            .state
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .desired_active();
        #[cfg(test)]
        if let Some(hook) = &self.test_sync {
            hook(active);
            return;
        }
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

    #[test]
    fn 电源断言更新在后台合并最新状态且不阻塞调用线程() {
        use std::sync::mpsc;
        use std::time::Duration;

        let (entered_tx, entered_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let release_rx = Mutex::new(release_rx);
        let observed = Arc::new(Mutex::new(Vec::new()));
        let observed_hook = Arc::clone(&observed);
        let first_blocked = AtomicBool::new(false);

        let power = Arc::new(ListenPower {
            pref_lock: Mutex::default(),
            enabled: AtomicBool::new(true),
            seen_snapshot: AtomicBool::new(false),
            state: Mutex::new(PowerState {
                enabled: true,
                ..PowerState::default()
            }),
            assertion: Mutex::new(0),
            worker: Arc::new(SyncWorker::default()),
            test_sync: Some(Arc::new(move |active| {
                observed_hook.lock().unwrap().push(active);
                if !first_blocked.swap(true, Ordering::SeqCst) {
                    let _ = entered_tx.send(());
                    let _ = release_rx.lock().unwrap().recv_timeout(Duration::from_secs(5));
                }
            })),
        });

        let make_snapshot = |playing: bool| PlayerSnapshot {
            page: None,
            phase: if playing { "playing" } else { "paused" }.into(),
            track: None,
            local: false,
            position_ms: 0,
            duration_ms: 0,
            volume: 1.0,
            speed: 1.0,
            normalize: false,
            voice: false,
            repeat: "off".into(),
            shuffle: false,
            quality_kbps: None,
            mode: PlayMode::Listen,
            sleep: None,
        };

        let playing = make_snapshot(true);
        let paused = make_snapshot(false);

        // 首次触发进入后台线程并阻塞在 mock IOKit 调用上。
        power.update(&playing);
        entered_rx
            .recv_timeout(Duration::from_secs(2))
            .expect("后台电源同步线程未启动");

        // 在后台同步被阻塞期间连续推入大量状态切换，update 必须立即返回并合并。
        for i in 0..40 {
            power.update(if i % 2 == 0 { &paused } else { &playing });
        }
        // 最终停在 paused（desired_active = false）。
        power.update(&paused);

        release_tx.send(()).unwrap();
        let deadline = std::time::Instant::now() + Duration::from_secs(2);
        while observed.lock().unwrap().len() < 2 && std::time::Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }

        let calls = observed.lock().unwrap().clone();
        assert_eq!(calls, vec![true, false], "40 次连续变化应合并为一次最新状态同步");

        power.shutdown();
        let after_shutdown = observed.lock().unwrap().clone();
        assert_eq!(after_shutdown.last().copied(), Some(false));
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
