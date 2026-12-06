use super::{distinct_keys, Library, Result, KEY_BATCH_SIZE};
use rusqlite::{params, params_from_iter, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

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

impl Library {
    pub fn watch_progress(&self, keys: &[String]) -> Result<HashMap<String, WatchProgress>> {
        self.with(|conn| {
            let keys = distinct_keys(keys);
            let mut result = HashMap::<String, WatchProgress>::new();
            for batch in keys.chunks(KEY_BATCH_SIZE) {
                let placeholders = std::iter::repeat("?").take(batch.len()).collect::<Vec<_>>().join(", ");
                let mut stmt = conn.prepare(&format!(
                    "SELECT w.provider_key, w.page, w.position_ms, w.duration_ms, w.finished, w.last_page, h.page_no
                     FROM watch_parts w
                     LEFT JOIN tracks t ON t.provider_key = w.provider_key
                     LEFT JOIN history h ON h.track_id = t.id
                     WHERE w.provider_key IN ({placeholders}) ORDER BY w.provider_key, w.page",
                ))?;
                let mut rows = stmt.query(params_from_iter(batch))?;
                while let Some(row) = rows.next()? {
                    let progress = result.entry(row.get(0)?).or_default();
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
            }
            Ok(result)
        })
    }

    pub fn import_watch_progress(&self, legacy: &HashMap<String, WatchProgress>) -> Result<()> {
        let mut conn = self.connection()?;
        let tx = conn.transaction()?;
        for (key, progress) in legacy {
            let history = tx.query_row(
                "SELECT h.track_id, h.page_no, h.position_ms FROM history h
                 JOIN tracks t ON t.id = h.track_id WHERE t.provider_key = ?1",
                [key],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Option<u32>>(1)?, row.get::<_, i64>(2)?)),
            ).optional()?;
            let last_page = history.and_then(|(_, page, _)| page).or(progress.last_page);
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
            for part in &progress.parts {
                let position = match history {
                    Some((_, None, at)) if last_page == Some(part.page) && part.position_ms == 0 && !part.finished => at,
                    _ => part.position_ms as i64,
                };
                insert.execute(params![key, part.page, position, part.duration_ms.map(|ms| ms as i64), part.finished, progress.last_page == Some(part.page)])?;
            }
            if let (Some((id, _, _)), Some(page)) = (history, last_page) {
                tx.execute(
                    "UPDATE history SET page_no = w.page, position_ms = w.position_ms,
                         page_duration_ms = coalesce(w.duration_ms, history.page_duration_ms)
                     FROM watch_parts w WHERE history.track_id = ?1 AND w.provider_key = ?2 AND w.page = ?3",
                    params![id, key, page],
                )?;
            }
        }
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
