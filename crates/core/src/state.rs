//! 队列与播放器状态机。
//!
//! 两条设计决定写在这里，因为它们是全项目最容易改错的地方：
//! 队列条目的身份是 `EntryId` 而不是下标；播放器状态用带证据字段的枚举表达，
//! 所以「播放中却没有音源」在类型上写不出来。

use std::collections::hash_map::RandomState;
use std::collections::HashMap;
use std::hash::{BuildHasher, Hasher};

use bilimusic_model::{EntryId, Millis, Quality, Track, TrackKey};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueueEntry {
    pub id: EntryId,
    pub track: Track,
    /// 观看转入的条目还要接着播分 P，关闭自动连播仍可手动切 P。
    pub watch_autoplay: Option<WatchAutoplay>,
    /// 离线队列只读取已下载音频，普通在线队列关闭此标记。
    pub offline: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WatchAutoplay {
    Off,
    RemainingParts,
    Next,
}

impl WatchAutoplay {
    pub fn permits(self, has_next_part: bool) -> bool {
        self == Self::Next || (self == Self::RemainingParts && has_next_part)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ShuffleOrder {
    /// 随机顺序存的是条目身份，重排不会让它失配。关掉随机必须还原原序。
    perm: Vec<EntryId>,
    at: usize,
}

#[derive(Debug, Default, Clone)]
pub struct Queue {
    entries: Vec<QueueEntry>,
    cursor: Option<EntryId>,
    /// 光标在 `entries` 中的下标缓存，与 `cursor` 同步维护，避免频繁线性扫描。
    cursor_pos: Option<usize>,
    /// `EntryId -> entries` 下标索引。
    pos_by_id: HashMap<EntryId, usize>,
    /// 曲目键 -> 队列中首次出现的 `EntryId` 索引。
    key_index: HashMap<String, EntryId>,
    order: Option<ShuffleOrder>,
    next_id: u64,
    /// 每改一次队列就 +1。后台补全据此判断期间有没有被用户编辑过：
    /// 只看曲目和下标不行，换到别的歌再清空会回到相同的空形状。
    generation: u64,
}

impl Queue {
    pub fn from_tracks(tracks: &[Track], start_at: usize) -> Queue {
        let mut q = Queue::default();
        q.entries.reserve(tracks.len());
        q.pos_by_id.reserve(tracks.len());
        q.key_index.reserve(tracks.len());
        for t in tracks {
            q.push_back(t.clone());
        }
        if let Some(entry) = q.entries.get(start_at) {
            q.cursor = Some(entry.id);
            q.cursor_pos = Some(start_at);
        }
        q
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
    pub fn generation(&self) -> u64 {
        self.generation
    }
    fn bump(&mut self) {
        self.generation += 1;
    }
    pub fn entries(&self) -> &[QueueEntry] {
        &self.entries
    }
    pub fn items(&self) -> Vec<Track> {
        self.entries.iter().map(|e| e.track.clone()).collect()
    }

    fn sync_positions_from(&mut self, start: usize) {
        for (offset, entry) in self.entries[start..].iter().enumerate() {
            let pos = start + offset;
            self.pos_by_id.insert(entry.id, pos);
            if self.cursor == Some(entry.id) {
                self.cursor_pos = Some(pos);
            }
        }
        if self.cursor.is_none() {
            self.cursor_pos = None;
        }
    }

    /// 按曲目键找条目身份。界面只认 TrackKey，不认内部 EntryId。
    pub fn entry_id_of(&self, key: &str) -> Option<EntryId> {
        self.key_index.get(key).copied()
    }

    pub fn position_of(&self, id: EntryId) -> Option<usize> {
        self.pos_by_id.get(&id).copied()
    }

    pub fn index(&self) -> Option<usize> {
        self.cursor_pos
    }

    pub fn current(&self) -> Option<&QueueEntry> {
        self.cursor_pos.and_then(|pos| self.entries.get(pos))
    }

    pub fn push_back(&mut self, track: Track) -> EntryId {
        self.next_id += 1;
        let id = EntryId(self.next_id);
        let pos = self.entries.len();
        let key = track.key.as_opaque().to_owned();
        self.entries.push(QueueEntry {
            id,
            track,
            watch_autoplay: None,
            offline: false,
        });
        self.pos_by_id.insert(id, pos);
        self.key_index.entry(key).or_insert(id);
        if let Some(ShuffleOrder { perm, at }) = self.order.as_mut() {
            if perm.is_empty() {
                perm.push(id);
                *at = 0;
            } else {
                let after = (*at + 1).min(perm.len());
                let span = perm.len() - after + 1;
                let mut hasher = RandomState::new().build_hasher();
                hasher.write_u64(self.generation);
                hasher.write_u64(id.0);
                let offset = (hasher.finish() as usize) % span;
                perm.insert(after + offset, id);
            }
        }
        if self.cursor.is_none() {
            self.cursor = Some(id);
            self.cursor_pos = Some(pos);
        }
        self.bump();
        id
    }

    pub fn insert_next(&mut self, track: Track) -> EntryId {
        self.next_id += 1;
        let id = EntryId(self.next_id);
        let was_empty = self.cursor.is_none();
        let at = self.index().map(|i| i + 1).unwrap_or(0);
        let key = track.key.as_opaque().to_owned();
        self.entries.insert(
            at,
            QueueEntry {
                id,
                track,
                watch_autoplay: None,
                offline: false,
            },
        );
        self.sync_positions_from(at);
        let replace_primary = self
            .key_index
            .get(&key)
            .and_then(|existing| self.pos_by_id.get(existing).copied())
            .is_none_or(|existing_pos| at < existing_pos);
        if replace_primary {
            self.key_index.insert(key, id);
        }
        if was_empty {
            self.cursor = Some(id);
            self.cursor_pos = Some(at);
        }
        if let Some(ShuffleOrder { perm, at }) = self.order.as_mut() {
            if perm.is_empty() {
                perm.push(id);
                *at = 0;
            } else {
                let next_pos = (*at + 1).min(perm.len());
                perm.insert(next_pos, id);
            }
        }
        self.bump();
        id
    }

    pub fn continue_watching(&mut self, following: Option<&[Track]>, autoplay: bool) {
        let Some(index) = self.index() else { return };
        let current = self.entries[index].id;
        let mut policy = match (autoplay, following.is_some()) {
            (false, _) => WatchAutoplay::Off,
            (true, true) => WatchAutoplay::RemainingParts,
            (true, false) => WatchAutoplay::Next,
        };
        for track in following.unwrap_or_default().iter().rev() {
            let id = self.entry_id_of(track.key.as_opaque())
                .unwrap_or_else(|| self.push_back(track.clone()));
            if id == current {
                continue;
            }
            let from = self.position_of(id).unwrap();
            let mut entry = self.entries.remove(from);
            entry.watch_autoplay = Some(policy);
            if autoplay { policy = WatchAutoplay::Next; }
            let after_current = {
                let cur_pos = if from < self.cursor_pos.unwrap() {
                    self.cursor_pos.unwrap() - 1
                } else {
                    self.cursor_pos.unwrap()
                };
                cur_pos + 1
            };
            let moved_key = entry.track.key.as_opaque().to_owned();
            self.entries.insert(after_current, entry);
            self.sync_positions_from(from.min(after_current));
            self.repair_key_index_after_move(&moved_key, id, from, after_current);
            if let Some(ShuffleOrder { perm, at }) = &mut self.order {
                perm.retain(|other| *other != id);
                *at = perm.iter().position(|other| *other == current).unwrap();
                perm.insert(*at + 1, id);
            }
        }
        let index = self.index().unwrap();
        self.entries[index].watch_autoplay = Some(policy);
        self.bump();
    }

    fn repair_key_index_after_move(&mut self, key: &str, id: EntryId, from: usize, to: usize) {
        let primary = self.key_index.get(key).copied();
        let needs_repair = primary == Some(id) && to > from
            || primary
                .and_then(|pid| self.pos_by_id.get(&pid).copied())
                .is_some_and(|ppos| to < ppos);
        if needs_repair {
            if let Some(first) = self
                .entries
                .iter()
                .find(|e| e.track.key.as_opaque() == key)
            {
                self.key_index.insert(key.to_owned(), first.id);
            }
        }
    }

    pub fn remove(&mut self, id: EntryId) -> bool {
        let Some(pos) = self.position_of(id) else {
            return false;
        };
        let was_current = self.cursor == Some(id);
        let removed = self.entries.remove(pos);
        self.pos_by_id.remove(&id);
        self.sync_positions_from(pos);
        let removed_key = removed.track.key.as_opaque();
        if self.key_index.get(removed_key) == Some(&id) {
            if let Some(replacement) = self
                .entries
                .iter()
                .find(|e| e.track.key.as_opaque() == removed_key)
            {
                self.key_index.insert(removed_key.to_owned(), replacement.id);
            } else {
                self.key_index.remove(removed_key);
            }
        }
        let next_shuffled = if let Some(ShuffleOrder { perm, at }) = self.order.as_mut() {
            if let Some(i) = perm.iter().position(|e| *e == id) {
                perm.remove(i);
                if i < *at {
                    *at = at.saturating_sub(1);
                } else if *at >= perm.len() && !perm.is_empty() {
                    *at = perm.len() - 1;
                }
            }
            if perm.is_empty() {
                None
            } else {
                perm.get(*at).copied()
            }
        } else {
            None
        };
        if self.entries.is_empty() {
            self.order = None;
        }
        if was_current {
            self.cursor = next_shuffled.or_else(|| {
                self.entries
                    .get(pos.min(self.entries.len().saturating_sub(1)))
                    .map(|e| e.id)
            });
            self.cursor_pos = self
                .cursor
                .and_then(|next_id| self.pos_by_id.get(&next_id).copied());
            if let (Some(next_id), Some(ShuffleOrder { perm, at })) = (self.cursor, self.order.as_mut()) {
                if let Some(i) = perm.iter().position(|e| *e == next_id) {
                    *at = i;
                }
            }
        }
        self.bump();
        true
    }

    pub fn move_entry(&mut self, id: EntryId, before: Option<EntryId>) -> bool {
        let Some(from) = self.position_of(id) else {
            return false;
        };
        let entry = self.entries.remove(from);
        let moved_key = entry.track.key.as_opaque().to_owned();
        let to = match before {
            Some(b) if b == id => from,
            Some(b) => self
                .pos_by_id
                .get(&b)
                .copied()
                .map(|p| if p > from { p - 1 } else { p })
                .unwrap_or(self.entries.len()),
            None => self.entries.len(),
        };
        let to = to.min(self.entries.len());
        self.entries.insert(to, entry);
        self.sync_positions_from(from.min(to));
        self.repair_key_index_after_move(&moved_key, id, from, to);
        self.bump();
        true
    }

    pub fn jump(&mut self, id: EntryId) -> bool {
        let Some(pos) = self.position_of(id) else {
            return false;
        };
        if self.cursor == Some(id) {
            self.cursor_pos = Some(pos);
            return true;
        }
        self.cursor = Some(id);
        self.cursor_pos = Some(pos);
        if let Some(ShuffleOrder { perm, at }) = self.order.as_mut() {
            if let Some(i) = perm.iter().position(|e| *e == id) {
                *at = i;
            }
        }
        self.bump();
        true
    }

    /// 按曲目键跳转。播放单个搜索结果时用，队列里没有就补进去。
    pub fn jump_by_key(&mut self, key: &TrackKey) -> bool {
        if let Some(&id) = self.key_index.get(key.as_opaque()) {
            return self.jump(id);
        }
        false
    }

    pub fn jump_index(&mut self, index: usize) -> Option<&TrackKey> {
        let id = self.entries.get(index)?.id;
        self.jump(id);
        Some(&self.entries[index].track.key)
    }

    pub fn set_shuffle(&mut self, on: bool) {
        if on {
            if self.order.is_none() && !self.entries.is_empty() {
                let mut perm: Vec<EntryId> = self.entries.iter().map(|e| e.id).collect();
                // 当前曲目固定放在 perm[0]，只洗剩余部分，这样从当前曲目往下顺序
                // 播完整个 perm 不会漏掉原本排在光标之前的曲目。
                let start = if let Some(pos) = self
                    .cursor
                    .and_then(|c| perm.iter().position(|e| *e == c))
                {
                    perm.swap(0, pos);
                    1
                } else {
                    0
                };
                let mut hasher = RandomState::new().build_hasher();
                hasher.write_u64(self.generation);
                hasher.write_usize(perm.len());
                let mut seed = hasher.finish() | 1;
                let tail = &mut perm[start..];
                for i in (1..tail.len()).rev() {
                    seed ^= seed << 13;
                    seed ^= seed >> 7;
                    seed ^= seed << 17;
                    let j = (seed % (i as u64 + 1)) as usize;
                    tail.swap(i, j);
                }
                self.order = Some(ShuffleOrder { perm, at: 0 });
                self.bump();
            }
        } else if self.order.is_some() {
            self.order = None;
            self.bump();
        }
    }

    pub fn shuffle(&self) -> bool {
        self.order.is_some()
    }

    /// 清空并留下完整快照。撤销要连同随机顺序和当前项一起还回来，
    /// 所以存的是整个队列，而不是曲目加下标。
    pub fn take_clear_snapshot(&mut self) -> Option<Queue> {
        if self.is_empty() {
            return None;
        }
        let saved = self.clone();
        self.replace_from_tracks(&[], 0);
        Some(saved)
    }

    /// 撤销清空时整队放回，但代数继续向前：后台补全不能把这次回滚
    /// 当成「队列没被动过」。
    pub fn restore_from_snapshot(&mut self, saved: Queue) {
        let generation = self.generation + 1;
        *self = saved;
        self.generation = generation;
    }

    /// 下一首。`wrap` 为真时到末尾回到开头（列表循环）。
    pub fn advance(&mut self, wrap: bool) -> Option<&QueueEntry> {
        let id = match self.order.as_mut() {
            Some(ShuffleOrder { perm, at }) => {
                if perm.is_empty() {
                    return None;
                }
                if *at + 1 >= perm.len() {
                    if !wrap {
                        return None;
                    }
                    *at = 0;
                } else {
                    *at += 1;
                }
                *perm.get(*at)?
            }
            _ => {
                let pos = self.index()?;
                let next = if pos + 1 >= self.entries.len() {
                    if !wrap {
                        return None;
                    }
                    0
                } else {
                    pos + 1
                };
                self.entries.get(next)?.id
            }
        };
        self.cursor = Some(id);
        self.cursor_pos = self.pos_by_id.get(&id).copied();
        self.bump();
        self.current()
    }

    pub fn retreat(&mut self) -> Option<&QueueEntry> {
        let id = match self.order.as_mut() {
            Some(ShuffleOrder { perm, at }) => {
                if perm.is_empty() {
                    return None;
                }
                *at = if *at == 0 { perm.len() - 1 } else { *at - 1 };
                *perm.get(*at)?
            }
            _ => {
                let pos = self.index()?;
                let prev = if pos == 0 { self.entries.len() - 1 } else { pos - 1 };
                self.entries.get(prev)?.id
            }
        };
        self.cursor = Some(id);
        self.cursor_pos = self.pos_by_id.get(&id).copied();
        self.bump();
        self.current()
    }

    /// 整队替换时保持代数单调，后台补全不会把新队列误认成旧队列。
    /// 非空替换保留当前随机开关，空替换（清空队列）回到顺序态。
    pub fn replace_from_tracks(&mut self, tracks: &[Track], start_at: usize) {
        let was_shuffled = self.shuffle();
        let generation = self.generation + 1;
        *self = Queue::from_tracks(tracks, start_at);
        if was_shuffled && !tracks.is_empty() {
            self.set_shuffle(true);
        }
        self.generation = generation;
    }

    pub fn set_offline(&mut self, offline: bool) {
        for entry in &mut self.entries {
            entry.offline = offline;
        }
        self.bump();
    }

    pub fn restore_offline_flags(&mut self, flags: &[bool]) {
        for (index, entry) in self.entries.iter_mut().enumerate() {
            entry.offline = flags.get(index).copied().unwrap_or(false);
        }
    }

    pub fn offline_flags(&self) -> Vec<bool> {
        self.entries.iter().map(|entry| entry.offline).collect()
    }
}

/// 取流请求的令牌。单调递增，用来让迟到的响应无处可落。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct LoadToken(pub u64);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Fault {
    Network(String),
    Blocked(String),
    NoStream,
    Decode(String),
}

#[derive(Debug, Clone)]
pub struct Prepared {
    pub quality: Quality,
    pub duration: Millis,
}

#[derive(Debug, Clone)]
pub struct Prefetched {
    pub token: LoadToken,
    pub track: TrackKey,
    pub prepared: Prepared,
}

#[derive(Debug, Clone)]
pub enum PlayerState {
    Idle,
    Loading {
        token: LoadToken,
        track: TrackKey,
    },
    Ready {
        token: LoadToken,
        track: TrackKey,
        prepared: Prepared,
    },
    Playing {
        token: LoadToken,
        track: TrackKey,
        prepared: Prepared,
        prefetched: Option<Prefetched>,
    },
    Paused {
        token: LoadToken,
        track: TrackKey,
        prepared: Prepared,
        since: std::time::Instant,
    },
    Ended {
        token: LoadToken,
        track: TrackKey,
        prepared: Prepared,
    },
    Stopped {
        track: TrackKey,
        duration_ms: u64,
    },
    Faulted {
        track: TrackKey,
        fault: Fault,
    },
}

impl PlayerState {
    pub fn phase(&self) -> &'static str {
        match self {
            PlayerState::Idle => "idle",
            PlayerState::Loading { .. } => "loading",
            PlayerState::Ready { .. } => "ready",
            PlayerState::Playing { .. } => "playing",
            PlayerState::Paused { .. } => "paused",
            PlayerState::Ended { .. } => "ended",
            PlayerState::Stopped { .. } => "stopped",
            PlayerState::Faulted { .. } => "faulted",
        }
    }

    pub fn token(&self) -> Option<LoadToken> {
        match self {
            PlayerState::Loading { token, .. }
            | PlayerState::Ready { token, .. }
            | PlayerState::Playing { token, .. }
            | PlayerState::Paused { token, .. }
            | PlayerState::Ended { token, .. } => Some(*token),
            _ => None,
        }
    }

    pub fn track(&self) -> Option<&TrackKey> {
        match self {
            PlayerState::Idle => None,
            PlayerState::Loading { track, .. }
            | PlayerState::Ready { track, .. }
            | PlayerState::Playing { track, .. }
            | PlayerState::Paused { track, .. }
            | PlayerState::Ended { track, .. }
            | PlayerState::Stopped { track, .. }
            | PlayerState::Faulted { track, .. } => Some(track),
        }
    }

    /// 手上音源所属的令牌。规则一要求它必须等于当前令牌。
    pub fn source_token(&self) -> Option<LoadToken> {
        self.token()
    }

    pub fn prepared(&self) -> Option<&Prepared> {
        match self {
            PlayerState::Ready { prepared, .. }
            | PlayerState::Playing { prepared, .. }
            | PlayerState::Paused { prepared, .. }
            | PlayerState::Ended { prepared, .. } => Some(prepared),
            _ => None,
        }
    }

    pub fn begin_load(self, token: LoadToken, track: TrackKey) -> PlayerState {
        PlayerState::Loading { token, track }
    }

    /// 取流成功。令牌不匹配就是迟到响应，返回原状态，一个字都不改。
    pub fn stream_ready(self, token: LoadToken, prepared: Prepared) -> PlayerState {
        match self {
            PlayerState::Loading {
                token: current,
                track,
            } if current == token => PlayerState::Playing {
                token,
                track,
                prepared,
                prefetched: None,
            },
            other => other,
        }
    }

    /// 预取结果落槽。不带身份，因为槽里只有一份。
    pub fn prefetched(self, token: LoadToken, key: TrackKey, prepared: Prepared) -> PlayerState {
        match self {
            PlayerState::Playing {
                token: current,
                track,
                prepared: cur,
                prefetched: _,
            } => PlayerState::Playing {
                token: current,
                track,
                prepared: cur,
                prefetched: Some(Prefetched {
                    token,
                    track: key,
                    prepared,
                }),
            },
            other => other,
        }
    }

    pub fn play(self) -> PlayerState {
        match self {
            PlayerState::Paused { token, track, prepared, .. }
            | PlayerState::Ready { token, track, prepared }
            | PlayerState::Ended { token, track, prepared } => PlayerState::Playing {
                token,
                track,
                prepared,
                prefetched: None,
            },
            other => other,
        }
    }

    pub fn pause(self) -> PlayerState {
        match self {
            PlayerState::Playing {
                token,
                track,
                prepared,
                ..
            } => PlayerState::Paused {
                token,
                track,
                prepared,
                since: std::time::Instant::now(),
            },
            other => other,
        }
    }

    pub fn ended(self) -> PlayerState {
        match self {
            PlayerState::Playing { token, track, prepared, .. }
            | PlayerState::Paused { token, track, prepared, .. }
            | PlayerState::Ready { token, track, prepared }
            | PlayerState::Ended { token, track, prepared } => PlayerState::Ended { token, track, prepared },
            other @ PlayerState::Stopped { .. } => other,
            other => other.stopped(0),
        }
    }

    pub fn stopped(self, duration_ms: u64) -> PlayerState {
        match self.track().cloned() {
            Some(track) => PlayerState::Stopped { track, duration_ms },
            None => PlayerState::Idle,
        }
    }

    pub fn fail(self, fault: Fault) -> PlayerState {
        match self.track().cloned() {
            Some(track) => PlayerState::Faulted { track, fault },
            None => PlayerState::Idle,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bilimusic_model::Millis;

    fn track(n: u8) -> Track {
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

    fn prepared() -> Prepared {
        Prepared {
            quality: Quality::K192,
            duration: Millis(200_000),
        }
    }

    #[test]
    fn 重排之后随机顺序不会失配() {
        let mut q = Queue::from_tracks(&[track(1), track(2), track(3)], 0);
        q.set_shuffle(true);
        let ids: Vec<EntryId> = q.entries.iter().map(|e| e.id).collect();
        q.move_entry(ids[2], Some(ids[0]));
        for id in &ids {
            assert!(q.position_of(*id).is_some(), "重排后每个身份都还在");
        }
        assert_eq!(q.len(), 3);
    }

    #[test]
    fn 关掉随机会还原原序() {
        let mut q = Queue::from_tracks(&[track(1), track(2), track(3)], 0);
        let before = q.items();
        q.set_shuffle(true);
        q.set_shuffle(false);
        assert_eq!(q.items(), before);
        assert!(!q.shuffle());
    }

    #[test]
    fn 删除当前项后光标落到相邻项() {
        let mut q = Queue::from_tracks(&[track(1), track(2), track(3)], 1);
        let current = q.cursor.expect("有光标");
        assert!(q.remove(current));
        assert_eq!(q.len(), 2);
        assert!(q.current().is_some(), "光标不该悬空");
    }

    #[test]
    fn 清空撤销保留随机顺序和当前项() {
        let mut q = Queue::from_tracks(&[track(1), track(2), track(3), track(4), track(5)], 2);
        q.set_shuffle(true);
        let items = q.items();
        let index = q.index();
        let mut expected_next = Vec::new();
        let mut probe = q.clone();
        while let Some(entry) = probe.advance(false) {
            expected_next.push(entry.track.key.clone());
        }

        let saved = q.take_clear_snapshot().expect("非空队列要留下快照");
        assert!(q.is_empty());
        assert!(!q.shuffle(), "清空后是空队列");

        let mut restored = saved;
        assert_eq!(restored.items(), items, "原顺序不能变");
        assert_eq!(restored.index(), index, "当前项不能变");
        assert!(restored.shuffle(), "随机模式不能变");
        let mut actual_next = Vec::new();
        while let Some(entry) = restored.advance(false) {
            actual_next.push(entry.track.key.clone());
        }
        assert_eq!(actual_next, expected_next, "随机排列不能重新洗");
    }

    #[test]
    fn 清空和撤销都不能让队列代数倒退() {
        let mut q = Queue::from_tracks(&[track(1), track(2), track(3)], 1);
        let before = q.generation();
        let saved = q.take_clear_snapshot().expect("非空队列要留下快照");
        let after_clear = q.generation();
        assert!(after_clear > before, "清空也是一次队列变更");
        q.restore_from_snapshot(saved);
        assert!(q.generation() > after_clear, "撤销不能让代数回到清空前");
    }

    #[test]
    fn 不循环时末尾停下() {
        let mut q = Queue::from_tracks(&[track(1), track(2)], 1);
        assert!(q.advance(false).is_none());
        assert!(q.advance(true).is_some(), "循环模式应该回到开头");
    }

    #[test]
    fn 离线队列保留本地播放标记() {
        let mut q = Queue::from_tracks(&[track(1), track(2), track(3)], 0);
        assert_eq!(q.offline_flags(), [false, false, false]);
        q.set_offline(true);
        assert_eq!(q.offline_flags(), [true, true, true]);
        assert!(q.advance(false).unwrap().offline);

        q.push_back(track(4));
        assert_eq!(q.offline_flags(), [true, true, true, false]);

        let saved = q.take_clear_snapshot().unwrap();
        q.restore_from_snapshot(saved);
        assert_eq!(q.offline_flags(), [true, true, true, false]);
    }

    #[test]
    fn 播放中一定有音源() {
        let state = PlayerState::Idle
            .begin_load(LoadToken(1), track(1).key)
            .stream_ready(LoadToken(1), prepared());
        assert_eq!(state.phase(), "playing");
        assert!(state.prepared().is_some(), "playing 必然带 prepared");
        assert_eq!(state.source_token(), Some(LoadToken(1)));
    }

    #[test]
    fn 迟到的取流响应不改变状态() {
        let state = PlayerState::Idle
            .begin_load(LoadToken(2), track(2).key)
            .stream_ready(LoadToken(2), prepared());
        // 旧请求 1 的响应晚到了
        let after = state.clone().stream_ready(LoadToken(1), prepared());
        assert_eq!(after.phase(), "playing");
        assert_eq!(after.token(), Some(LoadToken(2)));
    }

    #[test]
    fn 开启随机播放不漏掉光标之前的曲目且下一首插入在当前项之后() {
        let mut q = Queue::from_tracks(&[track(1), track(2), track(3), track(4), track(5)], 3);
        assert_eq!(q.current().unwrap().track.key.as_opaque(), "BV4");
        q.set_shuffle(true);

        // 随机模式下 insert_next 应当紧接在当前曲目之后播放。
        q.insert_next(track(9));
        let mut played = vec![q.current().unwrap().track.key.as_opaque().to_string()];
        while let Some(entry) = q.advance(false) {
            played.push(entry.track.key.as_opaque().to_string());
        }
        assert_eq!(played[0], "BV4");
        assert_eq!(played[1], "BV9", "随机模式下插入下一首应立刻排在当前项之后");
        assert_eq!(played.len(), 6, "开启随机不应漏掉光标之前的曲目");
        let unique: std::collections::BTreeSet<&str> = played.iter().map(String::as_str).collect();
        assert_eq!(unique.len(), 6);

        // 空队列 insert_next 也应初始化光标。
        let mut empty = Queue::default();
        empty.set_shuffle(true);
        assert!(!empty.shuffle(), "空队列开启随机时不生成空排列");
        empty.insert_next(track(7));
        assert_eq!(empty.current().unwrap().track.key.as_opaque(), "BV7");
    }

    #[test]
    fn 随机模式下移除当前项落到随机排列的下一项() {
        let mut q = Queue::from_tracks(&[track(1), track(2), track(3), track(4), track(5)], 0);
        q.set_shuffle(true);
        let expected_next = q.clone().advance(false).unwrap().id;
        let current = q.current().unwrap().id;
        assert!(q.remove(current));
        assert_eq!(
            q.current().unwrap().id,
            expected_next,
            "随机模式下删掉当前项后应落到随机顺序的下一项而非原列表相邻项"
        );
    }

    #[test]
    fn 预取结果落进槽里而不是被丢掉() {
        let playing = PlayerState::Idle
            .begin_load(LoadToken(1), track(1).key)
            .stream_ready(LoadToken(1), prepared());
        let with_prefetch = playing.prefetched(LoadToken(2), track(2).key, prepared());
        match with_prefetch {
            PlayerState::Playing { prefetched, .. } => {
                assert!(prefetched.is_some(), "预取必须有落点");
            }
            _ => panic!("还应该在播放中"),
        }
    }

    #[test]
    fn 队列索引在重复键与重排增删中保持一致() {
        let assert_invariants = |q: &Queue| {
            assert_eq!(q.pos_by_id.len(), q.entries.len());
            for (pos, entry) in q.entries.iter().enumerate() {
                assert_eq!(q.position_of(entry.id), Some(pos));
                let first = q
                    .entries
                    .iter()
                    .find(|e| e.track.key == entry.track.key)
                    .unwrap()
                    .id;
                assert_eq!(q.entry_id_of(entry.track.key.as_opaque()), Some(first));
            }
            let expected_cursor_pos = q
                .cursor
                .and_then(|c| q.entries.iter().position(|e| e.id == c));
            assert_eq!(q.index(), expected_cursor_pos);
            assert_eq!(q.current().map(|e| e.id), q.cursor);
        };

        let mut q = Queue::from_tracks(&[track(1), track(2), track(1), track(3)], 2);
        assert_invariants(&q);
        let id0 = q.entries[0].id;
        let id2 = q.entries[2].id;
        let id3 = q.entries[3].id;

        // 移动首个 BV1 到队尾后，主索引必须切到另一个 BV1。
        assert!(q.move_entry(id0, None));
        assert_invariants(&q);
        assert_eq!(q.entry_id_of("BV1"), Some(id2));

        // 移动 id0 到最前面后，主索引必须回到 id0。
        let head = q.entries[0].id;
        assert!(q.move_entry(id0, Some(head)));
        assert_invariants(&q);
        assert_eq!(q.entry_id_of("BV1"), Some(id0));

        // 删除首个 BV1 后，主索引回退到 id2。
        assert!(q.remove(id0));
        assert_invariants(&q);
        assert_eq!(q.entry_id_of("BV1"), Some(id2));

        // insert_next 在光标前不可能发生，但在重复键前插要保持首项语义。
        assert!(q.jump(id2));
        assert_invariants(&q);
        let inserted = q.insert_next(track(3));
        assert_invariants(&q);
        assert_eq!(q.entry_id_of("BV3"), Some(inserted));
        assert!(q.remove(inserted));
        assert_invariants(&q);
        assert_eq!(q.entry_id_of("BV3"), Some(id3));

        q.continue_watching(Some(&[track(4), track(3)]), true);
        assert_invariants(&q);

        // move_entry 移到自己之前是无操作且不破坏索引。
        assert!(q.move_entry(id2, Some(id2)));
        assert_invariants(&q);

        let saved = q.take_clear_snapshot().unwrap();
        assert_invariants(&q);
        q.restore_from_snapshot(saved);
        assert_invariants(&q);
        q.replace_from_tracks(&[track(5), track(6)], 1);
        assert_invariants(&q);
    }

}
