use super::{Library, Result, StoreError};
use rusqlite::ErrorCode;
use std::fs;
use std::path::{Path, PathBuf};

impl Library {
    pub fn open_recovering(path: &Path) -> Result<(Self, Option<PathBuf>)> {
        match Self::open(path) {
            Ok(library) => Ok((library, None)),
            Err(StoreError::Sqlite(rusqlite::Error::SqliteFailure(error, _)))
                if matches!(error.code, ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase) =>
            {
                let backup = back_up_corrupt_database(path)?;
                Ok((Self::open(path)?, Some(backup)))
            }
            Err(error) => Err(error),
        }
    }
}

fn back_up_corrupt_database(path: &Path) -> Result<PathBuf> {
    let parent = path.parent().filter(|dir| !dir.as_os_str().is_empty()).unwrap_or(Path::new("."));
    let name = path.file_name().ok_or_else(|| StoreError::Invalid("缺少数据库文件名".into()))?;
    let backup = tempfile::Builder::new().prefix("library-corrupt-").tempdir_in(parent)?;
    let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
    for suffix in ["-wal", "-shm", ""] {
        let mut filename = name.to_os_string();
        filename.push(suffix);
        let source = parent.join(&filename);
        let destination = backup.path().join(&filename);
        match fs::rename(&source, &destination) {
            Ok(()) => moved.push((source, destination)),
            Err(error) if !suffix.is_empty() && error.kind() == std::io::ErrorKind::NotFound => {},
            Err(error) => {
                let mut rollback_ok = true;
                for (orig, dst) in moved.into_iter().rev() {
                    if fs::rename(dst, orig).is_err() {
                        rollback_ok = false;
                    }
                }
                if !rollback_ok {
                    let _ = backup.keep();
                }
                return Err(error.into());
            }
        }
    }
    Ok(backup.keep())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::{Connection, TransactionBehavior};
    use std::time::Duration;

    #[test]
    fn 损坏数据库保留副本并重建() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("library.sqlite");
        let original = b"damaged sqlite fixture";
        fs::write(&path, original)?;
        let (library, backup) = Library::open_recovering(&path)?;
        assert_eq!(fs::read(backup.unwrap().join("library.sqlite"))?, original);
        library.set_setting("restored", "yes")?;
        assert_eq!(library.get_setting("restored")?.as_deref(), Some("yes"));
        assert!(Library::open_recovering(&path)?.1.is_none());
        Ok(())
    }

    #[test]
    fn 数据库等待写锁且不误建新库() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("library.sqlite");
        let library = Library::open(&path)?;
        library.set_setting("original", "1")?;
        let mut other = Connection::open(&path)?;
        let write = other.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let (opened, result) = std::sync::mpsc::channel();
        let candidate = path.clone();
        let worker = std::thread::spawn(move || {
            opened.send(Library::open_recovering(&candidate)).unwrap();
        });
        assert!(matches!(result.recv_timeout(Duration::from_millis(150)), Err(std::sync::mpsc::RecvTimeoutError::Timeout)));
        write.commit()?;
        let (reopened, backup) = result.recv_timeout(Duration::from_secs(6)).unwrap()?;
        worker.join().unwrap();
        assert!(backup.is_none());
        assert_eq!(reopened.get_setting("original")?.as_deref(), Some("1"));
        Ok(())
    }

    #[test]
    fn 损坏数据库连同伴随文件一起移入备份目录() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("library.sqlite");
        let wal = dir.path().join("library.sqlite-wal");
        let shm = dir.path().join("library.sqlite-shm");
        fs::write(&path, b"corrupt main")?;
        fs::write(&wal, b"corrupt wal")?;
        fs::write(&shm, b"corrupt shm")?;
        // 直接测试 back_up_corrupt_database 可避免 SQLite pragma_update(WAL) 先截断 -wal 掩盖搬移行为。
        let backup = back_up_corrupt_database(&path)?;
        assert_eq!(fs::read(backup.join("library.sqlite"))?, b"corrupt main");
        assert_eq!(fs::read(backup.join("library.sqlite-wal"))?, b"corrupt wal");
        assert_eq!(fs::read(backup.join("library.sqlite-shm"))?, b"corrupt shm");
        assert!(!path.exists() && !wal.exists() && !shm.exists());

        fs::write(&path, b"corrupt main 2")?;
        fs::write(&wal, b"wal 2")?;
        fs::write(&shm, b"shm 2")?;
        let (_, recovered_backup) = Library::open_recovering(&path)?;
        let recovered_backup = recovered_backup.expect("应返回备份目录");
        assert_eq!(fs::read(recovered_backup.join("library.sqlite"))?, b"corrupt main 2");
        assert!(recovered_backup.join("library.sqlite-wal").exists());
        assert!(recovered_backup.join("library.sqlite-shm").exists());
        assert!(Library::open_recovering(&path)?.1.is_none());
        Ok(())
    }

    #[test]
    fn 路径打开失败保留原文件() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let original = dir.path().join("protected-file");
        fs::write(&original, b"unchanged")?;
        assert!(Library::open_recovering(&original.join("library.sqlite")).is_err());
        assert_eq!(fs::read(original)?, b"unchanged");
        assert_eq!(fs::read_dir(dir.path())?.count(), 1);
        Ok(())
    }
}
