use super::{Library, Result, StoreError};
use rusqlite::ErrorCode;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

const SQLITE_HEADER: &[u8; 16] = b"SQLite format 3\0";

/// 在 SQLite 打开文件并触发 `PRAGMA journal_mode=WAL` 之前先检查魔数。
/// 否则损坏的非 SQLite 文件在 Windows 上会被 bundled SQLite 3.54 关闭连接时删除 `-wal`/`-shm`，
/// 在 macOS 上也会被截断或覆写伴随文件。
fn has_invalid_sqlite_header(path: &Path) -> bool {
    let mut file = match fs::File::open(path) {
        Ok(file) => file,
        Err(_) => return false,
    };
    let Ok(metadata) = file.metadata() else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    let mut buf = [0u8; SQLITE_HEADER.len()];
    let mut filled = 0;
    while filled < buf.len() {
        match file.read(&mut buf[filled..]) {
            Ok(0) => break,
            Ok(n) => filled += n,
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => return false,
        }
    }
    // 0 字节文件是 SQLite 合法的新建空库，不能当成损坏文件搬走。
    filled > 0 && &buf[..filled] != SQLITE_HEADER
}

impl Library {
    pub fn open_recovering(path: &Path) -> Result<(Self, Option<PathBuf>)> {
        if has_invalid_sqlite_header(path) {
            let backup = back_up_corrupt_database(path)?;
            return Ok((Self::open(path)?, Some(backup)));
        }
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
    for suffix in ["-wal", "-shm", "-journal", ""] {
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
        let journal = dir.path().join("library.sqlite-journal");
        fs::write(&path, b"corrupt main")?;
        fs::write(&wal, b"corrupt wal")?;
        fs::write(&shm, b"corrupt shm")?;
        fs::write(&journal, b"corrupt journal")?;
        // 直接测试 back_up_corrupt_database 可避免 SQLite pragma_update(WAL) 先截断 -wal 掩盖搬移行为。
        let backup = back_up_corrupt_database(&path)?;
        assert_eq!(fs::read(backup.join("library.sqlite"))?, b"corrupt main");
        assert_eq!(fs::read(backup.join("library.sqlite-wal"))?, b"corrupt wal");
        assert_eq!(fs::read(backup.join("library.sqlite-shm"))?, b"corrupt shm");
        assert_eq!(fs::read(backup.join("library.sqlite-journal"))?, b"corrupt journal");
        assert!(!path.exists() && !wal.exists() && !shm.exists() && !journal.exists());

        fs::write(&path, b"corrupt main 2")?;
        fs::write(&wal, b"wal 2")?;
        fs::write(&shm, b"shm 2")?;
        fs::write(&journal, b"journal 2")?;
        let (rebuilt, recovered_backup) = Library::open_recovering(&path)?;
        let recovered_backup = recovered_backup.expect("应返回备份目录");
        assert_eq!(fs::read(recovered_backup.join("library.sqlite"))?, b"corrupt main 2");
        assert_eq!(fs::read(recovered_backup.join("library.sqlite-wal"))?, b"wal 2");
        assert_eq!(fs::read(recovered_backup.join("library.sqlite-shm"))?, b"shm 2");
        assert_eq!(fs::read(recovered_backup.join("library.sqlite-journal"))?, b"journal 2");
        assert!(!journal.exists(), "重建后的库旁不应遗留孤立 -journal 文件");
        rebuilt.set_setting("after_journal_recovery", "ok")?;
        assert_eq!(
            rebuilt.get_setting("after_journal_recovery")?.as_deref(),
            Some("ok")
        );
        assert!(Library::open_recovering(&path)?.1.is_none());
        Ok(())
    }

    #[test]
    fn 有效魔数但内容损坏的数据库仍保留伴随文件备份() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("library.sqlite");
        let wal = dir.path().join("library.sqlite-wal");
        let shm = dir.path().join("library.sqlite-shm");
        let mut corrupt = vec![0u8; 4096];
        corrupt[..SQLITE_HEADER.len()].copy_from_slice(SQLITE_HEADER);
        // 页大小设为非法值 3，绕过魔数预检并让 SQLite 在打开时返回 NotADatabase/DatabaseCorrupt。
        corrupt[16] = 0x00;
        corrupt[17] = 0x03;
        fs::write(&path, &corrupt)?;
        fs::write(&wal, b"wal keep")?;
        fs::write(&shm, b"shm keep")?;

        let (_, backup) = Library::open_recovering(&path)?;
        let backup = backup.expect("应返回备份目录");
        assert_eq!(fs::read(backup.join("library.sqlite"))?, corrupt);
        assert!(backup.join("library.sqlite-wal").exists());
        assert!(backup.join("library.sqlite-shm").exists());
        assert!(Library::open_recovering(&path)?.1.is_none());
        Ok(())
    }

    #[test]
    fn 热回滚日志随损坏数据库移入备份目录不污染新库() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = dir.path().join("library.sqlite");
        let journal = dir.path().join("library.sqlite-journal");
        let mut hot_journal = vec![0u8; 512 + 4 + 4096 + 4];
        hot_journal[..8].copy_from_slice(&[0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7]);
        hot_journal[8..12].copy_from_slice(&1u32.to_be_bytes());
        hot_journal[16..20].copy_from_slice(&1u32.to_be_bytes());
        hot_journal[20..24].copy_from_slice(&512u32.to_be_bytes());
        hot_journal[24..28].copy_from_slice(&4096u32.to_be_bytes());
        hot_journal[512..516].copy_from_slice(&1u32.to_be_bytes());
        hot_journal[516..524].copy_from_slice(b"POISONED");
        fs::write(&path, b"corrupt pre-wal db")?;
        fs::write(&journal, &hot_journal)?;

        let (rebuilt, backup) = Library::open_recovering(&path)?;
        let backup = backup.expect("应返回备份目录");
        assert_eq!(fs::read(backup.join("library.sqlite-journal"))?, hot_journal);
        assert!(!journal.exists(), "重建后的库旁不得残留 -journal");
        rebuilt.set_setting("clean", "yes")?;
        assert_eq!(rebuilt.get_setting("clean")?.as_deref(), Some("yes"));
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
