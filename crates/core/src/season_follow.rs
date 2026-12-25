//! 合集追更。
//!
//! 目录快照存在 `settings` 的一个 JSON 键里，进度每次从现有 history 读，不新增表。

use std::collections::{HashMap, HashSet};

use bilimusic_model::{Millis, Track, TrackKey};
use bilimusic_store::Library;
use serde::{Deserialize, Serialize};

use crate::wire::{SeasonEpisodeView, SeasonView, WireError};

pub const SETTINGS_KEY: &str = "season_follows";

/// 目录是上次刷新时的快照，进度不在这里。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StoredSeasonFollow {
    pub id: u64,
    pub title: String,
    pub cover: Option<String>,
    pub owner: String,
    /// 刷新目录时用它重新取详情。
    pub anchor_key: String,
    pub episodes: Vec<SeasonEpisodeView>,
    /// 已经在目录里展示过的稿，只增不减。
    pub seen_keys: Vec<String>,
    pub added_at: i64,
    pub checked_at: i64,
    /// 目录完整时是总集数，只取到部分目录时为空。
    pub work_count: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SeasonFollowSummary {
    pub id: u64,
    pub title: String,
    pub cover: Option<String>,
    pub owner: String,
    pub work_count: Option<usize>,
    pub episode_count: usize,
    pub watched_count: usize,
    pub new_count: usize,
    pub next: Option<SeasonNextEpisode>,
}

/// 失败的合集保留旧目录，由界面提示重试。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SeasonFollowRefresh {
    pub items: Vec<SeasonFollowSummary>,
    pub failed: Vec<u64>,
}

/// 下一集没有历史或尚未看完。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SeasonNextEpisode {
    pub key: String,
    pub title: String,
    pub cover: Option<String>,
    pub duration_ms: u64,
    /// 没有有效进度时为空，有断点时是上次位置。
    pub resume_ms: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SeasonFollowDetail {
    pub season: SeasonView,
    pub owner: String,
    pub anchor_key: String,
    pub new_count: usize,
    pub new_keys: Vec<String>,
    pub next_key: Option<String>,
    pub added_at: i64,
    pub checked_at: i64,
}

/// 刷新失败时仍返回本地快照。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SeasonFollowOpen {
    pub detail: SeasonFollowDetail,
    pub refreshed: bool,
}

pub fn load(library: &Library) -> Result<Vec<StoredSeasonFollow>, WireError> {
    let Some(raw) = library.get_setting(SETTINGS_KEY)? else {
        return Ok(Vec::new());
    };
    serde_json::from_str(&raw).map_err(|e| WireError::internal(format!("追更记录读不出来：{e}")))
}

pub fn save(library: &Library, follows: &[StoredSeasonFollow]) -> Result<(), WireError> {
    let raw = serde_json::to_string(follows)
        .map_err(|e| WireError::internal(format!("追更记录写不进去：{e}")))?;
    library.set_setting(SETTINGS_KEY, &raw)?;
    Ok(())
}

/// 取消追更只删记录，历史和已下载文件不动。
pub fn remove(follows: &mut Vec<StoredSeasonFollow>, id: u64) -> bool {
    let before = follows.len();
    follows.retain(|follow| follow.id != id);
    follows.len() != before
}

/// 追更或更新同一条记录。同一 id 只保留一条，保留 `added_at` 和已见稿。
/// 首次追更时当前目录全部标为已见，新稿数为 0。
pub fn upsert<'a>(
    follows: &'a mut Vec<StoredSeasonFollow>,
    season: &SeasonView,
    owner: &str,
    cover: Option<&str>,
    anchor_key: &str,
    now_ms: i64,
) -> Result<&'a mut StoredSeasonFollow, WireError> {
    if season.episodes.is_empty() {
        return Err(WireError::input("episodes", "目录暂时为空"));
    }
    if let Some(index) = follows.iter().position(|follow| follow.id == season.id) {
        let follow = &mut follows[index];
        follow.title = season.title.clone();
        follow.cover = cover.map(str::to_string);
        follow.owner = owner.to_string();
        follow.anchor_key = anchor_key.to_string();
        follow.episodes = season.episodes.clone();
        follow.work_count = season.work_count;
        follow.checked_at = now_ms;
        return Ok(follow);
    }
    let index = follows.len();
    follows.push(StoredSeasonFollow {
        id: season.id,
        title: season.title.clone(),
        cover: cover.map(str::to_string),
        owner: owner.to_string(),
        anchor_key: anchor_key.to_string(),
        episodes: season.episodes.clone(),
        seen_keys: season
            .episodes
            .iter()
            .map(|episode| episode.key.clone())
            .collect(),
        added_at: now_ms,
        checked_at: now_ms,
        work_count: season.work_count,
    });
    Ok(&mut follows[index])
}

/// 当前目录里还没在追更目录展示过的稿，按目录顺序。
pub fn new_keys(follow: &StoredSeasonFollow) -> Vec<String> {
    let seen: HashSet<&str> = follow.seen_keys.iter().map(String::as_str).collect();
    follow
        .episodes
        .iter()
        .filter(|episode| !seen.contains(episode.key.as_str()))
        .map(|episode| episode.key.clone())
        .collect()
}

/// 新稿数按 key 集合差分，重排不增加，删除不产生负数。
pub fn new_count(follow: &StoredSeasonFollow) -> usize {
    if follow.episodes.is_empty() {
        return 0;
    }
    let seen: HashSet<&str> = follow.seen_keys.iter().map(String::as_str).collect();
    follow
        .episodes
        .iter()
        .filter(|episode| !seen.contains(episode.key.as_str()))
        .count()
}

/// 距结尾 1 秒内算看完。时长未知时沿用「播至」，不算看完。
pub fn is_complete(episode: &SeasonEpisodeView, position_ms: Option<u64>) -> bool {
    let Some(position) = position_ms else {
        return false;
    };
    if position == 0 || episode.duration_ms == 0 {
        return false;
    }
    position >= episode.duration_ms.saturating_sub(1_000)
}

/// 目录顺序中第一集没有历史或尚未看完的内容。全部看完时返回 `None`。
pub fn next_unseen<'a>(
    follow: &'a StoredSeasonFollow,
    history: &HashMap<String, u64>,
) -> Option<&'a SeasonEpisodeView> {
    follow
        .episodes
        .iter()
        .find(|episode| !is_complete(episode, history.get(&episode.key).copied()))
}

pub fn watched_count(follow: &StoredSeasonFollow, history: &HashMap<String, u64>) -> usize {
    follow
        .episodes
        .iter()
        .filter(|episode| is_complete(episode, history.get(&episode.key).copied()))
        .count()
}

pub fn summary(follow: &StoredSeasonFollow, history: &HashMap<String, u64>) -> SeasonFollowSummary {
    let next = next_unseen(follow, history).map(|episode| SeasonNextEpisode {
        key: episode.key.clone(),
        title: episode.title.clone(),
        cover: episode.cover.clone(),
        duration_ms: episode.duration_ms,
        resume_ms: history
            .get(&episode.key)
            .copied()
            .filter(|position| *position > 0),
    });
    SeasonFollowSummary {
        id: follow.id,
        title: follow.title.clone(),
        cover: follow.cover.clone(),
        owner: follow.owner.clone(),
        work_count: follow.work_count,
        episode_count: follow.episodes.len(),
        watched_count: watched_count(follow, history),
        new_count: new_count(follow),
        next,
    }
}

/// `new_keys` 取的是标已见之前的状态。
pub fn detail(follow: &StoredSeasonFollow, history: &HashMap<String, u64>) -> SeasonFollowDetail {
    let new_keys = new_keys(follow);
    let next_key = next_unseen(follow, history).map(|episode| episode.key.clone());
    SeasonFollowDetail {
        season: SeasonView {
            work_count: follow.work_count,
            id: follow.id,
            title: follow.title.clone(),
            episodes: follow
                .episodes
                .iter()
                .map(|episode| SeasonEpisodeView {
                    current: false,
                    ..episode.clone()
                })
                .collect(),
        },
        owner: follow.owner.clone(),
        anchor_key: follow.anchor_key.clone(),
        new_count: new_keys.len(),
        new_keys,
        next_key,
        added_at: follow.added_at,
        checked_at: follow.checked_at,
    }
}

pub fn episode_track(follow: &StoredSeasonFollow, episode: &SeasonEpisodeView) -> Track {
    Track {
        key: TrackKey::from_provider(episode.key.clone()),
        title: episode.title.clone(),
        artist: follow.owner.clone(),
        duration: (episode.duration_ms > 0).then_some(Millis(episode.duration_ms)),
        cover: episode.cover.clone(),
        accent: None,
        views: episode.views,
        danmaku: None,
        up_avatar: None,
        up_mid: None,
        tname: None,
        typeid: None,
        pages: None,
    }
}

/// 返回本次新稿，再把当前目录标为已见。
pub fn mark_seen(follow: &mut StoredSeasonFollow, now_ms: i64) -> Vec<String> {
    let keys = follow.episodes.iter().map(|episode| episode.key.clone()).collect::<Vec<_>>();
    acknowledge(follow, &keys, now_ms)
}

pub fn acknowledge(
    follow: &mut StoredSeasonFollow,
    episode_keys: &[String],
    now_ms: i64,
) -> Vec<String> {
    let episodes: HashSet<&str> =
        follow.episodes.iter().map(|episode| episode.key.as_str()).collect();
    let mut seen: HashSet<&str> =
        follow.seen_keys.iter().map(String::as_str).collect();
    let mut fresh = Vec::new();
    for key in episode_keys {
        if episodes.contains(key.as_str()) && seen.insert(key.as_str()) {
            fresh.push(key.clone());
        }
    }
    for key in &fresh {
        follow.seen_keys.push(key.clone());
    }
    follow.checked_at = now_ms;
    fresh
}

pub fn refresh(follow: &mut StoredSeasonFollow, season: &SeasonView, now_ms: i64) -> bool {
    if season.id != follow.id || season.episodes.is_empty() {
        return false;
    }
    follow.title = season.title.clone();
    follow.episodes = season.episodes.clone();
    follow.work_count = season.work_count;
    follow.checked_at = now_ms;
    true
}

/// 打开追更目录。刷新成功时返回新稿，显示后再由调用方标为已见；
/// 刷新失败时保留本地快照和新稿提醒。
pub fn open(
    follow: &mut StoredSeasonFollow,
    season: Option<&SeasonView>,
    now_ms: i64,
    history: &HashMap<String, u64>,
) -> SeasonFollowOpen {
    let refreshed = season.is_some_and(|season| refresh(follow, season, now_ms));
    SeasonFollowOpen {
        detail: detail(follow, history),
        refreshed,
    }
}

/// 「下载未看」的选择。排除已看完和已下载、排队中、下载中的集，保留目录顺序。
pub fn download_selection(
    follow: &StoredSeasonFollow,
    history: &HashMap<String, u64>,
    active_keys: &HashSet<String>,
) -> Vec<Track> {
    follow
        .episodes
        .iter()
        .filter(|episode| !is_complete(episode, history.get(&episode.key).copied()))
        .filter(|episode| !active_keys.contains(&episode.key))
        .map(|episode| episode_track(follow, episode))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn episode(key: &str, duration_ms: u64) -> SeasonEpisodeView {
        SeasonEpisodeView {
            published_at: None,
            key: key.to_string(),
            title: format!("标题 {key}"),
            cover: Some(format!("https://i0.hdslb.com/{key}.jpg")),
            duration_ms,
            views: Some(100),
            current: false,
        }
    }

    fn season(id: u64, episodes: &[(&str, u64)]) -> SeasonView {
        SeasonView {
            work_count: Some(episodes.len()),
            id,
            title: format!("合集 {id}"),
            episodes: episodes
                .iter()
                .map(|(key, duration)| episode(key, *duration))
                .collect(),
        }
    }

    fn history(pairs: &[(&str, u64)]) -> HashMap<String, u64> {
        pairs
            .iter()
            .map(|(key, position)| (key.to_string(), *position))
            .collect()
    }

    fn stored(id: u64, episodes: &[(&str, u64)]) -> StoredSeasonFollow {
        StoredSeasonFollow {
            id,
            title: format!("合集 {id}"),
            cover: None,
            owner: "UP".to_string(),
            anchor_key: "BV1ANCHOR".to_string(),
            episodes: episodes
                .iter()
                .map(|(key, duration)| episode(key, *duration))
                .collect(),
            seen_keys: episodes.iter().map(|(key, _)| key.to_string()).collect(),
            added_at: 1_000,
            checked_at: 2_000,
            work_count: Some(episodes.len()),
        }
    }

    #[test]
    fn 同一_id_重复追更只保留一条并保留_added_at() {
        let mut follows = Vec::new();
        upsert(
            &mut follows,
            &season(7, &[("BV1A", 60_000)]),
            "UP",
            Some("cover-a"),
            "BV1A",
            1_000,
        )
        .unwrap();
        assert_eq!(new_count(&follows[0]), 0, "首次追更当前目录全部已见");

        upsert(
            &mut follows,
            &season(7, &[("BV1A", 60_000), ("BV1B", 30_000)]),
            "UP",
            Some("cover-b"),
            "BV1B",
            9_000,
        )
        .unwrap();

        assert_eq!(follows.len(), 1);
        let follow = &follows[0];
        assert_eq!(follow.added_at, 1_000);
        assert_eq!(follow.checked_at, 9_000);
        assert_eq!(follow.episodes.len(), 2);
        assert_eq!(follow.cover.as_deref(), Some("cover-b"));
        assert_eq!(follow.anchor_key, "BV1B");
        assert_eq!(new_count(follow), 1, "重复追更保留已见稿，新目录才计新稿");
    }

    #[test]
    fn 空目录不能追更() {
        let mut follows = Vec::new();
        let err = upsert(&mut follows, &season(7, &[]), "UP", None, "BV1A", 1_000).unwrap_err();
        assert!(
            matches!(err, WireError::Input { field, .. } if field.as_deref() == Some("episodes"))
        );
        assert!(follows.is_empty());
    }

    #[test]
    fn 新稿按_key_集合差分_重排不增_删除不为负() {
        let mut follows = Vec::new();
        upsert(
            &mut follows,
            &season(7, &[("BV1A", 60_000), ("BV1B", 60_000)]),
            "UP",
            None,
            "BV1A",
            1_000,
        )
        .unwrap();
        let follow = &mut follows[0];

        refresh(
            follow,
            &season(7, &[("BV1A", 60_000), ("BV1B", 60_000), ("BV1C", 60_000)]),
            2_000,
        );
        assert_eq!(new_count(follow), 1, "新 key 增加新稿");

        refresh(
            follow,
            &season(7, &[("BV1C", 60_000), ("BV1A", 60_000), ("BV1B", 60_000)]),
            3_000,
        );
        assert_eq!(new_count(follow), 1, "重排不增加新稿");

        assert_eq!(
            mark_seen(follow, 3_000),
            vec!["BV1C".to_string()],
            "打开时返回本次新稿"
        );
        assert_eq!(new_count(follow), 0);

        refresh(follow, &season(7, &[("BV1A", 60_000)]), 4_000);
        assert_eq!(new_count(follow), 0, "删除不产生负数");

        refresh(
            follow,
            &season(7, &[("BV1A", 60_000), ("BV1B", 60_000), ("BV1C", 60_000)]),
            5_000,
        );
        assert_eq!(new_count(follow), 0, "重新出现且此前看过的稿不算新稿");
    }

    #[test]
    fn 下一集按历史和尾前一秒判定() {
        let mut follow = stored(
            7,
            &[
                ("BV1NONE", 60_000),
                ("BV1PART", 60_000),
                ("BV1END", 60_000),
                ("BV1UNKNOWN", 0),
            ],
        );
        follow.seen_keys.clear();

        let none = HashMap::new();
        assert_eq!(next_unseen(&follow, &none).unwrap().key, "BV1NONE");

        let partial = history(&[("BV1NONE", 60_000), ("BV1PART", 30_000)]);
        assert_eq!(next_unseen(&follow, &partial).unwrap().key, "BV1PART");

        let near_end = history(&[("BV1NONE", 60_000), ("BV1PART", 59_000)]);
        assert_eq!(next_unseen(&follow, &near_end).unwrap().key, "BV1END");

        let one_before = history(&[("BV1NONE", 58_999)]);
        assert_eq!(next_unseen(&follow, &one_before).unwrap().key, "BV1NONE");

        let unknown = history(&[
            ("BV1NONE", 60_000),
            ("BV1PART", 59_000),
            ("BV1END", 59_000),
            ("BV1UNKNOWN", 5_000),
        ]);
        assert_eq!(
            next_unseen(&follow, &unknown).unwrap().key,
            "BV1UNKNOWN",
            "时长未知不算看完"
        );

        let known = stored(8, &[("BV1A", 60_000), ("BV1B", 60_000)]);
        let all_watched = history(&[("BV1A", 60_000), ("BV1B", 59_500)]);
        assert!(
            next_unseen(&known, &all_watched).is_none(),
            "全部看完时不回到第一集"
        );

        assert!(!is_complete(&episode("BV1X", 0), Some(5_000)));
        assert!(!is_complete(&episode("BV1X", 60_000), Some(0)));
        assert!(is_complete(&episode("BV1X", 500), Some(1)));
    }

    #[test]
    fn 列表行和目录视图带齐进度字段() {
        let follow = stored(7, &[("BV1A", 60_000), ("BV1B", 60_000), ("BV1C", 0)]);
        let history = history(&[("BV1A", 60_000), ("BV1B", 30_000)]);

        let summary = summary(&follow, &history);
        assert_eq!(summary.work_count, Some(3));
        assert_eq!(summary.episode_count, 3);
        assert_eq!(summary.watched_count, 1);
        assert_eq!(summary.new_count, 0);
        assert_eq!(summary.next.as_ref().unwrap().key, "BV1B");
        assert_eq!(summary.next.as_ref().unwrap().resume_ms, Some(30_000));

        let detail = detail(&follow, &history);
        assert_eq!(detail.season.work_count, Some(3));
        assert_eq!(detail.next_key.as_deref(), Some("BV1B"));
        assert!(detail.season.episodes.iter().all(|episode| !episode.current));
    }

    #[test]
    fn 空目录刷新失败且保留旧稿() {
        let mut follow = stored(7, &[("BV1A", 60_000)]);
        follow.seen_keys.clear();
        assert!(!refresh(&mut follow, &season(7, &[]), 3_000));
        assert_eq!(follow.episodes[0].key, "BV1A");
        assert_eq!(new_count(&follow), 1);
    }

    #[test]
    fn 确认只标记本次显示的稿件() {
        let mut follow = stored(7, &[("BV1A", 60_000), ("BV1B", 60_000)]);
        follow.seen_keys.clear();
        assert_eq!(acknowledge(&mut follow, &["BV1A".to_string()], 3_000).len(), 1);
        assert_eq!(new_count(&follow), 1);
        assert_eq!(acknowledge(&mut follow, &["BV1B".to_string()], 4_000).len(), 1);
        assert_eq!(new_count(&follow), 0);
    }

    #[test]
    fn 下载选择排除已看和进行中的下载并保留目录顺序() {
        let follow = stored(
            7,
            &[
                ("BV1WATCHED", 60_000),
                ("BV1PART", 60_000),
                ("BV1NEW", 60_000),
                ("BV1DONE", 60_000),
                ("BV1QUEUED", 60_000),
                ("BV1RUNNING", 60_000),
                ("BV1FAILED", 60_000),
            ],
        );
        let history = history(&[("BV1WATCHED", 60_000), ("BV1PART", 30_000)]);
        let active: HashSet<String> = ["BV1DONE", "BV1QUEUED", "BV1RUNNING"]
            .iter()
            .map(|key| key.to_string())
            .collect();

        let tracks = download_selection(&follow, &history, &active);
        let keys: Vec<&str> = tracks.iter().map(|track| track.key.as_opaque()).collect();
        assert_eq!(keys, ["BV1PART", "BV1NEW", "BV1FAILED"]);
        assert_eq!(tracks[0].duration, Some(Millis(60_000)));
        assert_eq!(tracks[0].artist, "UP");
        assert_eq!(tracks[0].title, "标题 BV1PART");
    }

    #[test]
    fn 保存读回一致_标已见后新稿清零() {
        let library = Library::open_in_memory().unwrap();
        let mut follows = Vec::new();
        upsert(
            &mut follows,
            &season(7, &[("BV1A", 60_000), ("BV1B", 60_000)]),
            "UP",
            Some("cover"),
            "BV1A",
            1_000,
        )
        .unwrap();
        save(&library, &follows).unwrap();
        let loaded = load(&library).unwrap();
        assert_eq!(loaded, follows);

        let mut follow = loaded.into_iter().next().unwrap();
        refresh(
            &mut follow,
            &season(7, &[("BV1A", 60_000), ("BV1B", 60_000), ("BV1C", 60_000)]),
            2_000,
        );
        assert_eq!(new_count(&follow), 1);
        assert_eq!(mark_seen(&mut follow, 2_000), vec!["BV1C".to_string()]);
        assert_eq!(new_count(&follow), 0);

        save(&library, &[follow]).unwrap();
        let reloaded = load(&library).unwrap();
        assert_eq!(reloaded.len(), 1);
        assert_eq!(new_count(&reloaded[0]), 0);
        assert!(reloaded[0].seen_keys.contains(&"BV1C".to_string()));
    }

    #[test]
    fn 刷新时合集id不匹配则拒绝覆盖() {
        let mut follows = Vec::new();
        upsert(
            &mut follows,
            &season(7, &[("BV1ORIG", 60_000)]),
            "UP",
            None,
            "BV1ORIG",
            1_000,
        )
        .unwrap();
        let mut follow = follows.into_iter().next().unwrap();
        let expected_title = follow.title.clone();
        let wrong = season(99, &[("BV1WRONG", 10_000)]);
        assert!(!refresh(&mut follow, &wrong, 2_000));
        assert_eq!(follow.id, 7);
        assert_eq!(follow.title, expected_title);
        assert_eq!(follow.episodes.len(), 1);
        assert_eq!(follow.episodes[0].key, "BV1ORIG");
        assert_eq!(follow.checked_at, 1_000);
    }

    #[test]
    fn 打开成功先返回新稿_确认后清零_失败保留本地目录() {
        let mut follow = stored(7, &[("BV1A", 60_000), ("BV1B", 60_000)]);
        follow.seen_keys = vec!["BV1A".to_string()];
        let history = HashMap::new();

        let failed = open(&mut follow, None, 3_000, &history);
        assert!(!failed.refreshed);
        assert_eq!(failed.detail.new_keys, vec!["BV1B".to_string()]);
        assert_eq!(new_count(&follow), 1, "失败不能清掉提醒");
        assert_eq!(follow.checked_at, 2_000, "失败不更新检查时间");

        let fresh = season(7, &[("BV1A", 60_000), ("BV1B", 60_000), ("BV1C", 60_000)]);
        let succeeded = open(&mut follow, Some(&fresh), 4_000, &history);
        assert!(succeeded.refreshed);
        assert_eq!(
            succeeded.detail.new_keys,
            vec!["BV1B".to_string(), "BV1C".to_string()]
        );
        assert_eq!(new_count(&follow), 2, "显示之前不能标已见");
        assert_eq!(mark_seen(&mut follow, 4_000).len(), 2);
        assert_eq!(new_count(&follow), 0, "显示后确认才清零");
        assert_eq!(follow.checked_at, 4_000);
    }

    #[test]
    fn 取消追更只删记录() {
        let mut follows = vec![
            stored(7, &[("BV1A", 60_000)]),
            stored(8, &[("BV1B", 60_000)]),
        ];
        assert!(remove(&mut follows, 7));
        assert_eq!(follows.len(), 1);
        assert_eq!(follows[0].id, 8);
        assert!(!remove(&mut follows, 7));
    }
}
