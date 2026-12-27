#[cfg(windows)]
pub use windows::{open, reveal};

#[cfg(windows)]
mod windows {
    use std::ffi::OsStr;
    use std::io;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;
    use std::ptr::{null, null_mut};

    use windows_sys::Win32::System::Com::{
        CoInitializeEx, CoTaskMemFree, CoUninitialize, COINIT_APARTMENTTHREADED,
        COINIT_DISABLE_OLE1DDE,
    };
    use windows_sys::Win32::UI::Shell::{
        SHOpenFolderAndSelectItems, SHParseDisplayName, ShellExecuteW,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    pub fn open(target: &OsStr) -> io::Result<()> {
        if target.is_empty() || target.encode_wide().any(|u| u == 0) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "打开目标无效"));
        }
        let verb: Vec<u16> = OsStr::new("open").encode_wide().chain([0]).collect();
        let target: Vec<u16> = target.encode_wide().chain([0]).collect();
        with_com(move || {
            // The NUL-terminated UTF-16 verb and target stay alive for the Shell call.
            let status = unsafe {
                ShellExecuteW(
                    null_mut(),
                    verb.as_ptr(),
                    target.as_ptr(),
                    null(),
                    null(),
                    SW_SHOWNORMAL,
                )
            } as isize;
            if status <= 32 {
                return Err(io::Error::other(format!("ShellExecuteW: {status}")));
            }
            Ok(())
        })
    }

    pub fn reveal(path: &Path) -> io::Result<()> {
        let path: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
        with_com(move || {
            let mut item = null_mut();
            // The Shell owns the item allocation format. Free it after the selection call.
            unsafe {
                let status =
                    SHParseDisplayName(path.as_ptr(), null_mut(), &mut item, 0, null_mut());
                check_hresult("SHParseDisplayName", status)?;
                let status = SHOpenFolderAndSelectItems(item, 0, null(), 0);
                CoTaskMemFree(item.cast());
                check_hresult("SHOpenFolderAndSelectItems", status)
            }
        })
    }

    fn with_com(action: impl FnOnce() -> io::Result<()> + Send + 'static) -> io::Result<()> {
        std::thread::spawn(move || {
            let mode = (COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) as u32;
            // Balance successful COM initialization on a fresh STA thread.
            let status = unsafe { CoInitializeEx(null(), mode) };
            check_hresult("CoInitializeEx", status)?;
            let result = action();
            unsafe { CoUninitialize() };
            result
        })
        .join()
        .map_err(|_| io::Error::other("COM 线程异常退出"))?
    }

    fn check_hresult(api: &str, status: i32) -> io::Result<()> {
        if status < 0 {
            return Err(io::Error::other(format!("{api}: {status:#010x}")));
        }
        Ok(())
    }
}

#[cfg(not(windows))]
fn normalize_launcher_path(path: &std::path::Path) -> std::io::Result<std::borrow::Cow<'_, std::path::Path>> {
    if path.as_os_str().is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "路径不能为空",
        ));
    }
    if path.is_absolute() {
        return Ok(std::borrow::Cow::Borrowed(path));
    }
    if let Ok(abs) = std::fs::canonicalize(path) {
        return Ok(std::borrow::Cow::Owned(abs));
    }
    if let Ok(cwd) = std::env::current_dir() {
        return Ok(std::borrow::Cow::Owned(cwd.join(path)));
    }
    Ok(std::borrow::Cow::Owned(std::path::Path::new(".").join(path)))
}

#[cfg(not(windows))]
fn normalize_launcher_target(
    target: &std::ffi::OsStr,
) -> std::io::Result<std::borrow::Cow<'_, std::ffi::OsStr>> {
    if target.is_empty() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "打开目标不能为空",
        ));
    }
    if let Some(text) = target.to_str() {
        if text.starts_with("http://") || text.starts_with("https://") {
            return Ok(std::borrow::Cow::Borrowed(target));
        }
    }
    Ok(match normalize_launcher_path(std::path::Path::new(target))? {
        std::borrow::Cow::Borrowed(p) => std::borrow::Cow::Borrowed(p.as_os_str()),
        std::borrow::Cow::Owned(p) => std::borrow::Cow::Owned(p.into_os_string()),
    })
}

#[cfg(target_os = "macos")]
pub fn open(target: &std::ffi::OsStr) -> std::io::Result<()> {
    let target = normalize_launcher_target(target)?;
    wait_for_launcher(
        std::process::Command::new("/usr/bin/open")
            .arg("--")
            .arg(&*target),
    )
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn open(target: &std::ffi::OsStr) -> std::io::Result<()> {
    let target = normalize_launcher_target(target)?;
    let mut child = std::process::Command::new("xdg-open")
        .arg(&*target)
        .spawn()?;
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

#[cfg(target_os = "macos")]
pub fn reveal(path: &std::path::Path) -> std::io::Result<()> {
    let path = normalize_launcher_path(path)?;
    wait_for_launcher(
        std::process::Command::new("/usr/bin/open")
            .arg("-R")
            .arg("--")
            .arg(&*path),
    )
}

#[cfg(any(all(test, target_os = "macos"), not(any(windows, target_os = "macos"))))]
fn reveal_parent(path: &std::path::Path) -> std::io::Result<&std::path::Path> {
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("文件路径没有上级目录"))?;
    Ok(if parent.as_os_str().is_empty() {
        std::path::Path::new(".")
    } else {
        parent
    })
}

#[cfg(not(any(windows, target_os = "macos")))]
pub fn reveal(path: &std::path::Path) -> std::io::Result<()> {
    open(reveal_parent(path)?.as_os_str())
}

#[cfg(target_os = "macos")]
fn wait_for_launcher(command: &mut std::process::Command) -> std::io::Result<()> {
    let status = command.status()?;
    if status.success() {
        return Ok(());
    }
    let program = command.get_program().to_string_lossy();
    Err(std::io::Error::other(format!("{program} 返回失败状态（{status}）")))
}

#[cfg(all(test, target_os = "macos"))]
mod tests {
    use super::*;

    #[test]
    fn 相对文件名定位目录回退到当前目录() {
        assert_eq!(
            reveal_parent(std::path::Path::new("foo.m4a")).unwrap(),
            std::path::Path::new(".")
        );
        assert_eq!(
            reveal_parent(std::path::Path::new("/a/b")).unwrap(),
            std::path::Path::new("/a")
        );
        assert!(reveal_parent(std::path::Path::new("/")).is_err());
    }

    #[test]
    fn 系统启动器返回子进程失败() {
        let missing = std::env::current_exe().unwrap().join("不存在.m4a");

        for result in [open(missing.as_os_str()), reveal(&missing)] {
            let error = result.expect_err("open 应报告找不到文件");
            assert_eq!(
                error.to_string(),
                "/usr/bin/open 返回失败状态（exit status: 1）"
            );
        }
    }

    #[test]
    fn 破折号开头的相对路径不会被当作启动器参数() {
        let dash = std::ffi::OsStr::new("-h");
        let normalized = normalize_launcher_target(dash).unwrap();
        let rendered = normalized.to_string_lossy();
        assert!(!rendered.starts_with('-'), "归一化后不应以破折号开头：{rendered}");
        assert!(rendered.ends_with("/-h"), "应保留原文件名：{rendered}");

        let url = std::ffi::OsStr::new("https://www.bilibili.com/video/BV1xx411c7mD");
        assert_eq!(&*normalize_launcher_target(url).unwrap(), url);
        assert!(normalize_launcher_target(std::ffi::OsStr::new("")).is_err());

        for result in [open(dash), reveal(std::path::Path::new("-h"))] {
            let error = result.expect_err("-h 应被当作不存在的路径而不是帮助选项");
            assert_eq!(
                error.to_string(),
                "/usr/bin/open 返回失败状态（exit status: 1）"
            );
        }
    }
}
