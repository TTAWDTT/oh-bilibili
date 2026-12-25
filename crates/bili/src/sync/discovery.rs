//! 发现页、热门榜单、空间名片、关注列表与用户搜索。

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::client::{Client, API};
use crate::error::BiliError;

/// 关注列表每页条数。接口上限 50，超过也只回 50。
pub const FOLLOW_PAGE_SIZE: u32 = 50;
/// 空间投稿每页条数。与网页端 `x/space/wbi/arc/search` 保持一致（传 50 易被风控拦截）。
pub const SPACE_VIDEOS_PAGE_SIZE: u32 = 30;
const SPACE_WEB_LOCATION: &str = "1550101";
const DM_IMG_STR: &str = "V2ViR0wgMS4wIChPcGVuR0wgRVMgMi4wIENocm9taXVtKQ";
const DM_COVER_IMG_STR: &str =
    "QU5HTEUgKEFwcGxlLCBBTkdMRSBNZXRhbCBSZW5kZXJlcjogQXBwbGUgTTEsIFVuc3BlY2lmaWVkIFZlcnNpb24pR29vZ2xlIEluYy4gKEFwcGxlKQ";
const DM_IMG_INTER: &str = r#"{"ds":[],"wh":[0,0,0],"of":[0,0,0]}"#;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiscoveryRegion {
    pub rid: u32,
    pub name: String,
}

/// 搜索出来的 UP 主。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserHit {
    pub mid: u64,
    pub name: String,
    pub face: Option<String>,
    pub fans: u64,
    pub videos: u64,
    pub sign: String,
    pub level: u8,
    /// 认证：None 未认证（接口会给 127），Some(0) 个人，Some(1) 机构。
    pub official: Option<i8>,
    /// 认证说明，挂在勾的 tooltip 上。
    pub verify: String,
    /// 正在直播：搜索结果的 is_live。
    pub live: bool,
}

/// UP 主名片。
#[derive(Debug, Clone, Serialize)]
pub struct AuthorCard {
    pub banner_small: Option<String>,
    pub dress: crate::space_identity::AuthorDress,
    pub following_count: Option<u64>,
    pub banner: Option<String>,
    pub name: String,
    pub face: String,
    pub fans: Option<u64>,
    pub sign: String,
    pub official: Option<String>,
    /// 认证类型：0 个人、1 机构；None 未认证。徽章颜色靠它区分。
    pub official_type: Option<i8>,
    /// 用户等级 0..6。就在 card 接口里，不用另调 acc/info（那条会被限流成 -799）。
    pub level: u8,
    /// 大会员（`card.vip.vipStatus == 1`）。
    pub vip: bool,
    /// 投稿总数。
    pub videos: Option<u64>,
    /// 累计获赞。
    pub likes: Option<u64>,
}

/// 每周必看的一期。
#[derive(Debug, Clone, serde::Serialize)]
pub struct WeeklyIssue {
    pub number: u32,
    pub subject: String,
    pub name: String,
    pub cover: Option<String>,
}

/// 一期点开之后的片单。
#[derive(Debug, Clone, serde::Serialize)]
pub struct WeeklyIssuePage {
    pub subject: String,
    pub label: String,
    pub cover: Option<String>,
    pub tracks: Vec<bilimusic_model::Track>,
    /// 每条 B 站自己写的一句话推荐语（`rcmd_reason`），按 bvid 对齐到 `tracks`。
    pub notes: HashMap<String, String>,
}

/// 我关注的一个 UP 主。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Followed {
    pub mid: u64,
    pub name: String,
    pub face: Option<String>,
    pub sign: String,
    /// B 站认证：None 未认证，Some(0) 个人认证，Some(1) 机构认证。
    #[serde(default)]
    pub official: Option<i8>,
    /// 大会员（`vip.vipStatus == 1`）。
    #[serde(default)]
    pub vip: bool,
    /// 互相关注（`attribute` 的第 3 位）。
    #[serde(default)]
    pub mutual: bool,
    /// 特别关注。
    #[serde(default)]
    pub special: bool,
}

/// 入站必刷的一条：视频本身加上 B 站给它的推荐语。
#[derive(Debug, Clone)]
pub struct PreciousItem {
    pub track: bilimusic_model::Track,
    pub note: String,
}

impl Client {
    /// UP 主名片：粉丝数、签名、头像、认证。
    ///
    /// 走的是老接口 `x/web-interface/card`，它不要求登录也不要求 wbi；
    /// `space/wbi/acc/info` 那条会被限流成 -799，用它拿不到。
    pub async fn author_card(&self, mid: u64) -> Result<AuthorCard, BiliError> {
        let v = self
            .get_json_allowing_guest(
                &self.endpoint(API, &format!("/x/web-interface/card?mid={mid}&photo=1")),
                std::time::Duration::from_millis(600),
            )
            .await
            .map_err(classify_space_error)?;
        let card = &v["data"]["card"];
        Ok(AuthorCard {
            banner: crate::space_identity::image(&v["data"]["space"]["l_img"]),
            banner_small: crate::space_identity::image(&v["data"]["space"]["s_img"]),
            dress: crate::space_identity::AuthorDress::from_card(card),
            following_count: card["attention"].as_u64(),
            name: card["name"].as_str().unwrap_or_default().to_string(),
            face: card["face"]
                .as_str()
                .and_then(crate::clean_https_url)
                .unwrap_or_default(),
            fans: v["data"]["follower"].as_u64(),
            sign: card["sign"].as_str().unwrap_or_default().to_string(),
            official: card["Official"]["title"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(|s| s.to_string()),
            official_type: card["Official"]["type"]
                .as_i64()
                .filter(|t| (0..=1).contains(t))
                .map(|t| t as i8),
            // 等级就在 card 里，不需要另调 acc/info（那条会被限流成 -799）。
            level: card["level_info"]["current_level"].as_u64().unwrap_or(0) as u8,
            vip: card["vip"]["vipStatus"].as_u64() == Some(1),
            videos: v["data"]["archive_count"].as_u64(),
            likes: v["data"]["like_num"].as_u64(),
        })
    }

    /// UP 主的投稿列表。
    ///
    /// 走 `space/wbi/arc/search`，**必须 WBI 签名**：不签名会返回 `-403 访问权限不足`，
    /// 而不走 wbi 的老接口 `space/arc/search` 会一直 `-799` 限流。
    /// 排序：`pubdate` 最新、`click` 最多播放、`stow` 最多收藏，和空间页那排一致。
    pub async fn space_videos(
        &self,
        mid: u64,
        page: u32,
        order: &str,
        keyword: &str,
    ) -> Result<(Vec<bilimusic_model::Track>, u32), BiliError> {
        use bilimusic_model::{Millis, Track, TrackKey};

        let v = self
            .signed_get(
                &self.endpoint(API, "/x/space/wbi/arc/search"),
                space_video_params(mid, page, order, keyword),
                std::time::Duration::from_millis(400),
            )
            .await
            .map_err(classify_space_error)?;
        let total = v["data"]["page"]["count"].as_u64().unwrap_or(0) as u32;
        let list = v["data"]["list"]["vlist"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(|m| {
                        let bvid = m["bvid"].as_str().filter(|s| !s.is_empty())?;
                        Some(Track {
                            key: TrackKey::from_provider(bvid),
                            title: m["title"].as_str().unwrap_or("").to_string(),
                            artist: m["author"].as_str().unwrap_or("").to_string(),
                            duration: m["length"]
                                .as_str()
                                .and_then(crate::parse_duration_ms)
                                .map(Millis),
                            cover: m["pic"].as_str().and_then(crate::clean_https_url),
                            accent: None,
                            views: m["play"].as_u64(),
                            danmaku: m["video_review"].as_u64(),
                            up_avatar: m["owner"]["face"].as_str().and_then(crate::clean_https_url),
                            up_mid: Some(mid),
                            tname: None,
                            typeid: None,
                            pages: None,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok((list, total))
    }

    /// UP 主的粉丝与关注数。老接口，不需要签名。
    pub async fn space_stat(&self, mid: u64) -> Result<(u64, u64), BiliError> {
        let v = self
            .get_json_relation(
                &self.endpoint(API, &format!("/x/relation/stat?vmid={mid}")),
                std::time::Duration::from_millis(300),
            )
            .await?;
        Ok((
            v["data"]["follower"].as_u64().unwrap_or(0),
            v["data"]["following"].as_u64().unwrap_or(0),
        ))
    }

    /// 我关注的人。分页取，一页最多 50 个。
    pub async fn following(&self, page: u32) -> Result<(Vec<Followed>, u32), BiliError> {
        let mid = self.require_mid().await?;
        let v = self
            .get_json(
                // 实测这个接口最多给到 ps=50（传 100 也只回 50），
                // 一次取满 50 条能把翻页请求数砍掉一半多。
                &self.endpoint(
                    API,
                    &format!(
                        "/x/relation/followings?vmid={mid}&pn={}&ps={FOLLOW_PAGE_SIZE}&order=desc",
                        page.max(1)
                    ),
                ),
                std::time::Duration::from_millis(400),
            )
            .await?;
        let total = v["data"]["total"].as_u64().unwrap_or(0) as u32;
        let list = v["data"]["list"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(|u| {
                        Some(Followed {
                            mid: u["mid"].as_u64()?,
                            name: u["uname"].as_str().unwrap_or("").to_string(),
                            face: u["face"].as_str().and_then(crate::clean_https_url),
                            sign: u["sign"].as_str().unwrap_or("").trim().to_string(),
                            official: u["official_verify"]["type"]
                                .as_i64()
                                .filter(|t| (0..=1).contains(t))
                                .map(|t| t as i8),
                            vip: u["vip"]["vipStatus"].as_u64() == Some(1),
                            mutual: u["attribute"].as_u64().map_or(false, |a| a & 4 != 0),
                            special: u["special"].as_u64() == Some(1),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok((list, total))
    }

    /// 搜 UP 主。和视频搜索同一个端点，只换 search_type。
    pub async fn search_users(&self, keyword: &str, page: u32) -> Result<Vec<UserHit>, BiliError> {
        let v = self
            .signed_get(
                &self.endpoint(API, "/x/web-interface/wbi/search/type"),
                vec![
                    ("search_type", "bili_user".to_string()),
                    ("keyword", keyword.to_string()),
                    ("page", page.max(1).to_string()),
                    ("page_size", "20".to_string()),
                ],
                // 搜索接口按窗口限请求数，和 search_q 走同一个间隔
                std::time::Duration::from_millis(400),
            )
            .await?;
        let Some(list) = v["data"]["result"].as_array() else {
            return Ok(Vec::new());
        };
        Ok(list
            .iter()
            .filter_map(|m| {
                let mid = m["mid"].as_u64()?;
                let face = m["upic"].as_str().and_then(crate::clean_https_url);
                Some(UserHit {
                    mid,
                    name: m["uname"].as_str().unwrap_or_default().to_string(),
                    face,
                    fans: m["fans"].as_u64().unwrap_or(0),
                    videos: m["videos"].as_u64().unwrap_or(0),
                    sign: m["usign"].as_str().unwrap_or_default().trim().to_string(),
                    level: m["level"].as_u64().unwrap_or(0) as u8,
                    official: m["official_verify"]["type"]
                        .as_i64()
                        .filter(|t| (0..=1).contains(t))
                        .map(|t| t as i8),
                    verify: m["official_verify"]["desc"]
                        .as_str()
                        .unwrap_or_default()
                        .trim()
                        .to_string(),
                    live: m["is_live"].as_u64() == Some(1),
                })
            })
            .collect())
    }

    /// 排行榜。公开接口，一次返回 100 条；rid=0 是全站。
    pub async fn ranking(&self, rid: u32) -> Result<Vec<bilimusic_model::Track>, BiliError> {
        let v = self
            .get_json(
                &self.endpoint(
                    API,
                    &format!("/x/web-interface/ranking/v2?rid={rid}&type=all"),
                ),
                std::time::Duration::from_millis(400),
            )
            .await?;
        Ok(tracks_from_list(&v["data"]["list"]))
    }

    /// 分区最新投稿。发现页选中一个分区时读这一条，不把人带去排行榜。
    /// `data.archives` 的字段和排行榜列表同形，复用同一份解析。
    pub async fn region_new(
        &self,
        rid: u32,
        page: u32,
    ) -> Result<Vec<bilimusic_model::Track>, BiliError> {
        let page = page.max(1);
        let v = self
            .get_json(
                &self.endpoint(
                    API,
                    &format!("/x/web-interface/newlist?rid={rid}&type=0&pn={page}&ps=20"),
                ),
                std::time::Duration::from_millis(400),
            )
            .await?;
        Ok(tracks_from_list(&v["data"]["archives"]))
    }

    pub async fn discovery_regions(&self) -> Result<Vec<DiscoveryRegion>, BiliError> {
        let value = self
            .get_json(
                &self.endpoint(
                    API,
                    "/x/kv-frontend/namespace/data?appKey=333.1339&nscode=10",
                ),
                std::time::Duration::from_millis(400),
            )
            .await?;
        discovery_regions_from(&value["data"]["data"])
    }

    pub async fn discovery_region_feed(
        &self,
        rid: u32,
        page: u32,
    ) -> Result<Vec<bilimusic_model::Track>, BiliError> {
        let page = page.max(1);
        let result = self
            .get_json(
                &self.endpoint(
                    API,
                    &format!("/x/web-interface/region/feed/rcmd?from_region={rid}&display_id={page}&request_cnt=15&device=web&plat=30"),
                ),
                std::time::Duration::from_millis(400),
            )
            .await;
        match result {
            Ok(value) => Ok(tracks_from_list(&value["data"]["archives"])),
            // 官网把 62013 用作推荐翻完，也可能出现在暂无内容的分区首页。
            Err(BiliError::Api { code: 62013, .. }) => Ok(Vec::new()),
            Err(error) => Err(error),
        }
    }

    /// 综合热门（B 站 popular/all）。一次 50 条，`no_more` 为 true 表示翻到底了。
    ///
    /// 每条还带一个 `rcmd_reason.content`，B 站把它印在标题下面当橙色小标签
    /// （「百万播放」「7万点赞」「人气飙升」），大部分条目是空串。
    pub async fn popular(
        &self,
        page: u32,
    ) -> Result<(Vec<bilimusic_model::Track>, bool, HashMap<String, String>), BiliError> {
        let page = page.max(1);
        let v = self
            .get_json(
                &self.endpoint(API, &format!("/x/web-interface/popular?pn={page}&ps=50")),
                std::time::Duration::from_millis(400),
            )
            .await?;
        let no_more = v["data"]["no_more"].as_bool().unwrap_or(false);
        Ok((
            tracks_from_list(&v["data"]["list"]),
            no_more,
            popular_notes(&v["data"]["list"]),
        ))
    }

    /// 每周必看的一期列表。
    pub async fn weekly_issues(&self) -> Result<Vec<WeeklyIssue>, BiliError> {
        let v = self
            .get_json(
                &self.endpoint(API, "/x/web-interface/popular/series/list"),
                std::time::Duration::from_millis(400),
            )
            .await?;
        Ok(v["data"]["list"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(|m| {
                        Some(WeeklyIssue {
                            number: m["number"].as_u64()? as u32,
                            subject: m["subject"].as_str().unwrap_or_default().to_string(),
                            name: m["name"].as_str().unwrap_or_default().to_string(),
                            cover: None,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default())
    }

    /// 某一期的片单。
    pub async fn weekly_issue(&self, number: u32) -> Result<WeeklyIssuePage, BiliError> {
        let v = self.weekly_issue_raw(number).await?;
        // 这一期自己的标题、期号封面都在 `config` 里，`data` 顶层只有 config / list / reminder。
        let config = &v["data"]["config"];
        Ok(WeeklyIssuePage {
            subject: config["subject"].as_str().unwrap_or_default().to_string(),
            label: config["label"].as_str().unwrap_or_default().to_string(),
            cover: config["cover"].as_str().and_then(crate::clean_https_url),
            tracks: tracks_from_list(&v["data"]["list"]),
            notes: weekly_notes(&v["data"]["list"]),
        })
    }

    /// 单期原始响应。解析放在 [`Self::weekly_issue`]，这里只负责签名取数。
    pub async fn weekly_issue_raw(&self, number: u32) -> Result<serde_json::Value, BiliError> {
        self.signed_get(
            &self.endpoint(API, "/x/web-interface/popular/series/one"),
            vec![
                ("number", number.to_string()),
                ("web_location", "333.976".to_string()),
            ],
            std::time::Duration::from_millis(400),
        )
        .await
    }

    /// 入站必刷：B 站给新用户的首屏片单。
    ///
    /// 传 `page_size` 没用，一次就把全部条目给回来。每条附一句 `achievement`，
    /// 是 B 站自己写的推荐语，不是我们编的说明。
    pub async fn precious(&self) -> Result<(String, String, Vec<PreciousItem>), BiliError> {
        let v = self
            .get_json(
                &self.endpoint(API, "/x/web-interface/popular/precious?page_size=20&page=1"),
                std::time::Duration::from_millis(400),
            )
            .await?;
        let data = &v["data"];
        let items = data["list"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(|m| {
                        Some(PreciousItem {
                            track: track_from_item(m)?,
                            note: m["achievement"].as_str().unwrap_or_default().to_string(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok((
            data["title"].as_str().unwrap_or_default().to_string(),
            data["explain"].as_str().unwrap_or_default().to_string(),
            items,
        ))
    }
}

fn space_video_params(
    mid: u64,
    page: u32,
    order: &str,
    keyword: &str,
) -> Vec<(&'static str, String)> {
    let order = match order {
        "click" | "stow" | "pubdate" => order,
        _ => "pubdate",
    };
    vec![
        ("mid", mid.to_string()),
        ("ps", SPACE_VIDEOS_PAGE_SIZE.to_string()),
        ("tid", "0".to_string()),
        ("pn", page.max(1).to_string()),
        ("keyword", keyword.to_owned()),
        ("order", order.to_string()),
        ("platform", "web".to_string()),
        ("web_location", SPACE_WEB_LOCATION.to_string()),
        ("order_avoided", "true".to_string()),
        ("dm_img_list", "[]".to_string()),
        ("dm_img_str", DM_IMG_STR.to_string()),
        ("dm_cover_img_str", DM_COVER_IMG_STR.to_string()),
        ("dm_img_inter", DM_IMG_INTER.to_string()),
    ]
}

fn classify_space_error(err: BiliError) -> BiliError {
    match err {
        BiliError::Api { code: -352, message } => BiliError::RateLimited {
            retry_after: std::time::Duration::from_secs(60),
            message: format!("触发 B 站风控校验（-352）：{message}"),
        },
        BiliError::Api { code: -412, message } => BiliError::RateLimited {
            retry_after: std::time::Duration::from_secs(60),
            message: format!("触发 B 站风控拦截（-412）：{message}"),
        },
        BiliError::Api { code: -799, message } => BiliError::RateLimited {
            retry_after: std::time::Duration::from_secs(10),
            message: format!("请求过于频繁（-799）：{message}"),
        },
        BiliError::Api { code: -403, message } => BiliError::Api {
            code: -403,
            message: if message.trim().is_empty() {
                "访问权限不足".into()
            } else {
                message
            },
        },
        BiliError::RateLimited {
            retry_after,
            message,
        } => {
            let lower = message.to_ascii_lowercase();
            let enriched = if message.contains("-352")
                || message.contains("-412")
                || message.contains("-799")
            {
                message
            } else if lower.contains("request was banned") {
                format!("触发 B 站风控拦截（-412）：{message}")
            } else if message.contains("冷却中") {
                format!("触发 B 站风控冷却：{message}")
            } else if message.contains("风控") {
                format!("触发 B 站风控校验（-352/-412）：{message}")
            } else {
                message
            };
            BiliError::RateLimited {
                retry_after,
                message: enriched,
            }
        }
        other => other,
    }
}

fn discovery_regions_from(data: &serde_json::Value) -> Result<Vec<DiscoveryRegion>, BiliError> {
    #[derive(Deserialize)]
    struct Channel {
        #[serde(rename = "channelId")]
        order: u32,
        tid: u32,
        name: String,
        url: String,
    }

    let entries = data
        .as_object()
        .ok_or_else(|| BiliError::Parse("缺少视频分区目录".into()))?;
    // channel_list 同时包含排序数组、番剧/电影等独立入口和普通投稿分区。
    let mut channels: Vec<Channel> = entries
        .iter()
        .filter(|(key, _)| key.starts_with("channel_list."))
        .filter_map(|(_, raw)| serde_json::from_str::<Channel>(raw.as_str()?).ok())
        .filter(|channel| {
            channel.tid > 0 && channel.url.contains("bilibili.com/c/") && !channel.name.is_empty()
        })
        .collect();
    if channels.is_empty() {
        return Err(BiliError::Parse("视频分区目录为空".into()));
    }
    channels.sort_by_key(|entry| entry.order);
    Ok(channels
        .into_iter()
        .map(|entry| DiscoveryRegion {
            rid: entry.tid,
            name: entry.name,
        })
        .collect())
}

/// `data.list` 里的一条视频卡片。排行榜、综合热门与入站必刷是同一个形状，共用这一份解析。
pub(crate) fn track_from_item(m: &serde_json::Value) -> Option<bilimusic_model::Track> {
    use bilimusic_model::{Millis, Track, TrackKey};

    let bvid = m["bvid"].as_str().filter(|s| !s.is_empty())?;
    let author = m.get("owner").or_else(|| m.get("author"));
    let duration = m["duration"].as_u64().filter(|d| *d > 0);
    Some(Track {
        key: TrackKey::from_provider(bvid),
        title: m["title"].as_str().unwrap_or_default().to_string(),
        artist: author
            .and_then(|a| a.get("name"))
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .to_string(),
        duration: duration.map(|d| Millis(d.saturating_mul(1000))),
        cover: m
            .get("pic")
            .or_else(|| m.get("cover"))
            .and_then(serde_json::Value::as_str)
            .and_then(crate::clean_https_url),
        accent: None,
        views: m["stat"]["view"].as_u64(),
        danmaku: m["stat"]["danmaku"].as_u64(),
        up_avatar: author
            .and_then(|a| a.get("face"))
            .and_then(serde_json::Value::as_str)
            .and_then(crate::clean_https_url),
        up_mid: author
            .and_then(|a| a.get("mid"))
            .and_then(serde_json::Value::as_u64),
        tname: m["tname"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string()),
        typeid: None,
        pages: m["videos"].as_u64().map(|n| n as u32),
    })
}

/// `data.list` 解析成曲目。没有 bvid 的条目跳过。
fn tracks_from_list(list: &serde_json::Value) -> Vec<bilimusic_model::Track> {
    let Some(list) = list.as_array() else {
        return Vec::new();
    };
    list.iter().filter_map(track_from_item).collect()
}

/// 热门条目的橙色小标签。`rcmd_reason` 在这里是对象（`{"content": "百万播放"}`），
/// 而每周必看那边是裸字符串，字段同名、形状不同，别共用解析。
fn popular_notes(list: &serde_json::Value) -> HashMap<String, String> {
    let Some(list) = list.as_array() else {
        return HashMap::new();
    };
    list.iter()
        .filter_map(|m| {
            let bvid = m["bvid"].as_str()?;
            let note = m["rcmd_reason"]["content"]
                .as_str()
                .filter(|s| !s.is_empty())?;
            Some((bvid.to_string(), note.to_string()))
        })
        .collect()
}

/// 单期片单每条的推荐语。字段名是 `rcmd_reason`，不是入站必刷那个 `achievement`；
/// 早期按 `achievement` 解析过，结果永远是空表（真实响应里它是 null）。
fn weekly_notes(list: &serde_json::Value) -> HashMap<String, String> {
    let Some(list) = list.as_array() else {
        return HashMap::new();
    };
    list.iter()
        .filter_map(|m| {
            let bvid = m["bvid"].as_str()?;
            let note = m["rcmd_reason"].as_str().filter(|s| !s.is_empty())?;
            Some((bvid.to_string(), note.to_string()))
        })
        .collect()
}

#[cfg(test)]
mod discovery_tests {
    use serde_json::json;

    /// 真实单期响应里推荐语在 `rcmd_reason`（2026-11 实测，第一条是「就在今天」）。
    /// `achievement` 是入站必刷的字段，在这里是 null，照它解析会永远是空表。
    #[test]
    fn 每周必看推荐语取_rcmd_reason() {
        let list = json!([
            { "bvid": "BV1TgWp6MEHJ", "rcmd_reason": "就在今天", "achievement": null },
            { "bvid": "BV1UB4v67Exr", "rcmd_reason": "", "achievement": "不该用这个" },
            { "bvid": "BV1vmWJ6LEmW" }
        ]);
        let notes = super::weekly_notes(&list);
        assert_eq!(
            notes.get("BV1TgWp6MEHJ").map(String::as_str),
            Some("就在今天")
        );
        assert!(!notes.contains_key("BV1UB4v67Exr"), "空推荐语不该入表");
        assert!(!notes.contains_key("BV1vmWJ6LEmW"), "没给推荐语就不该有这一项");
    }

    /// 同一个字段名在热门里是对象（`{"content": "百万播放"}`），在每周必看里是裸字符串。
    /// 两处共用一套解析的话，其中一边永远是空表。
    #[test]
    fn 热门标签取_rcmd_reason_content() {
        let list = json!([
            { "bvid": "BV1gCWC6KEtf", "rcmd_reason": { "content": "百万播放", "corner_mark": 0 } },
            { "bvid": "BV1xx411c7mD", "rcmd_reason": { "content": "", "corner_mark": 0 } },
            { "bvid": "BV1yy411c7mE" }
        ]);
        let notes = super::popular_notes(&list);
        assert_eq!(
            notes.get("BV1gCWC6KEtf").map(String::as_str),
            Some("百万播放")
        );
        assert!(!notes.contains_key("BV1xx411c7mD"), "空标签不该入表");
        assert!(
            !notes.contains_key("BV1yy411c7mE"),
            "没有 rcmd_reason 就不该有这一项"
        );
    }

    #[test]
    fn 空间投稿参数包含网页风控字段与合法排序() {
        let params = super::space_video_params(946974, 0, "invalid", "绝区零");
        let map: std::collections::HashMap<&str, &str> =
            params.iter().map(|(k, v)| (*k, v.as_str())).collect();
        assert_eq!(map.get("mid"), Some(&"946974"));
        assert_eq!(map.get("ps"), Some(&"30"));
        assert_eq!(map.get("pn"), Some(&"1"));
        assert_eq!(map.get("tid"), Some(&"0"));
        assert_eq!(map.get("order"), Some(&"pubdate"));
        assert_eq!(map.get("keyword"), Some(&"绝区零"));
        assert_eq!(map.get("platform"), Some(&"web"));
        assert_eq!(map.get("web_location"), Some(&"1550101"));
        assert_eq!(map.get("order_avoided"), Some(&"true"));
        assert_eq!(map.get("dm_img_list"), Some(&"[]"));
        assert!(map.get("dm_img_str").is_some_and(|s| !s.is_empty()));
        assert!(map.get("dm_cover_img_str").is_some_and(|s| !s.is_empty()));
        assert!(map.get("dm_img_inter").is_some_and(|s| s.starts_with('{')));

        let click = super::space_video_params(1, 2, "click", "");
        assert!(click.iter().any(|(k, v)| *k == "order" && v == "click"));
        assert!(click.iter().any(|(k, v)| *k == "pn" && v == "2"));
    }

    #[test]
    fn 空间错误分类保留错误码并区分限流与登录() {
        use crate::error::BiliError;
        use std::time::Duration;

        match super::classify_space_error(BiliError::Api {
            code: -352,
            message: "风控校验失败".into(),
        }) {
            BiliError::RateLimited { message, .. } => {
                assert!(message.contains("-352"), "{message}");
            }
            other => panic!("期望 RateLimited，实际：{other:?}"),
        }
        match super::classify_space_error(BiliError::RateLimited {
            retry_after: Duration::from_secs(60),
            message: "request was banned".into(),
        }) {
            BiliError::RateLimited { message, .. } => {
                assert!(message.contains("-412"), "{message}");
                assert!(message.contains("request was banned"), "{message}");
            }
            other => panic!("期望 RateLimited，实际：{other:?}"),
        }
        match super::classify_space_error(BiliError::Api {
            code: -799,
            message: "请求过于频繁".into(),
        }) {
            BiliError::RateLimited {
                retry_after,
                message,
            } => {
                assert_eq!(retry_after, Duration::from_secs(10));
                assert!(message.contains("-799"), "{message}");
            }
            other => panic!("期望 RateLimited，实际：{other:?}"),
        }
        match super::classify_space_error(BiliError::Api {
            code: -403,
            message: String::new(),
        }) {
            BiliError::Api { code: -403, message } => {
                assert_eq!(message, "访问权限不足");
            }
            other => panic!("期望 Api(-403)，实际：{other:?}"),
        }
        assert!(matches!(
            super::classify_space_error(BiliError::NeedsLogin("未登录".into())),
            BiliError::NeedsLogin(_)
        ));
        assert!(matches!(
            super::classify_space_error(BiliError::Network("timeout".into())),
            BiliError::Network(_)
        ));
    }

    #[tokio::test]
    async fn 空间投稿请求带齐参数并保留错误码() {
        use crate::client::http_tests::local_client;
        use crate::error::BiliError;
        use std::sync::{Arc, Mutex};

        let seen = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen_req = seen.clone();
        let client = local_client(move |path, _, _| {
            seen_req.lock().unwrap().push(path.to_owned());
            let body = if path.starts_with("/x/frontend/finger/spi") {
                r#"{"code":0,"data":{"b_3":"guest-3","b_4":"guest-4"}}"#
            } else if path.starts_with("/x/web-interface/nav") {
                r#"{"code":-101,"data":{"wbi_img":{"img_url":"https://img.invalid/7cd084941338484aae1ad9425b84077c.png","sub_url":"https://img.invalid/4932caff0ff746eab6f01bf08b70ac45.png"}}}"#
            } else if path.starts_with("/x/space/wbi/arc/search?") && path.contains("mid=101") {
                return (
                    412,
                    vec![],
                    r#"{"code":-412,"message":"request was banned","ttl":1}"#.into(),
                );
            } else if path.starts_with("/x/space/wbi/arc/search?") && path.contains("mid=102") {
                r#"{"code":-799,"message":"请求过于频繁"}"#
            } else if path.starts_with("/x/space/wbi/arc/search?") {
                r#"{"code":0,"data":{"page":{"count":1},"list":{"vlist":[{"bvid":"BV1test123456","title":"测试投稿","author":"绝区零","length":"03:20","pic":"//i0.hdslb.com/bfs/archive/a.jpg","play":123,"video_review":4}]}}}"#
            } else if path.starts_with("/x/web-interface/card?") {
                r#"{"code":0,"data":{"card":{"name":"绝区零","face":"http://i0.hdslb.com/bfs/face/zzz.jpg","sign":"官方","level_info":{"current_level":6},"vip":{"vipStatus":0}},"follower":1000,"archive_count":1,"like_num":50}}"#
            } else {
                panic!("意外请求：{path}");
            };
            (200, vec![], body.into())
        })
        .await;

        let card = client.author_card(946974).await.expect("名片");
        assert_eq!(card.face, "https://i0.hdslb.com/bfs/face/zzz.jpg");

        let (tracks, total) = client.space_videos(946974, 1, "pubdate", "").await.expect("投稿");
        assert_eq!(total, 1);
        assert_eq!(tracks.len(), 1);
        assert_eq!(tracks[0].artist, "绝区零");

        let space_path = seen
            .lock()
            .unwrap()
            .iter()
            .find(|p| p.starts_with("/x/space/wbi/arc/search?"))
            .cloned()
            .expect("应发起空间投稿请求");
        for required in [
            "mid=946974",
            "ps=30",
            "tid=0",
            "pn=1",
            "order=pubdate",
            "platform=web",
            "web_location=1550101",
            "order_avoided=true",
            "dm_img_list=",
            "dm_img_str=",
            "dm_cover_img_str=",
            "dm_img_inter=",
            "wts=",
            "w_rid=",
        ] {
            assert!(space_path.contains(required), "缺少 {required}: {space_path}");
        }

        let err_412 = client.space_videos(101, 1, "pubdate", "").await.unwrap_err();
        match err_412 {
            BiliError::RateLimited { message, .. } => assert!(message.contains("-412"), "{message}"),
            other => panic!("期望 -412 风控拦截，实际：{other:?}"),
        }

        let card_after_412 = client.author_card(946974).await.expect("空间 -412 不应冻结名片接口");
        assert_eq!(card_after_412.name, "绝区零");

        let client_799 = local_client(|path, _, _| {
            let body = if path.starts_with("/x/frontend/finger/spi") {
                r#"{"code":0,"data":{"b_3":"guest-3","b_4":"guest-4"}}"#
            } else if path.starts_with("/x/web-interface/nav") {
                r#"{"code":-101,"data":{"wbi_img":{"img_url":"https://img.invalid/7cd084941338484aae1ad9425b84077c.png","sub_url":"https://img.invalid/4932caff0ff746eab6f01bf08b70ac45.png"}}}"#
            } else if path.starts_with("/x/space/wbi/arc/search?") && path.contains("mid=102") {
                r#"{"code":-799,"message":"请求过于频繁"}"#
            } else if path.starts_with("/x/web-interface/card?") {
                r#"{"code":0,"data":{"card":{"name":"绝区零","face":"http://i0.hdslb.com/bfs/face/zzz.jpg","sign":"官方","level_info":{"current_level":6},"vip":{"vipStatus":0}},"follower":1000,"archive_count":1,"like_num":50}}"#
            } else {
                panic!("意外请求：{path}");
            };
            (200, vec![], body.into())
        })
        .await;
        let err_799 = client_799.space_videos(102, 1, "pubdate", "").await.unwrap_err();
        match err_799 {
            BiliError::RateLimited { message, .. } => assert!(message.contains("-799"), "{message}"),
            other => panic!("期望 -799 限流，实际：{other:?}"),
        }
        assert!(
            client_799.author_card(946974).await.is_ok(),
            "空间 -799 不应冻结名片接口"
        );
    }

    #[tokio::test]
    async fn 空间_412_仅触发空间冷却不影响其他接口且秒数取整() {
        use crate::client::http_tests::local_client;
        use crate::client::API;
        use crate::error::BiliError;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use std::time::Duration;

        let space_hits = Arc::new(AtomicUsize::new(0));
        let nav_hits = Arc::new(AtomicUsize::new(0));
        let space_hits_srv = space_hits.clone();
        let nav_hits_srv = nav_hits.clone();
        let client = local_client(move |path, _, _| {
            if path.starts_with("/x/frontend/finger/spi") {
                (200, vec![], r#"{"code":0,"data":{"b_3":"guest-3","b_4":"guest-4"}}"#.into())
            } else if path.starts_with("/x/web-interface/nav") {
                nav_hits_srv.fetch_add(1, Ordering::Relaxed);
                (
                    200,
                    vec![],
                    r#"{"code":-101,"data":{"wbi_img":{"img_url":"https://img.invalid/7cd084941338484aae1ad9425b84077c.png","sub_url":"https://img.invalid/4932caff0ff746eab6f01bf08b70ac45.png"}}}"#.into(),
                )
            } else if path.starts_with("/x/space/wbi/arc/search?") {
                space_hits_srv.fetch_add(1, Ordering::Relaxed);
                (
                    412,
                    vec![],
                    r#"{"code":-412,"message":"request was banned","ttl":1}"#.into(),
                )
            } else if path.starts_with("/x/web-interface/card?") {
                (
                    200,
                    vec![],
                    r#"{"code":0,"data":{"card":{"name":"绝区零","face":"https://i0.hdslb.com/bfs/face/zzz.jpg","sign":"官方","level_info":{"current_level":6},"vip":{"vipStatus":0}},"follower":1000,"archive_count":1,"like_num":50}}"#.into(),
                )
            } else if path.starts_with("/x/relation/stat?") {
                (200, vec![], r#"{"code":0,"data":{"follower":1000,"following":10}}"#.into())
            } else if path.starts_with("/x/web-interface/popular?") {
                (200, vec![], r#"{"code":0,"data":{"list":[],"no_more":true}}"#.into())
            } else {
                panic!("意外请求：{path}");
            }
        })
        .await;

        let first = client.space_videos(946974, 1, "pubdate", "").await.unwrap_err();
        assert!(matches!(first, BiliError::RateLimited { ref message, .. } if message.contains("-412")));

        let card = client.author_card(946974).await.expect("author_card 不应受空间冷却影响");
        assert_eq!(card.name, "绝区零");
        let stat_url = client.endpoint(API, "/x/relation/stat?vmid=946974");
        assert!(client.get_json_relation(&stat_url, Duration::ZERO).await.is_ok());
        let popular_url = client.endpoint(API, "/x/web-interface/popular?pn=1&ps=50");
        assert!(client.get_json(&popular_url, Duration::ZERO).await.is_ok());

        let repeated = client.space_videos(946974, 1, "pubdate", "").await.unwrap_err();
        match &repeated {
            BiliError::RateLimited {
                retry_after,
                message,
            } => {
                assert_eq!(retry_after.subsec_nanos(), 0, "冷却秒数应为整数秒：{retry_after:?}");
                assert!(*retry_after >= Duration::from_secs(1) && *retry_after <= Duration::from_secs(60));
                assert!(message.contains("-412"), "{message}");
            }
            other => panic!("期望空间冷却 RateLimited(-412)，实际：{other:?}"),
        }
        let rendered = repeated.to_string();
        assert!(!rendered.contains('.'), "冷却提示不应带小数秒：{rendered}");
        assert!(rendered.contains(" 秒后重试"), "{rendered}");
        assert_eq!(space_hits.load(Ordering::Relaxed), 1, "冷却中不应重复请求空间投稿");
        assert_eq!(nav_hits.load(Ordering::Relaxed), 1, "冷却中不应重复拉取 nav");
    }

    #[tokio::test]
    async fn popular_解析热门列表与标签并透传接口错误() {
        use crate::client::http_tests::local_client;
        use crate::error::BiliError;

        let client = local_client(|path, _, _| match path {
            "/x/frontend/finger/spi" => (200, vec![], r#"{"code":0,"data":{"b_3":"g"}}"#.into()),
            "/x/web-interface/popular?pn=1&ps=50" => (
                200,
                vec![],
                r#"{"code":0,"data":{"no_more":true,"list":[{"bvid":"BV1pop000001","title":"热门歌","duration":180,"pic":"//i0.hdslb.com/p.jpg","owner":{"name":"歌手","mid":8,"face":"http://i0.hdslb.com/f.jpg"},"stat":{"view":5000,"danmaku":12},"rcmd_reason":{"content":"百万播放"}}]}}"#.into(),
            ),
            "/x/web-interface/popular?pn=2&ps=50" => (
                200,
                vec![],
                r#"{"code":-400,"message":"请求错误"}"#.into(),
            ),
            other => panic!("unexpected path: {other}"),
        })
        .await;

        let (tracks, no_more, notes) = client.popular(1).await.unwrap();
        assert!(no_more);
        assert_eq!(tracks.len(), 1);
        assert_eq!(tracks[0].key.as_opaque(), "BV1pop000001");
        assert_eq!(tracks[0].artist, "歌手");
        assert_eq!(notes.get("BV1pop000001").map(String::as_str), Some("百万播放"));

        match client.popular(2).await.unwrap_err() {
            BiliError::Api { code: -400, message } => assert_eq!(message, "请求错误"),
            other => panic!("unexpected error: {other:?}"),
        }
    }
}
