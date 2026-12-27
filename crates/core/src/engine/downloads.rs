//! 音频下载任务编排、落盘记录恢复与本地文件校验。

use std::collections::HashSet;
use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use bilimusic_audio::{probe_audio, AudioError, Media};
use bilimusic_model::{Track, TrackKey};
use bilimusic_store::StoredDownload;

use super::{download_space, lock, Engine};
use crate::wire::{AppEvent, DownloadView, WireError};

const LOCAL_AUDIO_DECODE_ERROR: &str = "本地音频无法解码，请重试下载";

impl Engine {
    pub(super) fn fail_local_download(&self, key: &TrackKey) -> WireError {
        let error = WireError::input("key", LOCAL_AUDIO_DECODE_ERROR);
        let event_view = {
            let mut downloads = lock(&self.downloads);
            downloads
                .iter_mut()
                .find(|view| view.key == key.as_opaque())
                .map(|view| {
                    view.state = "failed".into();
                    view.progress = 0.0;
                    view.error = Some(error.message().into());
                    if let Err(err) = self.library.update_download(
                        &view.key,
                        view.path.as_deref(),
                        &view.state,
                        view.error.as_deref(),
                    ) {
                        eprintln!("更新下载记录失败：{err}");
                    }
                    view.clone()
                })
        };
        if let Some(view) = event_view {
            self.emit(AppEvent::Download { view });
        }
        error
    }

    pub fn clean_download_staging(&self) {
        if let Err(error) = crate::download::clean_staging(&self.downloads_dir) {
            eprintln!("清理上次下载的暂存文件失败：{error}");
        }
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
            let Some(idx) = list.iter().position(|d| d.key == key) else {
                drop(list);
                return Ok(self.downloads());
            };
            if !matches!(list[idx].state.as_str(), "queued" | "running") {
                drop(list);
                return Ok(self.downloads());
            }
            let retry_path = self
                .library
                .downloads()?
                .into_iter()
                .find(|record| record.key.as_opaque() == key)
                .and_then(|record| sanitize_stored_path(record.path.as_deref(), &self.downloads_dir));
            if let Some(path) = retry_path {
                self.library
                    .update_download(key, Some(&path), "failed", Some("下载已取消"))?;
                let item = &mut list[idx];
                item.state = "failed".into();
                item.progress = 0.0;
                item.path = Some(path);
                item.error = Some("下载已取消".into());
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
        let mut unlinked_path: Option<String> = None;
        loop {
            let late_cancelled = {
                let mut list = lock(&self.downloads);
                if delete_file {
                    let in_memory_path = list
                        .iter()
                        .find(|d| d.key == key)
                        .and_then(|d| d.path.clone());
                    let current_path = match in_memory_path {
                        Some(path) => Some(path),
                        None => self
                            .library
                            .downloads()?
                            .into_iter()
                            .find(|record| record.key.as_opaque() == key)
                            .and_then(|record| record.path),
                    };
                    if current_path.is_some() && current_path != unlinked_path {
                        let cancelled = self.download_jobs.cancel_key_detached(key);
                        drop(list);
                        drop(cancelled);
                        if let Some(ref p) = current_path {
                            let candidate = Path::new(p);
                            match std::fs::symlink_metadata(candidate) {
                                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                                Err(e) => {
                                    return Err(WireError::internal(format!("删不掉文件：{e}")));
                                }
                                Ok(_) => {
                                    let Some(target) =
                                        contained_download_path(candidate, &self.downloads_dir)
                                    else {
                                        return Err(WireError::input(
                                            "path",
                                            "下载文件路径超出下载目录范围",
                                        ));
                                    };
                                    match std::fs::remove_file(&target) {
                                        Ok(()) => {}
                                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                                        Err(e) => {
                                            return Err(WireError::internal(format!(
                                                "删不掉文件：{e}"
                                            )));
                                        }
                                    }
                                }
                            }
                        }
                        unlinked_path = current_path;
                        continue;
                    }
                }
                self.library.delete_download(key)?;
                list.retain(|d| d.key != key);
                self.download_jobs.cancel_key_detached(key)
            };
            drop(late_cancelled);
            self.emit(AppEvent::DownloadsChanged);
            return Ok(self.downloads());
        }
    }

    pub fn download_path(&self, key: &str) -> Option<String> {
        lock(&self.downloads)
            .iter()
            .find(|download| download.key == key)
            .and_then(|download| sanitize_stored_path(download.path.as_deref(), &self.downloads_dir))
    }

    pub fn downloads(&self) -> Vec<DownloadView> {
        let mut views = lock(&self.downloads).clone();
        for view in &mut views {
            view.refresh_file_state_in(&self.downloads_dir);
        }
        views
    }

    /// 启动时把上次的下载记录装回来。文件已经不在的完成项标成 missing，
    /// 上次没跑完的任务标成 failed，两者都能从界面重新发起。
    pub(super) fn restore_downloads(&self) {
        self.restore_downloads_in(&self.downloads_dir);
    }

    pub(super) fn restore_downloads_in(&self, dir: &Path) {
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
                if let Err(err) = self.library.update_download(
                    record.key.as_opaque(),
                    record.path.as_deref(),
                    "failed",
                    Some("上次下载被中断"),
                ) {
                    eprintln!("更新下载记录失败：{err}");
                }
            }
            views.push(restored_download_in(record, dir));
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
        let engine = Arc::clone(self);
        let key = key.clone();
        tokio::task::spawn_blocking(move || {
            let helper = crate::download::find_helper()
                .ok_or_else(|| WireError::internal("找不到 yt-dlp，请检查应用安装或 PATH"))?;
            engine.enqueue_download_in(&key, helper, engine.downloads_dir.clone())
        })
        .await
        .map_err(|error| WireError::internal(format!("发起下载任务中断：{error}")))?
    }

    pub(super) fn enqueue_download_in(
        self: &Arc<Self>,
        key: &TrackKey,
        helper: std::path::PathBuf,
        dir: std::path::PathBuf,
    ) -> Result<DownloadView, WireError> {
        let (track, url) = self.download_target(key)?;
        self.enqueue_download_with(&track, helper, dir, url)
    }

    pub(super) fn enqueue_download_with(
        self: &Arc<Self>,
        track: &Track,
        helper: PathBuf,
        dir: PathBuf,
        url: String,
    ) -> Result<DownloadView, WireError> {
        if self.stopped.load(std::sync::atomic::Ordering::Acquire) {
            return Err(WireError::internal("应用正在退出，已停止新的下载任务"));
        }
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
            let existing_idx = list.iter().position(|d| d.key == view.key);
            let existing = existing_idx.map(|idx| &list[idx]);
            if let Some(existing) = existing {
                let mut current = existing.clone();
                current.refresh_file_state_in(&dir);
                if matches!(current.state.as_str(), "queued" | "running" | "done") {
                    return Ok(current);
                }
            }
            let retry_path = existing
                .filter(|d| d.state == "failed")
                .and_then(|d| d.path.clone());
            let available = self.allowed_download(&view.key, &list, retry_path.is_some())?;
            if available == Some(0) { return Err(WireError::input("limit", "下载空间已满，请清理文件或调高上限")); }
            let (job_id, superseded) = self
                .download_jobs
                .begin(&view.key)
                .ok_or_else(|| WireError::internal("应用正在退出，已停止新的下载任务"))?;
            if let Err(err) = self
                .library
                .save_download(track, retry_path.as_deref(), "running", None)
            {
                let rolled_back = self.download_jobs.cancel_key_detached(&view.key);
                drop(list);
                drop(rolled_back);
                drop(superseded);
                return Err(err.into());
            }
            if let Some(idx) = existing_idx {
                list.remove(idx);
            }
            list.push(view.clone());
            (retry_path, available, job_id, superseded)
        };
        drop(superseded);
        self.emit(AppEvent::Download { view: view.clone() });

        let engine = self.clone();
        let view_key = view.key.clone();

        tokio::task::spawn_blocking(move || engine.download_jobs.run_job(view_key.clone(), job_id, || {
            let staged = crate::download::prepare_staging(&dir);
            let result = if let Some(path) = retry_path.as_deref().filter(|path| {
                open_download_file_in(Some(path), &dir)
                    .is_some_and(|file| probe_audio(Media::new(file)).is_ok())
            }) {
                Ok((PathBuf::from(path), false))
            } else {
                staged.as_ref().map_err(|error| error.to_string()).and_then(|staging| {
                    crate::download::audio(&engine.download_jobs, job_id, &helper, staging.path(), &url, available)
                        .map(|path| (path, true))
                        .map_err(|error| error.to_string())
                })
            };
            let probe_error = match &result {
                Ok((path, true)) => File::open(path)
                    .map_err(|e| AudioError::Open(e.to_string()))
                    .and_then(|file| probe_audio(Media::new(file)))
                    .err(),
                _ => None,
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
                if probe_error.is_some() && retry_path.is_some() {
                    return Err(LOCAL_AUDIO_DECODE_ERROR.into());
                }
                let target = dir.join(path.file_name().ok_or("没有音频文件名")?);
                let canonical_target = std::fs::canonicalize(&target).ok();
                if list.iter().any(|item| {
                    item.key != view_key
                        && item.path.as_deref().is_some_and(|owned| {
                            same_existing_path_with_canonical(
                                Path::new(owned),
                                &target,
                                canonical_target.as_deref(),
                            )
                        })
                }) {
                    return Err("同名文件属于另一条下载，请先给它改名".into());
                }
                let retry = retry_path.as_deref().map(Path::new);
                let limit = engine
                    .allowed_download(&view_key, &list, retry.is_some())
                    .map_err(|error| error.to_string())?;
                download_space::accept_download(&path, target, &view_key, limit, retry)
                    .map_err(|error| error.to_string())
            });
            let (state, path, error) = match (result, probe_error) {
                (Ok(path), None) => ("done", Some(path), None),
                (Ok(path), Some(e)) => {
                    eprintln!("下载的音频无法打开：{e}");
                    ("failed", Some(path), Some(LOCAL_AUDIO_DECODE_ERROR.into()))
                }
                (Err(e), _) => {
                    eprintln!("下载失败：{e}");
                    ("failed", retry_path.map(PathBuf::from), Some(e))
                }
            };
            let path_text = path.map(|p| p.to_string_lossy().to_string());
            if let Err(err) = engine.library.update_download(
                &view_key,
                path_text.as_deref(),
                state,
                error.as_deref(),
            ) {
                eprintln!("更新下载记录失败：{err}");
            }
            let snapshot = list.iter_mut().find(|d| d.key == view_key).map(|item| {
                item.state = state.to_string();
                item.progress = if state == "done" { 1.0 } else { 0.0 };
                item.path = path_text;
                item.error = error;
                item.clone()
            });
            drop(list);
            drop(staged);
            if let Some(mut snapshot) = snapshot {
                snapshot.refresh_file_state_in(&dir);
                engine.emit(AppEvent::Download { view: snapshot });
            }
        }));

        Ok(view)
    }

    fn download_target(&self, key: &TrackKey) -> Result<(Track, String), WireError> {
        let id = key.as_opaque();
        let root = "https://www.bilibili.com/video";
        let Some((bvid, page)) = download_part(id) else {
            if !bilimusic_bili::is_valid_video_id(id) {
                return Err(WireError::input("key", "无效的视频标识"));
            }
            return Ok((self.track_of(key)?, format!("{root}/{id}")));
        };
        if !bilimusic_bili::is_valid_video_id(bvid) {
            return Err(WireError::input("key", "无效的视频标识"));
        }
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
}

/// 校验已有下载文件路径严格位于 `downloads_dir` 内部且不是符号链接，返回规范路径。
pub(super) fn contained_download_path(path: &Path, downloads_dir: &Path) -> Option<PathBuf> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return None;
    }
    let canonical_root = std::fs::canonicalize(downloads_dir).ok()?;
    let canonical_path = std::fs::canonicalize(path).ok()?;
    if canonical_path == canonical_root || !canonical_path.starts_with(&canonical_root) {
        return None;
    }
    Some(canonical_path)
}

/// 校验存储路径归属于 `downloads_dir`：文件存在时必须通过规范包含与非符号链接校验；
/// 文件暂缺时要求无 `..` 且已存在的最近祖先位于 `downloads_dir` 之内（以便文件放回后自动恢复）。
fn sanitize_stored_path(path: Option<&str>, downloads_dir: &Path) -> Option<String> {
    let raw = path?;
    let candidate = Path::new(raw);
    match std::fs::symlink_metadata(candidate) {
        Ok(_) => contained_download_path(candidate, downloads_dir).map(|_| raw.to_string()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if candidate
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
            {
                return None;
            }
            let parent = candidate.parent()?;
            if let Ok(canonical_root) = std::fs::canonicalize(downloads_dir) {
                let mut ancestor = parent;
                loop {
                    if let Ok(canonical_ancestor) = std::fs::canonicalize(ancestor) {
                        return canonical_ancestor
                            .starts_with(&canonical_root)
                            .then(|| raw.to_string());
                    }
                    ancestor = ancestor.parent()?;
                }
            }
            (candidate != downloads_dir && candidate.starts_with(downloads_dir))
                .then(|| raw.to_string())
        }
        Err(_) => None,
    }
}

/// 把一条落盘记录还原成界面状态。`missing` 只活在内存里：文件回来时
/// 下次启动会自动恢复成 done，不必把磁盘的暂时状态写进库。
fn restored_download_in(record: &StoredDownload, downloads_dir: &Path) -> DownloadView {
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
        path: sanitize_stored_path(record.path.as_deref(), downloads_dir),
        error,
    };
    view.refresh_file_state_in(downloads_dir);
    view
}

impl DownloadView {
    fn refresh_file_state_in(&mut self, downloads_dir: &Path) {
        if matches!(self.state.as_str(), "done" | "missing") {
            let readable = is_download_file_readable_in(self.path.as_deref(), downloads_dir);
            let next_state = if readable { "done" } else { "missing" };
            if self.state != next_state {
                self.state.clear();
                self.state.push_str(next_state);
            }
            self.progress = if readable { 1.0 } else { 0.0 };
        }
    }
}

fn is_download_file_readable_in(path: Option<&str>, downloads_dir: &Path) -> bool {
    open_download_file_in(path, downloads_dir).is_some()
}

fn open_regular_nonblock_file(path: &Path) -> Option<File> {
    let lmeta = std::fs::symlink_metadata(path).ok()?;
    if lmeta.file_type().is_symlink() || !lmeta.is_file() {
        return None;
    }
    #[cfg(unix)]
    let file = crate::lyrics::open_nonblock_read(path)?;
    #[cfg(not(unix))]
    let file = File::open(path).ok()?;
    let fmeta = file.metadata().ok()?;
    if !fmeta.is_file() {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if fmeta.dev() != lmeta.dev() || fmeta.ino() != lmeta.ino() {
            return None;
        }
    }
    Some(file)
}

pub(super) fn open_download_file_in(path: Option<&str>, downloads_dir: &Path) -> Option<File> {
    let canonical = contained_download_path(Path::new(path?), downloads_dir)?;
    open_regular_nonblock_file(&canonical)
}

#[cfg(test)]
pub(super) fn open_download_file(path: Option<&str>) -> Option<File> {
    open_regular_nonblock_file(Path::new(path?))
}

fn same_existing_path_with_canonical(a: &Path, b: &Path, canonical_b: Option<&Path>) -> bool {
    if a == b {
        return true;
    }
    let Some(cb) = canonical_b else {
        return false;
    };
    std::fs::canonicalize(a).ok().as_deref() == Some(cb)
}

pub(super) fn same_existing_path(a: &Path, b: &Path) -> bool {
    if a == b {
        return true;
    }
    let canonical_b = std::fs::canonicalize(b).ok();
    same_existing_path_with_canonical(a, b, canonical_b.as_deref())
}

const AUDIO_EXTS: [&str; 7] = ["m4a", "webm", "opus", "mp3", "flac", "aac", "ogg"];

pub(super) fn download_part(key: &str) -> Option<(&str, u32)> {
    let (bvid, part) = key.rsplit_once("_p")?;
    if part.is_empty() || part.starts_with('0') || !part.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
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
    let mut candidates = Vec::new();
    for entry in entries {
        let entry = entry?;
        let path = entry.path();
        let Some((key, title)) = download_key_of(&path) else {
            continue;
        };
        let file_type = entry.file_type()?;
        if !file_type.is_file() {
            continue;
        }
        candidates.push((path, key, title));
    }
    candidates.sort_by(|a, b| a.0.cmp(&b.0));
    let mut known = HashSet::with_capacity(candidates.len());
    let mut downloads = Vec::new();
    for (path, key, title) in candidates {
        if !known.insert(key.clone()) {
            continue;
        }
        downloads.push((
            TrackKey::from_provider(key),
            title,
            path.to_string_lossy().into_owned(),
        ));
    }
    Ok(downloads)
}

pub(super) fn download_key_of(path: &std::path::Path) -> Option<(String, String)> {
    let ext = path.extension()?.to_str()?;
    if !AUDIO_EXTS.iter().any(|candidate| ext.eq_ignore_ascii_case(candidate)) {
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

/// 下载目录。设了非空 `BILIMUSIC_DATA_DIR` 时隔离到 `<BILIMUSIC_DATA_DIR>/downloads`；
/// 未设置或为空时沿用系统音乐目录下的 `BiliMusic`，保持既有用户数据位置不变。
pub fn downloads_dir() -> std::path::PathBuf {
    resolve_downloads_dir(std::env::var_os("BILIMUSIC_DATA_DIR"), default_downloads_dir())
}

fn default_downloads_dir() -> std::path::PathBuf {
    dirs::audio_dir()
        .or_else(|| dirs::home_dir().map(|home| home.join("Music")))
        .unwrap_or_else(std::env::temp_dir)
        .join("BiliMusic")
}

fn resolve_downloads_dir(
    override_dir: Option<std::ffi::OsString>,
    fallback: std::path::PathBuf,
) -> std::path::PathBuf {
    match override_dir.filter(|value| !value.is_empty()) {
        Some(dir) => PathBuf::from(dir).join("downloads"),
        None => fallback,
    }
}

#[cfg(test)]
mod download_restore_tests {
    include!("download_space_tests.rs");
    use super::{download_key_of, lock, restored_download_in, Engine};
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

    fn temp_dir(tag: &str) -> tempfile::TempDir {
        tempfile::Builder::new()
            .prefix(&format!("bilimusic-core-{tag}-"))
            .tempdir()
            .unwrap()
    }

    /// 下载完成要过解码探测，测试里落盘的必须是真音频。
    fn audio_fixture() -> &'static [u8] {
        include_bytes!("../../../audio/tests/fixtures/fragmented.m4s")
    }

    #[test]
    fn downloads_dir_respects_bilimusic_data_dir_override() {
        use super::resolve_downloads_dir;
        use std::ffi::OsString;
        use std::path::PathBuf;

        let fallback = PathBuf::from("/host/Music/BiliMusic");
        assert_eq!(
            resolve_downloads_dir(Some(OsString::from("/tmp/qa-profile")), fallback.clone()),
            PathBuf::from("/tmp/qa-profile/downloads")
        );
        assert_eq!(
            resolve_downloads_dir(Some(OsString::new()), fallback.clone()),
            fallback
        );
        assert_eq!(resolve_downloads_dir(None, fallback.clone()), fallback);
    }

    #[test]
    fn restore_downloads_only_scans_isolated_dir() {
        use super::resolve_downloads_dir;
        use std::ffi::OsString;

        let root = temp_dir("isolated-downloads");
        let host_dir = root.path().join("host/Music/BiliMusic");
        let profile_dir = root.path().join("profile");
        let isolated_dir =
            resolve_downloads_dir(Some(OsString::from(profile_dir.as_os_str())), host_dir.clone());
        std::fs::create_dir_all(&host_dir).unwrap();
        std::fs::create_dir_all(&isolated_dir).unwrap();

        let host_file = host_dir.join("宿主文件 [BV1HOST00001].m4a");
        let isolated_file = isolated_dir.join("隔离文件 [BV1ISOL00001].m4a");
        std::fs::write(&host_file, b"host").unwrap();
        std::fs::write(&isolated_file, b"isolated").unwrap();

        let engine = Engine::open_offline(&profile_dir.join("library.sqlite"), isolated_dir.clone())
            .unwrap();
        let keys: Vec<String> = engine.downloads().into_iter().map(|d| d.key).collect();
        assert_eq!(keys, vec!["BV1ISOL00001"]);
        assert!(host_file.is_file());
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
        let engine = Engine::open_offline(&dir.path().join("library.sqlite"), dir.path().to_owned()).unwrap();
        assert_eq!(engine.snapshot().phase, "idle");
        engine.set_volume(0.35);
        let player = lock(&engine.player);
        assert_eq!(player.volume(), 0.35);
        assert_eq!(player.device_rate(), 0);
        assert_eq!(player.clock().position_ms(), 0);
    }

    #[tokio::test]
    #[ignore = "需要真实声卡输出"]
    async fn 本地音频设备错误后可用播放按钮重试() {
        let folder = temp_dir("retry-local-output");
        let db = folder.path().join("library.sqlite");
        let audio = folder.path().join("saved.m4s");
        std::fs::write(&audio, audio_fixture()).unwrap();
        let song = track("BVRetryLocal");
        let library = Library::open(&db).unwrap();
        library
            .save_download(&song, audio.to_str(), "done", None)
            .unwrap();
        let engine = Engine::open_offline(&db, folder.path().to_owned()).unwrap();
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
    }

    #[tokio::test]
    async fn 离线本地搜索只读保存会话对应的账号() {
        let dir = temp_dir("local-search-account");
        let engine = Engine::open_offline(&dir.path().join("library.sqlite"), dir.path().to_owned()).unwrap();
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
    }

    #[test]
    fn 下载记录重开后按磁盘现状恢复() {
        let dir = temp_dir("download-restore");
        let db = dir.path().join("library.sqlite");
        let audio = dir.path().join("晴天 [BV1xx411c7mD].m4a");
        std::fs::write(&audio, b"audio").unwrap();
        let gone = dir.path().join("海底 [BV1yy411c7mE].m4a");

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
            .map(|record| restored_download_in(record, dir.path()))
            .collect();
        assert_eq!(views.len(), 3);
        assert_eq!(views[0].state, "done");
        assert_eq!(views[0].path.as_deref(), audio.to_str());
        assert_eq!(views[1].state, "missing");
        assert_eq!(views[2].state, "failed");
        assert_eq!(views[2].error.as_deref(), Some("上次下载被中断"));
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
        let db = folder.path().join("library.sqlite");
        let audio = folder.path().join("voice.m4a");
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

        let engine = Engine::open_offline(&db, folder.path().to_owned()).unwrap();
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

        let engine = Engine::open_offline(&db, folder.path().to_owned()).unwrap();
        engine.set_volume(0.0);
        let same_series = engine.play_local(&second.key).unwrap();
        assert!(same_series.local && same_series.normalize && same_series.voice);
        assert_eq!(same_series.speed, 1.5);
        wait_for(|| engine.promote_loading()).await;
        let other = engine.play_local(&standalone.key).unwrap();
        assert!(!other.normalize && !other.voice);
        assert_eq!(other.speed, 1.25);
        assert_eq!(engine.play_local(&first.key).unwrap().speed, 1.5);
    }

    #[tokio::test]
    #[ignore = "需要声卡输出"]
    async fn 在线音轨播完后能重播并从拖动位置继续() {
        use crate::state::Prepared;
        use crate::wire::AppEvent;
        use bilimusic_audio::Media;
        use bilimusic_model::{Millis, Quality};

        let dir = temp_dir("online-replay");
        let engine = Engine::open_offline(&dir.path().join("library.sqlite"), dir.path().to_owned()).unwrap();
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
    }

    #[cfg(unix)]
    struct TempHelper {
        _dir: tempfile::TempDir,
        path: std::path::PathBuf,
    }

    #[cfg(unix)]
    impl TempHelper {
        fn new(name: &str, body: &[u8]) -> Self {
            use std::os::unix::fs::PermissionsExt;
            let dir = temp_dir(&format!("helper-{name}"));
            let path = dir.path().join("yt-dlp.sh");
            std::fs::write(&path, body).unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
            Self { _dir: dir, path }
        }

        fn path(&self) -> std::path::PathBuf {
            self.path.clone()
        }
    }

    #[cfg(unix)]
    fn download_helper() -> TempHelper {
        TempHelper::new(
            "default",
            b"#!/bin/sh\nset -e\n[ -f audio ] || cp ../../source audio\nprintf '%s\\n' '\"audio\"'\n",
        )
    }

    #[cfg(unix)]
    fn hang_helper() -> TempHelper {
        TempHelper::new(
            "hang",
            br#"#!/bin/sh
printf incomplete > fragment.part
/bin/sleep 30 &
downloader=$!
printf '%s\n%s\n' "$$" "$downloader" > ../../pids
wait "$downloader"
"#,
        )
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn 合集批量下载在异步入口按顺序完成() {
        use crate::season_follow;

        let helper = TempHelper::new(
            "season-batch",
            br#"#!/bin/sh
set -e
sleep 1
for url do :; done
id="${url##*/}"
file="audio [$id].m4a"
[ -f "$file" ] || cp ../../source "$file"
printf '"%s"\n' "$file"
"#,
        );

        let dir = temp_dir("season-download-batch");
        let db = dir.path().join("library.sqlite");
        std::fs::write(dir.path().join("source"), include_bytes!("../../tests/fixtures/local-playback.m4a"))
            .unwrap();
        let first = track("BV1BATCH0001");
        let second = track("BV1BATCH0002");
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

        let engine = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
        let first_batch = engine.season_follow_download_remaining_in(7, helper.path(), dir.path().to_owned());
        let second_batch = engine.season_follow_download_remaining_in(7, helper.path(), dir.path().to_owned());
        let (first, second) = tokio::join!(first_batch, second_batch);
        assert_eq!(first.unwrap(), 2);
        assert_eq!(second.unwrap(), 0, "同一合集不能重复启动下载任务");
        tokio::time::timeout(Duration::from_secs(15), async {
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
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn 删除进行中的下载不会卡住合集后续任务() {
        use crate::season_follow;

        let helper = TempHelper::new(
            "season-slow-first",
            br#"#!/bin/sh
set -e
for url do :; done
id="${url##*/}"
case "$id" in *BV1SLOW*) sleep 2;; esac
file="audio [$id].m4a"
[ -f "$file" ] || cp ../../source "$file"
printf '"%s"\n' "$file"
"#,
        );

        let dir = temp_dir("season-download-remove-running");
        let db = dir.path().join("library.sqlite");
        std::fs::write(dir.path().join("source"), include_bytes!("../../tests/fixtures/local-playback.m4a"))
            .unwrap();
        let first = track("BV1SLOW00001");
        let second = track("BV1FAST00002");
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

        let engine = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
        let batch_engine = engine.clone();
        let batch_dir = dir.path().to_owned();
        let helper_path = helper.path();
        let batch = tokio::spawn(async move {
            batch_engine
                .season_follow_download_remaining_in(8, helper_path, batch_dir)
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
        let count = tokio::time::timeout(Duration::from_secs(15), batch)
            .await
            .expect("删除运行中的记录后，后续下载不能卡住")
            .unwrap()
            .unwrap();
        assert_eq!(count, 2);
        tokio::time::timeout(Duration::from_secs(15), async {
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
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn 退出终止下载进程并清理暂存() {
        use std::fs;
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
        let helper = hang_helper();
        let db = root.join("library.sqlite");
        let engine = Engine::open_offline(&db, root.to_owned()).unwrap();
        engine.enqueue_download_with(&track("BV1SHUTDOWN"), helper.path(), root.to_path_buf(), "https://example.com".into()).unwrap();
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
        use std::process::Command;

        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let helper = hang_helper();
        let db = root.join("library.sqlite");
        let engine = Engine::open_offline(&db, root.to_owned()).unwrap();

        // 1. 取消进行中的首次下载：终止子进程组、删掉记录、清理暂存目录
        engine
            .enqueue_download_with(&track("BV1CANCELRUN"), helper.path(), root.to_path_buf(), "https://example.com".into())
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
            .enqueue_download_with(&retry_track, helper.path(), root.to_path_buf(), "https://example.com".into())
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
        let old = dir.path().join("旧标题 [BV1Retry0001].m4a");
        let new = dir.path().join("audio");
        let song = track("BV1Retry0001");
        std::fs::write(&old, b"broken audio").unwrap();
        std::fs::write(dir.path().join("source"), audio_fixture()).unwrap();
        let helper = download_helper();
        let engine = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
        engine.library.save_download(&song, old.to_str(), "failed", None).unwrap();
        engine.restore_downloads();
        engine.enqueue_download_in(&song.key, helper.path(), dir.path().to_owned()).unwrap();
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
        let output = dir.path().join("audio");
        let source = dir.path().join("source");
        std::fs::write(&source, b"not an audio file").unwrap();
        let helper = download_helper();
        let engine = Engine::open_offline(&dir.path().join("library.sqlite"), dir.path().to_owned()).unwrap();
        let track = track("BV1LOCAL");
        let mut events = engine.subscribe();
        let aac = include_bytes!("../../tests/fixtures/local-playback.m4a");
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
                    helper.path(),
                    dir.path().to_owned(),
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
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn 重试保留可解码文件和完成项并重新下载缺失项() {
        let aac = include_bytes!("../../tests/fixtures/local-playback.m4a").as_slice();
        let invalid = b"not an audio file".as_slice();
        for (tag, state, existing, source, expected) in [
            ("retry-valid", "failed", Some(aac), invalid, aac),
            ("retry-done", "done", Some(invalid), aac, invalid),
            ("retry-missing", "failed", None, aac, aac),
            ("retry-missing-done", "done", None, aac, aac),
        ] {
            let dir = temp_dir(tag);
            let output = dir.path().join("audio");
            if let Some(bytes) = existing {
                std::fs::write(&output, bytes).unwrap();
            }
            std::fs::write(dir.path().join("source"), source).unwrap();
            let helper = download_helper();
            let engine = Engine::open_offline(&dir.path().join("library.sqlite"), dir.path().to_owned()).unwrap();
            let track = track("BV1LOCAL");
            engine
                .library
                .save_download(&track, output.to_str(), state, None)
                .unwrap();
            engine.restore_downloads();

            let view = engine
                .enqueue_download_with(
                    &track,
                    helper.path(),
                    dir.path().to_owned(),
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
        }
    }

    #[tokio::test]
    #[ignore = "需要声卡输出"]
    async fn 本地下载重开后可播放暂停跳转并结束() {
        let dir = temp_dir("local-playback");
        let db = dir.path().join("library.sqlite");
        let path = dir.path().join("本地音频.m4a");
        std::fs::write(&path, include_bytes!("../../tests/fixtures/local-playback.m4a")).unwrap();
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
        let engine = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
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

        std::fs::rename(&path, dir.path().join("移走.m4a")).unwrap();
        assert_eq!(engine.downloads()[0].state, "missing");
        assert!(engine.play_local(&local.key).is_err());
        assert_eq!(engine.snapshot().phase, "ended");
    }

    #[tokio::test]
    #[ignore = "需要声卡输出"]
    async fn 睡眠定时到期暂停并清空_播完当前停住不重播() {
        use crate::wire::SleepTimer;
        use crate::engine::unix_time_ms;

        let dir = temp_dir("sleep-timer");
        let path = dir.path().join("本地音频.m4a");
        std::fs::write(&path, include_bytes!("../../tests/fixtures/local-playback.m4a")).unwrap();
        let local = track("BV1SLEEP");
        {
            let library = Library::open(&dir.path().join("library.sqlite")).unwrap();
            library
                .save_download(&local, Some(path.to_str().unwrap()), "done", None)
                .unwrap();
        }
        let engine = Engine::open_offline(&dir.path().join("library.sqlite"), dir.path().to_owned()).unwrap();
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
    }

    #[tokio::test]
    async fn 睡眠定时渐弱不覆盖音量且取消和到期均恢复() {
        use crate::wire::SleepTimer;
        use crate::engine::unix_time_ms;
        use bilimusic_model::Millis;

        let dir = temp_dir("sleep-fade");
        let engine = Engine::open_offline(&dir.path().join("library.sqlite"), dir.path().to_owned()).unwrap();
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
    }

    #[test]
    fn 睡眠定时_没在播时到期只清掉定时() {
        use crate::engine::unix_time_ms;
        use crate::wire::SleepTimer;

        let dir = temp_dir("sleep-idle");
        let engine = Engine::open_offline(&dir.path().join("library.sqlite"), dir.path().to_owned()).unwrap();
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
    }

    #[tokio::test]
    #[ignore = "需要声卡输出"]
    async fn 本地下载无法解码时通知界面重试() {
        let dir = temp_dir("local-playback-bad-file");
        let db = dir.path().join("library.sqlite");
        let path = dir.path().join("本地音频.m4a");
        std::fs::write(&path, b"not an audio file").unwrap();
        let local = track("BV1LOCAL");
        Library::open(&db)
            .unwrap()
            .save_download(&local, Some(path.to_str().unwrap()), "done", None)
            .unwrap();

        let engine = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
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
    }

    #[tokio::test]
    #[ignore = "需要声卡输出"]
    async fn 离线队列按顺序连播并在重启后继续() {
        let dir = temp_dir("offline-queue-playback");
        let db = dir.path().join("library.sqlite");
        let first = track("BV1LOCAL");
        let second = track("BV2LOCAL");
        let first_path = dir.path().join("第一集.m4a");
        let second_path = dir.path().join("第二集.m4a");
        let bytes = include_bytes!("../../tests/fixtures/local-playback.m4a");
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

        let engine = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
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

        let restarted = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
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
        assert_eq!(
            download_key_of(std::path::Path::new("/tmp/晴天 [BV1xx411c7mD].M4A")),
            Some(("BV1xx411c7mD".into(), "晴天".into()))
        );
    }

    #[test]
    fn legacy_downloads_skips_dirs_and_unrelated_files() {
        let dir = temp_dir("legacy-filter");
        let real = dir.path().join("晴天 [BV1REAL00001].m4a");
        std::fs::write(&real, b"audio").unwrap();
        std::fs::create_dir(dir.path().join("假音频 [BV1DIR000001].m4a")).unwrap();
        std::fs::write(dir.path().join("lyrics [BV1LRC000001].lrc"), b"lrc").unwrap();
        std::fs::write(dir.path().join("notes.txt"), b"txt").unwrap();
        #[cfg(unix)]
        {
            let outside_dir = temp_dir("legacy-symlink-outside");
            let outside_file = outside_dir.path().join("secret.m4a");
            std::fs::write(&outside_file, b"outside").unwrap();
            let target = temp_dir("legacy-symlink-target").path().join("ok.m4a");
            let keep = dir.path().join("target.bin");
            std::fs::write(&keep, b"linked").unwrap();
            std::os::unix::fs::symlink(
                &keep,
                dir.path().join("链 [BV1LINK00001].m4a"),
            )
            .unwrap();
            std::os::unix::fs::symlink(
                &outside_file,
                dir.path().join("外链 [BV1OUTL00001].m4a"),
            )
            .unwrap();
            std::os::unix::fs::symlink(
                &target,
                dir.path().join("断 [BV1BROK00001].m4a"),
            )
            .unwrap();
        }
        let found = super::legacy_downloads(dir.path()).unwrap();
        let keys: Vec<&str> = found.iter().map(|(k, _, _)| k.as_opaque()).collect();
        assert_eq!(keys, vec!["BV1REAL00001"]);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn 升级后重试与删除只操作同一条首集下载() {
        use super::Engine;

        let helper = TempHelper::new(
            "legacy-p1",
            b"#!/bin/sh\nprintf '\"\\346\\255\\214 [BV1vs411n7TH_p1].m4a\"\\n'\n",
        );

        let dir = temp_dir("download-legacy-p1");
        let db = dir.path().join("library.sqlite");
        let video = track("BV1vs411n7TH");
        let legacy = track("BV1vs411n7TH_p1");
        let p2 = track("BV1vs411n7TH_p2");
        let audio = dir.path().join("歌 [BV1vs411n7TH_p1].m4a");
        let audio_p2 = dir.path().join("歌 [BV1vs411n7TH_p2].m4a");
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

        let engine = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
        let restored_keys: Vec<_> = engine
            .downloads()
            .into_iter()
            .map(|item| item.key)
            .collect();
        let enqueued = engine
            .enqueue_download_in(&video.key, helper.path(), dir.path().to_owned())
            .unwrap();
        let legacy_enqueued = engine
            .enqueue_download_in(&legacy.key, helper.path(), dir.path().to_owned())
            .unwrap();
        let items = tokio::time::timeout(Duration::from_secs(15), async {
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
        let restarted = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
        assert_eq!(restarted.downloads().len(), 2);
        assert!(restarted
            .downloads()
            .iter()
            .any(|item| item.key == enqueued.key && item.state == "done"));
        restarted.download_delete_audio(&enqueued.key).unwrap();
        drop(restarted);
        assert!(!audio.exists());
        assert!(audio_p2.is_file());

        let restarted = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
        let items = restarted.downloads();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].key, p2.key.as_opaque());
        assert_eq!(items[0].state, "done");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn 旧首集键从曲库入队时只写一条裸键记录() {
        use super::Engine;

        let helper = TempHelper::new(
            "legacy-p1-metadata",
            b"#!/bin/sh\nset -e\ncp ../../fixture.m4s audio.m4a\nprintf '\"audio.m4a\"\\n'\n",
        );

        let dir = temp_dir("download-legacy-p1-metadata");
        let mut video = track("BV1vs411n7TH");
        video.cover = Some("https://example.com/cover.jpg".into());
        let legacy = track("BV1vs411n7TH_p1");
        let startup_download = track("BV1xx411c7mD");
        for (case, tracks, expected) in [
            ("legacy", [&legacy].as_slice(), &legacy),
            ("canonical", [&video].as_slice(), &video),
            ("both", [&video, &legacy].as_slice(), &video),
        ] {
            let case_dir = dir.path().join(case);
            std::fs::create_dir_all(&case_dir).unwrap();
            std::fs::write(case_dir.join("fixture.m4s"), audio_fixture()).unwrap();
            let db = case_dir.join("library.sqlite");
            let library = Library::open(&db).unwrap();
            for track in tracks {
                library.upsert_track(track).unwrap();
            }
            library
                .save_download(&startup_download, None, "failed", None)
                .unwrap();
            let engine = Engine::open_offline(&db, case_dir.clone()).unwrap();
            engine
                .download_remove_record(startup_download.key.as_opaque())
                .unwrap();

            let view = engine
                .enqueue_download_in(&legacy.key, helper.path(), case_dir.clone())
                .unwrap();
            assert_eq!(view.key, video.key.as_opaque(), "{case}");
            assert_eq!(view.title, expected.title, "{case}");
            assert_eq!(view.cover, expected.cover, "{case}");
            let items = tokio::time::timeout(Duration::from_secs(15), async {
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
            let reopened = Engine::open_offline(&db, case_dir).unwrap();
            assert_eq!(reopened.downloads()[0].cover, expected.cover, "{case}");
        }
    }

    #[test]
    fn 首集旧键与裸键同时存在时保留现有文件() {
        use super::Engine;

        let dir = temp_dir("download-legacy-p1-collision");
        let db = dir.path().join("library.sqlite");
        let library = Library::open(&db).unwrap();
        let cases = [
            ("BV1xx411c7mD", Some(true), true),
            ("BV1yy411c7mE", Some(false), true),
            ("BV1zz411c7mF", Some(true), false),
            ("BV1cc411c7mG", None, true),
        ];
        let mut expected = Vec::new();
        for (key, canonical_exists, legacy_exists) in cases {
            let audio = dir.path().join(format!("歌 [{key}_p1].m4a"));
            let missing = dir.path().join("missing.m4a");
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
        let engine = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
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
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn 下载分集后恢复并独立删除() {
        use super::Engine;

        let helper = TempHelper::new(
            "pages",
            r#"#!/bin/sh
set -e
for url do :; done
printf '%s\n' "$url" >> ../../urls
case "$url" in
    *'?p=2') id=BV1vs411n7TH_p2 ;;
    *) id=BV1vs411n7TH_p1 ;;
esac
printf '%s\n' "$id" >> ../../ids
file="歌 [$id].m4a"
cp ../../fixture.m4s "$file"
printf '"%s"\n' "$file"
"#
            .as_bytes(),
        );

        let dir = temp_dir("download-pages");
        let db = dir.path().join("library.sqlite");
        let legacy = track("BV1xx411c7mD");
        let legacy_audio = dir.path().join("晴天 [BV1xx411c7mD].m4a");
        std::fs::write(&legacy_audio, audio_fixture()).unwrap();
        let video = track("BV1vs411n7TH");
        {
            let library = Library::open(&db).unwrap();
            library.upsert_track(&video).unwrap();
            library
                .save_download(&legacy, legacy_audio.to_str(), "done", None)
                .unwrap();
        }
        std::fs::write(dir.path().join("fixture.m4s"), audio_fixture()).unwrap();

        let engine = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
        let mut paths = Vec::new();
        for page in [1, 2] {
            let key = if page == 1 {
                video.key.clone()
            } else {
                TrackKey::from_provider("BV1vs411n7TH_p2")
            };
            let view = engine
                .enqueue_download_in(&key, helper.path(), dir.path().to_owned())
                .unwrap();
            assert_eq!(view.key, key.as_opaque());
            let finished = tokio::time::timeout(Duration::from_secs(15), async {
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
            let urls = std::fs::read_to_string(dir.path().join("urls")).unwrap();
            let expected_url = if page == 1 {
                "https://www.bilibili.com/video/BV1vs411n7TH"
            } else {
                "https://www.bilibili.com/video/BV1vs411n7TH?p=2"
            };
            assert_eq!(urls.lines().last(), Some(expected_url), "P{page} 的下载地址");
            let ids = std::fs::read_to_string(dir.path().join("ids")).unwrap();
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

        let restored = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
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
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn 退出后拒绝新的单曲和合集下载任务() {
        use crate::season_follow;

        let dir = temp_dir("shutdown-rejects-downloads");
        let db = dir.path().join("library.sqlite");
        let song = track("BV1AFTERSTOP");
        let season = crate::wire::SeasonView {
            id: 42,
            title: "退出拦截测试".into(),
            work_count: Some(1),
            episodes: vec![crate::wire::SeasonEpisodeView {
                published_at: None,
                key: song.key.as_opaque().into(),
                title: song.title.clone(),
                cover: None,
                duration_ms: 60_000,
                views: None,
                current: false,
            }],
        };
        let mut follows = Vec::new();
        season_follow::upsert(&mut follows, &season, "UP", None, song.key.as_opaque(), 1_000)
            .unwrap();
        season_follow::save(&Library::open(&db).unwrap(), &follows).unwrap();

        let engine = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
        engine.shutdown();

        let helper = download_helper();
        let err = engine
            .enqueue_download_with(
                &song,
                helper.path(),
                dir.path().to_owned(),
                "https://www.bilibili.com/video/BV1AFTERSTOP".into(),
            )
            .unwrap_err();
        assert!(err.message().contains("正在退出"), "{err}");
        let count = engine
            .season_follow_download_remaining_in(
                42,
                helper.path(),
                dir.path().to_owned(),
            )
            .await
            .unwrap();
        assert_eq!(count, 0);
        assert!(engine.downloads().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn 删除下载单锁取消并校验非法视频标识() {
        let dir = temp_dir("remove-race-and-id");
        let db = dir.path().join("library.sqlite");
        let engine = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
        let helper = hang_helper();

        let invalid_err = engine
            .enqueue_download_in(
                &TrackKey::from_provider("../../etc/passwd"),
                helper.path(),
                dir.path().to_owned(),
            )
            .unwrap_err();
        assert!(invalid_err.message().contains("无效的视频标识"), "{invalid_err}");

        let song = track("BV1RACE00001");
        engine.remember(&song);
        engine
            .enqueue_download_in(&song.key, helper.path(), dir.path().to_owned())
            .unwrap();
        let pid_file = dir.path().join("pids");
        wait_for(|| std::fs::read_to_string(&pid_file).is_ok_and(|text| text.lines().count() == 2)).await;

        let remaining = engine.download_delete_audio(song.key.as_opaque()).unwrap();
        assert!(remaining.is_empty());
        assert!(engine.library.downloads().unwrap().is_empty());
        wait_for(|| {
            std::fs::read_dir(dir.path().join(".oh-bilibili-downloads"))
                .is_ok_and(|mut it| it.next().is_none())
        })
        .await;
    }

    #[tokio::test]
    async fn 离线队列续播点仅在重启或显式指定时生效且本地伴随歌词可命中() {
        let dir = temp_dir("offline-resume-and-local-lrc");
        let db = dir.path().join("library.sqlite");
        let first = track("BV1OFFA");
        let second = track("BV2OFFB");
        let renamed_audio = dir.path().join("自定义文件名.m4a");
        let sidecar_lrc = dir.path().join("自定义文件名.lrc");
        std::fs::write(&renamed_audio, audio_fixture()).unwrap();
        std::fs::write(&sidecar_lrc, "[00:01.00]本地伴随歌词\n").unwrap();
        {
            let library = Library::open(&db).unwrap();
            let second_id = library.upsert_track(&second).unwrap();
            library.push_history(second_id, 2_500, None).unwrap();
            library
                .save_download(&first, renamed_audio.to_str(), "done", None)
                .unwrap();
            library
                .save_queue(
                    &serde_json::json!({
                        "tracks": [&first, &second],
                        "index": 1,
                        "position_ms": 1_800,
                        "offline": [true, true],
                    })
                    .to_string(),
                )
                .unwrap();
        }
        let engine = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
        // 重启恢复时对当前曲目保留队列续播点，对其他曲目不生效
        assert_eq!(engine.offline_queue_resume_ms(&second.key, None), Some(1_800));
        assert_eq!(engine.offline_queue_resume_ms(&first.key, None), None);
        // 消费完重启续播点后，即便 second 历史里有 2500ms，顺序连播切到 second 也必须从 0 开始
        *lock(&engine.pending_resume) = None;
        assert_eq!(engine.offline_queue_resume_ms(&second.key, None), None);
        assert_eq!(
            engine.offline_queue_resume_ms(
                &second.key,
                Some(crate::wire::HistoryResume { page: 1, position_ms: 900 }),
            ),
            Some(900)
        );
        // 本地改名后的音频在在线与本地播放两种路径下都能通过伴随 .lrc 命中歌词，不依赖 ~/Music/BiliMusic
        let doc = engine.lyrics_get(&first.key).await.unwrap();
        assert_eq!(doc.source, "lrc");
        assert_eq!(doc.lines[0].text, "本地伴随歌词");

        *lock(&engine.local_track) = Some(first.key.clone());
        let local_doc = engine.lyrics_get(&first.key).await.unwrap();
        assert_eq!(local_doc.source, "lrc");
        assert_eq!(local_doc.lines[0].text, "本地伴随歌词");
        *lock(&engine.local_track) = None;

        // 多 P 视频第 2 集应匹配 BV_p2 而不是第 1 集的伴随歌词
        let mut multi = track("BV1MULTI");
        multi.pages = Some(2);
        let p2_audio = dir.path().join("第二集.m4a");
        let p2_lrc = dir.path().join("第二集.lrc");
        std::fs::write(&p2_audio, audio_fixture()).unwrap();
        std::fs::write(&p2_lrc, "[00:02.00]第二集伴随歌词\n").unwrap();
        let mut p2_track = multi.clone();
        p2_track.key = TrackKey::from_provider("BV1MULTI_p2");
        engine
            .library
            .save_download(&p2_track, p2_audio.to_str(), "done", None)
            .unwrap();
        engine.restore_downloads();
        engine.remember(&multi);
        *lock(&engine.page) = Some((
            multi.key.clone(),
            bilimusic_bili::PageRef {
                no: 2,
                cid: 202,
                title: "第二集".into(),
                duration_ms: 60_000,
            },
        ));
        let p2_doc = engine.lyrics_get(&multi.key).await.unwrap();
        assert_eq!(p2_doc.source, "lrc");
        assert_eq!(p2_doc.lines[0].text, "第二集伴随歌词");
    }

    #[test]
    fn 重试期间删除音频会清理数据库保留的旧文件() {
        let dir = tempfile::tempdir().unwrap();
        let dl_dir = dir.path().join("dl");
        std::fs::create_dir_all(&dl_dir).unwrap();
        let engine = Engine::open_offline(&dir.path().join("library.sqlite"), dl_dir.clone())
            .unwrap();
        let item = track("BV1RETRYDEL");
        let old_audio = dl_dir.join("old.m4a");
        std::fs::write(&old_audio, b"old-audio").unwrap();
        engine
            .library
            .save_download(&item, old_audio.to_str(), "running", None)
            .unwrap();
        lock(&engine.downloads).push(crate::wire::DownloadView {
            key: item.key.as_opaque().into(),
            title: item.title.clone(),
            cover: item.cover.clone(),
            state: "running".into(),
            progress: 0.0,
            path: None,
            error: None,
        });
        let remaining = engine.download_delete_audio(item.key.as_opaque()).unwrap();
        assert!(remaining.is_empty());
        assert!(!old_audio.exists(), "重试期间内存 path 为空也必须删除数据库保留的旧文件");
        assert!(engine.library.downloads().unwrap().is_empty());
    }

    #[test]
    fn 下载删除与读取严格限制在下载目录内并拒绝符号链接与管道() {
        let dir = tempfile::tempdir().unwrap();
        let dl_dir = dir.path().join("downloads");
        std::fs::create_dir_all(&dl_dir).unwrap();
        let outside = dir.path().join("outside-secret.m4a");
        std::fs::write(&outside, b"do-not-touch").unwrap();
        let inside = dl_dir.join("valid.m4a");
        std::fs::write(&inside, audio_fixture()).unwrap();

        let db = dir.path().join("library.sqlite");
        let outside_item = track("BV1OUTSIDE01");
        let traversal_item = track("BV1TRAVERS01");
        let inside_item = track("BV1INSIDE001");
        {
            let library = Library::open(&db).unwrap();
            library
                .save_download(&outside_item, outside.to_str(), "done", None)
                .unwrap();
            let traversal = dl_dir.join("..").join("outside-secret.m4a");
            library
                .save_download(&traversal_item, traversal.to_str(), "done", None)
                .unwrap();
            library
                .save_download(&inside_item, inside.to_str(), "done", None)
                .unwrap();
        }

        let engine = Engine::open_offline(&db, dl_dir.clone()).unwrap();
        let views = engine.downloads();
        let out_view = views.iter().find(|v| v.key == "BV1OUTSIDE01").unwrap();
        assert_eq!(out_view.state, "missing");
        assert_eq!(out_view.path, None);
        assert_eq!(engine.download_path("BV1OUTSIDE01"), None);
        assert!(engine.play_local(&outside_item.key).is_err());

        assert!(engine.download_delete_audio("BV1OUTSIDE01").is_err());
        assert!(engine.download_delete_audio("BV1TRAVERS01").is_err());
        assert_eq!(
            std::fs::read(&outside).unwrap(),
            b"do-not-touch",
            "下载目录外文件绝不能被删除"
        );
        // 仅删记录不碰磁盘仍允许清理异常条目。
        engine.download_remove_record("BV1OUTSIDE01").unwrap();
        assert_eq!(std::fs::read(&outside).unwrap(), b"do-not-touch");

        assert!(super::open_download_file_in(outside.to_str(), &dl_dir).is_none());
        assert!(super::open_download_file_in(inside.to_str(), &dl_dir).is_some());

        #[cfg(unix)]
        {
            let link = dl_dir.join("escape.m4a");
            std::os::unix::fs::symlink(&outside, &link).unwrap();
            assert!(super::open_download_file_in(link.to_str(), &dl_dir).is_none());
            assert!(super::open_download_file(link.to_str()).is_none());
            let link_item = track("BV1SYMLINK01");
            engine
                .library
                .save_download(&link_item, link.to_str(), "done", None)
                .unwrap();
            engine.restore_downloads();
            assert!(engine.download_delete_audio("BV1SYMLINK01").is_err());
            assert!(std::fs::symlink_metadata(&link).is_ok());
            assert_eq!(std::fs::read(&outside).unwrap(), b"do-not-touch");

            let fifo = dl_dir.join("pipe.m4a");
            let status = std::process::Command::new("mkfifo")
                .arg(&fifo)
                .status()
                .expect("mkfifo");
            assert!(status.success());
            assert!(super::open_download_file_in(fifo.to_str(), &dl_dir).is_none());
            assert!(super::open_download_file(fifo.to_str()).is_none());
        }
    }
}
