use command_group::{CommandGroup, GroupChild};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Condvar, Mutex};
use std::time::Duration;

const STAGING_DIR: &str = ".oh-bilibili-downloads";
const JOB_PREFIX: &str = "job-";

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
        if let Some(mut child) = self.child.take() {
            let _ = child.kill();
            let _ = child.wait();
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
        let mut state = super::engine::lock(&self.state);
        state.closing = true;
        state.active_by_key.clear();
        for (_, mut child) in state.children.drain() {
            let _ = child.kill();
            if let Err(error) = child.wait() {
                eprintln!("等待下载进程退出失败：{error}");
            }
        }
        self.finished.notify_all();
        while state.active > 0 {
            state = self.finished.wait(state).unwrap_or_else(|error| error.into_inner());
        }
    }

    fn wait_for(&self, job_id: u64, mut command: Command) -> io::Result<std::process::ExitStatus> {
        let mut state = super::engine::lock(&self.state);
        if state.closing {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "应用正在退出"));
        }
        if state.cancelled.contains(&job_id) {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "下载已取消"));
        }
        let mut group = command.group();
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            group.creation_flags(CREATE_NO_WINDOW);
        }
        let child = group.spawn()?;
        state.children.insert(job_id, child);

        loop {
            if state.closing || state.cancelled.contains(&job_id) {
                let owned = state.children.remove(&job_id);
                let reason = if state.closing { "应用正在退出" } else { "下载已取消" };
                if let Some(mut child) = owned {
                    drop(state);
                    let _ = child.kill();
                    let _ = child.wait();
                } else {
                    // 子进程已交给 CancelledChild 在锁外终止：等它真正退出后再返回，
                    // 避免外层 worker 提前删除暂存目录或让 shutdown 提前放行。
                    while state.killing.contains(&job_id) {
                        state = self.finished.wait(state).unwrap_or_else(|error| error.into_inner());
                    }
                }
                return Err(io::Error::new(io::ErrorKind::Interrupted, reason));
            }
            let Some(child) = state.children.get_mut(&job_id) else {
                while state.killing.contains(&job_id) {
                    state = self.finished.wait(state).unwrap_or_else(|error| error.into_inner());
                }
                let reason = if state.closing { "应用正在退出" } else { "下载已取消" };
                return Err(io::Error::new(io::ErrorKind::Interrupted, reason));
            };
            match child.try_wait() {
                Ok(None) => {
                    (state, _) = self.finished.wait_timeout(state, Duration::from_millis(25))
                        .unwrap_or_else(|error| error.into_inner());
                }
                Ok(Some(status)) => {
                    state.children.remove(&job_id);
                    return Ok(status);
                }
                Err(error) => {
                    let mut child = state.children.remove(&job_id).unwrap();
                    drop(state);
                    let _ = child.kill();
                    let _ = child.wait();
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
            if entry.file_name().to_string_lossy().starts_with(JOB_PREFIX)
                && entry.file_type()?.is_dir()
            {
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

pub fn find_helper() -> Option<PathBuf> {
    if let Ok(exe) = std::env::current_exe() {
        let dir = exe.parent()?;
        let bundled = [
            dir.to_path_buf(),
            dir.join("resources"),
            dir.join("../Resources"),
        ];
        if let Some(helper) = find_in(bundled) {
            return Some(helper);
        }
    }

    #[cfg(debug_assertions)]
    if let Some(helper) = find_in([Path::new(env!("CARGO_MANIFEST_DIR")).join("../../resources")]) {
        return Some(helper);
    }

    find_in(std::env::split_paths(&std::env::var_os("PATH")?).filter(|path| path.is_absolute()))
}

fn find_in(dirs: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    dirs.into_iter()
        .map(|dir| dir.join(HELPER_NAME))
        .find(|path| path.is_file())
}

pub fn audio(jobs: &DownloadJobs, job_id: u64, helper: &Path, dir: &Path, url: &str, available: Option<u64>) -> io::Result<PathBuf> {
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
    let status = jobs.wait_for(job_id, command)?;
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

    stdout.seek(SeekFrom::Start(0))?;
    let mut output = Vec::new();
    stdout.read_to_end(&mut output)?;
    let output_path = output
        .split(|&byte| byte == b'\n')
        .rev()
        .find_map(|line| {
            let name: PathBuf = serde_json::from_slice(line).ok()?;
            let path = dir.join(name);
            (path.parent() == Some(dir) && path.is_file()).then_some(path)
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

    fn fnv1a_64(bytes: &[u8]) -> u64 {
        let mut hash = 0xcbf2_9ce4_8422_2325u64;
        for &byte in bytes {
            hash ^= u64::from(byte);
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
        hash
    }

    fn fake_helper(body: &str) -> PathBuf {
        let script = format!("#!/bin/sh\n{body}\n");
        let bytes = script.as_bytes();
        let hash = fnv1a_64(bytes);
        let path = std::env::temp_dir().join(format!("oh-bilibili-test-dl-helper-{hash:016x}.sh"));
        let ready = |p: &std::path::Path| {
            std::fs::metadata(p)
                .map(|m| m.permissions().mode() & 0o111 != 0)
                .unwrap_or(false)
                && std::fs::read(p).ok().as_deref() == Some(bytes)
        };
        if !ready(&path) {
            let tmp = std::env::temp_dir().join(format!(
                "oh-bilibili-test-dl-helper-{hash:016x}-{}.tmp",
                std::process::id()
            ));
            std::fs::write(&tmp, bytes).unwrap();
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o755)).unwrap();
            if let Err(err) = std::fs::rename(&tmp, &path) {
                let _ = std::fs::remove_file(&tmp);
                assert!(ready(&path), "写入下载测试脚本失败：{err}");
            }
        }
        path
    }

    #[test]
    fn 下载助手返回的文件路径能被认出来() {
        let dir = temp_dir("ok");
        let helper = fake_helper(
            "printf 'audio' > '晴天 [BV1xx411c7mD].m4a'\nprintf '%s\\n' '\"晴天 [BV1xx411c7mD].m4a\"'",
        );
        let jobs = DownloadJobs::default();
        let (job_id, _) = jobs.begin("BV1xx411c7mD").unwrap();
        let path = audio(&jobs, job_id, &helper, dir.path(), "https://example.com/BV1xx411c7mD", None).unwrap();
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
        let _ = audio(&jobs, job_id, &helper, dir.path(), "https://example.com/BV1xx411c7mD", None).unwrap();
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
        let err = audio(&jobs, job_id, &helper, dir.path(), "https://example.com/BV1xx411c7mD", None).unwrap_err();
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
        let helper_bg = helper.clone();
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
}
