//! 直播推荐、番剧排行、我的追番与番剧时间表。

use serde::{Deserialize, Serialize};

use crate::client::{Client, API, LIVE_API};
use crate::error::BiliError;

/// 正在直播的一个房间，来自推荐位（不是按分区拉的全量列表）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LiveRoom {
    pub room_id: u64,
    pub title: String,
    /// 主播昵称。直播卡上比房间标题更显眼。
    pub uname: String,
    pub face: Option<String>,
    /// 封面。`user_cover` 是主播自己传的，`system_cover` 是系统截帧，前者优先。
    pub cover: Option<String>,
    pub area: String,
    /// 人气值。接口 `online` 给的是 66792955 这种原始数，展示时才缩。
    /// 不要用 `watched_show.text_small`：那个是「人看过」，和人气不是一回事。
    pub online: u64,
}

/// 番剧排行榜的一项。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BangumiItem {
    pub season_id: u64,
    pub title: String,
    pub cover: Option<String>,
    pub rank: u32,
    /// 已经格式化好的分数，接口直接给「8.8分」这种串。
    pub rating: String,
    /// 「更新至第1280话」。
    pub index_show: String,
    /// 播放量。接口没给原始数，只给了「22.2亿」这种串。
    pub play_text: String,
}

/// 番剧时间表里的一天。B 站首页那块「周一 / 周二 …」就照这个排。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BangumiDay {
    /// 已经格式化好的日期，接口直接给「11-16」。
    pub date: String,
    /// 1=周一 … 7=周日。
    pub weekday: u8,
    pub today: bool,
    pub episodes: Vec<BangumiEpisode>,
}

/// 某一天更新的某一部番。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BangumiEpisode {
    pub season_id: u64,
    pub title: String,
    pub cover: Option<String>,
    /// 「更新至第12话」「第1话~第10话」这种，接口原文。
    pub pub_index: String,
    /// 更新时间「12:00」，没定时是空串。
    pub pub_time: String,
}

impl Client {
    /// 正在直播的房间推荐：B 站首页右栏最上面那一块就是它。
    ///
    /// 走 `room/v1/room/get_user_recommend`：`xlive` 那套 second/getList
    /// 未带登录态时直接返回 -352，这一条不需要登录。
    pub async fn live_rooms(&self, count: u32, page: u32) -> Result<Vec<LiveRoom>, BiliError> {
        let count = count.max(1);
        let page = page.max(1);
        let v = self
            .get_json(
                &self.endpoint(
                    LIVE_API,
                    &format!("/room/v1/room/get_user_recommend?page={page}&page_size={count}"),
                ),
                std::time::Duration::from_millis(400),
            )
            .await?;
        Ok(v["data"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(|m| {
                        Some(LiveRoom {
                            room_id: m["roomid"].as_u64()?,
                            title: m["title"].as_str().unwrap_or_default().to_string(),
                            uname: m["uname"].as_str().unwrap_or_default().to_string(),
                            face: m["face"].as_str().and_then(crate::clean_https_url),
                            cover: m["user_cover"]
                                .as_str()
                                .and_then(crate::clean_https_url)
                                .or_else(|| {
                                    m["system_cover"].as_str().and_then(crate::clean_https_url)
                                }),
                            area: m["areaName"].as_str().unwrap_or_default().to_string(),
                            online: m["online"].as_u64().unwrap_or(0),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default())
    }

    /// 番剧排行（`pgc/web/rank/list`）。这是 B 站首页「番剧」区的数据源。
    ///
    /// 按 `season_type` 取前 `count` 名，首页固定取番剧分类的一排。
    pub async fn bangumi_rank(
        &self,
        count: usize,
        season_type: u32,
    ) -> Result<Vec<BangumiItem>, BiliError> {
        let v = self
            .get_json(
                &self.endpoint(API, &bangumi_rank_path(season_type)),
                std::time::Duration::from_millis(400),
            )
            .await?;
        Ok(v["result"]["list"]
            .as_array()
            .map(|list| {
                list.iter()
                    .take(count)
                    .filter_map(|m| {
                        Some(BangumiItem {
                            season_id: m["season_id"].as_u64()?,
                            title: m["title"].as_str().unwrap_or_default().to_string(),
                            cover: m["cover"].as_str().and_then(crate::clean_https_url),
                            rank: m["rank"].as_u64().unwrap_or(0) as u32,
                            rating: m["rating"].as_str().unwrap_or_default().to_string(),
                            index_show: m["new_ep"]["index_show"]
                                .as_str()
                                .unwrap_or_default()
                                .to_string(),
                            play_text: m["icon_font"]["text"]
                                .as_str()
                                .unwrap_or_default()
                                .to_string(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default())
    }

    /// 当前账号的追番；接口只接受每页 20 条。
    pub async fn followed_bangumi(&self, page: u32) -> Result<(Vec<BangumiItem>, u32), BiliError> {
        let mid = self
            .nav_snapshot()
            .mid
            .ok_or_else(|| BiliError::NeedsLogin("登录后查看追番".into()))?;
        let page = page.max(1);
        let v = self
            .get_json(
                &self.endpoint(
                    API,
                    &format!(
                        "/x/space/bangumi/follow/list?type=1&follow_status=0&pn={page}&ps=20&vmid={mid}"
                    ),
                ),
                std::time::Duration::from_millis(400),
            )
            .await?;
        let data = &v["data"];
        let items = data["list"]
            .as_array()
            .map(|list| list.iter().filter_map(bangumi_follow_item).collect())
            .unwrap_or_default();
        Ok((items, data["total"].as_u64().unwrap_or(0) as u32))
    }

    /// 番剧更新表。B 站首页右下角那块「周一 周二 …」就是它，一天一组。
    ///
    /// `before` / `after` 是天数：取 6 天前到 6 天后，正好铺满一周。
    pub async fn bangumi_timeline(&self) -> Result<Vec<BangumiDay>, BiliError> {
        let v = self
            .get_json(
                &self.endpoint(API, "/pgc/web/timeline?types=1&before=6&after=6"),
                std::time::Duration::from_millis(400),
            )
            .await?;
        Ok(v["result"]
            .as_array()
            .map(|days| {
                days.iter()
                    .filter_map(|d| {
                        let weekday = d["day_of_week"].as_u64()? as u8;
                        Some(BangumiDay {
                            date: d["date"].as_str().unwrap_or_default().to_string(),
                            weekday,
                            today: d["is_today"].as_u64() == Some(1),
                            episodes: d["episodes"]
                                .as_array()
                                .map(|list| {
                                    list.iter()
                                        .filter_map(|m| {
                                            Some(BangumiEpisode {
                                                season_id: m["season_id"].as_u64()?,
                                                title: m["title"]
                                                    .as_str()
                                                    .unwrap_or_default()
                                                    .to_string(),
                                                cover: m["square_cover"]
                                                    .as_str()
                                                    .and_then(crate::clean_https_url)
                                                    .or_else(|| {
                                                        m["cover"]
                                                            .as_str()
                                                            .and_then(crate::clean_https_url)
                                                    }),
                                                pub_index: m["pub_index"]
                                                    .as_str()
                                                    .unwrap_or_default()
                                                    .to_string(),
                                                pub_time: m["pub_time"]
                                                    .as_str()
                                                    .unwrap_or_default()
                                                    .to_string(),
                                            })
                                        })
                                        .collect()
                                })
                                .unwrap_or_default(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default())
    }
}

fn bangumi_rank_path(season_type: u32) -> String {
    format!("/pgc/web/rank/list?day=3&season_type={season_type}")
}

fn bangumi_follow_item(value: &serde_json::Value) -> Option<BangumiItem> {
    Some(BangumiItem {
        season_id: value["season_id"].as_u64()?,
        title: value["title"].as_str().unwrap_or_default().to_string(),
        cover: value["cover"].as_str().and_then(crate::clean_https_url),
        rank: 0,
        rating: value["rating"]["score"]
            .as_f64()
            .map(|score| format!("{score:.1}分"))
            .unwrap_or_default(),
        index_show: value["new_ep"]["index_show"]
            .as_str()
            .unwrap_or_default()
            .to_string(),
        play_text: if value["is_finish"].as_u64() == Some(1) {
            "已完结".to_string()
        } else {
            String::new()
        },
    })
}

#[cfg(test)]
mod bangumi_tests {
    use serde_json::json;

    #[test]
    fn 番剧排行按类别拼接口() {
        assert!(super::bangumi_rank_path(4).ends_with("season_type=4"));
    }

    #[test]
    fn 我的追番复用番剧卡并隐藏排行名次() {
        let value = json!({
            "season_id": 33378_u64,
            "title": "名侦探柯南",
            "cover": "http://i0.hdslb.com/bfs/bangumi/image/cover.png",
            "rating": { "score": 9.4 },
            "new_ep": { "index_show": "更新至第1280话" },
            "is_finish": 0
        });
        let item = super::bangumi_follow_item(&value).expect("追番应能解析");
        assert_eq!(item.season_id, 33378);
        assert_eq!(item.rank, 0);
        assert_eq!(item.rating, "9.4分");
        assert_eq!(item.index_show, "更新至第1280话");
        assert_eq!(
            item.cover.as_deref(),
            Some("https://i0.hdslb.com/bfs/bangumi/image/cover.png")
        );
    }

    #[tokio::test]
    async fn bangumi_timeline_解析时间表并透传接口错误() {
        use crate::client::http_tests::local_client;
        use crate::error::BiliError;

        let ok_client = local_client(|path, _, _| match path {
            "/x/frontend/finger/spi" => (200, vec![], r#"{"code":0,"data":{"b_3":"g"}}"#.into()),
            "/pgc/web/timeline?types=1&before=6&after=6" => (
                200,
                vec![],
                r#"{"code":0,"result":[{"date":"11-16","day_of_week":7,"is_today":1,"episodes":[{"season_id":123,"title":"示例番","square_cover":"http://i0.hdslb.com/sq.png","cover":"http://i0.hdslb.com/cv.png","pub_index":"第12话","pub_time":"12:00"}]}]}"#.into(),
            ),
            other => panic!("unexpected path: {other}"),
        })
        .await;

        let days = ok_client.bangumi_timeline().await.unwrap();
        assert_eq!(days.len(), 1);
        assert_eq!(days[0].date, "11-16");
        assert_eq!(days[0].weekday, 7);
        assert!(days[0].today);
        assert_eq!(days[0].episodes.len(), 1);
        assert_eq!(days[0].episodes[0].season_id, 123);
        assert_eq!(
            days[0].episodes[0].cover.as_deref(),
            Some("https://i0.hdslb.com/sq.png")
        );
        assert_eq!(days[0].episodes[0].pub_index, "第12话");
        assert_eq!(days[0].episodes[0].pub_time, "12:00");

        let err_client = local_client(|path, _, _| match path {
            "/x/frontend/finger/spi" => (200, vec![], r#"{"code":0,"data":{"b_3":"g"}}"#.into()),
            "/pgc/web/timeline?types=1&before=6&after=6" => (
                200,
                vec![],
                r#"{"code":-404,"message":"时间表暂不可用"}"#.into(),
            ),
            other => panic!("unexpected path: {other}"),
        })
        .await;
        match err_client.bangumi_timeline().await.unwrap_err() {
            BiliError::Api { code: -404, message } => assert_eq!(message, "时间表暂不可用"),
            other => panic!("unexpected error: {other:?}"),
        }
    }
}
