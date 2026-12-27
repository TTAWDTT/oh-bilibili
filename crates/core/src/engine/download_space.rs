use super::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const SETTING: &str = "download_space";
const MAX_RENAME_STEM_BYTES: usize = 200;

fn is_bidi_override(c: char) -> bool {
    matches!(c, '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
pub struct DownloadPolicy {
    pub limit_mib: u32,
    pub keep_recent: u32,
}

#[derive(Serialize)]
pub struct DownloadSpace {
    pub policy: DownloadPolicy,
    pub sizes: BTreeMap<String, u64>,
    pub heard: Vec<String>,
}

fn sizes(items: &[DownloadView], exclude_key: Option<&str>) -> BTreeMap<String, u64> {
    items
        .iter()
        .filter(|item| exclude_key.is_none_or(|key| item.key != key))
        .filter_map(|item| {
            let metadata = std::fs::symlink_metadata(item.path.as_ref()?).ok()?;
            (!metadata.file_type().is_symlink() && metadata.is_file())
                .then(|| (item.key.clone(), metadata.len()))
        })
        .collect()
}

impl DownloadPolicy {
    pub(super) fn remaining(&self, items: &[DownloadView], exclude_key: Option<&str>) -> Option<u64> {
        (self.limit_mib > 0).then(|| {
            (u64::from(self.limit_mib) * 1_048_576)
                .saturating_sub(sizes(items, exclude_key).values().sum::<u64>())
        })
    }
}

pub(super) fn older_episodes(
    follows: &[crate::season_follow::StoredSeasonFollow],
    keep: u32,
) -> HashSet<&str> {
    let mut older = HashSet::new();
    let mut protected = HashSet::new();
    if keep == 0 {
        return older;
    }
    for follow in follows {
        if follow.work_count != Some(follow.episodes.len())
            || follow.episodes.iter().any(|e| e.published_at.is_none())
        {
            protected.extend(follow.episodes.iter().map(|e| e.key.as_str()));
            continue;
        }
        let mut episodes: Vec<_> = follow.episodes.iter().collect();
        episodes.sort_by_key(|e| e.published_at);
        let split = episodes.len().saturating_sub(keep as usize);
        older.extend(episodes[..split].iter().map(|e| e.key.as_str()));
        protected.extend(episodes[split..].iter().map(|e| e.key.as_str()));
    }
    older.retain(|key| !protected.contains(key));
    older
}

pub fn windows_device_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|n| {
                matches!(
                    n,
                    "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
                )
            })
}

impl Engine {
    pub(super) fn download_policy(&self) -> Result<DownloadPolicy, WireError> {
        match self.library.get_setting(SETTING)? {
            Some(text) => {
                serde_json::from_str(&text).map_err(|e| WireError::internal(e.to_string()))
            }
            None => Ok(DownloadPolicy::default()),
        }
    }

    pub(super) fn allowed_download(
        &self,
        key: &str,
        items: &[DownloadView],
        exclude_self: bool,
    ) -> Result<Option<u64>, WireError> {
        let policy = self.download_policy()?;
        if policy.keep_recent > 0 {
            let follows = crate::season_follow::load(&self.library)?;
            let (base, _) = download_part(key).unwrap_or((key, 1));
            if older_episodes(&follows, policy.keep_recent).contains(base) {
                return Err(WireError::input(
                    "keep_recent",
                    "这期早于合集保留范围，可在下载空间设置中调整",
                ));
            }
        }
        Ok(policy.remaining(items, exclude_self.then_some(key)))
    }

    pub fn download_space(&self) -> Result<DownloadSpace, WireError> {
        let items = self.downloads();
        let sizes = sizes(&items, None);
        let current = self.snapshot();

        let mut heard = Vec::new();
        for item in items.iter().filter(|item| item.state == "done") {
            if current.local
                && current.phase != "ended"
                && current
                    .track
                    .as_ref()
                    .is_some_and(|t| t.key.as_opaque() == item.key)
            {
                continue;
            }
            let (base, page) = download_part(&item.key).unwrap_or((&item.key, 1));
            if self.library.heard_part(base, page)?
                || (item.key != base && self.library.heard_part(&item.key, 1)?)
            {
                heard.push(item.key.clone());
            }
        }
        Ok(DownloadSpace {
            policy: self.download_policy()?,
            sizes,
            heard,
        })
    }

    pub fn set_download_policy(&self, policy: DownloadPolicy) -> Result<(), WireError> {
        {
            let _downloads = lock(&self.downloads);
            self.library.set_setting(
                SETTING,
                &serde_json::to_string(&policy).map_err(|e| WireError::internal(e.to_string()))?,
            )?;
        }
        self.trim_older_downloads(
            &crate::season_follow::load(&self.library)?,
            policy.keep_recent,
        )
    }

    pub(super) fn trim_older_downloads(
        &self,
        follows: &[crate::season_follow::StoredSeasonFollow],
        keep: u32,
    ) -> Result<(), WireError> {
        if keep == 0 {
            return Ok(());
        }
        let old = older_episodes(follows, keep);

        let current = self.snapshot();
        for item in self.downloads() {
            let (base, _) = download_part(&item.key).unwrap_or((&item.key, 1));
            if item.state == "done"
                && old.contains(base)
                && !(current.local
                    && current.phase != "ended"
                    && current
                        .track
                        .as_ref()
                        .is_some_and(|t| t.key.as_opaque() == item.key))
            {
                self.download_delete_audio(&item.key)?;
                self.emit(AppEvent::DownloadsChanged);
            }
        }
        Ok(())
    }

    pub fn rename_download(&self, key: &str, name: &str) -> Result<(), WireError> {
        let cleaned: String = name
            .chars()
            .filter(|&c| c != '\x7f' && !is_bidi_override(c))
            .collect();
        let name = cleaned.trim();
        if name.len() > MAX_RENAME_STEM_BYTES {
            return Err(WireError::input("name", "文件名过长，请控制在 200 字节以内"));
        }
        if name.is_empty()
            || name.ends_with('.')
            || windows_device_name(name)
            || name
                .chars()
                .any(|c| c.is_control() || r#"<>:"/\|?*"#.contains(c))
        {
            return Err(WireError::input("name", "请输入不含路径或特殊符号的文件名"));
        }
        let _rename_guard = lock(&self.rename_gate);
        let (old, old_text) = {
            let items = lock(&self.downloads);
            let item = items
                .iter()
                .find(|item| item.key == key && item.state == "done")
                .ok_or_else(|| WireError::input("key", "没有这条已完成的下载"))?;
            let path = item
                .path
                .as_deref()
                .ok_or_else(|| WireError::input("key", "没有音频文件"))?;
            (PathBuf::from(path), path.to_owned())
        };
        let Some(canonical_old) =
            super::downloads::contained_download_path(&old, &self.downloads_dir)
        else {
            return Err(WireError::input("key", "下载文件路径超出下载目录范围"));
        };
        let mut filename = std::ffi::OsString::from(name);
        if let Some(ext) = old.extension() {
            filename.push(".");
            filename.push(ext);
        }
        let new = old.with_file_name(filename);
        if new.parent().and_then(|p| std::fs::canonicalize(p).ok()).as_deref()
            != canonical_old.parent()
        {
            return Err(WireError::input("key", "下载文件路径超出下载目录范围"));
        }
        if new == old {
            return Ok(());
        }
        let case_only = match std::fs::symlink_metadata(&new) {
            Ok(meta) => {
                if meta.file_type().is_symlink() || !super::downloads::same_existing_path(&old, &new)
                {
                    return Err(WireError::input("name", "同名文件已经存在"));
                }
                true
            }
            Err(_) => false,
        };
        let used_hard_link = if case_only {
            std::fs::rename(&old, &new)
                .map_err(|e| WireError::internal(format!("无法改名：{e}")))?;
            false
        } else {
            match std::fs::hard_link(&old, &new) {
                Ok(()) => true,
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                    return Err(WireError::input("name", "同名文件已经存在"));
                }
                Err(err) if is_hard_link_unsupported(&err) => {
                    if std::fs::symlink_metadata(&new).is_ok() {
                        return Err(WireError::input("name", "同名文件已经存在"));
                    }
                    std::fs::rename(&old, &new)
                        .map_err(|e| WireError::internal(format!("无法改名：{e}")))?;
                    false
                }
                Err(err) => return Err(WireError::internal(format!("无法改名：{err}"))),
            }
        };
        let text = new.to_string_lossy().into_owned();
        let outcome = {
            let mut items = lock(&self.downloads);
            let still_matches = items
                .iter()
                .any(|item| item.key == key && item.state == "done" && item.path.as_deref() == Some(&old_text));
            if !still_matches {
                Ok(false)
            } else {
                let res = self.library.update_download_path_if(key, &old_text, &text);
                if matches!(res, Ok(true)) {
                    if let Some(item) = items.iter_mut().find(|item| {
                        item.key == key
                            && item.state == "done"
                            && item.path.as_deref() == Some(&old_text)
                    }) {
                        item.path = Some(text);
                    }
                }
                res
            }
        };
        match outcome {
            Ok(true) => {}
            Ok(false) => {
                let rollback = if used_hard_link {
                    std::fs::remove_file(&new)
                } else {
                    std::fs::rename(&new, &old)
                };
                if let Err(error) = rollback {
                    if error.kind() != std::io::ErrorKind::NotFound {
                        eprintln!("改名期间记录已变更，回滚文件失败（{}）：{error}", new.display());
                    }
                }
                return Err(WireError::input("key", "下载状态已变更，请重试"));
            }
            Err(err) => {
                let rollback = if used_hard_link {
                    std::fs::remove_file(&new)
                } else {
                    std::fs::rename(&new, &old)
                };
                rollback
                    .map_err(|e| WireError::internal(format!("文件已改名，但记录更新失败：{e}")))?;
                return Err(err.into());
            }
        }
        if used_hard_link {
            if let Err(error) = std::fs::remove_file(&old) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    eprintln!("清理改名前的旧文件失败（{}）：{error}", old.display());
                }
            }
        }
        self.emit(AppEvent::DownloadsChanged);
        Ok(())
    }
}

fn is_hard_link_unsupported(err: &std::io::Error) -> bool {
    if matches!(
        err.kind(),
        std::io::ErrorKind::Unsupported | std::io::ErrorKind::PermissionDenied
    ) {
        return true;
    }
    #[cfg(windows)]
    {
        // ERROR_INVALID_FUNCTION (1), ERROR_NOT_SUPPORTED (50), ERROR_INVALID_PARAMETER (87)
        return matches!(err.raw_os_error(), Some(1 | 50 | 87));
    }
    #[cfg(any(target_os = "linux", target_os = "android"))]
    {
        return matches!(err.raw_os_error(), Some(1 | 22 | 95));
    }
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly",
    ))]
    {
        return matches!(err.raw_os_error(), Some(1 | 22 | 45));
    }
    #[cfg(not(any(
        windows,
        target_os = "linux",
        target_os = "android",
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly",
    )))]
    {
        false
    }
}

pub(super) fn accept_download(
    path: &Path,
    target: PathBuf,
    view_key: &str,
    available: Option<u64>,
    retry_path: Option<&Path>,
) -> std::io::Result<PathBuf> {
    let same_key_file = super::downloads::download_key_of(&target)
        .is_some_and(|(key, _)| key == view_key);
    let can_overwrite = retry_path == Some(target.as_path()) || same_key_file;
    if std::fs::symlink_metadata(&target).is_ok() && !can_overwrite {
        return Err(std::io::Error::other("下载目录已有同名文件"));
    }
    let bytes = path.metadata()?.len();
    if available.is_some_and(|limit| bytes > limit) {
        return Err(std::io::Error::other("下载空间不足，请清理文件或调高上限"));
    }
    if can_overwrite {
        std::fs::rename(path, &target)?;
    } else {
        match std::fs::hard_link(path, &target) {
            Ok(()) => {
                if let Err(error) = std::fs::remove_file(path) {
                    if error.kind() != std::io::ErrorKind::NotFound {
                        eprintln!("清理临时下载文件失败（{}）：{error}", path.display());
                    }
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err(std::io::Error::other("下载目录已有同名文件"));
            }
            Err(error) if is_hard_link_unsupported(&error) => {
                if std::fs::symlink_metadata(&target).is_ok() {
                    return Err(std::io::Error::other("下载目录已有同名文件"));
                }
                std::fs::rename(path, &target)?;
            }
            Err(error) => return Err(error),
        }
    }
    if let Some(old) = retry_path.filter(|old| *old != target) {
        if let Some(safe_old) = target
            .parent()
            .and_then(|dir| super::downloads::contained_download_path(old, dir))
        {
            match std::fs::remove_file(&safe_old) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    // 新文件已落盘到目标路径，绝不能退回即将销毁的 staging 临时目录。
                    eprintln!("清理旧下载文件失败（{}）：{error}", old.display());
                }
            }
        }
    }
    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::AppEvent;

    #[test]
    fn accept_download_拦截重名和超额并允许同键覆盖() {
        let dir = tempfile::Builder::new()
            .prefix("bilimusic-dlspace-")
            .tempdir()
            .unwrap();
        let src = dir.path().join("staged.m4a");
        std::fs::write(&src, b"1234567890").unwrap();
        let occupied = dir.path().join("other [BV1OTHER0001].m4a");
        std::fs::write(&occupied, b"keep").unwrap();

        let err = accept_download(&src, occupied.clone(), "BV1TARGET001", Some(100), None)
            .expect_err("异键重名文件不能被覆盖");
        assert!(err.to_string().contains("同名文件"));

        let target = dir.path().join("song [BV1TARGET001].m4a");
        let err = accept_download(&src, target.clone(), "BV1TARGET001", Some(4), None)
            .expect_err("超额文件必须被拦截");
        assert!(err.to_string().contains("空间不足"));

        std::fs::write(&target, b"old").unwrap();
        let accepted = accept_download(&src, target.clone(), "BV1TARGET001", Some(100), None)
            .expect("同键文件应允许覆盖");
        assert_eq!(accepted, target);
        assert_eq!(std::fs::read(&target).unwrap(), b"1234567890");

        // 旧 retry_path 删除失败时，新落盘的 target 必须保留且返回成功。
        let retry_src = dir.path().join("staged2.m4a");
        std::fs::write(&retry_src, b"new-audio-bytes").unwrap();
        let unremovable_old = dir.path().join("old-dir");
        std::fs::create_dir(&unremovable_old).unwrap();
        let accepted = accept_download(
            &retry_src,
            target.clone(),
            "BV1TARGET001",
            Some(100),
            Some(&unremovable_old),
        )
        .expect("旧文件删除失败不得回滚销毁新文件");
        assert_eq!(accepted, target);
        assert_eq!(std::fs::read(&target).unwrap(), b"new-audio-bytes");

        // remaining 排除正在重试替换的自身旧文件。
        let big = dir.path().join("big.m4a");
        std::fs::write(&big, vec![0u8; 6 * 1_048_576]).unwrap();
        let views = vec![DownloadView {
            key: "BV1RETRY0001".into(),
            title: "retry".into(),
            cover: None,
            state: "failed".into(),
            progress: 0.0,
            path: Some(big.to_string_lossy().into_owned()),
            error: Some("err".into()),
        }];
        let policy = DownloadPolicy {
            limit_mib: 10,
            keep_recent: 0,
        };
        assert_eq!(policy.remaining(&views, None), Some(4 * 1_048_576));
        assert_eq!(policy.remaining(&views, Some("BV1RETRY0001")), Some(10 * 1_048_576));
        assert_eq!(super::super::downloads::download_part("BV1xx411c7mD_p+2"), None);
        assert_eq!(super::super::downloads::download_part("BV1xx411c7mD_p01"), None);
        assert_eq!(super::super::downloads::download_part("BV1xx411c7mD_p02"), None);
        assert_eq!(
            super::super::downloads::download_part("BV1xx411c7mD_p2"),
            Some(("BV1xx411c7mD", 2))
        );
    }

    #[test]
    fn rename_download_支持仅改大小写拒绝非法名并广播变更事件() {
        let dir = tempfile::Builder::new()
            .prefix("bilimusic-rename-")
            .tempdir()
            .unwrap();
        let dl_dir = dir.path().join("downloads");
        std::fs::create_dir_all(&dl_dir).unwrap();
        let engine = Engine::open_offline(&dir.path().join("library.sqlite"), dl_dir.clone())
            .expect("offline engine");

        let file = dl_dir.join("song [BV1CASE00001].m4a");
        std::fs::write(&file, b"audio").unwrap();
        let track = Track {
            key: TrackKey::from_provider("BV1CASE00001"),
            title: "song".into(),
            artist: "artist".into(),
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
        engine
            .library
            .save_download(&track, Some(file.to_str().unwrap()), "done", None)
            .unwrap();
        engine.restore_downloads();

        assert!(engine.rename_download("BV1CASE00001", "CON").is_err());
        assert!(engine.rename_download("BV1CASE00001", "COM0").is_err());
        assert!(engine.rename_download("BV1CASE00001", "lpt0.m4a").is_err());
        assert!(engine.rename_download("BV1CASE00001", "bad/name").is_err());

        let mut rx = engine.subscribe();
        engine
            .rename_download("BV1CASE00001", "Song [BV1CASE00001]")
            .expect("仅改大小写不应被误报同名文件已存在");

        let expected = dl_dir.join("Song [BV1CASE00001].m4a");
        assert!(expected.is_file());
        let found = engine
            .downloads()
            .into_iter()
            .find(|item| item.key == "BV1CASE00001")
            .unwrap();
        assert_eq!(found.path.as_deref(), expected.to_str());
        assert!(matches!(rx.try_recv(), Ok(AppEvent::DownloadsChanged)));

        // 目标已存在普通文件或悬空软链接时必须拒绝覆盖。
        let occupied = dl_dir.join("taken.m4a");
        std::fs::write(&occupied, b"other").unwrap();
        assert!(engine.rename_download("BV1CASE00001", "taken").is_err());
        assert_eq!(std::fs::read(&occupied).unwrap(), b"other");

        #[cfg(unix)]
        {
            let dangling = dl_dir.join("dangling.m4a");
            std::os::unix::fs::symlink(dl_dir.join("missing-target.m4a"), &dangling).unwrap();
            assert!(engine.rename_download("BV1CASE00001", "dangling").is_err());
            let staged = dl_dir.join("staged.m4a");
            std::fs::write(&staged, b"new").unwrap();
            assert!(accept_download(&staged, dangling.clone(), "BV1OTHER0001", None, None).is_err());
            assert!(std::fs::symlink_metadata(&dangling).is_ok());
        }
    }

    #[test]
    fn rename_download_限制字节长度清洗特殊控制符并拦截目录越界() {
        let dir = tempfile::Builder::new()
            .prefix("bilimusic-rename-sec-")
            .tempdir()
            .unwrap();
        let dl_dir = dir.path().join("downloads");
        std::fs::create_dir_all(&dl_dir).unwrap();
        let engine = Engine::open_offline(&dir.path().join("library.sqlite"), dl_dir.clone())
            .expect("offline engine");

        let file = dl_dir.join("origin.m4a");
        std::fs::write(&file, b"audio").unwrap();
        let track = Track {
            key: TrackKey::from_provider("BV1RSEC00001"),
            title: "origin".into(),
            artist: "artist".into(),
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
        engine
            .library
            .save_download(&track, Some(file.to_str().unwrap()), "done", None)
            .unwrap();
        engine.restore_downloads();

        // 超过 200 UTF-8 字节必须被拒绝（含 ASCII 与多字节中文）。
        let too_long_ascii = "a".repeat(201);
        assert!(engine.rename_download("BV1RSEC00001", &too_long_ascii).is_err());
        let too_long_cjk = "歌".repeat(67); // 201 UTF-8 bytes
        assert!(engine.rename_download("BV1RSEC00001", &too_long_cjk).is_err());

        // 恰好 200 字节应允许。
        let max_ascii = "b".repeat(200);
        engine
            .rename_download("BV1RSEC00001", &max_ascii)
            .expect("200 字节文件名应允许");
        assert!(dl_dir.join(format!("{max_ascii}.m4a")).is_file());

        // \x7f 与 BiDi 控制字符应被剥离，剥离后变空或成非法名时拒绝。
        assert!(engine.rename_download("BV1RSEC00001", "\x7f\u{202E}\u{2066}   ").is_err());
        assert!(engine.rename_download("BV1RSEC00001", "CON\u{202E}").is_err());
        engine
            .rename_download("BV1RSEC00001", "clean\x7f\u{202A}\u{202E}\u{2066}\u{2069}name")
            .expect("剥离 \\x7f 和 BiDi 字符后应成功改名");
        let sanitized = dl_dir.join("cleanname.m4a");
        assert!(sanitized.is_file());
        let current = engine
            .downloads()
            .into_iter()
            .find(|item| item.key == "BV1RSEC00001")
            .unwrap();
        assert_eq!(current.path.as_deref(), sanitized.to_str());

        // 指向下载目录外部的存储路径必须被拒绝改名。
        let outside = dir.path().join("outside.m4a");
        std::fs::write(&outside, b"secret").unwrap();
        lock(&engine.downloads).push(DownloadView {
            key: "BV1OUTRN0001".into(),
            title: "out".into(),
            cover: None,
            state: "done".into(),
            progress: 1.0,
            path: Some(outside.to_string_lossy().into_owned()),
            error: None,
        });
        assert!(engine.rename_download("BV1OUTRN0001", "renamed").is_err());
        assert!(outside.is_file());
        assert!(!dir.path().join("renamed.m4a").exists());

        #[cfg(unix)]
        {
            let symlink_old = dl_dir.join("sym.m4a");
            std::os::unix::fs::symlink(&outside, &symlink_old).unwrap();
            lock(&engine.downloads).push(DownloadView {
                key: "BV1SYMRN0001".into(),
                title: "sym".into(),
                cover: None,
                state: "done".into(),
                progress: 1.0,
                path: Some(symlink_old.to_string_lossy().into_owned()),
                error: None,
            });
            assert!(engine.rename_download("BV1SYMRN0001", "sym-renamed").is_err());
            assert!(std::fs::symlink_metadata(&symlink_old).is_ok());
            assert!(!dl_dir.join("sym-renamed.m4a").exists());
        }

        assert!(is_hard_link_unsupported(&std::io::Error::new(
            std::io::ErrorKind::Unsupported,
            "unsupported",
        )));
        #[cfg(windows)]
        for code in [1, 50, 87] {
            assert!(is_hard_link_unsupported(&std::io::Error::from_raw_os_error(code)));
        }
    }
}
