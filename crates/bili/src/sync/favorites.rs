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
        let mid = self.require_mid().await?;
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
        let mut v = self
            .get_json(
                &self.endpoint(
                    API,
                    &format!(
                        "/x/v3/fav/resource/list?media_id={folder_id}&ps={ps}&pn={}&platform=web",
                        page.max(1)
                    ),
                ),
                min_interval,
            )
            .await?;
        let data = v
            .get_mut("data")
            .and_then(serde_json::Value::as_object_mut)
            .ok_or_else(|| BiliError::Parse("收藏夹缺少分页状态".into()))?;
        let has_more = data
            .get("has_more")
            .and_then(serde_json::Value::as_bool)
            .ok_or_else(|| BiliError::Parse("收藏夹缺少分页状态".into()))?;
        let medias = match data.get_mut("medias") {
            Some(serde_json::Value::Array(items)) => std::mem::take(items),
            Some(serde_json::Value::Null) if !has_more => Vec::new(),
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
                    duration: duration.map(|d| Millis(d.saturating_mul(1000))),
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
                &self.endpoint(API, "/x/v2/history/toview"),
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
                &self.endpoint(API, "/x/v2/history/toview"),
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
                    duration: duration.map(|d| Millis(d.saturating_mul(1000))),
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

        let mid = self.require_mid().await?;
        let v = self
            .get_json(
                &self.endpoint(API, &format!("/x/space/like/video?vmid={mid}&pn=1&ps=50")),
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
                    duration: duration.map(|d| Millis(d.saturating_mul(1000))),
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
            &self.endpoint(API, "/x/v2/history/toview/add"),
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
            &self.endpoint(API, "/x/v2/history/toview/del"),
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
        self.post_form(&self.endpoint(API, "/x/relation/modify"), body)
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
    /// 没关注的 mid 直接不出现在 `data` 里，所以缺项按未关注处理；按 40 个一批分片并发发起（仍经 relation_gate 限速）避免串行等待 RTT。
    pub async fn relation_followed_many(
        &self,
        mids: &[u64],
    ) -> Result<Vec<(u64, bool)>, BiliError> {
        if mids.is_empty() {
            return Ok(Vec::new());
        }
        let mut urls = Vec::with_capacity(mids.len().div_ceil(40));
        let mut buf = [0u8; 20];
        for chunk in mids.chunks(40) {
            let mut path = String::with_capacity("/x/relation/relations?fids=".len() + chunk.len() * 12);
            path.push_str("/x/relation/relations?fids=");
            for (idx, &mid) in chunk.iter().enumerate() {
                if idx > 0 {
                    path.push(',');
                }
                path.push_str(fmt_u64(mid, &mut buf));
            }
            urls.push(self.endpoint(API, &path));
        }
        let interval = std::time::Duration::from_millis(400);
        let values = try_join_all(
            urls.iter()
                .map(|url| self.get_json_relation(url, interval))
                .collect(),
        )
        .await?;
        let mut out = Vec::with_capacity(mids.len());
        for (chunk, value) in mids.chunks(40).zip(values) {
            let data = &value["data"];
            for &mid in chunk {
                let attribute = data
                    .get(fmt_u64(mid, &mut buf))
                    .and_then(|entry| entry.get("attribute"))
                    .and_then(serde_json::Value::as_u64)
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
        self.post_form(&self.endpoint(API, "/x/web-interface/coin/add"), body)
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

fn fmt_u64(mut n: u64, buf: &mut [u8; 20]) -> &str {
    let mut i = buf.len();
    loop {
        i -= 1;
        buf[i] = b'0' + (n % 10) as u8;
        n /= 10;
        if n == 0 {
            break;
        }
    }
    std::str::from_utf8(&buf[i..]).unwrap_or("")
}

async fn try_join_all<F, T, E>(futures: Vec<F>) -> Result<Vec<T>, E>
where
    F: std::future::Future<Output = Result<T, E>>,
{
    use std::task::Poll;

    let mut futs: Vec<_> = futures.into_iter().map(Box::pin).collect();
    let mut slots: Vec<Option<T>> = (0..futs.len()).map(|_| None).collect();
    let mut remaining = futs.len();
    std::future::poll_fn(|cx| {
        for (fut, slot) in futs.iter_mut().zip(slots.iter_mut()) {
            if slot.is_some() {
                continue;
            }
            match fut.as_mut().poll(cx) {
                Poll::Ready(Ok(val)) => {
                    *slot = Some(val);
                    remaining -= 1;
                }
                Poll::Ready(Err(err)) => return Poll::Ready(Err(err)),
                Poll::Pending => {}
            }
        }
        if remaining == 0 {
            Poll::Ready(Ok(slots
                .iter_mut()
                .filter_map(Option::take)
                .collect()))
        } else {
            Poll::Pending
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use crate::client::http_tests::local_client;

    #[tokio::test]
    async fn liked_videos_在启动未完成_nav_刷新时会自动补拉_mid() {
        let paths = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen = paths.clone();
        let client = local_client(move |path, _, _| {
            seen.lock().unwrap().push(path.to_owned());
            match path {
                "/x/frontend/finger/spi" => (200, vec![], r#"{"code":0,"data":{"b_3":"g"}}"#.into()),
                "/x/web-interface/nav" => (
                    200,
                    vec![],
                    r#"{"code":0,"data":{"isLogin":true,"mid":42,"uname":"测试","wbi_img":{"img_url":"https://i0.hdslb.com/a.png","sub_url":"https://i0.hdslb.com/b.png"}}}"#
                        .into(),
                ),
                "/x/space/like/video?vmid=42&pn=1&ps=50" => (
                    200,
                    vec![],
                    r#"{"code":0,"data":{"list":[{"bvid":"BV1xx411c7mD","title":"晴天","duration":260,"pic":"//i0.hdslb.com/c.jpg","owner":{"name":"周杰伦","mid":7}}]}}"#
                        .into(),
                ),
                other => panic!("unexpected path: {other}"),
            }
        })
        .await;
        let tracks = client.liked_videos().await.expect("应通过 refresh_nav 补齐 mid");
        assert_eq!(tracks.len(), 1);
        assert_eq!(tracks[0].key.as_opaque(), "BV1xx411c7mD");
        assert!(paths.lock().unwrap().iter().any(|p| p == "/x/web-interface/nav"));
    }

    #[tokio::test]
    async fn fav_tracks_会过滤失效稿件并保留分页状态() {
        let client = local_client(|path, _, _| match path {
            "/x/frontend/finger/spi" => (200, vec![], r#"{"code":0,"data":{"b_3":"g"}}"#.into()),
            "/x/v3/fav/resource/list?media_id=99&ps=40&pn=1&platform=web" => (
                200,
                vec![],
                r#"{"code":0,"data":{"has_more":true,"medias":[
                    {"bvid":"BV1valid00001","title":"有效稿","attr":0,"duration":120,"upper":{"name":"UP1","mid":1}},
                    {"bvid":"BV1gone000002","title":"已失效视频","attr":9,"duration":120,"upper":{"name":"UP2","mid":2}}
                ]}}"#
                    .into(),
            ),
            other => panic!("unexpected path: {other}"),
        })
        .await;
        let page = client.fav_tracks(99, 1).await.expect("fav_tracks");
        assert!(page.has_more);
        assert_eq!(page.tracks.len(), 1);
        assert_eq!(page.tracks[0].key.as_opaque(), "BV1valid00001");
    }

    #[tokio::test]
    async fn relation_followed_many_按_40_条分批并识别互关位掩码() {
        let requests = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen = requests.clone();
        let client = local_client(move |path, _, _| {
            seen.lock().unwrap().push(path.to_owned());
            if path == "/x/frontend/finger/spi" {
                return (200, vec![], r#"{"code":0,"data":{"b_3":"g"}}"#.into());
            }
            if path.starts_with("/x/relation/relations?fids=") {
                return (
                    200,
                    vec![],
                    r#"{"code":0,"data":{"1":{"attribute":2},"2":{"attribute":6},"3":{"attribute":0},"45":{"attribute":2}}}"#
                        .into(),
                );
            }
            panic!("unexpected path: {path}");
        })
        .await;
        let mids: Vec<u64> = (1..=45).collect();
        let followed = client.relation_followed_many(&mids).await.expect("batch relation");
        let relation_calls = requests
            .lock()
            .unwrap()
            .iter()
            .filter(|p| p.starts_with("/x/relation/relations?fids="))
            .count();
        assert_eq!(relation_calls, 2, "45 个 mid 应拆成 2 批请求");
        assert_eq!(followed.len(), 45);
        assert!(followed.contains(&(1, true)));
        assert!(followed.contains(&(2, true)), "attribute 6（互关）应被视为已关注");
        assert!(followed.contains(&(3, false)));
        assert!(followed.contains(&(45, true)));
    }

    #[tokio::test]
    async fn watch_later_解析稿件列表并透传未登录错误() {
        use crate::error::BiliError;

        let ok_client = local_client(|path, _, _| match path {
            "/x/frontend/finger/spi" => (200, vec![], r#"{"code":0,"data":{"b_3":"g"}}"#.into()),
            "/x/v2/history/toview" => (
                200,
                vec![],
                r#"{"code":0,"data":{"list":[{"aid":101},{"title":"缺少aid"},{"aid":202}]}}"#.into(),
            ),
            other => panic!("unexpected path: {other}"),
        })
        .await;
        assert_eq!(ok_client.watch_later().await.unwrap(), vec![101, 202]);

        let err_client = local_client(|path, _, _| match path {
            "/x/frontend/finger/spi" => (200, vec![], r#"{"code":0,"data":{"b_3":"g"}}"#.into()),
            "/x/v2/history/toview" => (200, vec![], r#"{"code":-101,"message":"账号未登录"}"#.into()),
            other => panic!("unexpected path: {other}"),
        })
        .await;
        match err_client.watch_later().await.unwrap_err() {
            BiliError::NeedsLogin(message) => assert_eq!(message, "账号未登录"),
            other => panic!("unexpected error: {other:?}"),
        }
    }
}
