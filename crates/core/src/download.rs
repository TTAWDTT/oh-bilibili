use command_group::{CommandGroup, GroupChild};
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};

const STAGING_DIR: &str = ".oh-bilibili-downloads";
const JOB_PREFIX: &str = "job-";
const DEFAULT_WALL_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const DEFAULT_IDLE_TIMEOUT: Duration = Duration::from_secs(180);
const KILL_WAIT_TIMEOUT: Duration = Duration::from_secs(2);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(3);

fn kill_and_wait_bounded(mut child: GroupChild, budget: Duration) -> io::Result<()> {
    let _ = child.kill();
    let deadline = Instant::now() + budget;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return Ok(()),
            Ok(None) => {
                let remaining = deadline.saturating_duration_since(Instant::now());
                if remaining.is_zero() {
                    return Err(io::Error::new(
                        io::ErrorKind::TimedOut,
                        "等待下载进程退出超时",
                    ));
                }
                std::thread::sleep(remaining.min(Duration::from_millis(15)));
            }
            Err(error) => return Err(error),
        }
    }
}

fn format_timeout(duration: Duration) -> String {
    let secs = duration.as_secs();
    if secs >= 60 && secs % 60 == 0 {
        format!("{} 分钟", secs / 60)
    } else if secs >= 1 {
        format!("{secs} 秒")
    } else {
        format!("{} 毫秒", duration.as_millis().max(1))
    }
}

type ProgressSignature = (u64, u64, Option<SystemTime>, u64, u64);

fn probe_progress(dir: Option<&Path>, outputs: Option<(&File, &File)>) -> ProgressSignature {
    let (mut files, mut bytes, mut latest) = (0u64, 0u64, None::<SystemTime>);
    if let Some(dir) = dir {
        if let Ok(entries) = fs::read_dir(dir) {
            for entry in entries.flatten() {
                if entry.file_type().is_ok_and(|ft| ft.is_dir()) {
                    continue;
                }
                if let Ok(meta) = entry.metadata() {
                    if meta.is_file() {
                        files = files.saturating_add(1);
                        bytes = bytes.saturating_add(meta.len());
                        if let Ok(modified) = meta.modified() {
                            latest = Some(latest.map_or(modified, |prev| prev.max(modified)));
                        }
                    }
                }
            }
        }
    }
    let (stdout_len, stderr_len) = outputs
        .map(|(out, err)| {
            (
                out.metadata().map(|m| m.len()).unwrap_or(0),
                err.metadata().map(|m| m.len()).unwrap_or(0),
            )
        })
        .unwrap_or((0, 0));
    (files, bytes, latest, stdout_len, stderr_len)
}

#[derive(Default)]
pub struct DownloadJobs {
    state: Mutex<Jobs>,
    finished: Condvar,
}

#[derive(Default)]
struct Jobs {
    closing: bool,
    active: usize,
    next_id: u64,
    children: HashMap<u64, GroupChild>,
    active_by_key: HashMap<String, u64>,
    cancelled: HashSet<u64>,
    killing: HashSet<u64>,
}

/// 在释放外层锁之后终止并回收被取消的子进程；
/// 持有期间 `killing` 与 `active` 阻止 worker 提前删暂存目录，也阻止 `shutdown` 提前返回。
pub struct CancelledChild<'a> {
    jobs: &'a DownloadJobs,
    job_id: u64,
    child: Option<GroupChild>,
}

impl Drop for CancelledChild<'_> {
    fn drop(&mut self) {
        if let Some(child) = self.child.take() {
            if let Err(error) = kill_and_wait_bounded(child, KILL_WAIT_TIMEOUT) {
                eprintln!("终止已取消下载进程时等待失败：{error}");
            }
        }
        let mut state = super::engine::lock(&self.jobs.state);
        state.killing.remove(&self.job_id);
        state.active -= 1;
        self.jobs.finished.notify_all();
    }
}

struct Job<'a> {
    jobs: &'a DownloadJobs,
    key: String,
    job_id: u64,
}

impl Drop for Job<'_> {
    fn drop(&mut self) {
        let mut state = super::engine::lock(&self.jobs.state);
        state.active -= 1;
        state.cancelled.remove(&self.job_id);
        if state.active_by_key.get(&self.key) == Some(&self.job_id) {
            state.active_by_key.remove(&self.key);
        }
        self.jobs.finished.notify_all();
    }
}

impl DownloadJobs {
    pub fn begin(&self, key: &str) -> Option<(u64, Option<CancelledChild<'_>>)> {
        let mut state = super::engine::lock(&self.state);
        if state.closing {
            return None;
        }
        state.next_id += 1;
        let id = state.next_id;
        let superseded = state.active_by_key.insert(key.to_string(), id).and_then(|prev| {
            state.cancelled.insert(prev);
            self.finished.notify_all();
            let child = state.children.remove(&prev)?;
            state.killing.insert(prev);
            state.active += 1;
            Some(CancelledChild {
                jobs: self,
                job_id: prev,
                child: Some(child),
            })
        });
        Some((id, superseded))
    }

    /// 标记取消并取出子进程句柄（非阻塞），调用方在释放外层锁后 drop 返回值完成终止与回收。
    pub fn cancel_key_detached(&self, key: &str) -> Option<CancelledChild<'_>> {
        let mut state = super::engine::lock(&self.state);
        let job_id = state.active_by_key.remove(key)?;
        state.cancelled.insert(job_id);
        self.finished.notify_all();
        let child = state.children.remove(&job_id)?;
        state.killing.insert(job_id);
        state.active += 1;
        Some(CancelledChild {
            jobs: self,
            job_id,
            child: Some(child),
        })
    }

    #[cfg(test)]
    pub fn cancel_key(&self, key: &str) -> bool {
        let existed = {
            let state = super::engine::lock(&self.state);
            state.active_by_key.contains_key(key)
        };
        let guard = self.cancel_key_detached(key);
        drop(guard);
        existed
    }

    pub fn is_cancelled(&self, job_id: u64) -> bool {
        let state = super::engine::lock(&self.state);
        state.cancelled.contains(&job_id)
    }

    pub fn run_job(&self, key: String, job_id: u64, work: impl FnOnce()) {
        let mut state = super::engine::lock(&self.state);
        if state.closing || state.cancelled.contains(&job_id) {
            state.cancelled.remove(&job_id);
            if state.active_by_key.get(&key) == Some(&job_id) {
                state.active_by_key.remove(&key);
            }
            self.finished.notify_all();
            return;
        }
        state.active += 1;
        drop(state);
        let _job = Job { jobs: self, key, job_id };
        work();
    }

    pub fn shutdown(&self) {
        self.shutdown_with_timeout(SHUTDOWN_TIMEOUT);
    }

    fn shutdown_with_timeout(&self, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        let mut drained: Vec<_> = {
            let mut state = super::engine::lock(&self.state);
            state.closing = true;
            state.active_by_key.clear();
            let children: Vec<_> = state.children.drain().collect();
            for (job_id, _) in &children {
                state.killing.insert(*job_id);
            }
            children
        };
        let killed_ids: Vec<u64> = drained.iter().map(|(job_id, _)| *job_id).collect();
        for (_, child) in &mut drained {
            let _ = child.kill();
        }
        while !drained.is_empty() {
            let mut still_running = Vec::new();
            for (job_id, mut child) in drained {
                match child.try_wait() {
                    Ok(Some(_)) => {}
                    Ok(None) => still_running.push((job_id, child)),
                    Err(error) => eprintln!("等待下载进程退出失败：{error}"),
                }
            }
            drained = still_running;
            if drained.is_empty() {
                break;
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                eprintln!(
                    "退出时仍有 {} 个下载子进程未及时结束，放弃继续等待",
                    drained.len()
                );
                break;
            }
            std::thread::sleep(remaining.min(Duration::from_millis(15)));
        }
        let mut state = super::engine::lock(&self.state);
        for job_id in killed_ids {
            state.killing.remove(&job_id);
        }
        self.finished.notify_all();
        while state.active > 0 {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                eprintln!(
                    "退出时仍有 {} 个下载任务未结束，放弃继续等待",
                    state.active
                );
                break;
            }
            let timed_out;
            (state, timed_out) = self
                .finished
                .wait_timeout(state, remaining)
                .unwrap_or_else(|error| error.into_inner());
            if timed_out.timed_out() && state.active > 0 {
                eprintln!(
                    "退出时仍有 {} 个下载任务未结束，放弃继续等待",
                    state.active
                );
                break;
            }
        }
    }

    fn wait_killing_bounded<'a>(
        &self,
        mut state: std::sync::MutexGuard<'a, Jobs>,
        job_id: u64,
        budget: Duration,
    ) -> std::sync::MutexGuard<'a, Jobs> {
        let deadline = Instant::now() + budget;
        while state.killing.contains(&job_id) {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                eprintln!("等待已取消的下载进程 {job_id} 回收超时");
                break;
            }
            let wait_result;
            (state, wait_result) = self
                .finished
                .wait_timeout(state, remaining)
                .unwrap_or_else(|error| error.into_inner());
            if wait_result.timed_out() && state.killing.contains(&job_id) {
                eprintln!("等待已取消的下载进程 {job_id} 回收超时");
                break;
            }
        }
        state
    }

    fn abort_timed_out_child(
        &self,
        mut state: std::sync::MutexGuard<'_, Jobs>,
        job_id: u64,
        message: String,
    ) -> io::Error {
        if let Some(child) = state.children.remove(&job_id) {
            drop(state);
            if let Err(error) = kill_and_wait_bounded(child, KILL_WAIT_TIMEOUT) {
                eprintln!("超时终止下载进程失败：{error}");
            }
            return io::Error::new(io::ErrorKind::TimedOut, message);
        }
        let state = self.wait_killing_bounded(state, job_id, KILL_WAIT_TIMEOUT);
        if state.closing || state.cancelled.contains(&job_id) {
            let reason = if state.closing { "应用正在退出" } else { "下载已取消" };
            io::Error::new(io::ErrorKind::Interrupted, reason)
        } else {
            io::Error::new(io::ErrorKind::TimedOut, message)
        }
    }

    fn wait_for_with_limits(
        &self,
        job_id: u64,
        mut command: Command,
        wall_timeout: Duration,
        idle_timeout: Duration,
        progress_dir: Option<&Path>,
        outputs: Option<(&File, &File)>,
    ) -> io::Result<std::process::ExitStatus> {
        {
            let state = super::engine::lock(&self.state);
            if state.closing {
                return Err(io::Error::new(io::ErrorKind::Interrupted, "应用正在退出"));
            }
            if state.cancelled.contains(&job_id) {
                return Err(io::Error::new(io::ErrorKind::Interrupted, "下载已取消"));
            }
        }
        let mut group = command.group();
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            group.creation_flags(CREATE_NO_WINDOW);
        }
        let child = group.spawn()?;
        let started = Instant::now();
        let mut last_progress_at = started;
        let mut last_sample = started;
        let sample_every = (idle_timeout / 4).clamp(Duration::from_millis(25), Duration::from_secs(1));
        let mut poll_delay = Duration::from_millis(25);
        let mut last_sig = probe_progress(progress_dir, outputs);

        let mut state = super::engine::lock(&self.state);
        if state.closing || state.cancelled.contains(&job_id) {
            let reason = if state.closing { "应用正在退出" } else { "下载已取消" };
            drop(state);
            let _ = kill_and_wait_bounded(child, KILL_WAIT_TIMEOUT);
            return Err(io::Error::new(io::ErrorKind::Interrupted, reason));
        }
        state.children.insert(job_id, child);

        loop {
            if state.closing || state.cancelled.contains(&job_id) {
                let owned = state.children.remove(&job_id);
                let reason = if state.closing { "应用正在退出" } else { "下载已取消" };
                if let Some(child) = owned {
                    drop(state);
                    let _ = kill_and_wait_bounded(child, KILL_WAIT_TIMEOUT);
                } else {
                    // 子进程已交给 CancelledChild 在锁外终止：等它真正退出后再返回，
                    // 避免外层 worker 提前删除暂存目录或让 shutdown 提前放行。
                    let _state = self.wait_killing_bounded(state, job_id, KILL_WAIT_TIMEOUT);
                }
                return Err(io::Error::new(io::ErrorKind::Interrupted, reason));
            }
            if started.elapsed() >= wall_timeout {
                return Err(self.abort_timed_out_child(
                    state,
                    job_id,
                    format!("下载超时（超过 {}），已终止下载进程", format_timeout(wall_timeout)),
                ));
            }
            if last_progress_at.elapsed() >= idle_timeout {
                // 判定无进展超时前再采样一次，避免漏掉最后一个采样窗口内的写入。
                drop(state);
                let now = Instant::now();
                let sig = probe_progress(progress_dir, outputs);
                last_sample = now;
                state = super::engine::lock(&self.state);
                if sig != last_sig {
                    last_sig = sig;
                    last_progress_at = now;
                    continue;
                }
                return Err(self.abort_timed_out_child(
                    state,
                    job_id,
                    format!(
                        "下载长时间无进展（超过 {}），已终止下载进程",
                        format_timeout(idle_timeout)
                    ),
                ));
            }
            let Some(child) = state.children.get_mut(&job_id) else {
                let state = self.wait_killing_bounded(state, job_id, KILL_WAIT_TIMEOUT);
                let reason = if state.closing { "应用正在退出" } else { "下载已取消" };
                return Err(io::Error::new(io::ErrorKind::Interrupted, reason));
            };
            match child.try_wait() {
                Ok(None) => {
                    let wait_for = poll_delay
                        .min(sample_every)
                        .min(wall_timeout.saturating_sub(started.elapsed()))
                        .min(idle_timeout.saturating_sub(last_progress_at.elapsed()));
                    (state, _) = self
                        .finished
                        .wait_timeout(state, wait_for)
                        .unwrap_or_else(|error| error.into_inner());
                    poll_delay = (poll_delay * 2).min(Duration::from_millis(100));
                    if last_sample.elapsed() >= sample_every {
                        drop(state);
                        let now = Instant::now();
                        let sig = probe_progress(progress_dir, outputs);
                        if sig != last_sig {
                            last_sig = sig;
                            last_progress_at = now;
                        }
                        last_sample = now;
                        state = super::engine::lock(&self.state);
                    }
                }
                Ok(Some(status)) => {
                    state.children.remove(&job_id);
                    return Ok(status);
                }
                Err(error) => {
                    let Some(child) = state.children.remove(&job_id) else {
                        return Err(error);
                    };
                    drop(state);
                    let _ = kill_and_wait_bounded(child, KILL_WAIT_TIMEOUT);
                    return Err(error);
                }
            }
        }
    }
}

pub fn prepare_staging(dir: &Path) -> io::Result<tempfile::TempDir> {
    let root = dir.join(STAGING_DIR);
    fs::create_dir_all(&root)?;
    tempfile::Builder::new().prefix(JOB_PREFIX).tempdir_in(root)
}

pub fn clean_staging(dir: &Path) -> io::Result<()> {
    let root = dir.join(STAGING_DIR);
    let metadata = match fs::symlink_metadata(&root) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    };
    if metadata.is_dir() {
        for entry in fs::read_dir(root)? {
            let entry = entry?;
            let name = entry.file_name();
            #[cfg(unix)]
            let is_job = {
                use std::os::unix::ffi::OsStrExt;
                name.as_bytes().starts_with(JOB_PREFIX.as_bytes())
            };
            #[cfg(not(unix))]
            let is_job = name.to_string_lossy().starts_with(JOB_PREFIX);
            if is_job && entry.file_type()?.is_dir() {
                fs::remove_dir_all(entry.path())?;
            }
        }
    }
    Ok(())
}

#[cfg(windows)]
const HELPER_NAME: &str = "yt-dlp.exe";
#[cfg(not(windows))]
const HELPER_NAME: &str = "yt-dlp";

fn allow_path_helper_scan_with(debug_build: bool, allow_env: Option<&std::ffi::OsStr>) -> bool {
    debug_build || allow_env.is_some_and(|value| value == "1")
}

fn allow_path_helper_scan() -> bool {
    #[cfg(debug_assertions)]
    {
        allow_path_helper_scan_with(true, None)
    }
    #[cfg(not(debug_assertions))]
    {
        allow_path_helper_scan_with(
            false,
            std::env::var_os("BILIMUSIC_ALLOW_PATH_YTDLP").as_deref(),
        )
    }
}

pub fn find_helper() -> Option<PathBuf> {
    static HELPER_CACHE: OnceLock<Mutex<Option<(Option<OsString>, bool, PathBuf)>>> =
        OnceLock::new();
    let cache = HELPER_CACHE.get_or_init(|| Mutex::new(None));
    let path_env = std::env::var_os("PATH");
    let allow_path_scan = allow_path_helper_scan();
    let cached = {
        let guard = super::engine::lock(cache);
        guard
            .as_ref()
            .filter(|(saved_path, saved_allow, _)| {
                *saved_path == path_env && *saved_allow == allow_path_scan
            })
            .map(|(_, _, helper)| helper.clone())
    };
    if let Some(helper) = cached {
        if is_executable_helper(&helper) {
            return Some(helper);
        }
    }

    let found = find_helper_uncached(path_env.as_ref(), allow_path_scan);
    if let Some(ref helper) = found {
        *super::engine::lock(cache) = Some((path_env, allow_path_scan, helper.clone()));
    }
    found
}

fn find_in_path(path_env: Option<&OsString>, allow_path_scan: bool) -> Option<PathBuf> {
    if !allow_path_scan {
        return None;
    }
    find_in(std::env::split_paths(path_env?).filter(|path| path.is_absolute()))
}

fn find_helper_uncached(path_env: Option<&OsString>, allow_path_scan: bool) -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let bundled = [
                dir.to_path_buf(),
                dir.join("resources"),
                dir.join("../Resources"),
            ];
            if let Some(helper) = find_in(bundled) {
                return Some(helper);
            }
        }
    }

    #[cfg(debug_assertions)]
    if let Some(helper) = find_in([Path::new(env!("CARGO_MANIFEST_DIR")).join("../../resources")]) {
        return Some(helper);
    }

    find_in_path(path_env, allow_path_scan)
}

const MAX_HELPER_STDOUT_BYTES: u64 = 1024 * 1024;

fn is_executable_helper(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let Ok(c_path) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
            return false;
        };
        extern "C" {
            fn access(path: *const std::ffi::c_char, mode: std::ffi::c_int) -> std::ffi::c_int;
        }
        const X_OK: std::ffi::c_int = 1;
        // SAFETY: `c_path` is NUL-terminated and remains valid for the duration of `access`.
        unsafe { access(c_path.as_ptr(), X_OK) == 0 }
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn find_in(dirs: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    dirs.into_iter()
        .map(|dir| dir.join(HELPER_NAME))
        .find(|path| is_executable_helper(path))
}

fn read_stdout_tail(stdout: &mut File, max_bytes: u64) -> io::Result<Vec<u8>> {
    let len = stdout.metadata()?.len();
    let mut output = Vec::with_capacity(len.min(max_bytes) as usize);
    if len > max_bytes {
        stdout.seek(SeekFrom::Start(len - max_bytes))?;
        stdout.take(max_bytes).read_to_end(&mut output)?;
        if let Some(pos) = output.iter().position(|&b| b == b'\n') {
            output.drain(..=pos);
        } else {
            output.clear();
        }
    } else {
        stdout.seek(SeekFrom::Start(0))?;
        stdout.take(max_bytes).read_to_end(&mut output)?;
    }
    Ok(output)
}

pub fn audio(jobs: &DownloadJobs, job_id: u64, helper: &Path, dir: &Path, url: &str, available: Option<u64>) -> io::Result<PathBuf> {
    audio_with_limits(
        jobs,
        job_id,
        helper,
        dir,
        url,
        available,
        DEFAULT_WALL_TIMEOUT,
        DEFAULT_IDLE_TIMEOUT,
    )
}

#[allow(clippy::too_many_arguments)]
fn audio_with_limits(
    jobs: &DownloadJobs,
    job_id: u64,
    helper: &Path,
    dir: &Path,
    url: &str,
    available: Option<u64>,
    wall_timeout: Duration,
    idle_timeout: Duration,
) -> io::Result<PathBuf> {
    let mut stdout = tempfile::tempfile()?;
    let mut stderr = tempfile::tempfile()?;
    let mut command = Command::new(helper);
    if let Some(limit) = available {
        command.args(["--max-filesize", &limit.to_string()]);
    }
    command
        .current_dir(dir)
        // symphonia 内置解码仅支持 AAC/MP4A，限制音轨编码避免下载到无法播放的 FLAC/E-AC-3。
        .args(["--no-playlist", "-f", "ba[acodec^=mp4a]/ba[ext=m4a]", "--encoding", "utf-8"])
        .args(["--print", "after_move:%(filepath)j", "-P", "."])
        .args(["-o", "%(title)s [%(id)s].%(ext)s", "--", url])
        .stdin(Stdio::null())
        .stdout(File::try_clone(&stdout)?)
        .stderr(File::try_clone(&stderr)?);
    let status = jobs.wait_for_with_limits(
        job_id,
        command,
        wall_timeout,
        idle_timeout,
        Some(dir),
        Some((&stdout, &stderr)),
    )?;
    if !status.success() {
        stderr.seek(SeekFrom::Start(0))?;
        let mut error = Vec::new();
        stderr.take(1600).read_to_end(&mut error)?;
        let reason: String = String::from_utf8_lossy(&error)
            .chars()
            .take(400)
            .collect();
        return Err(io::Error::other(format!(
            "yt-dlp {}: {}",
            status,
            reason.trim()
        )));
    }

    let output = read_stdout_tail(&mut stdout, MAX_HELPER_STDOUT_BYTES)?;
    let canonical_dir = std::fs::canonicalize(dir)?;
    let output_path = output
        .split(|&byte| byte == b'\n')
        .rev()
        .find_map(|line| {
            if line.is_empty() {
                return None;
            }
            let name: PathBuf = serde_json::from_slice(line).ok()?;
            let candidate = dir.join(name);
            let canonical = std::fs::canonicalize(&candidate).ok()?;
            (canonical.parent() == Some(canonical_dir.as_path()) && canonical.is_file())
                .then_some(canonical)
        });
    output_path.ok_or_else(|| io::Error::other(if available.is_some() {
        "未下载音频，请检查剩余下载空间"
    } else { "yt-dlp 未返回下载文件" }))
}

#[cfg(all(test, unix))]
mod helper_tests {
    use super::{audio, DownloadJobs};
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;

    fn temp_dir(tag: &str) -> tempfile::TempDir {
        tempfile::Builder::new()
            .prefix(&format!("bilimusic-download-{tag}-"))
            .tempdir()
            .unwrap()
    }

    struct TempHelper {
        _dir: tempfile::TempDir,
        path: PathBuf,
    }

    fn fake_helper(body: &str) -> TempHelper {
        let dir = temp_dir("helper");
        let path = dir.path().join("yt-dlp.sh");
        let script = format!("#!/bin/sh\n{body}\n");
        std::fs::write(&path, script.as_bytes()).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        TempHelper { _dir: dir, path }
    }

    #[test]
    fn 下载助手返回的文件路径能被认出来() {
        let dir = temp_dir("ok");
        let helper = fake_helper(
            "printf 'audio' > '晴天 [BV1xx411c7mD].m4a'\nprintf '%s\\n' '\"晴天 [BV1xx411c7mD].m4a\"'",
        );
        let jobs = DownloadJobs::default();
        let (job_id, _) = jobs.begin("BV1xx411c7mD").unwrap();
        let path = audio(&jobs, job_id, &helper.path, dir.path(), "https://example.com/BV1xx411c7mD", None).unwrap();
        assert_eq!(
            path.file_name().and_then(|n| n.to_str()),
            Some("晴天 [BV1xx411c7mD].m4a")
        );
        assert!(path.is_file());
    }

    #[test]
    fn 下载助手限制可解码音频格式() {
        let dir = temp_dir("format");
        let helper = fake_helper(
            "printf '%s\\n' \"$@\" > args.txt\nprintf 'audio' > '晴天 [BV1xx411c7mD].m4a'\nprintf '%s\\n' '\"晴天 [BV1xx411c7mD].m4a\"'",
        );
        let jobs = DownloadJobs::default();
        let (job_id, _) = jobs.begin("BV1xx411c7mD").unwrap();
        let _ = audio(&jobs, job_id, &helper.path, dir.path(), "https://example.com/BV1xx411c7mD", None).unwrap();
        let args = std::fs::read_to_string(dir.path().join("args.txt")).unwrap();
        assert!(
            args.lines().any(|line| line == "ba[acodec^=mp4a]/ba[ext=m4a]"),
            "未限定 mp4a/m4a 音轨：{args}"
        );
    }

    #[test]
    fn 下载失败会带上助手输出() {
        let dir = temp_dir("fail");
        let helper = fake_helper("echo 'HTTP 403' >&2\nexit 1");
        let jobs = DownloadJobs::default();
        let (job_id, _) = jobs.begin("BV1xx411c7mD").unwrap();
        let err = audio(&jobs, job_id, &helper.path, dir.path(), "https://example.com/BV1xx411c7mD", None).unwrap_err();
        let message = err.to_string();
        assert!(message.contains("HTTP 403"), "失败原因要可读：{message}");
    }

    #[test]
    fn 取消进行中的下载会立刻终止子进程() {
        let dir = temp_dir("cancel");
        let helper = fake_helper("printf 'partial' > started.part\nsleep 30");
        let jobs = std::sync::Arc::new(DownloadJobs::default());
        let (job_id, _) = jobs.begin("BV1CANCEL01").unwrap();
        let jobs_bg = jobs.clone();
        let dir_bg = dir.path().to_owned();
        let helper_bg = helper.path.clone();
        let handle = std::thread::spawn(move || {
            let mut outcome = None;
            jobs_bg.run_job("BV1CANCEL01".into(), job_id, || {
                outcome = Some(audio(&jobs_bg, job_id, &helper_bg, &dir_bg, "https://example.com/BV1CANCEL01", None));
            });
            outcome.unwrap()
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
        while !dir.path().join("started.part").is_file() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(dir.path().join("started.part").is_file(), "测试子进程未启动");
        let start = std::time::Instant::now();
        assert!(jobs.cancel_key("BV1CANCEL01"), "取消应命中进行中的任务");
        let err = handle.join().unwrap().unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::Interrupted);
        assert!(start.elapsed() < std::time::Duration::from_secs(2), "取消应在 2 秒内结束子进程");
    }

    #[test]
    fn 符号链接目录中返回规范绝对路径时仍能识别下载文件() {
        let real = temp_dir("real");
        let link_root = temp_dir("link");
        let symlink_dir = link_root.path().join("alias");
        std::os::unix::fs::symlink(real.path(), &symlink_dir).unwrap();
        let helper = fake_helper(
            "printf 'audio' > '晴天 [BV1xx411c7mD].m4a'\nprintf '\"%s/晴天 [BV1xx411c7mD].m4a\"\\n' \"$(pwd -P)\"",
        );
        let jobs = DownloadJobs::default();
        let (job_id, _) = jobs.begin("BV1xx411c7mD").unwrap();
        let path = audio(
            &jobs,
            job_id,
            &helper.path,
            &symlink_dir,
            "https://example.com/BV1xx411c7mD",
            None,
        )
        .expect("符号链接目录下的真实文件路径应被识别");
        assert_eq!(
            path.file_name().and_then(|n| n.to_str()),
            Some("晴天 [BV1xx411c7mD].m4a")
        );
        assert!(path.is_file());
    }

    #[test]
    fn 目录内指向外部文件的符号链接会被拒绝() {
        let outside = temp_dir("outside");
        let secret = outside.path().join("secret.m4a");
        std::fs::write(&secret, b"secret").unwrap();
        let dir = temp_dir("escape");
        let escape_link = dir.path().join("escape.m4a");
        std::os::unix::fs::symlink(&secret, &escape_link).unwrap();
        let helper = fake_helper("printf '\"escape.m4a\"\\n'");
        let jobs = DownloadJobs::default();
        let (job_id, _) = jobs.begin("BV1ESCAPE01").unwrap();
        let err = audio(
            &jobs,
            job_id,
            &helper.path,
            dir.path(),
            "https://example.com/BV1ESCAPE01",
            None,
        )
        .expect_err("指向下载目录外部的符号链接必须被拒绝");
        assert!(err.to_string().contains("未返回下载文件"));
    }

    #[test]
    fn find_in_跳过不可执行文件() {
        let first = temp_dir("nonexec");
        let second = temp_dir("exec");
        let bad = first.path().join(super::HELPER_NAME);
        let good = second.path().join(super::HELPER_NAME);
        std::fs::write(&bad, b"#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&bad, std::fs::Permissions::from_mode(0o644)).unwrap();
        std::fs::write(&good, b"#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&good, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(
            super::find_in([first.path().to_path_buf(), second.path().to_path_buf()]),
            Some(good)
        );
    }

    #[test]
    fn 发布模式默认禁用_path_扫描且需显式环境变量开启() {
        use std::ffi::OsStr;

        assert!(!super::allow_path_helper_scan_with(false, None));
        assert!(!super::allow_path_helper_scan_with(false, Some(OsStr::new("0"))));
        assert!(!super::allow_path_helper_scan_with(false, Some(OsStr::new("true"))));
        assert!(super::allow_path_helper_scan_with(false, Some(OsStr::new("1"))));
        assert!(super::allow_path_helper_scan_with(true, None));

        let bin_dir = temp_dir("path-helper");
        let helper = bin_dir.path().join(super::HELPER_NAME);
        std::fs::write(&helper, b"#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755)).unwrap();
        let path_env = bin_dir.path().as_os_str().to_os_string();
        assert_eq!(super::find_in_path(Some(&path_env), false), None);
        assert_eq!(super::find_in_path(Some(&path_env), true), Some(helper));
    }

    #[test]
    fn 超长_stdout_只保留尾部完整文件路径行() {
        let dir = temp_dir("stdout-tail");
        let helper = fake_helper(
            "dd if=/dev/zero bs=1024 count=1100 2>/dev/null | tr '\\0' 'x'\nprintf '\\n'\nprintf 'audio' > 'tail.m4a'\nprintf '\"%s/tail.m4a\"\\n' \"$(pwd -P)\"",
        );
        let jobs = DownloadJobs::default();
        let (job_id, _) = jobs.begin("BV1TAIL0001").unwrap();
        let path = audio(
            &jobs,
            job_id,
            &helper.path,
            dir.path(),
            "https://example.com/BV1TAIL0001",
            None,
        )
        .expect("超过 1 MiB 前缀输出后仍应解析末尾 JSON 路径");
        assert_eq!(path.file_name().and_then(|n| n.to_str()), Some("tail.m4a"));
    }

    #[test]
    fn 超过总时限时终止子进程并返回超时错误() {
        let dir = temp_dir("wall-timeout");
        let helper = fake_helper("sleep 30");
        let jobs = DownloadJobs::default();
        let (job_id, _) = jobs.begin("BV1WALLTIME").unwrap();
        let start = std::time::Instant::now();
        let err = super::audio_with_limits(
            &jobs,
            job_id,
            &helper.path,
            dir.path(),
            "https://example.com/BV1WALLTIME",
            None,
            std::time::Duration::from_millis(200),
            std::time::Duration::from_secs(10),
        )
        .expect_err("超过总时限应报错");
        assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
        assert!(err.to_string().contains("超时"), "{err}");
        assert!(start.elapsed() < std::time::Duration::from_secs(2));
    }

    #[test]
    fn 无进展超时会终止挂起进程而持续写入的进程不受影响() {
        let silent_dir = temp_dir("idle-silent");
        let silent = fake_helper("sleep 30");
        let jobs = DownloadJobs::default();
        let (job_id, _) = jobs.begin("BV1IDLESTOP").unwrap();
        let start = std::time::Instant::now();
        let err = super::audio_with_limits(
            &jobs,
            job_id,
            &silent.path,
            silent_dir.path(),
            "https://example.com/BV1IDLESTOP",
            None,
            std::time::Duration::from_secs(10),
            std::time::Duration::from_millis(250),
        )
        .expect_err("无进展挂起应触发空闲超时");
        assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
        assert!(err.to_string().contains("无进展"), "{err}");
        assert!(start.elapsed() < std::time::Duration::from_secs(2));

        let active_dir = temp_dir("idle-active");
        let mut active_cmd = std::process::Command::new("/bin/sh");
        active_cmd
            .current_dir(active_dir.path())
            .args([
                "-c",
                "printf 'start' > 'song.part'; for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16; do sleep 0.06; printf 'chunk' >> 'song.part'; done; mv 'song.part' 'active.m4a'",
            ]);
        let (job_id2, _) = jobs.begin("BV1IDLELIVE").unwrap();
        let active_start = std::time::Instant::now();
        let status = jobs
            .wait_for_with_limits(
                job_id2,
                active_cmd,
                std::time::Duration::from_secs(10),
                std::time::Duration::from_millis(800),
                Some(active_dir.path()),
                None,
            )
            .expect("持续写入的进程不应被空闲超时误杀");
        assert!(status.success(), "持续写入进程应正常退出：{status}");
        assert!(
            active_start.elapsed() >= std::time::Duration::from_millis(800),
            "持续写入样例应跨越空闲超时窗口以证明超时被重置，实际 {:?}",
            active_start.elapsed()
        );
        assert!(active_dir.path().join("active.m4a").is_file());
    }

    #[test]
    fn shutdown_有超时上限且不会因卡住的任务死锁() {
        let jobs = std::sync::Arc::new(DownloadJobs::default());
        let (job_id, _) = jobs.begin("BV1STUCKJOB").unwrap();
        let (started_tx, started_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let jobs_bg = jobs.clone();
        let handle = std::thread::spawn(move || {
            jobs_bg.run_job("BV1STUCKJOB".into(), job_id, || {
                started_tx.send(()).unwrap();
                let _ = release_rx.recv();
            });
        });
        started_rx.recv().unwrap();
        let start = std::time::Instant::now();
        jobs.shutdown_with_timeout(std::time::Duration::from_millis(120));
        assert!(
            start.elapsed() < std::time::Duration::from_secs(1),
            "shutdown 应在超时上限内返回，实际 {:?}",
            start.elapsed()
        );
        let _ = release_tx.send(());
        handle.join().unwrap();
    }

    #[test]
    fn shutdown_会终止进行中的子进程并及时返回() {
        let dir = temp_dir("shutdown-child");
        let helper = fake_helper("printf 'on' > started.part\nsleep 30");
        let jobs = std::sync::Arc::new(DownloadJobs::default());
        let (job_id, _) = jobs.begin("BV1SHUTDOWN").unwrap();
        let jobs_bg = jobs.clone();
        let dir_bg = dir.path().to_owned();
        let helper_bg = helper.path.clone();
        let handle = std::thread::spawn(move || {
            let mut outcome = None;
            jobs_bg.run_job("BV1SHUTDOWN".into(), job_id, || {
                outcome = Some(audio(
                    &jobs_bg,
                    job_id,
                    &helper_bg,
                    &dir_bg,
                    "https://example.com/BV1SHUTDOWN",
                    None,
                ));
            });
            outcome.unwrap()
        });
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !dir.path().join("started.part").is_file() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(dir.path().join("started.part").is_file());
        let start = std::time::Instant::now();
        jobs.shutdown_with_timeout(std::time::Duration::from_secs(2));
        let err = handle.join().unwrap().unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::Interrupted);
        assert!(start.elapsed() < std::time::Duration::from_secs(2));
    }
}
