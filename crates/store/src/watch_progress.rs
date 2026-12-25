use super::{distinct_keys, Library, Result, KEY_BATCH_SIZE};
use rusqlite::{params, params_from_iter, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::OnceLock;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WatchPart {
    pub page: u32,
    pub position_ms: u64,
    pub duration_ms: Option<u64>,
    pub finished: bool,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct WatchProgress {
    pub last_page: Option<u32>,
    pub parts: Vec<WatchPart>,
}

const WATCH_PROGRESS_SINGLE_SQL: &str =
    "SELECT w.provider_key, w.page, w.position_ms, w.duration_ms, w.finished, w.last_page, h.page_no
     FROM watch_parts w
     LEFT JOIN tracks t ON t.provider_key = w.provider_key
     LEFT JOIN history h ON h.track_id = t.id
     WHERE w.provider_key = ? ORDER BY w.provider_key, w.page";

fn build_watch_progress_in_sql(size: usize) -> String {
    let mut sql = String::with_capacity(280 + size * 3);
    sql.push_str(
        "SELECT w.provider_key, w.page, w.position_ms, w.duration_ms, w.finished, w.last_page, h.page_no
         FROM watch_parts w
         LEFT JOIN tracks t ON t.provider_key = w.provider_key
         LEFT JOIN history h ON h.track_id = t.id
         WHERE w.provider_key IN (",
    );
    for idx in 0..size {
        if idx > 0 {
            sql.push_str(", ");
        }
        sql.push('?');
    }
    sql.push_str(") ORDER BY w.provider_key, w.page");
    sql
}

fn watch_progress_bucket(len: usize) -> usize {
    match len {
        1 => 1,
        2..=8 => 8.min(KEY_BATCH_SIZE),
        9..=32 => 32.min(KEY_BATCH_SIZE),
        33..=128 => 128.min(KEY_BATCH_SIZE),
        _ => KEY_BATCH_SIZE,
    }
}

fn watch_progress_sql(bucket: usize) -> &'static str {
    static B8: OnceLock<String> = OnceLock::new();
    static B32: OnceLock<String> = OnceLock::new();
    static B128: OnceLock<String> = OnceLock::new();
    static BMAX: OnceLock<String> = OnceLock::new();
    match bucket {
        1 => WATCH_PROGRESS_SINGLE_SQL,
        8 => B8.get_or_init(|| build_watch_progress_in_sql(8)).as_str(),
        32 => B32.get_or_init(|| build_watch_progress_in_sql(32)).as_str(),
        128 => B128.get_or_init(|| build_watch_progress_in_sql(128)).as_str(),
        _ => BMAX
            .get_or_init(|| build_watch_progress_in_sql(KEY_BATCH_SIZE))
            .as_str(),
    }
}

impl Library {
    pub fn watch_progress(&self, keys: &[String]) -> Result<HashMap<String, WatchProgress>> {
        if keys.is_empty() {
            return Ok(HashMap::new());
        }
        self.with(|conn| {
            let keys = distinct_keys(keys);
            let mut result = HashMap::<String, WatchProgress>::new();
            for batch in keys.chunks(KEY_BATCH_SIZE) {
                let bucket = watch_progress_bucket(batch.len());
                let mut stmt = conn.prepare_cached(watch_progress_sql(bucket))?;
                let pad = batch[batch.len() - 1];
                let params = batch
                    .iter()
                    .copied()
                    .chain(std::iter::repeat(pad).take(bucket - batch.len()));
                let mut rows = stmt.query(params_from_iter(params))?;
                let mut current: Option<(String, WatchProgress)> = None;
                while let Some(row) = rows.next()? {
                    let key_str = row.get_ref(0)?.as_str()?;
                    let progress = match current.as_mut() {
                        Some((current_key, progress)) if current_key == key_str => progress,
                        _ => {
                            if let Some((prev_key, prev_progress)) =
                                current.replace((key_str.to_owned(), WatchProgress::default()))
                            {
                                result.insert(prev_key, prev_progress);
                            }
                            &mut current.as_mut().unwrap().1
                        }
                    };
                    let page = row.get(1)?;
                    let last_page = row.get::<_, Option<u32>>(6)?;
                    if last_page.is_some() {
                        progress.last_page = last_page;
                    } else if row.get::<_, bool>(5)? {
                        progress.last_page = Some(page);
                    }
                    progress.parts.push(WatchPart {
                        page,
                        position_ms: row.get::<_, i64>(2)?.max(0) as u64,
                        duration_ms: row.get::<_, Option<i64>>(3)?.map(|ms| ms.max(0) as u64),
                        finished: row.get(4)?,
                    });
                }
                if let Some((prev_key, prev_progress)) = current {
                    result.insert(prev_key, prev_progress);
                }
            }
            Ok(result)
        })
    }

    pub fn import_watch_progress(&self, legacy: &HashMap<String, WatchProgress>) -> Result<()> {
        if legacy.is_empty() {
            return Ok(());
        }
        let mut conn = self.connection()?;
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let mut history_stmt = tx.prepare_cached(
            "SELECT h.track_id, h.page_no, h.position_ms FROM history h
             JOIN tracks t ON t.id = h.track_id WHERE t.provider_key = ?1",
        )?;
        let mut has_last_stmt = tx.prepare_cached(
            "SELECT EXISTS (SELECT 1 FROM watch_parts WHERE provider_key = ?1 AND last_page = 1)",
        )?;
        let mut insert = tx.prepare_cached(
            "INSERT INTO watch_parts (provider_key, page, position_ms, duration_ms, finished, last_page)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(provider_key, page) DO UPDATE SET
                position_ms = CASE
                    WHEN watch_parts.finished THEN watch_parts.position_ms
                    WHEN excluded.finished AND excluded.position_ms = 0 THEN 0
                    ELSE coalesce(nullif(watch_parts.position_ms, 0), excluded.position_ms)
                END,
                duration_ms = coalesce(watch_parts.duration_ms, excluded.duration_ms),
                finished = max(watch_parts.finished, excluded.finished),
                last_page = max(watch_parts.last_page, excluded.last_page)",
        )?;
        for (key, progress) in legacy {
            let history = history_stmt
                .query_row([key], |row| {
                    Ok((
                        row.get::<_, i64>(0)?,
                        row.get::<_, Option<u32>>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                })
                .optional()?;
            let last_page = history.and_then(|(_, page, _)| page).or(progress.last_page);
            let existing_has_last_page: bool = has_last_stmt.query_row([key], |row| row.get(0))?;
            let mark_last_page = !existing_has_last_page && progress.last_page.is_some();
            for part in &progress.parts {
                let position = match history {
                    Some((_, None, at)) if last_page == Some(part.page) && part.position_ms == 0 && !part.finished => at,
                    _ => crate::ms_to_i64(part.position_ms),
                };
                insert.execute(params![key, part.page, position, part.duration_ms.map(crate::ms_to_i64), part.finished, mark_last_page && progress.last_page == Some(part.page)])?;
            }
            if let (Some((id, _, _)), Some(page)) = (history, last_page) {
                let mut update_history = tx.prepare_cached(
                    "UPDATE history SET page_no = w.page, position_ms = w.position_ms,
                         page_duration_ms = coalesce(w.duration_ms, history.page_duration_ms)
                     FROM watch_parts w WHERE history.track_id = ?1 AND w.provider_key = ?2 AND w.page = ?3",
                )?;
                update_history.execute(params![id, key, page])?;
            }
        }
        drop(history_stmt);
        drop(has_last_stmt);
        drop(insert);
        tx.commit()?;
        Ok(())
    }

    pub fn finish_watch_part(&self, key: &str, page: u32) -> Result<()> {
        self.with(|conn| {
            conn.execute(
                "UPDATE watch_parts SET finished = 1, position_ms = 0 WHERE provider_key = ?1 AND page = ?2",
                params![key, page],
            )?;
            Ok(())
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bilimusic_model::{Millis, Track, TrackKey};

    #[test]
    fn import_watch_progress_合并冲突保留已完成与非零断点并支持完播标记() {
        let lib = Library::open_in_memory().unwrap();
        let track = Track {
            key: TrackKey::from_provider("BV1WP0000001"),
            title: "多 P 教程".into(),
            artist: "UP".into(),
            duration: Some(Millis(60_000)),
            cover: None,
            accent: None,
            views: None,
            danmaku: None,
            up_avatar: None,
            up_mid: None,
            tname: None,
            typeid: None,
            pages: Some(2),
        };
        let track_id = lib.upsert_track(&track).unwrap();
        lib.push_history(track_id, 15_000, Some((1, 60_000))).unwrap();

        let mut first = HashMap::new();
        first.insert(
            "BV1WP0000001".to_string(),
            WatchProgress {
                last_page: Some(2),
                parts: vec![
                    WatchPart {
                        page: 1,
                        position_ms: 0,
                        duration_ms: Some(60_000),
                        finished: true,
                    },
                    WatchPart {
                        page: 2,
                        position_ms: 25_000,
                        duration_ms: Some(90_000),
                        finished: false,
                    },
                ],
            },
        );
        lib.import_watch_progress(&first).unwrap();

        // 再次导入零进度不覆盖已有的 P2 断点，也不取消 P1 已完成状态
        let mut second = HashMap::new();
        second.insert(
            "BV1WP0000001".to_string(),
            WatchProgress {
                last_page: Some(1),
                parts: vec![
                    WatchPart {
                        page: 1,
                        position_ms: 5_000,
                        duration_ms: None,
                        finished: false,
                    },
                    WatchPart {
                        page: 2,
                        position_ms: 0,
                        duration_ms: None,
                        finished: false,
                    },
                ],
            },
        );
        lib.import_watch_progress(&second).unwrap();

        let got = lib
            .watch_progress(&["BV1WP0000001".into(), "BV1WP0000001".into()])
            .unwrap();
        let entry = got.get("BV1WP0000001").unwrap();
        assert_eq!(entry.parts.len(), 2);
        assert!(entry.parts[0].finished);
        assert_eq!(entry.parts[1].position_ms, 25_000);

        lib.finish_watch_part("BV1WP0000001", 2).unwrap();
        let after = lib.watch_progress(&["BV1WP0000001".into()]).unwrap();
        let p2 = &after.get("BV1WP0000001").unwrap().parts[1];
        assert!(p2.finished);
        assert_eq!(p2.position_ms, 0);
    }

    #[test]
    fn import_watch_progress_仅保留一条last_page标记() {
        let lib = Library::open_in_memory().unwrap();
        let mut first = HashMap::new();
        first.insert(
            "BV1LASTPAGE1".to_string(),
            WatchProgress {
                last_page: Some(2),
                parts: vec![WatchPart {
                    page: 2,
                    position_ms: 12_000,
                    duration_ms: Some(60_000),
                    finished: false,
                }],
            },
        );
        lib.import_watch_progress(&first).unwrap();

        let mut second = HashMap::new();
        second.insert(
            "BV1LASTPAGE1".to_string(),
            WatchProgress {
                last_page: Some(1),
                parts: vec![WatchPart {
                    page: 1,
                    position_ms: 3_000,
                    duration_ms: Some(60_000),
                    finished: false,
                }],
            },
        );
        lib.import_watch_progress(&second).unwrap();

        let flagged: i64 = lib
            .with(|conn| {
                conn.query_row(
                    "SELECT COUNT(*) FROM watch_parts WHERE provider_key = 'BV1LASTPAGE1' AND last_page = 1",
                    [],
                    |row| row.get(0),
                )
            })
            .unwrap();
        assert_eq!(flagged, 1);
        let got = lib.watch_progress(&["BV1LASTPAGE1".into()]).unwrap();
        assert_eq!(got.get("BV1LASTPAGE1").unwrap().last_page, Some(2));
    }

    #[test]
    fn import_watch_progress_在写锁竞争时等待而不是立即报busy() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("library.sqlite");
        let lib = Library::open(&path).unwrap();
        let mut other = rusqlite::Connection::open(&path).unwrap();
        let tx = other
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .unwrap();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let worker = std::thread::spawn(move || {
            let mut batch = HashMap::new();
            batch.insert(
                "BV1WAIT00001".to_string(),
                WatchProgress {
                    last_page: Some(1),
                    parts: vec![WatchPart {
                        page: 1,
                        position_ms: 4_000,
                        duration_ms: Some(30_000),
                        finished: false,
                    }],
                },
            );
            done_tx.send(lib.import_watch_progress(&batch)).unwrap();
        });
        assert!(matches!(
            done_rx.recv_timeout(std::time::Duration::from_millis(120)),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout)
        ));
        tx.commit().unwrap();
        done_rx
            .recv_timeout(std::time::Duration::from_secs(6))
            .unwrap()
            .unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn watch_progress_跨分桶尺寸查询保持精确语义与多p聚合() {
        let lib = Library::open_in_memory().unwrap();
        let mut legacy = HashMap::new();
        let mut keys = Vec::new();
        for idx in 0..505 {
            let key = format!("BV{idx:010}");
            keys.push(key.clone());
            if idx % 2 == 0 {
                legacy.insert(
                    key,
                    WatchProgress {
                        last_page: Some(2),
                        parts: vec![
                            WatchPart {
                                page: 1,
                                position_ms: idx as u64,
                                duration_ms: Some(10_000),
                                finished: false,
                            },
                            WatchPart {
                                page: 2,
                                position_ms: 0,
                                duration_ms: Some(20_000),
                                finished: true,
                            },
                        ],
                    },
                );
            }
        }
        lib.import_watch_progress(&legacy).unwrap();

        for count in [1, 2, 8, 9, 32, 33, 128, 129, 500, 505] {
            let mut query_keys = keys[..count].to_vec();
            if count > 1 {
                query_keys.push(keys[0].clone());
            }
            let got = lib.watch_progress(&query_keys).unwrap();
            let expected_present = (count + 1) / 2;
            assert_eq!(got.len(), expected_present, "count={count}");
            for idx in (0..count).step_by(2) {
                let entry = &got[&keys[idx]];
                assert_eq!(entry.last_page, Some(2));
                assert_eq!(entry.parts.len(), 2);
                assert_eq!(entry.parts[0].position_ms, idx as u64);
                assert!(entry.parts[1].finished);
            }
        }
        assert!(lib.watch_progress(&[]).unwrap().is_empty());
    }
}
