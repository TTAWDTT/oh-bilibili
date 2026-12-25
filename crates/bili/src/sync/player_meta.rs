//! 观看页元信息：互动状态、弹幕发送、进度上报、字幕、章节、AI 总结、缩略图与评论表情。

use serde::{Deserialize, Serialize};

use crate::client::{Client, API};
use crate::error::BiliError;

/// 观看页的元信息：在看人数、字幕轨与 UP 主设的章节。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VideoMeta {
    pub online: u64,
    /// 可用的字幕轨。空表示这条视频没有字幕，播放器就不放「字幕」按钮。
    pub subtitles: Vec<SubtitleTrack>,
    /// UP 主在播放器里手工设的章节；没设过就是空表。
    pub chapters: Vec<VideoChapter>,
}

/// 播放器章节。`view_points` 的 `from` 是秒，这里统一成毫秒。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VideoChapter {
    pub at_ms: u64,
    pub title: String,
}

/// B 站给这条视频生成的 AI 总结。没有总结的稿件整块不返回。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VideoSummary {
    pub summary: String,
    pub outline: Vec<SummarySection>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SummarySection {
    pub title: String,
    pub at_ms: u64,
    pub points: Vec<SummaryPoint>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SummaryPoint {
    pub at_ms: u64,
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubtitleTrack {
    /// B 站的语言码：`ai-zh`、`zh-CN`、`en-US` 等。
    pub lan: String,
    /// 展示名：中文、英文…
    pub label: String,
}

/// 一条字幕：出现在 `at_ms`，`end_ms` 之后就不该再显示。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubtitleCue {
    pub at_ms: u64,
    pub end_ms: u64,
    pub text: String,
}

/// 进度条悬停预览用的视频缩略图。
///
/// B 站给的是雪碧图：`images` 里每张切成 `columns × rows` 格，`index` 是每格对应的
/// 秒数（按顺序铺开）。前端拿它算「鼠标停在第 N 秒 → 第几张图的第几格」。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VideoShots {
    pub images: Vec<String>,
    /// 每一格对应的时间点（秒），长度等于所有图加起来的总格数。
    pub index: Vec<u32>,
    pub columns: u32,
    pub rows: u32,
    pub tile_w: u32,
    pub tile_h: u32,
}

impl Client {
    /// 读一条视频当前在账号里的互动状态（点赞、收藏、投币）。
    ///
    /// 实测响应（登录态下 `archive/relation`）：
    /// `{ like: bool, coin: int, favorite: bool, attention: bool, dislike: bool }`
    /// 注意字段是 `like` 不是 `liked`，`favorite` 也在这个接口里，
    /// 所以不需要再打 `fav/video/favoured`——少一次请求，状态之间也不会不一致。
    pub async fn relation_state(&self, bvid: &str) -> Result<(bool, bool, u32), BiliError> {
        if !crate::is_valid_video_id(bvid) {
            return Err(BiliError::Parse("无效的视频标识".into()));
        }
        let rel = self
            .get_json(
                &self.endpoint(
                    API,
                    &format!("/x/web-interface/archive/relation?bvid={bvid}"),
                ),
                std::time::Duration::from_millis(400),
            )
            .await?;
        let data = &rel["data"];
        let liked = data["like"].as_bool().unwrap_or(false);
        let faved = data["favorite"].as_bool().unwrap_or(false);
        let coin = data["coin"].as_u64().unwrap_or(0) as u32;
        Ok((liked, faved, coin))
    }

    /// 发一条弹幕。`progress_ms` 决定它落在视频的哪一刻。
    ///
    /// 走 `x/v2/dm/post`，需要 bili_jct 当 csrf。B 站对弹幕有审核与频率限制，
    /// 失败时把它的原话透出来，不要自己编一个「发送失败」盖掉原因。
    /// `mode` 是 B 站的弹幕位置：1 滚动、4 底部、5 顶部。`color` 是十进制 RGB。
    pub async fn send_danmaku(
        &self,
        cid: u64,
        bvid: &str,
        text: &str,
        progress_ms: u64,
        mode: u64,
        color: u32,
    ) -> Result<(), BiliError> {
        if !crate::is_valid_video_id(bvid) {
            return Err(BiliError::Parse("无效的视频标识".into()));
        }
        let csrf = self
            .csrf()
            .ok_or_else(|| BiliError::NeedsLogin("发弹幕需要登录".into()))?;
        let body = vec![
            ("type", "1".to_string()),
            ("oid", cid.to_string()),
            ("msg", text.to_string()),
            ("bvid", bvid.to_string()),
            ("progress", progress_ms.to_string()),
            ("mode", mode.to_string()),
            ("fontsize", "25".to_string()),
            ("color", color.to_string()),
            ("pool", "0".to_string()),
            ("csrf", csrf),
        ];
        self.post_form(&self.endpoint(API, "/x/v2/dm/post"), body)
            .await?;
        Ok(())
    }

    /// 上报观看进度，B 站网页端的「继续观看」靠它。
    ///
    /// 只有位置变了才值得上报，所以调用方负责去重；这里不做节流，
    /// 免得「该报的时候被内部逻辑吞掉」这种难查的问题。
    pub async fn report_progress(
        &self,
        aid: u64,
        cid: u64,
        played_secs: u64,
        start_ts: u64,
    ) -> Result<(), BiliError> {
        let csrf = self
            .csrf()
            .ok_or_else(|| BiliError::NeedsLogin("没有 bili_jct".into()))?;
        let body = vec![
            ("aid", aid.to_string()),
            ("cid", cid.to_string()),
            ("played_time", played_secs.to_string()),
            ("realtime", played_secs.to_string()),
            ("start_ts", start_ts.to_string()),
            ("type", "3".to_string()),
            ("sub_type", "0".to_string()),
            ("dt", "2".to_string()),
            ("play_type", "0".to_string()),
            ("csrf", csrf),
        ];
        self.post_form(
            &self.endpoint(API, "/x/click-interface/web/heartbeat"),
            body,
        )
        .await?;
        Ok(())
    }

    /// 视频标签。公开接口，不需要 WBI。
    pub async fn video_tags(&self, bvid: &str) -> Result<Vec<String>, BiliError> {
        if !crate::is_valid_video_id(bvid) {
            return Err(BiliError::Parse("无效的视频标识".into()));
        }
        let v = self
            .get_json(
                &self.endpoint(API, &format!("/x/tag/archive/tags?bvid={bvid}")),
                std::time::Duration::from_millis(300),
            )
            .await?;
        Ok(v["data"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(|t| t["tag_name"].as_str().map(|s| s.to_string()))
                    .collect()
            })
            .unwrap_or_default())
    }

    /// 评论表情面板的全部图片表情，并补充经典「2233娘」表情包。
    pub async fn comment_emotes(&self) -> Result<Vec<(String, String)>, BiliError> {
        let panel_url = self.endpoint(API, "/x/emote/user/panel/web?business=reply");
        let extra_url = self.endpoint(API, "/x/emote/package?business=reply&ids=6");
        let interval = std::time::Duration::from_millis(300);
        let (panel_res, extra_res) = tokio::join!(
            self.get_json(&panel_url, interval),
            self.get_json(&extra_url, interval),
        );
        let mut pairs = emote_pairs(&panel_res?);
        if let Ok(extra) = extra_res {
            extend_emote_pairs(&mut pairs, &extra);
        }
        Ok(pairs)
    }

    /// 进度条悬停预览的雪碧图。按 cid 取，一次给整条视频的全部缩略图。
    /// 只有用户第一次把鼠标移到进度条上时前端才会调，平时不占请求。
    pub async fn video_shots(&self, bvid: &str, cid: u64) -> Result<VideoShots, BiliError> {
        if !crate::is_valid_video_id(bvid) {
            return Err(BiliError::Parse("无效的视频标识".into()));
        }
        let v = self
            .get_json(
                &self.endpoint(
                    API,
                    &format!("/x/player/videoshot?bvid={bvid}&cid={cid}&index=1"),
                ),
                std::time::Duration::from_millis(300),
            )
            .await?;
        let data = &v["data"];
        let images = data["image"]
            .as_array()
            .map(|list| {
                let mut out = Vec::with_capacity(list.len());
                for x in list {
                    if let Some(url) = x.as_str().and_then(crate::clean_https_url) {
                        out.push(url);
                    }
                }
                out
            })
            .unwrap_or_default();
        let index = data["index"]
            .as_array()
            .map(|list| {
                let mut out = Vec::with_capacity(list.len());
                for x in list {
                    if let Some(n) = x.as_u64() {
                        out.push(n as u32);
                    }
                }
                out
            })
            .unwrap_or_default();
        Ok(VideoShots {
            images,
            index,
            columns: data["img_x_len"].as_u64().unwrap_or(10) as u32,
            rows: data["img_y_len"].as_u64().unwrap_or(10) as u32,
            tile_w: data["img_x_size"].as_u64().unwrap_or(480) as u32,
            tile_h: data["img_y_size"].as_u64().unwrap_or(270) as u32,
        })
    }

    /// 观看页要的两件小事：当前在看人数、这条视频有哪些字幕轨。
    ///
    /// 两者都在 `/x/player/wbi/v2` 的同一个响应里，所以合成一次请求：
    /// 为字幕再发一次同样的请求是白花一次往返。
    pub async fn video_meta(&self, bvid: &str, cid: u64) -> Result<VideoMeta, BiliError> {
        if !crate::is_valid_video_id(bvid) {
            return Err(BiliError::Parse("无效的视频标识".into()));
        }
        let v = self
            .signed_get(
                &self.endpoint(API, "/x/player/wbi/v2"),
                vec![
                    ("bvid", bvid.to_string()),
                    ("cid", cid.to_string()),
                ],
                std::time::Duration::from_millis(300),
            )
            .await?;
        // 已经下架 / 地区受限的稿件这里会回非 0，但仍然给了 online_count=0，
        // 不把它当成错误：标题行少一个数字比整页报错好。
        let tracks = v["data"]["subtitle"]["subtitles"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(|s| {
                        let lan = s["lan"].as_str()?.to_string();
                        // 没挂有效译文地址的轨点了也放不出来（未登录时 B 站会给空串）。
                        let url = s["subtitle_url"].as_str()?;
                        crate::clean_https_url(url)?;
                        Some(SubtitleTrack {
                            lan,
                            label: s["lan_doc"].as_str().unwrap_or("").to_string(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(VideoMeta {
            online: v["data"]["online_count"].as_u64().unwrap_or(0),
            subtitles: tracks,
            chapters: chapters_of(&v),
        })
    }

    /// 这条视频的 AI 总结。不是每条投稿都有，取不到就返回 None。
    pub async fn video_summary(
        &self,
        bvid: &str,
        cid: u64,
        up_mid: u64,
    ) -> Result<Option<VideoSummary>, BiliError> {
        if !crate::is_valid_video_id(bvid) {
            return Err(BiliError::Parse("无效的视频标识".into()));
        }
        let v = self
            .signed_get(
                &self.endpoint(API, "/x/web-interface/view/conclusion/get"),
                vec![
                    ("bvid", bvid.to_string()),
                    ("cid", cid.to_string()),
                    ("up_mid", up_mid.to_string()),
                    ("web_location", "1315873".to_string()),
                ],
                std::time::Duration::from_millis(400),
            )
            .await?;
        Ok(summary_of(&v))
    }
}

fn extend_emote_pairs(out: &mut Vec<(String, String)>, value: &serde_json::Value) {
    let Some(packages) = value["data"]["packages"].as_array() else {
        return;
    };
    for package in packages {
        let Some(emotes) = package["emote"].as_array() else {
            continue;
        };
        out.reserve(emotes.len());
        for emote in emotes {
            let Some(code) = emote["text"].as_str().filter(|text| !text.is_empty()) else {
                continue;
            };
            let Some(url) = emote["url"].as_str().and_then(crate::clean_https_url) else {
                continue;
            };
            out.push((code.to_string(), url));
        }
    }
}

fn emote_pairs(value: &serde_json::Value) -> Vec<(String, String)> {
    let mut out = Vec::new();
    extend_emote_pairs(&mut out, value);
    out
}

/// 播放器章节。`view_points[].from` 是秒，`content` 是标题；没设过章节就是空表。
fn chapters_of(value: &serde_json::Value) -> Vec<VideoChapter> {
    let Some(list) = value["data"]["view_points"].as_array() else {
        return Vec::new();
    };
    list.iter()
        .filter_map(|p| {
            let from = p["from"].as_u64()?;
            Some(VideoChapter {
                at_ms: from.saturating_mul(1000),
                title: p["content"].as_str().unwrap_or("").to_string(),
            })
        })
        .collect()
}

/// AI 总结。外层 code 是请求结果，`data.code` 才是「这条稿件有没有总结」。
fn summary_of(value: &serde_json::Value) -> Option<VideoSummary> {
    if value["code"].as_i64()? != 0 || value["data"]["code"].as_i64().unwrap_or(-1) != 0 {
        return None;
    }
    let model = &value["data"]["model_result"];
    let summary = model["summary"].as_str()?.trim().to_string();
    if summary.is_empty() {
        return None;
    }
    let outline = model["outline"]
        .as_array()
        .map(|list| {
            list.iter()
                .map(|section| SummarySection {
                    title: section["title"].as_str().unwrap_or("").to_string(),
                    at_ms: section["timestamp"].as_u64().unwrap_or(0).saturating_mul(1000),
                    points: section["part_outline"]
                        .as_array()
                        .map(|points| {
                            points
                                .iter()
                                .filter_map(|point| {
                                    Some(SummaryPoint {
                                        at_ms: point["timestamp"].as_u64().unwrap_or(0).saturating_mul(1000),
                                        content: point["content"].as_str()?.to_string(),
                                    })
                                })
                                .collect()
                        })
                        .unwrap_or_default(),
                })
                .collect()
        })
        .unwrap_or_default();
    Some(VideoSummary { summary, outline })
}

#[cfg(test)]
mod player_meta_tests {
    use serde_json::json;

    /// 真实响应里 `view_points[].from` 是秒（实测第一条 `from: 0, to: 55`）。
    /// 当成毫秒读的话，每章都会挤在开头几秒。
    #[test]
    fn 章节取_view_points_的秒() {
        let v = json!({
            "data": { "view_points": [
                { "from": 0, "to": 55, "content": "开场" },
                { "from": 55, "to": 130, "content": "第二节" }
            ]}
        });
        let chapters = super::chapters_of(&v);
        assert_eq!(chapters.len(), 2);
        assert_eq!(chapters[1].at_ms, 55_000);
        assert_eq!(chapters[1].title, "第二节");
        assert!(super::chapters_of(&json!({ "data": {} })).is_empty());
    }

    #[test]
    fn 总结取摘要与分段时间戳() {
        let v = json!({
            "code": 0,
            "data": {
                "code": 0,
                "model_result": {
                    "summary": "一句话总结。",
                    "outline": [{
                        "title": "第一节",
                        "timestamp": 1,
                        "part_outline": [
                            { "timestamp": 26, "content": "第一个点" },
                            { "timestamp": 104, "content": "第二个点" }
                        ]
                    }]
                }
            }
        });
        let summary = super::summary_of(&v).expect("有总结");
        assert_eq!(summary.summary, "一句话总结。");
        assert_eq!(summary.outline[0].at_ms, 1_000);
        assert_eq!(summary.outline[0].points[1].at_ms, 104_000);
        assert_eq!(summary.outline[0].points[1].content, "第二个点");

        let none = json!({ "code": 0, "data": { "code": -1 } });
        assert!(super::summary_of(&none).is_none());
    }

    /// 这个结构取自真实登录态响应（2025-11 实测）：
    /// 字段是 `like` / `favorite` / `coin`，前两个是 bool。
    /// 早先按 `liked` 解析，结果永远是 false——登录了也点不亮。
    fn parse(v: &serde_json::Value) -> (bool, bool, u32) {
        let data = &v["data"];
        (
            data["like"].as_bool().unwrap_or(false),
            data["favorite"].as_bool().unwrap_or(false),
            data["coin"].as_u64().unwrap_or(0) as u32,
        )
    }

    #[test]
    fn 按真实字段解析互动状态() {
        let v = json!({ "code": 0, "data": {
            "like": true, "favorite": true, "coin": 2,
            "attention": false, "dislike": false, "season_fav": false
        }});
        assert_eq!(parse(&v), (true, true, 2));
    }

    #[test]
    fn 未互动时三项都是假() {
        let v = json!({ "code": 0, "data": {
            "like": false, "favorite": false, "coin": 0,
            "attention": false, "dislike": false, "season_fav": false
        }});
        assert_eq!(parse(&v), (false, false, 0));
    }

    #[test]
    fn 旧字段名不再被当成有效来源() {
        // 如果哪天有人改回 liked，这个断言会提醒他字段名不对
        let v = json!({ "code": 0, "data": { "liked": true, "coin": 1 } });
        assert_eq!(parse(&v), (false, false, 1), "liked 是错的字段名");
    }
}

#[cfg(test)]
mod emote_tests {
    use serde_json::json;

    #[test]
    fn 表情包响应拍平成代号与_https_图片() {
        let value = json!({
            "data": {
                "packages": [
                    { "emote": [
                        { "text": "[大笑]", "url": "http://i0.hdslb.com/a.png" },
                        { "text": "", "url": "http://i0.hdslb.com/b.png" },
                        { "text": "[坏链接]", "url": "" }
                    ] },
                    { "emote": [
                        { "text": "[2233娘_大笑]", "url": "http://i0.hdslb.com/c.png" }
                    ] },
                    { "emote": null }
                ]
            }
        });
        assert_eq!(
            super::emote_pairs(&value),
            vec![
                ("[大笑]".to_string(), "https://i0.hdslb.com/a.png".to_string()),
                ("[2233娘_大笑]".to_string(), "https://i0.hdslb.com/c.png".to_string())
            ]
        );
    }

    #[tokio::test]
    async fn relation_state_解析互动状态并透传接口错误() {
        use crate::client::http_tests::local_client;
        use crate::error::BiliError;

        let client = local_client(|path, _, _| {
            if path == "/x/frontend/finger/spi" {
                (200, vec![], r#"{"code":0,"data":{"b_3":"g"}}"#.into())
            } else if path == "/x/web-interface/archive/relation?bvid=BV1xx411c7mD" {
                (
                    200,
                    vec![],
                    r#"{"code":0,"data":{"like":true,"favorite":false,"coin":2}}"#.into(),
                )
            } else if path == "/x/web-interface/archive/relation?bvid=BV1err000001" {
                (200, vec![], r#"{"code":-404,"message":"啥都木有"}"#.into())
            } else {
                panic!("unexpected path: {path}");
            }
        })
        .await;

        assert_eq!(
            client.relation_state("BV1xx411c7mD").await.unwrap(),
            (true, false, 2)
        );
        match client.relation_state("BV1err000001").await.unwrap_err() {
            BiliError::Api { code: -404, message } => assert_eq!(message, "啥都木有"),
            other => panic!("unexpected error: {other:?}"),
        }
    }

    #[tokio::test]
    async fn video_meta_解析在看人数与字幕章节并透传接口错误() {
        use crate::client::http_tests::local_client;
        use crate::error::BiliError;

        let client = local_client(|path, _, _| {
            if path == "/x/frontend/finger/spi" {
                (200, vec![], r#"{"code":0,"data":{"b_3":"g"}}"#.into())
            } else if path == "/x/web-interface/nav" {
                (
                    200,
                    vec![],
                    r#"{"code":-101,"data":{"wbi_img":{"img_url":"https://img.invalid/7cd084941338484aae1ad9425b84077c.png","sub_url":"https://img.invalid/4932caff0ff746eab6f01bf08b70ac45.png"}}}"#.into(),
                )
            } else if path.starts_with("/x/player/wbi/v2?") && path.contains("cid=10") {
                (
                    200,
                    vec![],
                    r#"{"code":0,"data":{"online_count":42,"subtitle":{"subtitles":[{"lan":"zh-CN","lan_doc":"中文","subtitle_url":"//i0.hdslb.com/sub.json"},{"lan":"empty","lan_doc":"空","subtitle_url":""}]},"view_points":[{"from":55,"content":"副歌"}]}}"#.into(),
                )
            } else if path.starts_with("/x/player/wbi/v2?") && path.contains("cid=99") {
                (200, vec![], r#"{"code":-404,"message":"稿件不存在"}"#.into())
            } else {
                panic!("unexpected path: {path}");
            }
        })
        .await;

        let meta = client.video_meta("BV1xx411c7mD", 10).await.unwrap();
        assert_eq!(meta.online, 42);
        assert_eq!(meta.subtitles.len(), 1);
        assert_eq!(meta.subtitles[0].lan, "zh-CN");
        assert_eq!(meta.subtitles[0].label, "中文");
        assert_eq!(meta.chapters.len(), 1);
        assert_eq!(meta.chapters[0].at_ms, 55_000);
        assert_eq!(meta.chapters[0].title, "副歌");

        match client.video_meta("BV1xx411c7mD", 99).await.unwrap_err() {
            BiliError::Api { code: -404, message } => assert_eq!(message, "稿件不存在"),
            other => panic!("unexpected error: {other:?}"),
        }
    }

    #[tokio::test]
    async fn comment_emotes_并发合并且附加包失败不影响主面板() {
        use crate::client::http_tests::local_client;
        use std::sync::{Arc, Mutex};

        let hits = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen = hits.clone();
        let client = local_client(move |path, _, _| {
            seen.lock().unwrap().push(path.to_owned());
            match path {
                "/x/frontend/finger/spi" => (200, vec![], r#"{"code":0,"data":{"b_3":"g"}}"#.into()),
                "/x/emote/user/panel/web?business=reply" => (
                    200,
                    vec![],
                    r#"{"code":0,"data":{"packages":[{"emote":[{"text":"[主]","url":"//i0.hdslb.com/main.png"}]}]}}"#.into(),
                ),
                "/x/emote/package?business=reply&ids=6" => (
                    200,
                    vec![],
                    r#"{"code":0,"data":{"packages":[{"emote":[{"text":"[2233]","url":"http://i0.hdslb.com/extra.png"}]}]}}"#.into(),
                ),
                other => panic!("unexpected path: {other}"),
            }
        })
        .await;
        let merged = client.comment_emotes().await.unwrap();
        assert_eq!(
            merged,
            vec![
                ("[主]".to_string(), "https://i0.hdslb.com/main.png".to_string()),
                ("[2233]".to_string(), "https://i0.hdslb.com/extra.png".to_string()),
            ]
        );

        let fallback_client = local_client(|path, _, _| match path {
            "/x/frontend/finger/spi" => (200, vec![], r#"{"code":0,"data":{"b_3":"g"}}"#.into()),
            "/x/emote/user/panel/web?business=reply" => (
                200,
                vec![],
                r#"{"code":0,"data":{"packages":[{"emote":[{"text":"[主]","url":"//i0.hdslb.com/main.png"}]}]}}"#.into(),
            ),
            "/x/emote/package?business=reply&ids=6" => (
                200,
                vec![],
                r#"{"code":-404,"message":"missing"}"#.into(),
            ),
            other => panic!("unexpected path: {other}"),
        })
        .await;
        let only_main = fallback_client.comment_emotes().await.unwrap();
        assert_eq!(
            only_main,
            vec![("[主]".to_string(), "https://i0.hdslb.com/main.png".to_string())]
        );
    }
}
