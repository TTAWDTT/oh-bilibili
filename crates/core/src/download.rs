use command_group::{CommandGroup, GroupChild};
use std::collections::HashMap;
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
    children: HashMap<u32, GroupChild>,
}

struct Job<'a>(&'a DownloadJobs);

impl Drop for Job<'_> {
    fn drop(&mut self) {
        let mut state = super::engine::lock(&self.0.state);
        state.active -= 1;
        self.0.finished.notify_all();
    }
}

impl DownloadJobs {
    pub fn run(&self, work: impl FnOnce()) {
        let mut state = super::engine::lock(&self.state);
        if state.closing {
            return;
        }
        state.active += 1;
        drop(state);
        let _job = Job(self);
        work();
    }

    pub fn shutdown(&self) {
        let mut state = super::engine::lock(&self.state);
        state.closing = true;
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

    fn wait_for(&self, mut command: Command) -> io::Result<std::process::ExitStatus> {
        let mut state = super::engine::lock(&self.state);
        if state.closing {
            return Err(io::Error::new(io::ErrorKind::Interrupted, "应用正在退出"));
        }
        let mut group = command.group();
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x08000000;
            group.creation_flags(CREATE_NO_WINDOW);
        }
        let child = group.spawn()?;
        let pid = child.id();
        state.children.insert(pid, child);

        while let Some(child) = state.children.get_mut(&pid) {
            match child.try_wait() {
                Ok(None) => {
                    (state, _) = self.finished.wait_timeout(state, Duration::from_millis(25))
                        .unwrap_or_else(|error| error.into_inner());
                }
                Ok(Some(status)) => {
                    state.children.remove(&pid);
                    return Ok(status);
                }
                Err(error) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    state.children.remove(&pid);
                    return Err(error);
                }
            }
        }
        Err(io::Error::new(io::ErrorKind::Interrupted, "应用正在退出"))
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

pub fn audio(jobs: &DownloadJobs, helper: &Path, dir: &Path, url: &str, available: Option<u64>) -> io::Result<PathBuf> {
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
    let status = jobs.wait_for(command)?;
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
    use std::path::{Path, PathBuf};

    fn temp_dir(tag: &str) -> PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "bilimusic-download-{tag}-{}-{stamp}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn fake_helper(dir: &Path, body: &str) -> PathBuf {
        let path = dir.join("yt-dlp");
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        path
    }

    #[test]
    fn 下载助手返回的文件路径能被认出来() {
        let dir = temp_dir("ok");
        let helper = fake_helper(
            &dir,
            "printf 'audio' > '晴天 [BV1xx411c7mD].m4a'\nprintf '%s\\n' '\"晴天 [BV1xx411c7mD].m4a\"'",
        );
        let path = audio(&DownloadJobs::default(), &helper, &dir, "https://example.com/BV1xx411c7mD", None).unwrap();
        assert_eq!(
            path.file_name().and_then(|n| n.to_str()),
            Some("晴天 [BV1xx411c7mD].m4a")
        );
        assert!(path.is_file());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn 下载助手限制可解码音频格式() {
        let dir = temp_dir("format");
        let helper = fake_helper(
            &dir,
            "printf '%s\\n' \"$@\" > args.txt\nprintf 'audio' > '晴天 [BV1xx411c7mD].m4a'\nprintf '%s\\n' '\"晴天 [BV1xx411c7mD].m4a\"'",
        );
        let _ = audio(&DownloadJobs::default(), &helper, &dir, "https://example.com/BV1xx411c7mD", None).unwrap();
        let args = std::fs::read_to_string(dir.join("args.txt")).unwrap();
        assert!(
            args.lines().any(|line| line == "ba[acodec^=mp4a]/ba[ext=m4a]"),
            "未限定 mp4a/m4a 音轨：{args}"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn 下载失败会带上助手输出() {
        let dir = temp_dir("fail");
        let helper = fake_helper(&dir, "echo 'HTTP 403' >&2\nexit 1");
        let err = audio(&DownloadJobs::default(), &helper, &dir, "https://example.com/BV1xx411c7mD", None).unwrap_err();
        let message = err.to_string();
        assert!(message.contains("HTTP 403"), "失败原因要可读：{message}");
        std::fs::remove_dir_all(&dir).ok();
    }
}
