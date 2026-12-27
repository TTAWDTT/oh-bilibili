//! 点赞、投币、收藏、稍后再看、关注与待办同步。

use std::sync::Arc;

use bilimusic_model::{Track, TrackKey};
use bilimusic_store::{Library, Reaction, ReactionKind, ReactionState};

use super::Engine;
use crate::wire::{SyncOutcome, WireError};

const MAX_RELATION_STATE_BATCH: usize = 50;
const RELATION_STATE_CONCURRENCY: usize = 4;

fn prepare_relation_batch(keys: Vec<String>) -> Vec<String> {
    let cap = keys.len().min(MAX_RELATION_STATE_BATCH);
    if cap == 0 {
        return Vec::new();
    }
    let mut seen = std::collections::HashSet::with_capacity(cap);
    let mut keep = Vec::with_capacity(cap);
    for (idx, key) in keys.iter().enumerate() {
        if seen.insert(key.as_str()) {
            keep.push(idx);
            if keep.len() == MAX_RELATION_STATE_BATCH {
                break;
            }
        }
    }
    drop(seen);
    let mut out = Vec::with_capacity(keep.len());
    let mut next = keep.into_iter();
    let Some(mut target) = next.next() else {
        return out;
    };
    for (idx, key) in keys.into_iter().enumerate() {
        if idx == target {
            out.push(key);
            match next.next() {
                Some(n) => target = n,
                None => break,
            }
        }
    }
    out
}

impl Engine {
    fn account_mid(&self) -> Option<u64> {
        // `local_account_mid` already checks `nav().mid` before cookie fallback.
        self.source.local_account_mid()
    }

    async fn record_pending_reaction_async(
        &self,
        key: &TrackKey,
        kind: ReactionKind,
        want: bool,
    ) -> Result<Option<Reaction>, WireError> {
        let Some(mid) = self.account_mid() else {
            return Ok(None);
        };
        let cached = super::lock(&self.known).get(key.as_opaque()).cloned();
        let library = Arc::clone(&self.library);
        let key = key.clone();
        tokio::task::spawn_blocking(move || {
            let track = match cached {
                Some(track) => Some(track),
                None => library.track_by_key(&key)?,
            };
            let Some(track) = track else {
                return Ok(None);
            };
            let id = library.upsert_track(&track)?;
            Ok::<_, WireError>(Some(library.set_reaction(id, mid, kind, want)?))
        })
        .await
        .map_err(|error| WireError::internal(format!("记录待同步互动中断：{error}")))?
    }

    async fn settle_reaction_async(
        &self,
        pending: Option<Reaction>,
        result: Result<(), bilimusic_bili::error::BiliError>,
    ) -> Result<(), WireError> {
        match result {
            Ok(()) => {
                if let Some(reaction) = pending {
                    if reaction.state == ReactionState::Pending {
                        let library = Arc::clone(&self.library);
                        tokio::task::spawn_blocking(move || {
                            library.mark_reaction(&reaction, ReactionState::Synced)
                        })
                        .await
                        .map_err(|error| {
                            WireError::internal(format!("更新互动状态中断：{error}"))
                        })??;
                    }
                }
                Ok(())
            }
            Err(err) => {
                let wire = WireError::from(err);
                if let Some(reaction) = pending {
                    if reaction.state == ReactionState::Pending
                        && Self::reaction_failure_state(&wire) == ReactionState::Rejected
                    {
                        let library = Arc::clone(&self.library);
                        tokio::task::spawn_blocking(move || {
                            library.mark_reaction(&reaction, ReactionState::Rejected)
                        })
                        .await
                        .map_err(|error| {
                            WireError::internal(format!("更新互动状态中断：{error}"))
                        })??;
                    }
                }
                Err(wire)
            }
        }
    }

    pub async fn like_set(&self, key: &TrackKey, liked: bool) -> Result<(), WireError> {
        let pending = self
            .record_pending_reaction_async(key, ReactionKind::Like, liked)
            .await?;
        let result = self.source.set_like(key, liked).await;
        self.settle_reaction_async(pending, result).await
    }

    /// 批量读互动状态，用于把界面上的心/星点亮成账号里的真实状态。
    pub async fn relation_states(
        &self,
        keys: Vec<String>,
    ) -> Result<Vec<(String, bool, bool, u32)>, WireError> {
        let batch = prepare_relation_batch(keys);
        if batch.is_empty() {
            return Ok(Vec::new());
        }
        let mut out = Vec::with_capacity(batch.len());
        let mut iter = batch.into_iter();
        let first = iter.next().expect("non-empty batch");
        let first_key = TrackKey::from_provider(first);
        match self.source.relation_state(&first_key).await {
            Ok((liked, faved, coin)) => {
                out.push((first_key.as_opaque().to_owned(), liked, faved, coin));
            }
            // 未登录时整批都不会成功，直接返回错误让界面提示登录
            Err(bilimusic_bili::error::BiliError::NeedsLogin(m)) => {
                return Err(WireError::needs_login(m));
            }
            // 单条失败跳过，不拖垮整批，但记录日志便于排查
            Err(err) => {
                eprintln!(
                    "读取互动状态失败（{}）：{}",
                    first_key.as_opaque(),
                    crate::wire::redact_error_text(&err.to_string())
                );
            }
        }
        let remaining = iter.len();
        if remaining == 0 {
            return Ok(out);
        }

        // 首条已确认未触发 NeedsLogin，后续条目使用有限并发流水线隐藏 RTT；
        // 底层客户端仍按 400ms 闸门串行发车，任一条 NeedsLogin 会立即取消剩余请求。
        let mut rest = iter.enumerate();
        let mut active: Vec<
            std::pin::Pin<
                Box<
                    dyn std::future::Future<
                            Output = (
                                usize,
                                TrackKey,
                                Result<(bool, bool, u32), bilimusic_bili::error::BiliError>,
                            ),
                        > + Send
                        + '_,
                >,
            >,
        > = Vec::with_capacity(RELATION_STATE_CONCURRENCY.min(remaining));
        let mut completed: Vec<
            Option<(
                TrackKey,
                Result<(bool, bool, u32), bilimusic_bili::error::BiliError>,
            )>,
        > = (0..remaining).map(|_| None).collect();

        let source = &self.source;
        let spawn_next =
            |idx: usize, key: String| {
                Box::pin(async move {
                    let track_key = TrackKey::from_provider(key);
                    let res = source.relation_state(&track_key).await;
                    (idx, track_key, res)
                })
            };
        for _ in 0..RELATION_STATE_CONCURRENCY.min(remaining) {
            if let Some((idx, key)) = rest.next() {
                active.push(spawn_next(idx, key));
            }
        }

        let login_err = std::future::poll_fn(|cx| {
            let mut i = 0;
            while i < active.len() {
                match active[i].as_mut().poll(cx) {
                    std::task::Poll::Ready((idx, track_key, res)) => {
                        if let Err(bilimusic_bili::error::BiliError::NeedsLogin(m)) = res {
                            return std::task::Poll::Ready(Some(WireError::needs_login(m)));
                        }
                        completed[idx] = Some((track_key, res));
                        if let Some((next_idx, next_key)) = rest.next() {
                            active[i] = spawn_next(next_idx, next_key);
                            // 新加入的 future 尚未注册 waker，继续在本次循环里 poll。
                        } else {
                            let _ = active.swap_remove(i);
                        }
                    }
                    std::task::Poll::Pending => {
                        i += 1;
                    }
                }
            }
            if active.is_empty() {
                std::task::Poll::Ready(None)
            } else {
                std::task::Poll::Pending
            }
        })
        .await;

        if let Some(err) = login_err {
            return Err(err);
        }

        for (track_key, res) in completed.into_iter().flatten() {
            match res {
                Ok((liked, faved, coin)) => {
                    out.push((track_key.as_opaque().to_owned(), liked, faved, coin));
                }
                Err(err) => {
                    eprintln!(
                        "读取互动状态失败（{}）：{}",
                        track_key.as_opaque(),
                        crate::wire::redact_error_text(&err.to_string())
                    );
                }
            }
        }
        Ok(out)
    }

    /// 投币。真实写进 B 站账号，失败会返回可读的错误。
    pub async fn coin_set(
        &self,
        key: &TrackKey,
        count: u8,
        also_like: bool,
    ) -> Result<(), WireError> {
        self.source.add_coin(key, count, also_like).await?;
        Ok(())
    }

    /// 从某个收藏夹移出一条。
    pub async fn unfav_from(&self, key: &TrackKey, folder: i64) -> Result<(), WireError> {
        self.source.unfav_from(key, folder).await?;
        self.mark_search_cloud_changed_async().await;
        Ok(())
    }

    pub async fn fav_folders(
        &self,
        all: bool,
    ) -> Result<Vec<bilimusic_bili::sync::FavFolder>, WireError> {
        if all {
            Ok(self.source.all_fav_folders().await?)
        } else {
            Ok(self.source.fav_folders().await?)
        }
    }

    pub async fn fav_covers(&self, folder_id: i64, limit: u32) -> Result<Vec<String>, WireError> {
        Ok(self.source.fav_covers(folder_id, limit).await?)
    }

    pub async fn liked_videos(&self) -> Result<Vec<Track>, WireError> {
        let tracks = self.source.liked_videos().await?;
        for t in &tracks {
            self.remember(t);
        }
        Ok(tracks)
    }

    pub async fn fav_tracks(
        &self,
        folder_id: i64,
        page: u32,
    ) -> Result<crate::wire::FavTrackPage, WireError> {
        let tracks = self.source.fav_tracks(folder_id, page).await?;
        for t in &tracks.tracks {
            self.remember(t);
        }
        Ok(tracks)
    }

    pub async fn watch_later_set(&self, key: &TrackKey, on: bool) -> Result<(), WireError> {
        self.source.set_watch_later(key, on).await?;
        self.mark_search_cloud_changed_async().await;
        Ok(())
    }

    pub async fn follow_set(&self, mid: u64, on: bool) -> Result<(), WireError> {
        self.source.set_follow(mid, on).await?;
        Ok(())
    }

    pub async fn is_following(&self, mid: u64) -> Result<bool, WireError> {
        Ok(self.source.is_following(mid).await?)
    }

    pub async fn relation_followed_many(&self, mids: &[u64]) -> Result<Vec<(u64, bool)>, WireError> {
        Ok(self.source.relation_followed_many(mids).await?)
    }

    pub async fn fav_set(
        &self,
        key: &TrackKey,
        faved: bool,
        folder: Option<i64>,
    ) -> Result<(), WireError> {
        // reactions 表只记录默认收藏夹意图；指定自定义收藏夹时不写入默认夹待办，避免离线恢复后错改默认夹。
        let pending = if folder.is_none() {
            self.record_pending_reaction_async(key, ReactionKind::Fav, faved)
                .await?
        } else {
            None
        };
        let result = self.source.set_favorite(key, faved, folder).await;
        if result.is_ok() {
            self.mark_search_cloud_changed_async().await;
        }
        self.settle_reaction_async(pending, result).await
    }

    /// 网络、限流、登录态属于可重试，保留 pending；其余才是永久拒绝。
    fn reaction_failure_state(err: &WireError) -> ReactionState {
        match err {
            WireError::Retryable { .. }
            | WireError::RateLimited { .. }
            | WireError::NeedsLogin { .. } => ReactionState::Pending,
            _ => ReactionState::Rejected,
        }
    }

    /// 把待推的意图推到 B 站（点赞与默认收藏夹）。
    pub async fn sync_now(self: &Arc<Self>) -> Result<SyncOutcome, WireError> {
        let _guard = self.sync_gate.lock().await;
        let Some(mid) = self.account_mid() else {
            return Err(WireError::needs_login("同步需要登录"));
        };
        let source = &self.source;
        sync_pending(&self.library, mid, |track, reaction| async move {
            match reaction.kind {
                ReactionKind::Like => source
                    .set_like(&track.key, reaction.want)
                    .await
                    .map_err(WireError::from),
                ReactionKind::Fav => {
                    source
                        .set_favorite(&track.key, reaction.want, None)
                        .await
                        .map_err(WireError::from)?;
                    self.mark_search_cloud_changed_async().await;
                    Ok(())
                }
            }
        })
        .await
    }
}

/// 推完当前账号全部的待办，返回本次真正发生的结果。
///
/// 待办在开始时就一次取全，暂时失败的条目仍留在 pending，但本次不再重试。
async fn sync_pending<F, Fut>(
    library: &Arc<Library>,
    mid: u64,
    mut write: F,
) -> Result<SyncOutcome, WireError>
where
    F: FnMut(Track, Reaction) -> Fut,
    Fut: std::future::Future<Output = Result<(), WireError>>,
{
    let mut outcome = SyncOutcome {
        synced: 0,
        deferred: 0,
        rejected: 0,
        detail: None,
    };
    let lib = Arc::clone(library);
    let pending = tokio::task::spawn_blocking(move || lib.pending_reactions_all(mid))
        .await
        .map_err(|error| WireError::internal(format!("读取待同步互动中断：{error}")))??;
    for reaction in pending {
        let lib = Arc::clone(library);
        let track_id = reaction.track_id;
        let track = tokio::task::spawn_blocking(move || lib.track_by_key_id(track_id))
            .await
            .map_err(|error| WireError::internal(format!("读取同步曲目中断：{error}")))??;
        let Some(track) = track else {
            let lib = Arc::clone(library);
            let marked = reaction.clone();
            tokio::task::spawn_blocking(move || lib.mark_reaction(&marked, ReactionState::Rejected))
                .await
                .map_err(|error| WireError::internal(format!("更新同步状态中断：{error}")))??;
            outcome.rejected += 1;
            outcome
                .detail
                .get_or_insert_with(|| "曲目已不在本地记录里".into());
            continue;
        };
        match write(track, reaction.clone()).await {
            Ok(()) => {
                let lib = Arc::clone(library);
                let marked = reaction.clone();
                tokio::task::spawn_blocking(move || {
                    lib.mark_reaction(&marked, ReactionState::Synced)
                })
                .await
                .map_err(|error| WireError::internal(format!("更新同步状态中断：{error}")))??;
                outcome.synced += 1;
            }
            Err(err) => {
                let state = Engine::reaction_failure_state(&err);
                let lib = Arc::clone(library);
                let marked = reaction.clone();
                tokio::task::spawn_blocking(move || lib.mark_reaction(&marked, state))
                    .await
                    .map_err(|error| WireError::internal(format!("更新同步状态中断：{error}")))??;
                if state == ReactionState::Rejected {
                    outcome.rejected += 1;
                } else {
                    outcome.deferred += 1;
                }
                outcome.detail.get_or_insert_with(|| err.message().to_string());
            }
        }
    }
    Ok(outcome)
}

#[cfg(test)]
mod sync_state_tests {
    use std::sync::Arc;

    use super::{sync_pending, Engine, ReactionState};
    use crate::wire::WireError;
    use bilimusic_model::{Millis, Track, TrackKey};
    use bilimusic_store::{Library, ReactionKind};

    fn track(n: u32) -> Track {
        Track {
            key: TrackKey::from_provider(format!("BV{n}")),
            title: format!("歌 {n}"),
            artist: String::new(),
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

    fn library_with_pending(count: u32) -> Arc<Library> {
        let library = Library::open_in_memory().expect("内存库应该能开");
        for n in 0..count {
            let id = library.upsert_track(&track(n)).expect("存曲目");
            library
                .set_reaction(id, 42, ReactionKind::Like, true)
                .expect("记一条待办");
        }
        Arc::new(library)
    }

    #[tokio::test]
    async fn 一次同步推完启动时的全部待办() {
        let library = library_with_pending(21);
        let mut pushed = Vec::new();
        let outcome = sync_pending(&library, 42, |track, _| {
            pushed.push(track.key.as_opaque().to_string());
            async { Ok::<(), WireError>(()) }
        })
        .await
        .expect("同步应该成功");

        assert_eq!(outcome.synced, 21, "21 条都要推");
        assert_eq!(pushed.len(), 21, "每条只推一次");
        assert!(
            library.pending_reactions(42, 50).unwrap().is_empty(),
            "没有遗留待办"
        );
    }

    #[tokio::test]
    async fn 同步中改了意图会留给下一轮() {
        let library = library_with_pending(1);
        sync_pending(&library, 42, |_, reaction| {
            let library = Arc::clone(&library);
            async move {
                assert!(reaction.want);
                library.set_reaction(reaction.track_id, 42, ReactionKind::Like, false)?;
                Ok(())
            }
        })
        .await
        .unwrap();

        let pending = library.pending_reactions_all(42).unwrap();
        assert_eq!(pending.len(), 1);
        assert!(!pending[0].want);
    }

    #[tokio::test]
    async fn 暂时失败的条目同一轮不重试() {
        let library = library_with_pending(21);
        let mut calls = 0;
        let outcome = sync_pending(&library, 42, |track, _| {
            calls += 1;
            let fails = track.key.as_opaque() == "BV0";
            async move {
                if fails {
                    Err(WireError::Retryable {
                        message: "超时".into(),
                        retry_after_ms: None,
                    })
                } else {
                    Ok(())
                }
            }
        })
        .await
        .expect("同步应该成功");

        assert_eq!(calls, 21, "失败的那条本次不能再试一遍");
        assert_eq!(outcome.synced, 20);
        assert_eq!(outcome.deferred, 1);
        assert_eq!(
            library.pending_reactions(42, 50).unwrap().len(),
            1,
            "暂时失败留给下一轮"
        );
    }

    #[test]
    fn 短暂失败保留待办_明确拒绝才作废() {
        assert_eq!(
            Engine::reaction_failure_state(&WireError::Retryable {
                message: "超时".into(),
                retry_after_ms: None,
            }),
            ReactionState::Pending
        );
        assert_eq!(
            Engine::reaction_failure_state(&WireError::RateLimited {
                message: "限流".into(),
                retry_after_ms: 1000,
            }),
            ReactionState::Pending
        );
        assert_eq!(
            Engine::reaction_failure_state(&WireError::needs_login("登录失效")),
            ReactionState::Pending
        );
        assert_eq!(
            Engine::reaction_failure_state(&WireError::internal("业务拒绝")),
            ReactionState::Rejected
        );
    }

    #[test]
    fn relation_states_去重并限制单批上限() {
        assert!(super::prepare_relation_batch(Vec::new()).is_empty());

        let mut keys = Vec::new();
        keys.push("BV0".to_string());
        keys.push("BV0".to_string());
        for i in 1..60 {
            keys.push(format!("BV{i}"));
        }
        let batch = super::prepare_relation_batch(keys);
        assert_eq!(batch.len(), super::MAX_RELATION_STATE_BATCH);
        assert_eq!(batch.first().map(String::as_str), Some("BV0"));
        assert_eq!(batch.last().map(String::as_str), Some("BV49"));
        let unique: std::collections::HashSet<_> = batch.iter().collect();
        assert_eq!(unique.len(), super::MAX_RELATION_STATE_BATCH);

        let mut dup_heavy = vec!["BVa".to_string(); 100];
        dup_heavy.push("BVb".to_string());
        dup_heavy.push("BVa".to_string());
        dup_heavy.push("BVc".to_string());
        assert_eq!(
            super::prepare_relation_batch(dup_heavy),
            vec!["BVa".to_string(), "BVb".to_string(), "BVc".to_string()]
        );
    }
}
