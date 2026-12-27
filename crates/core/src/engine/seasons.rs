//! 合集追更与整季未听离线下载。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use bilimusic_model::TrackKey;

use super::{download_space, lock, unix_time_ms, Engine};
use crate::wire::{AppEvent, WireError};

struct SeasonDownloadGuard {
    engine: Arc<Engine>,
    id: u64,
}

impl Drop for SeasonDownloadGuard {
    fn drop(&mut self) {
        lock(&self.engine.season_downloads).remove(&self.id);
    }
}

const MAX_SEASON_REFRESH_CONCURRENCY: usize = 4;

async fn run_season_refreshes<T, Fut>(
    targets: Vec<(u64, String)>,
    fetch: impl Fn(TrackKey) -> Fut,
) -> Result<Vec<(u64, Result<Option<T>, String>)>, WireError>
where
    T: Send + 'static,
    Fut: std::future::Future<Output = Result<Option<T>, String>> + Send + 'static,
{
    let mut tasks = tokio::task::JoinSet::new();
    let mut results = Vec::with_capacity(targets.len());
    for (index, (id, anchor_key)) in targets.into_iter().enumerate() {
        if tasks.len() >= MAX_SEASON_REFRESH_CONCURRENCY {
            let joined = tasks.join_next().await.expect("tasks is non-empty");
            results.push(
                joined.map_err(|error| WireError::internal(format!("合集刷新任务中断：{error}")))?,
            );
        }
        let key = TrackKey::from_provider(anchor_key);
        let fut = fetch(key);
        tasks.spawn(async move { (index, id, fut.await) });
    }
    while let Some(joined) = tasks.join_next().await {
        results.push(
            joined.map_err(|error| WireError::internal(format!("合集刷新任务中断：{error}")))?,
        );
    }
    results.sort_by_key(|(index, _, _)| *index);
    Ok(results
        .into_iter()
        .map(|(_, id, outcome)| (id, outcome))
        .collect())
}

fn season_history_from(
    library: &bilimusic_store::Library,
    follows: &[crate::season_follow::StoredSeasonFollow],
) -> Result<HashMap<String, u64>, WireError> {
    let keys = follows
        .iter()
        .flat_map(|follow| follow.episodes.iter())
        .map(|episode| episode.key.clone())
        .collect::<Vec<_>>();
    Ok(library.history_positions(&keys)?.into_iter().collect())
}

impl Engine {
    /// 这一稿所属的合集目录。详情带 `ugc_season` 才有内容，走同一份详情缓存。
    ///
    /// 列表页只在用户明确点开「所属合集」时调用，不在滚动时逐稿请求。
    pub async fn season_of(
        &self,
        key: &TrackKey,
    ) -> Result<Option<crate::wire::SeasonView>, WireError> {
        let detail = self.source.detail(key).await?;
        Ok(season_view(detail.season.as_ref(), key))
    }

    fn remember_follow_episodes(&self, follow: &crate::season_follow::StoredSeasonFollow) {
        for episode in &follow.episodes {
            let track = crate::season_follow::episode_track(follow, episode);
            self.remember_persisted(&track);
        }
    }

    fn summaries_from(
        &self,
        follows: &[crate::season_follow::StoredSeasonFollow],
        history: &HashMap<String, u64>,
    ) -> Vec<crate::season_follow::SeasonFollowSummary> {
        for follow in follows {
            self.remember_follow_episodes(follow);
        }
        follows
            .iter()
            .map(|follow| crate::season_follow::summary(follow, history))
            .collect()
    }

    pub async fn season_follow_list(
        &self,
    ) -> Result<Vec<crate::season_follow::SeasonFollowSummary>, WireError> {
        let _guard = self.season_follow_gate.lock().await;
        let library = Arc::clone(&self.library);
        let (follows, history) = tokio::task::spawn_blocking(move || {
            let follows = crate::season_follow::load(&library)?;
            let history = season_history_from(&library, &follows)?;
            Ok::<_, WireError>((follows, history))
        })
        .await
        .map_err(|error| WireError::internal(format!("读取合集追更列表中断：{error}")))??;
        Ok(self.summaries_from(&follows, &history))
    }

    pub async fn season_follow(
        &self,
        key: &TrackKey,
    ) -> Result<crate::season_follow::SeasonFollowDetail, WireError> {
        let detail = self.source.detail(key).await?;
        let season = season_view(detail.season.as_ref(), key)
            .ok_or_else(|| WireError::input("key", "这一稿没有可追更的合集"))?;
        let cover = detail
            .track
            .cover
            .clone()
            .or_else(|| season.episodes.iter().find_map(|episode| episode.cover.clone()));
        let artist = detail.track.artist.clone();
        let anchor = key.as_opaque().to_owned();
        let now = unix_time_ms();
        let (result, remembered) = {
            let _guard = self.season_follow_gate.lock().await;
            let library = Arc::clone(&self.library);
            tokio::task::spawn_blocking(move || {
                let mut follows = crate::season_follow::load(&library)?;
                let follow = crate::season_follow::upsert(
                    &mut follows,
                    &season,
                    &artist,
                    cover.as_deref(),
                    &anchor,
                    now,
                )?;
                let id = follow.id;
                let history = season_history_from(&library, std::slice::from_ref(follow))?;
                let result = crate::season_follow::detail(follow, &history);
                crate::season_follow::save(&library, &follows)?;
                let index = follows
                    .iter()
                    .position(|item| item.id == id)
                    .expect("upserted season exists");
                Ok::<_, WireError>((result, follows.swap_remove(index)))
            })
            .await
            .map_err(|error| WireError::internal(format!("保存合集追更中断：{error}")))??
        };
        self.remember_follow_episodes(&remembered);
        Ok(result)
    }

    pub async fn season_follow_remove(
        &self,
        id: u64,
    ) -> Result<Vec<crate::season_follow::SeasonFollowSummary>, WireError> {
        let _guard = self.season_follow_gate.lock().await;
        let library = Arc::clone(&self.library);
        let (follows, history) = tokio::task::spawn_blocking(move || {
            let mut follows = crate::season_follow::load(&library)?;
            crate::season_follow::remove(&mut follows, id);
            crate::season_follow::save(&library, &follows)?;
            let history = season_history_from(&library, &follows)?;
            Ok::<_, WireError>((follows, history))
        })
        .await
        .map_err(|error| WireError::internal(format!("取消合集追更中断：{error}")))??;
        Ok(self.summaries_from(&follows, &history))
    }

    pub async fn season_follow_refresh_all(
        self: &Arc<Self>,
    ) -> Result<crate::season_follow::SeasonFollowRefresh, WireError> {
        let targets: Vec<(u64, String)> = {
            let _guard = self.season_follow_gate.lock().await;
            let library = Arc::clone(&self.library);
            tokio::task::spawn_blocking(move || {
                Ok::<_, WireError>(
                    crate::season_follow::load(&library)?
                        .into_iter()
                        .map(|follow| (follow.id, follow.anchor_key))
                        .collect(),
                )
            })
            .await
            .map_err(|error| WireError::internal(format!("读取待刷新合集中断：{error}")))??
        };
        let engine = Arc::clone(self);
        let refreshed = run_season_refreshes(targets, move |key| {
            let engine = Arc::clone(&engine);
            async move {
                engine
                    .source
                    .refresh_detail(&key)
                    .await
                    .map(|detail| season_view(detail.season.as_ref(), &key))
                    .map_err(|error| crate::wire::redact_error_text(&error.to_string()))
            }
        })
        .await?;
        let mut fetched = Vec::with_capacity(refreshed.len());
        let mut failed = Vec::new();
        for (id, outcome) in refreshed {
            match outcome {
                Ok(Some(season)) => fetched.push((id, season)),
                Ok(None) => failed.push(id),
                Err(error) => {
                    eprintln!(
                        "合集 {id} 更新检查失败：{}",
                        crate::wire::redact_error_text(&error)
                    );
                    failed.push(id);
                }
            }
        }
        let now = unix_time_ms();
        let (follows, history, failed, changed) = {
            let _guard = self.season_follow_gate.lock().await;
            let library = Arc::clone(&self.library);
            tokio::task::spawn_blocking(move || {
                let mut follows = crate::season_follow::load(&library)?;
                let mut changed = false;
                for (id, season) in fetched {
                    let Some(follow) = follows.iter_mut().find(|item| item.id == id) else {
                        continue;
                    };
                    if crate::season_follow::refresh(follow, &season, now) {
                        changed = true;
                    } else {
                        failed.push(id);
                    }
                }
                if changed {
                    crate::season_follow::save(&library, &follows)?;
                }
                let history = season_history_from(&library, &follows)?;
                Ok::<_, WireError>((follows, history, failed, changed))
            })
            .await
            .map_err(|error| WireError::internal(format!("保存合集刷新结果中断：{error}")))??
        };
        let items = self.summaries_from(&follows, &history);
        if changed {
            self.trim_older_downloads_fresh("合集刷新后").await;
        }
        Ok(crate::season_follow::SeasonFollowRefresh { items, failed })
    }

    async fn trim_older_downloads_fresh(self: &Arc<Self>, context: &'static str) {
        let _guard = self.season_follow_gate.lock().await;
        let engine = Arc::clone(self);
        let joined = tokio::task::spawn_blocking(move || {
            let follows = crate::season_follow::load(&engine.library)?;
            let policy = engine.download_policy()?;
            engine.trim_older_downloads(&follows, policy.keep_recent)
        })
        .await;
        match joined {
            Ok(Ok(())) => {}
            Ok(Err(error)) => eprintln!("{context}清理旧下载失败：{error}"),
            Err(error) => eprintln!("{context}清理旧下载任务中断：{error}"),
        }
    }

    pub async fn season_follow_open(
        self: &Arc<Self>,
        id: u64,
    ) -> Result<crate::season_follow::SeasonFollowOpen, WireError> {
        let anchor_key = {
            let _guard = self.season_follow_gate.lock().await;
            let library = Arc::clone(&self.library);
            tokio::task::spawn_blocking(move || {
                let follows = crate::season_follow::load(&library)?;
                follows
                    .iter()
                    .find(|follow| follow.id == id)
                    .map(|follow| follow.anchor_key.clone())
                    .ok_or_else(|| WireError::input("id", "这个合集已经没有追更了"))
            })
            .await
            .map_err(|error| WireError::internal(format!("读取合集信息中断：{error}")))??
        };
        let key = TrackKey::from_provider(anchor_key);
        let season = match self.source.refresh_detail(&key).await {
            Ok(detail) => season_view(detail.season.as_ref(), &key),
            Err(error) => {
                eprintln!(
                    "合集 {id} 目录刷新失败，使用本地快照：{}",
                    crate::wire::redact_error_text(&error.to_string())
                );
                None
            }
        };
        let now = unix_time_ms();
        let (open, remembered) = {
            let _guard = self.season_follow_gate.lock().await;
            let library = Arc::clone(&self.library);
            tokio::task::spawn_blocking(move || {
                let mut follows = crate::season_follow::load(&library)?;
                let index = follows
                    .iter()
                    .position(|follow| follow.id == id)
                    .ok_or_else(|| WireError::input("id", "这个合集已经没有追更了"))?;
                let history = season_history_from(&library, std::slice::from_ref(&follows[index]))?;
                let open = crate::season_follow::open(
                    &mut follows[index],
                    season.as_ref(),
                    now,
                    &history,
                );
                if open.refreshed {
                    crate::season_follow::save(&library, &follows)?;
                }
                Ok::<_, WireError>((open, follows.swap_remove(index)))
            })
            .await
            .map_err(|error| WireError::internal(format!("打开合集追更中断：{error}")))??
        };
        self.remember_follow_episodes(&remembered);
        if open.refreshed {
            self.trim_older_downloads_fresh("打开合集刷新后").await;
        }
        Ok(open)
    }

    pub async fn season_follow_ack(
        &self,
        id: u64,
        episode_keys: &[String],
    ) -> Result<Vec<crate::season_follow::SeasonFollowSummary>, WireError> {
        let _guard = self.season_follow_gate.lock().await;
        let library = Arc::clone(&self.library);
        let episode_keys = episode_keys.to_vec();
        let now = unix_time_ms();
        let (follows, history) = tokio::task::spawn_blocking(move || {
            let mut follows = crate::season_follow::load(&library)?;
            let follow = follows
                .iter_mut()
                .find(|follow| follow.id == id)
                .ok_or_else(|| WireError::input("id", "这个合集已经没有追更了"))?;
            crate::season_follow::acknowledge(follow, &episode_keys, now);
            crate::season_follow::save(&library, &follows)?;
            let history = season_history_from(&library, &follows)?;
            Ok::<_, WireError>((follows, history))
        })
        .await
        .map_err(|error| WireError::internal(format!("确认合集已读中断：{error}")))??;
        Ok(self.summaries_from(&follows, &history))
    }

    pub async fn season_follow_download_remaining(
        self: &Arc<Self>,
        id: u64,
    ) -> Result<usize, WireError> {
        let helper = tokio::task::spawn_blocking(crate::download::find_helper)
            .await
            .map_err(|error| WireError::internal(format!("查找下载助手中断：{error}")))?
            .ok_or_else(|| WireError::internal("找不到 yt-dlp，请检查应用安装或 PATH"))?;
        self.season_follow_download_remaining_in(id, helper, self.downloads_dir.clone())
            .await
    }

    pub(super) async fn season_follow_download_remaining_in(
        self: &Arc<Self>,
        id: u64,
        helper: PathBuf,
        dir: PathBuf,
    ) -> Result<usize, WireError> {
        if self.stopped.load(Ordering::Acquire) {
            return Ok(0);
        }
        if !lock(&self.season_downloads).insert(id) {
            return Ok(0);
        }
        let guard = SeasonDownloadGuard {
            engine: self.clone(),
            id,
        };
        let prep_engine = Arc::clone(self);
        let tracks = tokio::task::spawn_blocking(move || {
            let follows = crate::season_follow::load(&prep_engine.library)?;
            let follow = follows
                .iter()
                .find(|follow| follow.id == id)
                .ok_or_else(|| WireError::input("id", "这个合集已经没有追更了"))?;
            let history = season_history_from(&prep_engine.library, std::slice::from_ref(follow))?;
            let active_keys = prep_engine
                .downloads()
                .iter()
                .filter(|download| matches!(download.state.as_str(), "done" | "queued" | "running"))
                .map(|download| download.key.clone())
                .collect();
            let mut tracks =
                crate::season_follow::download_selection(follow, &history, &active_keys);
            let keep = prep_engine.download_policy()?.keep_recent;
            let older = download_space::older_episodes(&follows, keep);
            tracks.retain(|track| !older.contains(track.key.as_opaque()));
            Ok::<_, WireError>(tracks)
        })
        .await
        .map_err(|error| WireError::internal(format!("准备合集下载任务中断：{error}")))??;
        for track in &tracks {
            self.remember_persisted(track);
        }
        if tracks.is_empty() {
            return Ok(0);
        }
        let engine = self.clone();
        let count = tracks.len();
        tokio::spawn(async move {
            let _guard = guard;
            let mut events = engine.subscribe();
            for track in tracks {
                if engine.stopped.load(Ordering::Acquire) {
                    break;
                }
                let expected = track.key.as_opaque().to_string();
                let enqueue_engine = engine.clone();
                let enqueue_key = track.key.clone();
                let enqueue_helper = helper.clone();
                let enqueue_dir = dir.clone();
                let view = match tokio::task::spawn_blocking(move || {
                    enqueue_engine.enqueue_download_in(&enqueue_key, enqueue_helper, enqueue_dir)
                })
                .await
                .unwrap_or_else(|error| Err(WireError::internal(format!("启动合集下载失败：{error}"))))
                {
                    Ok(view) => view,
                    Err(error) => {
                        eprintln!("合集第 {} 集下载未能启动：{}", track.key.as_opaque(), error);
                        engine.emit(AppEvent::Notice {
                            error,
                            op: "下载合集音频".into(),
                        });
                        continue;
                    }
                };
                if matches!(view.state.as_str(), "done" | "failed" | "missing") {
                    continue;
                }
                loop {
                    if engine.stopped.load(Ordering::Acquire) {
                        break;
                    }
                    match tokio::time::timeout(
                        std::time::Duration::from_millis(500),
                        events.recv(),
                    )
                    .await
                    {
                        Ok(Ok(AppEvent::Download { view }))
                            if view.key == expected
                                && matches!(view.state.as_str(), "done" | "failed" | "missing") =>
                        {
                            break;
                        }
                        Ok(Ok(_)) => {}
                        Ok(Err(tokio::sync::broadcast::error::RecvError::Lagged(_))) | Err(_) => {
                            let check_engine = engine.clone();
                            let check_key = expected.clone();
                            let finished = tokio::task::spawn_blocking(move || {
                                lock(&check_engine.downloads)
                                    .iter()
                                    .find(|download| download.key == check_key)
                                    .map(|download| {
                                        matches!(
                                            download.state.as_str(),
                                            "done" | "failed" | "missing"
                                        )
                                    })
                                    .unwrap_or(true)
                            })
                            .await
                            .unwrap_or(true);
                            if finished {
                                break;
                            }
                        }
                        Ok(Err(tokio::sync::broadcast::error::RecvError::Closed)) => break,
                    }
                }
            }
        });
        Ok(count)
    }

    pub fn season_follow_download_active(&self, id: u64) -> bool {
        lock(&self.season_downloads).contains(&id)
    }
}

/// 详情里的合集目录转成界面契约。观看页与「所属合集」入口共用这一份，
/// 两处的集数、标题与「当前这一集」判定不会各说各话。
pub(super) fn season_view(
    season: Option<&bilimusic_bili::SeasonRef>,
    key: &TrackKey,
) -> Option<crate::wire::SeasonView> {
    let season = season?;
    Some(crate::wire::SeasonView {
        work_count: season.work_count,
        id: season.id,
        title: season.title.clone(),
        episodes: season
            .episodes
            .iter()
            .map(|episode| crate::wire::SeasonEpisodeView {
                published_at: episode.published_at,
                key: episode.bvid.clone(),
                title: episode.title.clone(),
                cover: episode.cover.clone(),
                duration_ms: episode.duration_ms,
                views: episode.views,
                current: episode.bvid == key.as_opaque(),
            })
            .collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::sync::atomic::{AtomicBool, AtomicUsize};
    use std::sync::mpsc;
    use std::time::Duration;

    async fn season_fixture(
        mut respond: impl FnMut(&str) -> (u16, Value) + Send + 'static,
    ) -> bilimusic_bili::Source {
        let (source, _) = bilimusic_bili::Source::local_fixture(move |path, _, _| {
            let (status, payload) = match path {
                "/x/frontend/finger/spi" => (200, json!({"code": 0, "data": {"b_3": "fixture"}})),
                "/x/web-interface/nav" => (
                    200,
                    json!({
                        "code": 0,
                        "data": {"wbi_img": {
                            "img_url": format!("https://img.invalid/{}.png", "a".repeat(32)),
                            "sub_url": format!("https://img.invalid/{}.png", "b".repeat(32)),
                        }},
                    }),
                ),
                _ => respond(path),
            };
            (status, vec![], payload.to_string())
        })
        .await;
        source
    }

    fn season_detail_json(id: u64, episodes: &[&str]) -> Value {
        json!({
            "code": 0,
            "data": {
                "aid": id,
                "title": format!("Track {id}"),
                "cid": 100 + id,
                "duration": 60,
                "pages": [{"page": 1, "cid": 100 + id, "part": "P1", "duration": 60}],
                "ugc_season": {
                    "id": id,
                    "title": format!("合集 {id}"),
                    "ep_count": episodes.len(),
                    "sections": [{
                        "episodes": episodes
                            .iter()
                            .map(|bvid| json!({"bvid": bvid, "title": format!("标题 {bvid}")}))
                            .collect::<Vec<_>>()
                    }]
                }
            }
        })
    }

    #[test]
    fn season_view_标记当前集并保留完整集数() {
        let season = bilimusic_bili::SeasonRef {
            id: 77,
            title: "精选合集".into(),
            work_count: Some(2),
            episodes: vec![
                bilimusic_bili::SeasonEpisode {
                    bvid: "BV1EP0000001".into(),
                    title: "第一集".into(),
                    cover: None,
                    duration_ms: 10_000,
                    views: Some(100),
                    published_at: Some(1),
                },
                bilimusic_bili::SeasonEpisode {
                    bvid: "BV1EP0000002".into(),
                    title: "第二集".into(),
                    cover: None,
                    duration_ms: 20_000,
                    views: Some(200),
                    published_at: Some(2),
                },
            ],
        };
        let view = season_view(Some(&season), &TrackKey::from_provider("BV1EP0000002")).unwrap();
        assert_eq!(view.id, 77);
        assert_eq!(view.work_count, Some(2));
        assert!(!view.episodes[0].current);
        assert!(view.episodes[1].current);
    }

    #[test]
    fn season_download_guard_退出作用域时自动清除活动状态() {
        let dir = tempfile::Builder::new()
            .prefix("bilimusic-season-guard-")
            .tempdir()
            .unwrap();
        let engine = Engine::open_offline(&dir.path().join("library.sqlite"), dir.path().join("dl"))
            .unwrap();
        assert!(!engine.season_follow_download_active(99));
        {
            lock(&engine.season_downloads).insert(99);
            let _guard = SeasonDownloadGuard {
                engine: engine.clone(),
                id: 99,
            };
            assert!(engine.season_follow_download_active(99));
        }
        assert!(
            !engine.season_follow_download_active(99),
            "SeasonDownloadGuard 离开作用域后应释放占用标记"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn season_follow_不在网络详情请求期间持有互斥锁() {
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let entered_tx = std::sync::Mutex::new(Some(entered_tx));
        let release_rx = std::sync::Mutex::new(release_rx);
        let block_first = Arc::new(AtomicBool::new(true));
        let block_flag = block_first.clone();

        let source = season_fixture(move |path| {
            assert!(path.starts_with("/x/web-interface/wbi/view?"), "{path}");
            if block_flag.swap(false, Ordering::SeqCst) {
                if let Some(tx) = entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                release_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5))
                    .expect("detail request should be released");
            }
            (200, season_detail_json(7, &["BV1LOCK1", "BV1LOCK2"]))
        })
        .await;

        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open_with_source(&dir.path().join("library.sqlite"), source).unwrap();
        let follow_engine = Arc::clone(&engine);
        let follow_task = tokio::spawn(async move {
            follow_engine
                .season_follow(&TrackKey::from_provider("BV1LOCK1"))
                .await
        });

        tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("detail request should start")
            .unwrap();

        assert!(
            engine.season_follow_gate.try_lock().is_ok(),
            "season_follow 不应在等待 source.detail 时持有 season_follow_gate"
        );
        let list = tokio::time::timeout(Duration::from_secs(2), engine.season_follow_list())
            .await
            .expect("season_follow_list 不应被详情请求阻塞")
            .unwrap();
        assert!(list.is_empty());
        let after_remove =
            tokio::time::timeout(Duration::from_secs(2), engine.season_follow_remove(999))
                .await
                .expect("season_follow_remove 不应被详情请求阻塞")
                .unwrap();
        assert!(after_remove.is_empty());

        release_tx.send(()).unwrap();
        let first = follow_task.await.unwrap().unwrap();
        assert_eq!(first.season.id, 7);
        assert_eq!(first.new_count, 0);

        let second = engine
            .season_follow(&TrackKey::from_provider("BV1LOCK2"))
            .await
            .unwrap();
        assert_eq!(second.season.id, 7);
        assert_eq!(second.added_at, first.added_at);
        let stored = crate::season_follow::load(&engine.library).unwrap();
        assert_eq!(stored.len(), 1);
        assert_eq!(stored[0].anchor_key, "BV1LOCK2");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn season_follow_并发刷新限制并发度并保持确定顺序() {
        let targets: Vec<(u64, String)> = [10u64, 20, 30, 40, 50, 60]
            .into_iter()
            .map(|id| (id, format!("BV1PAR{id}")))
            .collect();
        let in_flight = Arc::new(AtomicUsize::new(0));
        let max_in_flight = Arc::new(AtomicUsize::new(0));
        let max_seen = Arc::clone(&max_in_flight);
        let barrier = Arc::new(tokio::sync::Barrier::new(MAX_SEASON_REFRESH_CONCURRENCY));

        let outcomes = run_season_refreshes(targets, move |key| {
            let in_flight = Arc::clone(&in_flight);
            let max_in_flight = Arc::clone(&max_in_flight);
            let barrier = Arc::clone(&barrier);
            async move {
                let current = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                max_in_flight.fetch_max(current, Ordering::SeqCst);
                let id: u64 = key
                    .as_opaque()
                    .strip_prefix("BV1PAR")
                    .unwrap()
                    .parse()
                    .unwrap();
                if id <= 40 {
                    tokio::time::timeout(Duration::from_secs(2), barrier.wait())
                        .await
                        .expect("前 4 个刷新任务应并发进入");
                    // 让较早目标晚于较晚目标完成，验证输出顺序仍按输入排列。
                    tokio::time::sleep(Duration::from_millis((50 - id) * 2)).await;
                }
                in_flight.fetch_sub(1, Ordering::SeqCst);
                match id {
                    20 => Ok(None),
                    50 => Err("boom".to_string()),
                    _ => Ok(Some(id)),
                }
            }
        })
        .await
        .unwrap();

        assert_eq!(
            max_seen.load(Ordering::SeqCst),
            MAX_SEASON_REFRESH_CONCURRENCY
        );
        assert_eq!(
            outcomes,
            vec![
                (10, Ok(Some(10))),
                (20, Ok(None)),
                (30, Ok(Some(30))),
                (40, Ok(Some(40))),
                (50, Err("boom".to_string())),
                (60, Ok(Some(60))),
            ]
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn season_follow_refresh_all_保留失败顺序且不复活已取消合集() {
        let stage = Arc::new(AtomicUsize::new(0));
        let stage_flag = stage.clone();
        let (entered_tx, entered_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let entered_tx = std::sync::Mutex::new(Some(entered_tx));
        let release_rx = std::sync::Mutex::new(release_rx);

        let source = season_fixture(move |path| {
            assert!(path.starts_with("/x/web-interface/wbi/view?"), "{path}");
            let stage = stage_flag.load(Ordering::SeqCst);
            if path.contains("BV1S1") {
                return if stage == 0 {
                    (200, season_detail_json(1, &["BV1S1"]))
                } else {
                    (503, json!({"code": -503}))
                };
            }
            if path.contains("BV1S2") {
                return if stage == 0 {
                    (200, season_detail_json(2, &["BV1S2"]))
                } else {
                    (
                        200,
                        json!({
                            "code": 0,
                            "data": {
                                "aid": 2,
                                "title": "Track 2",
                                "cid": 102,
                                "duration": 60,
                                "pages": [{"page": 1, "cid": 102, "part": "P1", "duration": 60}]
                            }
                        }),
                    )
                };
            }
            assert!(path.contains("BV1S3"), "{path}");
            if stage == 0 {
                (200, season_detail_json(3, &["BV1S3"]))
            } else {
                if let Some(tx) = entered_tx.lock().unwrap().take() {
                    let _ = tx.send(());
                }
                release_rx
                    .lock()
                    .unwrap()
                    .recv_timeout(Duration::from_secs(5))
                    .expect("refresh should be released");
                (200, season_detail_json(3, &["BV1S3", "BV1S3B"]))
            }
        })
        .await;

        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open_with_source(&dir.path().join("library.sqlite"), source).unwrap();
        engine
            .season_follow(&TrackKey::from_provider("BV1S1"))
            .await
            .unwrap();
        engine
            .season_follow(&TrackKey::from_provider("BV1S2"))
            .await
            .unwrap();
        engine
            .season_follow(&TrackKey::from_provider("BV1S3"))
            .await
            .unwrap();

        stage.store(1, Ordering::SeqCst);
        let refresh_engine = Arc::clone(&engine);
        let refresh_task = tokio::spawn(async move { refresh_engine.season_follow_refresh_all().await });

        tokio::time::timeout(Duration::from_secs(5), entered_rx)
            .await
            .expect("season 3 refresh should start")
            .unwrap();
        let remaining = engine.season_follow_remove(3).await.unwrap();
        assert_eq!(remaining.iter().map(|item| item.id).collect::<Vec<_>>(), [1, 2]);
        release_tx.send(()).unwrap();

        let refreshed = refresh_task.await.unwrap().unwrap();
        assert_eq!(refreshed.failed, vec![1, 2]);
        assert_eq!(
            refreshed.items.iter().map(|item| item.id).collect::<Vec<_>>(),
            vec![1, 2]
        );
    }
}
