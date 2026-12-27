//! 队列快照持久化、启动恢复与听歌/观看切换书签。

use std::sync::atomic::Ordering;
use std::sync::Arc;

use bilimusic_bili::PageRef;
use bilimusic_model::{Track, TrackKey};
use serde::ser::SerializeSeq;
use serde::{Deserialize, Deserializer, Serialize, Serializer};

use super::{lock, Engine};
#[cfg(test)]
use super::WatchOptions;
use crate::state::{PlayerState, Queue, QueueEntry};
use crate::wire::{QueueView, WireError};

#[derive(Clone, PartialEq, Eq)]
pub(super) struct PersistedQueueKey {
    queue_gen: u64,
    current_key: Option<String>,
    index: Option<usize>,
    position_ms: u64,
    page_no: Option<u32>,
    page_cid: Option<u64>,
    has_bookmark: bool,
    offline_hash: u64,
}

fn offline_flags_hash(entries: &[QueueEntry]) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for entry in entries {
        hash ^= u64::from(entry.offline);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

struct TrackRefs<'a>(&'a [QueueEntry]);

impl Serialize for TrackRefs<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut seq = serializer.serialize_seq(Some(self.0.len()))?;
        for entry in self.0 {
            seq.serialize_element(&entry.track)?;
        }
        seq.end()
    }
}

struct OfflineFlagRefs<'a>(&'a [QueueEntry]);

impl Serialize for OfflineFlagRefs<'_> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut seq = serializer.serialize_seq(Some(self.0.len()))?;
        for entry in self.0 {
            seq.serialize_element(&entry.offline)?;
        }
        seq.end()
    }
}

#[derive(Serialize)]
struct QueueSnapshotRef<'a> {
    tracks: TrackRefs<'a>,
    index: Option<usize>,
    position_ms: u64,
    page: Option<&'a PageRef>,
    offline: OfflineFlagRefs<'a>,
}

struct LenientBool(bool);

impl<'de> Deserialize<'de> for LenientBool {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct LenientBoolVisitor;
        impl<'de> serde::de::Visitor<'de> for LenientBoolVisitor {
            type Value = LenientBool;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("a boolean or ignored value")
            }
            fn visit_bool<E>(self, v: bool) -> Result<Self::Value, E> {
                Ok(LenientBool(v))
            }
            fn visit_i64<E>(self, _: i64) -> Result<Self::Value, E> {
                Ok(LenientBool(false))
            }
            fn visit_u64<E>(self, _: u64) -> Result<Self::Value, E> {
                Ok(LenientBool(false))
            }
            fn visit_f64<E>(self, _: f64) -> Result<Self::Value, E> {
                Ok(LenientBool(false))
            }
            fn visit_str<E>(self, _: &str) -> Result<Self::Value, E> {
                Ok(LenientBool(false))
            }
            fn visit_unit<E>(self) -> Result<Self::Value, E> {
                Ok(LenientBool(false))
            }
            fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Self::Value, A::Error> {
                while seq.next_element::<serde::de::IgnoredAny>()?.is_some() {}
                Ok(LenientBool(false))
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                while map.next_entry::<serde::de::IgnoredAny, serde::de::IgnoredAny>()?.is_some() {}
                Ok(LenientBool(false))
            }
        }
        deserializer.deserialize_any(LenientBoolVisitor)
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum SavedQueueRaw {
    Legacy(Vec<String>),
    Snapshot {
        #[serde(default)]
        keys: Vec<String>,
        #[serde(default)]
        tracks: Vec<Track>,
        #[serde(default)]
        index: Option<u64>,
        #[serde(default)]
        position_ms: Option<u64>,
        #[serde(default)]
        page: Option<serde_json::Value>,
        #[serde(default)]
        offline: Vec<LenientBool>,
    },
}

#[derive(Clone)]
pub(super) struct QueueBookmark {
    pub(super) current: Option<(TrackKey, u64)>,
    pub(super) page: Option<(TrackKey, PageRef)>,
}

impl Engine {
    pub(super) fn save_queue_resume_before_local(&self) {
        if lock(&self.local_track).is_some() {
            return;
        }
        let current = lock(&self.queue).current().map(|entry| entry.track.key.clone());
        let Some(key) = current else { return };
        let (is_stopped, is_state_track) = {
            let state = lock(&self.state);
            (
                matches!(&*state, PlayerState::Stopped { track, .. } if track == &key),
                state.track() == Some(&key),
            )
        };
        if is_state_track {
            let position = self.position_for_flags(&key, is_stopped, true, false);
            *lock(&self.pending_resume) = Some((key, position));
            self.persist_queue();
        }
    }

    pub(super) fn select_listen_track(&self, track: &Track) {
        let mut queue = lock(&self.queue);
        if !queue.jump_by_key(&track.key) {
            let was_empty = queue.is_empty();
            let id = queue.push_back(track.clone());
            queue.jump(id);
            if was_empty && *lock(&self.shuffle_pref) {
                queue.set_shuffle(true);
            }
        }
    }

    pub(super) fn listen_queue_bookmark(&self) -> QueueBookmark {
        let key = lock(&self.queue).current().map(|entry| entry.track.key.clone());
        let current = key.map(|key| {
            let at = self.listen_queue_position(&key);
            (key, at)
        });
        QueueBookmark { current, page: lock(&self.page).clone() }
    }

    pub(super) fn restore_queue_bookmark(&self) -> bool {
        if let Some(bookmark) = lock(&self.listen_bookmark).take() {
            *lock(&self.pending_resume) = bookmark.current;
            *lock(&self.page) = bookmark.page;
            true
        } else {
            false
        }
    }

    pub(super) fn pending_resume_for(&self, key: &TrackKey) -> Option<u64> {
        lock(&self.pending_resume)
            .as_ref()
            .filter(|(track, _)| track == key)
            .map(|(_, at)| *at)
    }

    pub(super) fn stopped_resume_for(&self, key: &TrackKey) -> Option<u64> {
        lock(&self.stopped_resume)
            .as_ref()
            .filter(|(track, _)| track == key)
            .map(|(_, at)| *at)
    }

    pub(super) fn discard_resume_for_other_track(&self, key: Option<&TrackKey>) {
        let mut pending = lock(&self.pending_resume);
        if pending.as_ref().is_some_and(|(track, _)| Some(track) != key) {
            *pending = None;
        }
    }

    pub(super) fn persist_queue(&self) {
        let current = lock(&self.queue).current().map(|entry| entry.track.key.clone());
        let bookmark = lock(&self.listen_bookmark).clone();
        let has_bookmark = bookmark.is_some();
        let (position_ms, page) = current.as_ref().map_or((0, None), |key| {
            if let Some(bookmark) = &bookmark {
                let at = bookmark.current.as_ref()
                    .filter(|(current, _)| current == key)
                    .map_or(0, |(_, at)| *at);
                let page = bookmark.page.as_ref()
                    .filter(|(current, _)| current == key)
                    .map(|(_, page)| page.clone());
                (at, page)
            } else {
                (self.listen_queue_position(key), self.active_page(key))
            }
        });
        let page_no = page.as_ref().map(|p| p.no);
        let page_cid = page.as_ref().map(|p| p.cid);

        let _persist_guard = lock(&self.queue_persist_gate);
        let (stamp, json) = {
            let queue = lock(&self.queue);
            let stamp = PersistedQueueKey {
                queue_gen: queue.generation(),
                current_key: queue.current().map(|entry| entry.track.key.as_opaque().to_owned()),
                index: queue.index(),
                position_ms,
                page_no,
                page_cid,
                has_bookmark,
                offline_hash: offline_flags_hash(queue.entries()),
            };
            if lock(&self.last_persisted_queue).as_ref() == Some(&stamp) {
                self.queue_persist_dirty.store(false, Ordering::Release);
                return;
            }
            // 直接流式序列化借用切片：省去 queue.items() 全队列克隆与 serde_json::Value DOM 构建。
            let snapshot = QueueSnapshotRef {
                tracks: TrackRefs(queue.entries()),
                index: stamp.index,
                position_ms,
                page: page.as_ref(),
                offline: OfflineFlagRefs(queue.entries()),
            };
            match serde_json::to_string(&snapshot) {
                Ok(json) => (stamp, json),
                Err(_) => return,
            }
        };
        // 队列锁已释放，SQLite 磁盘写入不阻塞队列读写。
        match self.library.save_queue(&json) {
            Ok(()) => {
                *lock(&self.last_persisted_queue) = Some(stamp);
                self.queue_persist_dirty.store(false, Ordering::Release);
                #[cfg(test)]
                self.queue_persist_writes.fetch_add(1, Ordering::Relaxed);
            }
            Err(error) => {
                self.queue_persist_dirty.store(true, Ordering::Release);
                eprintln!("保存播放队列失败：{error}");
            }
        }
    }

    pub(super) fn flush_queue_persist_if_dirty(&self) {
        if self.queue_persist_dirty.load(Ordering::Acquire) {
            self.persist_queue();
        }
    }

    fn listen_queue_position(&self, key: &TrackKey) -> u64 {
        let local_matches = {
            let local = lock(&self.local_track);
            match local.as_ref() {
                Some(local_key) if local_key != key => {
                    drop(local);
                    return self.pending_resume_for(key).unwrap_or(0);
                }
                Some(_) => true,
                None => false,
            }
        };
        let (is_stopped, is_state_track) = {
            let state = lock(&self.state);
            (
                matches!(&*state, PlayerState::Stopped { track, .. } if track == key),
                state.track() == Some(key),
            )
        };
        self.position_for_flags(key, is_stopped, is_state_track, local_matches)
    }

    /// 启动时恢复上次的队列，缺的曲目在后台慢慢补齐。
    ///
    /// 先恢复能立刻拿到的，剩下的交给 [`Engine::backfill_queue`]，
    /// 启动不会被几十次网络请求拖住。
    pub(super) fn restore_queue(self: &Arc<Self>) {
        let Ok(Some(raw)) = self.library.load_queue() else {
            return;
        };
        // 兼容旧格式：老版本存的是纯 key 数组。
        let (keys, saved_index, saved_ms, saved_tracks, saved_page, offline): (
            Vec<String>,
            usize,
            u64,
            Vec<Track>,
            Option<PageRef>,
            Vec<bool>,
        ) = match serde_json::from_str::<SavedQueueRaw>(&raw) {
            Ok(SavedQueueRaw::Legacy(keys)) => (keys, 0, 0, Vec::new(), None, Vec::new()),
            Ok(SavedQueueRaw::Snapshot {
                keys,
                tracks,
                index,
                position_ms,
                page,
                offline,
            }) => (
                keys,
                index.unwrap_or(0) as usize,
                position_ms.unwrap_or(0),
                tracks,
                page.and_then(|v| serde_json::from_value::<PageRef>(v).ok()),
                offline.into_iter().map(|b| b.0).collect(),
            ),
            Err(_) => {
                // 极少数损坏快照回退到宽松 Value 解析，确保仍能读出合法字段。
                let parsed: serde_json::Value = match serde_json::from_str(&raw) {
                    Ok(v) => v,
                    Err(_) => return,
                };
                let saved_page = serde_json::from_value::<PageRef>(parsed["page"].clone()).ok();
                let offline = parsed["offline"]
                    .as_array()
                    .map(|values| values.iter().map(|value| value.as_bool().unwrap_or(false)).collect::<Vec<_>>())
                    .unwrap_or_default();
                let keys = parsed["keys"]
                    .as_array()
                    .map(|a| a.iter().filter_map(|v| v.as_str().map(|s| s.to_string())).collect())
                    .unwrap_or_default();
                let tracks = serde_json::from_value::<Vec<Track>>(parsed["tracks"].clone())
                    .unwrap_or_default();
                (
                    keys,
                    parsed["index"].as_u64().unwrap_or(0) as usize,
                    parsed["position_ms"].as_u64().unwrap_or(0),
                    tracks,
                    saved_page,
                    offline,
                )
            }
        };
        *lock(&self.last_persisted_queue) = None;
        if keys.is_empty() && saved_tracks.is_empty() {
            return;
        }
        if !saved_tracks.is_empty() {
            // 新格式：曲目就在快照里，直接恢复，不用等网络。
            self.remember_many(&saved_tracks);
            let start = saved_index.min(saved_tracks.len().saturating_sub(1));
            let mut q = lock(&self.queue);
            q.replace_from_tracks(&saved_tracks, start);
            if *lock(&self.shuffle_pref) {
                q.set_shuffle(true);
            }
            q.restore_offline_flags(&offline);
            let key = &saved_tracks[start].key;
            *lock(&self.pending_resume) = Some((key.clone(), saved_ms));
            *lock(&self.page) = saved_page.map(|page| (key.clone(), page));
            return;
        }
        let tracks = self.tracks_for(&keys);
        if !tracks.is_empty() {
            let start = saved_index.min(tracks.len().saturating_sub(1));
            let mut q = lock(&self.queue);
            q.replace_from_tracks(&tracks, start);
            if *lock(&self.shuffle_pref) {
                q.set_shuffle(true);
            }
            q.restore_offline_flags(&offline);
        }
        let saved_key = TrackKey::from_provider(keys[saved_index.min(keys.len() - 1)].clone());
        *lock(&self.pending_resume) = Some((saved_key, saved_ms));

        // 有缺的就后台补，补完再整体替换队列。
        let already = tracks.len();
        if already < keys.len() && !self.stopped.load(Ordering::Acquire) {
            // 补全期间用户可能清空、重排、切歌或换了新队列。记下开始时的
            // 队列代数，回来时只要变过就不覆盖。
            let generation = lock(&self.queue).generation();
            let weak = Arc::downgrade(self);
            let mut stop_rx = self.stop_tx.subscribe();
            let total = keys.len();
            *lock(&self.restoring) = Some((already, total));
            let spawned = self.spawn_bg(async move {
                for (idx, key) in keys.iter().enumerate() {
                    let Some(engine) = weak.upgrade() else { return };
                    if engine.stopped.load(Ordering::Acquire) || *stop_rx.borrow() {
                        *lock(&engine.restoring) = None;
                        return;
                    }
                    let need_fetch = !lock(&engine.known).contains_key(key);
                    let fetched = if need_fetch {
                        let track_key = TrackKey::from_provider(key.clone());
                        let detail_res = tokio::select! {
                            biased;
                            _ = stop_rx.wait_for(|&stopped| stopped) => {
                                *lock(&engine.restoring) = None;
                                return;
                            }
                            res = engine.source.detail(&track_key) => res,
                        };
                        if let Ok(detail) = detail_res {
                            engine.remember(&detail.track);
                        }
                        true
                    } else {
                        false
                    };
                    let done = {
                        let known = lock(&engine.known);
                        keys.iter()
                            .enumerate()
                            .filter(|(i, k)| *i <= idx || known.contains_key(*k))
                            .count()
                    };
                    *lock(&engine.restoring) = Some((done, total));
                    if fetched {
                        drop(engine);
                        // 限速队列本身会排队，这里只需要给彼此留点间隔。
                        if super::sleep_until_stopped(
                            &mut stop_rx,
                            std::time::Duration::from_millis(400),
                        )
                        .await
                        {
                            if let Some(engine) = weak.upgrade() {
                                *lock(&engine.restoring) = None;
                            }
                            return;
                        }
                    }
                }
                let Some(engine) = weak.upgrade() else { return };
                if engine.stopped.load(Ordering::Acquire) || *stop_rx.borrow() {
                    *lock(&engine.restoring) = None;
                    return;
                }
                let filled = engine.tracks_for(&keys);
                let mut q = lock(&engine.queue);
                if replace_queue_if_untouched(&mut q, generation, &filled, saved_index)
                    && *lock(&engine.shuffle_pref)
                {
                    q.set_shuffle(true);
                }
                drop(q);
                *lock(&engine.restoring) = None;
            });
            if !spawned {
                *lock(&self.restoring) = None;
            }
        }
    }

    /// 按 key 列表取已知曲目，顺序保持。
    pub(super) fn tracks_for(&self, keys: &[String]) -> Vec<Track> {
        let known = lock(&self.known);
        keys.iter().filter_map(|k| known.get(k).cloned()).collect()
    }

    pub fn queue_append(&self, tracks: Vec<Track>) -> QueueView {
        let view = {
            let mut queue = lock(&self.queue);
            let was_empty = queue.is_empty();
            for track in tracks {
                if queue.entry_id_of(track.key.as_opaque()).is_none() {
                    self.remember_persisted(&track);
                    queue.push_back(track);
                }
            }
            if was_empty && !queue.is_empty() && *lock(&self.shuffle_pref) {
                queue.set_shuffle(true);
            }
            QueueView {
                items: queue.items(),
                index: queue.index(),
            }
        };
        self.persist_queue();
        view
    }

    /// 从队列里移除一首。移除的是当前项时，光标落到原位置的下一首。
    pub fn queue_remove(&self, key: &str) -> Result<QueueView, WireError> {
        let player_idle = matches!(*lock(&self.state), PlayerState::Idle);
        let view = {
            let mut queue = lock(&self.queue);
            let id = queue
                .entry_id_of(key)
                .ok_or_else(|| WireError::input("key", "这一项不在队列里"))?;
            let was_current = queue.current().is_some_and(|entry| entry.id == id);
            queue.remove(id);
            if was_current && player_idle {
                self.discard_resume_for_other_track(queue.current().map(|entry| &entry.track.key));
            }
            QueueView {
                items: queue.items(),
                index: queue.index(),
            }
        };
        self.persist_queue();
        Ok(view)
    }

    /// 清空队列。
    pub fn queue_clear(&self) -> Result<QueueView, WireError> {
        let saved = lock(&self.queue).take_clear_snapshot();
        if saved.is_some() {
            *lock(&self.cleared_queue) = saved;
        }
        self.persist_queue();
        self.emit_state();
        Ok(QueueView {
            items: Vec::new(),
            index: None,
        })
    }

    /// 撤销最近一次清空：整个队列原样放回，随机顺序和当前项都不丢。
    pub fn queue_undo_clear(&self) -> Result<QueueView, WireError> {
        let saved = lock(&self.cleared_queue).take();
        let Some(saved) = saved else {
            return Err(WireError::input("queue", "没有可撤销的清空"));
        };
        let view = {
            let mut q = lock(&self.queue);
            q.restore_from_snapshot(saved);
            let pref = *lock(&self.shuffle_pref);
            q.set_shuffle(pref);
            QueueView {
                items: q.items(),
                index: q.index(),
            }
        };
        self.persist_queue();
        self.emit_state();
        Ok(view)
    }

    /// 队列内重排。`from` 与 `to` 都是条目身份，不是下标，所以重排后光标不会错位。
    pub fn queue_move(&self, from: &str, to: Option<&str>) -> Result<QueueView, WireError> {
        let view = {
            let mut queue = lock(&self.queue);
            let from_id = queue
                .entry_id_of(from)
                .ok_or_else(|| WireError::input("from", "这一项不在队列里"))?;
            let before = to.map(|key| queue.entry_id_of(key)
                .ok_or_else(|| WireError::input("to", "目标项不在队列里"))).transpose()?;
            if before != Some(from_id) {
                queue.move_entry(from_id, before);
            }
            QueueView {
                items: queue.items(),
                index: queue.index(),
            }
        };
        self.persist_queue();
        Ok(view)
    }

    /// 队列恢复进度。界面据此显示「正在恢复 n/m」。
    pub fn queue_restore_progress(&self) -> Option<(usize, usize)> {
        *lock(&self.restoring)
    }

    pub fn queue_view(&self) -> QueueView {
        let q = lock(&self.queue);
        QueueView {
            items: q.items(),
            index: q.index(),
        }
    }
}

/// 补全可能跨几秒到几十秒，期间用户可能清空、重排、切歌或换了新队列；
/// 只看曲目和下标不够——换到 X 再清空又会回到空队列。
fn replace_queue_if_untouched(
    queue: &mut Queue,
    generation: u64,
    filled: &[Track],
    saved_index: usize,
) -> bool {
    if filled.is_empty() || queue.generation() != generation {
        return false;
    }
    let start = saved_index.min(filled.len() - 1);
    queue.replace_from_tracks(filled, start);
    true
}

#[cfg(test)]
mod queue_restore_tests {
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    use super::{replace_queue_if_untouched, Engine};
    use crate::state::Queue;
    use bilimusic_model::{Track, TrackKey};
    use bilimusic_store::Library;

    fn track(key: &str) -> Track {
        Track {
            key: TrackKey::from_provider(key),
            title: key.into(),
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
        }
    }

    fn keys(items: &[Track]) -> Vec<String> {
        items
            .iter()
            .map(|t| t.key.as_opaque().to_string())
            .collect()
    }

    struct SavedQueue(PathBuf);

    impl SavedQueue {
        fn new(tracks: &[Track]) -> Self {
            static NEXT_ID: AtomicU64 = AtomicU64::new(0);
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let stamp = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir().join(format!(
                "bilimusic-queue-restore-{}-{stamp}-{id}",
                std::process::id()
            ));
            std::fs::create_dir(&dir).unwrap();
            let saved = Self(dir);
            let snapshot = serde_json::json!({
                "tracks": tracks,
                "index": 0,
                "position_ms": 65_000,
            });
            Library::open(&saved.db())
                .unwrap()
                .save_queue(&snapshot.to_string())
                .unwrap();
            saved
        }

        fn db(&self) -> PathBuf {
            self.0.join("library.sqlite")
        }

        fn persisted(&self) -> serde_json::Value {
            let json = Library::open(&self.db())
                .unwrap()
                .load_queue()
                .unwrap()
                .unwrap();
            serde_json::from_str(&json).unwrap()
        }
    }

    impl Drop for SavedQueue {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn 重启后续播队列的原分集() {
        use super::{lock, PageRef};

        let song = track("BV1Tb4y1a7sZ");
        let saved = SavedQueue::new(std::slice::from_ref(&song));
        let p2 = PageRef {
            no: 2,
            cid: 22,
            title: "镜音双子版".into(),
            duration_ms: 192_000,
        };
        let restart = || {
            let engine = Engine::open(&saved.db()).unwrap();
            engine.restore_queue();
            engine
        };
        let engine = restart();
        assert_eq!(engine.snapshot().page, None);
        assert_eq!(engine.snapshot().position_ms, 65_000);
        *lock(&engine.page) = Some((song.key.clone(), p2.clone()));
        engine.seek(30_000);
        drop(engine);

        let restarted = restart();
        let snapshot = restarted.snapshot();
        assert_eq!(snapshot.page.as_ref(), Some(&p2));
        assert_eq!(snapshot.position_ms, 30_000);
        assert_eq!(snapshot.duration_ms, 192_000);
        *lock(&restarted.listen_bookmark) = Some(restarted.listen_queue_bookmark());
        *lock(&restarted.page) = None;
        restarted.persist_queue();
        drop(restarted);

        let after_temporary_watch = restart().snapshot();
        assert_eq!(after_temporary_watch.page, Some(p2));
        assert_eq!(after_temporary_watch.position_ms, 30_000);
    }

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "真实网络与声卡"]
    async fn 临时观看后继续听原分集() {
        use super::{lock, WatchOptions};
        use crate::wire::PlayMode;
        use std::time::Duration;

        let saved = SavedQueue::new(&[]);
        let engine = Engine::new(&saved.db()).unwrap();
        engine.set_volume(0.0);
        let x = TrackKey::from_provider("BV1ZRihBkE8m");
        let y = TrackKey::from_provider("BV1GJ411x7h7");
        let origin = "http://127.0.0.1:9";
        let wait_for_phase = |phase| {
            let engine = engine.clone();
            async move {
                tokio::time::timeout(Duration::from_secs(20), async {
                    while engine.snapshot().phase != phase {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                    }
                })
                .await
                .unwrap();
            }
        };
        let view = engine
            .open_watch_page_with_pause(&x, origin, Some(2), Some(193_000), true)
            .await
            .unwrap();
        let p2 = view.pages.iter().find(|p| p.no == 2).unwrap();
        assert_ne!(p2.cid, view.pages[0].cid);
        wait_for_phase("paused").await;
        engine
            .set_mode(PlayMode::Listen, Some(193_000), Some(&x))
            .await
            .unwrap();
        engine.close_watch(Some(&x));

        let before = engine.snapshot();
        let audio_load = lock(&engine.state).token();
        let reopened = engine.open_watch_page_with_options(
            &x, origin, Some(2), Some(before.position_ms),
            WatchOptions { continue_audio: true, paused: true, ..Default::default() },
        ).await.unwrap();
        let after = engine.snapshot();
        assert_eq!(reopened.current_page, 2);
        assert_eq!(after.page.as_ref(), Some(p2));
        assert_eq!(after.duration_ms, p2.duration_ms);
        assert_eq!(after.position_ms, before.position_ms);
        assert_eq!(after.phase, "paused");
        assert_eq!(lock(&engine.state).token(), audio_load);
        engine.set_mode(PlayMode::Listen, None, Some(&x)).await.unwrap();
        engine.close_watch(Some(&x));

        let temporary = engine
            .open_watch_page_with_options(
                &y,
                origin,
                None,
                Some(10_000),
                WatchOptions { paused: true, preserve_listen_queue: true, ..Default::default() },
            )
            .await
            .unwrap();
        wait_for_phase("paused").await;
        assert_eq!(engine.active_page(&y).unwrap(), temporary.pages[0]);
        let restored = engine.close_watch(Some(&y));
        assert_eq!(restored.track.unwrap().key, x);
        assert_eq!(restored.position_ms, 193_000);

        engine.toggle_or_load().await.unwrap();
        wait_for_phase("playing").await;
        let resumed = engine.pause();
        assert_eq!(resumed.track.unwrap().key, x);
        assert!((193_000..=196_000).contains(&resumed.position_ms));
        assert_eq!(engine.active_page(&x).as_ref(), Some(p2));
        for at in [254_000, 130_000] {
            let sought = engine.seek(at);
            assert_eq!(sought.phase, "paused");
            assert_eq!(sought.position_ms, at, "暂停时跳转回执应包含解码后的进度");
            assert_eq!(lock(&engine.player).clock().position_ms(), at);
        }
        println!(
            "X P1={} P2={} / Y={} / 恢复位置={}ms",
            view.pages[0].cid, p2.cid, temporary.pages[0].cid, resumed.position_ms
        );
    }

    #[test]
    fn 收件箱追加队列去重并保留当前曲目的续播点() {
        let current = track("BV1");
        let next = track("BV2");
        let last = track("BV3");
        let saved = SavedQueue::new(std::slice::from_ref(&current));
        let engine = Engine::open_offline(&saved.db(), saved.0.clone()).unwrap();
        engine.set_shuffle(true);
        let queue = engine.queue_append(vec![next.clone(), current.clone(), next.clone(), last.clone()]);
        assert_eq!(queue.items, [current.clone(), next.clone(), last]);
        assert_eq!(queue.index, Some(0));
        assert_eq!(engine.track_of(&next.key).unwrap(), next);
        assert!(engine.snapshot().shuffle);
        assert_eq!(engine.snapshot().phase, "idle");
        drop(engine);
        let restored = Engine::open_offline(&saved.db(), saved.0.clone()).unwrap();
        assert_eq!(restored.queue_view().items, queue.items);
        assert_eq!(restored.snapshot().track, Some(current));
        assert_eq!(restored.snapshot().position_ms, 65_000);
        assert!(restored.snapshot().shuffle, "重启后应保持随机播放开关");
        restored.shutdown();
    }

    #[test]
    fn 循环与随机偏好重启后保持() {
        let a = track("BV1");
        let b = track("BV2");
        let saved = SavedQueue::new(&[a.clone(), b.clone()]);
        let engine = Engine::open_offline(&saved.db(), saved.0.clone()).unwrap();
        let snap = engine.set_repeat("one");
        assert_eq!(snap.repeat, "one");
        let snap = engine.set_shuffle(true);
        assert!(snap.shuffle);
        engine.shutdown();
        drop(engine);

        let reopened = Engine::open_offline(&saved.db(), saved.0.clone()).unwrap();
        let snap = reopened.snapshot();
        assert_eq!(snap.repeat, "one", "单曲循环应在重启后保留");
        assert!(snap.shuffle, "随机播放应在重启后保留");
        reopened.queue_clear().unwrap();
        assert!(reopened.snapshot().shuffle, "清空队列后随机偏好仍应保持");
        reopened.queue_append(vec![a.clone(), b.clone(), track("BV3")]);
        assert!(
            super::lock(&reopened.queue).shuffle(),
            "空队列开启随机后再追加曲目必须真正构建随机排列"
        );
        reopened.queue_clear().unwrap();
        reopened.queue_undo_clear().unwrap();
        assert!(reopened.snapshot().shuffle, "撤销清空后随机状态仍应保持");
        reopened.shutdown();
    }

    #[test]
    fn 播放前重排其他曲目保持续播点() {
        let a = track("BV1");
        let b = track("BV2");
        let c = track("BV3");
        let saved = SavedQueue::new(&[a.clone(), b.clone(), c.clone()]);
        let db = saved.db();

        let engine = Engine::open_offline(&db, saved.0.clone()).unwrap();
        let before = engine.snapshot();
        let reordered = engine
            .queue_move(c.key.as_opaque(), Some(b.key.as_opaque()))
            .unwrap();
        let after = engine.snapshot();
        let persisted = saved.persisted();
        drop(engine);
        let restarted = Engine::open_offline(&db, saved.0.clone()).unwrap().snapshot();

        assert_eq!(before.phase, "idle");
        assert_eq!(reordered.items, [a.clone(), c, b]);
        assert_eq!(reordered.index, Some(0));
        assert_eq!(persisted["tracks"], serde_json::json!(reordered.items));
        assert_eq!(persisted["index"], serde_json::json!(reordered.index));
        assert_eq!(persisted["position_ms"], 65_000, "重排后落盘的续播点");
        assert_eq!(before.position_ms, 65_000);
        assert_eq!(after.track.as_ref(), Some(&a));
        assert_eq!(after.position_ms, 65_000);
        assert_eq!(restarted.track, Some(a));
        assert_eq!(restarted.position_ms, 65_000);
    }

    #[test]
    fn 当前曲目移到队尾后重启仍从原处续播() {
        let first = track("BV1");
        let second = track("BV2");
        let third = track("BV3");
        let saved = SavedQueue::new(&[first.clone(), second.clone(), third.clone()]);
        let db = saved.db();
        let engine = Engine::open_offline(&db, saved.0.clone()).unwrap();

        let reordered = engine.queue_move(first.key.as_opaque(), None).unwrap();
        assert_eq!(reordered.items, [second, third, first.clone()]);
        assert_eq!(reordered.index, Some(2));
        drop(engine);

        let restarted = Engine::open_offline(&db, saved.0.clone()).unwrap().snapshot();
        assert_eq!(restarted.track, Some(first));
        assert_eq!(restarted.position_ms, 65_000);
    }

    #[test]
    fn 队列快照保存离线标记并兼容旧格式() {
        use super::lock;

        let a = track("BV1OFFLINE");
        let b = track("BV2ONLINE");
        let saved = SavedQueue::new(&[a.clone(), b.clone()]);
        let engine = Engine::open_offline(&saved.db(), saved.0.clone()).unwrap();
        lock(&engine.queue).set_offline(true);
        engine.persist_queue();

        let snapshot: serde_json::Value =
            serde_json::from_str(&engine.library.load_queue().unwrap().unwrap()).unwrap();
        assert_eq!(snapshot["offline"], serde_json::json!([true, true]));

        drop(engine);
        let restarted = Engine::open_offline(&saved.db(), saved.0.clone()).unwrap();
        restarted.restore_queue();
        assert_eq!(lock(&restarted.queue).offline_flags(), [true, true]);

        restarted
            .library
            .save_queue(
                &serde_json::json!({
                    "tracks": [a, b],
                    "index": 0,
                    "position_ms": 0
                })
                .to_string(),
            )
            .unwrap();
        restarted.restore_queue();
        assert_eq!(lock(&restarted.queue).offline_flags(), [false, false]);

        restarted
            .library
            .save_queue(
                &serde_json::json!({
                    "tracks": [a, b],
                    "index": 0,
                    "position_ms": 0,
                    "offline": ["x", true]
                })
                .to_string(),
            )
            .unwrap();
        restarted.restore_queue();
        assert_eq!(
            lock(&restarted.queue).offline_flags(),
            [false, true],
            "异常快照值不能让后续标记错位"
        );
    }

    #[tokio::test]
    async fn 追更列表读取真实历史_取消后保留历史和下载() {
        use crate::season_follow;
        use super::lock;
        let dir = tempfile::tempdir().unwrap();
        let db = dir.path().join("library.sqlite");
        let first = track("BV1FOLLOW");
        let second = track("BV2FOLLOW");
        let season = crate::wire::SeasonView {
            id: 7,
            title: "追更测试".into(),
            work_count: Some(2),
            episodes: vec![
                crate::wire::SeasonEpisodeView {
                    published_at: None,
                    key: first.key.as_opaque().into(),
                    title: first.title.clone(),
                    cover: None,
                    duration_ms: 60_000,
                    views: None,
                    current: false,
                },
                crate::wire::SeasonEpisodeView {
                    published_at: None,
                    key: second.key.as_opaque().into(),
                    title: second.title.clone(),
                    cover: None,
                    duration_ms: 60_000,
                    views: None,
                    current: false,
                },
            ],
        };
        let mut follows = Vec::new();
        season_follow::upsert(
            &mut follows,
            &season,
            "UP",
            None,
            first.key.as_opaque(),
            1_000,
        )
        .unwrap();
        let library = Library::open(&db).unwrap();
        season_follow::save(&library, &follows).unwrap();
        let audio = dir.path().join("保留音频.m4a");
        std::fs::write(&audio, b"audio").unwrap();
        let first_id = library.upsert_track(&first).unwrap();
        let second_id = library.upsert_track(&second).unwrap();
        library.push_history(first_id, 60_000, None).unwrap();
        library.push_history(second_id, 30_000, None).unwrap();
        library
            .save_download(&first, audio.to_str(), "done", None)
            .unwrap();

        drop(library);
        let engine = Engine::open_offline(&db, dir.path().to_owned()).unwrap();
        let mut rich = first.clone();
        rich.pages = Some(3);
        engine.remember(&rich);
        let summaries = engine.season_follow_list().await.unwrap();
        assert_eq!(
            lock(&engine.known).get(first.key.as_opaque()).unwrap().pages,
            Some(3),
            "追更目录不能覆盖已有多 P 信息"
        );
        assert_eq!(summaries.len(), 1);
        assert_eq!(summaries[0].watched_count, 1);
        assert_eq!(summaries[0].next.as_ref().unwrap().key, second.key.as_opaque());
        assert_eq!(summaries[0].next.as_ref().unwrap().resume_ms, Some(30_000));

        assert!(engine.season_follow_remove(7).await.unwrap().is_empty());
        assert!(season_follow::load(&engine.library).unwrap().is_empty());
        assert_eq!(
            engine
                .history_positions(&[first.key.as_opaque(), second.key.as_opaque()].map(str::to_string))
                .unwrap(),
            vec![(first.key.as_opaque().to_string(), 60_000), (second.key.as_opaque().to_string(), 30_000)]
        );
        assert_eq!(engine.downloads()[0].state, "done");
        drop(engine);
    }

    #[test]
    fn 移除当前曲目后新曲目从头开始() {
        let a = track("BV1");
        let b = track("BV2");
        let saved = SavedQueue::new(&[a.clone(), b.clone()]);
        let engine = Engine::open_offline(&saved.db(), saved.0.clone()).unwrap();
        assert_eq!(engine.snapshot().position_ms, 65_000);

        let queue = engine.queue_remove(a.key.as_opaque()).unwrap();
        let snapshot = engine.snapshot();
        let persisted = saved.persisted();
        assert_eq!(queue.items, [b.clone()]);
        assert_eq!(queue.index, Some(0));
        assert_eq!(snapshot.track, Some(b));
        assert_eq!(snapshot.position_ms, 0);
        assert_eq!(persisted["tracks"], serde_json::json!(queue.items));
        assert_eq!(persisted["index"], 0);
        assert_eq!(persisted["position_ms"], 0);
    }

    #[test]
    fn 移除加载中的曲目保持续播点() {
        let a = track("BV1");
        let b = track("BV2");
        let c = track("BV3");
        let saved = SavedQueue::new(&[a.clone(), b.clone(), c.clone()]);
        let engine = Engine::open(&saved.db()).unwrap();
        engine.restore_queue();
        assert_eq!(engine.snapshot().position_ms, 65_000);

        engine.begin_load(&a, false);
        assert_eq!(engine.snapshot().phase, "loading");

        let queue = engine.queue_remove(a.key.as_opaque()).unwrap();
        let snapshot = engine.snapshot();
        let persisted = saved.persisted();
        assert_eq!(queue.items, [b.clone(), c]);
        assert_eq!(queue.index, Some(0));
        assert_eq!(persisted["tracks"], serde_json::json!(queue.items));
        assert_eq!(persisted["index"], serde_json::json!(queue.index));
        assert_eq!(persisted["position_ms"], 0);
        assert_eq!(snapshot.phase, "loading");
        assert_eq!(snapshot.track, Some(a));
        assert_eq!(snapshot.position_ms, 65_000);
        assert_eq!(engine.seek(18_000).position_ms, 18_000);
        assert_eq!(saved.persisted()["position_ms"], 0);

        engine.begin_load(&b, false);
        let snapshot = engine.snapshot();
        assert_eq!(snapshot.phase, "loading");
        assert_eq!(snapshot.track.as_ref(), Some(&b));
        assert_eq!(snapshot.position_ms, 0);
    }

    #[test]
    fn 撤销清空恢复待续播位置() {
        let a = track("BV1");
        let saved = SavedQueue::new(std::slice::from_ref(&a));
        let engine = Engine::open_offline(&saved.db(), saved.0.clone()).unwrap();

        let cleared = engine.queue_clear().unwrap();
        assert!(cleared.items.is_empty());
        assert_eq!(cleared.index, None);
        assert_eq!(engine.snapshot().position_ms, 0);
        let persisted = saved.persisted();
        assert_eq!(persisted["tracks"], serde_json::json!([]));
        assert_eq!(persisted["index"], serde_json::Value::Null);
        assert_eq!(persisted["position_ms"], 0);

        let restored = engine.queue_undo_clear().unwrap();
        let snapshot = engine.snapshot();
        let persisted = saved.persisted();
        assert_eq!(restored.items, [a.clone()]);
        assert_eq!(restored.index, Some(0));
        assert_eq!(snapshot.track, Some(a));
        assert_eq!(snapshot.position_ms, 65_000);
        assert_eq!(persisted["position_ms"], 65_000);
    }

    #[test]
    fn 播放前跳转更新待续播位置() {
        let a = track("BV1");
        let saved = SavedQueue::new(std::slice::from_ref(&a));
        let engine = Engine::open_offline(&saved.db(), saved.0.clone()).unwrap();

        assert_eq!(engine.seek(18_000).position_ms, 18_000);
        assert_eq!(saved.persisted()["position_ms"], 18_000);
        assert_eq!(engine.seek(0).position_ms, 0);
        assert_eq!(saved.persisted()["position_ms"], 0);

        let restarted = Engine::open_offline(&saved.db(), saved.0.clone()).unwrap().snapshot();
        assert_eq!(restarted.track, Some(a));
        assert_eq!(restarted.position_ms, 0);
    }

    #[test]
    fn 后台补全只在队列没被动过时替换() {
        let a = track("BV1");
        let b = track("BV2");
        let c = track("BV3");
        // 旧格式恢复时本地全未命中，补全从空队列开始。
        let mut queue = Queue::from_tracks(&[], 0);
        let generation = queue.generation();

        assert!(replace_queue_if_untouched(
            &mut queue,
            generation,
            &[a.clone(), b.clone(), c.clone()],
            1
        ));
        assert_eq!(queue.items().len(), 3);
        assert_eq!(queue.index(), Some(1), "补全后光标还停在原来那一首");
    }

    #[test]
    fn 用户清空重排或切歌后补全不覆盖() {
        let a = track("BV1");
        let b = track("BV2");
        let c = track("BV3");
        let filled = [a.clone(), b.clone(), c.clone()];

        let mut cleared = Queue::from_tracks(&[a.clone(), b.clone()], 1);
        let generation = cleared.generation();
        cleared.replace_from_tracks(&[], 0);
        assert!(!replace_queue_if_untouched(
            &mut cleared,
            generation,
            &filled,
            1
        ));
        assert_eq!(cleared.items().len(), 0, "清空后不能被补全带回来");

        let mut reordered = Queue::from_tracks(&[b.clone(), a.clone()], 0);
        let generation = reordered.generation();
        let b_id = reordered.entry_id_of("BV2").expect("队列里有 BV2");
        let a_id = reordered.entry_id_of("BV1").expect("队列里有 BV1");
        reordered.move_entry(a_id, Some(b_id));
        assert!(!replace_queue_if_untouched(
            &mut reordered,
            generation,
            &filled,
            0
        ));
        assert_eq!(
            keys(&reordered.items()),
            keys(&[a.clone(), b.clone()]),
            "重排后保持用户顺序"
        );

        let mut switched = Queue::from_tracks(&[a.clone(), b.clone()], 0);
        let generation = switched.generation();
        let b_id = switched.entry_id_of("BV2").expect("队列里有 BV2");
        switched.jump(b_id);
        assert!(!replace_queue_if_untouched(
            &mut switched,
            generation,
            &filled,
            0
        ));
        assert_eq!(switched.index(), Some(1), "切歌后的光标不能被拨回去");
    }

    #[test]
    fn 补全等待期间换歌再清空_迟到的曲目不能落回() {
        let mut queue = Queue::from_tracks(&[], 0);
        let generation = queue.generation();
        // 用户换到 X，再清空；当前值又回到空队列。
        let x_id = queue.push_back(track("BVX"));
        queue.jump(x_id);
        queue.replace_from_tracks(&[], 0);

        assert!(!replace_queue_if_untouched(
            &mut queue,
            generation,
            &[track("BV1"), track("BV2")],
            0
        ));
        assert!(queue.is_empty(), "迟到的 A/B 不能把清空后的队列填回来");
    }

    #[test]
    fn 没补到任何曲目就不替换() {
        let a = track("BV1");
        let mut queue = Queue::from_tracks(&[a], 0);
        let generation = queue.generation();
        assert!(!replace_queue_if_untouched(
            &mut queue,
            generation,
            &[],
            0
        ));
        assert_eq!(queue.items().len(), 1);
    }

    #[test]
    fn 连续两次清空队列时保留首次撤销快照() {
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open_offline(&dir.path().join("library.sqlite"), dir.path().to_path_buf())
            .expect("offline engine");
        {
            let mut q = super::lock(&engine.queue);
            q.replace_from_tracks(&[track("BV1"), track("BV2")], 0);
        }
        assert!(engine.queue_clear().unwrap().items.is_empty());
        assert!(engine.queue_clear().unwrap().items.is_empty());
        let restored = engine.queue_undo_clear().unwrap();
        assert_eq!(restored.items.len(), 2);
        assert_eq!(restored.items[0].key.as_opaque(), "BV1");
    }

    #[test]
    fn 相同队列快照跳过重复落盘且变更立即落盘() {
        let a = track("BV1DEDUP");
        let b = track("BV2DEDUP");
        let saved = SavedQueue::new(&[a.clone(), b.clone()]);
        let engine = Engine::open_offline(&saved.db(), saved.0.clone()).unwrap();

        let before = engine.queue_persist_writes.load(std::sync::atomic::Ordering::Relaxed);
        engine.persist_queue();
        let after_first = engine.queue_persist_writes.load(std::sync::atomic::Ordering::Relaxed);
        assert_eq!(after_first, before + 1);

        // 连续重复调用 persist_queue 或无操作 queue_move 不应再写 SQLite。
        engine.persist_queue();
        engine.queue_move(a.key.as_opaque(), Some(a.key.as_opaque())).unwrap();
        assert_eq!(
            engine.queue_persist_writes.load(std::sync::atomic::Ordering::Relaxed),
            after_first,
            "未变化的队列快照必须跳过重复序列化与 SQLite 写入"
        );

        // 真实变更必须立即落盘。
        engine.queue_move(b.key.as_opaque(), Some(a.key.as_opaque())).unwrap();
        assert_eq!(
            engine.queue_persist_writes.load(std::sync::atomic::Ordering::Relaxed),
            after_first + 1
        );
        assert_eq!(saved.persisted()["tracks"][0]["key"], b.key.as_opaque());

        // 模拟脏标记遗留到 Drop：析构时必须刷盘。
        super::lock(&engine.queue).set_offline(true);
        engine.queue_persist_dirty.store(true, std::sync::atomic::Ordering::Release);
        drop(engine);
        assert_eq!(saved.persisted()["offline"], serde_json::json!([true, true]));
    }
}
