//! 编排层：把 B 站、曲库、声卡、歌词缝成 UI 能用的命令面。
//!
//! 两条纪律：
//! 1. 扛锁绝不跨 await，所以每个锁都在 await 之前释放。
//! 2. 后台变化发事件，命令成功直接返回结果，UI 不用猜。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use bilimusic_audio::{AudioError, Media, Player, PreparedAudio};
use bilimusic_bili::client::SessionCookies;
use bilimusic_bili::media::{MediaPrefix, RemoteMedia};
use bilimusic_bili::{AudioStream, PageRef, Source};
use bilimusic_model::{Millis, Quality, SearchQuery, Track, TrackKey};
use bilimusic_store::{Library, WatchProgress};

use crate::lyrics::{self, LyricDoc};
use crate::series_audio::{AudioProfile, SeriesAudio};
use crate::state::{LoadToken, PlayerState, Prepared, Queue};
use crate::wire::{
    AppEvent, AuthSnapshot, AuthUser, HistoryEntry, HistoryResume, PlayerSnapshot,
    SleepTimer, WatchView, WireError,
};

mod covers;
pub mod download_space;
mod next_page;
mod reactions;
#[cfg(test)]
mod reliability_tests;
mod downloads;
mod output_route;
mod queue_persist;
mod seasons;
mod watch_gate;
pub use downloads::downloads_dir;
pub use next_page::VideoHint;
pub use output_route::OutputRoute;
use downloads::{download_part, open_download_file_in};
use queue_persist::QueueBookmark;
use seasons::season_view;
use watch_gate::{WatchGate, WatchSession};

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

/// Howard Hinnant 公历算法：将 Unix 纪元起算的天数转为 (年, 月, 日)。
fn civil_from_days(days_since_epoch: i64) -> (i64, u32, u32) {
    let z = days_since_epoch + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + i64::from(m <= 2);
    (year, m as u32, d as u32)
}

fn backup_stem_at(now: std::time::SystemTime) -> String {
    let secs = now
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let hour = sod / 3_600;
    let min = (sod % 3_600) / 60;
    let sec = sod % 60;
    let (year, month, day) = civil_from_days(days);
    format!("backup-{year:04}{month:02}{day:02}-{hour:02}{min:02}{sec:02}")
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

const KNOWN_CACHE_MAX: usize = 512;
const LYRICS_CACHE_MAX: usize = 128;
const DB_LOG_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30);

fn log_db_error(op: &'static str, error: impl std::fmt::Display) {
    static LAST_LOGGED: OnceLock<Mutex<HashMap<&'static str, (std::time::Instant, u64)>>> =
        OnceLock::new();
    let now = std::time::Instant::now();
    let map = LAST_LOGGED.get_or_init(|| Mutex::new(HashMap::new()));
    let mut guard = lock(map);
    match guard.get_mut(op) {
        Some((last, suppressed)) if now.duration_since(*last) < DB_LOG_INTERVAL => {
            *suppressed = suppressed.saturating_add(1);
        }
        entry => {
            let suppressed = entry.as_ref().map_or(0, |(_, count)| *count);
            guard.insert(op, (now, 0));
            drop(guard);
            if suppressed > 0 {
                eprintln!("数据库写入失败（{op}，此前已合并 {suppressed} 次）：{error}");
            } else {
                eprintln!("数据库写入失败（{op}）：{error}");
            }
        }
    }
}

struct KnownCache {
    entries: HashMap<String, (Track, u64)>,
    order: BTreeMap<u64, String>,
    seq: u64,
    max: usize,
}

impl Default for KnownCache {
    fn default() -> Self {
        Self::new(KNOWN_CACHE_MAX)
    }
}

impl KnownCache {
    fn new(max: usize) -> Self {
        Self {
            entries: HashMap::new(),
            order: BTreeMap::new(),
            seq: 0,
            max: max.max(1),
        }
    }

    fn next_seq(&mut self) -> u64 {
        self.seq = self.seq.wrapping_add(1);
        self.seq
    }

    fn get(&self, key: &str) -> Option<&Track> {
        self.entries.get(key).map(|(track, _)| track)
    }

    fn contains_key(&self, key: &str) -> bool {
        self.entries.contains_key(key)
    }

    #[cfg(test)]
    fn clear(&mut self) {
        self.entries.clear();
        self.order.clear();
        self.seq = 0;
    }

    fn len(&self) -> usize {
        self.entries.len()
    }

    fn touch(&mut self, key: &str) {
        let Some((_, stamp)) = self.entries.get(key) else {
            return;
        };
        let old_stamp = *stamp;
        if old_stamp == self.seq {
            return;
        }
        let next = self.next_seq();
        if let Some((_, slot)) = self.entries.get_mut(key) {
            *slot = next;
        }
        // 复用从 order 移出的 String，避免命中时分配。
        let reused = self.order.remove(&old_stamp).unwrap_or_else(|| key.to_owned());
        self.order.insert(next, reused);
    }

    fn insert_capped(
        &mut self,
        key: String,
        track: Track,
        overwrite: bool,
        pinned: Option<&HashSet<String>>,
    ) {
        if let Some((existing, stamp)) = self.entries.get_mut(&key) {
            if overwrite {
                *existing = track;
            }
            let old_stamp = *stamp;
            if old_stamp != self.seq {
                let next = self.seq.wrapping_add(1);
                self.seq = next;
                *stamp = next;
                let reused = self.order.remove(&old_stamp).unwrap_or(key);
                self.order.insert(next, reused);
            }
            if let Some(pinned) = pinned {
                self.evict_to_limit(pinned);
            }
            return;
        }
        let next = self.next_seq();
        self.entries.insert(key.clone(), (track, next));
        self.order.insert(next, key);
        if let Some(pinned) = pinned {
            self.evict_to_limit(pinned);
        }
    }

    fn evict_to_limit(&mut self, pinned: &HashSet<String>) {
        if self.entries.len() <= self.max {
            return;
        }
        let mut kept = Vec::new();
        while self.entries.len() > self.max {
            let Some((stamp, candidate)) = self.order.pop_first() else {
                break;
            };
            if pinned.contains(&candidate) {
                kept.push((stamp, candidate));
            } else {
                self.entries.remove(&candidate);
            }
        }
        for (stamp, candidate) in kept {
            self.order.insert(stamp, candidate);
        }
    }
}

struct LyricsCache {
    entries: HashMap<Recording, (LyricLookup, u64)>,
    order: BTreeMap<u64, Recording>,
    seq: u64,
    cached_count: usize,
    max: usize,
}

impl Default for LyricsCache {
    fn default() -> Self {
        Self::new(LYRICS_CACHE_MAX)
    }
}

impl LyricsCache {
    fn new(max: usize) -> Self {
        Self {
            entries: HashMap::new(),
            order: BTreeMap::new(),
            seq: 0,
            cached_count: 0,
            max: max.max(1),
        }
    }

    fn next_seq(&mut self) -> u64 {
        self.seq = self.seq.wrapping_add(1);
        self.seq
    }

    #[cfg(test)]
    fn contains_key(&self, key: &Recording) -> bool {
        self.entries.contains_key(key)
    }

    fn get_mut(&mut self, key: &Recording) -> Option<&mut LyricLookup> {
        let old_stamp = self.entries.get(key)?.1;
        if old_stamp != self.seq {
            let next = self.next_seq();
            if let Some((_, stamp)) = self.entries.get_mut(key) {
                *stamp = next;
            }
            let reused = self.order.remove(&old_stamp).unwrap_or_else(|| key.clone());
            self.order.insert(next, reused);
        }
        self.entries.get_mut(key).map(|(value, _)| value)
    }

    fn remove(&mut self, key: &Recording) -> Option<LyricLookup> {
        let (removed, old_stamp) = self.entries.remove(key)?;
        if matches!(removed, LyricLookup::Cached { .. }) {
            self.cached_count = self.cached_count.saturating_sub(1);
        }
        self.order.remove(&old_stamp);
        Some(removed)
    }

    fn insert(&mut self, key: Recording, value: LyricLookup) {
        let is_cached = matches!(value, LyricLookup::Cached { .. });
        if is_cached {
            self.sweep_expired();
        }
        if let Some((existing, stamp)) = self.entries.get_mut(&key) {
            let was_cached = matches!(existing, LyricLookup::Cached { .. });
            *existing = value;
            if was_cached && !is_cached {
                self.cached_count = self.cached_count.saturating_sub(1);
            } else if !was_cached && is_cached {
                self.cached_count += 1;
            }
            let old_stamp = *stamp;
            if old_stamp != self.seq {
                let next = self.seq.wrapping_add(1);
                self.seq = next;
                *stamp = next;
                let reused = self.order.remove(&old_stamp).unwrap_or(key);
                self.order.insert(next, reused);
            }
        } else {
            let next = self.next_seq();
            if is_cached {
                self.cached_count += 1;
            }
            self.entries.insert(key.clone(), (value, next));
            self.order.insert(next, key);
        }
        if is_cached {
            self.evict_cached_to_limit();
        }
    }

    fn sweep_expired(&mut self) {
        let now = std::time::Instant::now();
        let expired: Vec<(Recording, u64)> = self
            .entries
            .iter()
            .filter_map(|(k, (v, stamp))| match v {
                LyricLookup::Cached {
                    expires_at: Some(at),
                    ..
                } if now >= *at => Some((k.clone(), *stamp)),
                _ => None,
            })
            .collect();
        for (key, stamp) in expired {
            if let Some((removed, _)) = self.entries.remove(&key) {
                if matches!(removed, LyricLookup::Cached { .. }) {
                    self.cached_count = self.cached_count.saturating_sub(1);
                }
            }
            self.order.remove(&stamp);
        }
    }

    fn evict_cached_to_limit(&mut self) {
        if self.cached_count <= self.max {
            return;
        }
        let mut pending = Vec::new();
        while self.cached_count > self.max {
            let Some((stamp, candidate)) = self.order.pop_first() else {
                break;
            };
            match self.entries.get(&candidate).map(|(v, _)| v) {
                Some(LyricLookup::Cached { .. }) => {
                    self.entries.remove(&candidate);
                    self.cached_count = self.cached_count.saturating_sub(1);
                }
                Some(LyricLookup::Pending(_)) => pending.push((stamp, candidate)),
                None => {}
            }
        }
        for (stamp, candidate) in pending {
            self.order.insert(stamp, candidate);
        }
    }
}

pub struct Engine {
    /// 登录 cookie 的落盘位置。凭据只在本机，不上传任何地方。
    cookie_file: std::path::PathBuf,
    cookie_file_gate: Arc<Mutex<()>>,
    /// 下载目录，允许测试注入独立目录以隔离宿主机文件系统。
    downloads_dir: PathBuf,
    source: Arc<Source>,
    library: Arc<Library>,
    database_backup: Option<PathBuf>,
    player: Mutex<Player>,
    queue: Mutex<Queue>,
    state: Mutex<PlayerState>,
    local_track: Mutex<Option<TrackKey>>,
    known: Mutex<KnownCache>,
    lyrics_cache: Mutex<LyricsCache>,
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
    media_http: tokio::sync::OnceCell<reqwest::blocking::Client>,
    image_http: reqwest::Client,
    allow_loopback_images: Arc<AtomicBool>,
    downloads: Mutex<Vec<DownloadView>>,
    download_jobs: crate::download::DownloadJobs,
    season_follow_gate: tokio::sync::Mutex<()>,
    sync_gate: tokio::sync::Mutex<()>,
    rename_gate: Mutex<()>,
    auth_epoch: Arc<AtomicU64>,
    last_logout_epoch: Arc<AtomicU64>,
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
    queue_persist_gate: Mutex<()>,
    last_persisted_queue: Mutex<Option<queue_persist::PersistedQueueKey>>,
    queue_persist_dirty: AtomicBool,
    #[cfg(test)]
    queue_persist_writes: AtomicU64,
    preloaded_page: Mutex<Option<next_page::PreloadedPage>>,
    watch_load_gate: Mutex<()>,
    watch_gate: WatchGate,
    history_gate: Mutex<()>,
    history_seq: AtomicU64,
    stopped: AtomicBool,
    stop_tx: tokio::sync::watch::Sender<bool>,
    bg_tasks: Mutex<Vec<tokio::task::JoinHandle<()>>>,
    bg_runtime: Mutex<Option<tokio::runtime::Runtime>>,
}

pub(super) async fn sleep_until_stopped(
    stop_rx: &mut tokio::sync::watch::Receiver<bool>,
    duration: std::time::Duration,
) -> bool {
    if *stop_rx.borrow() {
        return true;
    }
    let timed_out = tokio::select! {
        biased;
        _ = stop_rx.wait_for(|&stopped| stopped) => false,
        _ = tokio::time::sleep(duration) => true,
    };
    !timed_out || *stop_rx.borrow()
}

impl Drop for Engine {
    fn drop(&mut self) {
        self.stop_background_tasks();
        self.flush_queue_persist_if_dirty();
    }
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

    /// 离线测试与隔离目录专用入口：使用指定数据源与下载目录，
    /// 不发启动会话刷新网络请求，也不扫描宿主机的下载目录。
    #[doc(hidden)]
    pub fn open_offline_with_source(
        db_path: &Path,
        source: Source,
        downloads_dir: PathBuf,
    ) -> Result<Arc<Engine>, WireError> {
        let engine = Self::open_with_source_and_dir(db_path, source, downloads_dir)?;
        engine.restore_queue();
        engine.restore_downloads();
        Ok(engine)
    }

    #[cfg(test)]
    pub(crate) fn open_offline(db_path: &Path, downloads_dir: PathBuf) -> Result<Arc<Engine>, WireError> {
        Self::open_offline_with_source(db_path, Source::unreachable_fixture(), downloads_dir)
    }

    fn open_with_source(db_path: &Path, source: Source) -> Result<Arc<Engine>, WireError> {
        Self::open_with_source_and_dir(db_path, source, downloads_dir())
    }

    fn open_with_source_and_dir(
        db_path: &Path,
        source: Source,
        downloads_dir: PathBuf,
    ) -> Result<Arc<Engine>, WireError> {
        let (library, database_backup) = Library::open_recovering(db_path)?;
        let audio_profiles = SeriesAudio::load(&library)?;
        let initial_repeat = match library.get_setting("player_repeat")?.as_deref() {
            Some("all") => "all",
            Some("one") => "one",
            _ => "off",
        };
        let initial_shuffle = library.get_setting("player_shuffle")?.as_deref() == Some("1");
        let cookie_file = db_path.with_file_name("cookies.json");
        load_cookies(&source, &cookie_file);
        let (events, _) = tokio::sync::broadcast::channel(256);
        let allow_loopback_images = Arc::new(AtomicBool::new(cfg!(test)));
        let redirect_allow_loopback = allow_loopback_images.clone();
        let image_http = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(5))
            .timeout(std::time::Duration::from_secs(12))
            .redirect(reqwest::redirect::Policy::custom(move |attempt| {
                if attempt.previous().len() >= 5 {
                    attempt.error("图片重定向次数过多")
                } else if covers::is_allowed_image_url(
                    attempt.url(),
                    redirect_allow_loopback.load(Ordering::Relaxed),
                ) {
                    attempt.follow()
                } else {
                    attempt.error("不支持的图片重定向地址")
                }
            }))
            .build()
            .map_err(|error| WireError::internal(error.to_string()))?;

        let (stop_tx, _) = tokio::sync::watch::channel(false);

        Ok(Arc::new(Engine {
            cookie_file,
            cookie_file_gate: Arc::new(Mutex::new(())),
            downloads_dir,
            source: Arc::new(source),
            library: Arc::new(library),
            database_backup,
            player: Mutex::new(Player::default()),
            queue: Mutex::new(Queue::default()),
            state: Mutex::new(PlayerState::Idle),
            local_track: Mutex::new(None),
            known: Mutex::new(KnownCache::default()),
            lyrics_cache: Mutex::new(LyricsCache::default()),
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
                .no_gzip()
                .redirect(crate::safe_media_redirect_policy())
                .build()
                .map_err(|error| WireError::internal(error.to_string()))?,
            media_http: tokio::sync::OnceCell::new(),
            image_http,
            allow_loopback_images,
            downloads: Mutex::new(Vec::new()),
            download_jobs: crate::download::DownloadJobs::default(),
            season_follow_gate: tokio::sync::Mutex::new(()),
            sync_gate: tokio::sync::Mutex::new(()),
            rename_gate: Mutex::new(()),
            auth_epoch: Arc::new(AtomicU64::new(0)),
            last_logout_epoch: Arc::new(AtomicU64::new(u64::MAX)),
            season_downloads: Mutex::new(HashSet::new()),
            restoring: Mutex::new(None),
            cleared_queue: Mutex::new(None),
            queue_persist_gate: Mutex::new(()),
            last_persisted_queue: Mutex::new(None),
            queue_persist_dirty: AtomicBool::new(false),
            #[cfg(test)]
            queue_persist_writes: AtomicU64::new(0),
            mode: Mutex::new(crate::wire::PlayMode::Listen),
            tickets: crate::tickets::Tickets::new(),
            started_at: std::time::Instant::now(),
            playback_started: Mutex::default(),
            last_transport_at: Mutex::new(std::time::Instant::now()),
            preloaded_page: Mutex::new(None),
            watch_load_gate: Mutex::new(()),
            watch_gate: WatchGate::default(),
            history_gate: Mutex::new(()),
            history_seq: AtomicU64::new(0),
            stopped: AtomicBool::new(false),
            stop_tx,
            bg_tasks: Mutex::new(Vec::new()),
            bg_runtime: Mutex::new(None),
        }))
    }

    fn stop_background_tasks(&self) {
        self.stopped.store(true, Ordering::Release);
        let _ = self.stop_tx.send(true);
        let handles = std::mem::take(&mut *lock(&self.bg_tasks));
        for handle in handles {
            handle.abort();
        }
        if let Some(rt) = lock(&self.bg_runtime).take() {
            rt.shutdown_background();
        }
    }

    fn bg_handle(&self) -> Option<tokio::runtime::Handle> {
        if self.stopped.load(Ordering::Acquire) {
            return None;
        }
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            return Some(handle);
        }
        let mut runtime = lock(&self.bg_runtime);
        if self.stopped.load(Ordering::Acquire) {
            return None;
        }
        if runtime.is_none() {
            match tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .thread_name("bilimusic-bg")
                .enable_all()
                .build()
            {
                Ok(rt) => *runtime = Some(rt),
                Err(error) => {
                    eprintln!("初始化后台异步运行时失败：{error}");
                    return None;
                }
            }
        }
        runtime.as_ref().map(|rt| rt.handle().clone())
    }

    pub(super) fn spawn_bg(
        &self,
        fut: impl std::future::Future<Output = ()> + Send + 'static,
    ) -> bool {
        let Some(handle) = self.bg_handle() else {
            return false;
        };
        let task = handle.spawn(fut);
        let mut tasks = lock(&self.bg_tasks);
        tasks.retain(|existing| !existing.is_finished());
        if self.stopped.load(Ordering::Acquire) {
            task.abort();
            return false;
        }
        tasks.push(task);
        true
    }

    /// 启动后异步补一次设备指纹与登录态。
    ///
    /// 这一步不能塞进 `Engine::new`：断网时网络请求会把 Tauri setup 一起拖住，
    /// 本地曲库也跟着打不开。失败就保持默认的未登录快照，等下一次业务请求
    /// 或用户手动刷新。
    fn start_session_refresh(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let mut stop_rx = self.stop_tx.subscribe();
        self.spawn_bg(async move {
            if *stop_rx.borrow() {
                return;
            }
            let Some(engine) = weak.upgrade() else { return };
            if engine.stopped.load(Ordering::Acquire) {
                return;
            }
            let fut = engine.refresh_session();
            tokio::select! {
                biased;
                _ = stop_rx.wait_for(|&stopped| stopped) => {}
                _ = fut => {}
            }
        });
    }

    /// 进度心跳。只在真的在播时发，UI 不用自己算时间。
    pub fn emit_progress(&self) {
        let track_key = {
            let state = lock(&self.state);
            match &*state {
                PlayerState::Playing { track, .. } => track.clone(),
                _ => return,
            }
        };
        let local = self.is_local_track(&track_key);
        let position_ms = self.position_for_flags(&track_key, false, true, local);
        let duration_ms = self.track_duration_hint(Some(&track_key), local);
        let level = lock(&self.player).clock().level();
        self.emit(AppEvent::Progress {
            position_ms,
            duration_ms,
            level,
            sent_at_ms: self.started_at.elapsed().as_millis() as u64,
        });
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

    /// 推一次完整快照。相位或模式变了就调它，界面不必轮询。
    fn emit_state(&self) {
        self.emit(AppEvent::State {
            snapshot: self.snapshot(),
        });
    }

    fn emit_and_snapshot(&self) -> PlayerSnapshot {
        let snapshot = self.snapshot();
        self.emit(AppEvent::State {
            snapshot: snapshot.clone(),
        });
        snapshot
    }

    fn try_pinned_keys(&self) -> Option<HashSet<String>> {
        let mut pinned = HashSet::new();
        {
            let state = self.state.try_lock().ok()?;
            if let Some(track) = state.track() {
                pinned.insert(track.as_opaque().to_owned());
            }
        }
        {
            let local = self.local_track.try_lock().ok()?;
            if let Some(track) = local.as_ref() {
                pinned.insert(track.as_opaque().to_owned());
            }
        }
        {
            let queue = self.queue.try_lock().ok()?;
            for entry in queue.entries() {
                pinned.insert(entry.track.key.as_opaque().to_owned());
            }
        }
        Some(pinned)
    }

    fn remember_with_key(&self, key: String, track: &Track, overwrite: bool) {
        {
            let mut cache = lock(&self.known);
            if cache.contains_key(&key) {
                if overwrite {
                    cache.insert_capped(key, track.clone(), true, None);
                } else {
                    cache.touch(&key);
                }
                return;
            }
            if cache.len() < cache.max {
                cache.insert_capped(key, track.clone(), overwrite, None);
                return;
            }
        }
        let pinned = self.try_pinned_keys();
        lock(&self.known).insert_capped(key, track.clone(), overwrite, pinned.as_ref());
    }

    fn remember_batch<'a>(&self, tracks: impl IntoIterator<Item = &'a Track>, overwrite: bool) {
        let mut iter = tracks.into_iter().peekable();
        if iter.peek().is_none() {
            return;
        }
        let mut pinned_cache: Option<Option<HashSet<String>>> = None;
        loop {
            let need_pin = {
                let mut cache = lock(&self.known);
                let mut overflow = None;
                for track in iter.by_ref() {
                    let key = track.key.as_opaque();
                    if cache.contains_key(key) {
                        if overwrite {
                            cache.insert_capped(key.to_owned(), track.clone(), true, None);
                        } else {
                            cache.touch(key);
                        }
                        continue;
                    }
                    if cache.len() >= cache.max && pinned_cache.is_none() {
                        overflow = Some(track);
                        break;
                    }
                    let pinned = pinned_cache.as_ref().and_then(|p| p.as_ref());
                    cache.insert_capped(key.to_owned(), track.clone(), overwrite, pinned);
                }
                overflow
            };
            let Some(pending_track) = need_pin else {
                break;
            };
            let pinned = self.try_pinned_keys();
            let mut cache = lock(&self.known);
            cache.insert_capped(
                pending_track.key.as_opaque().to_owned(),
                pending_track.clone(),
                overwrite,
                pinned.as_ref(),
            );
            pinned_cache = Some(pinned);
        }
    }

    fn remember_many(&self, tracks: &[Track]) {
        self.remember_batch(tracks.iter(), true);
    }

    fn remember_persisted_many(&self, tracks: &[Track]) {
        self.remember_batch(tracks.iter(), false);
    }

    fn remember(&self, track: &Track) {
        self.remember_with_key(track.key.as_opaque().to_string(), track, true);
    }

    fn remember_persisted(&self, track: &Track) {
        self.remember_with_key(track.key.as_opaque().to_string(), track, false);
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
        self.remember_many(&result.tracks);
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
        self.remember_many(&tracks);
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
        self.history_seq.fetch_add(1, Ordering::AcqRel);
        *lock(&self.pending_prepared) = None;
        *lock(&self.stopped_resume) = None;
        *lock(&self.playback_started) = unix_time_ms() as u64 / 1000;
        *lock(&self.local_track) = local.then(|| track.key.clone());
        *state = std::mem::replace(state, PlayerState::Idle).begin_load(token, track.key.clone());
        token
    }

    #[doc(hidden)]
    pub fn allow_loopback_images_for_test(&self) {
        self.allow_loopback_images.store(true, Ordering::Relaxed);
    }

    /// 播放一首，或换到某一首。取流失败会落进 Faulted 并发 notice。
    pub async fn play_key(self: &Arc<Self>, key: &TrackKey) -> Result<PlayerSnapshot, WireError> {
        self.play_queue_track(key, None).await
    }

    async fn play_queue_track(
        self: &Arc<Self>, key: &TrackKey, resume: Option<HistoryResume>,
    ) -> Result<PlayerSnapshot, WireError> {
        let prep_engine = Arc::clone(self);
        let prep_key = key.clone();
        let track = tokio::task::spawn_blocking(move || {
            let track = prep_engine.track_of(&prep_key)?;
            prep_engine.persist_history_progress();
            Ok::<_, WireError>(track)
        })
        .await
        .map_err(|error| WireError::internal(format!("准备播放曲目中断：{error}")))??;
        self.watch_gate.cancel();
        *lock(&self.mode) = crate::wire::PlayMode::Listen;
        self.restore_queue_bookmark();
        let (is_offline, track) = {
            let mut queue = lock(&self.queue);
            if !queue.jump_by_key(key) {
                let was_empty = queue.is_empty();
                queue.set_offline(false);
                let id = queue.insert_next(track.clone());
                queue.jump(id);
                if was_empty && *lock(&self.shuffle_pref) {
                    queue.set_shuffle(true);
                }
            }
            (queue.current().is_some_and(|entry| entry.offline), track)
        };
        if is_offline {
            let resume_ms = self.offline_queue_resume_ms(key, resume);
            let local_engine = Arc::clone(self);
            let local_key = key.clone();
            return tokio::task::spawn_blocking(move || {
                let snapshot = local_engine.start_local_inner(&local_key, false, resume_ms)?;
                *lock(&local_engine.pending_resume) = None;
                local_engine.persist_queue();
                Ok::<_, WireError>(snapshot)
            })
            .await
            .map_err(|error| WireError::internal(format!("启动本地播放中断：{error}")))?;
        }
        self.start_playback(&track, None, resume, false).await
    }

    fn offline_queue_resume_ms(&self, key: &TrackKey, resume: Option<HistoryResume>) -> Option<u64> {
        resume
            .map(|target| target.position_ms)
            .or_else(|| self.pending_resume_for(key))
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
        let engine = Arc::clone(self);
        let _ = tokio::task::spawn_blocking(move || engine.persist_queue()).await;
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
        self.finish_playback(track, token, watch_duration, history_resume, result, false)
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

    fn try_begin_online_recovery(
        &self,
        track: &Track,
        position_ms: u64,
        expected_token: LoadToken,
    ) -> Option<LoadToken> {
        let token = {
            let mut state = lock(&self.state);
            let still_playing = matches!(*state, PlayerState::Playing { token, .. } if token == expected_token)
                && lock(&self.local_track).is_none();
            if !still_playing {
                return None;
            }
            *lock(&self.pending_resume) = Some((track.key.clone(), position_ms));
            lock(&self.audio_profiles).select(track.key.as_opaque());
            *lock(&self.last_transport_at) = std::time::Instant::now();
            {
                let player = lock(&self.player);
                player.stop();
                player.reset_clock();
            }
            self.begin_playback_state(&mut state, track, false)
        };
        self.emit(AppEvent::Buffering {
            track: track.clone(),
            position_ms,
        });
        Some(token)
    }

    fn finish_playback(
        self: &Arc<Self>,
        track: &Track,
        token: LoadToken,
        watch_duration: Option<Millis>,
        history_resume: Option<HistoryResume>,
        result: Result<Prepared, WireError>,
        emit_notice: bool,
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
                Ok(self.emit_and_snapshot())
            }
            Err(err) => {
                *state = std::mem::replace(&mut *state, PlayerState::Idle)
                    .fail(crate::state::Fault::Network(err.message().to_string()));
                drop(state);
                self.emit_state();
                if emit_notice {
                    self.emit(AppEvent::Notice {
                        error: err.clone(),
                        op: "播放".into(),
                    });
                }
                Err(err)
            }
        }
    }

    fn announce_playback(self: &Arc<Self>, track: &Track) {
        let weak = Arc::downgrade(self);
        let key = track.key.clone();
        let mut stop_rx = self.stop_tx.subscribe();
        self.spawn_bg(async move {
            if *stop_rx.borrow() {
                return;
            }
            let Some(engine) = weak.upgrade() else { return };
            if engine.stopped.load(Ordering::Acquire) {
                return;
            }
            let fut = engine.lyrics_get(&key);
            tokio::select! {
                biased;
                _ = stop_rx.wait_for(|&stopped| stopped) => {}
                _ = fut => {}
            }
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
                    return Ok(self.emit_and_snapshot());
                }
                _ => {}
            }
        }
        lock(&self.queue).set_offline(false);
        self.start_local(key, true)
    }

    fn start_local(&self, key: &TrackKey, resume: bool) -> Result<PlayerSnapshot, WireError> {
        self.start_local_inner(key, resume, None)
    }

    fn start_local_inner(
        &self,
        key: &TrackKey,
        resume_from_history: bool,
        explicit_resume: Option<u64>,
    ) -> Result<PlayerSnapshot, WireError> {
        let download_path = lock(&self.downloads)
            .iter()
            .find(|d| d.key == key.as_opaque() && matches!(d.state.as_str(), "done" | "missing"))
            .map(|d| d.path.clone())
            .ok_or_else(|| WireError::input("key", "这条记录还没有下载完成"))?;
        let file = open_download_file_in(download_path.as_deref(), &self.downloads_dir)
            .ok_or_else(|| WireError::input("key", "本地音频无法读取，请重试下载"))?;
        let track = self.track_of(key)?;
        self.remember(&track);
        if !self.restore_queue_bookmark() {
            self.save_queue_resume_before_local();
        }
        self.watch_gate.cancel();
        *lock(&self.mode) = crate::wire::PlayMode::Listen;
        *lock(&self.page) = None;
        let stopped_at = if resume_from_history {
            self.stopped_resume_for(key)
        } else {
            None
        };
        let saved_resume = if stopped_at.is_some() {
            None
        } else {
            match explicit_resume {
                Some(at) => Some(at),
                None if resume_from_history => self.library.history_position(key.as_opaque())?,
                None => None,
            }
        };
        let (initial_ms, skip_near_end) = if let Some(at) = stopped_at.filter(|&at| at > 0) {
            (at, false)
        } else if let Some(saved) = saved_resume.filter(|&saved| saved > 0) {
            let known_duration = track.duration.map_or(0, |d| d.0);
            if known_duration > 0 && saved >= known_duration.saturating_sub(1_000) {
                (0, false)
            } else {
                (saved, true)
            }
        } else {
            (0, false)
        };
        let token = self.begin_load(&track, true);
        if let Err(err) = self.load_local_media(Media::new(file), initial_ms, skip_near_end) {
            let mut st = lock(&self.state);
            *st = std::mem::replace(&mut *st, PlayerState::Idle)
                .fail(crate::state::Fault::Decode(err.message().to_string()));
            drop(st);
            self.emit_state();
            return Err(err);
        }
        *lock(&self.pending_prepared) = Some((
            token,
            Prepared {
                quality: Quality::BEST,
                duration: track.duration.unwrap_or(Millis::ZERO),
            },
        ));
        Ok(self.emit_and_snapshot())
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
        let prep_engine = Arc::clone(self);
        let prep_key = key.as_opaque().to_owned();
        let (saved, history_resume) = tokio::task::spawn_blocking(move || {
            prep_engine.persist_history_progress();
            let saved = prep_engine
                .watch_progress(std::slice::from_ref(&prep_key))?
                .remove(&prep_key)
                .unwrap_or_default();
            let history_resume = prep_engine.library.history_resume(&prep_key)?;
            Ok::<_, WireError>((saved, history_resume))
        })
        .await
        .map_err(|error| WireError::internal(format!("读取观看进度中断：{error}")))??;
        if !opening.is_current() {
            return Err(WireError::internal("打开已过期，用户已经切走"));
        }
        let (current, at) = watch_start(
            &detail.pages,
            page,
            resume_at_ms,
            history_resume,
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
        let origin = proxy_origin.trim_end_matches('/').to_owned();
        let current_page = current.cloned();
        let generation = opening.generation;
        let commit_engine = Arc::clone(self);
        let commit_key = key.clone();
        let paused = options.paused;
        let preserve_listen_queue = options.preserve_listen_queue;
        let refresh_media = options.refresh_media;
        let (detail, video, manifest_url, audio_quality, did_load_audio) =
            tokio::task::spawn_blocking(move || {
                let mut save_profiles = false;
                let mut paused_history: Option<(TrackKey, u64, Option<(u32, u64)>, LoadToken, u64)> =
                    None;
                let mut did_load_audio = false;

                let _watch_load = prepared.as_ref().map(|_| lock(&commit_engine.watch_load_gate));
                let loaded_audio = if let Some((audio, prepared_meta)) = prepared {
                    if !commit_engine.watch_gate.is_pending(generation) {
                        return Err(WireError::internal("打开已过期，用户已经切走"));
                    }
                    let prev_token = lock(&commit_engine.state).token();
                    // 阻塞式 `load_prepared` 在 blocking 线程且不持有 `watch_gate.state` / `Engine.state`
                    // 时执行，避免阻塞 Tokio 异步工作线程以及并发的 watch 开关/代理兑票。
                    let prev_profile = {
                        let profiles = lock(&commit_engine.audio_profiles);
                        let prev_profile = profiles.current();
                        let next_profile = profiles.profile_for(
                            detail.track.key.as_opaque(),
                            detail.pages.len(),
                            detail.season.as_ref(),
                        );
                        let player = lock(&commit_engine.player);
                        next_profile.apply(&player);
                        if let Err(error) = player.load_prepared(audio, paused) {
                            prev_profile.apply(&player);
                            return Err(WireError::internal(error.to_string()));
                        }
                        prev_profile
                    };
                    Some((prepared_meta, prev_profile, prev_token))
                } else {
                    None
                };

                let rollback_info = loaded_audio
                    .as_ref()
                    .map(|(_, prev_profile, prev_token)| (*prev_profile, *prev_token));
                let committed = commit_engine.watch_gate.commit_generation(generation, || {
                    let bookmark = preserve_listen_queue
                        .then(|| commit_engine.listen_queue_bookmark());
                    let mut state = lock(&commit_engine.state);
                    let (audio_meta, audio_quality) = if let Some((prepared_meta, _, _)) = loaded_audio {
                        save_profiles = commit_engine.select_online_audio_in_memory(&detail);
                        let kbps = Some(prepared_meta.quality.kbps());
                        (Some(prepared_meta), kbps)
                    } else {
                        if state.token() != continuing
                            || !matches!(
                                *state,
                                PlayerState::Loading { .. }
                                    | PlayerState::Playing { .. }
                                    | PlayerState::Paused { .. }
                            )
                        {
                            return Err(WireError::internal("原音轨已停止，请重试"));
                        }
                        let kbps = state
                            .prepared()
                            .filter(|_| lock(&commit_engine.local_track).is_none())
                            .map(|p| p.quality.kbps());
                        save_profiles = commit_engine.select_online_audio_in_memory(&detail);
                        (None, kbps)
                    };
                    if refresh_media {
                        commit_engine.discard_preloaded_page(&commit_key, cid);
                    }
                    if let Some(bookmark) = bookmark {
                        lock(&commit_engine.listen_bookmark).get_or_insert(bookmark);
                    } else {
                        commit_engine.restore_queue_bookmark();
                        commit_engine.select_listen_track(&detail.track);
                    }
                    commit_engine.remember(&detail.track);
                    *lock(&commit_engine.mode) = crate::wire::PlayMode::Watch;
                    *lock(&commit_engine.page) =
                        current_page.as_ref().map(|page| (commit_key.clone(), page.clone()));
                    if let Some(prepared_meta) = audio_meta {
                        *lock(&commit_engine.last_transport_at) = std::time::Instant::now();
                        *lock(&commit_engine.pending_resume) =
                            (!paused).then(|| (commit_key.clone(), resume_ms));
                        let token =
                            commit_engine.begin_playback_state(&mut state, &detail.track, false);
                        if paused {
                            commit_engine.start_paused_state(&mut state, token, prepared_meta);
                            let seq = commit_engine.history_seq.load(Ordering::Acquire);
                            paused_history = Some((
                                commit_key.clone(),
                                resume_ms,
                                current_page.as_ref().map(|p| (p.no, p.duration_ms)),
                                token,
                                seq,
                            ));
                        } else {
                            *lock(&commit_engine.pending_prepared) = Some((token, prepared_meta));
                            commit_engine.emit(AppEvent::Buffering {
                                track: detail.track.clone(),
                                position_ms: resume_ms,
                            });
                        }
                        did_load_audio = true;
                    }
                    let local = |payload| {
                        format!(
                            "{origin}/m/{}",
                            commit_engine.tickets.mint_payload(payload, Some(generation))
                        )
                    };
                    let mpd = crate::dash_bridge::video_mpd(&video, duration.0, |url| {
                        local(crate::tickets::Payload::Url(url.to_owned()))
                    });
                    Ok((local(crate::tickets::Payload::Doc(mpd)), audio_quality))
                });

                let (manifest_url, audio_quality) = match committed {
                    Ok(result) => result,
                    Err(error) => {
                        if let Some((prev_profile, prev_token)) = rollback_info {
                            // `load_prepared` 期间页面被关闭、停止或取消：只要没有更新的播放接管，
                            // 就立刻停掉刚送入声卡的旧音轨，避免残留出声。
                            let state = lock(&commit_engine.state);
                            let same_or_inactive = state.token() == prev_token
                                || matches!(
                                    *state,
                                    PlayerState::Idle
                                        | PlayerState::Stopped { .. }
                                        | PlayerState::Faulted { .. }
                                        | PlayerState::Ended { .. }
                                );
                            if same_or_inactive {
                                let _profiles = lock(&commit_engine.audio_profiles);
                                let player = lock(&commit_engine.player);
                                if state.token() == prev_token {
                                    prev_profile.apply(&player);
                                }
                                player.stop();
                            }
                        }
                        return Err(error);
                    }
                };

                if save_profiles {
                    commit_engine.persist_audio_profiles();
                }
                if let Some((history_key, at, page, token, seq)) = paused_history {
                    let _history_guard = lock(&commit_engine.history_gate);
                    let still_current = commit_engine.history_seq.load(Ordering::Acquire) == seq
                        && lock(&commit_engine.state).token() == Some(token);
                    if still_current {
                        commit_engine.record_history_start_with_page(&history_key, at, page);
                    }
                }
                Ok::<_, WireError>((detail, video, manifest_url, audio_quality, did_load_audio))
            })
            .await
            .map_err(|error| WireError::internal(format!("提交观看播放中断：{error}")))??;

        if did_load_audio {
            self.announce_playback(&detail.track);
        }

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

    pub fn close_watch(&self, key: Option<&TrackKey>) -> PlayerSnapshot {
        self.close_watch_session(key, None)
    }

    /// 有页面标识时，同一个 BV 的旧页面只会关闭自己的打开请求或播放。
    pub fn close_watch_session(&self, key: Option<&TrackKey>, session: Option<&str>) -> PlayerSnapshot {
        let paused_snapshot = {
            let mut gate = lock(&self.watch_gate.state);
            let matches = |open: &mut WatchSession| {
                key.is_none_or(|key| open.key == key.as_opaque())
                    && session.is_none_or(|session| open.session.as_deref() == Some(session))
            };
            gate.pending.take_if(matches);
            let closed = gate.active.take_if(matches).is_some();
            if !closed || *lock(&self.mode) != crate::wire::PlayMode::Watch {
                None
            } else {
                lock(&self.player).pause();
                Some((gate.generation, self.snapshot()))
            }
        };
        let Some((closed_generation, snapshot)) = paused_snapshot else {
            return self.snapshot();
        };
        self.persist_history_snapshot(&snapshot);
        let stop_watch = {
            let gate = lock(&self.watch_gate.state);
            if gate.generation != closed_generation
                || gate.active.is_some()
                || gate.pending.is_some()
                || *lock(&self.mode) != crate::wire::PlayMode::Watch
            {
                false
            } else {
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
                true
            }
        };
        if stop_watch {
            return self.emit_and_snapshot();
        }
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
            {
                let mut gate = lock(&self.watch_gate.state);
                gate.generation = gate.generation.wrapping_add(1);
                *lock(&self.mode) = mode;
            }
            let snapshot = self.emit_and_snapshot();
            // 模式本身也是快照的一部分。同一条已经加载好时不会走 play_key，
            // 没有这条事件，界面就会一直以为还在看。
            return Ok(snapshot);
        }

        let watch_handoff = continuation.is_some();
        if let Some(key) = key {
            let engine = Arc::clone(self);
            let key = key.clone();
            tokio::task::spawn_blocking(move || {
                engine.select_listen_track(&engine.track_of(&key)?);
                *lock(&engine.listen_bookmark) = None;
                if let Some(context) = continuation {
                    let following = context.following.as_deref();
                    if let Some(tracks) = following {
                        engine.remember_persisted_many(tracks);
                    }
                    lock(&engine.queue).continue_watching(following, context.autoplay);
                    engine.persist_queue();
                }
                Ok::<_, WireError>(())
            })
            .await
            .map_err(|error| WireError::internal(format!("切换听歌模式中断：{error}")))??;
        }
        {
            let mut gate = lock(&self.watch_gate.state);
            gate.generation = gate.generation.wrapping_add(1);
            gate.pending = None;
            gate.active = None;
            *lock(&self.mode) = mode;
        }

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
            let mut snapshot = self.play_key(&t).await?;
            if let Some(at) = at_ms.filter(|v| *v > 0) {
                snapshot = self.seek_async(at).await?;
            }
            self.emit(AppEvent::State {
                snapshot: snapshot.clone(),
            });
            return Ok(snapshot);
        }
        if !watch_handoff {
            if let Some(at) = at_ms.filter(|v| *v > 0) {
                self.seek_async(at).await?;
            }
        }
        Ok(self.emit_and_snapshot())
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
        self.remember_many(&tracks);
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
        self.remember_many(&tracks);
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
        self.remember_many(&tracks);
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
        let device = self.direct_device_async(owner).await?;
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
        let device = self.direct_device_async(owner).await?;
        Ok(self
            .source
            .send_direct_image(owner, mid, &mime, encoded, &device)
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

    async fn direct_device_async(&self, owner: u64) -> Result<String, WireError> {
        let library = Arc::clone(&self.library);
        tokio::task::spawn_blocking(move || {
            let key = format!("im.device.{owner}");
            if let Some(device) = library.get_setting(&key)? {
                return Ok::<_, WireError>(device);
            }
            let device = uuid::Uuid::new_v4()
                .hyphenated()
                .to_string()
                .to_ascii_uppercase();
            library.set_setting(&key, &device)?;
            Ok(device)
        })
        .await
        .map_err(|error| WireError::internal(format!("读取私信设备标识中断：{error}")))?
    }

    /// 稍后再看列表。
    pub async fn watch_later_list(&self) -> Result<Vec<bilimusic_model::Track>, WireError> {
        Ok(self.watch_later_entries().await?.into_iter().map(|entry| entry.track).collect())
    }

    pub async fn watch_later_entries(&self) -> Result<Vec<bilimusic_bili::sync::WatchLaterEntry>, WireError> {
        let entries = self.source.watch_later_entries().await?;
        self.remember_batch(entries.iter().map(|entry| &entry.track), true);
        Ok(entries)
    }

    /// 首页推荐。风控拒绝时返回空列表，界面显示「换一批」。
    pub async fn home_feed(&self, fresh: u32) -> Result<Vec<bilimusic_model::Track>, WireError> {
        let tracks = self.source.home_feed(fresh).await?;
        self.remember_many(&tracks);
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

    async fn fetch_and_load(
        self: &Arc<Self>,
        key: &TrackKey,
        token: LoadToken,
        resume_page: Option<u32>,
        backup_line: bool,
    ) -> Result<Prepared, WireError> {
        let engine = Arc::clone(self);
        tokio::task::spawn_blocking(move || lock(&engine.player).connect_output())
            .await
            .map_err(|e| WireError::internal(e.to_string()))?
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
        self.remember_with_key(key.as_opaque().to_string(), &detail.track, true);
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
        self: &Arc<Self>,
        (stream, prefix): (AudioStream, Option<MediaPrefix>),
        token: LoadToken,
        backup_line: bool,
        duration: Millis,
        detail: Option<&bilimusic_bili::TrackDetail>,
    ) -> Result<Prepared, WireError> {
        let quality = stream.quality;
        let media = self.open_online_audio(stream, prefix, backup_line).await?;
        let series_meta = detail.map(|d| {
            (
                d.track.key.as_opaque().to_owned(),
                d.pages.len(),
                d.season.clone(),
            )
        });
        let engine = Arc::clone(self);
        tokio::task::spawn_blocking(move || {
            let save_profiles = {
                let state = lock(&engine.state);
                if state.token() != Some(token) {
                    return Err(WireError::internal("加载已过期，用户点了别的"));
                }
                let mut profiles = lock(&engine.audio_profiles);
                let prev_profile = profiles.current();
                let next_profile = series_meta.as_ref().map_or(prev_profile, |(key, pages, season)| {
                    profiles.profile_for(key, *pages, season.as_ref())
                });
                {
                    let player = lock(&engine.player);
                    next_profile.apply(&player);
                    if let Err(error) = player.load(media) {
                        prev_profile.apply(&player);
                        return Err(WireError::internal(error.to_string()));
                    }
                }
                series_meta.as_ref().is_some_and(|(key, pages, season)| {
                    let changed = profiles.remember_series(key, *pages, season.as_ref());
                    profiles.select(key);
                    changed
                })
            };
            if save_profiles {
                engine.persist_audio_profiles();
            }
            Ok::<_, WireError>(())
        })
        .await
        .map_err(|error| WireError::internal(format!("加载在线音轨中断：{error}")))??;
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
        let client = self
            .media_http
            .get_or_try_init(|| async {
                tokio::task::spawn_blocking(RemoteMedia::build_client)
                    .await
                    .map_err(|error| error.to_string())?
            })
            .await
            .map_err(WireError::internal)?
            .clone();
        tokio::task::spawn_blocking(move || {
            RemoteMedia::open_with_client(client, url, headers, prefix).map(Media::new)
        })
        .await
        .map_err(|error| WireError::internal(error.to_string()))?
        .map_err(WireError::internal)
    }

    fn select_online_audio_in_memory(&self, detail: &bilimusic_bili::TrackDetail) -> bool {
        let mut profiles = lock(&self.audio_profiles);
        let key = detail.track.key.as_opaque();
        let changed = profiles.remember_series(key, detail.pages.len(), detail.season.as_ref());
        profiles.select(key);
        changed
    }

    fn persist_audio_profiles(&self) {
        let profiles = lock(&self.audio_profiles);
        if let Err(error) = profiles.save(&self.library) {
            eprintln!("记录合集声音设置失败：{error}");
        }
    }

    #[cfg(test)]
    fn select_online_audio(&self, detail: &bilimusic_bili::TrackDetail) {
        if self.select_online_audio_in_memory(detail) {
            self.persist_audio_profiles();
        }
    }

    #[cfg(test)]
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

    fn load_local_media(
        &self,
        media: Media,
        position_ms: u64,
        skip_near_end: bool,
    ) -> Result<(), WireError> {
        let profile = lock(&self.audio_profiles).current();
        let player = lock(&self.player);
        profile.apply(&player);
        player
            .load_local_at(media, position_ms, skip_near_end)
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
        let engine = Arc::clone(self);
        let keys = keys.to_vec();
        let key = tokio::task::spawn_blocking(move || {
            let (tracks, start) = engine.resolve_context_tracks(&keys, index)?;
            if tracks.is_empty() {
                return Err(WireError::input("keys", "队列是空的"));
            }
            let key = tracks[start].key.clone();
            {
                let mut q = lock(&engine.queue);
                q.replace_from_tracks(&tracks, start);
                if *lock(&engine.shuffle_pref) {
                    q.set_shuffle(true);
                }
            }
            engine.persist_queue();
            Ok::<_, WireError>(key)
        })
        .await
        .map_err(|error| WireError::internal(format!("准备播放队列中断：{error}")))??;
        self.play_queue_track(&key, resume).await
    }

    /// 已下载音频按给定顺序连播。队列快照保留本地优先标记，重启后仍读本地文件。
    pub async fn play_local_context(
        self: &Arc<Self>,
        keys: &[String],
        index: usize,
    ) -> Result<PlayerSnapshot, WireError> {
        let engine = Arc::clone(self);
        let keys = keys.to_vec();
        let key = tokio::task::spawn_blocking(move || {
            let (tracks, start) = engine.resolve_context_tracks(&keys, index)?;
            if tracks.is_empty() {
                return Err(WireError::input("keys", "离线队列是空的"));
            }
            let key = tracks[start].key.clone();
            {
                let mut queue = lock(&engine.queue);
                queue.replace_from_tracks(&tracks, start);
                if *lock(&engine.shuffle_pref) {
                    queue.set_shuffle(true);
                }
                queue.set_offline(true);
            }
            engine.persist_queue();
            Ok::<_, WireError>(key)
        })
        .await
        .map_err(|error| WireError::internal(format!("准备离线队列中断：{error}")))??;
        self.play_queue_track(&key, None).await
    }

    /// 空闲但队列里有当前项时，把它真正加载起来。
    ///
    /// 队列是从快照恢复的，音频从未加载过；这种状态下 `player.play()` 是空操作，
    /// 用户点了播放键会觉得「点了没反应」。
    pub async fn toggle_or_load(self: &Arc<Self>) -> Result<PlayerSnapshot, WireError> {
        self.toggle_or_load_inner(false).await
    }

    /// 显式播放意图：永不把正在播放的曲目切回暂停。
    pub async fn play_or_load(self: &Arc<Self>) -> Result<PlayerSnapshot, WireError> {
        self.toggle_or_load_inner(true).await
    }

    async fn toggle_or_load_inner(
        self: &Arc<Self>,
        play_only: bool,
    ) -> Result<PlayerSnapshot, WireError> {
        let watching = *lock(&self.mode) == crate::wire::PlayMode::Watch;
        let now = std::time::Instant::now();
        let (phase, failed, refresh_candidate) = {
            let state = lock(&self.state);
            let failed = match &*state {
                PlayerState::Faulted { track, .. } => Some(track.clone()),
                _ => None,
            };
            let refresh_candidate = if watching {
                WatchGate::audio_refresh_candidate(&state, now)
            } else {
                None
            };
            (state.phase(), failed, refresh_candidate)
        };
        // 必须先释放 `self.state` 锁再查 `watch_gate`，维持全局锁序 `watch_gate.state -> state`。
        let refresh_watch = refresh_candidate
            .as_ref()
            .is_some_and(|key| self.watch_gate.is_key(key.as_opaque()));
        if refresh_watch {
            return self.refresh_online_audio(self.snapshot(), None).await;
        }
        if phase == "ended" {
            return self.replay().await;
        }
        if phase == "stopped" {
            let snapshot = self.snapshot();
            if let Some(track) = snapshot.track.as_ref() {
                if snapshot.local {
                    let engine = Arc::clone(self);
                    let key = track.key.clone();
                    return tokio::task::spawn_blocking(move || engine.start_local(&key, true))
                        .await
                        .map_err(|error| WireError::internal(format!("启动本地播放中断：{error}")))?;
                }
                return self.refresh_online_audio(snapshot, None).await;
            }
        }
        if let Some(key) = failed {
            if self.is_local_track(&key) {
                let engine = Arc::clone(self);
                return tokio::task::spawn_blocking(move || engine.start_local(&key, true))
                    .await
                    .map_err(|error| WireError::internal(format!("启动本地播放中断：{error}")))?;
            }
            let engine = Arc::clone(self);
            let lookup_key = key.clone();
            let track = tokio::task::spawn_blocking(move || engine.track_of(&lookup_key))
                .await
                .map_err(|error| WireError::internal(format!("读取曲目信息中断：{error}")))??;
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
        if play_only {
            return Ok(self.resume_only());
        }
        Ok(self.toggle())
    }

    fn resume_only(&self) -> PlayerSnapshot {
        if matches!(*lock(&self.state), PlayerState::Ended { .. }) {
            return self.seek(0);
        }
        let already_playing = {
            let player = lock(&self.player);
            if !player.is_paused() && player.clock().is_playing() {
                true
            } else {
                player.play();
                false
            }
        };
        if already_playing {
            return self.snapshot();
        }
        {
            let mut st = lock(&self.state);
            let current = std::mem::replace(&mut *st, PlayerState::Idle);
            *st = current.play();
        }
        self.emit_and_snapshot()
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
        self.emit_and_snapshot()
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
            return self.emit_and_snapshot();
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
        self.emit_and_snapshot()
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
            Ok(Some((token, restart))) => {
                self.confirm_seek(token, restart);
                self.emit_and_snapshot()
            }
            Err(error) => {
                self.emit(AppEvent::Notice { error, op: "调整进度".into() });
                self.snapshot()
            }
            Ok(None) => self.emit_and_snapshot(),
        }
    }

    pub async fn seek_async(&self, position_ms: u64) -> Result<PlayerSnapshot, WireError> {
        if let Some(request) = self.request_seek(position_ms)? {
            let (token, restart) = tokio::task::spawn_blocking(move || request.wait())
                .await
                .map_err(|error| WireError::internal(error.to_string()))??;
            self.confirm_seek(token, restart);
        }
        let snapshot = self.snapshot();
        self.emit(AppEvent::State {
            snapshot: snapshot.clone(),
        });
        Ok(snapshot)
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
        let (track_key, track_duration) = match state.track() {
            Some(key) => {
                let dur = lock(&self.known)
                    .get(key.as_opaque())
                    .and_then(|t| t.duration.map(|d| d.0))
                    .unwrap_or(0);
                (Some(key.clone()), dur)
            }
            None => match lock(&self.queue).current() {
                Some(entry) => (
                    Some(entry.track.key.clone()),
                    entry.track.duration.map_or(0, |d| d.0),
                ),
                None => (None, 0),
            },
        };
        let local = lock(&self.local_track).is_some();
        let page = track_key.as_ref().and_then(|key| self.active_page(key));
        let stopped_duration = match &*state {
            PlayerState::Stopped { duration_ms, .. } if *duration_ms > 0 => Some(*duration_ms),
            _ => None,
        };
        let duration = self.playback_duration_with(
            stopped_duration,
            track_duration,
            page.as_ref(),
            local,
        );
        // 分片标记的总时长可能比最后一帧稍晚，右端保留一秒交给解码器自然播完。
        let target = if local && duration > 0 {
            position_ms.min(duration - 1)
        } else if duration > 1000 {
            position_ms.min(duration - 1000)
        } else if duration > 0 {
            0
        } else {
            position_ms
        };
        if let PlayerState::Stopped { track, .. } = &*state {
            let key = track.clone();
            *lock(&self.stopped_resume) = Some((key.clone(), target));
            drop(state);
            let page_meta = page.as_ref().map(|p| (p.no, p.duration_ms));
            if let Err(error) = self.library.set_history_position(key.as_opaque(), target, page_meta) {
                log_db_error("set_history_position", &error);
            }
            self.persist_queue();
            return Ok(None);
        }
        if !local && matches!(*state, PlayerState::Idle | PlayerState::Loading { .. }) {
            drop(state);
            if let Some(key) = track_key {
                *lock(&self.pending_resume) = Some((key, target));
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
            let engine = Arc::clone(self);
            return tokio::task::spawn_blocking(move || engine.start_local(&key, false))
                .await
                .map_err(|error| WireError::internal(format!("重播本地音轨中断：{error}")))?;
        }
        let track = self.snapshot().track;
        let Some(track) = track else { return Ok(self.snapshot()) };
        *lock(&self.pending_resume) = None;
        let snapshot = self.start_playback(&track, None, None, false).await?;
        let library = Arc::clone(&self.library);
        let key_str = track.key.as_opaque().to_owned();
        let page_meta = self.active_page(&track.key).map(|p| (p.no, p.duration_ms));
        let _ = tokio::task::spawn_blocking(move || {
            if let Err(error) = library.set_history_position(&key_str, 0, page_meta) {
                log_db_error("set_history_position", &error);
            }
        })
        .await;
        Ok(snapshot)
    }

    pub fn set_volume(&self, volume: f32) -> PlayerSnapshot {
        if volume.is_finite() {
            self.update_output_volume(|output| output.level = volume.clamp(0.0, 1.0));
        }
        self.snapshot()
    }

    fn update_output_volume(&self, change: impl FnOnce(&mut PlaybackVolume)) {
        let mut output = lock(&self.volume);
        change(&mut output);
        lock(&self.player).set_volume(output.level * output.sleep_gain);
    }

    /// 设置播放倍速 0.5..=2.0。
    pub fn set_speed(&self, speed: f32) -> Result<PlayerSnapshot, WireError> {
        if !speed.is_finite() {
            return Err(WireError::input("speed", "播放倍速无效"));
        }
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
        if !speed.is_finite() {
            return Err(WireError::input("speed", "默认倍速无效"));
        }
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
        if let Err(error) = self.library.set_setting("player_repeat", normalized) {
            log_db_error("set_setting(player_repeat)", &error);
        }
        self.snapshot()
    }

    pub fn set_shuffle(&self, on: bool) -> PlayerSnapshot {
        *lock(&self.shuffle_pref) = on;
        lock(&self.queue).set_shuffle(on);
        if let Err(error) = self.library.set_setting("player_shuffle", if on { "1" } else { "0" }) {
            log_db_error("set_setting(player_shuffle)", &error);
        }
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
                let (duration_ms, position_ms, speed) = self.sleep_timer_progress();
                if duration_ms == 0 {
                    FADE_MS
                } else {
                    let speed = if speed.is_finite() && speed > 0.0 {
                        speed.clamp(0.5, 2.0)
                    } else {
                        1.0
                    };
                    duration_ms.saturating_sub(position_ms) as f32 / speed
                }
            }
            None => FADE_MS,
        };
        let gain = if remaining_ms.is_finite() {
            (remaining_ms / FADE_MS).clamp(0.0, 1.0)
        } else {
            1.0
        };
        if timer.is_none() && (gain - 1.0).abs() < f32::EPSILON && (lock(&self.volume).sleep_gain - 1.0).abs() < f32::EPSILON {
            return;
        }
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

    fn sleep_timer_progress(&self) -> (u64, u64, f32) {
        let speed = lock(&self.audio_profiles).current().speed;
        let (state_key, is_stopped, stopped_duration) = {
            let state = lock(&self.state);
            let stopped_duration = match &*state {
                PlayerState::Stopped { duration_ms, .. } if *duration_ms > 0 => Some(*duration_ms),
                _ => None,
            };
            (state.track().cloned(), stopped_duration.is_some() || matches!(*state, PlayerState::Stopped { .. }), stopped_duration)
        };
        let is_state_track = state_key.is_some();
        let key = state_key
            .or_else(|| lock(&self.queue).current().map(|entry| entry.track.key.clone()));
        let local = key.as_ref().is_some_and(|k| self.is_local_track(k));
        let position_ms = key.as_ref().map_or(0, |k| {
            self.position_for_flags(k, is_stopped && is_state_track, is_state_track, local)
        });
        let duration_ms = stopped_duration
            .unwrap_or_else(|| self.track_duration_hint(key.as_ref(), local));
        (duration_ms, position_ms, speed)
    }

    fn track_duration_hint(&self, key: Option<&TrackKey>, local: bool) -> u64 {
        if local {
            let decoded = lock(&self.player).duration_ms();
            if decoded > 0 {
                return decoded;
            }
        }
        let Some(key) = key else { return 0 };
        if let Some(duration) = self
            .active_page(key)
            .map(|p| p.duration_ms)
            .filter(|d| *d > 0)
        {
            return duration;
        }
        lock(&self.known)
            .get(key.as_opaque())
            .and_then(|t| t.duration.map(|d| d.0))
            .or_else(|| {
                lock(&self.queue)
                    .current()
                    .filter(|e| &e.track.key == key)
                    .and_then(|e| e.track.duration.map(|d| d.0))
            })
            .unwrap_or(0)
    }

    pub fn snapshot(&self) -> PlayerSnapshot {
        let profile = lock(&self.audio_profiles).current();
        let (phase, state_key, stopped_duration, is_stopped, prepared_quality) = {
            let state = lock(&self.state);
            let stopped_duration = match &*state {
                PlayerState::Stopped { duration_ms, .. } if *duration_ms > 0 => Some(*duration_ms),
                _ => None,
            };
            let is_stopped = matches!(&*state, PlayerState::Stopped { .. });
            let quality = state.prepared().map(|p| p.quality.kbps());
            (
                state.phase(),
                state.track().cloned(),
                stopped_duration,
                is_stopped,
                quality,
            )
        };
        let is_state_track = state_key.is_some();
        let (mut track, shuffle) = match &state_key {
            Some(key) => {
                let track = lock(&self.known).get(key.as_opaque()).cloned();
                let q = lock(&self.queue);
                let shuffle = if q.is_empty() {
                    *lock(&self.shuffle_pref)
                } else {
                    q.shuffle()
                };
                (track, shuffle)
            }
            None => {
                let q = lock(&self.queue);
                let track = q.current().map(|entry| entry.track.clone());
                let shuffle = if q.is_empty() {
                    *lock(&self.shuffle_pref)
                } else {
                    q.shuffle()
                };
                (track, shuffle)
            }
        };
        let local_key = lock(&self.local_track).clone();
        let local = local_key.is_some();
        let position_ms = track.as_ref().map_or(0, |t| {
            let is_local_for_key = local_key.as_ref() == Some(&t.key);
            self.position_for_flags(&t.key, is_stopped && is_state_track, is_state_track, is_local_for_key)
        });
        let page = track.as_ref().and_then(|t| self.active_page(&t.key));
        let track_duration = track.as_ref().and_then(|t| t.duration.map(|d| d.0)).unwrap_or(0);
        let duration_ms = self.playback_duration_with(stopped_duration, track_duration, page.as_ref(), local);
        let quality = prepared_quality.filter(|_| !local);
        if local {
            if let Some(track) = track.as_mut() {
                track.cover = None;
            }
        }
        PlayerSnapshot {
            page,
            phase: phase.to_string(),
            duration_ms,
            track,
            local,
            position_ms,
            volume: lock(&self.volume).level,
            speed: profile.speed,
            normalize: profile.normalize,
            voice: profile.voice,
            repeat: lock(&self.repeat).clone(),
            shuffle,
            quality_kbps: quality,
            mode: *lock(&self.mode),
            sleep: *lock(&self.sleep),
        }
    }

    fn playback_duration_with(
        &self,
        stopped_duration: Option<u64>,
        track_duration: u64,
        page: Option<&PageRef>,
        local: bool,
    ) -> u64 {
        if let Some(duration_ms) = stopped_duration {
            return duration_ms;
        }
        if local {
            let decoded_duration = lock(&self.player).duration_ms();
            if decoded_duration > 0 {
                return decoded_duration;
            }
        }
        page.map(|p| p.duration_ms)
            .filter(|d| *d > 0)
            .unwrap_or(track_duration)
    }

    fn active_page(&self, key: &TrackKey) -> Option<PageRef> {
        lock(&self.page)
            .as_ref()
            .filter(|(k, _)| k == key)
            .map(|(_, page)| page.clone())
    }

    fn position_for_flags(
        &self,
        key: &TrackKey,
        is_stopped_for_key: bool,
        is_state_track: bool,
        is_local_for_key: bool,
    ) -> u64 {
        if is_stopped_for_key {
            return self.stopped_resume_for(key).unwrap_or(0);
        }
        if let Some(at) = self.pending_resume_for(key).filter(|_| !is_local_for_key) {
            at
        } else if is_state_track {
            lock(&self.player).clock().position_ms()
        } else {
            0
        }
    }

    /// 把当前队列写成一行 JSON。队列是上下文，重启要能接上。
    /// 播放中每 5 秒把进度写一次。放退出事件里存是不够的——窗口被强杀就没有退出事件。
    fn start_progress_persist(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let mut stop_rx = self.stop_tx.subscribe();
        self.spawn_bg(async move {
            loop {
                if sleep_until_stopped(&mut stop_rx, std::time::Duration::from_secs(5)).await {
                    break;
                }
                let Some(engine) = weak.upgrade() else {
                    break;
                };
                if engine.stopped.load(Ordering::Acquire) {
                    break;
                }
                if matches!(*lock(&engine.state), PlayerState::Playing { .. }) {
                    let _ = tokio::task::spawn_blocking(move || engine.persist_queue()).await;
                }
            }
        });
    }

    /// 播放中每 20 秒向 B 站上报一次观看进度。
    ///
    /// 只有位置变了才报，避免暂停时反复发同样的数。未登录时直接跳过：
    /// 这不是核心功能，失败也不该影响本地播放。
    fn start_progress_report(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let mut stop_rx = self.stop_tx.subscribe();
        self.spawn_bg(async move {
            let mut last = None;
            loop {
                if sleep_until_stopped(&mut stop_rx, std::time::Duration::from_secs(20)).await {
                    break;
                }
                let Some(engine) = weak.upgrade() else {
                    break;
                };
                if engine.stopped.load(Ordering::Acquire) {
                    break;
                }
                let report = engine.report_playback_progress(&mut last);
                let result = tokio::select! {
                    biased;
                    _ = stop_rx.wait_for(|&stopped| stopped) => break,
                    res = report => res,
                };
                if result.is_err() && std::env::var_os("BILIMUSIC_AUDIO_TRACE").is_some() {
                    eprintln!("[progress] 上报失败（不影响播放）");
                }
            }
        });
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
                seconds: self.position_for_flags(track, false, true, false) / 1000,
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
        let mut stop_rx = self.stop_tx.subscribe();
        self.spawn_bg(async move {
            loop {
                if sleep_until_stopped(&mut stop_rx, std::time::Duration::from_secs(10)).await {
                    break;
                }
                let Some(engine) = weak.upgrade() else {
                    break;
                };
                if engine.stopped.load(Ordering::Acquire) {
                    break;
                }
                let _ = tokio::task::spawn_blocking(move || engine.persist_cookies(true)).await;
            }
        });
    }

    /// 一首放完自动下一首。
    ///
    /// 解码器到 EOF 时只把时钟停了，上层状态仍停在 playing：位置定在末尾、
    /// 也不切歌。一个音乐播放器不能这样，所以这里补一个结束看门狗。
    fn start_track_end_watch(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        let mut stop_rx = self.stop_tx.subscribe();
        self.spawn_bg(async move {
            // 卡住的计数：连续几次发现「在播但时钟停了」才动手，避免误判
            let mut stalled = 0u32;
            let mut stalled_token: Option<LoadToken> = None;
            // 每 5 秒把当前位置写回历史，卡片上的进度条才不会永远停在起点。
            let mut ticks = 0u32;
            loop {
                if sleep_until_stopped(&mut stop_rx, std::time::Duration::from_millis(400)).await {
                    break;
                }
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
                    if matches!(
                        *lock(&engine.state),
                        PlayerState::Playing { .. } | PlayerState::Paused { .. }
                    ) && lock(&engine.last_transport_at).elapsed()
                        >= std::time::Duration::from_secs(5)
                    {
                        let persist_engine = Arc::clone(&engine);
                        let _ = tokio::task::spawn_blocking(move || {
                            persist_engine.persist_history_progress()
                        })
                        .await;
                    }
                }
                if matches!(*lock(&engine.state), PlayerState::Loading { .. }) {
                    let promote_engine = Arc::clone(&engine);
                    let promoted = tokio::task::spawn_blocking(move || {
                        promote_engine.promote_loading()
                    })
                    .await
                    .unwrap_or(false);
                    if promoted {
                        continue;
                    }
                }
                if engine.reached_track_end() {
                    let finish = engine.finish_track();
                    tokio::select! {
                        biased;
                        _ = stop_rx.wait_for(|&stopped| stopped) => break,
                        _ = finish => {}
                    }
                    stalled = 0;
                    stalled_token = None;
                    continue;
                }
                // 没到末尾却停了，说明是卡住（网络断、解码出错）。
                // 从当前位置原地续播，而不是当成播完跳下一首。
                let Some(token) = engine
                    .stalled_midway()
                    .filter(|_| lock(&engine.local_track).is_none())
                else {
                    stalled = 0;
                    stalled_token = None;
                    continue;
                };
                if lock(&engine.last_transport_at).elapsed() < std::time::Duration::from_secs(5) {
                    stalled = 0;
                    stalled_token = None;
                    continue;
                }
                if stalled_token != Some(token) {
                    stalled_token = Some(token);
                    stalled = 1;
                    continue;
                }
                stalled += 1;
                if stalled < 3 {
                    continue;
                }
                stalled = 0;
                stalled_token = None;
                let recover = engine.refresh_online_audio(engine.snapshot(), Some(token));
                tokio::select! {
                    biased;
                    _ = stop_rx.wait_for(|&stopped| stopped) => break,
                    _ = recover => {}
                }
            }
        });
    }

    async fn refresh_online_audio(
        self: &Arc<Self>,
        snapshot: PlayerSnapshot,
        expected_playing: Option<LoadToken>,
    ) -> Result<PlayerSnapshot, WireError> {
        let Some(track) = snapshot.track else {
            return Ok(self.snapshot());
        };
        let line = if snapshot.mode == crate::wire::PlayMode::Watch {
            self.watch_gate.backup_line(&track.key)
        } else {
            None
        };
        let next = if let Some(expected_token) = expected_playing {
            let Some(token) =
                self.try_begin_online_recovery(&track, snapshot.position_ms, expected_token)
            else {
                return Ok(self.snapshot());
            };
            if let Some(page) = &snapshot.page {
                self.discard_preloaded_page(&track.key, page.cid);
            }
            let result = self
                .fetch_and_load(&track.key, token, None, line.unwrap_or(false))
                .await;
            self.finish_playback(
                &track,
                token,
                line.map(|_| Millis(snapshot.duration_ms)),
                None,
                result,
                true,
            )?
        } else {
            if let Some(page) = &snapshot.page {
                self.discard_preloaded_page(&track.key, page.cid);
            }
            *lock(&self.pending_resume) = Some((track.key.clone(), snapshot.position_ms));
            self.start_playback(
                &track,
                line.map(|_| Millis(snapshot.duration_ms)),
                None,
                line.unwrap_or(false),
            )
            .await?
        };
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
        let track_key = {
            let state = lock(&self.state);
            match &*state {
                PlayerState::Playing { track, .. } | PlayerState::Paused { track, .. } => {
                    track.clone()
                }
                _ => return,
            }
        };
        let is_local = self.is_local_track(&track_key);
        let position_ms = self.position_for_flags(&track_key, false, true, is_local);
        let page = self.active_page(&track_key).map(|p| (p.no, p.duration_ms));
        if let Err(error) = self
            .library
            .set_history_position(track_key.as_opaque(), position_ms, page)
        {
            log_db_error("set_history_position", &error);
        }
    }

    fn persist_history_snapshot(&self, snapshot: &PlayerSnapshot) {
        if !matches!(snapshot.phase.as_str(), "playing" | "paused") {
            return;
        }
        if let Some(track) = &snapshot.track {
            let page = snapshot.page.as_ref().map(|p| (p.no, p.duration_ms));
            if let Err(error) =
                self.library
                    .set_history_position(track.key.as_opaque(), snapshot.position_ms, page)
            {
                log_db_error("set_history_position", &error);
            }
        }
    }

    async fn finish_track(self: &Arc<Self>) {
        let snapshot = self.snapshot();
        let finish_watch = if snapshot.mode == crate::wire::PlayMode::Watch {
            snapshot
                .track
                .as_ref()
                .zip(snapshot.page.as_ref())
                .map(|(track, page)| (track.key.as_opaque().to_owned(), page.no))
        } else {
            None
        };
        let engine = Arc::clone(self);
        let _ = tokio::task::spawn_blocking(move || {
            engine.persist_history_progress();
            if let Some((key, page_no)) = finish_watch {
                if let Err(error) = engine.library.finish_watch_part(&key, page_no) {
                    log_db_error("finish_watch_part", &error);
                }
            }
        })
        .await;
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
            if repeat_one {
                let engine = Arc::clone(self);
                let key = key.clone();
                let restarted = tokio::task::spawn_blocking(move || engine.start_local(&key, false))
                    .await
                    .ok()
                    .is_some_and(|res| res.is_ok());
                if restarted {
                    return;
                }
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
        } else if repeat_one && local.is_none() {
            let before_token = lock(&self.state).token();
            let current = lock(&self.queue).current().map(|e| e.track.key.clone());
            match current {
                Some(key) => {
                    if let Err(error) = self.play_key(&key).await {
                        let still_same = {
                            let mut st = lock(&self.state);
                            if st.token() == before_token {
                                *st = std::mem::replace(&mut *st, PlayerState::Idle).ended();
                                true
                            } else {
                                false
                            }
                        };
                        if still_same {
                            self.emit(AppEvent::Notice {
                                error,
                                op: "重播当前曲目".into(),
                            });
                            self.emit_state();
                        }
                    }
                }
                None => {
                    lock(&self.player).pause();
                    let mut st = lock(&self.state);
                    *st = std::mem::replace(&mut *st, PlayerState::Idle).ended();
                    drop(st);
                    self.emit(AppEvent::Stopped);
                }
            }
        } else {
            let before_token = lock(&self.state).token();
            if let Err(error) = self.next().await {
                let still_same = {
                    let mut st = lock(&self.state);
                    if st.token() == before_token {
                        *st = std::mem::replace(&mut *st, PlayerState::Idle).ended();
                        true
                    } else {
                        false
                    }
                };
                if still_same {
                    self.emit(AppEvent::Notice {
                        error,
                        op: "播放下一首".into(),
                    });
                    self.emit_state();
                }
            }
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
                let mut st = lock(&self.state);
                if st.token() != Some(token) {
                    return false;
                }
                {
                    let mut pending = lock(&self.pending_prepared);
                    if pending.as_ref().is_some_and(|(pending_token, _)| *pending_token == token) {
                        *pending = None;
                    }
                }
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

    fn start_paused_state(&self, state: &mut PlayerState, token: LoadToken, prepared: Prepared) {
        *state = std::mem::replace(state, PlayerState::Idle).stream_ready(token, prepared).pause();
    }

    #[cfg(test)]
    fn start_paused(
        &self, state: &mut PlayerState, key: &TrackKey, token: LoadToken, prepared: Prepared, at: u64,
    ) {
        *state = std::mem::replace(state, PlayerState::Idle).stream_ready(token, prepared).pause();
        self.record_history_start(key, at);
    }

    fn record_history_start(&self, key: &TrackKey, at: u64) {
        let page = self.active_page(key).map(|p| (p.no, p.duration_ms));
        self.record_history_start_with_page(key, at, page);
    }

    fn record_history_start_with_page(&self, key: &TrackKey, at: u64, page: Option<(u32, u64)>) {
        let Ok(track) = self.track_of(key) else { return };
        let id = match self.library.upsert_track(&track) {
            Ok(id) => id,
            Err(error) => {
                log_db_error("upsert_track", &error);
                return;
            }
        };
        if let Err(error) = self.library.push_history(id, at, page) {
            log_db_error("push_history", &error);
        }
    }

    /// 状态说在播、时钟却停了，而且离末尾还远——这是卡住，不是播完。
    fn stalled_midway(&self) -> Option<LoadToken> {
        let state = lock(&self.state);
        let PlayerState::Playing { token, .. } = *state else {
            return None;
        };
        let player = lock(&self.player);
        // 时钟还在走就不是卡住；自然播完也不算卡住（那条走 reached_track_end）
        (!player.clock().is_playing() && !player.peek_ended()).then_some(token)
    }

    /// 播放历史，最近的在前。
    pub fn history(&self, limit: u32) -> Result<Vec<Track>, WireError> {
        let tracks = self.library.history(limit)?;
        self.remember_persisted_many(&tracks);
        Ok(tracks)
    }

    pub fn database_backup(&self) -> Option<&Path> {
        self.database_backup.as_deref()
    }

    /// 将当前曲库一致性备份到 `dir/backup-YYYYMMDD-HHMMSS[-N].sqlite`，仅返回安全文件名。
    pub fn export_library_backup(&self, dir: &Path) -> Result<String, WireError> {
        let stem = backup_stem_at(std::time::SystemTime::now());
        for attempt in 1..=1000u32 {
            let filename = if attempt == 1 {
                format!("{stem}.sqlite")
            } else {
                format!("{stem}-{attempt}.sqlite")
            };
            let target = dir.join(&filename);
            match self.library.backup_to(&target) {
                Ok(()) => return Ok(filename),
                Err(bilimusic_store::StoreError::Io(err))
                    if err.kind() == std::io::ErrorKind::AlreadyExists =>
                {
                    continue;
                }
                Err(err) => return Err(err.into()),
            }
        }
        Err(WireError::internal("同名备份文件过多，请先清理目录"))
    }

    pub fn watch_progress(&self, keys: &[String]) -> Result<HashMap<String, WatchProgress>, WireError> {
        Ok(self.library.watch_progress(keys)?)
    }

    pub fn import_watch_progress(&self, legacy: HashMap<String, WatchProgress>) -> Result<(), WireError> {
        Ok(self.library.import_watch_progress(&legacy)?)
    }

    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::Acquire)
    }

    pub fn shutdown(&self) {
        self.stop_background_tasks();
        self.persist_history_progress();
        self.persist_queue();
        self.persist_cookies(true);
        lock(&self.player).stop();
        self.download_jobs.shutdown();
        if let Err(error) = self.library.checkpoint_wal() {
            log_db_error("checkpoint_wal", &error);
        }
    }

    /// 删掉某首歌的历史。
    pub fn history_delete(&self, key: &str) -> Result<(), WireError> {
        let _guard = lock(&self.history_gate);
        self.history_seq.fetch_add(1, Ordering::AcqRel);
        self.library.delete_history(key)?;
        self.emit(AppEvent::LibraryChanged);
        Ok(())
    }

    /// 清空历史。
    pub fn history_clear(&self) -> Result<(), WireError> {
        let _guard = lock(&self.history_gate);
        self.history_seq.fetch_add(1, Ordering::AcqRel);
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
        let available: HashSet<String> = lock(&self.downloads)
            .iter()
            .filter(|entry| entry.state == "done")
            .map(|entry| entry.key.clone())
            .collect();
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

    #[cfg(test)]
    fn mark_search_cloud_changed(&self) {
        if let Some(mid) = self.source.local_account_mid() {
            if let Err(error) = self
                .library
                .set_setting(&format!("local_search_dirty_{mid}"), "1")
            {
                log_db_error("set_setting(local_search_dirty)", &error);
            }
        }
    }

    pub(super) async fn mark_search_cloud_changed_async(&self) {
        let Some(mid) = self.source.local_account_mid() else {
            return;
        };
        let library = Arc::clone(&self.library);
        let _ = tokio::task::spawn_blocking(move || {
            if let Err(error) = library.set_setting(&format!("local_search_dirty_{mid}"), "1") {
                log_db_error("set_setting(local_search_dirty)", &error);
            }
        })
        .await;
    }

    /// 带播放时间的历史，用于按日期分组。
    pub fn history_with_time(
        &self,
        limit: u32,
        before: Option<(i64, i64)>,
    ) -> Result<Vec<HistoryEntry>, WireError> {
        let entries = self.library.history_with_time(limit, before)?;
        self.remember_batch(entries.iter().map(|entry| &entry.track), false);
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
        self.remember_persisted_many(&tracks);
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
        self.remember_many(&tracks);
        Ok(tracks)
    }

    /// 分区最新投稿。发现页的分区范围只换内容，不换页面。
    pub async fn region_new(&self, rid: u32, page: u32) -> Result<Vec<Track>, WireError> {
        let tracks = self.source.region_new(rid, page).await?;
        self.remember_many(&tracks);
        Ok(tracks)
    }

    pub async fn discovery_regions(&self) -> Result<Vec<crate::wire::DiscoveryRegion>, WireError> {
        Ok(self.source.discovery_regions().await?)
    }

    pub async fn discovery_region_feed(&self, rid: u32, page: u32) -> Result<Vec<Track>, WireError> {
        let tracks = self.source.discovery_region_feed(rid, page).await?;
        self.remember_many(&tracks);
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
        self.remember_many(&tracks);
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
        self.remember_many(&page.tracks);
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
        self.remember_batch(items.iter().map(|item| &item.track), true);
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

    pub async fn lyrics_get(self: &Arc<Self>, key: &TrackKey) -> Result<LyricDoc, WireError> {
        let track = self.track_of(key)?;
        if self.is_local_track(key) {
            let download_path = self.download_path(key.as_opaque());
            let downloads_dir = self.downloads_dir.clone();
            let doc = tokio::task::spawn_blocking(move || {
                lyrics::from_local_in(&track, download_path.as_deref().map(Path::new), &downloads_dir)
            })
            .await
            .ok()
            .flatten()
            .unwrap_or_else(LyricDoc::empty);
            return Ok(doc);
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
            let page_no = page.as_ref().map(|page| page.no);
            if let Some(page) = page {
                if page.duration_ms > 0 {
                    track.duration = Some(Millis(page.duration_ms));
                }
                if track.pages.unwrap_or(1) > 1 && !page.title.is_empty() {
                    track.title = page.title;
                }
            }
            task.result = Some(task.engine.find_lyrics(&task.recording, &track, page_no).await);
        })
    }

    async fn find_lyrics(
        &self,
        recording: &Recording,
        track: &Track,
        page_no: Option<u32>,
    ) -> (LyricDoc, bool) {
        let download_key = match page_no {
            Some(no) if no > 1 => format!("{}_p{no}", recording.0.as_opaque()),
            _ => recording.0.as_opaque().to_string(),
        };
        let download_path = self.download_path(&download_key);
        let local_track = track.clone();
        let downloads_dir = self.downloads_dir.clone();
        let local_doc = tokio::task::spawn_blocking(move || {
            lyrics::from_local_in(
                &local_track,
                download_path.as_deref().map(Path::new),
                &downloads_dir,
            )
        })
        .await
        .ok()
        .flatten();
        match local_doc {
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
    pub async fn refresh_session(self: &Arc<Self>) -> Result<AuthSnapshot, WireError> {
        let engine = Arc::clone(self);
        self.source
            .refresh_session_and_save(move |pending| async move {
                tokio::task::spawn_blocking(move || {
                    let _guard = lock(&engine.cookie_file_gate);
                    engine
                        .source
                        .commit_rotated_session(pending, |session| {
                            write_cookies_to(&engine.cookie_file, session)
                        })
                })
                .await
                .unwrap_or(false)
            })
            .await?;
        let auth = self.auth();
        self.emit(AppEvent::AuthChanged { auth: auth.clone() });
        Ok(auth)
    }

    /// 把当前 cookie 写进应用数据目录。含登录令牌，只存本机。
    fn persist_cookies(&self, dirty_only: bool) {
        let _guard = lock(&self.cookie_file_gate);
        if let Err(error) = self.source.save_session(dirty_only, |session| self.write_cookies(session)) {
            eprintln!("保存登录状态失败：{error}");
        }
    }

    fn write_cookies(&self, session: &SessionCookies) -> std::io::Result<()> {
        write_cookies_to(&self.cookie_file, session)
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

    pub async fn related(&self, key: &TrackKey) -> Result<Vec<Track>, WireError> {
        if self.is_local_track(key) {
            return Ok(Vec::new());
        }
        let tracks = self.source.related(key).await?;
        self.remember_many(&tracks);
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

    #[cfg(test)]
    fn finish_auth_poll(
        &self,
        epoch: u64,
        status: bilimusic_bili::auth::QrStatus,
    ) -> (String, AuthSnapshot) {
        use bilimusic_bili::auth::QrStatus;
        let label = match status {
            QrStatus::Waiting => "waiting",
            QrStatus::Scanned => "scanned",
            QrStatus::Confirmed => {
                let resolved = commit_auth_poll_confirmed(
                    &self.source,
                    &self.cookie_file,
                    &self.cookie_file_gate,
                    &self.auth_epoch,
                    &self.last_logout_epoch,
                    epoch,
                );
                let auth = self.auth();
                self.emit(AppEvent::AuthChanged { auth: auth.clone() });
                return (resolved.to_string(), auth);
            }
            QrStatus::Expired => "expired",
        };
        (label.to_string(), self.auth())
    }

    pub async fn auth_poll(&self, key: &str) -> Result<(String, AuthSnapshot), WireError> {
        use bilimusic_bili::auth::QrStatus;
        let epoch = self.auth_epoch.load(Ordering::Acquire);
        let status = self.source.poll_qr(key).await?;
        if status == QrStatus::Confirmed {
            let source = Arc::clone(&self.source);
            let cookie_file = self.cookie_file.clone();
            let cookie_file_gate = Arc::clone(&self.cookie_file_gate);
            let auth_epoch = Arc::clone(&self.auth_epoch);
            let last_logout_epoch = Arc::clone(&self.last_logout_epoch);
            let label = tokio::task::spawn_blocking(move || {
                commit_auth_poll_confirmed(
                    &source,
                    &cookie_file,
                    &cookie_file_gate,
                    &auth_epoch,
                    &last_logout_epoch,
                    epoch,
                )
            })
            .await
            .map_err(|error| WireError::internal(format!("保存登录状态任务中断：{error}")))?;
            let auth = self.auth();
            self.emit(AppEvent::AuthChanged { auth: auth.clone() });
            return Ok((label.to_string(), auth));
        }
        let label = match status {
            QrStatus::Waiting => "waiting",
            QrStatus::Scanned => "scanned",
            QrStatus::Confirmed => "confirmed",
            QrStatus::Expired => "expired",
        };
        Ok((label.to_string(), self.auth()))
    }

    pub async fn auth_logout(self: &Arc<Self>) -> AuthSnapshot {
        {
            let mut slot = lock(&self.preloaded_page);
            self.auth_epoch.fetch_add(1, Ordering::AcqRel);
            *slot = None;
        }
        let engine = Arc::clone(self);
        let _ = tokio::task::spawn_blocking(move || {
            let _guard = lock(&engine.cookie_file_gate);
            engine.source.clear_cookies_sync();
            if let Err(error) = std::fs::remove_file(&engine.cookie_file) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    eprintln!("删除登录状态文件失败：{error}");
                }
            }
            let next_epoch = engine.auth_epoch.fetch_add(1, Ordering::AcqRel) + 1;
            engine
                .last_logout_epoch
                .store(next_epoch, Ordering::Release);
        })
        .await;
        {
            let mut slot = lock(&self.preloaded_page);
            *slot = None;
        }
        let auth = self.auth();
        self.emit(AppEvent::AuthChanged { auth: auth.clone() });
        auth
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
}

fn commit_auth_poll_confirmed(
    source: &Source,
    cookie_file: &Path,
    cookie_file_gate: &Mutex<()>,
    auth_epoch: &AtomicU64,
    last_logout_epoch: &AtomicU64,
    epoch: u64,
) -> &'static str {
    let _guard = lock(cookie_file_gate);
    let current = auth_epoch.load(Ordering::Acquire);
    if current != epoch {
        // 只有在最后一次变更仍是退出登录时才清内存凭据，避免误伤之后的新登录。
        if last_logout_epoch.load(Ordering::Acquire) == current {
            source.clear_cookies_sync();
        }
        return "expired";
    }
    if let Err(error) = source.save_session(false, |session| write_cookies_to(cookie_file, session))
    {
        eprintln!("保存登录状态失败：{error}");
    }
    auth_epoch.fetch_add(1, Ordering::AcqRel);
    "confirmed"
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

#[cfg(unix)]
fn is_shared_dir(dir: &Path) -> bool {
    let Ok(canonical) = std::fs::canonicalize(dir) else {
        return false;
    };
    if canonical == Path::new("/") || canonical == Path::new("/tmp") {
        return true;
    }
    if let Ok(temp_root) = std::fs::canonicalize(std::env::temp_dir()) {
        if canonical == temp_root {
            return true;
        }
    }
    false
}

fn write_cookies_to(cookie_file: &Path, session: &SessionCookies) -> std::io::Result<()> {
    let explicit_parent = cookie_file
        .parent()
        .filter(|path| !path.as_os_str().is_empty());
    let dir = explicit_parent.unwrap_or_else(|| Path::new("."));
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    if let Some(parent) = explicit_parent {
        use std::os::unix::fs::PermissionsExt;
        if !is_shared_dir(parent) {
            let mode = std::fs::metadata(parent)?.permissions().mode();
            if mode & 0o077 != 0 {
                std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))?;
            }
        }
    }
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    serde_json::to_writer(&mut file, session)?;
    file.as_file().sync_all()?;
    file.persist(cookie_file)?;
    Ok(())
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

    #[cfg(unix)]
    #[test]
    fn 保存登录文件收紧父目录为_0700_且文件为_0600() {
        use std::os::unix::fs::PermissionsExt;

        let root = tempfile::tempdir().unwrap();
        let profile = root.path().join("profile");
        std::fs::create_dir_all(&profile).unwrap();
        std::fs::set_permissions(&profile, std::fs::Permissions::from_mode(0o755)).unwrap();
        let cookie_file = profile.join("cookies.json");
        let session = SessionCookies {
            cookies: vec![("SESSDATA".into(), "secret".into())],
            refresh_token: None,
        };
        write_cookies_to(&cookie_file, &session).unwrap();
        assert_eq!(
            std::fs::metadata(&profile).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(
            std::fs::metadata(&cookie_file).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    #[test]
    fn known_cache_确定性淘汰并保留活跃与队列曲目() {
        let make = |id: &str| Track {
            key: TrackKey::from_provider(id),
            title: id.into(),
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
        };
        let mut cache = KnownCache::new(3);
        let pinned = HashSet::from(["BV1".to_owned()]);
        for id in ["BV1", "BV2", "BV3", "BV4"] {
            cache.insert_capped(id.into(), make(id), true, Some(&pinned));
        }
        assert_eq!(cache.len(), 3);
        assert!(cache.contains_key("BV1"), "活跃/队列曲目必须保留");
        assert!(!cache.contains_key("BV2"), "最老的非固定曲目应最先淘汰");
        assert!(cache.contains_key("BV3"));
        assert!(cache.contains_key("BV4"));

        // 命中 BV3 后应刷新其 LRU 顺序，下次淘汰应淘汰 BV4 而非 BV3。
        cache.touch("BV3");
        cache.insert_capped("BV5".into(), make("BV5"), true, Some(&pinned));
        assert_eq!(cache.len(), 3);
        assert!(cache.contains_key("BV1"));
        assert!(cache.contains_key("BV3"), "刚访问过的 BV3 不应先被淘汰");
        assert!(!cache.contains_key("BV4"), "更久未访问的 BV4 应先被淘汰");
        assert!(cache.contains_key("BV5"));
    }

    #[test]
    fn lyrics_cache_淘汰过期和最旧缓存但不丢弃进行中查询() {
        let rec = |id: &str| (TrackKey::from_provider(id), None);
        let cached = |expires_at| LyricLookup::Cached {
            doc: LyricDoc::empty(),
            expires_at,
        };
        let mut cache = LyricsCache::new(2);
        let (tx, _rx) = tokio::sync::oneshot::channel();
        cache.insert(rec("BVPENDING"), LyricLookup::Pending(vec![tx]));
        cache.insert(
            rec("BVEXPIRED"),
            cached(Some(
                std::time::Instant::now() - std::time::Duration::from_secs(1),
            )),
        );
        cache.insert(rec("BV1"), cached(None));
        cache.insert(rec("BV2"), cached(None));
        assert!(!cache.contains_key(&rec("BVEXPIRED")), "过期项应被清理");
        cache.insert(rec("BV3"), cached(None));
        assert!(cache.contains_key(&rec("BVPENDING")), "Pending 查询不能被淘汰");
        assert!(!cache.contains_key(&rec("BV1")), "最旧缓存应被淘汰");
        assert!(cache.contains_key(&rec("BV2")));
        assert!(cache.contains_key(&rec("BV3")));

        // 访问 BV2 后再插入 BV4，应淘汰更久未访问的 BV3。
        assert!(cache.get_mut(&rec("BV2")).is_some());
        cache.insert(rec("BV4"), cached(None));
        assert!(cache.contains_key(&rec("BVPENDING")));
        assert!(cache.contains_key(&rec("BV2")));
        assert!(!cache.contains_key(&rec("BV3")));
        assert!(cache.contains_key(&rec("BV4")));
    }

    #[tokio::test]
    async fn 并发退出登录会阻断飞行中的扫码确认写盘且不误伤后续新登录() {
        use bilimusic_bili::auth::QrStatus;

        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("library.sqlite");
        let cookie_file = dir.path().join("cookies.json");
        let engine = Engine::open_offline(&db, dir.path().to_owned()).unwrap();

        // 场景 A：旧 poll 开始 -> 退出登录 -> 旧 poll 返回 Confirmed，必须清内存且不落盘。
        let stale_epoch = engine.auth_epoch.load(Ordering::Acquire);
        let _ = engine.auth_logout().await;
        engine.source.import_session(SessionCookies {
            cookies: vec![("SESSDATA".into(), "stale".into())],
            refresh_token: Some("stale-rt".into()),
        });
        let (label, auth) = engine.finish_auth_poll(stale_epoch, QrStatus::Confirmed);
        assert_eq!(label, "expired");
        assert!(!auth.logged_in);
        assert!(!cookie_file.exists(), "过期扫码结果不得写回 cookies.json");
        assert!(engine.source.export_cookies().is_empty(), "过期扫码内存凭据应被清除");

        // 场景 B：登出后新登录成功 -> 更早的旧 poll 才返回 Confirmed，不得擦除新登录。
        let fresh_epoch = engine.auth_epoch.load(Ordering::Acquire);
        engine.source.import_session(SessionCookies {
            cookies: vec![("SESSDATA".into(), "fresh".into())],
            refresh_token: Some("fresh-rt".into()),
        });
        let (label_fresh, _) = engine.finish_auth_poll(fresh_epoch, QrStatus::Confirmed);
        assert_eq!(label_fresh, "confirmed");
        assert!(cookie_file.exists());
        let (label_stale, _) = engine.finish_auth_poll(stale_epoch, QrStatus::Confirmed);
        assert_eq!(label_stale, "expired");
        assert!(engine
            .source
            .export_cookies()
            .iter()
            .any(|(k, v)| k == "SESSDATA" && v == "fresh"));
        let saved = std::fs::read_to_string(&cookie_file).unwrap();
        assert!(saved.contains("fresh"), "旧 poll 不得覆盖新登录文件：{saved}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn auth_poll_确认登录时在阻塞池安全落盘() {
        let (source, _) = bilimusic_bili::Source::local_fixture(|path, _, _| {
            if path.starts_with("/x/passport-login/web/qrcode/poll?") {
                return (
                    200,
                    vec![
                        "Set-Cookie: SESSDATA=poll_sess_ok; Path=/",
                        "Set-Cookie: bili_jct=poll_csrf_ok; Path=/",
                    ],
                    serde_json::json!({
                        "code": 0,
                        "data": { "code": 0, "refresh_token": "poll_rt_ok" }
                    })
                    .to_string(),
                );
            }
            if path == "/x/web-interface/nav" {
                return (
                    200,
                    vec![],
                    serde_json::json!({
                        "code": 0,
                        "data": { "isLogin": true, "mid": 7788, "uname": "扫码用户" }
                    })
                    .to_string(),
                );
            }
            (200, vec![], serde_json::json!({"code": 0, "data": {"b_3": "fp"}}).to_string())
        })
        .await;

        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("library.sqlite");
        let cookie_file = dir.path().join("cookies.json");
        let engine = Engine::open_with_source(&db, source).unwrap();

        let (status, auth) = engine.auth_poll("qk_test_123").await.unwrap();
        assert_eq!(status, "confirmed");
        assert!(auth.logged_in);
        assert_eq!(auth.user.as_ref().map(|u| u.mid), Some(7788));
        let saved = std::fs::read_to_string(&cookie_file).unwrap();
        assert!(saved.contains("poll_sess_ok"));
        assert!(saved.contains("poll_rt_ok"));
        engine.shutdown();
    }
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

    #[tokio::test]
    async fn 封面缓存按完整地址哈希区分同名文件并命中本地缓存() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("library.sqlite");
        let cache_dir = dir.path().join("covers");
        let engine = Engine::open_offline(&db, dir.path().to_owned()).unwrap();

        let png_a: &[u8] = b"\x89PNG\r\n\x1a\nAAAA0001";
        let png_b: &[u8] = b"\x89PNG\r\n\x1a\nBBBB0002";
        let hits = Arc::new(AtomicUsize::new(0));
        let counter = hits.clone();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut stream = stream;
                let mut req = [0u8; 1024];
                let n = stream.read(&mut req).unwrap_or(0);
                let head = String::from_utf8_lossy(&req[..n]);
                counter.fetch_add(1, Ordering::SeqCst);
                let body = if head.contains("/a/cover.jpg") {
                    png_a
                } else {
                    png_b
                };
                let _ = write!(
                    stream,
                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(body);
            }
        });

        let url_a = format!("http://{addr}/a/cover.jpg");
        let url_b = format!("http://{addr}/b/cover.jpg");
        let path_a = engine.cache_cover(&url_a, &cache_dir).await.unwrap();
        let path_b = engine.cache_cover(&url_b, &cache_dir).await.unwrap();
        assert_ne!(path_a, path_b, "同名不同路径的封面必须落到不同缓存文件");
        assert_eq!(path_a.extension().and_then(|e| e.to_str()), Some("png"));
        assert_eq!(path_b.extension().and_then(|e| e.to_str()), Some("png"));
        assert_eq!(std::fs::read(&path_a).unwrap(), png_a);
        assert_eq!(std::fs::read(&path_b).unwrap(), png_b);
        assert_eq!(hits.load(Ordering::SeqCst), 2);

        let cached_a = engine.cache_cover(&url_a, &cache_dir).await.unwrap();
        assert_eq!(cached_a, path_a);
        assert_eq!(hits.load(Ordering::SeqCst), 2, "二次读取必须命中本地缓存");
    }

    #[test]
    fn finish_playback_仅在显式要求时发错误通知() {
        use super::{AppEvent, WireError};
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("library.sqlite");
        let engine = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
        let track = Track {
            key: TrackKey::from_provider("BV1notice"),
            title: "通知测试".into(),
            artist: "UP".into(),
            duration: Some(Millis(120_000)),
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
        let mut rx = engine.subscribe();

        let token_quiet = engine.begin_online_playback(&track);
        let err = engine
            .finish_playback(
                &track,
                token_quiet,
                None,
                None,
                Err(WireError::Retryable {
                    message: "error sending request for url (https://api.bilibili.com/test?w_rid=secret)".into(),
                    retry_after_ms: None,
                }),
                false,
            )
            .unwrap_err();
        assert_eq!(err.message(), "error sending request for url (https://api.bilibili.com/test?w_rid=secret)");
        assert_eq!(engine.snapshot().phase, "faulted");
        let mut saw_notice = false;
        while let Ok(ev) = rx.try_recv() {
            if matches!(ev, AppEvent::Notice { .. }) {
                saw_notice = true;
            }
        }
        assert!(!saw_notice, "返回给调用方的播放失败不应重复发射 Notice");

        let token_bg = engine.begin_online_playback(&track);
        let _ = engine.finish_playback(
            &track,
            token_bg,
            None,
            None,
            Err(WireError::Retryable {
                message: "network down".into(),
                retry_after_ms: None,
            }),
            true,
        );
        let mut bg_notices = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            if let AppEvent::Notice { op, .. } = ev {
                bg_notices.push(op);
            }
        }
        assert_eq!(bg_notices, vec!["播放".to_string()], "后台恢复失败必须发射 Notice");
    }

    #[test]
    fn shutdown_刷回并截断文件库_wal() {
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("library.sqlite");
        let wal = dir.path().join("library.sqlite-wal");
        let engine = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
        for i in 0..25 {
            engine
                .library
                .upsert_track(&Track {
                    key: TrackKey::from_provider(&format!("BV1wal{i}")),
                    title: format!("曲目 {i}"),
                    artist: "UP".into(),
                    duration: Some(Millis(100_000)),
                    cover: None,
                    accent: None,
                    views: None,
                    danmaku: None,
                    up_avatar: None,
                    up_mid: None,
                    tname: None,
                    typeid: None,
                    pages: Some(1),
                })
                .unwrap();
        }
        assert!(
            wal.exists() && std::fs::metadata(&wal).unwrap().len() > 0,
            "写入后 WAL 应包含待刷回数据"
        );
        engine.shutdown();
        assert!(engine.is_stopped());
        if wal.exists() {
            assert_eq!(
                std::fs::metadata(&wal).unwrap().len(),
                0,
                "Engine::shutdown 后 library.sqlite-wal 必须截断为 0 字节"
            );
        }
        drop(engine);
        let reopened = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
        let rows = reopened.library.page_tracks(None, 50).unwrap();
        assert_eq!(rows.len(), 25);
        reopened.shutdown();
    }

    #[test]
    fn backup_stem_formats_utc_and_export_returns_safe_unique_filename() {
        assert_eq!(
            super::backup_stem_at(std::time::UNIX_EPOCH),
            "backup-19700101-000000"
        );
        // 2024-02-29T23:59:59Z (闰日)
        assert_eq!(
            super::backup_stem_at(std::time::UNIX_EPOCH + std::time::Duration::from_secs(1_709_251_199)),
            "backup-20240229-235959"
        );

        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("library.sqlite");
        let export_dir = dir.path().join("exports");
        std::fs::create_dir_all(&export_dir).unwrap();
        let engine = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
        let first = engine.export_library_backup(&export_dir).unwrap();
        assert!(first.starts_with("backup-") && first.ends_with(".sqlite"), "实际: {first}");
        assert!(!first.contains('/') && !first.contains('\\'));
        assert!(export_dir.join(&first).is_file());
        // 即使同秒或已存在同名文件，也不会覆盖原文件。
        let first_bytes = std::fs::read(export_dir.join(&first)).unwrap();
        let second = engine.export_library_backup(&export_dir).unwrap();
        assert_ne!(second, first);
        assert!(export_dir.join(&second).is_file());
        assert_eq!(std::fs::read(export_dir.join(&first)).unwrap(), first_bytes);
        engine.shutdown();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn toggle_or_load_与_watch_gate_并发访问不构成_abba_死锁() {
        use crate::state::{Fault, LoadToken, PlayerState, Prepared};
        use crate::wire::PlayMode;
        use std::sync::Arc;

        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("library.sqlite");
        let engine = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
        let key = TrackKey::from_provider("BV1LOCKORDER");
        // 不把 key 写入 known/queue：这样 refresh_online_audio / failed 分支在验证完
        // state + watch_gate 锁序后立即返回，无需真实声卡与 400ms 网络限速闸门。
        *lock(&engine.mode) = PlayMode::Watch;

        // 1. 确定性 AB-BA 检验：持住 watch_gate.state 期间，toggle_or_load 在查询 watch_gate 前
        //    必须先释放 Engine.state，因此持有 watch_gate.state 的线程仍可无死锁获取 Engine.state。
        for faulted_case in [true, false] {
            let opening = engine
                .watch_gate
                .begin(key.as_opaque(), false, Some("s-order".into()));
            opening.commit(|| Ok(())).unwrap();
            if faulted_case {
                *lock(&engine.state) = PlayerState::Idle
                    .begin_load(LoadToken(1), key.clone())
                    .fail(Fault::Network("地址过期".into()));
            } else {
                *lock(&engine.state) = PlayerState::Paused {
                    token: LoadToken(2),
                    track: key.clone(),
                    prepared: Prepared {
                        quality: bilimusic_model::Quality::BEST,
                        duration: Millis(60_000),
                    },
                    since: Instant::now() - Duration::from_secs(31 * 60),
                };
            }

            let gate_guard = lock(&engine.watch_gate.state);
            let toggle_engine = Arc::clone(&engine);
            let toggle_task = tokio::spawn(async move { toggle_engine.toggle_or_load().await });
            // 让 toggle_or_load 推进到 watch_gate.is_key 处阻塞等待 gate_guard。
            std::thread::sleep(Duration::from_millis(50));
            // 若 toggle_or_load 仍持有 Engine.state，这里会确定性死锁。
            let state_guard = lock(&engine.state);
            assert!(
                matches!(
                    *state_guard,
                    PlayerState::Faulted { .. } | PlayerState::Paused { .. }
                ),
                "应能立即获取 Engine.state"
            );
            drop(state_guard);
            drop(gate_guard);
            let _ = tokio::time::timeout(Duration::from_secs(4), toggle_task)
                .await
                .expect("toggle_or_load 在释放 watch_gate 后不得卡死")
                .expect("toggle_or_load 任务不应 panic");
        }

        // 2. 并发压力检验：toggle_or_load 与 close_watch / stop / watch_gate.commit 并发交替执行。
        let stress_done = tokio::time::timeout(Duration::from_secs(5), async {
            let e1 = Arc::clone(&engine);
            let e2 = Arc::clone(&engine);
            let k1 = key.clone();
            let k2 = key.clone();
            let t1 = tokio::spawn(async move {
                for i in 0..200 {
                    *lock(&e1.mode) = PlayMode::Watch;
                    if i % 2 == 0 {
                        *lock(&e1.state) = PlayerState::Idle
                            .begin_load(LoadToken(9), k1.clone())
                            .fail(Fault::Network("expired".into()));
                    } else {
                        *lock(&e1.state) = PlayerState::Paused {
                            token: LoadToken(10),
                            track: k1.clone(),
                            prepared: Prepared {
                                quality: bilimusic_model::Quality::BEST,
                                duration: Millis(60_000),
                            },
                            since: Instant::now() - Duration::from_secs(31 * 60),
                        };
                    }
                    let _ = e1.toggle_or_load().await;
                }
            });
            let t2 = tokio::spawn(async move {
                for i in 0..200 {
                    let opening = e2
                        .watch_gate
                        .begin(k2.as_opaque(), false, Some(format!("s-{i}")));
                    let _ = opening.commit(|| Ok(()));
                    if i % 2 == 0 {
                        let _ = e2.close_watch(Some(&k2));
                    } else {
                        let _ = e2.stop();
                    }
                    tokio::task::yield_now().await;
                }
            });
            t1.await.unwrap();
            t2.await.unwrap();
        })
        .await;
        assert!(stress_done.is_ok(), "并发 toggle_or_load + watch_gate 压力测试不应死锁");
        engine.shutdown();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn 后台任务复用活跃_tokio_运行时并在_shutdown_与_drop_时立即取消不泄漏引擎() {
        use std::sync::Arc;

        // 场景 A：在活跃的多线程 Tokio 运行时内构建 Engine，复用当前运行时，shutdown 立即终止全部后台任务。
        let dir_a = tempfile::tempdir().unwrap();
        let db_a = dir_a.path().join("library.sqlite");
        let engine_a =
            Engine::new_with_source(&db_a, bilimusic_bili::Source::unreachable_fixture()).unwrap();
        assert!(
            lock(&engine_a.bg_runtime).is_none(),
            "存在活跃 Tokio 运行时时不应创建额外私有运行时"
        );
        assert!(
            !lock(&engine_a.bg_tasks).is_empty(),
            "后台循环任务应注册在 bg_tasks 中"
        );
        let weak_a = Arc::downgrade(&engine_a);
        let stop_rx_a = engine_a.stop_tx.subscribe();
        engine_a.shutdown();
        assert!(*stop_rx_a.borrow(), "shutdown 必须触发 stop_tx 取消信号");
        assert!(lock(&engine_a.bg_tasks).is_empty());
        drop(engine_a);
        tokio::time::timeout(Duration::from_secs(2), async {
            while weak_a.upgrade().is_some() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("shutdown 后后台任务不得持有或泄漏 Arc<Engine>");

        // 场景 B：未显式调用 shutdown，直接 drop(engine) 也必须触发取消且不泄漏 Arc<Engine>。
        let dir_b = tempfile::tempdir().unwrap();
        let db_b = dir_b.path().join("library.sqlite");
        let engine_b =
            Engine::new_with_source(&db_b, bilimusic_bili::Source::unreachable_fixture()).unwrap();
        let weak_b = Arc::downgrade(&engine_b);
        let mut stop_rx_b = engine_b.stop_tx.subscribe();
        // 等待后台会话刷新在不可达源上快速失败并释放临时强引用。
        tokio::time::timeout(Duration::from_secs(4), async {
            while Arc::strong_count(&engine_b) > 1 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("后台任务在空闲等待期只能持有 Weak<Engine>");
        drop(engine_b);
        let _ = stop_rx_b.changed().await;
        assert!(weak_b.upgrade().is_none(), "Drop 后 Engine 应立即释放");

        // 场景 C：旧格式队列补全使用活跃运行时，shutdown 时立即取消并清理 restoring 进度。
        let dir_c = tempfile::tempdir().unwrap();
        let db_c = dir_c.path().join("library.sqlite");
        bilimusic_store::Library::open(&db_c)
            .unwrap()
            .save_queue(r#"["BV1MISSING01","BV1MISSING02"]"#)
            .unwrap();
        let engine_c =
            Engine::new_with_source(&db_c, bilimusic_bili::Source::unreachable_fixture()).unwrap();
        assert!(lock(&engine_c.bg_runtime).is_none());
        engine_c.shutdown();
        let weak_c = Arc::downgrade(&engine_c);
        drop(engine_c);
        tokio::time::timeout(Duration::from_secs(2), async {
            while weak_c.upgrade().is_some() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("restore_queue 后台补全任务在 shutdown 后应退出");

        // 场景 D：在无 Tokio 上下文的同步线程创建的 Engine（持有后备多线程运行时），
        //        即使在 Tokio 异步任务里被 Drop 也绝不能因 Runtime::drop panic。
        let dir_d = tempfile::tempdir().unwrap();
        let db_d = dir_d.path().join("library.sqlite");
        let engine_d = std::thread::spawn(move || {
            Engine::new_with_source(&db_d, bilimusic_bili::Source::unreachable_fixture()).unwrap()
        })
        .join()
        .unwrap();
        assert!(
            lock(&engine_d.bg_runtime).is_some(),
            "无 Tokio 上下文时应回退到引擎自持的活跃多线程运行时"
        );
        engine_d.shutdown();
        drop(engine_d);
    }
}
