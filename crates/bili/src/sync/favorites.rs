//! 喜欢、投币、收藏夹、稍后再看与关注操作。

use serde::{Deserialize, Serialize};

use crate::client::{Client, API};
use crate::error::BiliError;

/// 收藏夹名。产品要求固定这个名字，用户 B 站里能看到同一个夹子。
pub const DEFAULT_FOLDER: &str = "哔哩哔哩 music";

#[derive(Debug, Clone, Serialize)]
pub struct WatchLaterEntry {
    #[serde(flatten)]
    pub track: bilimusic_model::Track,
    pub progress_seconds: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FavTrackPage {
    pub tracks: Vec<bilimusic_model::Track>,
    pub has_more: bool,
}

/// 收藏夹列表里的一项。B 站 web 端的收藏夹页就用 `created/list`，它自带每个夹子的封面。
#[derive(Debug, Clone)]
pub struct FavFolder {
    pub id: i64,
    pub title: String,
    pub count: u32,
    /// 夹子里最近一条视频的封面；空夹子没有。
    pub cover: Option<String>,
}

impl Client {
    /// 点赞或取消点赞。
    ///
    /// 取消用的是 `like=2`，不是 `like=0`。用 0 会一直返回 `-400 请求错误`，
    /// 这一条查了很久才定位到（见 docs/HANDOFF.md 的记录）。
    /// 另外几个参数是网页端原样带的，缺了不一定报错，但保持一致更稳。
    pub async fn like_video(&self, aid: u64, on: bool) -> Result<(), BiliError> {
        let csrf = self
            .csrf()
            .ok_or_else(|| BiliError::NeedsLogin("没有 bili_jct".into()))?;
        let body = vec![
            ("aid", aid.to_string()),
            ("like", if on { "1" } else { "2" }.to_string()),
            ("csrf", csrf),
            ("eab_x", "1".to_string()),
            ("ramval", "9".to_string()),
            ("source", "web_normal".to_string()),
            ("ga", "1".to_string()),
        ];
        self.post_form(&self.endpoint(API, "/x/web-interface/archive/like"), body)
            .await?;
        Ok(())
    }

    /// 当前账号的收藏夹列表。
    ///
    /// 走 web 端的 `created/list`（`list-all` 不带封面）：一次请求就能给每个夹子配一张图，
    /// 列表页不用先给用户看一片灰格子。四宫格拼图由 `fav_covers` 在后台补。
    pub async fn fav_folders(&self, all: bool) -> Result<Vec<FavFolder>, BiliError> {
        let mid = match self.logged_in_mid() {
            Some(mid) => mid,
            None => self
                .refresh_nav()
                .await?
                .mid
                .ok_or_else(|| BiliError::NeedsLogin("还没有登录".into()))?,
        };
        let url = if all {
            self.endpoint(
                API,
                &format!("/x/v3/fav/folder/created/list-all?up_mid={mid}&rid=0"),
            )
        } else {
            self.endpoint(
                API,
                &format!(
                    "/x/v3/fav/folder/created/list?up_mid={mid}&pn=1&ps=100&web_location=333.1387"
                ),
            )
        };
        let v = self
            .get_json(&url, std::time::Duration::from_millis(400))
            .await?;
        let Some(list) = v["data"]["list"].as_array() else {
            if !all || v["data"]["count"].as_u64() == Some(0) {
                return Ok(Vec::new());
            }
            return Err(BiliError::Parse("收藏夹目录缺少列表".into()));
        };
        Ok(list
            .iter()
            .filter_map(|item| {
                Some(FavFolder {
                    id: item["id"].as_i64()?,
                    title: item["title"].as_str()?.to_string(),
                    count: item["media_count"].as_u64().unwrap_or(0) as u32,
                    cover: item["cover"].as_str().and_then(crate::clean_https_url),
                })
            })
            .collect())
    }

    /// 收藏夹一页的原始条目。`ps` 是每页条数：列表页要 40 条，
    /// 封面拼图只要前 4 条，不必把整页都拉回来。
    async fn fav_medias(
        &self,
        folder_id: i64,
        page: u32,
        ps: u32,
        min_interval: std::time::Duration,
    ) -> Result<(Vec<serde_json::Value>, bool), BiliError> {
        let v = self
            .get_json(
                &format!(
                    "{API}/x/v3/fav/resource/list?media_id={folder_id}&ps={ps}&pn={}&platform=web",
                    page.max(1)
                ),
                min_interval,
            )
            .await?;
        let data = &v["data"];
        let has_more = data["has_more"]
            .as_bool()
            .ok_or_else(|| BiliError::Parse("收藏夹缺少分页状态".into()))?;
        let medias = match &data["medias"] {
            serde_json::Value::Array(items) => items.clone(),
            serde_json::Value::Null if !has_more => Vec::new(),
            _ => return Err(BiliError::Parse("收藏夹缺少作品列表".into())),
        };
        Ok((medias, has_more))
    }

    /// 收藏夹列表用的封面拼图：取每个夹子最前面的几张封面。
    pub async fn fav_covers(&self, folder_id: i64, limit: u32) -> Result<Vec<String>, BiliError> {
        Ok(self
            .fav_medias(
                folder_id,
                1,
                limit.clamp(1, 20),
                std::time::Duration::from_millis(180),
            )
            .await?
            .0
            .iter()
            .filter_map(|m| m["cover"].as_str().and_then(crate::clean_https_url))
            .collect())
    }

    /// 收藏夹里的视频。
    ///
    /// 列表接口本身就带标题、封面、时长、UP 主与播放量，
    /// 所以一次请求就能凑出完整的 Track——早先只取 bvid 再逐条查详情，
    /// 一页 40 条要发 41 个请求、十几秒才出来。
    pub async fn fav_tracks(&self, folder_id: i64, page: u32) -> Result<FavTrackPage, BiliError> {
        use bilimusic_model::{Millis, Track, TrackKey};

        let (medias, has_more) = self
            .fav_medias(folder_id, page, 40, std::time::Duration::from_millis(400))
            .await?;
        let tracks = medias
            .iter()
            .filter_map(|m| {
                let bvid = m["bvid"].as_str().filter(|key| !key.is_empty())?;
                if m["attr"].as_u64() == Some(9) {
                    return None;
                }
                let duration = m["duration"].as_u64().filter(|d| *d > 0);
                let play = m["cnt_info"]["play"].as_u64();
                let danmaku = m["cnt_info"]["danmaku"].as_u64();
                let upper_mid = m["upper"]["mid"].as_u64();
                Some(Track {
                    key: TrackKey::from_provider(bvid),
                    title: m["title"].as_str().unwrap_or_default().to_string(),
                    artist: m["upper"]["name"].as_str().unwrap_or_default().to_string(),
                    duration: duration.map(|d| Millis(d * 1000)),
                    cover: m["cover"].as_str().and_then(crate::clean_https_url),
                    accent: None,
                    views: play,
                    danmaku,
                    // 收藏夹的响应里 upper 自带 face；拿不到就是 None，
                    // 卡片退回首字母，不比改之前差。
                    up_avatar: m["upper"]["face"].as_str().and_then(crate::clean_https_url),
                    up_mid: upper_mid,
                    tname: None,
                    typeid: None,
                    pages: m["page"].as_u64().map(|n| n as u32),
                })
            })
            .collect();
        Ok(FavTrackPage { tracks, has_more })
    }

    /// 稍后再看的列表。未登录会返回 NeedsLogin。
    pub async fn watch_later(&self) -> Result<Vec<u64>, BiliError> {
        let v = self
            .get_json(
                &format!("{API}/x/v2/history/toview"),
                std::time::Duration::from_millis(400),
            )
            .await?;
        let Some(list) = v["data"]["list"].as_array() else {
            return Ok(Vec::new());
        };
        Ok(list.iter().filter_map(|i| i["aid"].as_u64()).collect())
    }

    /// 稍后再看列表。一条响应就带全卡片数据，不需要逐条查详情。
    pub async fn watch_later_tracks(&self) -> Result<Vec<WatchLaterEntry>, BiliError> {
        use bilimusic_model::{Millis, Track, TrackKey};

        let v = self
            .get_json(
                &format!("{API}/x/v2/history/toview"),
                std::time::Duration::from_millis(400),
            )
            .await?;
        let Some(list) = v["data"]["list"].as_array() else {
            return Ok(Vec::new());
        };
        Ok(list
            .iter()
            .filter_map(|m| {
                let bvid = m["bvid"].as_str().filter(|s| !s.is_empty())?;
                let duration = m["duration"].as_u64().filter(|d| *d > 0);
                let track = Track {
                    key: TrackKey::from_provider(bvid),
                    title: m["title"].as_str().unwrap_or_default().to_string(),
                    artist: m["owner"]["name"].as_str().unwrap_or_default().to_string(),
                    duration: duration.map(|d| Millis(d * 1000)),
                    cover: m["pic"].as_str().and_then(crate::clean_https_url),
                    accent: None,
                    views: m["stat"]["view"].as_u64(),
                    danmaku: m["stat"]["danmaku"].as_u64(),
                    up_avatar: m["owner"]["face"].as_str().and_then(crate::clean_https_url),
                    up_mid: m["owner"]["mid"].as_u64(),
                    tname: m["tname"].as_str().map(|s| s.to_string()),
                    typeid: None,
                    pages: m["videos"].as_u64().map(|n| n as u32),
                };
                Some(WatchLaterEntry {
                    track,
                    progress_seconds: m["progress"].as_i64(),
                })
            })
            .collect())
    }

    /// 我赞过的视频。空间页这一条接口一次返回列表，pn 参数不生效。
    /// 未登录会返回 NeedsLogin。
    pub async fn liked_videos(&self) -> Result<Vec<bilimusic_model::Track>, BiliError> {
        use bilimusic_model::{Millis, Track, TrackKey};

        let mid = self
            .logged_in_mid()
            .ok_or_else(|| BiliError::NeedsLogin("还没有登录".into()))?;
        let v = self
            .get_json(
                &format!("{API}/x/space/like/video?vmid={mid}&pn=1&ps=50"),
                std::time::Duration::from_millis(400),
            )
            .await?;
        let Some(list) = v["data"]["list"].as_array() else {
            return Ok(Vec::new());
        };
        Ok(list
            .iter()
            .filter_map(|m| {
                let bvid = m["bvid"].as_str().filter(|s| !s.is_empty())?;
                let duration = m["duration"].as_u64().filter(|d| *d > 0);
                Some(Track {
                    key: TrackKey::from_provider(bvid),
                    title: m["title"].as_str().unwrap_or_default().to_string(),
                    artist: m["owner"]["name"].as_str().unwrap_or_default().to_string(),
                    duration: duration.map(|d| Millis(d * 1000)),
                    cover: m["pic"].as_str().and_then(crate::clean_https_url),
                    accent: None,
                    views: m["stat"]["view"].as_u64(),
                    danmaku: m["stat"]["danmaku"].as_u64(),
                    up_avatar: m["owner"]["face"].as_str().and_then(crate::clean_https_url),
                    up_mid: m["owner"]["mid"].as_u64(),
                    tname: m["tname"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .map(|s| s.to_string()),
                    typeid: None,
                    pages: None,
                })
            })
            .collect())
    }

    /// 加入稍后再看。
    pub async fn watch_later_add(&self, aid: u64) -> Result<(), BiliError> {
        let csrf = self
            .csrf()
            .ok_or_else(|| BiliError::NeedsLogin("没有 bili_jct".into()))?;
        self.post_form(
            &format!("{API}/x/v2/history/toview/add"),
            vec![("aid", aid.to_string()), ("csrf", csrf)],
        )
        .await?;
        Ok(())
    }

    /// 从稍后再看移除。
    pub async fn watch_later_remove(&self, aid: u64) -> Result<(), BiliError> {
        let csrf = self
            .csrf()
            .ok_or_else(|| BiliError::NeedsLogin("没有 bili_jct".into()))?;
        self.post_form(
            &format!("{API}/x/v2/history/toview/del"),
            vec![("aid", aid.to_string()), ("csrf", csrf)],
        )
        .await?;
        Ok(())
    }

    /// 关注或取关一个 UP 主。`act` 1 关注、2 取关。
    pub async fn follow(&self, mid: u64, on: bool) -> Result<(), BiliError> {
        let csrf = self
            .csrf()
            .ok_or_else(|| BiliError::NeedsLogin("没有 bili_jct".into()))?;
        let body = vec![
            ("fid", mid.to_string()),
            ("act", if on { "1" } else { "2" }.to_string()),
            ("re_src", "11".to_string()),
            ("csrf", csrf),
        ];
        self.post_form(&format!("{API}/x/relation/modify"), body)
            .await?;
        Ok(())
    }

    /// 当前账号有没有关注这个 UP 主。
    ///
    /// `attribute` 是个位掩码：2 表示已关注，6 表示互相关注。所以判断用与运算，
    /// 不能写成 `attribute == 2`，互关的情况下会误报成没关注。
    pub async fn is_following(&self, mid: u64) -> Result<bool, BiliError> {
        let value = self
            .get_json_relation(
                &self.endpoint(API, &format!("/x/relation?fid={mid}")),
                std::time::Duration::from_millis(400),
            )
            .await?;
        let attribute = value["data"]["attribute"].as_u64().unwrap_or(0);
        Ok(attribute & 2 == 2)
    }

    /// 批量查关注状态，返回顺序和入参一致。
    ///
    /// 没关注的 mid 直接不出现在 `data` 里，所以缺项按未关注处理；按 40 个一批分片避免 URL/接口超限。
    pub async fn relation_followed_many(
        &self,
        mids: &[u64],
    ) -> Result<Vec<(u64, bool)>, BiliError> {
        if mids.is_empty() {
            return Ok(Vec::new());
        }
        let mut out = Vec::with_capacity(mids.len());
        for chunk in mids.chunks(40) {
            let fids = chunk
                .iter()
                .map(u64::to_string)
                .collect::<Vec<_>>()
                .join(",");
            let value = self
                .get_json_relation(
                    &self.endpoint(API, &format!("/x/relation/relations?fids={fids}")),
                    std::time::Duration::from_millis(400),
                )
                .await?;
            let data = &value["data"];
            for &mid in chunk {
                let attribute = data[mid.to_string().as_str()]["attribute"]
                    .as_u64()
                    .unwrap_or(0);
                out.push((mid, attribute & 2 == 2));
            }
        }
        Ok(out)
    }

    /// 投币。`count` 是 1 或 2（B 站上限两枚）；`also_like` 为真时同时点赞，一键三连就是这么来的。
    pub async fn add_coin(&self, aid: u64, count: u8, also_like: bool) -> Result<(), BiliError> {
        let csrf = self
            .csrf()
            .ok_or_else(|| BiliError::NeedsLogin("没有 bili_jct".into()))?;
        let body = vec![
            ("aid", aid.to_string()),
            ("multiply", count.clamp(1, 2).to_string()),
            ("select_like", if also_like { "1" } else { "0" }.to_string()),
            ("csrf", csrf),
        ];
        self.post_form(&format!("{API}/x/web-interface/coin/add"), body)
            .await?;
        Ok(())
    }

    /// 找收藏夹，没有就建一个。返回 media_id。
    pub async fn ensure_fav_folder(&self, name: &str) -> Result<i64, BiliError> {
        if let Some(folder) = self
            .fav_folders(true)
            .await?
            .into_iter()
            .find(|folder| folder.title == name)
        {
            return Ok(folder.id);
        }

        let csrf = self
            .csrf()
            .ok_or_else(|| BiliError::NeedsLogin("没有 bili_jct".into()))?;
        let created = self
            .post_form(
                &self.endpoint(API, "/x/v3/fav/folder/add"),
                vec![
                    ("title", name.to_string()),
                    ("privacy", "0".to_string()),
                    ("csrf", csrf),
                ],
            )
            .await?;
        created["data"]["id"]
            .as_i64()
            .ok_or_else(|| BiliError::Parse("建收藏夹没有返回 id".into()))
    }

    /// 收藏或取消收藏一条视频。
    pub async fn set_favorite(
        &self,
        aid: u64,
        folder_id: i64,
        on: bool,
    ) -> Result<(), BiliError> {
        let csrf = self
            .csrf()
            .ok_or_else(|| BiliError::NeedsLogin("没有 bili_jct".into()))?;
        self.post_form(
            &self.endpoint(API, "/x/v3/fav/resource/deal"),
            vec![
                ("rid", aid.to_string()),
                ("type", "2".to_string()),
                (
                    "add_media_ids",
                    if on {
                        folder_id.to_string()
                    } else {
                        String::new()
                    },
                ),
                (
                    "del_media_ids",
                    if on {
                        String::new()
                    } else {
                        folder_id.to_string()
                    },
                ),
                ("csrf", csrf),
            ],
        )
        .await?;
        Ok(())
    }
}
