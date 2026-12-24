//! 本地曲库。
//!
//! 一个连接、一个写者、全部方法同步。这样「持锁跨 await」在语法上就写不出来。
//! schema 版本用 `PRAGMA user_version`，迁移只追加。

use std::path::Path;
use std::time::Duration;
use std::sync::Mutex;

use bilimusic_model::{Millis, PageCursor, Track, TrackId, TrackKey};
use rusqlite::config::DbConfig;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};

mod recovery;
mod watch_progress;
pub use watch_progress::{WatchPart, WatchProgress};

pub const SCHEMA_VERSION: i64 = 11;

#[derive(Debug, serde::Serialize)]
pub struct HistoryEntry {
    pub id: i64,
    pub track: Track,
    pub played_at: i64,
    pub position_ms: u64,
    pub page_no: Option<u32>,
    pub page_duration_ms: Option<u64>,
}

#[derive(Debug, serde::Serialize)]
pub struct SearchHistoryDownload {
    pub track: Track,
    pub in_history: bool,
    pub page: Option<u32>,
    pub position_ms: u64,
    pub downloaded: bool,
}

#[derive(Debug, thiserror::Error)]
pub enum StoreError {
    #[error("数据库错误：{0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("数据库文件错误：{0}")]
    Io(#[from] std::io::Error),
    #[error("数据不合法：{0}")]
    Invalid(String),
}

pub type Result<T> = std::result::Result<T, StoreError>;

/// 同步意图的方向。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReactionKind {
    Like,
    Fav,
}

impl ReactionKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ReactionKind::Like => "like",
            ReactionKind::Fav => "fav",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReactionState {
    Pending,
    Synced,
    Rejected,
    Stale,
}

impl ReactionState {
    pub fn as_str(self) -> &'static str {
        match self {
            ReactionState::Pending => "pending",
            ReactionState::Synced => "synced",
            ReactionState::Rejected => "rejected",
            ReactionState::Stale => "stale",
        }
    }
}

/// 一条待同步的意图。`want` 是想要什么，`state` 是走到哪一步。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Reaction {
    pub track_id: TrackId,
    pub mid: u64,
    pub kind: ReactionKind,
    pub want: bool,
    pub state: ReactionState,
    pub attempts: u32,
    version: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Playlist {
    pub id: i64,
    pub name: String,
    pub sort_key: i64,
}

/// 一条下载记录。`state` 的取值由 core 定义，store 只原样保存。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredDownload {
    pub key: TrackKey,
    pub title: String,
    pub cover: Option<String>,
    pub path: Option<String>,
    pub state: String,
    pub error: Option<String>,
}

pub struct Library {
    conn: Mutex<Connection>,
}

impl Library {
    pub fn open(path: &Path) -> Result<Library> {
        let conn = Connection::open(path)?;
        Library::from_connection(conn)
    }

    pub fn open_in_memory() -> Result<Library> {
        Library::from_connection(Connection::open_in_memory()?)
    }

    fn from_connection(conn: Connection) -> Result<Library> {
        conn.busy_timeout(Duration::from_secs(5))?;
        // 打开或迁移失败时关闭连接不得触发 WAL checkpoint 与删伴随文件，确保恢复流程保留原现场。
        let prev_no_ckpt = conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        let library = Library {
            conn: Mutex::new(conn),
        };
        library.migrate()?;
        library
            .connection()?
            .set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, prev_no_ckpt)?;
        Ok(library)
    }

    fn migrate(&self) -> Result<()> {
        let mut conn = self.connection()?;
        loop {
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let version: i64 = tx.pragma_query_value(None, "user_version", |row| row.get(0))?;
            if version < 0 {
                return Err(StoreError::Invalid(format!("数据库版本异常: {version}")));
            }
            if version >= SCHEMA_VERSION {
                return Ok(());
            }

            let next = version + 1;
            let migration = MIGRATIONS
                .get(next as usize - 1)
                .ok_or_else(|| StoreError::Invalid(format!("缺少第 {next} 号迁移")))?;
            migration.apply(&tx)?;
            tx.pragma_update(None, "user_version", next)?;
            tx.commit()?;
        }
    }

    fn connection(&self) -> Result<std::sync::MutexGuard<'_, Connection>> {
        self.conn.lock().map_err(|_| StoreError::Invalid("数据库连接已中断".into()))
    }

    fn with<T>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T> {
        let conn = self.connection()?;
        Ok(f(&conn)?)
    }

    /// 将当前数据库以一致性快照导出到 `dest`（先写同目录临时目录，再以原子硬链接落位，拒绝覆盖已有文件或符号链接）。
    pub fn backup_to(&self, dest: &Path) -> Result<()> {
        let parent = dest
            .parent()
            .filter(|dir| !dir.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let file_name = dest
            .file_name()
            .ok_or_else(|| StoreError::Invalid("备份路径缺少文件名".into()))?;
        if dest.symlink_metadata().is_ok() {
            return Err(StoreError::Io(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                "备份目标文件已存在",
            )));
        }
        let stage_dir = tempfile::Builder::new()
            .prefix(".bilimusic-backup-")
            .tempdir_in(parent)?;
        let staged = stage_dir.path().join(file_name);
        let staged_str = staged
            .to_str()
            .ok_or_else(|| StoreError::Invalid("备份路径包含无效 UTF-8 字符".into()))?;
        self.with(|conn| {
            conn.execute("VACUUM INTO ?1", params![staged_str])?;
            Ok(())
        })?;
        // Windows 下 FlushFileBuffers 需要写权限，只读句柄会返回 ERROR_ACCESS_DENIED。
        std::fs::OpenOptions::new()
            .write(true)
            .open(&staged)?
            .sync_all()?;
        std::fs::hard_link(&staged, dest)?;
        Ok(())
    }

    /// 将 WAL 中已提交的页刷回主库并尽量截断 `-wal` 文件。
    pub fn checkpoint_wal(&self) -> Result<()> {
        let (busy, log, checkpointed): (i64, i64, i64) = self.with(|conn| {
            conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?))
            })
        })?;
        if busy != 0 {
            eprintln!("WAL checkpoint 未完全截断（busy={busy}, log={log}, checkpointed={checkpointed}）");
        }
        Ok(())
    }

    /// upsert 一首歌，返回稳定的本地 id。同一个 provider_key 永远同一个 id。
    pub fn upsert_track(&self, track: &Track) -> Result<TrackId> {
        let accent = track.accent.map(|a| {
            ((a.rgb[0] as u32) << 16) | ((a.rgb[1] as u32) << 8) | a.rgb[2] as u32
        });
        self.with(|conn| {
            conn.execute(
                "INSERT INTO tracks (provider_key, title, artist, cover, duration_ms, accent_rgb, up_avatar, up_mid)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                 ON CONFLICT(provider_key) DO UPDATE SET
                   title = excluded.title,
                   artist = CASE WHEN excluded.artist != '' THEN excluded.artist ELSE tracks.artist END,
                   cover = COALESCE(excluded.cover, tracks.cover),
                   duration_ms = COALESCE(excluded.duration_ms, tracks.duration_ms),
                   accent_rgb = COALESCE(excluded.accent_rgb, tracks.accent_rgb),
                   -- 头像与 uid 不是每条接口都带，别用 NULL 覆盖已有的。
                   up_avatar = COALESCE(excluded.up_avatar, tracks.up_avatar),
                   up_mid = COALESCE(excluded.up_mid, tracks.up_mid)",
                params![
                    track.key.as_opaque(),
                    track.title,
                    track.artist,
                    track.cover,
                    track.duration.map(|d| d.0 as i64),
                    accent.map(|v| v as i64),
                    track.up_avatar,
                    track.up_mid.map(|v| v as i64),
                ],
            )?;
            conn.query_row(
                "SELECT id FROM tracks WHERE provider_key = ?1",
                params![track.key.as_opaque()],
                |r| r.get::<_, i64>(0),
            )
            .map(TrackId)
        })
    }

    pub fn track_id_by_key(&self, key: &TrackKey) -> Result<Option<TrackId>> {
        self.with(|conn| {
            conn.query_row(
                "SELECT id FROM tracks WHERE provider_key = ?1",
                params![key.as_opaque()],
                |r| r.get::<_, i64>(0),
            )
            .optional()
            .map(|id| id.map(TrackId))
        })
    }

    pub fn track_by_key(&self, key: &TrackKey) -> Result<Option<Track>> {
        self.with(|conn| {
            conn.query_row(
                &format!("SELECT {TRACK_COLUMNS} FROM tracks WHERE provider_key = ?1"),
                params![key.as_opaque()],
                row_to_track,
            )
            .optional()
        })
    }

    pub fn track_by_key_id(&self, id: TrackId) -> Result<Option<Track>> {
        self.with(|conn| {
            conn.query_row(
                &format!("SELECT {TRACK_COLUMNS} FROM tracks WHERE id = ?1"),
                params![id.0],
                row_to_track,
            )
            .optional()
        })
    }

    /// 键集分页。游标是上一页最后一个 id，不是 offset。
    pub fn page_tracks(&self, after: Option<&PageCursor>, limit: u32) -> Result<Vec<Track>> {
        let limit = limit.clamp(1, 200) as i64;
        let after_id: i64 = after
            .and_then(|c| c.as_opaque().parse().ok())
            .unwrap_or(0);
        self.with(|conn| {
            let mut stmt = conn.prepare(
                &format!("SELECT {TRACK_COLUMNS} FROM tracks WHERE id > ?1 ORDER BY id ASC LIMIT ?2"),
            )?;
            let rows = stmt.query_map(params![after_id, limit], row_to_track)?;
            rows.collect()
        })
    }

    pub fn create_playlist(&self, name: &str) -> Result<Playlist> {
        let name = name.trim();
        if name.is_empty() {
            return Err(StoreError::Invalid("歌单名不能为空".into()));
        }
        let mut conn = self.connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let duplicate: bool = tx
            .query_row(
                "SELECT 1 FROM playlists WHERE name = ?1 LIMIT 1",
                params![name],
                |_| Ok(true),
            )
            .optional()?
            .unwrap_or(false);
        if duplicate {
            return Err(StoreError::Invalid("已经有同名歌单了".into()));
        }
        let next_key: i64 = tx.query_row(
            "SELECT COALESCE(MAX(sort_key), 0) + 1024 FROM playlists",
            [],
            |r| r.get(0),
        )?;
        tx.execute(
            "INSERT INTO playlists (name, sort_key) VALUES (?1, ?2)",
            params![name, next_key],
        )?;
        let id = tx.last_insert_rowid();
        tx.commit()?;
        Ok(Playlist {
            id,
            name: name.to_string(),
            sort_key: next_key,
        })
    }

    pub fn playlists(&self) -> Result<Vec<Playlist>> {
        self.with(|conn| {
            let mut stmt =
                conn.prepare("SELECT id, name, sort_key FROM playlists ORDER BY sort_key ASC")?;
            let rows = stmt.query_map([], |r| {
                Ok(Playlist {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    sort_key: r.get(2)?,
                })
            })?;
            rows.collect()
        })
    }

    pub fn rename_playlist(&self, playlist_id: i64, name: &str) -> Result<Playlist> {
        let name = name.trim();
        if name.is_empty() {
            return Err(StoreError::Invalid("歌单名不能为空".into()));
        }
        let mut conn = self.connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let duplicate: bool = tx
            .query_row(
                "SELECT 1 FROM playlists WHERE name = ?1 AND id != ?2 LIMIT 1",
                params![name, playlist_id],
                |_| Ok(true),
            )
            .optional()?
            .unwrap_or(false);
        if duplicate {
            return Err(StoreError::Invalid("已经有同名歌单了".into()));
        }
        let changed = tx.execute(
            "UPDATE playlists SET name = ?1, updated_at = unixepoch() * 1000 WHERE id = ?2",
            params![name, playlist_id],
        )?;
        if changed == 0 {
            return Err(StoreError::Invalid("歌单不存在".into()));
        }
        let playlist = tx.query_row(
            "SELECT id, name, sort_key FROM playlists WHERE id = ?1",
            params![playlist_id],
            |r| {
                Ok(Playlist {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    sort_key: r.get(2)?,
                })
            },
        )?;
        tx.commit()?;
        Ok(playlist)
    }

    pub fn delete_playlist(&self, playlist_id: i64) -> Result<()> {
        let mut conn = self.connection()?;
        let tx = conn.transaction()?;
        tx.execute(
            "DELETE FROM playlist_tracks WHERE playlist_id = ?1",
            params![playlist_id],
        )?;
        tx.execute("DELETE FROM playlists WHERE id = ?1", params![playlist_id])?;
        tx.commit()?;
        Ok(())
    }

    pub fn remove_from_playlist(&self, playlist_id: i64, key: &TrackKey) -> Result<()> {
        self.with(|conn| {
            conn.execute(
                "DELETE FROM playlist_tracks
                 WHERE playlist_id = ?1
                   AND track_id IN (SELECT id FROM tracks WHERE provider_key = ?2)",
                params![playlist_id, key.as_opaque()],
            )?;
            Ok(())
        })
    }

    /// 追加到歌单末尾。sort_key 用间隔 1024 的分数索引，将来插中间不用重排整表。
    pub fn add_to_playlist(&self, playlist_id: i64, track_id: TrackId) -> Result<()> {
        self.with(|conn| {
            let next: i64 = conn.query_row(
                "SELECT COALESCE(MAX(sort_key), 0) + 1024 FROM playlist_tracks WHERE playlist_id = ?1",
                params![playlist_id],
                |r| r.get(0),
            )?;
            conn.execute(
                "INSERT INTO playlist_tracks (playlist_id, track_id, sort_key) VALUES (?1, ?2, ?3)
                 ON CONFLICT(playlist_id, track_id) DO NOTHING",
                params![playlist_id, track_id.0, next],
            )?;
            Ok(())
        })
    }

    pub fn playlist_tracks(&self, playlist_id: i64) -> Result<Vec<Track>> {
        self.with(|conn| {
            let mut stmt = conn.prepare(
                &format!(
                    "SELECT t.provider_key, t.title, t.artist, t.cover, t.duration_ms, t.up_avatar, t.up_mid
                     FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
                     WHERE pt.playlist_id = ?1 ORDER BY pt.sort_key ASC"
                ),
            )?;
            let rows = stmt.query_map(params![playlist_id], row_to_track)?;
            rows.collect()
        })
    }

    /// 把某一项移到目标位置之前。单事务内读改，靠分数索引留出空隙。
    pub fn reorder_playlist(
        &self,
        playlist_id: i64,
        track_id: TrackId,
        before_track: Option<TrackId>,
    ) -> Result<()> {
        let mut conn = self.connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut keys = Self::playlist_sort_keys_tx(&tx, playlist_id)?;
        let moving = keys
            .iter()
            .position(|(id, _)| *id == track_id.0)
            .ok_or_else(|| StoreError::Invalid("要移动的项不在这个歌单里".into()))?;
        let target_pos = match before_track {
            Some(b) => keys
                .iter()
                .position(|(id, _)| *id == b.0)
                .ok_or_else(|| StoreError::Invalid("目标项不在这个歌单里".into()))?,
            None => keys.len(),
        };
        if before_track == Some(track_id) {
            return Ok(());
        }

        let compute_key = |rows: &[(i64, i64)], mv: usize, target: usize| -> Option<i64> {
            let mut rest = rows.to_vec();
            rest.remove(mv);
            let insert_at = if mv < target { target - 1 } else { target }.min(rest.len());
            let prev_key = if insert_at == 0 {
                None
            } else {
                rest.get(insert_at - 1).map(|(_, k)| *k)
            };
            let next_key = rest.get(insert_at).map(|(_, k)| *k);
            match (prev_key, next_key) {
                (None, None) => Some(1024),
                (None, Some(n)) => n.checked_sub(1024),
                (Some(p), None) => p.checked_add(1024),
                (Some(p), Some(n)) => match n.checked_sub(p) {
                    Some(gap) if gap > 1 => Some(p + gap / 2),
                    _ => None,
                },
            }
        };

        let new_key = match compute_key(&keys, moving, target_pos) {
            Some(key) => key,
            None => {
                // 空隙用尽：同一事务内把整张歌单按 1024 重排一次，再取中间值。
                Self::respace_playlist_tx(&tx, playlist_id, &keys)?;
                keys = Self::playlist_sort_keys_tx(&tx, playlist_id)?;
                compute_key(&keys, moving, target_pos)
                    .ok_or_else(|| StoreError::Invalid("歌单排序重算失败".into()))?
            }
        };

        tx.execute(
            "UPDATE playlist_tracks SET sort_key = ?1 WHERE playlist_id = ?2 AND track_id = ?3",
            params![new_key, playlist_id, track_id.0],
        )?;
        tx.commit()?;
        Ok(())
    }

    fn playlist_sort_keys_tx(tx: &Transaction<'_>, playlist_id: i64) -> Result<Vec<(i64, i64)>> {
        let mut stmt = tx.prepare(
            "SELECT track_id, sort_key FROM playlist_tracks
             WHERE playlist_id = ?1 ORDER BY sort_key ASC",
        )?;
        let rows = stmt.query_map(params![playlist_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    }

    fn respace_playlist_tx(
        tx: &Transaction<'_>,
        playlist_id: i64,
        keys: &[(i64, i64)],
    ) -> Result<()> {
        for (i, (id, _)) in keys.iter().enumerate() {
            tx.execute(
                "UPDATE playlist_tracks SET sort_key = ?1 WHERE playlist_id = ?2 AND track_id = ?3",
                params![(i as i64 + 1) * 1024, playlist_id, id],
            )?;
        }
        Ok(())
    }

    /// 记录一次播放。
    pub fn push_history(
        &self, track_id: TrackId, position_ms: u64, page: Option<(u32, u64)>,
    ) -> Result<()> {
        let (page_no, duration) = page.unzip();
        let mut conn = self.connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute(
                // 同一 P 重开先报 0，保留旧断点；换 P 时断点从新 P 的位置算。
                "INSERT INTO history (track_id, played_at, position_ms, page_no, page_duration_ms) VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(track_id) DO UPDATE SET
                   played_at = excluded.played_at,
                   page_no = coalesce(excluded.page_no, history.page_no),
                   page_duration_ms = coalesce(excluded.page_duration_ms, history.page_duration_ms),
                   position_ms = CASE
                     WHEN excluded.position_ms > 0 OR (excluded.page_no IS NOT NULL AND excluded.page_no IS NOT history.page_no)
                     THEN excluded.position_ms
                     ELSE history.position_ms
                   END",
                params![track_id.0, now_ms(), ms_to_i64(position_ms), page_no, duration.map(ms_to_i64)],
        )?;
        if let Some((page, duration)) = page {
            tx.execute(
                "INSERT INTO watch_parts (provider_key, page, position_ms, duration_ms)
                 SELECT provider_key, ?2, ?3, ?4 FROM tracks WHERE id = ?1
                 ON CONFLICT(provider_key, page) DO UPDATE SET
                   position_ms = CASE WHEN excluded.position_ms > 0 THEN excluded.position_ms ELSE watch_parts.position_ms END,
                   duration_ms = excluded.duration_ms,
                   finished = CASE WHEN excluded.position_ms > 0 THEN 0 ELSE watch_parts.finished END",
                params![track_id.0, page, ms_to_i64(position_ms), ms_to_i64(duration)],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// 只更新已存在的那条历史的位置，不新增行。
    ///
    /// 播放中每隔几秒回写一次，历史卡片的进度条才是「看到哪」而不是「从哪开始」。
    pub fn set_history_position(
        &self, provider_key: &str, position_ms: u64, page: Option<(u32, u64)>,
    ) -> Result<()> {
        let (page_no, duration) = page.unzip();
        let mut conn = self.connection()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let updated = tx.execute(
                "UPDATE history SET position_ms = ?2,
                   page_no = coalesce(?3, page_no), page_duration_ms = coalesce(?4, page_duration_ms)
                 WHERE track_id = (SELECT id FROM tracks WHERE provider_key = ?1)",
                params![provider_key, ms_to_i64(position_ms), page_no, duration.map(ms_to_i64)],
        )?;
        if let Some((page, duration)) = page.filter(|_| updated > 0) {
            tx.execute(
                "INSERT INTO watch_parts (provider_key, page, position_ms, duration_ms) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(provider_key, page) DO UPDATE SET
                   position_ms = excluded.position_ms,
                   duration_ms = excluded.duration_ms,
                   finished = CASE WHEN excluded.position_ms > 0 THEN 0 ELSE watch_parts.finished END",
                params![provider_key, page, ms_to_i64(position_ms), ms_to_i64(duration)],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn history(&self, limit: u32) -> Result<Vec<Track>> {
        self.with(|conn| {
            let mut stmt = conn.prepare(
                &format!(
                    "SELECT t.provider_key, t.title, t.artist, t.cover, t.duration_ms, t.up_avatar, t.up_mid
                     FROM history h JOIN tracks t ON t.id = h.track_id
                     ORDER BY h.played_at DESC, h.id DESC LIMIT ?1"
                ),
            )?;
            let rows = stmt.query_map(params![limit.clamp(1, 500) as i64], row_to_track)?;
            rows.collect()
        })
    }

    /// 删掉某首歌的全部历史记录。
    pub fn delete_history(&self, provider_key: &str) -> Result<usize> {
        let mut conn = self.connection()?;
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM watch_parts WHERE provider_key = ?1", [provider_key])?;
        let count = tx.execute(
            "DELETE FROM history WHERE track_id IN (SELECT id FROM tracks WHERE provider_key = ?1)",
            [provider_key],
        )?;
        tx.commit()?;
        Ok(count)
    }

    /// 清空全部历史。
    pub fn clear_history(&self) -> Result<usize> {
        let mut conn = self.connection()?;
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM watch_parts", [])?;
        let count = tx.execute("DELETE FROM history", [])?;
        tx.commit()?;
        Ok(count)
    }

    /// 带播放时间的历史。前端要按「今天 / 昨天 / 更早」分组，得知道每条什么时候播的。
    ///
    /// 翻页用 `(played_at, id)` 作为边界，不用 offset：播放过的条目会跳到最前，
    /// offset 会让下一页重复或漏掉。`before` 为 None 时从最新一条开始。
    pub fn history_with_time(
        &self,
        limit: u32,
        before: Option<(i64, i64)>,
    ) -> Result<Vec<HistoryEntry>> {
        self.with(|conn| {
            let mut stmt = conn.prepare(
                &format!(
                    "SELECT {TRACK_COLUMNS}, h.played_at, h.position_ms, h.id, h.page_no, h.page_duration_ms
                     FROM history h JOIN tracks t ON t.id = h.track_id
                     WHERE ?1 IS NULL OR h.played_at < ?1 OR (h.played_at = ?1 AND h.id < ?2)
                     ORDER BY h.played_at DESC, h.id DESC LIMIT ?3"
                ),
            )?;
            let (played_at, id) = match before {
                Some((played_at, id)) => (Some(played_at), Some(id)),
                None => (None, None),
            };
            let rows = stmt.query_map(params![played_at, id, limit.clamp(1, 500) as i64], |row| {
                Ok(HistoryEntry {
                    track: row_to_track(row)?,
                    played_at: row.get(7)?,
                    position_ms: row.get::<_, i64>(8)?.max(0) as u64,
                    id: row.get(9)?,
                    page_no: row.get(10)?,
                    page_duration_ms: row.get::<_, Option<i64>>(11)?.map(|ms| ms.max(0) as u64),
                })
            })?;
            rows.collect()
        })
    }

    pub fn search_history_downloads(&self) -> Result<Vec<SearchHistoryDownload>> {
        self.with(|conn| {
            let mut stmt = conn.prepare(&format!(
                "SELECT {TRACK_COLUMNS}, h.id IS NOT NULL, h.page_no, coalesce(h.position_ms, 0), d.track_id IS NOT NULL
                 FROM tracks t LEFT JOIN history h ON h.track_id = t.id
                 LEFT JOIN downloads d ON d.track_id = t.id AND d.state = 'done'
                 WHERE h.id IS NOT NULL OR d.track_id IS NOT NULL
                 ORDER BY h.played_at DESC, t.id"
            ))?;
            let rows = stmt.query_map([], |row| Ok(SearchHistoryDownload {
                track: row_to_track(row)?,
                in_history: row.get(7)?,
                page: row.get(8)?,
                position_ms: row.get::<_, i64>(9)?.max(0) as u64,
                downloaded: row.get(10)?,
            }))?;
            rows.collect()
        })
    }

    /// 某条视频上次看到的位置。没有历史时返回 None，和「看过但从 0 开始」区分开。
    pub fn history_position(&self, provider_key: &str) -> Result<Option<u64>> {
        Ok(self.history_resume(provider_key)?.map(|(_, position)| position))
    }

    pub fn history_resume(&self, provider_key: &str) -> Result<Option<(Option<u32>, u64)>> {
        self.with(|conn| {
            conn.query_row(
                "SELECT h.page_no, h.position_ms FROM history h
                 JOIN tracks t ON t.id = h.track_id WHERE t.provider_key = ?1",
                params![provider_key],
                |row| Ok((row.get(0)?, row.get::<_, i64>(1)?.max(0) as u64)),
            ).optional()
        })
    }

    pub fn heard_part(&self, key: &str, page: u32) -> Result<bool> {
        self.with(|conn| conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM heard_parts p JOIN tracks t ON p.track_id=t.id
             WHERE t.provider_key=?1 AND p.page=?2)",
            params![key, page], |row| row.get(0),
        ))
    }

    /// 批量查历史进度：右栏一条请求就能给所有推荐画上「看过没有」。
    pub fn history_positions(&self, provider_keys: &[String]) -> Result<Vec<(String, u64)>> {
        if provider_keys.is_empty() {
            return Ok(Vec::new());
        }
        self.with(|conn| {
            let keys = distinct_keys(provider_keys);
            let mut positions = Vec::new();
            for batch in keys.chunks(KEY_BATCH_SIZE) {
                let placeholders = std::iter::repeat("?").take(batch.len()).collect::<Vec<_>>().join(", ");
                let mut statement = conn.prepare(&format!(
                    "SELECT h.id, t.provider_key, h.position_ms FROM tracks t
                     JOIN history h ON h.track_id = t.id
                     WHERE t.provider_key IN ({placeholders})",
                ))?;
                let rows = statement.query_map(rusqlite::params_from_iter(batch), |row| {
                    Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?.max(0) as u64))
                })?;
                for row in rows {
                    positions.push(row?);
                }
            }
            positions.sort_unstable_by_key(|(id, _, _)| *id);
            Ok(positions.into_iter().map(|(_, key, position)| (key, position)).collect())
        })
    }

    /// 写入一条同步意图。取消不是删行，是把 want 置 0。
    pub fn set_reaction(
        &self,
        track_id: TrackId,
        mid: u64,
        kind: ReactionKind,
        want: bool,
    ) -> Result<Reaction> {
        self.with(|conn| {
            conn.query_row(
                "INSERT INTO reactions (track_id, mid, kind, want, state, version)
                 VALUES (?1, ?2, ?3, ?4, 'pending', 1)
                 ON CONFLICT(track_id, mid, kind) DO UPDATE SET
                   want = excluded.want,
                   state = CASE WHEN reactions.want = excluded.want AND reactions.state = 'synced'
                                THEN 'synced' ELSE 'pending' END,
                   attempts = 0,
                   version = reactions.version + 1
                 RETURNING track_id, mid, kind, want, state, attempts, version",
                params![track_id.0, mid as i64, kind.as_str(), want as i32],
                row_to_reaction,
            )
        })
    }

    /// 某个账号待推送的意图。换号后 `WHERE mid = ?` 保证不会推错人。
    pub fn pending_reactions(&self, mid: u64, limit: u32) -> Result<Vec<Reaction>> {
        self.with(|conn| {
            let mut stmt = conn.prepare(
                "SELECT track_id, mid, kind, want, state, attempts, version FROM reactions
                 WHERE mid = ?1 AND state = 'pending' ORDER BY attempts ASC LIMIT ?2",
            )?;
            let rows = stmt.query_map(params![mid as i64, limit.clamp(1, 500) as i64], row_to_reaction)?;
            rows.collect()
        })
    }

    /// 当前账号的全部待办。手动同步要一次处理完，不能因为排在后面的
    /// 旧条目 attempts 已经累加过就留在下一轮。
    pub fn pending_reactions_all(&self, mid: u64) -> Result<Vec<Reaction>> {
        self.with(|conn| {
            let mut stmt = conn.prepare(
                "SELECT track_id, mid, kind, want, state, attempts, version FROM reactions
                 WHERE mid = ?1 AND state = 'pending' ORDER BY attempts ASC",
            )?;
            let rows = stmt.query_map(params![mid as i64], row_to_reaction)?;
            rows.collect()
        })
    }

    pub fn mark_reaction(&self, r: &Reaction, state: ReactionState) -> Result<()> {
        self.with(|conn| {
            let synced_at = if state == ReactionState::Synced {
                Some(now_ms())
            } else {
                None
            };
            conn.execute(
                "UPDATE reactions SET state = ?1, attempts = attempts + 1,
                   synced_at = COALESCE(?2, synced_at)
                 WHERE track_id = ?3 AND mid = ?4 AND kind = ?5 AND version = ?6",
                params![
                    state.as_str(),
                    synced_at,
                    r.track_id.0,
                    r.mid as i64,
                    r.kind.as_str(),
                    r.version,
                ],
            )?;
            Ok(())
        })
    }

    /// 换号时把别人的待推项标成 stale。一条幂等 UPDATE，不是一堆特例分支。
    pub fn mark_accounts_stale(&self, current_mid: u64) -> Result<usize> {
        self.with(|conn| {
            let changed = conn.execute(
                "UPDATE reactions SET state = 'stale' WHERE mid <> ?1 AND state = 'pending'",
                params![current_mid as i64],
            )?;
            Ok(changed)
        })
    }

    /// 存队列快照。只保留一行，每次覆盖。
    pub fn save_queue(&self, payload: &str) -> Result<()> {
        self.with(|conn| {
            conn.execute(
                "INSERT INTO queue_snapshot (id, payload, saved_at) VALUES (1, ?1, ?2)
                 ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, saved_at = excluded.saved_at",
                params![payload, now_ms()],
            )?;
            Ok(())
        })
    }

    pub fn load_queue(&self) -> Result<Option<String>> {
        self.with(|conn| {
            conn.query_row("SELECT payload FROM queue_snapshot WHERE id = 1", [], |r| {
                r.get(0)
            })
            .optional()
        })
    }

    pub fn get_setting(&self, key: &str) -> Result<Option<String>> {
        self.with(|conn| {
            conn.query_row("SELECT value FROM settings WHERE key = ?1", params![key], |r| {
                r.get(0)
            })
            .optional()
        })
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        self.with(|conn| {
            conn.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![key, value],
            )?;
            Ok(())
        })
    }

    /// 记一条下载。曲目元数据一起入库，重启后标题还在。
    pub fn save_download(
        &self,
        track: &Track,
        path: Option<&str>,
        state: &str,
        error: Option<&str>,
    ) -> Result<()> {
        let track_id = self.upsert_track(track)?;
        self.with(|conn| {
            conn.execute(
                "INSERT INTO downloads (track_id, path, state, error) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(track_id) DO UPDATE SET
                   path = excluded.path,
                   state = excluded.state,
                   error = excluded.error,
                   created_at = unixepoch() * 1000",
                params![track_id.0, path, state, error],
            )?;
            Ok(())
        })
    }

    /// 后台任务完成或中断时只更新下载行，曲目元数据不动。
    pub fn update_download(
        &self,
        key: &str,
        path: Option<&str>,
        state: &str,
        error: Option<&str>,
    ) -> Result<()> {
        self.with(|conn| {
            conn.execute(
                "UPDATE downloads SET path = ?2, state = ?3, error = ?4
                 WHERE track_id = (SELECT id FROM tracks WHERE provider_key = ?1)",
                params![key, path, state, error],
            )?;
            Ok(())
        })
    }

    /// 仅当记录仍为已完成且路径未变时更新路径，避免并发改名或状态变更互相覆盖。
    pub fn update_download_path_if(
        &self,
        key: &str,
        expected_path: &str,
        new_path: &str,
    ) -> Result<bool> {
        self.with(|conn| {
            let changed = conn.execute(
                "UPDATE downloads SET path = ?3
                 WHERE track_id = (SELECT id FROM tracks WHERE provider_key = ?1)
                   AND state = 'done'
                   AND path = ?2",
                params![key, expected_path, new_path],
            )?;
            Ok(changed == 1)
        })
    }

    /// 从磁盘重建时只知道文件名。曲目不在库里就补一条最小记录，
    /// 免得用户删掉的条目下次启动又被扫回来。
    pub fn adopt_download(&self, key: &TrackKey, title: &str, path: &str) -> Result<()> {
        let mut conn = self.connection()?;
        let tx = conn.transaction()?;
        adopt_download(&tx, key, title, path)?;
        tx.commit()?;
        Ok(())
    }

    pub fn migrate_legacy_downloads(
        &self,
        scan: impl FnOnce() -> std::io::Result<Vec<(TrackKey, String, String)>>,
    ) -> Result<()> {
        let mut scan = Some(scan);
        let mut scanned: Option<Vec<(TrackKey, String, String)>> = None;
        loop {
            let (migrated, indexed) = self.with(|conn| {
                let migrated: bool = conn.query_row(
                    "SELECT EXISTS(SELECT 1 FROM settings WHERE key = 'legacy_downloads_migrated')",
                    [],
                    |row| row.get(0),
                )?;
                let indexed: bool =
                    conn.query_row("SELECT EXISTS(SELECT 1 FROM downloads)", [], |row| row.get(0))?;
                Ok((migrated, indexed))
            })?;
            if migrated {
                return Ok(());
            }
            if !indexed && scanned.is_none() {
                if let Some(scan_fn) = scan.take() {
                    scanned = Some(scan_fn()?);
                }
            }
            let mut conn = self.connection()?;
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let migrated: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM settings WHERE key = 'legacy_downloads_migrated')",
                [],
                |row| row.get(0),
            )?;
            if migrated {
                return Ok(());
            }
            let indexed: bool =
                tx.query_row("SELECT EXISTS(SELECT 1 FROM downloads)", [], |row| row.get(0))?;
            if !indexed {
                let Some(entries) = scanned.as_ref() else {
                    drop(tx);
                    drop(conn);
                    let Some(scan_fn) = scan.take() else {
                        return Err(StoreError::Invalid("旧下载目录扫描重试失败".into()));
                    };
                    scanned = Some(scan_fn()?);
                    continue;
                };
                for (key, title, path) in entries {
                    adopt_download(&tx, key, title, path)?;
                }
            }
            tx.execute(
                "INSERT INTO settings (key, value) VALUES ('legacy_downloads_migrated', '1')",
                [],
            )?;
            tx.commit()?;
            return Ok(());
        }
    }

    pub fn downloads(&self) -> Result<Vec<StoredDownload>> {
        self.with(|conn| {
            let mut stmt = conn.prepare(
                "SELECT t.provider_key, t.title, d.path, d.state, d.error, t.cover
                 FROM downloads d JOIN tracks t ON t.id = d.track_id
                 ORDER BY d.created_at, d.track_id",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok(StoredDownload {
                    key: TrackKey::from_provider(row.get::<_, String>(0)?),
                    title: row.get(1)?,
                    path: row.get(2)?,
                    state: row.get(3)?,
                    error: row.get(4)?,
                    cover: row.get(5)?,
                })
            })?;
            rows.collect()
        })
    }

    pub fn rekey_download(&self, from: &str, to: &str) -> Result<()> {
        if from == to {
            return Ok(());
        }
        let read_paths = |conn: &Connection| -> rusqlite::Result<(Option<String>, Option<String>)> {
            let download_path = |key: &str| {
                conn.query_row(
                    "SELECT d.path FROM downloads d JOIN tracks t ON t.id = d.track_id WHERE t.provider_key = ?1",
                    [key],
                    |row| row.get::<_, Option<String>>(0),
                )
                .optional()
            };
            Ok((download_path(from)?.flatten(), download_path(to)?.flatten()))
        };
        for _ in 0..3 {
            // 先读路径并释放连接锁，再在锁外做文件系统存在性检查；提交事务时复核路径未变。
            let (source_path, target_path) = self.with(read_paths)?;
            let source_disk = source_path.as_deref().is_some_and(|p| Path::new(p).is_file());
            let target_disk = target_path.as_deref().is_some_and(|p| Path::new(p).is_file());
            let mut conn = self.connection()?;
            let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let (current_source_path, current_target_path) = read_paths(&tx)?;
            if current_source_path != source_path || current_target_path != target_path {
                continue;
            }
            let source: i64 = tx.query_row(
                "SELECT id FROM tracks WHERE provider_key = ?1",
                [from],
                |row| row.get(0),
            )?;
            let target: Option<i64> = tx
                .query_row(
                    "SELECT id FROM tracks WHERE provider_key = ?1",
                    [to],
                    |row| row.get(0),
                )
                .optional()?;
            if let Some(target) = target {
                let target_row_exists: bool = tx
                    .query_row(
                        "SELECT EXISTS (SELECT 1 FROM downloads WHERE track_id = ?1)",
                        [target],
                        |row| row.get(0),
                    )?;
                let keep_source = !target_row_exists || (source_disk && !target_disk);
                if keep_source {
                    tx.execute("DELETE FROM downloads WHERE track_id = ?1", [target])?;
                    tx.execute(
                        "UPDATE downloads SET track_id = ?2 WHERE track_id = ?1",
                        params![source, target],
                    )?;
                } else {
                    tx.execute("DELETE FROM downloads WHERE track_id = ?1", [source])?;
                }
            } else {
                tx.execute(
                    "UPDATE tracks SET provider_key = ?2 WHERE id = ?1",
                    params![source, to],
                )?;
            }
            migrate_watch_parts(&tx, from, to)?;
            tx.commit()?;
            return Ok(());
        }
        Err(StoreError::Invalid("下载路径正在变更，请重试".into()))
    }

    pub fn delete_download(&self, key: &str) -> Result<()> {
        self.with(|conn| {
            conn.execute(
                "DELETE FROM downloads
                 WHERE track_id = (SELECT id FROM tracks WHERE provider_key = ?1)",
                params![key],
            )?;
            Ok(())
        })
    }
}

fn migrate_watch_parts(tx: &Transaction<'_>, from: &str, to: &str) -> Result<()> {
    let target_has_last_page: bool = tx.query_row(
        "SELECT EXISTS (SELECT 1 FROM watch_parts WHERE provider_key = ?1 AND last_page = 1)",
        [to],
        |row| row.get(0),
    )?;
    tx.execute(
        "INSERT INTO watch_parts (provider_key, page, position_ms, duration_ms, finished, last_page)
         SELECT ?2, page, position_ms, duration_ms, finished, CASE WHEN ?3 THEN 0 ELSE last_page END
         FROM watch_parts WHERE provider_key = ?1
         ON CONFLICT(provider_key, page) DO UPDATE SET
           position_ms = CASE
             WHEN watch_parts.finished = 1 THEN watch_parts.position_ms
             WHEN excluded.finished = 1 THEN excluded.position_ms
             ELSE max(watch_parts.position_ms, excluded.position_ms)
           END,
           duration_ms = coalesce(watch_parts.duration_ms, excluded.duration_ms),
           finished = max(watch_parts.finished, excluded.finished),
           last_page = max(watch_parts.last_page, excluded.last_page)",
        params![from, to, target_has_last_page],
    )?;
    tx.execute("DELETE FROM watch_parts WHERE provider_key = ?1", [from])?;
    Ok(())
}

pub(crate) fn ms_to_i64(ms: u64) -> i64 {
    ms.min(i64::MAX as u64) as i64
}

fn adopt_download(conn: &Connection, key: &TrackKey, title: &str, path: &str) -> Result<()> {
    conn.execute(
        "INSERT INTO tracks (provider_key, title) VALUES (?1, ?2)
         ON CONFLICT(provider_key) DO NOTHING",
        params![key.as_opaque(), title],
    )?;
    conn.execute(
        "INSERT INTO downloads (track_id, path, state)
         VALUES ((SELECT id FROM tracks WHERE provider_key = ?1), ?2, 'done')
         ON CONFLICT(track_id) DO UPDATE SET
           path = excluded.path,
           state = excluded.state,
           error = NULL,
           created_at = unixepoch() * 1000",
        params![key.as_opaque(), path],
    )?;
    Ok(())
}

const KEY_BATCH_SIZE: usize = 500;

fn distinct_keys(keys: &[String]) -> Vec<&str> {
    let mut keys = keys.iter().map(String::as_str).collect::<Vec<_>>();
    keys.sort_unstable();
    keys.dedup();
    keys
}

fn row_to_track(row: &rusqlite::Row<'_>) -> rusqlite::Result<Track> {
    let provider_key: String = row.get(0)?;
    let duration_ms: Option<i64> = row.get(4)?;
    Ok(Track {
        key: TrackKey::from_provider(provider_key),
        title: row.get(1)?,
        artist: row.get(2)?,
        duration: duration_ms.map(|d| Millis(d.max(0) as u64)),
        cover: row.get(3)?,
        accent: None,
        views: None,
        danmaku: None,
        up_avatar: row.get(5)?,
        up_mid: row.get::<_, Option<i64>>(6)?.map(|v| v as u64),
        tname: None,
        typeid: None,
        pages: None,
    })
}

fn row_to_reaction(row: &rusqlite::Row<'_>) -> rusqlite::Result<Reaction> {
    let kind: String = row.get(2)?;
    let state: String = row.get(4)?;
    Ok(Reaction {
        track_id: TrackId(row.get(0)?),
        mid: row.get::<_, i64>(1)? as u64,
        kind: if kind == "like" {
            ReactionKind::Like
        } else {
            ReactionKind::Fav
        },
        want: row.get::<_, i32>(3)? != 0,
        state: match state.as_str() {
            "synced" => ReactionState::Synced,
            "rejected" => ReactionState::Rejected,
            "stale" => ReactionState::Stale,
            _ => ReactionState::Pending,
        },
        attempts: row.get::<_, i64>(5)? as u32,
        version: row.get(6)?,
    })
}

/// `row_to_track` 认的列顺序。六处查询共用，加列时只改这一行。
const TRACK_COLUMNS: &str = "provider_key, title, artist, cover, duration_ms, up_avatar, up_mid";

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

enum Migration {
    Sql(&'static str),
    CompleteV4TrackMetadata,
}

impl Migration {
    fn apply(&self, tx: &Transaction<'_>) -> rusqlite::Result<()> {
        match self {
            Self::Sql(sql) => tx.execute_batch(sql),
            Self::CompleteV4TrackMetadata => complete_v4_track_metadata(tx),
        }
    }
}

/// 只追加。已经发布的迁移不许改，改了会让老用户的库停在半路。
const MIGRATIONS: [Migration; 11] = [
    Migration::Sql(
        r#"
CREATE TABLE tracks (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  provider_key TEXT NOT NULL UNIQUE,
  title        TEXT NOT NULL,
  artist       TEXT NOT NULL DEFAULT '',
  cover        TEXT,
  duration_ms  INTEGER,
  accent_rgb   INTEGER,
  fetched_at   INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);

CREATE TABLE playlists (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  sort_key   INTEGER NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);

CREATE TABLE playlist_tracks (
  playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  track_id    INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  sort_key    INTEGER NOT NULL,
  added_at    INTEGER NOT NULL DEFAULT (unixepoch() * 1000),
  PRIMARY KEY (playlist_id, track_id)
);
CREATE INDEX idx_pt_order ON playlist_tracks(playlist_id, sort_key);

CREATE TABLE history (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  track_id  INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  played_at INTEGER NOT NULL
);
CREATE INDEX idx_history_time ON history(played_at DESC);

CREATE TABLE reactions (
  track_id    INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  mid         INTEGER NOT NULL,
  kind        TEXT NOT NULL,
  want        INTEGER NOT NULL,
  state       TEXT NOT NULL DEFAULT 'pending',
  attempts    INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER,
  synced_at   INTEGER,
  PRIMARY KEY (track_id, mid, kind)
);
CREATE INDEX idx_reactions_pending ON reactions(mid, state);

CREATE TABLE downloads (
  track_id    INTEGER PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
  path        TEXT,
  state       TEXT NOT NULL,
  bytes_done  INTEGER NOT NULL DEFAULT 0,
  bytes_total INTEGER,
  created_at  INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);

-- 历史遗留/预留表：当前版本歌词已改为内存缓存 + LRCLIB/字幕，保留表结构以兼容既有数据库。
CREATE TABLE lyrics (
  track_id   INTEGER PRIMARY KEY REFERENCES tracks(id) ON DELETE CASCADE,
  doc_json   TEXT NOT NULL,
  source     TEXT NOT NULL,
  fetched_at INTEGER NOT NULL DEFAULT (unixepoch() * 1000)
);

CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
"#,
    ),
    Migration::Sql(
        r#"
-- v2：队列快照。队列本身是上下文，重启恢复到离开时的样子。
CREATE TABLE queue_snapshot (
  id       INTEGER PRIMARY KEY CHECK (id = 1),
  payload  TEXT NOT NULL,
  saved_at INTEGER NOT NULL
);
"#,
    ),
    Migration::Sql(
        r#"
-- v3：同一首歌在历史里只留一条。
--
-- 以前每播一次插一行，于是「继续听」里同一个视频能重复四遍。
-- 历史是「这个视频我上次看到哪」，不是流水账，按 track 唯一才对。
DELETE FROM history WHERE id NOT IN (
  SELECT MAX(id) FROM history GROUP BY track_id
);
CREATE UNIQUE INDEX idx_history_track ON history(track_id);
"#,
    ),
    Migration::CompleteV4TrackMetadata,
    Migration::Sql(
        r#"
-- v5：历史要记「看到哪了」。B 站的历史卡片底下有一条播放进度，
-- 只有时间没有位置的话，卡片永远看起来像没看过。
ALTER TABLE history ADD COLUMN position_ms INTEGER NOT NULL DEFAULT 0;
"#,
    ),
    Migration::Sql(
        r#"
-- v6：下载失败要能说明为什么，重启后仍给出同一条信息。
ALTER TABLE downloads ADD COLUMN error TEXT;
"#,
    ),
    Migration::Sql("ALTER TABLE reactions ADD COLUMN version INTEGER NOT NULL DEFAULT 0;"),
    Migration::Sql(
        "ALTER TABLE history ADD COLUMN page_no INTEGER;
         ALTER TABLE history ADD COLUMN page_duration_ms INTEGER;",
    ),
    Migration::Sql(r#"
CREATE TABLE heard_parts (
  track_id INTEGER NOT NULL REFERENCES history(track_id) ON DELETE CASCADE,
  page INTEGER NOT NULL,
  PRIMARY KEY (track_id, page)
);
INSERT INTO heard_parts SELECT track_id, coalesce(page_no, 1) FROM history WHERE position_ms > 0;
CREATE TRIGGER heard_part_insert AFTER INSERT ON history WHEN NEW.position_ms > 0 BEGIN
  INSERT OR IGNORE INTO heard_parts VALUES (NEW.track_id, coalesce(NEW.page_no, 1));
END;
CREATE TRIGGER heard_part_progress AFTER UPDATE OF position_ms, page_no ON history
WHEN NEW.position_ms > 0 AND (OLD.position_ms <= 0 OR OLD.page_no IS NOT NEW.page_no) BEGIN
  INSERT OR IGNORE INTO heard_parts VALUES (NEW.track_id, coalesce(NEW.page_no, 1));
END;
"#),
    Migration::Sql(r#"
CREATE TABLE watch_parts (
  provider_key TEXT NOT NULL,
  page INTEGER NOT NULL,
  position_ms INTEGER NOT NULL,
  duration_ms INTEGER,
  finished INTEGER NOT NULL DEFAULT 0,
  last_page INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (provider_key, page)
);

INSERT INTO watch_parts (provider_key, page, position_ms, duration_ms)
  SELECT t.provider_key, h.page_no, h.position_ms, h.page_duration_ms
  FROM history h JOIN tracks t ON t.id = h.track_id WHERE h.page_no IS NOT NULL;
"#),
    Migration::Sql(
        r#"
-- v11：补齐历史键集分页与下载列表排序的复合索引（幂等）。
CREATE INDEX IF NOT EXISTS idx_history_played_id ON history(played_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_downloads_created_track ON downloads(created_at, track_id);
"#,
    ),
];

fn complete_v4_track_metadata(tx: &Transaction<'_>) -> rusqlite::Result<()> {
    for (column, sql) in [
        ("up_mid", "ALTER TABLE tracks ADD COLUMN up_mid INTEGER"),
        ("up_avatar", "ALTER TABLE tracks ADD COLUMN up_avatar TEXT"),
    ] {
        let exists: bool = tx.query_row(
            "SELECT EXISTS (SELECT 1 FROM pragma_table_info('tracks') WHERE name = ?1)",
            [column],
            |row| row.get(0),
        )?;
        if !exists {
            tx.execute(sql, [])?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn track(n: &str) -> Track {
        Track {
            key: TrackKey::from_provider(format!("BV{n}")),
            title: format!("歌 {n}"),
            artist: "某人".into(),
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
        }
    }

    fn lib() -> Library {
        Library::open_in_memory().expect("内存库应该能开")
    }

    #[test]
    fn 本地搜索读取全部历史并合并已完成下载() -> Result<()> {
        let library = lib();
        for index in 0..501 {
            let track = track(&index.to_string());
            let id = library.upsert_track(&track)?;
            library.push_history(id, 45_000, Some((2, 180_000)))?;
        }
        library.save_download(&track("0"), Some("/audio0"), "done", None)?;
        library.save_download(&track("local"), Some("/audio"), "done", None)?;
        library.save_download(&track("pending"), None, "queued", None)?;
        let rows = library.search_history_downloads()?;
        assert_eq!(rows.len(), 502);
        let history = rows.iter().find(|row| row.track.key == track("0").key).unwrap();
        assert!(history.in_history && history.downloaded);
        assert_eq!((history.page, history.position_ms), (Some(2), 45_000));
        let local = rows.iter().find(|row| row.track.key == track("local").key).unwrap();
        assert!(local.downloaded && !local.in_history);
        Ok(())
    }

    #[test]
    fn 旧分集断点迁移后互不覆盖并随历史删除() -> Result<()> {
        let folder = tempfile::tempdir()?;
        let path = folder.path().join("library.sqlite");
        let old = migration_fixture(&path, 9);
        old.execute("UPDATE history SET page_no = 2, position_ms = 12000, page_duration_ms = 48000", [])?;
        drop(old);

        let library = Library::open(&path)?;
        let key = String::from("BVlegacy");
        let legacy = serde_json::from_str(r#"{
            "BVlegacy": {"last_page":1, "parts":[
                {"page":1, "position_ms":8000, "duration_ms":31000, "finished":false},
                {"page":2, "position_ms":9000, "duration_ms":44000, "finished":false}
            ]},
            "BVorphan": {"last_page":3, "parts":[
                {"page":3, "position_ms":6000, "duration_ms":22000, "finished":false}
            ]}
        }"#).unwrap();
        library.import_watch_progress(&legacy)?;
        library.import_watch_progress(&legacy)?;
        let read = |lib: &Library| lib.watch_progress(std::slice::from_ref(&key)).map(|mut rows| rows.remove(&key).unwrap());
        let progress = read(&library)?;
        assert_eq!(progress.last_page, Some(2));
        assert_eq!((progress.parts[0].position_ms, progress.parts[1].position_ms), (8_000, 12_000));
        assert_eq!(progress.parts[1].duration_ms, Some(48_000));
        assert_eq!(library.watch_progress(&["BVorphan".into()])?["BVorphan"].last_page, Some(3));
        library.set_history_position(&key, 15_000, Some((1, 31_000)))?;
        library.finish_watch_part(&key, 2)?;
        drop(library);

        let library = Library::open(&path)?;
        let progress = read(&library)?;
        assert_eq!(progress.last_page, Some(1));
        assert_eq!(progress.parts[0].position_ms, 15_000);
        assert!(progress.parts[1].finished);
        assert_eq!(progress.parts[1].position_ms, 0);
        library.set_history_position(&key, 5_000, Some((2, 48_000)))?;
        let rewatched = read(&library)?;
        assert!(!rewatched.parts[1].finished, "回看已完播分集写入正进度时应清除完播标记");
        assert_eq!(rewatched.parts[1].position_ms, 5_000);
        library.finish_watch_part(&key, 2)?;
        let track_id = library.upsert_track(&Track {
            key: TrackKey::from_provider(&key),
            title: "重看测试".into(),
            artist: "UP".into(),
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
        })?;
        library.push_history(track_id, 0, Some((2, 48_000)))?;
        assert!(read(&library)?.parts[1].finished, "以 0ms 重新打开不应清除完播标记");
        library.push_history(track_id, 3_000, Some((2, 48_000)))?;
        assert!(!read(&library)?.parts[1].finished, "以正进度写入应清除完播标记");
        library.delete_history(&key)?;
        library.set_history_position(&key, 20_000, Some((1, 31_000)))?;
        assert!(library.watch_progress(&[key.clone()])?.is_empty());
        library.clear_history()?;
        assert!(library.watch_progress(&[key, "BVorphan".into()])?.is_empty());
        Ok(())
    }

    #[test]
    fn 升级旧断点时补上缺失位置并保留完播状态() -> Result<()> {
        for (db_page, db_at, page, web_at, finished, expected) in [
            (Some(2), 0, 2, 11_000, false, 11_000),
            (None, 24_000, 1, 0, false, 24_000),
            (Some(2), 44_000, 2, 0, true, 0),
            (None, 24_000, 1, 0, true, 0),
        ] {
            let dir = tempfile::tempdir()?;
            let path = dir.path().join("library.sqlite");
            let old = migration_fixture(&path, 9);
            old.execute("UPDATE history SET page_no = ?1, position_ms = ?2", params![db_page, db_at])?;
            drop(old);

            let key = String::from("BVlegacy");
            let legacy = std::collections::HashMap::from([(key.clone(), WatchProgress {
                last_page: Some(page),
                parts: vec![WatchPart { page, position_ms: web_at, duration_ms: Some(45_000), finished }],
            })]);
            let lib = Library::open(&path)?;
            lib.import_watch_progress(&legacy)?;
            lib.import_watch_progress(&legacy)?;
            drop(lib);

            let lib = Library::open(&path)?;
            let saved = lib.watch_progress(std::slice::from_ref(&key))?;
            let part = &saved[&key].parts[0];
            assert_eq!((saved[&key].last_page, part.page, part.position_ms, part.finished),
                (Some(page), page, expected, finished));
            assert_eq!(part.duration_ms, Some(45_000));
            assert_eq!(lib.history_resume(&key)?, Some((Some(page), expected)));
        }
        Ok(())
    }

    #[test]
    fn 没有分集号的旧历史接住网页断点() -> Result<()> {
        let library = lib();
        let video = track("legacy");
        library.push_history(library.upsert_track(&video)?, 24_000, None)?;
        let legacy = serde_json::from_str(r#"{
            "BVlegacy": {"last_page":2, "parts":[
                {"page":2, "position_ms":10000, "duration_ms":31000, "finished":false}
            ]}
        }"#).unwrap();
        library.import_watch_progress(&legacy)?;
        let entry = &library.history_with_time(1, None)?[0];
        assert_eq!((entry.page_no, entry.position_ms, entry.page_duration_ms), (Some(2), 10_000, Some(31_000)));
        Ok(())
    }

    #[test]
    fn 迁移只跑一次且版本正确() {
        let l = lib();
        assert_eq!(
            l.with(|c| c.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0)))
                .unwrap(),
            SCHEMA_VERSION
        );
        l.migrate().expect("重复迁移应该无害");
    }

    #[test]
    fn 同一个键永远同一个_id() {
        let l = lib();
        let a = l.upsert_track(&track("1")).unwrap();
        let b = l.upsert_track(&track("1")).unwrap();
        assert_eq!(a, b);
        let c = l.upsert_track(&track("2")).unwrap();
        assert_ne!(a, c);
    }

    #[test]
    fn 头像与_uid_能落库再读回() {
        let l = lib();
        let mut t = track("avatar");
        t.up_mid = Some(42);
        t.up_avatar = Some("https://i0.hdslb.com/face.jpg".into());
        l.upsert_track(&t).unwrap();
        let back = l.track_by_key(&t.key).unwrap().expect("应该读得到");
        assert_eq!(back.up_mid, Some(42));
        assert_eq!(back.up_avatar.as_deref(), Some("https://i0.hdslb.com/face.jpg"));
    }

    #[test]
    fn 后一次写入没有头像时不覆盖已有的() {
        let l = lib();
        let mut t = track("keep-avatar");
        t.up_avatar = Some("https://i0.hdslb.com/a.jpg".into());
        l.upsert_track(&t).unwrap();
        // 历史落库路径里的 Track 可能没有头像，不能把已有的冲掉。
        let mut bare = track("keep-avatar");
        bare.up_avatar = None;
        l.upsert_track(&bare).unwrap();
        let back = l.track_by_key(&t.key).unwrap().unwrap();
        assert_eq!(back.up_avatar.as_deref(), Some("https://i0.hdslb.com/a.jpg"));
    }

    #[test]
    fn 键集分页不跳行() {
        let l = lib();
        for i in 0..5 {
            l.upsert_track(&track(&i.to_string())).unwrap();
        }
        let first = l.page_tracks(None, 2).unwrap();
        assert_eq!(first.len(), 2);
        let cursor = PageCursor::from_store("2");
        let second = l.page_tracks(Some(&cursor), 2).unwrap();
        assert_eq!(second.len(), 2);
        assert_ne!(first[0].key, second[0].key);
    }

    #[test]
    fn 歌单重排只改一行且顺序正确() {
        let l = lib();
        let p = l.create_playlist("测试").unwrap();
        let ids: Vec<TrackId> = (0..3)
            .map(|i| l.upsert_track(&track(&i.to_string())).unwrap())
            .collect();
        for id in &ids {
            l.add_to_playlist(p.id, *id).unwrap();
        }
        // 把第三首挪到最前面
        l.reorder_playlist(p.id, ids[2], Some(ids[0])).unwrap();
        let list = l.playlist_tracks(p.id).unwrap();
        let titles: Vec<&str> = list.iter().map(|t| t.title.as_str()).collect();
        assert_eq!(titles, vec!["歌 2", "歌 0", "歌 1"]);
    }

    #[test]
    fn 歌单名不能为空() {
        let l = lib();
        assert!(l.create_playlist("  ").is_err());
    }

    #[test]
    fn 取消喜欢是保留意图而不是删行() {
        let l = lib();
        let id = l.upsert_track(&track("1")).unwrap();
        l.set_reaction(id, 42, ReactionKind::Like, true).unwrap();
        assert_eq!(l.pending_reactions(42, 10).unwrap().len(), 1);

        l.set_reaction(id, 42, ReactionKind::Like, false).unwrap();
        let pending = l.pending_reactions(42, 10).unwrap();
        assert_eq!(pending.len(), 1);
        assert!(!pending[0].want, "取消应该仍然是一条待推意图");
    }

    #[test]
    fn 旧同步回执保留最新取消意图() {
        let dir = temp_dir("stale-reaction-receipt");
        let l = Library::open(&dir.join("library.sqlite")).unwrap();
        let id = l.upsert_track(&track("BVstale")).unwrap();
        l.set_reaction(id, 42, ReactionKind::Like, true).unwrap();
        let sent = l.pending_reactions(42, 10).unwrap().remove(0);

        l.set_reaction(id, 42, ReactionKind::Like, false).unwrap();
        l.mark_reaction(&sent, ReactionState::Synced).unwrap();
        let pending = l.pending_reactions(42, 10).unwrap();
        let stored = l
            .with(|conn| {
                conn.query_row(
                    "SELECT want, state FROM reactions WHERE track_id = ?1",
                    [id.0],
                    |row| Ok((row.get::<_, bool>(0)?, row.get::<_, String>(1)?)),
                )
            })
            .unwrap();

        drop(l);
        std::fs::remove_dir_all(dir).unwrap();
        assert_eq!(stored, (false, "pending".into()));
        assert_eq!(pending.len(), 1);
    }

    #[test]
    fn 取消再喜欢后只有最新版本的回执能完成同步() {
        let dir = temp_dir("reaction-version");
        let l = Library::open(&dir.join("library.sqlite")).unwrap();
        let id = l.upsert_track(&track("BVversion")).unwrap();
        l.set_reaction(id, 42, ReactionKind::Like, true).unwrap();
        let sent = l.pending_reactions_all(42).unwrap().remove(0);

        let cancelled = l.set_reaction(id, 42, ReactionKind::Like, false).unwrap();
        let latest = l.set_reaction(id, 42, ReactionKind::Like, true).unwrap();
        assert!(sent.version < cancelled.version && cancelled.version < latest.version);

        l.mark_reaction(&sent, ReactionState::Synced).unwrap();
        l.mark_reaction(&cancelled, ReactionState::Rejected).unwrap();
        assert_eq!(l.pending_reactions_all(42).unwrap(), vec![latest.clone()]);

        l.mark_reaction(&latest, ReactionState::Synced).unwrap();
        assert!(l.pending_reactions_all(42).unwrap().is_empty());
        let repeated = l.set_reaction(id, 42, ReactionKind::Like, true).unwrap();
        assert!(latest.version < repeated.version);
        assert_eq!(repeated.state, ReactionState::Synced);

        drop(l);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn 可重试失败留在待办_永久拒绝才移除() {
        let l = lib();
        let id = l.upsert_track(&track("BVretry")).unwrap();
        l.set_reaction(id, 42, ReactionKind::Like, true).unwrap();

        let first = l.pending_reactions(42, 10).unwrap();
        assert_eq!(first.len(), 1);
        l.mark_reaction(&first[0], ReactionState::Pending).unwrap();
        let again = l.pending_reactions(42, 10).unwrap();
        assert_eq!(again.len(), 1, "可重试失败不能从待办里消失");
        assert_eq!(again[0].attempts, 1, "重试次数要累加，下一次轮转到后面的待办");

        l.mark_reaction(&again[0], ReactionState::Rejected).unwrap();
        assert!(
            l.pending_reactions(42, 10).unwrap().is_empty(),
            "永久拒绝不再重试"
        );
    }

    #[test]
    fn 全部待办一次取完不受批次上限影响() {
        let l = lib();
        for n in 0..21 {
            let id = l.upsert_track(&track(&n.to_string())).unwrap();
            l.set_reaction(id, 42, ReactionKind::Like, n % 2 == 0).unwrap();
        }
        assert_eq!(l.pending_reactions(42, 20).unwrap().len(), 20);
        assert_eq!(l.pending_reactions_all(42).unwrap().len(), 21);
    }

    #[test]
    fn 换号后旧账号的待推项被标成过期() {
        let l = lib();
        let id = l.upsert_track(&track("1")).unwrap();
        l.set_reaction(id, 1, ReactionKind::Like, true).unwrap();
        l.set_reaction(id, 2, ReactionKind::Like, true).unwrap();

        let changed = l.mark_accounts_stale(2).unwrap();
        assert_eq!(changed, 1);
        assert_eq!(l.pending_reactions(2, 10).unwrap().len(), 1);
        assert_eq!(l.pending_reactions(1, 10).unwrap().len(), 0);
    }

    #[test]
    fn 队列快照能覆盖写入() {
        let l = lib();
        assert_eq!(l.load_queue().unwrap(), None);
        l.save_queue(r#"["BV1","BV2"]"#).unwrap();
        l.save_queue(r#"["BV3"]"#).unwrap();
        assert_eq!(l.load_queue().unwrap().as_deref(), Some(r#"["BV3"]"#));
    }

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let stamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "bilimusic-store-{tag}-{}-{stamp}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn migration_fixture(path: &Path, version: i64) -> Connection {
        let mut conn = Connection::open(path).unwrap();
        let tx = conn.transaction().unwrap();
        for migration in &MIGRATIONS[..version as usize] {
            migration.apply(&tx).unwrap();
        }
        insert_migration_fixture_data(&tx).unwrap();
        tx.pragma_update(None, "user_version", version).unwrap();
        tx.commit().unwrap();
        conn
    }

    fn insert_migration_fixture_data(conn: &Connection) -> rusqlite::Result<()> {
        conn.execute_batch(
            "INSERT INTO tracks (id, provider_key, title) VALUES (4, 'BVlegacy', '旧曲目');
             INSERT INTO playlists (id, name, sort_key) VALUES (7, '旧歌单', 1024);
             INSERT INTO playlist_tracks (playlist_id, track_id, sort_key) VALUES (7, 4, 1024);
             INSERT INTO history (id, track_id, played_at) VALUES (9, 4, 1234);",
        )
    }

    fn open_and_check_migrated_library(path: &Path) -> Result<()> {
        let library = Library::open(path)?;
        assert_eq!(
            library.with(|conn| {
                conn.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            })?,
            SCHEMA_VERSION
        );
        assert_eq!(
            library.playlists()?,
            vec![Playlist {
                id: 7,
                name: "旧歌单".into(),
                sort_key: 1024,
            }]
        );
        let tracks = library.playlist_tracks(7)?;
        assert_eq!(tracks.len(), 1);
        assert_eq!(tracks[0].key.as_opaque(), "BVlegacy");
        let history = library.history_with_time(10, None)?;
        assert_eq!(history.len(), 1);
        assert_eq!(history[0].track.key.as_opaque(), "BVlegacy");
        assert_eq!((history[0].page_no, history[0].page_duration_ms), (None, None));
        assert_eq!((history[0].played_at, history[0].position_ms, history[0].id), (1234, 0, 9));
        Ok(())
    }

    #[test]
    fn 迁移_第七版保留进度和未知分p() {
        let dir = temp_dir("migrate-v7-history");
        let db = dir.join("library.sqlite");
        {
            let conn = migration_fixture(&db, 7);
            conn.execute("UPDATE history SET position_ms = 77000 WHERE id = 9", []).unwrap();
        }
        let library = Library::open(&db).unwrap();
        let row = library.history_with_time(1, None).unwrap().remove(0);
        assert_eq!((row.position_ms, row.page_no, row.page_duration_ms), (77_000, None, None));
        drop(library);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn 迁移_第六版待同步意图仍可同步() {
        let dir = temp_dir("migrate-v6-reactions");
        let db = dir.join("library.sqlite");
        {
            let conn = migration_fixture(&db, 6);
            conn.execute(
                "INSERT INTO reactions (track_id, mid, kind, want, attempts)
                 VALUES (4, 42, 'fav', 0, 2)",
                [],
            )
            .unwrap();
        }

        let l = Library::open(&db).unwrap();
        let pending = l.pending_reactions_all(42).unwrap();
        assert_eq!(pending.len(), 1);
        let reaction = &pending[0];
        assert_eq!(reaction.track_id, TrackId(4));
        assert_eq!(reaction.kind, ReactionKind::Fav);
        assert!(!reaction.want);
        assert_eq!(reaction.attempts, 2);
        assert_eq!(reaction.version, 0);
        l.mark_reaction(reaction, ReactionState::Synced).unwrap();
        assert!(l.pending_reactions_all(42).unwrap().is_empty());

        drop(l);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn 迁移_中断在第四版第一列后仍能重开() {
        let dir = temp_dir("migrate-v4-interrupted");
        let db = dir.join("library.sqlite");
        {
            let conn = migration_fixture(&db, 3);
            conn.execute("ALTER TABLE tracks ADD COLUMN up_mid INTEGER", [])
                .unwrap();
        }

        let first = open_and_check_migrated_library(&db);
        let second = open_and_check_migrated_library(&db);
        std::fs::remove_dir_all(dir).unwrap();
        assert!(
            first.is_ok() && second.is_ok(),
            "两次打开都应成功。第一次 {first:?}，第二次 {second:?}"
        );
    }

    #[test]
    fn 迁移_正常第三版升级保留歌单和历史() {
        let dir = temp_dir("migrate-v3");
        let db = dir.join("library.sqlite");
        drop(migration_fixture(&db, 3));

        open_and_check_migrated_library(&db).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn 迁移_第四版已加两列但版本未更新仍能重开() {
        let dir = temp_dir("migrate-v4-before-version");
        let db = dir.join("library.sqlite");
        {
            let conn = migration_fixture(&db, 3);
            conn.execute_batch(
                "ALTER TABLE tracks ADD COLUMN up_mid INTEGER;
                 ALTER TABLE tracks ADD COLUMN up_avatar TEXT;",
            )
            .unwrap();
        }

        open_and_check_migrated_library(&db).unwrap();
        open_and_check_migrated_library(&db).unwrap();
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn 迁移_当前版重开保留结构及数据() {
        let dir = temp_dir("migrate-current");
        let db = dir.join("library.sqlite");
        let schema_version: i64 = {
            let library = Library::open(&db).unwrap();
            library.with(insert_migration_fixture_data).unwrap();
            library
                .with(|conn| conn.pragma_query_value(None, "schema_version", |row| row.get(0)))
                .unwrap()
        };

        open_and_check_migrated_library(&db).unwrap();
        let schema_after_reopen: i64 = {
            let conn = Connection::open(&db).unwrap();
            conn.pragma_query_value(None, "schema_version", |row| row.get(0))
                .unwrap()
        };
        assert_eq!(schema_after_reopen, schema_version);
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn 迁移_中途失败回滚已执行的语句() {
        let dir = temp_dir("migrate-rollback");
        let db = dir.join("library.sqlite");
        {
            let conn = migration_fixture(&db, 2);
            conn.execute_batch(
                "INSERT INTO history (id, track_id, played_at) VALUES (10, 4, 5678);
                 CREATE INDEX idx_history_track ON history(played_at);",
            )
            .unwrap();
        }

        let error = Library::open(&db)
            .err()
            .expect("第三版迁移应在建索引时失败");
        assert!(error
            .to_string()
            .contains("index idx_history_track already exists"));
        {
            let conn = Connection::open(&db).unwrap();
            let version: i64 = conn
                .pragma_query_value(None, "user_version", |row| row.get(0))
                .unwrap();
            let history_count: i64 = conn
                .query_row("SELECT COUNT(*) FROM history", [], |row| row.get(0))
                .unwrap();
            assert_eq!((version, history_count), (2, 2));
        }
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn 下载记录与错误跨重开保留() {
        let dir = temp_dir("downloads");
        let db = dir.join("library.sqlite");
        let audio = dir.join("晴天 [BV1xx411c7mD].m4a");
        std::fs::write(&audio, b"audio").unwrap();

        {
            let l = Library::open(&db).unwrap();
            l.save_download(
                &track("done"),
                Some(audio.to_str().unwrap()),
                "done",
                None,
            )
            .unwrap();
            l.save_download(&track("failed"), None, "failed", Some("yt-dlp 退出 1"))
                .unwrap();
        }

        let l = Library::open(&db).unwrap();
        let rows = l.downloads().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].key.as_opaque(), "BVdone");
        assert_eq!(rows[0].path.as_deref(), audio.to_str());
        assert_eq!(rows[0].state, "done");
        assert_eq!(rows[0].error, None);
        assert_eq!(rows[1].state, "failed");
        assert_eq!(rows[1].error.as_deref(), Some("yt-dlp 退出 1"));

        l.delete_download("BVdone").unwrap();
        assert_eq!(l.downloads().unwrap().len(), 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn 从磁盘补录的下载能读回也能删掉() {
        let dir = temp_dir("adopt");
        let db = dir.join("library.sqlite");
        let path = dir.join("未知曲目 [BV1xx411c7mD].m4a");
        let l = Library::open(&db).unwrap();
        let key = TrackKey::from_provider("BV1xx411c7mD");
        l.adopt_download(&key, "未知曲目", path.to_str().unwrap())
            .unwrap();

        let rows = l.downloads().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].title, "未知曲目");
        assert_eq!(rows[0].state, "done");

        l.delete_download("BV1xx411c7mD").unwrap();
        assert!(l.downloads().unwrap().is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn 五版旧库升级会补上下载错误列() {
        let dir = temp_dir("migrate-v5");
        let db = dir.join("library.sqlite");
        drop(migration_fixture(&db, 5));

        let l = Library::open(&db).unwrap();
        let columns = l
            .with(|conn| {
                let mut stmt = conn.prepare("PRAGMA table_info(downloads)")?;
                let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
                rows.collect::<rusqlite::Result<Vec<_>>>()
            })
            .unwrap();
        assert!(
            columns.iter().any(|name| name == "error"),
            "v6 应该给 downloads 补 error 列，实际列：{columns:?}"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn 历史可以删单条与清空() {
        let l = lib();
        let a = l.upsert_track(&track("BV1a")).unwrap();
        let b = l.upsert_track(&track("BV1b")).unwrap();
        l.push_history(a, 0, None).unwrap();
        l.push_history(b, 0, None).unwrap();
        // 真正的播放之间隔着秒，这里也要隔开一毫秒，否则 played_at 并列看不出顺序。
        std::thread::sleep(std::time::Duration::from_millis(2));
        l.push_history(a, 0, None).unwrap();
        // 同一个视频只留一条，重播的是把时间往前挪。
        let repeated = l.history(10).unwrap();
        assert_eq!(repeated.len(), 2);
        assert_eq!(repeated[0].key.as_opaque(), "BVBV1a", "重播过的排在最前");

        let key = track("BV1a").key.as_opaque().to_string();
        let n = l.delete_history(&key).unwrap();
        assert!(n >= 1, "BV1a 至少删掉一条，实际 {n}");
        assert_eq!(l.history(10).unwrap().len(), 1, "删掉 a 之后只剩 b");

        l.clear_history().unwrap();
        assert_eq!(l.history(10).unwrap().len(), 0);
    }

    #[test]
    fn 队列快照能带进度() {
        let l = lib();
        l.save_queue(r#"{"keys":["BV1"],"index":0,"position_ms":90362}"#).unwrap();
        let raw = l.load_queue().unwrap().unwrap();
        let v: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(v["position_ms"], 90362);
    }

    #[test]
    fn 设置可以覆盖() {
        let l = lib();
        assert_eq!(l.get_setting("volume").unwrap(), None);
        l.set_setting("volume", "0.5").unwrap();
        l.set_setting("volume", "0.8").unwrap();
        assert_eq!(l.get_setting("volume").unwrap().as_deref(), Some("0.8"));
    }

    #[test]
    fn 历史位置能回写() {
        let l = lib();
        let a = l.upsert_track(&track("BVpos")).unwrap();
        l.push_history(a, 0, None).unwrap();
        l.set_history_position("BVBVpos", 42_500, None).unwrap();
        let rows = l.history_with_time(10, None).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].position_ms, 42_500, "回写之后读到的应该是新位置");
    }

    #[test]
    fn 历史位置随分p一起更新() {
        let l = lib();
        let id = l.upsert_track(&track("parts")).unwrap();
        let p2 = Some((2, 192_000));
        l.push_history(id, 77_000, p2).unwrap();
        l.push_history(id, 0, p2).unwrap();
        assert_eq!(l.history_position("BVparts").unwrap(), Some(77_000));
        l.push_history(id, 0, Some((1, 197_000))).unwrap();
        let row = l.history_with_time(1, None).unwrap().remove(0);
        assert_eq!((row.page_no, row.page_duration_ms, row.position_ms), (Some(1), Some(197_000), 0));
        l.set_history_position("BVparts", 42_500, p2).unwrap();
        let row = l.history_with_time(1, None).unwrap().remove(0);
        assert_eq!((row.page_no, row.page_duration_ms, row.position_ms), (Some(2), Some(192_000), 42_500));
    }

    #[test]
    fn 历史按播放时间和_id_翻页_不重复不跳过() {
        let l = lib();
        // 倒序写入，让 A/B 成为最新两条，C/D 更早。
        for key in ["BVpage4", "BVpage3", "BVpage2", "BVpage1"] {
            let id = l.upsert_track(&track(key)).unwrap();
            l.push_history(id, 0, None).unwrap();
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        let first = l.history_with_time(2, None).unwrap();
        assert_eq!(first.len(), 2);
        let cursor = (first[1].played_at, first[1].id);

        // 把 D 重新播一次，它会跳到最前；旧的 B 游标仍应只带出 C。
        let d = l.upsert_track(&track("BVpage4")).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(2));
        l.push_history(d, 0, None).unwrap();
        let older = l.history_with_time(2, Some(cursor)).unwrap();
        assert_eq!(older.len(), 1, "D 跳到最前后，C 仍应可读");
        assert_eq!(older[0].track.key.as_opaque(), "BVBVpage3");
        assert!(
            !older.iter().any(|row| row.track.key.as_opaque() == "BVBVpage2"),
            "B 已经在上一页，不能重复"
        );
    }

    #[test]
    fn 重开时零位置不覆盖已看进度() {
        let l = lib();
        let a = l.upsert_track(&track("BVresume")).unwrap();
        l.push_history(a, 0, None).unwrap();
        l.set_history_position("BVBVresume", 42_500, None).unwrap();
        // 重新打开视频时先写一条 0 历史，不能把续播点清掉。
        l.push_history(a, 0, None).unwrap();
        assert_eq!(l.history_position("BVBVresume").unwrap(), Some(42_500));
    }

    #[test]
    fn 批量观看进度跨批并维持历史和分集顺序() -> Result<()> {
        let library = lib();
        let keys = (0..=500).map(|index| format!("BV{index:04}")).collect::<Vec<_>>();
        for (index, position) in [(500, 22_000), (5, 11_000), (0, 0)] {
            let id = library.upsert_track(&track(&format!("{index:04}")))?;
            library.push_history(id, position, Some((1, 60_000)))?;
            library.set_history_position(&keys[index], position + 1, Some((3, 60_000)))?;
        }
        let mut requested = keys.clone();
        requested.reverse();
        requested.push(keys[500].clone());
        assert_eq!(library.history_positions(&requested)?, vec![
            (keys[500].clone(), 22_001),
            (keys[5].clone(), 11_001),
            (keys[0].clone(), 1),
        ]);
        let parts = library.watch_progress(&requested)?;
        assert_eq!(parts.len(), 3);
        for (index, position) in [(500, 22_001), (5, 11_001), (0, 1)] {
            let progress = &parts[&keys[index]];
            assert_eq!(progress.last_page, Some(3));
            assert_eq!(progress.parts.iter().map(|part| part.page).collect::<Vec<_>>(), [1, 3]);
            assert_eq!(progress.parts[1].position_ms, position);
        }
        assert!(library.history_positions(&[])?.is_empty());
        assert!(library.watch_progress(&[])?.is_empty());
        Ok(())
    }

    #[test]
    fn 同名下载键重映射不误删记录且残缺曲目更新不清空既有封面与时长() {
        let l = lib();
        let full = Track {
            key: TrackKey::from_provider("BV1FULL"),
            title: "完整标题".into(),
            artist: "原作者".into(),
            duration: Some(Millis(210_000)),
            cover: Some("https://example.com/cover.jpg".into()),
            accent: None,
            views: None,
            danmaku: None,
            up_avatar: Some("https://example.com/avatar.jpg".into()),
            up_mid: Some(7),
            tname: None,
            typeid: None,
            pages: None,
        };
        l.save_download(&full, Some("/tmp/full.m4a"), "done", None).unwrap();
        l.rekey_download("BV1FULL", "BV1FULL").unwrap();
        let downloads = l.downloads().unwrap();
        assert_eq!(downloads.len(), 1, "同名重映射不能把自己的下载记录删掉");
        assert_eq!(downloads[0].key.as_opaque(), "BV1FULL");

        let partial = Track {
            key: TrackKey::from_provider("BV1FULL"),
            title: "新标题".into(),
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
        l.upsert_track(&partial).unwrap();
        let stored = l.track_by_key(&full.key).unwrap().expect("曲目还在");
        assert_eq!(stored.title, "新标题");
        assert_eq!(stored.artist, "原作者", "空作者不能覆盖已有作者");
        assert_eq!(stored.cover.as_deref(), Some("https://example.com/cover.jpg"));
        assert_eq!(stored.duration, Some(Millis(210_000)));
    }

    #[test]
    fn 批量历史进度只返回问到的键() {
        let l = lib();
        for (n, position) in [("batch1", 11_000), ("batch2", 22_000)] {
            let id = l.upsert_track(&track(n)).unwrap();
            l.push_history(id, 0, None).unwrap();
            l.set_history_position(&format!("BV{n}"), position, None).unwrap();
        }
        let rows = l
            .history_positions(&["BVbatch1".into(), "BVmissing".into()])
            .unwrap();
        assert_eq!(rows, vec![("BVbatch1".to_string(), 11_000)]);
        assert!(l.history_positions(&[]).unwrap().is_empty());
    }

    #[test]
    fn 历史按时间倒序() {
        let l = lib();
        let a = l.upsert_track(&track("1")).unwrap();
        let b = l.upsert_track(&track("2")).unwrap();
        l.push_history(a, 0, None).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(2));
        l.push_history(b, 0, None).unwrap();
        let h = l.history(10).unwrap();
        assert_eq!(h[0].title, "歌 2");
    }

    #[test]
    fn 歌单支持重命名移除曲目与删除() {
        let l = lib();
        let p1 = l.create_playlist("第一张").unwrap();
        let p2 = l.create_playlist("第二张").unwrap();
        let a = l.upsert_track(&track("A")).unwrap();
        let b = l.upsert_track(&track("B")).unwrap();
        l.add_to_playlist(p1.id, a).unwrap();
        l.add_to_playlist(p1.id, b).unwrap();

        let renamed = l.rename_playlist(p1.id, "  夜听  ").unwrap();
        assert_eq!(renamed.name, "夜听");
        assert!(l.rename_playlist(p1.id, "   ").is_err(), "空歌单名应被拒绝");
        assert!(l.rename_playlist(p1.id, &p2.name).is_err(), "重名歌单应被拒绝");
        assert!(l.rename_playlist(999_999, "不存在").is_err(), "不存在的歌单应报错");

        assert_eq!(l.track_id_by_key(&TrackKey::from_provider("BVA")).unwrap(), Some(a));
        assert_eq!(l.track_id_by_key(&TrackKey::from_provider("BVNONE")).unwrap(), None);

        l.reorder_playlist(p1.id, b, Some(a)).unwrap();
        let ordered: Vec<_> = l
            .playlist_tracks(p1.id)
            .unwrap()
            .into_iter()
            .map(|t| t.key.as_opaque().to_string())
            .collect();
        assert_eq!(ordered, vec!["BVB", "BVA"]);

        l.remove_from_playlist(p1.id, &TrackKey::from_provider("BVB")).unwrap();
        let remaining: Vec<_> = l
            .playlist_tracks(p1.id)
            .unwrap()
            .into_iter()
            .map(|t| t.key.as_opaque().to_string())
            .collect();
        assert_eq!(remaining, vec!["BVA"]);

        l.delete_playlist(p1.id).unwrap();
        let list = l.playlists().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, p2.id);
        assert!(l.playlist_tracks(p1.id).unwrap().is_empty());

        // 同名新建应被拒绝，重排支持移到末尾、自身无操作、空隙耗尽重算和成员校验。
        assert!(l.create_playlist("第二张").is_err(), "同名歌单不应重复创建");
        let p3 = l.create_playlist("排序测试").unwrap();
        let c = l.upsert_track(&track("C")).unwrap();
        assert!(l.reorder_playlist(p3.id, a, None).is_err(), "空歌单重排缺失项应报错");
        l.add_to_playlist(p3.id, a).unwrap();
        l.add_to_playlist(p3.id, b).unwrap();
        l.add_to_playlist(p3.id, c).unwrap();
        l.reorder_playlist(p3.id, a, Some(a)).unwrap();
        l.reorder_playlist(p3.id, a, None).unwrap();
        let order = || {
            l.playlist_tracks(p3.id)
                .unwrap()
                .into_iter()
                .map(|t| t.key.as_opaque().to_string())
                .collect::<Vec<_>>()
        };
        assert_eq!(order(), vec!["BVB", "BVC", "BVA"]);
        // 连续反复插入同一区间，超过 log2(1024) 次后触发整表 respace。
        for _ in 0..14 {
            l.reorder_playlist(p3.id, a, Some(c)).unwrap();
            assert_eq!(order(), vec!["BVB", "BVA", "BVC"]);
            l.reorder_playlist(p3.id, c, Some(a)).unwrap();
            assert_eq!(order(), vec!["BVB", "BVC", "BVA"]);
        }
    }

    #[test]
    fn rekey_download_同步迁移watch_parts并在写锁竞争下等待() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("library.sqlite");
        let lib = Library::open(&path).unwrap();
        let mut old = track("RK");
        old.key = TrackKey::from_provider("BVRK_p1");
        let id = lib.upsert_track(&old).unwrap();
        lib.save_download(&old, None, "done", None).unwrap();
        lib.push_history(id, 9_000, Some((1, 30_000))).unwrap();
        lib.rekey_download("BVRK_p1", "BVRK").unwrap();
        let progress = lib.watch_progress(&["BVRK".into()]).unwrap();
        assert_eq!(progress.get("BVRK").unwrap().parts.len(), 1);
        assert_eq!(progress.get("BVRK").unwrap().parts[0].position_ms, 9_000);
        lib.delete_history("BVRK").unwrap();
        assert!(lib.watch_progress(&["BVRK".into()]).unwrap().is_empty());

        // 若目标 key 已存在孤立的 watch_parts last_page=1 行，迁移后仍只能保留一条 last_page=1。
        let mut old2 = track("RK2");
        old2.key = TrackKey::from_provider("BVRK2_p1");
        lib.upsert_track(&old2).unwrap();
        lib.save_download(&old2, None, "done", None).unwrap();
        lib.with(|conn| {
            conn.execute(
                "INSERT INTO watch_parts (provider_key, page, position_ms, duration_ms, finished, last_page) VALUES ('BVRK2', 2, 5000, 30000, 0, 1)",
                [],
            )?;
            conn.execute(
                "INSERT INTO watch_parts (provider_key, page, position_ms, duration_ms, finished, last_page) VALUES ('BVRK2_p1', 1, 2000, 30000, 0, 1)",
                [],
            )?;
            Ok(())
        }).unwrap();
        let mut other = Connection::open(&path).unwrap();
        let tx = other
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .unwrap();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            done_tx.send(lib.rekey_download("BVRK2_p1", "BVRK2")).unwrap();
            done_tx.send(lib.create_playlist("等待写锁").map(|_| ())).unwrap();
            lib
        });
        assert!(matches!(
            done_rx.recv_timeout(Duration::from_millis(120)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ));
        tx.commit().unwrap();
        done_rx.recv_timeout(Duration::from_secs(6)).unwrap().unwrap();
        done_rx.recv_timeout(Duration::from_secs(6)).unwrap().unwrap();
        let lib = worker.join().unwrap();
        let flagged: Vec<u32> = lib
            .with(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT page FROM watch_parts WHERE provider_key = 'BVRK2' AND last_page = 1",
                )?;
                let rows = stmt.query_map([], |row| row.get(0))?;
                rows.collect()
            })
            .unwrap();
        assert_eq!(flagged, vec![2]);
        let migrated_pages: Vec<(u32, i64, bool)> = lib
            .with(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT page, position_ms, last_page FROM watch_parts WHERE provider_key = 'BVRK2' ORDER BY page",
                )?;
                let rows = stmt.query_map([], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?;
                rows.collect()
            })
            .unwrap();
        assert_eq!(migrated_pages, vec![(1, 2000, false), (2, 5000, true)]);
        let remaining_old: i64 = lib
            .with(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM watch_parts WHERE provider_key = 'BVRK2_p1'",
                    [],
                    |row| row.get(0),
                )
            })
            .unwrap();
        assert_eq!(remaining_old, 0);

        // 同页冲突时应合并较新的进度、finished 和 last_page。
        let mut t_to = track("RKCONFLICT");
        t_to.key = TrackKey::from_provider("BVRKCONFLICT");
        let mut t_from = track("RKCONFLICT_p1");
        t_from.key = TrackKey::from_provider("BVRKCONFLICT_p1");
        lib.upsert_track(&t_to).unwrap();
        lib.upsert_track(&t_from).unwrap();
        lib.save_download(&t_from, None, "done", None).unwrap();
        lib.with(|conn| {
            conn.execute(
                "INSERT INTO watch_parts (provider_key, page, position_ms, duration_ms, finished, last_page) VALUES ('BVRKCONFLICT', 1, 0, NULL, 0, 0)",
                [],
            )?;
            conn.execute(
                "INSERT INTO watch_parts (provider_key, page, position_ms, duration_ms, finished, last_page) VALUES ('BVRKCONFLICT_p1', 1, 50000, 60000, 1, 1)",
                [],
            )?;
            Ok(())
        })
        .unwrap();
        lib.rekey_download("BVRKCONFLICT_p1", "BVRKCONFLICT").unwrap();
        let merged: (i64, Option<i64>, bool, bool) = lib
            .with(|conn| {
                conn.query_row(
                    "SELECT position_ms, duration_ms, finished, last_page FROM watch_parts WHERE provider_key = 'BVRKCONFLICT' AND page = 1",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?)),
                )
            })
            .unwrap();
        assert_eq!(merged, (50_000, Some(60_000), true, true));
    }

    #[test]
    fn 负版本号数据库在迁移时明确报错而不是越界() {
        let dir = temp_dir("neg-version");
        let path = dir.join("library.db");
        let conn = Connection::open(&path).unwrap();
        conn.pragma_update(None, "user_version", -1i64).unwrap();
        drop(conn);
        let err = match Library::open(&path) {
            Ok(_) => panic!("负版本号数据库不应成功打开"),
            Err(err) => err,
        };
        assert!(matches!(err, StoreError::Invalid(ref msg) if msg.contains("版本异常")), "{err:?}");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn 迁移旧下载扫描期间不持有连接锁() {
        let dir = temp_dir("migrate-unlocked");
        let path = dir.join("library.db");
        let lib = Library::open(&path).unwrap();
        lib.migrate_legacy_downloads(|| {
            // 如果 migrate_legacy_downloads 在扫描时持有 self.conn，此处 lock 会立即失败。
            let _guard = lib.conn.try_lock().expect("scan 回调期间不应持有数据库连接锁");
            Ok(vec![(
                TrackKey::from_provider("BVLEGACY1"),
                "旧下载".into(),
                "/tmp/legacy.m4a".into(),
            )])
        })
        .unwrap();
        let downloads = lib.downloads().unwrap();
        assert_eq!(downloads.len(), 1);
        assert_eq!(downloads[0].key.as_opaque(), "BVLEGACY1");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn 重排歌单遇到极端sort_key差值时自动重算而不溢出() {
        let dir = temp_dir("reorder-overflow");
        let lib = Library::open(&dir.join("library.db")).unwrap();
        let playlist = lib.create_playlist("极端排序").unwrap();
        let t1 = track("RO1");
        let t2 = track("RO2");
        let id1 = lib.upsert_track(&t1).unwrap();
        let id2 = lib.upsert_track(&t2).unwrap();
        lib.add_to_playlist(playlist.id, id1).unwrap();
        lib.add_to_playlist(playlist.id, id2).unwrap();
        lib.with(|conn| {
            conn.execute(
                "UPDATE playlist_tracks SET sort_key = ?1 WHERE playlist_id = ?2 AND track_id = ?3",
                params![i64::MIN, playlist.id, id1.0],
            )?;
            conn.execute(
                "UPDATE playlist_tracks SET sort_key = ?1 WHERE playlist_id = ?2 AND track_id = ?3",
                params![i64::MAX, playlist.id, id2.0],
            )?;
            Ok(())
        })
        .unwrap();
        lib.reorder_playlist(playlist.id, id2, Some(id1)).unwrap();
        let ordered = lib.playlist_tracks(playlist.id).unwrap();
        assert_eq!(ordered.len(), 2);
        assert_eq!(ordered[0].key.as_opaque(), "BVRO2");
        assert_eq!(ordered[1].key.as_opaque(), "BVRO1");
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn v11_迁移补齐复合索引且重复打开幂等() -> Result<()> {
        let dir = temp_dir("migrate-v11-indexes");
        let db = dir.join("library.sqlite");
        drop(migration_fixture(&db, 10));

        let lib = Library::open(&db)?;
        let indexes = |library: &Library| -> Result<Vec<String>> {
            library.with(|conn| {
                let mut stmt = conn.prepare(
                    "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_history_played_id', 'idx_downloads_created_track') ORDER BY name",
                )?;
                let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
                rows.collect()
            })
        };
        assert_eq!(
            indexes(&lib)?,
            vec!["idx_downloads_created_track", "idx_history_played_id"]
        );
        drop(lib);

        let reopened = Library::open(&db)?;
        assert_eq!(
            reopened.with(|c| c.pragma_query_value(None, "user_version", |r| r.get::<_, i64>(0)))?,
            SCHEMA_VERSION
        );
        assert_eq!(
            indexes(&reopened)?,
            vec!["idx_downloads_created_track", "idx_history_played_id"]
        );
        let _ = std::fs::remove_dir_all(dir);
        Ok(())
    }

    #[test]
    fn checkpoint_wal_在文件库上刷回并截断_wal() -> Result<()> {
        let dir = temp_dir("wal-checkpoint");
        let db = dir.join("library.sqlite");
        let wal = dir.join("library.sqlite-wal");
        let lib = Library::open(&db)?;
        for i in 0..20 {
            lib.upsert_track(&track(&format!("WAL{i}")))?;
        }
        lib.checkpoint_wal()?;
        if wal.exists() {
            assert_eq!(std::fs::metadata(&wal)?.len(), 0, "WAL 截断后应为 0 字节");
        }
        let rows = lib.page_tracks(None, 50)?;
        assert_eq!(rows.len(), 20);
        drop(lib);
        let _ = std::fs::remove_dir_all(dir);
        Ok(())
    }

    #[test]
    fn backup_to_导出一致性快照且拒绝覆盖已有文件或符号链接() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = dir.path().join("library.sqlite");
        let backup = dir.path().join("backup.sqlite");
        let lib = Library::open(&db)?;
        let item = track("BK1");
        let id = lib.upsert_track(&item)?;
        let playlist = lib.create_playlist("备份歌单")?;
        lib.add_to_playlist(playlist.id, id)?;

        lib.backup_to(&backup)?;
        let reopened = Library::open(&backup)?;
        assert_eq!(reopened.playlists()?.len(), 1);
        assert_eq!(reopened.playlists()?[0].name, "备份歌单");
        assert_eq!(reopened.playlist_tracks(playlist.id)?.len(), 1);
        assert_eq!(reopened.playlist_tracks(playlist.id)?[0].key, item.key);
        drop(reopened);

        let before_overwrite = std::fs::read(&backup)?;
        let err = lib.backup_to(&backup).expect_err("应拒绝覆盖已存在的备份文件");
        assert!(matches!(err, StoreError::Io(ref io) if io.kind() == std::io::ErrorKind::AlreadyExists), "{err:?}");
        assert_eq!(std::fs::read(&backup)?, before_overwrite);

        #[cfg(unix)]
        {
            let target = dir.path().join("outside.sqlite");
            std::fs::write(&target, b"keep-target")?;
            let link = dir.path().join("link.sqlite");
            std::os::unix::fs::symlink(&target, &link)?;
            let err = lib.backup_to(&link).expect_err("应拒绝写入符号链接");
            assert!(matches!(err, StoreError::Io(ref io) if io.kind() == std::io::ErrorKind::AlreadyExists), "{err:?}");
            assert_eq!(std::fs::read(&target)?, b"keep-target");
        }
        Ok(())
    }
}
