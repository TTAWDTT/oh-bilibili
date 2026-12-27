//! B 站接口适配层。
//!
//! 出门只有领域类型：`Track`、`TrackDetail`、`AudioStream`。
//! 这个 crate 之外的代码不会看到 bvid、cid、dash、fnval 这些词。

pub mod comments;
pub mod feed;
pub mod dash;
pub mod auth;
pub mod client;
pub mod media;
pub mod messages;
pub mod direct;
pub mod sync;
pub mod space;
pub mod space_catalog;
pub mod space_identity;
pub mod error;
pub mod search;
pub mod wbi;

pub use media::{validate_media_url, SafeMediaDnsResolver};

use bilimusic_model::{Millis, Quality, SearchQuery, Track, TrackKey};
use serde::{Deserialize, Serialize};

use crate::client::Client;
use crate::error::BiliError;
use crate::search::Candidate;

/// 把 B 站响应里的 `//`、`http://`、`https://` 地址统一规整为 `https://`。
/// 空串、缺主机名、含空白或非 HTTP(S) 地址返回 `None`，避免把脏串透传给前端或网络层。
pub(crate) fn clean_https_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return None;
    }
    let (rest, normalized) = if let Some(rest) = trimmed.strip_prefix("//") {
        (rest, format!("https://{rest}"))
    } else if trimmed
        .get(..7)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("http://"))
    {
        (&trimmed[7..], trimmed.to_string())
    } else if trimmed
        .get(..8)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("https://"))
    {
        (&trimmed[8..], trimmed.to_string())
    } else {
        return None;
    };
    if rest.starts_with(['/', '\\']) {
        return None;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('\\') {
        return None;
    }
    let mut url = reqwest::Url::parse(&normalized).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    if url.scheme() == "http" {
        url.set_scheme("https").ok()?;
    }
    Some(url.into())
}

/// 校验 B 站视频标识：`BV` 后接 10 位 ASCII 字母数字，或 `av` 后接 1..=20 位 ASCII 数字。
pub fn is_valid_video_id(id: &str) -> bool {
    if let Some(rest) = id.strip_prefix("BV") {
        rest.len() == 10 && rest.bytes().all(|b| b.is_ascii_alphanumeric())
    } else if let Some(rest) = id.strip_prefix("av") {
        (1..=20).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_digit())
    } else {
        false
    }
}

/// RFC 3986 标准查询参数百分号编码（不删 `!'()*`，用于非 WBI 签名的游标与令牌）。
pub(crate) fn percent_encode(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() * 3);
    for byte in raw.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn is_allowed_subtitle_url(url: &str, allowed_test_origin: Option<&str>) -> bool {
    if url.chars().any(char::is_whitespace) {
        return false;
    }
    let Ok(parsed) = reqwest::Url::parse(url) else {
        return false;
    };
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return false;
    }
    if allowed_test_origin
        .is_some_and(|origin| parsed.origin().ascii_serialization() == origin)
    {
        return true;
    }
    if parsed.scheme() != "https" {
        return false;
    }
    parsed.domain().is_some_and(|host| {
        host == "hdslb.com"
            || host.ends_with(".hdslb.com")
            || host == "biliimg.com"
            || host.ends_with(".biliimg.com")
            || host == "bilibili.com"
            || host.ends_with(".bilibili.com")
    })
}

/// 从字幕列表里筛掉无效与非 B 站域地址，并按指定语言 -> 中文优先 -> 首条可用轨挑出 https 地址。
fn pick_subtitle_url(
    list: &[serde_json::Value],
    lan: Option<&str>,
    allowed_test_origin: Option<&str>,
) -> Option<String> {
    let usable: Vec<(&serde_json::Value, String)> = list
        .iter()
        .filter_map(|s| {
            let raw = s["subtitle_url"].as_str()?.trim();
            if raw.is_empty() || raw.chars().any(char::is_whitespace) {
                return None;
            }
            let url = if let Some(origin) = allowed_test_origin {
                if reqwest::Url::parse(raw)
                    .ok()
                    .is_some_and(|u| u.origin().ascii_serialization() == origin)
                {
                    raw.to_owned()
                } else {
                    clean_https_url(raw)?
                }
            } else {
                clean_https_url(raw)?
            };
            is_allowed_subtitle_url(&url, allowed_test_origin).then_some((s, url))
        })
        .collect();
    let picked = match lan {
        Some(want) => usable.into_iter().find(|(s, _)| s["lan"].as_str() == Some(want)),
        None => usable
            .iter()
            .find(|(s, _)| s["lan"].as_str().unwrap_or("").starts_with("zh"))
            .cloned()
            .or_else(|| usable.into_iter().next()),
    };
    picked.map(|(_, url)| url)
}

/// 把 `MM:SS` 或 `HH:MM:SS` 时长文本解析成毫秒。
pub(crate) fn parse_duration_ms(raw: &str) -> Option<u64> {
    let mut parts = raw.trim().split(':');
    let first = parts.next()?.parse::<u64>().ok()?;
    let second = parts.next()?.parse::<u64>().ok()?;
    let secs = match (parts.next(), parts.next()) {
        (None, None) => first.checked_mul(60)?.checked_add(second)?,
        (Some(third), None) => {
            let third = third.parse::<u64>().ok()?;
            first
                .checked_mul(3600)?
                .checked_add(second.checked_mul(60)?)?
                .checked_add(third)?
        }
        _ => return None,
    };
    secs.checked_mul(1000)
}

/// 搜索间隔。
///
/// B 站的搜索限流是按窗口算请求数，不是按间隔：实测 350ms 连翻 30 页照样条条有货，
/// 一分钟内超过三十几页才开始回空。压间隔不增加总预算，只是让同样的页数更早到手——
/// 缓冲要在十秒内铺满，不然用户已经划到底了还在等下一页。
const SEARCH_INTERVAL: std::time::Duration = std::time::Duration::from_millis(400);
/// 取流间隔。
const PLAY_INTERVAL: std::time::Duration = std::time::Duration::from_millis(300);

/// 视频详情。B 站视频页右侧那栏的信息，我们只取不需要额外请求就能拿到的部分。
#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub struct VideoMeta {
    pub desc: String,
    pub pubdate: i64,
    pub views: u64,
    pub danmaku: u64,
    pub replies: u64,
    pub favorites: u64,
    pub coins: u64,
    pub shares: u64,
    pub likes: u64,
}

/// 搜索页热搜榜的一条。`keyword` 是真正拿去搜的词，`label` 是榜单上的展示名。
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct HotSearchItem {
    pub keyword: String,
    pub label: String,
    /// 榜单自带的角标图，可能为空。
    pub icon: String,
    pub heat: u64,
}

#[derive(Debug, Clone)]
pub struct TrackDetail {
    pub track: Track,
    pub cid: u64,
    pub aid: u64,
    pub meta: VideoMeta,
    /// 分P 列表。单 P 视频就是一条。
    pub pages: Vec<PageRef>,
    /// 这条视频所属的合集。B 站观看页右栏那一块「合集」。
    pub season: Option<SeasonRef>,
    /// 联合投稿的署名。单作者稿件为空；顺序与接口一致。
    pub staff: Vec<StaffMember>,
}

/// 联合投稿里的一个成员。`title` 是作者在这部作品里的角色，例如「作曲」「后期」。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StaffMember {
    pub mid: Option<u64>,
    pub name: String,
    pub face: Option<String>,
    pub title: String,
}

/// 一个合集。只有 `ugc_season` 存在的视频才有。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeasonRef {
    pub id: u64,
    pub work_count: Option<usize>,
    pub title: String,
    /// 合集里的每一集，顺序就是 B 站的播放顺序。
    pub episodes: Vec<SeasonEpisode>,
}

/// 合集里的一集。字段足够直接渲染成一列可点的条目。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SeasonEpisode {
    pub bvid: String,
    pub title: String,
    pub cover: Option<String>,
    pub duration_ms: u64,
    pub published_at: Option<u64>,
    pub views: Option<u64>,
}

/// 一条弹幕。`mode` 是 B 站的位置：1 滚动、4 底部、5 顶部。
///
/// 以前只留了时间/文本/颜色，顶部和底部弹幕就都被当成滚动弹幕横向飞了。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DanmakuLine {
    pub secs: f64,
    pub text: String,
    pub color: u32,
    pub mode: u32,
}

/// 一个分P。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PageRef {
    /// 从 1 开始的序号。
    pub no: u32,
    pub cid: u64,
    pub title: String,
    pub duration_ms: u64,
}

#[derive(Debug, Clone)]
pub struct AudioStream {
    pub quality: Quality,
    pub url: String,
    pub backup: Option<String>,
    pub bandwidth: u64,
}

pub struct Source {
    client: Client,
    /// 视频详情缓存（cid/aid 不会变）。
    ///
    /// 换歌时 detail 要花 150ms 外加一次限速等待，而同一首歌重复播很常见。
    /// 使用确定性 LRU 淘汰，避免长时间使用后无限增长。
    detail_cache: std::sync::Mutex<DetailCache>,
}

/// 详情缓存最多留这么多条。
const DETAIL_CACHE_MAX: usize = 128;

struct DetailCache {
    entries: std::collections::HashMap<String, TrackDetail>,
    order: std::collections::VecDeque<String>,
    max: usize,
}

impl Default for DetailCache {
    fn default() -> Self {
        Self::new(DETAIL_CACHE_MAX)
    }
}

impl DetailCache {
    fn new(max: usize) -> Self {
        Self {
            entries: std::collections::HashMap::new(),
            order: std::collections::VecDeque::new(),
            max: max.max(1),
        }
    }

    fn touch(&mut self, key: &str) {
        self.order.retain(|existing| existing != key);
        self.order.push_back(key.to_owned());
    }

    fn get(&mut self, key: &str) -> Option<TrackDetail> {
        let value = self.entries.get(key).cloned()?;
        self.touch(key);
        Some(value)
    }

    fn insert(&mut self, key: String, value: TrackDetail) {
        if self.entries.contains_key(&key) {
            self.entries.insert(key.clone(), value);
            self.touch(&key);
            return;
        }
        while self.entries.len() >= self.max {
            let Some(oldest) = self.order.pop_front() else {
                break;
            };
            self.entries.remove(&oldest);
        }
        self.order.push_back(key.clone());
        self.entries.insert(key, value);
    }
}
const SEARCH_PAGE_SIZE: usize = 50;

/// 弹幕正文是 XML 文本，`<` `>` `&` 都以实体出现。
///
/// 不解码的话，弹幕里的 `>ᗜ<` 会原样显示成 `&gt;ᗜ&lt;`。
fn xml_unescape(text: &str) -> String {
    if !text.contains('&') {
        return text.to_string();
    }
    text.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        // `&amp;` 放最后：`&amp;lt;` 这类转义过的字面量不该被二次解开。
        .replace("&amp;", "&")
}

fn xml_attr<'a>(attrs: &'a str, name: &str) -> Option<&'a str> {
    let bytes = attrs.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let key_start = i;
        while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'=' {
            i += 1;
        }
        let key = &attrs[key_start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() {
            return None;
        }
        let quote = bytes[i];
        if quote != b'"' && quote != b'\'' {
            continue;
        }
        i += 1;
        let val_start = i;
        while i < bytes.len() && bytes[i] != quote {
            i += 1;
        }
        let val = &attrs[val_start..i];
        if i < bytes.len() {
            i += 1;
        }
        if key == name {
            return Some(val);
        }
    }
    None
}

fn danmaku_heat_buckets(items: &[DanmakuLine], buckets: usize, duration_ms: u64) -> Vec<u32> {
    let duration = if duration_ms > 0 {
        duration_ms as f64 / 1000.0
    } else {
        items
            .iter()
            .map(|line| line.secs)
            .filter(|secs| secs.is_finite() && *secs >= 0.0)
            .fold(1.0_f64, f64::max)
    };
    let mut heat = vec![0; buckets];
    if buckets == 0 || !duration.is_finite() || duration <= 0.0 {
        return heat;
    }
    for line in items {
        if !line.secs.is_finite() || line.secs < 0.0 {
            continue;
        }
        let index = ((line.secs / duration) * (buckets as f64 - 1.0)).round() as usize;
        heat[index.min(buckets - 1)] += 1;
    }
    heat
}

#[cfg(test)]
#[tokio::test]
async fn 主评论续页游标含引号_json_时仍编码为合法_pagination_str() {
    use std::sync::{Arc, Mutex};
    let captured = Arc::new(Mutex::new(None::<String>));
    let seen = captured.clone();
    let client = client::http_tests::local_client(move |path, _, _| match path {
        "/x/frontend/finger/spi" => (200, vec![], r#"{"code":0,"data":{"b_3":"guest"}}"#.into()),
        "/x/web-interface/nav" => (
            200,
            vec![],
            serde_json::json!({
                "code": 0,
                "data": {"wbi_img": {
                    "img_url": format!("https://img.invalid/{}.png", "a".repeat(32)),
                    "sub_url": format!("https://img.invalid/{}.png", "b".repeat(32)),
                }}
            })
            .to_string(),
        ),
        path if path.starts_with("/x/web-interface/wbi/view?") => (
            200,
            vec![],
            r#"{"code":0,"data":{"aid":999,"title":"t","cid":1,"duration":60,"pages":[{"page":1,"cid":1,"part":"p1","duration":60}]}}"#
                .into(),
        ),
        path if path.starts_with("/x/v2/reply/wbi/main?") => {
            *seen.lock().unwrap() = Some(path.to_owned());
            (
                200,
                vec![],
                r#"{"code":0,"data":{"cursor":{"all_count":1,"is_end":true,"pagination_reply":{}},"replies":[]}}"#
                    .into(),
            )
        }
        other => panic!("意外请求：{other}"),
    })
    .await;
    let source = Source::with_client(client);
    let cursor = r#"{"type":1,"direction":1,"data":{"cursor":2}}"#;
    source
        .comments(&TrackKey::from_provider("BV1CURSOR"), Some(cursor), true)
        .await
        .unwrap();
    let req = captured.lock().unwrap().clone().expect("应当请求主评论接口");
    let url = reqwest::Url::parse(&format!("http://localhost{req}")).unwrap();
    let pagination = url
        .query_pairs()
        .find(|(k, _)| k == "pagination_str")
        .map(|(_, v)| v.into_owned())
        .expect("缺少 pagination_str");
    let parsed: serde_json::Value = serde_json::from_str(&pagination).expect("pagination_str 必须是合法 JSON");
    assert_eq!(parsed["offset"].as_str(), Some(cursor));
}

#[cfg(test)]
#[test]
fn 弹幕热度使用完整分集时长() {
    let items = [DanmakuLine { secs: 120.0, text: "弹幕".into(), color: 0, mode: 1 }];
    assert_eq!(danmaku_heat_buckets(&items, 11, 600_000), [0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0]);
    assert_eq!(danmaku_heat_buckets(&items, 11, 0), [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1]);
}

impl Source {
    /// 只建立本地状态，不碰网络。指纹与登录态由 [`Source::refresh_session`]
    /// 或第一次业务请求按需补上。
    pub fn new() -> Result<Source, BiliError> {
        Ok(Self::with_client(Client::new()?))
    }

    fn with_client(client: Client) -> Self {
        Self {
            client,
            detail_cache: Default::default(),
        }
    }

    #[cfg(feature = "test-fixtures")]
    pub async fn local_fixture(
        respond: impl FnMut(&str, &str, &str) -> (u16, Vec<&'static str>, String) + Send + 'static,
    ) -> (Self, String) {
        let client = client::http_tests::local_client(respond).await;
        let origin = client.endpoint(client::API, "");
        (Self::with_client(client), origin)
    }

    #[cfg(feature = "test-fixtures")]
    pub fn unreachable_fixture() -> Self {
        Self::with_client(client::Client::unreachable_client())
    }

    pub fn is_logged_in(&self) -> bool {
        self.client.is_logged_in()
    }

    /// 断网冷启动时 nav 尚未返回，已保存的会话仍能读回本账号的本地资料。
    pub fn local_account_mid(&self) -> Option<u64> {
        self.nav().mid.or_else(|| {
            self.client
                .cookie_value("SESSDATA")
                .filter(|s| !s.is_empty())?;
            self.client.cookie_value("DedeUserID")?.parse().ok()
        })
    }

    pub fn nav(&self) -> client::NavState {
        self.client.nav_snapshot()
    }

    /// 拉一次设备指纹与 nav。登录态和 wbi 密钥都靠它，失败时返回原始网络错误。
    pub async fn refresh_session(&self) -> Result<client::NavState, BiliError> {
        self.client.refresh_nav().await
    }

    pub async fn refresh_session_and_save<F, Fut>(
        &self,
        persist_and_commit: F,
    ) -> Result<client::NavState, BiliError>
    where
        F: FnOnce(client::PendingSessionRotation) -> Fut,
        Fut: std::future::Future<Output = bool>,
    {
        let _ = self.client.renew_session(persist_and_commit).await;
        self.refresh_session().await
    }

    pub fn commit_rotated_session(
        &self,
        pending: client::PendingSessionRotation,
        save: impl FnOnce(&client::SessionCookies) -> std::io::Result<()>,
    ) -> bool {
        self.client.commit_rotated_session(pending, save)
    }

    /// 搜索并排序。返回的 Track 里已经不含任何 B 站标识。
    pub async fn search(&self, query: &SearchQuery) -> Result<Vec<Track>, BiliError> {
        self.search_ordered(query, bilimusic_model::SearchOrder::TotalRank)
            .await
    }

    /// 带排序的搜索。B 站的 order 参数：click 最多播放、pubdate 最新发布、dm 最多弹幕。
    pub async fn search_ordered(
        &self,
        query: &SearchQuery,
        order: bilimusic_model::SearchOrder,
    ) -> Result<Vec<Track>, BiliError> {
        self.search_in_partition(query, order, None).await
    }

    /// 带分区搜索。
    ///
    /// `tid` 是 B 站的一级分区 id（音乐 3、动画 1、游戏 4…），交给接口的 `tids` 参数，
    /// 它会返回该分区下所有子分区的结果。实测有效——之前以为 `tids` 失效，
    /// 实际是撞上限流返回空列表。
    pub async fn search_in_partition(
        &self,
        query: &SearchQuery,
        order: bilimusic_model::SearchOrder,
        tid: Option<u32>,
    ) -> Result<Vec<Track>, BiliError> {
        self.search_scoped(query, order, tid, None).await
    }

    /// 带分区与时长的搜索。
    ///
    /// `duration`：1 = 10 分钟以下，2 = 10~30 分钟，3 = 30~60 分钟，4 = 60 分钟以上。
    pub async fn search_scoped(
        &self,
        query: &SearchQuery,
        order: bilimusic_model::SearchOrder,
        tid: Option<u32>,
        duration: Option<u32>,
    ) -> Result<Vec<Track>, BiliError> {
        Ok(self.search_page(query, order, tid, duration).await?.tracks)
    }

    pub async fn search_page(
        &self,
        query: &SearchQuery,
        order: bilimusic_model::SearchOrder,
        tid: Option<u32>,
        duration: Option<u32>,
    ) -> Result<bilimusic_model::SearchPage, BiliError> {
        let mut params = vec![
            ("search_type", "video".to_string()),
            ("keyword", query.keyword().to_string()),
            ("page", query.page().to_string()),
            // 接口上限就是 50（实测 50 条全带封面）。一次取满，
            // 列表深预取时少跑几轮往返。
            ("page_size", SEARCH_PAGE_SIZE.to_string()),
        ];
        if let Some(tid) = tid {
            params.push(("tids", tid.to_string()));
        }
        if let Some(d) = duration.filter(|d| (1..=4).contains(d)) {
            params.push(("duration", d.to_string()));
        }
        if let Some(order_param) = order.as_param() {
            params.push(("order", order_param.to_string()));
        }
        let value = self
            .client
            .signed_get(
                &format!("{}/x/web-interface/wbi/search/type", client::API),
                params,
                SEARCH_INTERVAL,
            )
            .await?;

        let candidates = wire::search_candidates(&value)?;
        // 只有当用户没指定排序（综合）时才按标题匹配重排；
        // 选了「最多播放/最新发布/最多弹幕」就尊重 B 站给的顺序。
        let ordered = match order {
            bilimusic_model::SearchOrder::TotalRank => search::rank(query.keyword(), candidates),
            _ => search::dedupe(candidates),
        };
        Ok(bilimusic_model::SearchPage {
            tracks: ordered.iter().map(search::to_track).collect(),
            page: query.page(),
            has_more: wire::search_has_more(&value["data"], query.page()),
        })
    }

    /// 用 TrackKey 换回 cid 与 aid。TrackKey 只在这个 crate 里被解释。
    pub async fn detail(&self, key: &TrackKey) -> Result<TrackDetail, BiliError> {
        let bvid = key.as_opaque();
        if let Some(hit) = self
            .detail_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(bvid)
        {
            return Ok(hit);
        }
        self.refresh_detail(key).await
    }

    pub async fn refresh_detail(&self, key: &TrackKey) -> Result<TrackDetail, BiliError> {
        let bvid = key.as_opaque().to_owned();
        let value = self
            .client
            .signed_get_play(
                &self.client.endpoint(client::API, "/x/web-interface/wbi/view"),
                vec![("bvid", bvid.clone())],
                PLAY_INTERVAL,
            )
            .await?;
        let detail = wire::track_detail(&value, key)?;
        self.detail_cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(bvid, detail.clone());
        Ok(detail)
    }

    /// 取流。返回的 URL 带签名会过期，不要长期缓存。
    pub async fn streams(&self, detail: &TrackDetail) -> Result<Vec<AudioStream>, BiliError> {
        let value = self
            .client
            .signed_get_play(
                &self.client.endpoint(client::API, "/x/player/wbi/playurl"),
                vec![
                    ("bvid", detail.track.key.as_opaque().to_string()),
                    ("cid", detail.cid.to_string()),
                    ("fnval", "16".to_string()),
                    ("fourk", "1".to_string()),
                    ("platform", "pc".to_string()),
                ],
                PLAY_INTERVAL,
            )
            .await?;
        wire::audio_streams(&value)
    }

    pub async fn login_qr(&self) -> Result<auth::QrChallenge, BiliError> {
        self.client.qrcode_generate().await
    }

    pub async fn poll_qr(&self, key: &str) -> Result<auth::QrStatus, BiliError> {
        let status = self.client.qrcode_poll(key).await?;
        if status == auth::QrStatus::Confirmed {
            self.client.bump_auth_epoch();
            // 登录已经成功，nav 刷新失败不该把这次扫码判成失败；
            // 下一次业务请求还会按需补指纹与登录态。
            let _ = self.client.refresh_nav().await;
        }
        Ok(status)
    }

    pub async fn logout(&self) {
        self.clear_cookies_sync();
    }

    pub fn clear_cookies_sync(&self) {
        self.client.clear_cookies();
    }

    /// 喜欢：登录后用 aid 点赞；游客直接拒绝。
    pub async fn set_like(&self, key: &TrackKey, on: bool) -> Result<(), BiliError> {
        let detail = self.detail(key).await?;
        self.client.like_video(detail.aid, on).await
    }

    /// 一条视频在当前账号里的点赞/收藏/投币状态。
    pub async fn relation_state(&self, key: &TrackKey) -> Result<(bool, bool, u32), BiliError> {
        // 用 bvid 就够，不必先取 detail——省一次请求
        self.client.relation_state(&key.as_opaque()).await
    }

    /// UP 主投稿。
    pub async fn space_videos(
        &self,
        mid: u64,
        page: u32,
        order: &str,
    ) -> Result<(Vec<Track>, u32), BiliError> {
        self.search_space_videos(mid, page, order, "").await
    }

    pub async fn search_space_videos(
        &self, mid: u64, page: u32, order: &str, keyword: &str,
    ) -> Result<(Vec<Track>, u32), BiliError> {
        self.client.space_videos(mid, page, order, keyword).await
    }

    /// UP 主粉丝与关注数。
    pub async fn space_stat(&self, mid: u64) -> Result<(u64, u64), BiliError> {
        self.client.space_stat(mid).await
    }

    /// 我关注的人。
    pub async fn following(&self, page: u32) -> Result<(Vec<sync::Followed>, u32), BiliError> {
        self.client.following(page).await
    }

    /// 关注动态。
    pub async fn dynamic_feed(
        &self,
        offset: Option<String>,
    ) -> Result<sync::DynamicPage, BiliError> {
        self.client.dynamic_feed(offset).await
    }

    pub async fn space_dynamics(&self, mid: u64, offset: Option<String>) -> Result<sync::DynamicPage, BiliError> {
        self.client.space_dynamics(mid, offset).await
    }

    pub async fn message_unread(&self) -> Result<messages::MessageUnread, BiliError> {
        self.client.message_unread().await
    }

    pub async fn messages(
        &self,
        kind: messages::MessageKind,
        cursor: Option<String>,
        page: u32,
    ) -> Result<messages::MessagePage, BiliError> {
        self.client.messages(kind, cursor, page).await
    }

    /// 稍后再看列表。
    pub async fn watch_later_list(&self) -> Result<Vec<Track>, BiliError> {
        Ok(self.watch_later_entries().await?.into_iter().map(|entry| entry.track).collect())
    }

    pub async fn watch_later_entries(&self) -> Result<Vec<sync::WatchLaterEntry>, BiliError> {
        self.client.watch_later_tracks().await
    }

    /// 上报观看进度。未登录时返回 Err，调用方忽略即可。
    pub async fn report_progress(
        &self,
        key: &TrackKey,
        cid: Option<u64>,
        played_secs: u64,
        start_ts: u64,
    ) -> Result<(), BiliError> {
        let detail = self.detail(key).await?;
        self.client
            .report_progress(detail.aid, cid.unwrap_or(detail.cid), played_secs, start_ts)
            .await
    }

    /// UP 主名片（粉丝数、签名、认证）。
    pub async fn author_card(&self, mid: u64) -> Result<crate::sync::AuthorCard, BiliError> {
        self.client.author_card(mid).await
    }

    /// 收藏夹列表。
    pub async fn fav_folders(&self) -> Result<Vec<sync::FavFolder>, BiliError> {
        self.client.fav_folders(false).await
    }

    pub async fn all_fav_folders(&self) -> Result<Vec<sync::FavFolder>, BiliError> {
        self.client.fav_folders(true).await
    }

    /// 收藏夹列表页的四宫格封面。
    pub async fn fav_covers(&self, folder_id: i64, limit: u32) -> Result<Vec<String>, BiliError> {
        self.client.fav_covers(folder_id, limit).await
    }

    /// 我赞过的视频。
    pub async fn liked_videos(&self) -> Result<Vec<Track>, BiliError> {
        self.client.liked_videos().await
    }

    /// 视频标签。
    pub async fn video_tags(&self, bvid: &str) -> Result<Vec<String>, BiliError> {
        self.client.video_tags(bvid).await
    }

    /// 评论表情面板。
    pub async fn comment_emotes(&self) -> Result<Vec<(String, String)>, BiliError> {
        self.client.comment_emotes().await
    }

    /// 搜 UP 主。
    pub async fn search_users(
        &self,
        keyword: &str,
        page: u32,
    ) -> Result<Vec<sync::UserHit>, BiliError> {
        self.client.search_users(keyword, page).await
    }

    /// 排行榜。
    pub async fn ranking(&self, rid: u32) -> Result<Vec<Track>, BiliError> {
        self.client.ranking(rid).await
    }

    /// 分区最新投稿。
    pub async fn region_new(&self, rid: u32, page: u32) -> Result<Vec<Track>, BiliError> {
        self.client.region_new(rid, page).await
    }

    pub async fn discovery_regions(&self) -> Result<Vec<sync::DiscoveryRegion>, BiliError> {
        self.client.discovery_regions().await
    }

    pub async fn discovery_region_feed(&self, rid: u32, page: u32) -> Result<Vec<Track>, BiliError> {
        self.client.discovery_region_feed(rid, page).await
    }

    /// 正在直播的房间。
    pub async fn live_rooms(&self, count: u32, page: u32) -> Result<Vec<sync::LiveRoom>, BiliError> {
        self.client.live_rooms(count, page).await
    }

    /// 番剧排行。
    pub async fn bangumi_rank(
        &self,
        count: usize,
        season_type: u32,
    ) -> Result<Vec<sync::BangumiItem>, BiliError> {
        self.client.bangumi_rank(count, season_type).await
    }

    /// 当前账号的追番。
    pub async fn followed_bangumi(&self, page: u32) -> Result<(Vec<sync::BangumiItem>, u32), BiliError> {
        self.client.followed_bangumi(page).await
    }

    /// 番剧更新表（周一…周日）。
    pub async fn bangumi_timeline(&self) -> Result<Vec<sync::BangumiDay>, BiliError> {
        self.client.bangumi_timeline().await
    }

    /// 综合热门。第二个返回值表示后面还有没有更早的稿件，第三个是按 bvid 对齐的小标签。
    pub async fn popular(
        &self,
        page: u32,
    ) -> Result<(Vec<Track>, bool, std::collections::HashMap<String, String>), BiliError> {
        self.client.popular(page).await
    }

    /// 每周必看：期数列表（公开接口，不需要 wbi）。
    pub async fn weekly_issues(&self) -> Result<Vec<sync::WeeklyIssue>, BiliError> {
        self.client.weekly_issues().await
    }

    /// 每周必看：某一期的片单。
    pub async fn weekly_issue(&self, number: u32) -> Result<sync::WeeklyIssuePage, BiliError> {
        self.client.weekly_issue(number).await
    }

    /// 单期原始响应，只给调试与探针用。
    pub async fn weekly_issue_raw(&self, number: u32) -> Result<serde_json::Value, BiliError> {
        self.client.weekly_issue_raw(number).await
    }

    /// 入站必刷：标题、官方文案与每条视频的推荐语。
    pub async fn precious(&self) -> Result<(String, String, Vec<sync::PreciousItem>), BiliError> {
        self.client.precious().await
    }

    /// 观看页的元信息：在看人数 + 可用的字幕轨（同一个响应，只请求一次）。
    pub async fn video_meta(&self, bvid: &str, cid: u64) -> Result<sync::VideoMeta, BiliError> {
        self.client.video_meta(bvid, cid).await
    }

    /// 这条视频的 AI 总结；没有总结的稿件返回 None。
    pub async fn video_summary(
        &self,
        bvid: &str,
        cid: u64,
        up_mid: u64,
    ) -> Result<Option<sync::VideoSummary>, BiliError> {
        self.client.video_summary(bvid, cid, up_mid).await
    }

    /// 取一条字幕轨的全部台词。`lan` 传 `None` 时优先中文。
    pub async fn subtitle_cues(
        &self,
        key: &TrackKey,
        cid: Option<u64>,
        lan: Option<&str>,
    ) -> Result<Vec<sync::SubtitleCue>, BiliError> {
        // 字幕挂在每一 P 上，`detail.cid` 是第一 P。不给 cid 时才退回它。
        let cid = match cid {
            Some(cid) => cid,
            None => self.detail(key).await?.cid,
        };
        let value = self
            .client
            .signed_get_play(
                &self.client.endpoint(client::API, "/x/player/wbi/v2"),
                vec![
                    ("bvid", key.as_opaque().to_string()),
                    ("cid", cid.to_string()),
                ],
                PLAY_INTERVAL,
            )
            .await?;
        let list = value["data"]["subtitle"]["subtitles"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        let Some(absolute) = pick_subtitle_url(&list, lan, self.client.test_origin()) else {
            return Ok(Vec::new());
        };
        // 正文在 CDN 上，是静态 JSON，不跟 B 站接口挤同一条串行闸门。
        let body = self
            .client
            .get_json(&absolute, std::time::Duration::ZERO)
            .await?;
        Ok(body["body"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        let from = item["from"].as_f64()?.max(0.0);
                        let to = item["to"].as_f64().unwrap_or(from).max(from);
                        let text = item["content"].as_str()?.trim().to_string();
                        if text.is_empty() {
                            return None;
                        }
                        Some(sync::SubtitleCue {
                            at_ms: (from * 1000.0).round() as u64,
                            end_ms: (to * 1000.0).round() as u64,
                            text,
                        })
                    })
                    .collect()
            })
            .unwrap_or_default())
    }

    /// 进度条悬停预览的缩略图。
    pub async fn video_shots(&self, bvid: &str, cid: u64) -> Result<sync::VideoShots, BiliError> {
        self.client.video_shots(bvid, cid).await
    }

    /// 把一条视频从指定收藏夹移出。
    pub async fn unfav_from(&self, key: &TrackKey, folder: i64) -> Result<(), BiliError> {
        let detail = self.detail(key).await?;
        self.client.set_favorite(detail.aid, folder, false).await
    }

    /// 收藏夹内容，转成 Track。
    pub async fn fav_tracks(&self, folder_id: i64, page: u32) -> Result<sync::FavTrackPage, BiliError> {
        // 列表接口已经带齐字段，不再逐条查详情
        self.client.fav_tracks(folder_id, page).await
    }

    /// 这条视频是否已在稍后再看里。
    pub async fn in_watch_later(&self, key: &TrackKey) -> Result<bool, BiliError> {
        let detail = self.detail(key).await?;
        Ok(self.client.watch_later().await?.contains(&detail.aid))
    }

    /// 加入或移出稍后再看。
    pub async fn set_watch_later(&self, key: &TrackKey, on: bool) -> Result<(), BiliError> {
        let detail = self.detail(key).await?;
        if on {
            self.client.watch_later_add(detail.aid).await
        } else {
            self.client.watch_later_remove(detail.aid).await
        }
    }

    /// 关注 UP 主。
    pub async fn set_follow(&self, mid: u64, on: bool) -> Result<(), BiliError> {
        self.client.follow(mid, on).await
    }

    /// 当前账号是否已关注这个 UP 主。
    pub async fn is_following(&self, mid: u64) -> Result<bool, BiliError> {
        self.client.is_following(mid).await
    }

    /// 批量查关注状态，顺序与入参一致。
    pub async fn relation_followed_many(
        &self,
        mids: &[u64],
    ) -> Result<Vec<(u64, bool)>, BiliError> {
        self.client.relation_followed_many(mids).await
    }

    /// 投币。三连里的「币」，和点赞是同一次操作的两个动作。
    pub async fn add_coin(&self, key: &TrackKey, count: u8, also_like: bool) -> Result<(), BiliError> {
        let detail = self.detail(key).await?;
        self.client.add_coin(detail.aid, count, also_like).await
    }

    /// 收藏：落到固定名字的收藏夹，没有就建。
    /// 收藏。`folder` 为 None 时收进默认收藏夹「哔哩哔哩 music」。
    pub async fn set_favorite(
        &self,
        key: &TrackKey,
        on: bool,
        folder: Option<i64>,
    ) -> Result<(), BiliError> {
        let detail = self.detail(key).await?;
        let folder = match folder {
            Some(id) => id,
            None => self.client.ensure_fav_folder(sync::DEFAULT_FOLDER).await?,
        };
        self.client.set_favorite(detail.aid, folder, on).await
    }

    /// 发一条弹幕。`progress_ms` 是它出现在视频里的时刻。
    pub async fn send_danmaku(
        &self,
        key: &TrackKey,
        cid: Option<u64>,
        text: &str,
        progress_ms: u64,
        mode: u64,
        color: u32,
    ) -> Result<(), BiliError> {
        // 多 P 视频的弹幕按 P 分池，`detail.cid` 是第一 P。不给 cid 时才退回它。
        let cid = match cid {
            Some(cid) => cid,
            None => self.detail(key).await?.cid,
        };
        self.client
            .send_danmaku(cid, &key.as_opaque(), text, progress_ms, mode, color)
            .await
    }

    /// B 站字幕。作为歌词的第三级来源：视频没挂字幕就返回空。
    pub async fn subtitles(&self, key: &TrackKey) -> Result<Vec<(u64, String)>, BiliError> {
        let detail = self.detail(key).await?;
        // 字幕属于播放链路（歌词要用），走播放专用闸门：
        // 通用闸门是全局串行的，会被弹幕、相关推荐这些后台请求堵住，
        // 实测歌词因此拖到 8.9 秒。
        let value = self
            .client
            .signed_get_play(
                &self.client.endpoint(client::API, "/x/player/wbi/v2"),
                vec![
                    ("bvid", key.as_opaque().to_string()),
                    ("cid", detail.cid.to_string()),
                ],
                PLAY_INTERVAL,
            )
            .await?;

        let Some(list) = value["data"]["subtitle"]["subtitles"].as_array() else {
            return Ok(Vec::new());
        };
        let Some(absolute) = pick_subtitle_url(list, None, self.client.test_origin()) else {
            return Ok(Vec::new());
        };
        // 字幕正文在 CDN 上（aisubtitle.hdslb.com），是静态 JSON，
        // 不该和 B 站接口挤同一条串行闸门——实测被挤到 6 秒。
        let body = self
            .client
            .get_json(&absolute, std::time::Duration::ZERO)
            .await?;
        Ok(wire::subtitle_lines(&body))
    }

    /// 取一屏推荐。风控随时可能拒绝，失败就返回空列表，界面显示「换一批」。
    pub async fn home_feed(&self, fresh: u32) -> Result<Vec<Track>, BiliError> {
        let value = self
            .client
            .signed_get(
                &format!("{}/x/web-interface/wbi/index/top/feed/rcmd", client::API),
                vec![
                    // 一次取 30 条（接口上限）：只取 12 条时界面补齐两屏要连发三次，
                    // 用户每次划过一屏都要等一轮网络往返。
                    ("ps", "30".to_string()),
                    ("fresh_type", "3".to_string()),
                    ("fresh_idx", fresh.to_string()),
                    ("feed_version", "V8".to_string()),
                ],
                std::time::Duration::from_millis(600),
            )
            .await?;
        Ok(crate::feed::items_from(&value))
    }

    /// 取一页评论。aid 来自详情，评论区只读，失败就返回空页。
    ///
    /// 走 `x/v2/reply/wbi/main`：游标翻页，参数和 B 站桌面端一致。老接口
    /// `x/v2/reply?pn=` 连翻几页就会被风控拦下。
    pub async fn comments(
        &self,
        key: &TrackKey,
        cursor: Option<&str>,
        hot: bool,
    ) -> Result<crate::comments::CommentPage, BiliError> {
        let detail = self.detail(key).await?;
        // 3 是「按热度」，2 是「按时间」，和桌面端 `mode` 一致。
        let mode = if hot { "3" } else { "2" };
        let offset = cursor.unwrap_or("");
        let value = self
            .client
            .signed_get(
                &self.client.endpoint(client::API, "/x/v2/reply/wbi/main"),
                vec![
                    ("type", "1".to_string()),
                    ("oid", detail.aid.to_string()),
                    ("mode", mode.to_string()),
                    (
                        "pagination_str",
                        serde_json::json!({ "offset": offset }).to_string(),
                    ),
                    ("plat", "1".to_string()),
                    ("web_location", "1315875".to_string()),
                ],
                std::time::Duration::from_millis(400),
            )
            .await?;
        Ok(crate::comments::cursor_page_from(&value, cursor.is_none()))
    }

    /// 取一页楼中楼。`root` 是一级评论的 rpid，`cursor` 是上一页的 `next`，
    /// 第一页传 None。
    ///
    /// 走 `x/v2/reply/detail`：B 站桌面端的楼中楼列表就是它，翻页靠 `pagination_str`
    /// 里的不透明游标。老的 `reply/reply?pn=` 是页码协议。官方的 `dialog/cursor`
    /// 只返回某一条二级评论的对话分支（`dialog` 传一级 rpid 会回空），拿它列整栋楼
    /// 并不对。
    pub async fn comment_replies(
        &self,
        key: &TrackKey,
        root: &str,
        cursor: Option<&str>,
    ) -> Result<crate::comments::CommentPage, BiliError> {
        let root_id: u64 = root
            .parse()
            .map_err(|_| BiliError::Parse("评论编号无效".into()))?;
        let detail = self.detail(key).await?;
        let offset = cursor.unwrap_or("");
        let pagination =
            crate::percent_encode(&serde_json::json!({ "offset": offset }).to_string());
        let value = self
            .client
            .get_json(
                &self.client.endpoint(
                    client::API,
                    &format!(
                        "/x/v2/reply/detail?type=1&oid={}&root={}&pagination_str={}&plat=1",
                        detail.aid, root_id, pagination
                    ),
                ),
                std::time::Duration::from_millis(400),
            )
            .await?;
        Ok(crate::comments::detail_page_from(&value))
    }

    /// 取一页「查看对话」。`root` 是一级评论 rpid，`dialog` 是分支里某条
    /// 二级评论的 rpid；`cursor` 是上一页的 `next`，第一页传 None。
    ///
    /// 走官方 `x/v2/reply/dialog/cursor`：它按一条对话分支翻页，和楼中楼列表
    /// 的 `reply/detail` 是两件事。`dialog` 必须指向真实二级评论，传一级 rpid 回空。
    pub async fn comment_dialog(
        &self,
        key: &TrackKey,
        root: &str,
        dialog: &str,
        cursor: Option<&str>,
    ) -> Result<crate::comments::CommentPage, BiliError> {
        let root_id: u64 = root
            .parse()
            .map_err(|_| BiliError::Parse("评论编号无效".into()))?;
        let dialog_id: u64 = dialog
            .parse()
            .map_err(|_| BiliError::Parse("对话编号无效".into()))?;
        let detail = self.detail(key).await?;
        let offset = cursor.unwrap_or("");
        let pagination =
            crate::percent_encode(&serde_json::json!({ "offset": offset }).to_string());
        let value = self
            .client
            .get_json(
                &self.client.endpoint(
                    client::API,
                    &format!(
                        "/x/v2/reply/dialog/cursor?type=1&oid={}&root={}&dialog={}&size=20&pagination_str={}&plat=1",
                        detail.aid, root_id, dialog_id, pagination
                    ),
                ),
                std::time::Duration::from_millis(400),
            )
            .await?;
        Ok(crate::comments::dialog_page_from(&value))
    }

    pub async fn search_suggest(&self, term: &str) -> Result<Vec<String>, BiliError> {
        self.client.search_suggest(term).await
    }

    /// 搜索页的热搜榜。B 站搜索页左栏就是这份榜单，带名次。
    ///
    /// 游客也能拿到，不需要登录；失败就返回空表，由界面退回内置建议。
    pub async fn hot_search(&self) -> Result<Vec<HotSearchItem>, BiliError> {
        let value = self
            .client
            .get_json_allowing_guest(
                &format!("{}/x/web-interface/search/square?limit=12", client::API),
                std::time::Duration::from_millis(400),
            )
            .await?;
        let list = value["data"]["trending"]["list"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        let raw_keyword = item["keyword"].as_str().unwrap_or("");
                        let raw_label = item["show_name"].as_str().unwrap_or("");
                        let keyword = if raw_keyword.is_empty() { raw_label } else { raw_keyword };
                        let label = if raw_label.is_empty() { raw_keyword } else { raw_label };
                        if keyword.is_empty() && label.is_empty() {
                            return None;
                        }
                        Some(HotSearchItem {
                            keyword: keyword.to_string(),
                            label: label.to_string(),
                            icon: item["icon"]
                                .as_str()
                                .and_then(clean_https_url)
                                .unwrap_or_default(),
                            heat: item["heat_score"].as_u64().unwrap_or(0),
                        })
                    })
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        Ok(list)
    }

    /// 发一条评论，或回复某一条。
    ///
    /// 回复时 `root` 是楼中楼的根评论，`parent` 是被回复的那条；不传就是一级评论。
    /// 两个 id 都是 `rpid_str`，B 站把它当字符串处理，转成数字会溢出。
    pub async fn comment_add(
        &self,
        key: &TrackKey,
        text: &str,
        root: Option<&str>,
        parent: Option<&str>,
    ) -> Result<String, BiliError> {
        let detail = self.detail(key).await?;
        let csrf = self
            .client
            .csrf()
            .ok_or_else(|| BiliError::NeedsLogin("没有 bili_jct".into()))?;
        let mut body = vec![
            ("type", "1".to_string()),
            ("oid", detail.aid.to_string()),
            ("message", text.to_string()),
            ("plat", "1".to_string()),
            ("csrf", csrf),
        ];
        if let Some(root_id) = root {
            body.push(("root", root_id.to_string()));
            body.push(("parent", parent.unwrap_or(root_id).to_string()));
        }
        let value = self
            .client
            .post_form(&format!("{}/x/v2/reply/add", client::API), body)
            .await?;
        // 返回新评论的 rpid，界面拿它在列表里认出自己刚发的那条。
        Ok(value["data"]["rpid_str"]
            .as_str()
            .map(str::to_string)
            .or_else(|| value["data"]["rpid"].as_i64().map(|v| v.to_string()))
            .unwrap_or_default())
    }

    /// 删掉自己发的一条评论。别人的评论会被服务端拒绝。
    pub async fn comment_del(&self, key: &TrackKey, rpid: &str) -> Result<(), BiliError> {
        let detail = self.detail(key).await?;
        let csrf = self
            .client
            .csrf()
            .ok_or_else(|| BiliError::NeedsLogin("没有 bili_jct".into()))?;
        self.client
            .post_form(
                &format!("{}/x/v2/reply/del", client::API),
                vec![
                    ("type", "1".to_string()),
                    ("oid", detail.aid.to_string()),
                    ("rpid", rpid.to_string()),
                    ("csrf", csrf),
                ],
            )
            .await?;
        Ok(())
    }

    /// 给一条评论点赞或取消点赞。
    pub async fn comment_like(
        &self,
        key: &TrackKey,
        rpid: &str,
        like: bool,
    ) -> Result<(), BiliError> {
        let detail = self.detail(key).await?;
        let csrf = self
            .client
            .csrf()
            .ok_or_else(|| BiliError::NeedsLogin("没有 bili_jct".into()))?;
        self.client
            .post_form(
                &format!("{}/x/v2/reply/action", client::API),
                vec![
                    ("type", "1".to_string()),
                    ("oid", detail.aid.to_string()),
                    ("rpid", rpid.to_string()),
                    ("action", if like { "1" } else { "0" }.to_string()),
                    ("csrf", csrf),
                ],
            )
            .await?;
        Ok(())
    }

    /// 给一条评论点踩或取消点踩。
    ///
    /// 走官方桌面端同款 `x/v2/reply/hate`：`action=1` 点踩、`action=0` 取消。
    /// 点赞与点踩在服务端是同一个互斥状态，点赞会把点踩顶掉。
    pub async fn comment_hate(
        &self,
        key: &TrackKey,
        rpid: &str,
        hate: bool,
    ) -> Result<(), BiliError> {
        let detail = self.detail(key).await?;
        let csrf = self
            .client
            .csrf()
            .ok_or_else(|| BiliError::NeedsLogin("没有 bili_jct".into()))?;
        self.client
            .post_form(
                &format!("{}/x/v2/reply/hate", client::API),
                vec![
                    ("type", "1".to_string()),
                    ("oid", detail.aid.to_string()),
                    ("rpid", rpid.to_string()),
                    ("action", if hate { "1" } else { "0" }.to_string()),
                    ("csrf", csrf),
                ],
            )
            .await?;
        Ok(())
    }

    /// 取 DASH 的视频轨。只返回视频，音频永远走音频引擎。
    ///
    /// 用 fnval=4048 拿到全部特性与全部档位（含 1080P+），并且 fourk=1
    /// 才允许 4K 档出现。fnval=1 的 durl 单文件只到 720P，够不到这里。
    pub async fn dash_video(&self, key: &TrackKey) -> Result<Vec<crate::dash::VideoStream>, BiliError> {
        self.dash_video_at(key, None).await
    }

    /// 取指定分P 的视频轨。`page_cid` 为空时用主 cid。
    pub async fn dash_video_at(
        &self,
        key: &TrackKey,
        page_cid: Option<u64>,
    ) -> Result<Vec<crate::dash::VideoStream>, BiliError> {
        let detail = self.detail(key).await?;
        let cid = page_cid.unwrap_or(detail.cid);
        let value = self.dash_response(key, cid).await?;
        Self::video_tracks(&value)
    }

    pub async fn page_streams(&self, key: &TrackKey, cid: u64) -> Result<(Vec<crate::dash::VideoStream>, AudioStream), BiliError> {
        let value = self.dash_response(key, cid).await?;
        let audio = wire::audio_streams(&value)?.into_iter().next().ok_or_else(|| BiliError::Api {
            code: -1, message: "没有可用音轨".into(),
        })?;
        Ok((Self::video_tracks(&value)?, audio))
    }

    async fn dash_response(&self, key: &TrackKey, cid: u64) -> Result<serde_json::Value, BiliError> {
        self
            .client
            .signed_get_play(
                &self.client.endpoint(client::API, "/x/player/wbi/playurl"),
                vec![
                    ("bvid", key.as_opaque().to_string()),
                    ("cid", cid.to_string()),
                    ("fnval", "4048".into()),
                    ("fourk", "1".into()),
                    // platform=pc 才会给全档位。少了它只回 480P 与 360P。
                    ("platform", "pc".into()),
                ],
                PLAY_INTERVAL,
            )
            .await
    }

    fn video_tracks(value: &serde_json::Value) -> Result<Vec<crate::dash::VideoStream>, BiliError> {
        let video = value["data"]["dash"]["video"]
            .as_array()
            .ok_or_else(|| BiliError::Parse("这条内容没有 DASH 视频轨".into()))?;
        let mut tracks: Vec<crate::dash::VideoStream> =
            serde_json::from_value(serde_json::Value::Array(video.clone()))
                .map_err(|error| BiliError::Parse(format!("视频轨解析失败：{error}")))?;
        tracks.retain(|track| crate::media::validate_media_url(&track.url).is_ok());
        if tracks.is_empty() {
            return Err(BiliError::Parse("这条内容没有 DASH 视频轨".into()));
        }
        Ok(tracks)
    }

    /// 取一条音视频合一的 MP4 地址，给界面里的 `<video>` 用。
    ///
    /// 用 fnval=1 拿 durl，而不是 DASH：MASH 的音轨与视频轨是分开的，
    /// 要自己同步；durl 是单个 mp4，浏览器原生播放器能直接处理。
    pub async fn mv_url(&self, key: &TrackKey) -> Result<String, BiliError> {
        let bvid = key.as_opaque().to_string();
        let detail = self.detail(key).await?;
        let value = self
            .client
            .signed_get(
                &self.client.endpoint(client::API, "/x/player/wbi/playurl"),
                vec![
                    ("bvid", bvid),
                    ("cid", detail.cid.to_string()),
                    ("fnval", "1".to_string()),
                    ("platform", "pc".to_string()),
                ],
                PLAY_INTERVAL,
            )
            .await?;
        value["data"]["durl"][0]["url"]
            .as_str()
            .filter(|url| crate::media::validate_media_url(url).is_ok())
            .map(|s| s.to_string())
            .ok_or_else(|| BiliError::Parse("这条视频没有可播放的 mp4".into()))
    }

    pub fn export_cookies(&self) -> Vec<(String, String)> {
        self.client.export_cookies()
    }

    pub fn import_cookies(&self, pairs: &[(String, String)]) {
        self.client.import_cookies(pairs);
    }

    pub fn export_session(&self) -> client::SessionCookies {
        self.client.export_session()
    }

    pub fn save_session(
        &self,
        dirty_only: bool,
        save: impl FnOnce(&client::SessionCookies) -> std::io::Result<()>,
    ) -> std::io::Result<()> {
        self.client.save_session(dirty_only, save)
    }

    pub fn import_session(&self, session: client::SessionCookies) {
        self.client.import_session(session);
    }

    /// 拉这条视频的真实弹幕，带时间戳。
    ///
    /// `<d p="秒,模式,字号,颜色,时间戳,...">文本</d>`，第一个字段是出现时间。
    pub async fn danmaku_colored(
        &self,
        key: &TrackKey,
        cid: Option<u64>,
    ) -> Result<Vec<DanmakuLine>, BiliError> {
        let cid = match cid {
            Some(cid) => cid,
            None => self.detail(key).await?.cid,
        };
        let items = self.danmaku_by_cid(cid).await?;
        Ok(items)
    }

    /// 兼容旧调用：只要文本。
    async fn danmaku_texts(&self, key: &TrackKey) -> Result<Vec<(f64, String)>, BiliError> {
        Ok(self
            .danmaku_colored(key, None)
            .await?
            .into_iter()
            .map(|line| (line.secs, line.text))
            .collect())
    }

    pub async fn danmaku_items(&self, key: &TrackKey) -> Result<Vec<(f64, String)>, BiliError> {
        self.danmaku_texts(key).await
    }

    async fn danmaku_by_cid(&self, cid: u64) -> Result<Vec<DanmakuLine>, BiliError> {
        // x/v1/dm/list.so 现在返回一张 HTML 页，拿不到弹幕了（实测 3.4KB 的登录页）。
        // comment.bilibili.com 的 XML 还在，且一次给全量。
        const MAX_DANMAKU_XML_BYTES: usize = 16 * 1024 * 1024;
        let url = self.client.endpoint("https://comment.bilibili.com", &format!("/{cid}.xml"));
        let raw = self
            .client
            .get_bytes_bounded(
                &url,
                std::time::Duration::from_millis(300),
                MAX_DANMAKU_XML_BYTES,
            )
            .await?;
        // B 站弹幕接口返回 deflate 压缩的 XML，放到阻塞线程池解压解析，避免拖住 Tokio worker。
        tokio::task::spawn_blocking(move || Self::decode_danmaku_xml(raw, MAX_DANMAKU_XML_BYTES))
            .await
            .map_err(|error| BiliError::Parse(format!("弹幕解析线程中断：{error}")))?
    }

    fn decode_danmaku_xml(raw: Vec<u8>, max_bytes: usize) -> Result<Vec<DanmakuLine>, BiliError> {
        let body = {
            use std::io::Read;
            let mut decoder = flate2::read::DeflateDecoder::new(raw.as_slice())
                .take((max_bytes + 1) as u64);
            let mut decoded = Vec::new();
            match decoder.read_to_end(&mut decoded) {
                Ok(_) if decoded.len() > max_bytes => {
                    return Err(BiliError::Parse("弹幕数据超过体积限制".into()));
                }
                Ok(_) => String::from_utf8_lossy(&decoded).into_owned(),
                Err(_) => {
                    if raw.len() > max_bytes {
                        return Err(BiliError::Parse("弹幕数据超过体积限制".into()));
                    }
                    String::from_utf8_lossy(&raw).into_owned()
                }
            }
        };

        let mut out = Vec::new();
        for chunk in body.split("<d ").skip(1) {
            let Some((attrs, rest)) = chunk.split_once('>') else {
                continue;
            };
            let text = xml_unescape(rest.split("</d>").next().unwrap_or("").trim());
            if text.is_empty() || text.chars().count() > 40 {
                continue;
            }
            let Some(p) = xml_attr(attrs, "p") else { continue };
            let fields: Vec<&str> = p.split(',').collect();
            let Some(secs) = fields
                .first()
                .and_then(|t| t.parse::<f64>().ok())
                .filter(|s| s.is_finite() && *s >= 0.0)
            else {
                continue;
            };
            // 第 4 个字段是十进制 RGB，B 站默认白色 16777215；
            // 第 2 个是位置：1 滚动、4 底部、5 顶部。
            let color = fields
                .get(3)
                .and_then(|t| t.parse::<u32>().ok())
                .unwrap_or(0xFFFFFF);
            let mode = fields
                .get(1)
                .and_then(|t| t.parse::<u32>().ok())
                .unwrap_or(1);
            out.push(DanmakuLine {
                secs,
                text,
                color,
                mode,
            });
        }
        Ok(out)
    }

    /// 拉这条视频的真实弹幕文本，够滚动用。
    pub async fn danmaku(&self, key: &TrackKey) -> Result<Vec<String>, BiliError> {
        let items = self.danmaku_items(key).await?;
        Ok(items.into_iter().map(|(_, t)| t).take(60).collect())
    }

    /// 高能进度：把弹幕按时间分桶，得到一条密度曲线。
    ///
    /// B 站播放器进度条上那些亮色段就是这么来的——弹幕越密的地方越亮。
    pub async fn danmaku_heat(
        &self,
        key: &TrackKey,
        buckets: usize,
        cid: Option<u64>,
    ) -> Result<Vec<u32>, BiliError> {
        let detail = self.detail(key).await?;
        let cid = cid.unwrap_or(detail.cid);
        let duration_ms = detail.pages.iter()
            .find(|page| page.cid == cid)
            .map(|page| page.duration_ms)
            .filter(|&duration| duration > 0)
            .or_else(|| detail.track.duration
                .filter(|_| cid == detail.cid && detail.pages.len() <= 1)
                .map(|duration| duration.0))
            .unwrap_or(0);
        self.danmaku_heat_at(cid, buckets, duration_ms).await
    }

    pub async fn danmaku_heat_at(
        &self,
        cid: u64,
        buckets: usize,
        duration_ms: u64,
    ) -> Result<Vec<u32>, BiliError> {
        let items = self.danmaku_by_cid(cid).await?;
        Ok(danmaku_heat_buckets(&items, buckets.clamp(8, 200), duration_ms))
    }

    /// 相关推荐。B 站播放页底部那排，用的是同一条推荐接口。
    pub async fn related(&self, key: &TrackKey) -> Result<Vec<Track>, BiliError> {
        let bvid = key.as_opaque();
        if !is_valid_video_id(bvid) {
            return Err(BiliError::Parse("无效的视频标识".into()));
        }
        let value = self
            .client
            .get_json(
                &format!(
                    "{}/x/web-interface/archive/related?bvid={bvid}",
                    client::API,
                ),
                PLAY_INTERVAL,
            )
            .await?;

        let Some(list) = value["data"].as_array() else {
            return Ok(Vec::new());
        };
        let mut out = Vec::with_capacity(list.len());
        for item in list {
            let Some(bvid) = item["bvid"].as_str() else {
                continue;
            };
            let typeid = item["typeid"].as_u64().unwrap_or(0) as u32;
            out.push(Track {
                key: TrackKey::from_provider(bvid),
                title: search::strip_tags(item["title"].as_str().unwrap_or("（无标题）")),
                artist: item["owner"]["name"].as_str().unwrap_or("").to_string(),
                // 这条接口的 duration 是秒，别的地方（feed、详情）也都是秒，唯独这里之前漏了换算，
                // 结果相关推荐每一行的时长都渲染成 0:00。
                duration: item["duration"].as_u64().map(|s| Millis(s.saturating_mul(1000))),
                cover: wire::norm_cover(item["pic"].as_str().unwrap_or("")),
                accent: None,
                views: item["stat"]["view"].as_u64(),
                danmaku: item["stat"]["danmaku"].as_u64(),
                up_avatar: item["owner"]["face"].as_str().and_then(clean_https_url),
                up_mid: item["owner"]["mid"].as_u64(),
                tname: search::partition_name(typeid).map(|n| n.to_string()),
                typeid: Some(typeid),
                pages: None,
            });
        }
        Ok(out)
    }

    /// 播放地址已签名，CDN 请求只需 UA 和来源页。
    pub fn stream_headers(&self) -> Vec<(String, String)> {
        vec![
            ("User-Agent".to_string(), client::UA.to_string()),
            ("Referer".to_string(), client::REFERER.to_string()),
        ]
    }
}

mod wire {
    use super::*;

    fn as_u32(value: &serde_json::Value) -> u32 {
        value
            .as_u64()
            .map(|v| v as u32)
            .or_else(|| value.as_str().and_then(|s| s.parse().ok()))
            .unwrap_or(0)
    }

    pub fn norm_cover(pic: &str) -> Option<String> {
        crate::clean_https_url(pic)
    }

    pub fn search_has_more(data: &serde_json::Value, page: u32) -> bool {
        if let Some(total_pages) = data["numPages"].as_u64() {
            return u64::from(page) < total_pages;
        }
        let page_size = data["pagesize"].as_u64().filter(|n| *n > 0)
            .unwrap_or(super::SEARCH_PAGE_SIZE as u64);
        data["result"].as_array().is_some_and(|rows| rows.len() as u64 >= page_size)
    }

    pub fn search_candidates(value: &serde_json::Value) -> Result<Vec<Candidate>, BiliError> {
        // 没有匹配时 B 站只给 numResults=0，不带 result 数组；这不是解析失败。
        let zero = value["data"]["numResults"].as_u64() == Some(0);
        let result = match value["data"]["result"].as_array() {
            Some(list) => list,
            None if zero => return Ok(Vec::new()),
            None => return Err(BiliError::Parse("搜索响应里没有 result 数组".into())),
        };

        let mut out = Vec::with_capacity(result.len());
        for item in result {
            let Some(bvid) = item["bvid"].as_str() else {
                continue;
            };
            if bvid.is_empty() {
                continue;
            }
            let duration = item["duration"]
                .as_str()
                .and_then(crate::parse_duration_ms)
                .map(Millis);
            out.push(Candidate {
                bvid: bvid.to_string(),
                title: search::strip_tags(item["title"].as_str().unwrap_or("（无标题）")),
                artist: item["author"].as_str().unwrap_or("").to_string(),
                cover: norm_cover(item["pic"].as_str().unwrap_or("")),
                duration,
                play: item["play"].as_u64().unwrap_or(0),
                typeid: as_u32(&item["typeid"]),
                views: item["play"].as_u64().unwrap_or(0),
                danmaku: item["video_review"].as_u64().unwrap_or(0),
                up_avatar: norm_cover(item["upic"].as_str().unwrap_or("")),
                up_mid: item["mid"].as_u64(),
                score: 0.0,
            });
        }
        Ok(out)
    }

/// 从 view 响应里读合集。没有合集就是 None。
///
/// 每集的标题/封面/时长/播放量都在 `arc` 里；`arc` 偶尔缺失，那就只给
/// bvid 和标题，界面仍然能点进去。
    fn season_of(data: &serde_json::Value) -> Option<SeasonRef> {
        let season = data.get("ugc_season")?;
        let id = season["id"].as_u64()?;
        let mut episodes = Vec::new();
        for section in season["sections"].as_array().into_iter().flatten() {
            for ep in section["episodes"].as_array().into_iter().flatten() {
                let Some(bvid) = ep["bvid"].as_str().filter(|s| !s.is_empty()) else {
                    continue;
                };
                let arc = &ep["arc"];
                episodes.push(SeasonEpisode {
                    published_at: arc["pubdate"].as_u64().filter(|time| *time > 0),
                    bvid: bvid.to_string(),
                    title: search::strip_tags(ep["title"].as_str().unwrap_or("（无标题）")),
                    cover: norm_cover(arc["pic"].as_str().unwrap_or("")),
                    duration_ms: arc["duration"].as_u64().unwrap_or(0).saturating_mul(1000),
                    views: arc["stat"]["view"].as_u64(),
                });
            }
        }
        let complete = season["ep_count"].as_u64() == Some(episodes.len() as u64);
        let mut seen = std::collections::HashSet::new();
        episodes.retain(|ep| seen.insert(ep.bvid.clone()));
        let work_count = (complete && !episodes.is_empty()).then_some(episodes.len());
        Some(SeasonRef {
            id,
            work_count,
            title: search::strip_tags(season["title"].as_str().unwrap_or("合集")),
            episodes,
        })
    }

    pub fn track_detail(
        value: &serde_json::Value,
        key: &TrackKey,
    ) -> Result<TrackDetail, BiliError> {
        let data = &value["data"];
        let cid = data["cid"]
            .as_u64()
            .ok_or_else(|| BiliError::Parse("view 响应缺少 cid".into()))?;
        let aid = data["aid"].as_u64().unwrap_or(0);
        let stat = &data["stat"];
        let meta = VideoMeta {
            desc: data["desc"].as_str().unwrap_or("").trim().to_string(),
            pubdate: data["pubdate"].as_i64().unwrap_or(0),
            views: stat["view"].as_u64().unwrap_or(0),
            danmaku: stat["danmaku"].as_u64().unwrap_or(0),
            replies: stat["reply"].as_u64().unwrap_or(0),
            favorites: stat["favorite"].as_u64().unwrap_or(0),
            coins: stat["coin"].as_u64().unwrap_or(0),
            shares: stat["share"].as_u64().unwrap_or(0),
            likes: stat["like"].as_u64().unwrap_or(0),
        };
        let pages: Vec<PageRef> = data["pages"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(|p| {
                        Some(PageRef {
                            no: p["page"].as_u64()? as u32,
                            cid: p["cid"].as_u64()?,
                            title: search::strip_tags(p["part"].as_str().unwrap_or("")),
                            duration_ms: p["duration"].as_u64().unwrap_or(0).saturating_mul(1000),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let staff: Vec<StaffMember> = data["staff"]
            .as_array()
            .map(|list| {
                list.iter()
                    .filter_map(|member| {
                        let name = member["name"].as_str()?.trim();
                        if name.is_empty() {
                            return None;
                        }
                        Some(StaffMember {
                            mid: member["mid"].as_u64(),
                            name: name.to_string(),
                            face: member["face"].as_str().and_then(crate::clean_https_url),
                            title: member["title"].as_str().unwrap_or("").trim().to_string(),
                        })
                    })
                    .collect()
            })
            .unwrap_or_default();
        let track = Track {
            key: key.clone(),
            title: search::strip_tags(data["title"].as_str().unwrap_or("（无标题）")),
            artist: data["owner"]["name"].as_str().unwrap_or("").to_string(),
            duration: data["duration"].as_u64().map(|s| Millis(s.saturating_mul(1000))),
            cover: norm_cover(data["pic"].as_str().unwrap_or("")),
            accent: None,
            views: data["stat"]["view"].as_u64(),
            danmaku: data["stat"]["danmaku"].as_u64(),
            up_avatar: data["owner"]["face"].as_str().and_then(crate::clean_https_url),
            up_mid: data["owner"]["mid"].as_u64(),
            // 有些投稿的 tname 是空串（分区被隐藏或已下线），
            // 保留成 Some("") 会让界面上多出一个空标签。
            tname: data["tname"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .map(|s| s.to_string()),
            typeid: data["tid"].as_u64().map(|v| v as u32),
            pages: u32::try_from(pages.len()).ok().filter(|count| *count > 0),
        };
        Ok(TrackDetail {
            track,
            cid,
            aid,
            pages,
            meta,
            season: season_of(data),
            staff,
        })
    }

    /// 字幕 JSON 的 body 是 `[{from: 秒, content: "..."}]`。
    pub fn subtitle_lines(value: &serde_json::Value) -> Vec<(u64, String)> {
        value["body"]
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(|item| {
                        let from = item["from"].as_f64()?;
                        let content = item["content"].as_str()?.trim().to_string();
                        if content.is_empty() {
                            return None;
                        }
                        Some(((from.max(0.0) * 1000.0).round() as u64, content))
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    fn audio_backup(track: &serde_json::Value, primary: &str) -> Option<String> {
        ["backupUrl", "backup_url"]
            .iter()
            .filter_map(|field| track[field].as_array())
            .flatten()
            .filter_map(serde_json::Value::as_str)
            .find(|url| *url != primary && crate::media::validate_media_url(url).is_ok())
            .map(str::to_string)
    }

    fn valid_stream_url(track: &serde_json::Value) -> Option<String> {
        track["baseUrl"]
            .as_str()
            .filter(|s| crate::media::validate_media_url(s).is_ok())
            .or_else(|| {
                track["base_url"]
                    .as_str()
                    .filter(|s| crate::media::validate_media_url(s).is_ok())
            })
            .map(str::to_string)
    }

    pub fn audio_streams(value: &serde_json::Value) -> Result<Vec<AudioStream>, BiliError> {
        let audio = value["data"]["dash"]["audio"]
            .as_array()
            .ok_or_else(|| BiliError::Parse("playurl 响应里没有 dash.audio".into()))?;

        let mut out: Vec<AudioStream> = audio
            .iter()
            .filter_map(|a| {
                let id = a["id"].as_u64()? as u32;
                let quality = Quality::from_bili_id(id)?;
                let url = valid_stream_url(a)?;
                Some(AudioStream {
                    backup: audio_backup(a, &url),
                    quality,
                    url,
                    bandwidth: a["bandwidth"].as_u64().unwrap_or(0),
                })
            })
            .collect();

        out.sort_by(|a, b| b.quality.cmp(&a.quality).then(b.bandwidth.cmp(&a.bandwidth)));
        if out.is_empty() {
            // 全部是未知 id（B 站以后加新档位时会这样）：退到第一档，不要直接失败。
            // 界面显示的码率会按实际带宽算，不会撒谎。
            let (first, url) = audio
                .iter()
                .find_map(|item| valid_stream_url(item).map(|url| (item, url)))
                .ok_or_else(|| BiliError::Parse("没有可用音轨".into()))?;
            // 按实测带宽推断档位，而不是硬写一个可能错的标签。
            let bandwidth = first["bandwidth"].as_u64().unwrap_or(0);
            let quality = match bandwidth {
                b if b >= 900_000 => Quality::HiRes,
                b if b >= 400_000 => Quality::Dolby,
                _ => Quality::K192,
            };
            return Ok(vec![AudioStream {
                backup: audio_backup(first, &url),
                quality,
                url,
                bandwidth,
            }]);
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 弹幕 XML 里的 `<` `>` `&` 是实体；真实数据里就有 `>ᗜ<` 这种颜文字。
    #[test]
    fn 弹幕里的实体要解开() {
        assert_eq!(xml_unescape("好肥啊˶&gt;ᗜ&lt;˶"), "好肥啊˶>ᗜ<˶");
        assert_eq!(xml_unescape("A &amp; B"), "A & B");
        // 已经被转义过一次的字面量不该被二次解开。
        assert_eq!(xml_unescape("&amp;lt;"), "&lt;");
        // 没有 & 的串原样返回，不复制。
        assert_eq!(xml_unescape("普通弹幕"), "普通弹幕");
    }

    #[test]
    fn 音轨换线路使用其他地址() {
        let data = serde_json::json!({"data":{"dash":{"audio":[{
            "id": 30280, "baseUrl": "https://primary.test/a", "backupUrl": [],
            "backup_url": ["https://primary.test/a", "https://backup.test/a"]
        }]}}});
        let audio = wire::audio_streams(&data).unwrap();
        assert_eq!(audio[0].backup.as_deref(), Some("https://backup.test/a"));
    }

    #[test]
    fn 音视频流过滤非法与内网地址并保留_tun_假地址() {
        let data = serde_json::json!({
            "data": {
                "dash": {
                    "audio": [
                        {
                            "id": 30280,
                            "baseUrl": "http://169.254.169.254/latest/meta-data",
                            "backupUrl": ["http://10.0.0.1/a.m4s"],
                            "bandwidth": 300000
                        },
                        {
                            "id": 30232,
                            "baseUrl": "http://198.18.0.1/audio.m4s",
                            "backupUrl": [
                                "file:///etc/passwd",
                                "http://169.254.169.254/meta",
                                "https://cdn.example/backup.m4s"
                            ],
                            "bandwidth": 128000
                        }
                    ],
                    "video": [
                        {
                            "id": 80,
                            "baseUrl": "http://169.254.169.254/video.m4s",
                            "bandwidth": 2000000,
                            "codecs": "avc1.640028",
                            "width": 1920,
                            "height": 1080,
                            "SegmentBase": { "Initialization": "0-10", "indexRange": "11-20" }
                        },
                        {
                            "id": 64,
                            "baseUrl": "https://cdn.example/video.m4s",
                            "backupUrl": ["http://10.0.0.1/bad.m4s", "https://backup.example/video.m4s"],
                            "bandwidth": 1000000,
                            "codecs": "avc1.640028",
                            "width": 1280,
                            "height": 720,
                            "SegmentBase": { "Initialization": "0-10", "indexRange": "11-20" }
                        }
                    ]
                }
            }
        });
        let audio = wire::audio_streams(&data).unwrap();
        assert_eq!(audio.len(), 1);
        assert_eq!(audio[0].url, "http://198.18.0.1/audio.m4s");
        assert_eq!(audio[0].backup.as_deref(), Some("https://cdn.example/backup.m4s"));

        let video = Source::video_tracks(&data).unwrap();
        assert_eq!(video.len(), 1);
        assert_eq!(video[0].url, "https://cdn.example/video.m4s");
        assert_eq!(video[0].backup.as_deref(), Some("https://backup.example/video.m4s"));

        let all_blocked = serde_json::json!({
            "data": {
                "dash": {
                    "audio": [{ "id": 30280, "baseUrl": "http://169.254.169.254/a.m4s" }],
                    "video": [{
                        "id": 80,
                        "baseUrl": "http://10.0.0.1/v.m4s",
                        "bandwidth": 1000,
                        "codecs": "avc1.640028",
                        "width": 1280,
                        "height": 720,
                        "SegmentBase": { "Initialization": "0-10", "indexRange": "11-20" }
                    }]
                }
            }
        });
        assert!(wire::audio_streams(&all_blocked).is_err());
        assert!(Source::video_tracks(&all_blocked).is_err());
    }

    #[test]
    fn 无音轨时报错而不是返回空() {
        let v = serde_json::json!({ "data": { "dash": { "audio": [] } } });
        assert!(wire::audio_streams(&v).is_err());
    }

    #[test]
    fn 未知清晰度被忽略() {
        let v = serde_json::json!({
            "data": { "dash": { "audio": [
                { "id": 30280, "baseUrl": "https://a/1.m4s", "bandwidth": 300000 },
                { "id": 99999, "baseUrl": "https://a/2.m4s", "bandwidth": 999 },
            ] } }
        });
        let streams = wire::audio_streams(&v).expect("应该有一档可用");
        assert_eq!(streams.len(), 1);
        assert_eq!(streams[0].quality, Quality::K192);
    }

    #[test]
    fn 字幕_json_解析成时间轴() {
        let v = serde_json::json!({
            "body": [
                { "from": 1.5, "content": "第一句" },
                { "from": 3.0, "content": "  第二句  " },
                { "from": 4.0, "content": "   " }
            ]
        });
        let lines = wire::subtitle_lines(&v);
        assert_eq!(lines.len(), 2, "空白行要丢掉");
        assert_eq!(lines[0], (1500, "第一句".to_string()));
        assert_eq!(lines[1].1, "第二句");
    }

    #[test]
    fn 搜索候选剥标签并补全协议() {
        let v = serde_json::json!({
            "data": { "result": [{
                "bvid": "BV1xx411c7mD",
                "title": "周杰伦 - <em class=\"keyword\">晴天</em>",
                "author": "音乐无限",
                "pic": "//i0.hdslb.com/x.jpg",
                "duration": "5:17",
                "play": 12345,
                "typeid": "3"
            }] }
        });
        let c = wire::search_candidates(&v).expect("应该能解析");
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].duration, Some(Millis(317_000)));
        assert_eq!(c[0].cover.as_deref(), Some("https://i0.hdslb.com/x.jpg"));
        assert_eq!(c[0].typeid, 3);
    }

    #[test]
    fn pagination_uses_source_pages_before_filtering_or_ranking() {
        use serde_json::json;
        let data = json!({ "numPages": 3, "result": [{"bvid": "BV1"}] });
        assert!(wire::search_has_more(&data, 2));
        assert!(!wire::search_has_more(&data, 3));
        let data = json!({ "pagesize": 2, "result": [{"bvid": "BV1"}, {"bvid": "BV1"}] });
        assert!(wire::search_has_more(&data, 1));
        assert!(!wire::search_has_more(&json!({ "numResults": 0 }), 1));
    }

    #[test]
    fn season_totals_require_a_complete_directory_and_count_distinct_works() {
        let mut payload = serde_json::json!({ "data": { "aid": 1, "cid": 1, "ugc_season": {
            "id": 7, "ep_count": 4, "sections": [{"episodes": [
                {"bvid":"BV1"}, {"bvid":"BV1"}, {"bvid":"BV2"}
            ]}]
        }}});
        let key = bilimusic_model::TrackKey::from_provider("BV1");
        let read = |data: &serde_json::Value| wire::track_detail(data, &key).unwrap().season.unwrap();
        assert_eq!(read(&payload).work_count, None);
        payload["data"]["ugc_season"]["ep_count"] = 3.into();
        let season = read(&payload);
        assert_eq!(season.work_count, Some(2));
        assert_eq!(season.episodes.len(), 2);
    }

    #[test]
    fn 搜索零结果不算解析失败() {
        let v = serde_json::json!({ "data": { "numResults": 0 } });
        assert!(wire::search_candidates(&v).expect("零结果应是空列表").is_empty());
        // 有结果数却没有数组，仍当解析失败，避免把接口变更吞掉。
        let broken = serde_json::json!({ "data": { "numResults": 12 } });
        assert!(wire::search_candidates(&broken).is_err());
    }

    #[test]
    fn 联合投稿署名保留顺序与角色() {
        let v = serde_json::json!({
            "data": {
                "cid": 11,
                "aid": 22,
                "title": "天色将明",
                "pic": "//i0.hdslb.com/cover.jpg",
                "owner": { "name": "茶理理理子", "mid": 684169, "face": "http://i0.hdslb.com/a.jpg" },
                "stat": {},
                "pages": [{ "page": 1, "cid": 11, "part": "正片", "duration": 200 }],
                "staff": [
                    { "mid": 684169, "name": "茶理理理子", "face": "http://i0.hdslb.com/a.jpg", "title": "UP主" },
                    { "mid": 362982702, "name": "陈亦洺", "face": "http://i0.hdslb.com/b.jpg", "title": "作曲" },
                    { "name": "无名后期", "title": "后期" },
                    { "mid": 55775966, "name": "音阙诗听", "face": "", "title": "后期" }
                ]
            }
        });
        let detail = wire::track_detail(&v, &TrackKey::from_provider("BV1qf421Q7ok")).expect("详情");
        let staff = detail.staff;
        assert_eq!(staff.len(), 4, "接口顺序与缺 MID 的署名都要保留");
        assert_eq!(staff[0].name, "茶理理理子");
        assert_eq!(staff[0].title, "UP主");
        assert_eq!(staff[1].mid, Some(362982702));
        assert_eq!(staff[1].title, "作曲");
        assert_eq!(staff[2].mid, None);
        assert_eq!(staff[2].face, None);
        assert_eq!(staff[3].face, None, "空 face 不当成地址");
    }

    #[test]
    fn 统一地址清洗覆盖协议相对和异常输入() {
        assert_eq!(
            crate::clean_https_url("//aisubtitle.hdslb.com/bfs/sub.json").as_deref(),
            Some("https://aisubtitle.hdslb.com/bfs/sub.json")
        );
        assert_eq!(
            crate::clean_https_url("  http://i0.hdslb.com/a.jpg  ").as_deref(),
            Some("https://i0.hdslb.com/a.jpg")
        );
        assert_eq!(
            crate::clean_https_url("https://i0.hdslb.com/b.jpg").as_deref(),
            Some("https://i0.hdslb.com/b.jpg")
        );
        assert_eq!(crate::clean_https_url(""), None);
        assert_eq!(crate::clean_https_url("   "), None);
        assert_eq!(crate::clean_https_url("//"), None);
        assert_eq!(crate::clean_https_url("///"), None);
        assert_eq!(crate::clean_https_url("///path"), None);
        assert_eq!(crate::clean_https_url("http://"), None);
        assert_eq!(crate::clean_https_url("http:///"), None);
        assert_eq!(crate::clean_https_url("https://"), None);
        assert_eq!(crate::clean_https_url("https:///"), None);
        assert_eq!(crate::clean_https_url("/bfs/a.jpg"), None);
        assert_eq!(crate::clean_https_url("http://i0.hdslb.com/a b.jpg"), None);
        assert_eq!(crate::clean_https_url("javascript:alert(1)"), None);
    }

    #[test]
    fn 字幕选轨跳过无效地址并修复协议相对前缀() {
        let list = vec![
            serde_json::json!({ "lan": "zh-CN", "subtitle_url": "  //  " }),
            serde_json::json!({ "lan": "zh-CN", "subtitle_url": "https://evil.example.com/zh.json" }),
            serde_json::json!({ "lan": "zh-Hans", "subtitle_url": "//aisubtitle.hdslb.com/bfs/zh.json" }),
            serde_json::json!({ "lan": "en-US", "subtitle_url": "http://aisubtitle.hdslb.com/bfs/en.json" }),
        ];
        assert_eq!(
            crate::pick_subtitle_url(&list, None, None).as_deref(),
            Some("https://aisubtitle.hdslb.com/bfs/zh.json")
        );
        assert_eq!(
            crate::pick_subtitle_url(&list, Some("en-US"), None).as_deref(),
            Some("https://aisubtitle.hdslb.com/bfs/en.json")
        );
        assert_eq!(crate::pick_subtitle_url(&list, Some("zh-CN"), None), None);

        let spoofed = vec![
            serde_json::json!({ "lan": "zh-CN", "subtitle_url": "http://127.0.0.1:8080.evil.com/sub.json" }),
            serde_json::json!({ "lan": "zh-CN", "subtitle_url": "http://127.0.0.1:8080@evil.com/sub.json" }),
            serde_json::json!({ "lan": "zh-CN", "subtitle_url": "http://127.0.0.1:80809/sub.json" }),
        ];
        assert_eq!(
            crate::pick_subtitle_url(&spoofed, None, Some("http://127.0.0.1:8080")),
            None
        );
        let exact_test = vec![
            serde_json::json!({ "lan": "zh-CN", "subtitle_url": "http://127.0.0.1:8080/sub.json" }),
        ];
        assert_eq!(
            crate::pick_subtitle_url(&exact_test, None, Some("http://127.0.0.1:8080")).as_deref(),
            Some("http://127.0.0.1:8080/sub.json")
        );
    }

    #[test]
    fn 非_wbi_百分号编码保留特殊符号而不删除() {
        assert_eq!(
            crate::percent_encode("a!b'c(d)e*f&g"),
            "a%21b%27c%28d%29e%2Af%26g"
        );
    }

    #[test]
    fn 统一时长解析覆盖分秒时分秒与边界() {
        assert_eq!(crate::parse_duration_ms("03:12"), Some(192_000));
        assert_eq!(crate::parse_duration_ms(" 5:17 "), Some(317_000));
        assert_eq!(crate::parse_duration_ms("120:05"), Some(7_205_000));
        assert_eq!(crate::parse_duration_ms("1:02:33"), Some(3_753_000));
        assert_eq!(crate::parse_duration_ms("00:00"), Some(0));
        assert_eq!(crate::parse_duration_ms(""), None);
        assert_eq!(crate::parse_duration_ms("42"), None);
        assert_eq!(crate::parse_duration_ms("-1:00"), None);
        assert_eq!(crate::parse_duration_ms("1:"), None);
        assert_eq!(crate::parse_duration_ms(":30"), None);
        assert_eq!(crate::parse_duration_ms("1:2:3:4"), None);
        assert_eq!(crate::parse_duration_ms("garbage"), None);
        assert_eq!(crate::parse_duration_ms("333333333333334:00"), None);
        assert_eq!(crate::parse_duration_ms("999999999999999999:00"), None);
    }
}

#[cfg(test)]
mod offline_guard_tests {
    use crate::client::Client;

    use super::*;

    /// 没有登录态时，写操作必须在发请求之前就被挡住。
    #[tokio::test]
    async fn 未登录时点赞在发请求前被拦截() {
        let client = Client::new().expect("client");
        match client.like_video(1, true).await {
            Err(BiliError::NeedsLogin(_)) => {}
            other => panic!("预期 NeedsLogin，实际 {other:?}"),
        }
    }

    #[tokio::test]
    async fn 未登录时收藏同样被拦截() {
        let client = Client::new().expect("client");
        match client.set_favorite(1, 1, true).await {
            Err(BiliError::NeedsLogin(_)) => {}
            other => panic!("预期 NeedsLogin，实际 {other:?}"),
        }
    }

    #[tokio::test]
    async fn 受限流读取会在超出上限时提前拒绝() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            for _ in 0..3 {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut req = [0u8; 1024];
                let n = stream.read(&mut req).await.unwrap();
                let head = String::from_utf8_lossy(&req[..n]);
                if head.starts_with("GET /x/frontend/finger/spi ") {
                    let body = r#"{"code":0,"data":{"b_3":"g"}}"#;
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                } else if head.starts_with("GET /exact.xml ") {
                    let body = "a".repeat(64);
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{body}\r\n0\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                } else {
                    // 无 Content-Length 的分块流，确保命中逐块累加体积上限。
                    let chunk = "x".repeat(40);
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{chunk}\r\n{:x}\r\n{chunk}\r\n0\r\n\r\n",
                        chunk.len(),
                        chunk.len()
                    );
                    let _ = stream.write_all(resp.as_bytes()).await;
                }
            }
        });

        let origin = format!("http://{addr}");
        let client = Client::for_test_origin(&origin).unwrap();
        let exact = client
            .get_bytes_bounded(&format!("{origin}/exact.xml"), std::time::Duration::ZERO, 64)
            .await
            .expect("恰好等于上限的分块流应通过");
        assert_eq!(exact.len(), 64);

        let err = client
            .get_bytes_bounded(&format!("{origin}/chunked-big.xml"), std::time::Duration::ZERO, 64)
            .await
            .expect_err("分块流超出上限必须直接拒绝");
        assert!(matches!(err, BiliError::Parse(ref msg) if msg.contains("体积限制")));
        server.await.unwrap();
    }

    #[test]
    fn url_xml_热度与音频流解析边界正确() {
        assert_eq!(clean_https_url("//\\evil.com/a"), None);
        assert_eq!(clean_https_url("https://user:pass@example.com/a"), None);
        assert_eq!(clean_https_url("//i0.hdslb.com/a.jpg"), Some("https://i0.hdslb.com/a.jpg".into()));

        assert_eq!(xml_attr("id=\"1\" foo_p=\"bad\" p=\"12.5,4,16711680\"", "p"), Some("12.5,4,16711680"));
        let heat = danmaku_heat_buckets(
            &[
                DanmakuLine { secs: f64::INFINITY, text: "x".into(), color: 0, mode: 1 },
                DanmakuLine { secs: f64::NAN, text: "y".into(), color: 0, mode: 1 },
                DanmakuLine { secs: 5.0, text: "z".into(), color: 0, mode: 1 },
            ],
            4,
            0,
        );
        assert_eq!(heat.iter().sum::<u32>(), 1);

        let streams = wire::audio_streams(&serde_json::json!({
            "data": { "dash": { "audio": [
                { "id": 30280, "baseUrl": "", "base_url": "https://cdn/low", "bandwidth": 100 },
                { "id": 30280, "baseUrl": "https://cdn/high", "bandwidth": 300 }
            ]}}
        }))
        .unwrap();
        assert_eq!(streams.len(), 2);
        assert_eq!(streams[0].url, "https://cdn/high");
        assert_eq!(streams[1].url, "https://cdn/low");
    }

    #[test]
    fn detail_cache_按确定性_lru_淘汰() {
        let make = |id: &str| TrackDetail {
            track: Track {
                key: TrackKey::from_provider(id),
                title: id.into(),
                artist: String::new(),
                duration: None,
                cover: None,
                accent: None,
                views: None,
                danmaku: None,
                up_avatar: None,
                up_mid: None,
                tname: None,
                typeid: None,
                pages: None,
            },
            cid: 1,
            aid: 1,
            meta: VideoMeta::default(),
            pages: Vec::new(),
            season: None,
            staff: Vec::new(),
        };
        let mut cache = DetailCache::new(3);
        cache.insert("BV1".into(), make("BV1"));
        cache.insert("BV2".into(), make("BV2"));
        cache.insert("BV3".into(), make("BV3"));
        // 命中 BV1 使其变成最近使用，BV2 变成最久未使用。
        assert!(cache.get("BV1").is_some());
        cache.insert("BV4".into(), make("BV4"));
        assert!(cache.get("BV2").is_none(), "最久未使用的 BV2 应被淘汰");
        assert!(cache.get("BV1").is_some());
        assert!(cache.get("BV3").is_some());
        assert!(cache.get("BV4").is_some());
        // 重复插入已存在 key 不应导致超容量或错误淘汰。
        cache.insert("BV1".into(), make("BV1"));
        assert_eq!(cache.entries.len(), 3);
        assert_eq!(cache.order.len(), 3);
    }
}
