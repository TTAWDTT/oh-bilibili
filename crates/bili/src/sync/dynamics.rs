//! 关注动态与空间动态解析。

use serde::{Deserialize, Serialize};

use super::dynamic_content::{
    dynamic_attachment, dynamic_decoration, dynamic_nodes, DynamicAttachment, DynamicDecoration,
    DynamicNode,
};
use crate::client::{Client, API};
use crate::error::BiliError;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DynamicKind {
    Video,
    Opus,
    Forward,
    Article,
    Live,
}

/// 一条动态和它引用的原作。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DynamicItem {
    pub id: String,
    pub kind: DynamicKind,
    pub mid: u64,
    pub author: String,
    pub face: String,
    /// 0 个人认证、1 机构认证；None 未认证。
    pub official: Option<i8>,
    /// 大会员。
    pub vip: bool,
    pub pub_time: String,
    pub pub_ts: u64,
    #[serde(default)]
    pub nodes: Vec<DynamicNode>,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub decoration: Option<DynamicDecoration>,
    #[serde(default)]
    pub attachment: Option<DynamicAttachment>,
    pub text: String,
    pub bvid: String,
    pub title: String,
    pub cover: String,
    pub images: Vec<String>,
    pub duration_ms: Option<u64>,
    pub views: u64,
    pub danmaku: u64,
    /// 专栏稿件的 cv 号，`kind == Article` 时才有。
    #[serde(default)]
    pub article_id: String,
    /// 直播推荐卡片的房间号，`kind == Live` 时才有。
    #[serde(default)]
    pub room_id: u64,
    /// 直播分区名，`kind == Live` 时才有。
    #[serde(default)]
    pub live_area: String,
    /// 上游返回的被转动态。原作删除时仅保留可读的上层。
    #[serde(default)]
    pub orig: Option<Box<DynamicItem>>,
    /// 动态本身的转发 / 评论 / 点赞数，不是稿件统计。
    pub forwards: u64,
    pub comments: u64,
    pub likes: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DynamicPage {
    pub items: Vec<DynamicItem>,
    pub offset: String,
    pub has_more: bool,
}

impl Client {
    /// 关注动态。`offset` 是接口上一页返回的游标，第一页为空。
    pub async fn dynamic_feed(&self, offset: Option<String>) -> Result<DynamicPage, BiliError> {
        self.dynamic_page("all?type=all&page=1", offset).await
    }

    pub async fn space_dynamics(
        &self,
        mid: u64,
        offset: Option<String>,
    ) -> Result<DynamicPage, BiliError> {
        self.dynamic_page(&format!("space?host_mid={mid}&platform=web"), offset)
            .await
    }

    async fn dynamic_page(
        &self,
        feed: &str,
        offset: Option<String>,
    ) -> Result<DynamicPage, BiliError> {
        let cursor = offset.as_deref().unwrap_or_default();
        let mut path = format!("/x/polymer/web-dynamic/v1/feed/{feed}&features=itemOpusStyle");
        if !cursor.is_empty() {
            path.push_str("&offset=");
            path.push_str(&crate::percent_encode(cursor));
        }
        let url = self.endpoint(API, &path);
        let response = self
            .get_json(&url, std::time::Duration::from_millis(400))
            .await?;
        let data = &response["data"];
        let items = match data.get("items") {
            Some(serde_json::Value::Array(items)) => items.iter().filter_map(dynamic_item).collect(),
            Some(serde_json::Value::Null) if data["has_more"] == false => Vec::new(),
            _ => return Err(BiliError::Parse("没有收到动态列表".into())),
        };
        let next = data["offset"].as_str().unwrap_or_default();
        Ok(DynamicPage {
            items,
            offset: next.to_string(),
            has_more: data["has_more"] == true && !next.is_empty() && next != cursor,
        })
    }
}

/// mid 在动态接口里可能是数字，也可能是数字字符串。
pub(super) fn dynamic_mid(value: &serde_json::Value) -> Option<u64> {
    value
        .as_u64()
        .or_else(|| value.as_str().and_then(|s| s.parse().ok()))
}

pub(super) fn dynamic_item(item: &serde_json::Value) -> Option<DynamicItem> {
    if item["visible"] == false {
        return None;
    }
    let module = &item["modules"]["module_dynamic"];
    let major = &module["major"];
    let kind = match (item["type"].as_str(), major["type"].as_str()) {
        (Some("DYNAMIC_TYPE_AV"), Some("MAJOR_TYPE_ARCHIVE")) => DynamicKind::Video,
        // 图文动态有两种形状：带 opus 摘要的，和只有 draw.items 的老格式。
        // 转发里被转的图文几乎都是后者，只认 OPUS 会把整张原动态丢掉。
        (Some("DYNAMIC_TYPE_DRAW"), Some("MAJOR_TYPE_OPUS" | "MAJOR_TYPE_DRAW")) => {
            DynamicKind::Opus
        }
        (Some("DYNAMIC_TYPE_ARTICLE"), Some("MAJOR_TYPE_OPUS")) => DynamicKind::Opus,
        (Some("DYNAMIC_TYPE_ARTICLE"), Some("MAJOR_TYPE_ARTICLE")) => DynamicKind::Article,
        // 关注流里夹的直播推荐。B 站网页把这几条画成普通直播卡。
        (Some("DYNAMIC_TYPE_LIVE_RCMD"), Some("MAJOR_TYPE_LIVE_RCMD")) => DynamicKind::Live,
        // 转发里的原动态常常是直播，信息在 major.live，不走 live_rcmd。
        (Some("DYNAMIC_TYPE_LIVE"), Some("MAJOR_TYPE_LIVE")) => DynamicKind::Live,
        (Some("DYNAMIC_TYPE_FORWARD"), _) => DynamicKind::Forward,
        (Some("DYNAMIC_TYPE_WORD"), _) => DynamicKind::Opus,
        // 主卡未识别时仍可查看附卡。
        _ if module["additional"]["type"]
            .as_str()
            .is_some_and(|kind| kind.starts_with("ADDITIONAL_TYPE_") && kind != "ADDITIONAL_TYPE_NONE") =>
        {
            DynamicKind::Opus
        }
        _ => return None,
    };
    let author = &item["modules"]["module_author"];
    let id = item["id_str"]
        .as_str()
        .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
        .map(str::to_string)
        .or_else(|| item["id"].as_u64().map(|id| id.to_string()))?;
    let discussion = format!("https://t.bilibili.com/{id}");
    let body = if major["opus"]["summary"].is_object() {
        &major["opus"]["summary"]
    } else {
        &module["desc"]
    };
    let mut dynamic = DynamicItem {
        id,
        nodes: dynamic_nodes(&body["rich_text_nodes"], &discussion),
        pinned: author["is_top"] == true || item["modules"]["module_tag"]["text"] == "置顶",
        decoration: dynamic_decoration(&author["decoration_card"])
            .or_else(|| dynamic_decoration(&author["decorate"])),
        attachment: dynamic_attachment(&module["additional"], &discussion),
        kind,
        mid: dynamic_mid(&author["mid"]).unwrap_or(0),
        author: author["name"].as_str().unwrap_or_default().to_string(),
        face: author["face"]
            .as_str()
            .and_then(crate::clean_https_url)
            .unwrap_or_default(),
        official: author["official_verify"]["type"]
            .as_i64()
            .filter(|t| (0..=1).contains(t))
            .map(|t| t as i8),
        vip: author["vip"]["status"].as_u64() == Some(1),
        pub_time: author["pub_time"].as_str().unwrap_or_default().to_string(),
        // 直播推荐里 pub_ts 是字符串，其它动态是数字。
        pub_ts: dynamic_count(&author["pub_ts"]),
        text: String::new(),
        bvid: String::new(),
        title: String::new(),
        cover: String::new(),
        images: Vec::new(),
        duration_ms: None,
        views: 0,
        danmaku: 0,
        article_id: String::new(),
        room_id: 0,
        live_area: String::new(),
        orig: None,
        forwards: dynamic_count(&item["modules"]["module_stat"]["forward"]["count"]),
        comments: dynamic_count(&item["modules"]["module_stat"]["comment"]["count"]),
        likes: dynamic_count(&item["modules"]["module_stat"]["like"]["count"]),
    };
    match dynamic.kind {
        DynamicKind::Video => {
            let archive = &major["archive"];
            dynamic.text = item["modules"]["module_dynamic"]["desc"]["text"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            dynamic.bvid = archive["bvid"]
                .as_str()
                .filter(|s| crate::is_valid_video_id(s))?
                .to_string();
            dynamic.title = archive["title"].as_str().unwrap_or_default().to_string();
            dynamic.cover = archive["cover"]
                .as_str()
                .and_then(crate::clean_https_url)
                .unwrap_or_default();
            dynamic.duration_ms = archive["duration_text"]
                .as_str()
                .and_then(crate::parse_duration_ms);
            dynamic.views = dynamic_count(&archive["stat"]["play"]);
            dynamic.danmaku = dynamic_count(&archive["stat"]["danmaku"]);
        }
        DynamicKind::Opus => {
            let opus = &major["opus"];
            dynamic.title = opus["title"].as_str().unwrap_or_default().to_string();
            dynamic.text = opus["summary"]["text"]
                .as_str()
                .or_else(|| item["modules"]["module_dynamic"]["desc"]["text"].as_str())
                .unwrap_or_default()
                .trim_matches(|c: char| c == '\u{200b}' || c.is_whitespace())
                .to_string();
            dynamic.images = opus["pics"]
                .as_array()
                .map(|pics| {
                    pics.iter()
                        .filter_map(|pic| pic["url"].as_str().and_then(crate::clean_https_url))
                        .collect()
                })
                .unwrap_or_default();
            if dynamic.images.is_empty() {
                dynamic.images = major["draw"]["items"]
                    .as_array()
                    .map(|items| {
                        items
                            .iter()
                            .filter_map(|item| {
                                item["src"].as_str().and_then(crate::clean_https_url)
                            })
                            .collect()
                    })
                    .unwrap_or_default();
            }
            dynamic.cover = dynamic.images.first().cloned().unwrap_or_default();
        }
        DynamicKind::Article => {
            let article = &major["article"];
            dynamic.article_id = article["id"]
                .as_str()
                .map(str::to_string)
                .or_else(|| article["id"].as_u64().map(|id| id.to_string()))
                .unwrap_or_default();
            dynamic.title = article["title"].as_str().unwrap_or_default().to_string();
            dynamic.text = article["desc"]
                .as_str()
                .unwrap_or_default()
                .trim_matches(|c: char| c == '\u{200b}' || c.is_whitespace())
                .to_string();
            dynamic.cover = article["covers"]
                .as_array()
                .and_then(|covers| {
                    covers
                        .iter()
                        .find_map(|cover| cover.as_str().and_then(crate::clean_https_url))
                })
                .unwrap_or_default();
        }
        DynamicKind::Live => {
            let live = &major["live"];
            if !live.is_null() {
                dynamic.room_id = live["id"]
                    .as_str()
                    .and_then(|id| id.parse().ok())
                    .or_else(|| live["id"].as_u64())
                    .unwrap_or(0);
                dynamic.title = live["title"].as_str().unwrap_or_default().to_string();
                dynamic.cover = live["cover"]
                    .as_str()
                    .and_then(crate::clean_https_url)
                    .unwrap_or_default();
                dynamic.live_area = live["desc_first"].as_str().unwrap_or_default().to_string();
                dynamic.views = audience_count(live["desc_second"].as_str().unwrap_or_default());
            } else {
                // 推荐卡把房间信息塞在 content 字符串里，是嵌了一层的 JSON。
                let content = major["live_rcmd"]["content"].as_str().unwrap_or_default();
                let parsed = if content.is_empty() {
                    serde_json::Value::Null
                } else {
                    serde_json::from_str::<serde_json::Value>(content).unwrap_or_default()
                };
                let info = &parsed["live_play_info"];
                dynamic.room_id = info["room_id"].as_u64().unwrap_or(0);
                dynamic.title = info["title"].as_str().unwrap_or_default().to_string();
                dynamic.cover = info["cover"]
                    .as_str()
                    .and_then(crate::clean_https_url)
                    .unwrap_or_default();
                dynamic.live_area = info["area_name"].as_str().unwrap_or_default().to_string();
                dynamic.views = info["online"].as_u64().unwrap_or(0);
            }
        }
        DynamicKind::Forward => {
            dynamic.text = item["modules"]["module_dynamic"]["desc"]["text"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            dynamic.orig = dynamic_item(&item["orig"]).map(Box::new);
        }
    }
    Some(dynamic)
}

fn dynamic_count(value: &serde_json::Value) -> u64 {
    value
        .as_u64()
        .or_else(|| value.as_str().and_then(|text| text.parse().ok()))
        .unwrap_or(0)
}

/// 直播卡的人群文案：「2172人看过」「1.2万人看过」。
fn audience_count(text: &str) -> u64 {
    let end = text
        .find(|c: char| !(c.is_ascii_digit() || c == '.'))
        .unwrap_or(text.len());
    let base: f64 = text[..end].parse().unwrap_or(0.0);
    let scale = if text.contains('万') { 10_000.0 } else { 1.0 };
    (base * scale) as u64
}

#[cfg(test)]
mod dynamic_duration_tests {
    use serde_json::json;

    #[test]
    fn 解析动态时长() {
        assert_eq!(crate::parse_duration_ms("03:12"), Some(192_000));
        assert_eq!(crate::parse_duration_ms("1:02:33"), Some(3_753_000));
        assert_eq!(crate::parse_duration_ms("garbage"), None);
    }

    #[test]
    fn 动态统计字符串也能读成数字() {
        let item = json!({
            "id_str": "1",
            "type": "DYNAMIC_TYPE_AV",
            "modules": {
                "module_author": {
                    "mid": "946974",
                    "name": "测试 UP",
                    "face": "http://i0.hdslb.com/face.jpg",
                    "official_verify": { "type": 1 },
                    "vip": { "status": 1 },
                    "pub_time": "刚刚",
                    "pub_ts": 1
                },
                "module_dynamic": {
                    "desc": { "text": "新投稿" },
                    "major": {
                        "type": "MAJOR_TYPE_ARCHIVE",
                        "archive": {
                            "bvid": "BV1xx411c7mD",
                            "title": "测试视频",
                            "cover": "http://i0.hdslb.com/cover.jpg",
                            "duration_text": "03:12",
                            "stat": { "play": "353", "danmaku": 7 }
                        }
                    }
                },
                "module_stat": {
                    "forward": { "count": 3 },
                    "comment": { "count": 12 },
                    "like": { "count": 45 }
                }
            }
        });
        let dynamic = super::dynamic_item(&item).expect("动态应能解析");
        assert_eq!(dynamic.kind, super::DynamicKind::Video);
        assert!(dynamic.images.is_empty());
        assert_eq!(dynamic.views, 353);
        assert_eq!(dynamic.danmaku, 7);
        assert_eq!(dynamic.face, "https://i0.hdslb.com/face.jpg");
        assert_eq!(dynamic.official, Some(1));
        assert!(dynamic.vip);
        assert_eq!(dynamic.forwards, 3);
        assert_eq!(dynamic.comments, 12);
        assert_eq!(dynamic.likes, 45);
    }

    #[test]
    fn 图文动态保留标题正文与图片() {
        let item = json!({
            "id_str": "2",
            "type": "DYNAMIC_TYPE_DRAW",
            "modules": {
                "module_author": {
                    "mid": 946974_u64,
                    "name": "测试 UP",
                    "face": "http://i0.hdslb.com/face.jpg",
                    "pub_time": "刚刚",
                    "pub_ts": 1
                },
                "module_dynamic": {
                    "desc": null,
                    "major": {
                        "type": "MAJOR_TYPE_OPUS",
                        "opus": {
                            "title": "十一月周边大放送",
                            "summary": { "text": "\u{200b}抽十份相框" },
                            "pics": [
                                { "url": "http://i0.hdslb.com/a.png" },
                                { "url": "https://i0.hdslb.com/b.png" }
                            ]
                        }
                    }
                },
                "module_stat": {
                    "forward": { "count": 1 },
                    "comment": { "count": 2 },
                    "like": { "count": 3 }
                }
            }
        });
        let dynamic = super::dynamic_item(&item).expect("图文动态应能解析");
        assert_eq!(dynamic.kind, super::DynamicKind::Opus);
        assert_eq!(dynamic.title, "十一月周边大放送");
        assert_eq!(dynamic.text, "抽十份相框");
        assert_eq!(
            dynamic.images,
            vec![
                "https://i0.hdslb.com/a.png".to_string(),
                "https://i0.hdslb.com/b.png".to_string()
            ]
        );
        assert_eq!(dynamic.bvid, "");
        assert_eq!(dynamic.views, 0);
        assert_eq!(dynamic.likes, 3);
    }

    #[test]
    fn 转发动态带出被转的原稿() {
        let item = json!({
            "id_str": "3",
            "type": "DYNAMIC_TYPE_FORWARD",
            "modules": {
                "module_author": {
                    "mid": 946974_u64,
                    "name": "转发的人",
                    "face": "https://i0.hdslb.com/face.jpg",
                    "pub_time": "刚刚",
                    "pub_ts": 2
                },
                "module_dynamic": {
                    "desc": { "text": "这条必须转 #音乐现场#" },
                    "major": null
                },
                "module_stat": {
                    "forward": { "count": 8 },
                    "comment": { "count": 4 },
                    "like": { "count": 16 }
                }
            },
            "orig": {
                "id_str": "1",
                "type": "DYNAMIC_TYPE_AV",
                "modules": {
                    "module_author": {
                        "mid": "946975",
                        "name": "原作者",
                        "face": "http://i0.hdslb.com/orig.jpg",
                        "pub_time": "昨天",
                        "pub_ts": 1
                    },
                    "module_dynamic": {
                        "desc": null,
                        "major": {
                            "type": "MAJOR_TYPE_ARCHIVE",
                            "archive": {
                                "bvid": "BV1xx411c7mD",
                                "title": "被转的视频",
                                "cover": "http://i0.hdslb.com/cover.jpg",
                                "duration_text": "03:12",
                                "stat": { "play": 353, "danmaku": 7 }
                            }
                        }
                    },
                    "module_stat": {
                        "forward": { "count": 3 },
                        "comment": { "count": 12 },
                        "like": { "count": 45 }
                    }
                }
            }
        });
        let dynamic = super::dynamic_item(&item).expect("转发动态应能解析");
        assert_eq!(dynamic.kind, super::DynamicKind::Forward);
        assert_eq!(dynamic.text, "这条必须转 #音乐现场#");
        let orig = dynamic.orig.expect("应带出原动态");
        assert_eq!(orig.kind, super::DynamicKind::Video);
        assert_eq!(orig.mid, 946975);
        assert_eq!(orig.author, "原作者");
        assert_eq!(orig.bvid, "BV1xx411c7mD");
        assert_eq!(orig.title, "被转的视频");
        assert_eq!(orig.duration_ms, Some(192_000));
        assert_eq!(dynamic.forwards, 8);
    }

    #[test]
    fn 转发里的图文老格式也能带出图片() {
        let item = json!({
            "id_str": "8",
            "type": "DYNAMIC_TYPE_FORWARD",
            "modules": {
                "module_author": {
                    "mid": 1_u64,
                    "name": "转发的人",
                    "face": "https://i0.hdslb.com/face.jpg",
                    "pub_time": "刚刚",
                    "pub_ts": 2
                },
                "module_dynamic": {
                    "desc": { "text": "看这个" },
                    "major": null
                },
                "module_stat": {
                    "forward": { "count": 0 },
                    "comment": { "count": 0 },
                    "like": { "count": 0 }
                }
            },
            "orig": {
                "id_str": "7",
                "type": "DYNAMIC_TYPE_DRAW",
                "modules": {
                    "module_author": {
                        "mid": 2_u64,
                        "name": "画师",
                        "face": "https://i0.hdslb.com/face2.jpg",
                        "pub_time": "昨天",
                        "pub_ts": 1
                    },
                    "module_dynamic": {
                        "desc": null,
                        "major": {
                            "type": "MAJOR_TYPE_DRAW",
                            "draw": {
                                "items": [
                                    { "src": "http://i0.hdslb.com/one.jpg" },
                                    { "src": "https://i0.hdslb.com/two.png" }
                                ]
                            }
                        }
                    },
                    "module_stat": {
                        "forward": { "count": 1 },
                        "comment": { "count": 2 },
                        "like": { "count": 3 }
                    }
                }
            }
        });
        let dynamic = super::dynamic_item(&item).expect("转发动态应能解析");
        let orig = dynamic.orig.expect("应带出原动态");
        assert_eq!(orig.kind, super::DynamicKind::Opus);
        assert_eq!(
            orig.images,
            vec![
                "https://i0.hdslb.com/one.jpg".to_string(),
                "https://i0.hdslb.com/two.png".to_string()
            ]
        );
    }

    #[test]
    fn 直播推荐动态解析房间信息() {
        let content = json!({
            "type": 1,
            "live_play_info": {
                "room_id": 22084735_u64,
                "title": "选填题技巧火热报名中",
                "cover": "http://i0.hdslb.com/live.jpg",
                "online": 758,
                "area_name": "教育学习"
            }
        })
        .to_string();
        let item = json!({
            "id_str": "9",
            "type": "DYNAMIC_TYPE_LIVE_RCMD",
            "modules": {
                "module_author": {
                    "mid": 42428180_u64,
                    "name": "考研竞赛凯哥",
                    "face": "https://i2.hdslb.com/face.jpg",
                    "pub_time": "",
                    "pub_ts": "1794750425"
                },
                "module_dynamic": {
                    "desc": null,
                    "major": {
                        "type": "MAJOR_TYPE_LIVE_RCMD",
                        "live_rcmd": { "content": content }
                    }
                },
                "module_stat": {
                    "forward": { "count": "0" },
                    "comment": { "count": 0 },
                    "like": { "count": 0 }
                }
            }
        });
        let dynamic = super::dynamic_item(&item).expect("直播推荐应能解析");
        assert_eq!(dynamic.kind, super::DynamicKind::Live);
        assert_eq!(dynamic.room_id, 22_084_735);
        assert_eq!(dynamic.title, "选填题技巧火热报名中");
        assert_eq!(dynamic.cover, "https://i0.hdslb.com/live.jpg");
        assert_eq!(dynamic.live_area, "教育学习");
        assert_eq!(dynamic.views, 758);
        assert_eq!(dynamic.pub_ts, 1_794_750_425);
    }

    #[test]
    fn 转发里的直播原动态解析房间() {
        let item = json!({
            "id_str": "10",
            "type": "DYNAMIC_TYPE_FORWARD",
            "modules": {
                "module_author": { "mid": 1_u64, "name": "转发者", "pub_time": "刚刚" },
                "module_dynamic": { "desc": { "text": "在播" }, "major": null }
            },
            "orig": {
                "id_str": "11",
                "type": "DYNAMIC_TYPE_LIVE",
                "modules": {
                    "module_author": { "mid": 2_u64, "name": "主播" },
                    "module_dynamic": {
                        "desc": null,
                        "major": {
                            "type": "MAJOR_TYPE_LIVE",
                            "live": {
                                "id": "21204307",
                                "title": "情感电台欢迎连麦",
                                "cover": "https://i0.hdslb.com/live.jpg",
                                "desc_first": "英雄联盟",
                                "desc_second": "2172人看过"
                            }
                        }
                    }
                }
            }
        });
        let dynamic = super::dynamic_item(&item).expect("转发应能解析");
        let orig = dynamic.orig.expect("应带出原直播");
        assert_eq!(orig.kind, super::DynamicKind::Live);
        assert_eq!(orig.room_id, 21_204_307);
        assert_eq!(orig.live_area, "英雄联盟");
        assert_eq!(orig.views, 2_172);
        assert_eq!(orig.title, "情感电台欢迎连麦");
    }

    #[test]
    fn 转发套转发保留中间层及原作() {
        let outer = json!({
            "id_str": "4",
            "type": "DYNAMIC_TYPE_FORWARD",
            "modules": {
                "module_author": { "mid": 1_u64, "name": "甲" },
                "module_dynamic": { "desc": { "text": "转" }, "major": null }
            },
            "orig": {
                "id_str": "5",
                "type": "DYNAMIC_TYPE_FORWARD",
                "modules": {
                    "module_author": { "mid": 2_u64, "name": "乙" },
                    "module_dynamic": { "desc": { "text": "再转" }, "major": null }
                },
                "orig": {
                    "id_str": "6",
                    "type": "DYNAMIC_TYPE_DRAW",
                    "modules": {
                        "module_author": { "mid": 3_u64, "name": "丙" },
                        "module_dynamic": {
                            "desc": null,
                            "major": { "type": "MAJOR_TYPE_OPUS", "opus": { "summary": { "text": "原图文" } } }
                        }
                    }
                }
            }
        });
        let dynamic = super::dynamic_item(&outer).expect("转发动态应能解析");
        assert_eq!(dynamic.kind, super::DynamicKind::Forward);
        let middle = dynamic.orig.unwrap();
        assert_eq!(middle.id, "5");
        assert_eq!(middle.text, "再转");
        assert_eq!(middle.orig.unwrap().text, "原图文");

        let mut deleted = outer;
        deleted["orig"]["orig"] = json!({ "type": "DYNAMIC_TYPE_NONE" });
        let dynamic = super::dynamic_item(&deleted).unwrap();
        assert_eq!(dynamic.text, "转");
        let middle = dynamic.orig.unwrap();
        assert_eq!(middle.id, "5");
        assert!(middle.orig.is_none());
    }

    #[test]
    fn 专栏动态带出cv号与封面() {
        let item = json!({
            "id_str": "7",
            "type": "DYNAMIC_TYPE_ARTICLE",
            "modules": {
                "module_author": { "mid": 946974_u64, "name": "写专栏的人" },
                "module_dynamic": {
                    "desc": null,
                    "major": {
                        "type": "MAJOR_TYPE_ARTICLE",
                        "article": {
                            "id": 123456_u64,
                            "title": "十一月听歌小结",
                            "desc": "\u{200b}这张专辑值得反复听",
                            "covers": ["http://i0.hdslb.com/read.jpg"]
                        }
                    }
                },
                "module_stat": {
                    "forward": { "count": 0 },
                    "comment": { "count": 1 },
                    "like": { "count": 9 }
                }
            }
        });
        let dynamic = super::dynamic_item(&item).expect("专栏动态应能解析");
        assert_eq!(dynamic.kind, super::DynamicKind::Article);
        assert_eq!(dynamic.article_id, "123456");
        assert_eq!(dynamic.title, "十一月听歌小结");
        assert_eq!(dynamic.text, "这张专辑值得反复听");
        assert_eq!(dynamic.cover, "https://i0.hdslb.com/read.jpg");
    }
}
