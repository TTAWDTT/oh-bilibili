//! HTTP 客户端：cookie 罐、指纹引导、wbi 密钥缓存、限速闸门、风控冷却。
//!
//! 这些策略全部藏在 `bili` 内部，调用方只需要一个意图级方法。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
use std::sync::RwLock;
use std::time::{Duration, Instant};

use serde_json::Value;

use crate::error::BiliError;
use crate::wbi::WbiKeys;

#[cfg(target_os = "macos")]
pub const UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 \
(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
#[cfg(target_os = "windows")]
pub const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub const UA: &str = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 \
(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/// 常规接口与文本响应体积上限（16 MiB），防止异常响应耗尽内存。
pub(crate) const MAX_RESPONSE_BYTES: usize = 16 * 1024 * 1024;

pub const API: &str = "https://api.bilibili.com";
/// 直播走独立域名，房间数据不在主 API 下。
pub const LIVE_API: &str = "https://api.live.bilibili.com";
pub const PASSPORT: &str = "https://passport.bilibili.com";
pub const REFERER: &str = "https://www.bilibili.com/";
pub(crate) const COOKIE_REFRESH: &str = "/x/passport-login/web/cookie/refresh";
pub(crate) const CONFIRM_REFRESH: &str = "/x/passport-login/web/confirm/refresh";

/// 密钥缓存的寿命。nav 的 key 每天换一次，取 30 分钟足够稳也不浪费请求。
const KEY_TTL: Duration = Duration::from_secs(30 * 60);
const RISK_COOLDOWN: Duration = Duration::from_secs(60);
const RATE_LIMIT_COOLDOWN: Duration = Duration::from_secs(10);
#[cfg(any(test, feature = "test-fixtures"))]
const LOCAL_FIXTURE_HEADER: &str = "x-bilimusic-test";

#[derive(Clone, Copy)]
enum WbiLane {
    General,
    Play,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CooldownBucket {
    Global,
    Space,
}

#[derive(Clone, Copy, Debug)]
struct CooldownState {
    until: Instant,
    reason: &'static str,
}

fn cooldown_bucket_of(parsed: &reqwest::Url) -> CooldownBucket {
    cooldown_bucket_path(parsed.path())
}

fn cooldown_bucket_fallback(url: &str) -> CooldownBucket {
    cooldown_bucket_path(url.split('?').next().unwrap_or(url))
}

fn cooldown_bucket_path(path: &str) -> CooldownBucket {
    match path.trim_end_matches('/') {
        "/x/space/wbi/arc/search" | "/x/space/arc/search" | "/x/space/wbi/acc/info" => {
            CooldownBucket::Space
        }
        _ => CooldownBucket::Global,
    }
}

#[cfg(test)]
fn cooldown_bucket(url: &str) -> CooldownBucket {
    match reqwest::Url::parse(url) {
        Ok(parsed) => cooldown_bucket_of(&parsed),
        Err(_) => cooldown_bucket_fallback(url),
    }
}

fn cooldown_reason(bucket: CooldownBucket, code: Option<i64>) -> &'static str {
    match (bucket, code) {
        (CooldownBucket::Space, Some(-412)) => "上一次空间请求触发了风控拦截（-412），冷却中",
        (CooldownBucket::Space, Some(-352)) => "上一次空间请求触发了风控校验（-352），冷却中",
        (CooldownBucket::Space, Some(-799)) => "上一次空间请求过于频繁（-799），冷却中",
        (CooldownBucket::Space, Some(429)) => "上一次空间请求过于频繁（HTTP 429），冷却中",
        (CooldownBucket::Space, _) => "上一次空间请求触发了风控，冷却中",
        (CooldownBucket::Global, Some(-799)) => "上一次请求过于频繁（-799），冷却中",
        (CooldownBucket::Global, Some(429)) => "上一次请求过于频繁（HTTP 429），冷却中",
        (CooldownBucket::Global, Some(-412)) => "上一次请求触发了风控拦截（-412），冷却中",
        (CooldownBucket::Global, Some(-352)) => "上一次请求触发了风控校验（-352），冷却中",
        (CooldownBucket::Global, _) => "上一次请求触发了风控，冷却中",
    }
}

fn ceil_retry_after(remaining: Duration) -> Duration {
    let secs = remaining
        .as_secs()
        .saturating_add(u64::from(remaining.subsec_nanos() > 0));
    Duration::from_secs(secs.max(1))
}

fn session_origin(url: &reqwest::Url) -> bool {
    url.scheme() == "https"
        && url.port_or_known_default() == Some(443)
        && url
            .domain()
            .is_some_and(|host| host == "bilibili.com" || host.ends_with(".bilibili.com"))
}

#[derive(Debug, Clone, Default)]
pub struct NavState {
    pub is_login: bool,
    pub mid: Option<u64>,
    pub uname: Option<String>,
    pub avatar: Option<String>,
    pub level: u8,
    pub coins: f64,
}

#[derive(serde::Deserialize, serde::Serialize)]
#[serde(from = "CookieFile")]
pub struct SessionCookies {
    pub cookies: Vec<(String, String)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refresh_token: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum CookieFile {
    Session {
        cookies: Vec<(String, String)>,
        refresh_token: Option<String>,
    },
    Legacy(Vec<(String, String)>),
}

impl From<CookieFile> for SessionCookies {
    fn from(file: CookieFile) -> Self {
        match file {
            CookieFile::Session {
                cookies,
                refresh_token,
            } => Self {
                cookies,
                refresh_token,
            },
            CookieFile::Legacy(cookies) => Self {
                cookies,
                refresh_token: None,
            },
        }
    }
}

#[derive(Clone)]
enum CachedCookieHeader {
    Empty,
    Header(reqwest::header::HeaderValue),
    Raw(String),
}

fn build_cookie_header(entries: &HashMap<String, String>) -> CachedCookieHeader {
    if entries.is_empty() {
        return CachedCookieHeader::Empty;
    }
    let mut pairs: Vec<(&str, &str)> = entries
        .iter()
        .map(|(k, v)| (k.as_str(), v.as_str()))
        .collect();
    pairs.sort_unstable_by(|a, b| {
        a.0.bytes()
            .chain(std::iter::once(b'='))
            .chain(a.1.bytes())
            .cmp(b.0.bytes().chain(std::iter::once(b'=')).chain(b.1.bytes()))
    });
    let capacity = pairs.iter().map(|(k, v)| k.len() + v.len() + 3).sum();
    let mut header = String::with_capacity(capacity);
    for (idx, (k, v)) in pairs.iter().enumerate() {
        if idx > 0 {
            header.push_str("; ");
        }
        header.push_str(k);
        header.push('=');
        header.push_str(v);
    }
    match reqwest::header::HeaderValue::from_str(&header) {
        Ok(value) => CachedCookieHeader::Header(value),
        Err(_) => CachedCookieHeader::Raw(header),
    }
}

const DEVICE_FINGERPRINT_COOKIES: [&str; 4] = ["buvid3", "buvid4", "b_nut", "buvid_fp"];

#[derive(Hash, PartialEq, Eq, Clone)]
struct InflightKey {
    url: String,
    allow_guest: bool,
    relation: bool,
    ignore_cooldown: bool,
    auth_epoch: Option<u64>,
}

type InflightResult = Result<Value, BiliError>;
type InflightMap = HashMap<InflightKey, tokio::sync::watch::Receiver<Option<InflightResult>>>;

enum InflightSlot {
    Leader(tokio::sync::watch::Sender<Option<InflightResult>>),
    Waiter(tokio::sync::watch::Receiver<Option<InflightResult>>),
}

struct InflightLeaderGuard<'a> {
    inflight: &'a std::sync::Mutex<InflightMap>,
    key: InflightKey,
    tx: Option<tokio::sync::watch::Sender<Option<InflightResult>>>,
}

impl InflightLeaderGuard<'_> {
    fn finish(mut self, result: InflightResult) -> InflightResult {
        let has_waiters = {
            let mut map = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
            map.remove(&self.key);
            self.tx
                .as_ref()
                .is_some_and(|tx| tx.receiver_count() > 0)
        };
        if has_waiters {
            if let Some(tx) = self.tx.take() {
                let _ = tx.send(Some(result.clone()));
            }
        } else {
            self.tx.take();
        }
        result
    }
}

impl Drop for InflightLeaderGuard<'_> {
    fn drop(&mut self) {
        if self.tx.is_some() {
            let mut map = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
            map.remove(&self.key);
        }
    }
}

#[derive(Default)]
struct CookieJar {
    dirty: bool,
    version: u64,
    entries: HashMap<String, String>,
    refresh_token: Option<String>,
    cached_header: Option<CachedCookieHeader>,
}

impl CookieJar {
    fn mark_dirty(&mut self) {
        self.dirty = true;
        self.version = self.version.wrapping_add(1);
    }

    fn snapshot(&self) -> SessionCookies {
        SessionCookies {
            cookies: self
                .entries
                .iter()
                .map(|(name, value)| (name.clone(), value.clone()))
                .collect(),
            refresh_token: self.refresh_token.clone(),
        }
    }
}

pub struct PendingSessionRotation {
    old_token: String,
    new_token: String,
    cookies: HashMap<String, String>,
    prepared_version: u64,
    pub snapshot: SessionCookies,
}

pub struct Client {
    http: reqwest::Client,
    jar: RwLock<CookieJar>,
    /// 指纹只取一次。并发请求同时发现罐里没有 buvid3 时，只让一个真的发请求。
    fingerprint: tokio::sync::Mutex<()>,
    pub(crate) cookie_refresh: tokio::sync::Mutex<()>,
    keys: RwLock<Option<(WbiKeys, Instant)>>,
    nav_refresh: tokio::sync::Mutex<()>,
    gate: tokio::sync::Mutex<Option<Instant>>,
    /// 播放专用的闸门，与通用闸门分开。
    ///
    /// 通用闸门是全局串行的：换歌时 detail/playurl 要排在弹幕、相关推荐、
    /// UP 名片后面，实测能等到一两秒。播放是用户按下去就要有反应的动作，
    /// 所以给它一条独立队列。
    play_gate: tokio::sync::Mutex<Option<Instant>>,
    /// 关系接口单独一条闸门：设置页打开时不能排在推荐预取后面。
    relation_gate: tokio::sync::Mutex<Option<Instant>>,
    cooldown: tokio::sync::Mutex<Option<CooldownState>>,
    /// 严格空间接口（如 `x/space/wbi/arc/search`）独立冷却，避免单接口 -412 冻结全站。
    space_cooldown: tokio::sync::Mutex<Option<CooldownState>>,
    /// 相同只读 GET 的并发去重（singleflight）；仅共享结果给并发等待者，无竞争时不克隆 Value。
    inflight: std::sync::Mutex<InflightMap>,
    /// 会话/鉴权代次：登录、登出、导入或修改非指纹 Cookie 时递增，避免跨会话复用在途请求。
    auth_epoch: AtomicU64,
    nav: RwLock<NavState>,
    #[cfg(any(test, feature = "test-fixtures"))]
    test_origin: Option<String>,
}

impl Client {
    pub fn new() -> Result<Client, BiliError> {
        Self::build(false, None)
    }

    fn build(no_proxy: bool, fixed_proxy: Option<&str>) -> Result<Client, BiliError> {
        let redirects = reqwest::redirect::Policy::default();
        let mut builder = reqwest::Client::builder()
            .user_agent(UA)
            .timeout(Duration::from_secs(20))
            // DNS 被断网/坏解析器拖住时，20 秒的整请求超时到不了；连接阶段单独兜底，
            // 页面才能在几秒内进入自己的错误与重试状态。
            .connect_timeout(Duration::from_secs(5))
            .pool_max_idle_per_host(16)
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_nodelay(true)
            .tcp_keepalive(Duration::from_secs(30))
            .redirect(reqwest::redirect::Policy::custom(move |attempt| {
                let from_session = attempt.previous().last().is_some_and(session_origin);
                let renewal = attempt.previous().first().is_some_and(|url| {
                    session_origin(url) && matches!(url.path(), COOKIE_REFRESH | CONFIRM_REFRESH)
                });
                if (from_session && attempt.url().scheme() != "https")
                    || (renewal && !session_origin(attempt.url()))
                {
                    return attempt.stop();
                }
                redirects.redirect(attempt)
            }));
        if no_proxy {
            builder = builder.no_proxy();
        }
        if let Some(proxy_url) = fixed_proxy {
            let proxy = reqwest::Proxy::all(proxy_url)
                .map_err(|e| BiliError::Network(e.without_url().to_string()))?;
            builder = builder.proxy(proxy);
        }
        let http = builder
            .build()
            .map_err(|e| BiliError::Network(e.without_url().to_string()))?;
        Ok(Client {
            http,
            jar: RwLock::new(CookieJar::default()),
            fingerprint: tokio::sync::Mutex::new(()),
            cookie_refresh: tokio::sync::Mutex::new(()),
            keys: RwLock::new(None),
            nav_refresh: tokio::sync::Mutex::new(()),
            gate: tokio::sync::Mutex::new(None),
            play_gate: tokio::sync::Mutex::new(None),
            relation_gate: tokio::sync::Mutex::new(None),
            cooldown: tokio::sync::Mutex::new(None),
            space_cooldown: tokio::sync::Mutex::new(None),
            inflight: std::sync::Mutex::new(HashMap::new()),
            auth_epoch: AtomicU64::new(0),
            nav: RwLock::new(NavState::default()),
            #[cfg(any(test, feature = "test-fixtures"))]
            test_origin: None,
        })
    }

    fn auth_epoch(&self) -> u64 {
        self.auth_epoch.load(AtomicOrdering::Acquire)
    }

    pub(crate) fn bump_auth_epoch(&self) {
        self.auth_epoch.fetch_add(1, AtomicOrdering::AcqRel);
    }

    pub fn is_logged_in(&self) -> bool {
        self.nav.read().unwrap_or_else(|e| e.into_inner()).is_login
    }

    pub fn nav_snapshot(&self) -> NavState {
        self.nav.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn cookie_header(&self) -> CachedCookieHeader {
        {
            let jar = self.jar.read().unwrap_or_else(|error| error.into_inner());
            if let Some(cached) = &jar.cached_header {
                return cached.clone();
            }
        }
        let mut jar = self.jar.write().unwrap_or_else(|error| error.into_inner());
        if let Some(cached) = &jar.cached_header {
            return cached.clone();
        }
        let built = build_cookie_header(&jar.entries);
        jar.cached_header = Some(built.clone());
        built
    }

    fn inspect_url(&self, url: &str) -> (CooldownBucket, bool) {
        match reqwest::Url::parse(url) {
            Ok(parsed) => (cooldown_bucket_of(&parsed), self.accepts_cookies(&parsed)),
            Err(_) => (cooldown_bucket_fallback(url), false),
        }
    }

    fn session_request(&self, method: reqwest::Method, url: &str) -> reqwest::RequestBuilder {
        let accepts = reqwest::Url::parse(url).is_ok_and(|parsed| self.accepts_cookies(&parsed));
        self.session_request_with_cookies(method, url, accepts)
    }

    fn session_request_with_cookies(
        &self,
        method: reqwest::Method,
        url: &str,
        accepts_cookies: bool,
    ) -> reqwest::RequestBuilder {
        let request = self.http.request(method, url);
        #[cfg(any(test, feature = "test-fixtures"))]
        let request = if self.test_origin.is_some() {
            request.header(LOCAL_FIXTURE_HEADER, "1")
        } else {
            request
        };
        if accepts_cookies {
            match self.cookie_header() {
                CachedCookieHeader::Empty => {}
                CachedCookieHeader::Header(value) => {
                    return request.header(reqwest::header::COOKIE, value);
                }
                CachedCookieHeader::Raw(raw) => {
                    return request.header(reqwest::header::COOKIE, raw);
                }
            }
        }
        request
    }

    fn accepts_cookies(&self, url: &reqwest::Url) -> bool {
        #[cfg(any(test, feature = "test-fixtures"))]
        if self.test_origin.as_deref() == Some(url.origin().ascii_serialization().as_str()) {
            return true;
        }
        session_origin(url)
    }

    /// 发请求。DNS 被坏解析器拖住时 reqwest 自己的 timeout 不一定会触发，
    /// 这里再用 tokio 的超时兜一层，页面才能从 loading 进入错误与重试状态。
    async fn send(&self, req: reqwest::RequestBuilder) -> Result<reqwest::Response, BiliError> {
        const LIMIT: Duration = Duration::from_secs(20);
        match tokio::time::timeout(LIMIT, req.send()).await {
            Ok(Ok(resp)) => Ok(resp),
            Ok(Err(e)) => Err(BiliError::Network(e.without_url().to_string())),
            Err(_) => Err(BiliError::Network("请求超时，检查网络后重试".into())),
        }
    }

    pub fn cookie_value(&self, name: &str) -> Option<String> {
        self.jar
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .get(name)
            .cloned()
    }

    /// 导出 cookie，交给上层落盘。
    pub fn export_cookies(&self) -> Vec<(String, String)> {
        self.export_session().cookies
    }

    pub fn export_session(&self) -> SessionCookies {
        self.jar.read().unwrap_or_else(|error| error.into_inner()).snapshot()
    }

    pub(crate) fn save_session(
        &self,
        dirty_only: bool,
        save: impl FnOnce(&SessionCookies) -> std::io::Result<()>,
    ) -> std::io::Result<()> {
        let mut jar = self.jar.write().unwrap_or_else(|error| error.into_inner());
        if !dirty_only || jar.dirty {
            save(&jar.snapshot())?;
            jar.dirty = false;
        }
        Ok(())
    }

    pub fn import_session(&self, session: SessionCookies) {
        let mut jar = self.jar.write().unwrap_or_else(|error| error.into_inner());
        jar.entries.extend(session.cookies);
        jar.refresh_token = session.refresh_token;
        jar.cached_header = None;
        jar.mark_dirty();
        self.bump_auth_epoch();
    }

    pub(crate) fn refresh_token(&self) -> Option<String> {
        self.jar
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .refresh_token
            .clone()
    }

    pub(crate) fn set_refresh_token(&self, token: Option<String>) {
        let mut jar = self.jar.write().unwrap_or_else(|error| error.into_inner());
        if jar.refresh_token != token {
            jar.refresh_token = token;
            jar.mark_dirty();
            self.bump_auth_epoch();
        }
    }

    /// 导入上次落盘的 cookie。登录态靠这个跨重启保留。
    pub fn import_cookies(&self, pairs: &[(String, String)]) {
        let mut jar = self.jar.write().unwrap_or_else(|e| e.into_inner());
        for (k, v) in pairs {
            jar.entries.insert(k.clone(), v.clone());
        }
        jar.cached_header = None;
        jar.version = jar.version.wrapping_add(1);
        self.bump_auth_epoch();
    }

    pub fn clear_cookies(&self) {
        {
            let mut jar = self.jar.write().unwrap_or_else(|e| e.into_inner());
            // 只清登录态。buvid3/buvid4/b_nut 是设备指纹，属于这台机器而不是账号，
            // 退出登录后保留它们——否则本会话内所有需要指纹的接口都会变成 -412。
            let before = jar.entries.len();
            jar.entries
                .retain(|k, _| DEVICE_FINGERPRINT_COOKIES.contains(&k.as_str()));
            let entries_changed = jar.entries.len() != before;
            if entries_changed {
                jar.cached_header = None;
            }
            let cleared_token = jar.refresh_token.take().is_some();
            if entries_changed || cleared_token {
                jar.mark_dirty();
            }
            self.bump_auth_epoch();
        }
        self.inflight
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clear();
        *self.nav.write().unwrap_or_else(|e| e.into_inner()) = NavState::default();
    }

    /// 拿设备指纹。每个业务请求前都会自动走这里，没有指纹时才会真的发请求。
    pub async fn ensure_fingerprint(&self) -> Result<(), BiliError> {
        if self.cookie_value("buvid3").is_some() {
            return Ok(());
        }
        let _guard = self.fingerprint.lock().await;
        if self.cookie_value("buvid3").is_some() {
            return Ok(());
        }
        let v = self
            .send_json(
                &self.endpoint(API, "/x/frontend/finger/spi"),
                Duration::ZERO,
                false,
                false,
                true,
            )
            .await?;
        if let Some(b3) = v["data"]["b_3"].as_str() {
            self.set_cookie("buvid3", b3);
        }
        if let Some(b4) = v["data"]["b_4"].as_str() {
            self.set_cookie("buvid4", b4);
        }
        Ok(())
    }

    /// 拉 nav，刷新登录态与 wbi 密钥。
    pub async fn refresh_nav(&self) -> Result<NavState, BiliError> {
        self.wait_cooldown().await?;
        self.ensure_fingerprint().await?;
        self.gate(Duration::from_millis(200)).await;
        let _refresh = self.nav_refresh.lock().await;
        self.wait_cooldown().await?;
        self.fetch_nav().await
    }

    async fn fetch_nav(&self) -> Result<NavState, BiliError> {
        let v = self
            .send_json(
                &self.endpoint(API, "/x/web-interface/nav"),
                Duration::ZERO,
                true,
                false,
                true,
            )
            .await?;
        let data = &v["data"];
        let nav = NavState {
            is_login: data["isLogin"].as_bool().unwrap_or(false),
            mid: data["mid"].as_u64().filter(|m| *m > 0),
            uname: data["uname"].as_str().map(|s| s.to_string()),
            avatar: data["face"].as_str().and_then(crate::clean_https_url),
            level: data["level_info"]["current_level"].as_u64().unwrap_or(0) as u8,
            coins: data["money"].as_f64().unwrap_or(0.0),
        };
        *self.nav.write().unwrap_or_else(|e| e.into_inner()) = nav.clone();
        if let Some(keys) = WbiKeys::from_image_urls(
            data["wbi_img"]["img_url"].as_str().unwrap_or_default(),
            data["wbi_img"]["sub_url"].as_str().unwrap_or_default(),
        ) {
            *self.keys.write().unwrap_or_else(|e| e.into_inner()) = Some((keys, Instant::now()));
        }
        Ok(nav)
    }

    #[cfg(test)]
    fn cached_wbi_keys(&self) -> Option<WbiKeys> {
        self.keys
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .filter(|(_, at)| at.elapsed() < KEY_TTL)
            .map(|(keys, _)| keys.clone())
    }

    fn sign_url_cached(&self, base: &str, params: &[(&str, String)]) -> Option<String> {
        let guard = self.keys.read().unwrap_or_else(|e| e.into_inner());
        let (keys, at) = guard.as_ref()?;
        if at.elapsed() >= KEY_TTL {
            return None;
        }
        Some(Self::sign_url(base, params, keys))
    }

    async fn signed_url_on_lane(
        &self,
        lane: WbiLane,
        base: &str,
        params: &[(&str, String)],
    ) -> Result<String, BiliError> {
        if let Some(url) = self.sign_url_cached(base, params) {
            return Ok(url);
        }
        if matches!(lane, WbiLane::General) {
            self.wait_cooldown().await?;
            self.gate(Duration::from_millis(200)).await;
        }
        self.ensure_fingerprint().await?;
        let _refresh = self.nav_refresh.lock().await;
        if let Some(url) = self.sign_url_cached(base, params) {
            return Ok(url);
        }
        if matches!(lane, WbiLane::General) {
            self.wait_cooldown().await?;
        }
        self.fetch_nav().await?;
        self.sign_url_cached(base, params)
            .ok_or_else(|| BiliError::Api {
                code: -1,
                message: "拿不到 wbi 密钥".into(),
            })
    }

    pub(crate) fn endpoint(&self, origin: &str, path: &str) -> String {
        #[cfg(any(test, feature = "test-fixtures"))]
        let origin = self.test_origin.as_deref().unwrap_or(origin);
        let mut url = String::with_capacity(origin.len() + path.len());
        url.push_str(origin);
        url.push_str(path);
        url
    }

    pub(crate) fn test_origin(&self) -> Option<&str> {
        #[cfg(any(test, feature = "test-fixtures"))]
        {
            self.test_origin.as_deref()
        }
        #[cfg(not(any(test, feature = "test-fixtures")))]
        {
            None
        }
    }

    /// 全局串行闸门。B 站对并发很敏感，这里宁可慢。
    async fn gate(&self, min_interval: Duration) {
        let gate = &self.gate;
        Client::wait_slot(gate, min_interval).await;
    }

    /// 播放链路用这条：不和后台请求抢。
    pub async fn gate_play(&self, min_interval: Duration) {
        let gate = &self.play_gate;
        Client::wait_slot(gate, min_interval).await;
    }

    async fn wait_slot(gate: &tokio::sync::Mutex<Option<Instant>>, min_interval: Duration) {
        if min_interval.is_zero() {
            return;
        }
        let mut last = gate.lock().await;
        if let Some(at) = *last {
            let elapsed = at.elapsed();
            if elapsed < min_interval {
                tokio::time::sleep(min_interval - elapsed).await;
            }
        }
        *last = Some(Instant::now());
    }

    async fn wait_cooldown(&self) -> Result<(), BiliError> {
        self.wait_cooldown_for(CooldownBucket::Global).await
    }

    async fn wait_cooldown_for(&self, bucket: CooldownBucket) -> Result<(), BiliError> {
        Client::check_cooldown_slot(&self.cooldown).await?;
        if bucket == CooldownBucket::Space {
            Client::check_cooldown_slot(&self.space_cooldown).await?;
        }
        Ok(())
    }

    async fn check_cooldown_slot(
        slot: &tokio::sync::Mutex<Option<CooldownState>>,
    ) -> Result<(), BiliError> {
        let guard = slot.lock().await;
        if let Some(state) = *guard {
            let now = Instant::now();
            if state.until > now {
                return Err(BiliError::RateLimited {
                    retry_after: ceil_retry_after(state.until - now),
                    message: state.reason.into(),
                });
            }
        }
        Ok(())
    }

    pub async fn get_json(&self, url: &str, min_interval: Duration) -> Result<Value, BiliError> {
        self.get_json_inner(url, min_interval, false, false, false).await
    }

    /// 关系接口：独立闸门，避免被列表预取挡住。
    pub async fn get_json_relation(
        &self,
        url: &str,
        min_interval: Duration,
    ) -> Result<Value, BiliError> {
        self.get_json_inner(url, min_interval, false, true, false).await
    }

    /// 允许未登录响应的版本。只有 nav 这种「游客也能拿到有用数据」的接口该用它。
    pub async fn get_json_allowing_guest(
        &self,
        url: &str,
        min_interval: Duration,
    ) -> Result<Value, BiliError> {
        self.get_json_inner(url, min_interval, true, false, false).await
    }

    async fn get_json_inner(
        &self,
        url: &str,
        min_interval: Duration,
        allow_guest: bool,
        relation: bool,
        ignore_cooldown: bool,
    ) -> Result<Value, BiliError> {
        let (bucket, accepts_cookies) = self.inspect_url(url);
        self.get_json_parsed(
            url,
            bucket,
            accepts_cookies,
            min_interval,
            allow_guest,
            relation,
            ignore_cooldown,
        )
        .await
    }

    async fn get_json_parsed(
        &self,
        url: &str,
        bucket: CooldownBucket,
        accepts_cookies: bool,
        min_interval: Duration,
        allow_guest: bool,
        relation: bool,
        ignore_cooldown: bool,
    ) -> Result<Value, BiliError> {
        loop {
            // 冷却只压普通接口。播放链路是主路径：评论区被限流不该顺手把视频也停了，
            // 真被风控拦下时 classify 仍会重新记一次冷却。
            if !ignore_cooldown {
                self.wait_cooldown_for(bucket).await?;
            }
            let key = InflightKey {
                url: url.to_owned(),
                allow_guest,
                relation,
                ignore_cooldown,
                auth_epoch: accepts_cookies.then(|| self.auth_epoch()),
            };
            let slot = {
                let mut map = self.inflight.lock().unwrap_or_else(|e| e.into_inner());
                if let Some(rx) = map.get(&key) {
                    InflightSlot::Waiter(rx.clone())
                } else {
                    let (tx, rx) = tokio::sync::watch::channel(None);
                    map.insert(key.clone(), rx);
                    InflightSlot::Leader(tx)
                }
            };
            match slot {
                InflightSlot::Leader(tx) => {
                    let guard = InflightLeaderGuard {
                        inflight: &self.inflight,
                        key,
                        tx: Some(tx),
                    };
                    let result = async {
                        self.ensure_fingerprint().await?;
                        self.send_json_parsed(
                            url,
                            bucket,
                            accepts_cookies,
                            min_interval,
                            allow_guest,
                            relation,
                            ignore_cooldown,
                        )
                        .await
                    }
                    .await;
                    return guard.finish(result);
                }
                InflightSlot::Waiter(mut rx) => loop {
                    if let Some(res) = rx.borrow_and_update().clone() {
                        return res;
                    }
                    if rx.changed().await.is_err() {
                        break;
                    }
                },
            }
        }
    }

    async fn send_json(
        &self,
        url: &str,
        min_interval: Duration,
        allow_guest: bool,
        relation: bool,
        ignore_cooldown: bool,
    ) -> Result<Value, BiliError> {
        let (bucket, accepts_cookies) = self.inspect_url(url);
        self.send_json_parsed(
            url,
            bucket,
            accepts_cookies,
            min_interval,
            allow_guest,
            relation,
            ignore_cooldown,
        )
        .await
    }

    async fn send_json_parsed(
        &self,
        url: &str,
        bucket: CooldownBucket,
        accepts_cookies: bool,
        min_interval: Duration,
        allow_guest: bool,
        relation: bool,
        ignore_cooldown: bool,
    ) -> Result<Value, BiliError> {
        if relation {
            Client::wait_slot(&self.relation_gate, min_interval).await;
        } else {
            self.gate(min_interval).await;
        }
        if !ignore_cooldown {
            self.wait_cooldown_for(bucket).await?;
        }

        let req = self
            .session_request_with_cookies(reqwest::Method::GET, url, accepts_cookies)
            .header(reqwest::header::REFERER, REFERER)
            .header(reqwest::header::ORIGIN, "https://www.bilibili.com")
            .header(reqwest::header::ACCEPT, "application/json, text/plain, */*")
            .header(reqwest::header::ACCEPT_LANGUAGE, "zh-CN,zh;q=0.9");
        let resp = self.send(req).await?;
        let status = resp.status();
        let retry_after = parse_retry_after(resp.headers());
        if self.accepts_cookies(resp.url()) {
            self.absorb_cookies(resp.headers());
        }
        let body = Self::read_text_bounded(resp, MAX_RESPONSE_BYTES).await?;

        self.classify_for(bucket, status.as_u16(), retry_after, &body, allow_guest)
            .await
    }

    async fn classify_non_2xx(
        &self,
        bucket: CooldownBucket,
        status: u16,
        retry_after: Option<Duration>,
        body: &str,
        message: Option<&str>,
    ) -> BiliError {
        if status == 429 {
            let wait = ceil_retry_after(retry_after.unwrap_or(RISK_COOLDOWN));
            self.set_cooldown_for(bucket, wait, cooldown_reason(bucket, Some(429)))
                .await;
            return BiliError::RateLimited {
                retry_after: wait,
                message: message.unwrap_or("请求过于频繁").into(),
            };
        }
        if status == 412 {
            self.set_cooldown_for(bucket, RISK_COOLDOWN, cooldown_reason(bucket, Some(-412)))
                .await;
        }
        let head: String = body.chars().take(120).collect();
        BiliError::Blocked { status, head }
    }

    #[cfg(test)]
    async fn classify(
        &self,
        status: u16,
        retry_after: Option<Duration>,
        body: &str,
        allow_guest: bool,
    ) -> Result<Value, BiliError> {
        self.classify_for(CooldownBucket::Global, status, retry_after, body, allow_guest)
            .await
    }

    async fn classify_for(
        &self,
        bucket: CooldownBucket,
        status: u16,
        retry_after: Option<Duration>,
        body: &str,
        allow_guest: bool,
    ) -> Result<Value, BiliError> {
        // 风控时返回的是 HTML 拦截页，不是 JSON。这一条要单独识别。
        let value: Value = match serde_json::from_str(body) {
            Ok(v) => v,
            Err(_) => {
                return Err(self
                    .classify_non_2xx(bucket, status, retry_after, body, None)
                    .await);
            }
        };

        let non_2xx = !(200..300).contains(&status);
        let msg = value["message"]
            .as_str()
            .or_else(|| value["error"].as_str());
        let Some(code) = value.get("code").and_then(Value::as_i64) else {
            if non_2xx {
                return Err(self
                    .classify_non_2xx(bucket, status, retry_after, body, msg)
                    .await);
            }
            return Ok(value);
        };
        match code {
            0 if non_2xx => Err(self
                .classify_non_2xx(bucket, status, retry_after, body, msg)
                .await),
            0 => Ok(value),
            -101 if allow_guest => Ok(value),
            -101 => Err(BiliError::NeedsLogin(
                value["message"].as_str().unwrap_or("未登录").into(),
            )),
            -352 | -412 => {
                self.record_risk_code_for(bucket, code).await;
                let code_tag = if code == -352 { "-352" } else { "-412" };
                let raw = value["message"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("风控");
                let message = if raw.contains(code_tag) {
                    raw.to_string()
                } else {
                    format!("风控（{code_tag}）：{raw}")
                };
                Err(BiliError::RateLimited {
                    retry_after: RISK_COOLDOWN,
                    message,
                })
            }
            -799 => {
                self.record_risk_code_for(bucket, code).await;
                let raw = value["message"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or("请求过于频繁");
                let message = if raw.contains("-799") {
                    raw.to_string()
                } else {
                    format!("请求过于频繁（-799）：{raw}")
                };
                Err(BiliError::RateLimited {
                    retry_after: RATE_LIMIT_COOLDOWN,
                    message,
                })
            }
            other => Err(BiliError::Api {
                code: other,
                message: value["message"].as_str().unwrap_or("未知错误").into(),
            }),
        }
    }

    pub(crate) async fn read_bytes_bounded(
        mut resp: reqwest::Response,
        max_bytes: usize,
    ) -> Result<Vec<u8>, BiliError> {
        let initial_cap = if let Some(len) = resp.content_length() {
            if len > max_bytes as u64 {
                return Err(BiliError::Parse("响应数据超过体积限制".into()));
            }
            (len as usize).min(256 * 1024)
        } else {
            0
        };
        let mut out = Vec::with_capacity(initial_cap);
        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| BiliError::Network(e.without_url().to_string()))?
        {
            if out.len().saturating_add(chunk.len()) > max_bytes {
                return Err(BiliError::Parse("响应数据超过体积限制".into()));
            }
            out.extend_from_slice(&chunk);
        }
        Ok(out)
    }

    pub(crate) async fn read_text_bounded(
        resp: reqwest::Response,
        max_bytes: usize,
    ) -> Result<String, BiliError> {
        let bytes = Self::read_bytes_bounded(resp, max_bytes).await?;
        Ok(String::from_utf8(bytes)
            .unwrap_or_else(|err| String::from_utf8_lossy(err.as_bytes()).into_owned()))
    }

    pub(crate) async fn record_risk_status(&self, response: &reqwest::Response) -> bool {
        let status = response.status();
        if status.is_success() {
            return true;
        }
        match status.as_u16() {
            429 => {
                let wait = ceil_retry_after(parse_retry_after(response.headers()).unwrap_or(RISK_COOLDOWN));
                self.set_cooldown_for(
                    CooldownBucket::Global,
                    wait,
                    cooldown_reason(CooldownBucket::Global, Some(429)),
                )
                .await;
            }
            412 => {
                self.set_cooldown_for(
                    CooldownBucket::Global,
                    RISK_COOLDOWN,
                    cooldown_reason(CooldownBucket::Global, Some(-412)),
                )
                .await;
            }
            _ => {}
        }
        false
    }

    pub(crate) async fn record_risk_code(&self, code: i64) {
        self.record_risk_code_for(CooldownBucket::Global, code)
            .await;
    }

    async fn record_risk_code_for(&self, bucket: CooldownBucket, code: i64) {
        match code {
            -352 | -412 => {
                if code == -352 {
                    *self.keys.write().unwrap_or_else(|e| e.into_inner()) = None;
                }
                self.set_cooldown_for(bucket, RISK_COOLDOWN, cooldown_reason(bucket, Some(code)))
                    .await;
            }
            -799 => {
                self.set_cooldown_for(
                    bucket,
                    RATE_LIMIT_COOLDOWN,
                    cooldown_reason(bucket, Some(-799)),
                )
                .await;
            }
            _ => {}
        }
    }

    /// 取原始字节并限制体积上限，避免超大响应在校验前占满内存。
    pub async fn get_bytes_bounded(
        &self,
        url: &str,
        min_interval: Duration,
        max_bytes: usize,
    ) -> Result<Vec<u8>, BiliError> {
        let resp = self.get_raw(url, min_interval).await?;
        Self::read_bytes_bounded(resp, max_bytes).await
    }

    /// 取原始字节。弹幕接口给的是压缩流，需要调用方自己解。
    pub async fn get_bytes(&self, url: &str, min_interval: Duration) -> Result<Vec<u8>, BiliError> {
        self.get_bytes_bounded(url, min_interval, MAX_RESPONSE_BYTES)
            .await
    }

    /// 取原始文本。弹幕接口返回的是 XML，不是 JSON。
    pub async fn get_text(&self, url: &str, min_interval: Duration) -> Result<String, BiliError> {
        let resp = self.get_raw(url, min_interval).await?;
        Self::read_text_bounded(resp, MAX_RESPONSE_BYTES).await
    }

    pub(crate) async fn get_raw(
        &self,
        url: &str,
        min_interval: Duration,
    ) -> Result<reqwest::Response, BiliError> {
        let resp = self.send_session_get(url, min_interval).await?;
        match resp.status() {
            reqwest::StatusCode::PRECONDITION_FAILED => {
                self.set_cooldown_for(
                    CooldownBucket::Global,
                    RISK_COOLDOWN,
                    cooldown_reason(CooldownBucket::Global, Some(-412)),
                )
                .await;
                Err(BiliError::RateLimited {
                    retry_after: RISK_COOLDOWN,
                    message: "B 站返回 HTTP 412".into(),
                })
            }
            status if !status.is_success() => {
                Err(BiliError::Network(format!("B 站返回 HTTP {status}")))
            }
            _ => Ok(resp),
        }
    }

    pub(crate) async fn send_session_get(
        &self,
        url: &str,
        min_interval: Duration,
    ) -> Result<reqwest::Response, BiliError> {
        self.wait_cooldown().await?;
        self.ensure_fingerprint().await?;
        self.gate(min_interval).await;
        self.wait_cooldown().await?;
        let req = self
            .session_request(reqwest::Method::GET, url)
            .header(reqwest::header::REFERER, REFERER)
            .header(reqwest::header::USER_AGENT, UA);
        self.send(req).await
    }

    /// 把响应里的 Set-Cookie 收进罐里。登录靠的就是这一步。
    fn absorb_cookies(&self, headers: &reqwest::header::HeaderMap) {
        let mut changed = false;
        let mut auth_changed = false;
        let mut jar = self.jar.write().unwrap_or_else(|e| e.into_inner());
        for (name, value, expired) in Self::response_cookie_updates(headers) {
            let entry_changed = if expired || value.is_empty() {
                jar.entries.remove(name).is_some()
            } else if jar.entries.get(name).map(String::as_str) != Some(value) {
                jar.entries.insert(name.to_owned(), value.to_owned());
                true
            } else {
                false
            };
            if entry_changed {
                changed = true;
                if !DEVICE_FINGERPRINT_COOKIES.contains(&name) {
                    auth_changed = true;
                }
            }
        }
        if changed {
            jar.cached_header = None;
            jar.mark_dirty();
            if auth_changed {
                self.bump_auth_epoch();
            }
        }
    }

    fn response_cookie_updates(
        headers: &reqwest::header::HeaderMap,
    ) -> impl Iterator<Item = (&str, &str, bool)> {
        let now_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()
            .and_then(|d| i64::try_from(d.as_secs()).ok());
        headers.get_all("set-cookie").iter().filter_map(move |raw| {
            let mut parts = raw.to_str().ok()?.split(';');
            let pair = parts.next()?;
            let (name, value) = pair.split_once('=')?;
            let name = name.trim();
            if name.is_empty() {
                return None;
            }
            let mut max_age: Option<i64> = None;
            let mut expires_raw: Option<&str> = None;
            for attr in parts {
                let Some((k, v)) = attr.split_once('=') else {
                    continue;
                };
                let k = k.trim();
                let v = v.trim();
                if k.eq_ignore_ascii_case("max-age") {
                    if let Ok(secs) = v.parse::<i64>() {
                        max_age = Some(secs);
                    }
                } else if k.eq_ignore_ascii_case("expires") {
                    expires_raw = Some(v);
                }
            }
            let expired = match max_age {
                Some(secs) => secs <= 0,
                None => expires_raw
                    .zip(now_secs)
                    .is_some_and(|(raw, now)| http_date_is_expired(raw, now)),
            };
            Some((name, value.trim(), expired))
        })
    }

    fn response_cookies(
        headers: &reqwest::header::HeaderMap,
    ) -> impl Iterator<Item = (&str, &str)> {
        Self::response_cookie_updates(headers)
            .filter(|(_, value, expired)| !expired && !value.is_empty())
            .map(|(name, value, _)| (name, value))
    }

    pub(crate) fn prepare_session_rotation(
        &self,
        old_token: &str,
        new_token: String,
        headers: &reqwest::header::HeaderMap,
    ) -> Option<(String, PendingSessionRotation)> {
        let cookies: HashMap<String, String> = Self::response_cookies(headers)
            .map(|(name, value)| (name.to_owned(), value.to_owned()))
            .collect();
        cookies.get("SESSDATA").filter(|value| !value.is_empty())?;
        let csrf = cookies
            .get("bili_jct")
            .filter(|value| !value.is_empty())?
            .clone();
        let jar = self.jar.read().unwrap_or_else(|error| error.into_inner());
        if jar.refresh_token.as_deref() != Some(old_token) {
            return None;
        }
        let mut entries = jar.entries.clone();
        entries.extend(cookies.iter().map(|(k, v)| (k.clone(), v.clone())));
        let snapshot = SessionCookies {
            cookies: entries.into_iter().collect(),
            refresh_token: Some(new_token.clone()),
        };
        Some((
            csrf,
            PendingSessionRotation {
                old_token: old_token.to_owned(),
                new_token,
                cookies,
                prepared_version: jar.version,
                snapshot,
            },
        ))
    }

    pub(crate) fn commit_rotated_session(
        &self,
        pending: PendingSessionRotation,
        save: impl FnOnce(&SessionCookies) -> std::io::Result<()>,
    ) -> bool {
        let still_current = self
            .jar
            .read()
            .unwrap_or_else(|error| error.into_inner())
            .refresh_token
            .as_deref()
            == Some(pending.old_token.as_str());
        if !still_current {
            return false;
        }
        if save(&pending.snapshot).is_err() {
            return false;
        }
        let mut jar = self.jar.write().unwrap_or_else(|error| error.into_inner());
        if jar.refresh_token.as_deref() != Some(pending.old_token.as_str()) {
            return false;
        }
        jar.entries.extend(pending.cookies);
        jar.cached_header = None;
        jar.refresh_token = Some(pending.new_token);
        if jar.version == pending.prepared_version {
            jar.dirty = false;
        }
        jar.version = jar.version.wrapping_add(1);
        self.bump_auth_epoch();
        true
    }

    pub fn set_cookie(&self, name: &str, value: &str) {
        let mut jar = self.jar.write().unwrap_or_else(|error| error.into_inner());
        if jar.entries.get(name).map(String::as_str) == Some(value) {
            return;
        }
        jar.entries.insert(name.to_string(), value.to_string());
        jar.cached_header = None;
        jar.mark_dirty();
        if !DEVICE_FINGERPRINT_COOKIES.contains(&name) {
            self.bump_auth_epoch();
        }
    }

    /// 取走「变脏」标记：返回 true 就说明该落盘了。
    #[cfg(test)]
    fn take_cookies_dirty(&self) -> bool {
        let mut jar = self.jar.write().unwrap();
        std::mem::take(&mut jar.dirty)
    }

    /// 表单 POST。点赞、收藏、建收藏夹都走这里，所以也要过闸门。
    pub async fn post_form(
        &self,
        url: &str,
        form: Vec<(&str, String)>,
    ) -> Result<Value, BiliError> {
        self.post_session(url, |request| request.form(&form)).await
    }

    pub(crate) async fn post_session(
        &self,
        url: &str,
        body: impl FnOnce(reqwest::RequestBuilder) -> reqwest::RequestBuilder,
    ) -> Result<Value, BiliError> {
        let resp = self.send_session_post(url, body).await?;
        let status = resp.status();
        let retry_after = parse_retry_after(resp.headers());
        if self.accepts_cookies(resp.url()) {
            self.absorb_cookies(resp.headers());
        }
        let body = Self::read_text_bounded(resp, MAX_RESPONSE_BYTES).await?;
        self.classify_for(
            CooldownBucket::Global,
            status.as_u16(),
            retry_after,
            &body,
            false,
        )
        .await
    }

    pub(crate) async fn send_session_post(
        &self,
        url: &str,
        body: impl FnOnce(reqwest::RequestBuilder) -> reqwest::RequestBuilder,
    ) -> Result<reqwest::Response, BiliError> {
        self.wait_cooldown().await?;
        self.ensure_fingerprint().await?;
        self.gate(Duration::from_millis(400)).await;
        self.wait_cooldown().await?;

        let req = self
            .session_request(reqwest::Method::POST, url)
            .header(reqwest::header::REFERER, REFERER)
            .header(reqwest::header::ORIGIN, "https://www.bilibili.com")
            .header(reqwest::header::ACCEPT, "application/json, text/plain, */*");
        self.send(body(req)).await
    }

    /// 签名版 GET：先拿密钥，再拼查询串。
    pub async fn signed_get(
        &self,
        base: &str,
        params: Vec<(&str, String)>,
        min_interval: Duration,
    ) -> Result<Value, BiliError> {
        let (bucket, accepts_cookies) = self.inspect_url(base);
        self.wait_cooldown_for(bucket).await?;
        let url = self
            .signed_url_on_lane(WbiLane::General, base, &params)
            .await?;
        self.get_json_parsed(
            &url,
            bucket,
            accepts_cookies,
            min_interval,
            false,
            false,
            false,
        )
        .await
    }

    pub(crate) async fn signed_url(
        &self,
        base: &str,
        params: &[(&str, String)],
    ) -> Result<String, BiliError> {
        self.signed_url_on_lane(WbiLane::General, base, params).await
    }

    fn sign_url(base: &str, params: &[(&str, String)], keys: &WbiKeys) -> String {
        let wts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let query = keys.sign(params, wts);
        let mut url = String::with_capacity(base.len() + 1 + query.len());
        url.push_str(base);
        url.push('?');
        url.push_str(&query);
        url
    }

    /// 同上，但走播放专用闸门：换歌不该排在弹幕和相关推荐后面。
    pub async fn signed_get_play(
        &self,
        base: &str,
        params: Vec<(&str, String)>,
        min_interval: Duration,
    ) -> Result<Value, BiliError> {
        self.gate_play(min_interval).await;
        let url = self
            .signed_url_on_lane(WbiLane::Play, base, &params)
            .await?;
        let (bucket, accepts_cookies) = self.inspect_url(base);
        // 闸门已经过完了，这里用零间隔再走一遍完整流程（含 cookie 吸收），
        // 但不吃别的接口留下的冷却。
        self.get_json_parsed(
            &url,
            bucket,
            accepts_cookies,
            Duration::ZERO,
            false,
            false,
            true,
        )
        .await
    }

    async fn set_cooldown_for(
        &self,
        bucket: CooldownBucket,
        dur: Duration,
        reason: &'static str,
    ) {
        let slot = match bucket {
            CooldownBucket::Global => &self.cooldown,
            CooldownBucket::Space => &self.space_cooldown,
        };
        let mut guard = slot.lock().await;
        let until = Instant::now() + dur;
        *guard = match *guard {
            Some(existing) if existing.until >= until => Some(existing),
            _ => Some(CooldownState { until, reason }),
        };
    }
    #[cfg(test)]
    pub(crate) fn for_test_origin(origin: &str) -> Result<Client, BiliError> {
        let mut client = Client::build(true, None)?;
        client.test_origin = Some(origin.into());
        Ok(client)
    }

    #[cfg(feature = "test-fixtures")]
    pub(crate) fn unreachable_client() -> Client {
        // 即使某些接口直接拼了远端域名而不是走 self.endpoint，也会被本机不可达代理立刻拦截。
        let mut client = Client::build(true, Some("http://127.0.0.1:1")).unwrap();
        client.test_origin = Some("http://127.0.0.1:1".into());
        client
    }
}

#[cfg(any(test, feature = "test-fixtures"))]
pub(crate) mod http_tests {
    use super::*;
    #[cfg(test)]
    use std::sync::atomic::{AtomicUsize, Ordering};
    #[cfg(test)]
    use std::sync::Arc;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::TcpListener;

    pub(crate) async fn local_client(
        mut respond: impl FnMut(&str, &str, &str) -> (u16, Vec<&'static str>, String) + Send + 'static,
    ) -> Client {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut client = Client::build(true, None).unwrap();
        client.test_origin = Some(format!("http://{}", listener.local_addr().unwrap()));
        tokio::spawn(async move {
            loop {
                let (stream, _) = listener.accept().await.unwrap();
                let mut reader = BufReader::new(stream);
                let mut request = String::new();
                if reader.read_line(&mut request).await.unwrap() == 0 {
                    continue;
                }
                let path = request.split_whitespace().nth(1).unwrap();
                let mut headers = String::new();
                while !headers.ends_with("\r\n\r\n") {
                    assert_ne!(reader.read_line(&mut headers).await.unwrap(), 0);
                }
                let length = headers
                    .lines()
                    .find_map(|header| {
                        let (key, value) = header.split_once(':')?;
                        key.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().unwrap())
                    })
                    .unwrap_or_default();
                let mut body = vec![0; length];
                reader.read_exact(&mut body).await.unwrap();
                let from_test = headers.lines().any(|header| {
                    header.split_once(':').is_some_and(|(name, value)| {
                        name.eq_ignore_ascii_case(LOCAL_FIXTURE_HEADER) && value.trim() == "1"
                    })
                });
                let (status, extra_headers, body) = if from_test {
                    respond(path, &headers, std::str::from_utf8(&body).unwrap())
                } else {
                    (404, vec![], String::new())
                };
                let mut response = format!(
                    "HTTP/1.1 {status} Response\r\nContent-Length: {}\r\nConnection: close\r\n",
                    body.len(),
                );
                for header in extra_headers {
                    response.push_str(header);
                    response.push_str("\r\n");
                }
                response.push_str("\r\n");
                response.push_str(&body);
                reader
                    .get_mut()
                    .write_all(response.as_bytes())
                    .await
                    .unwrap();
            }
        });
        client
    }

    #[tokio::test]
    async fn 排队中的普通请求重新检查风控冷却() {
        use std::future::{poll_fn, Future};
        use std::task::Poll;

        let sent = Arc::new(AtomicUsize::new(0));
        let calls = sent.clone();
        let client = local_client(move |_, _, _| {
            calls.fetch_add(1, Ordering::Relaxed);
            (200, vec![], r#"{"code":-352}"#.into())
        }).await;
        client.set_cookie("buvid3", "local-fixture");
        let url = client.endpoint(API, "/risk");
        let first = client.get_json(&url, Duration::from_millis(250));
        let queued = client.post_form(&url, vec![("test", "1".into())]);
        tokio::pin!(first, queued);
        poll_fn(|cx| {
            assert!(first.as_mut().poll(cx).is_pending());
            assert!(queued.as_mut().poll(cx).is_pending());
            Poll::Ready(())
        }).await;
        let (first, queued) = tokio::join!(first, queued);
        assert!(matches!(first, Err(BiliError::RateLimited { .. })));
        assert!(matches!(queued, Err(BiliError::RateLimited { .. })));
        assert_eq!(sent.load(Ordering::Relaxed), 1);
    }

    #[tokio::test]
    async fn 播歌共用一次签名刷新并绕过普通请求冷却() {
        let nav_requests = Arc::new(AtomicUsize::new(0));
        let requests = nav_requests.clone();
        let client = local_client(move |path, _, _| {
            let body = match path {
                "/x/frontend/finger/spi" => r#"{"code":0,"data":{"b_3":"guest-3","b_4":"guest-4"}}"#.to_owned(),
                "/x/web-interface/nav" => {
                    let key = if requests.fetch_add(1, Ordering::Relaxed) == 0 { 'a' } else { 'f' };
                    format!(
                        r#"{{"code":-101,"data":{{"wbi_img":{{"img_url":"https://img.invalid/{}.png","sub_url":"https://img.invalid/{}.png"}}}}}}"#,
                        key.to_string().repeat(32),
                        "0123456789abcdef".repeat(2),
                    )
                }
                "/risk" => r#"{"code":-352}"#.to_owned(),
                path if path.starts_with("/play?") => serde_json::json!({
                    "code": 0,
                    "signature": path.split('&').find(|part| part.starts_with("w_rid=")),
                }).to_string(),
                _ => panic!("意外的请求 {path}"),
            };
            (200, vec![], body)
        }).await;
        let play = client.endpoint(API, "/play");
        let first = client.signed_get_play(&play, vec![], Duration::ZERO);
        let second = client.signed_get_play(&play, vec![], Duration::ZERO);
        let (first, second) = tokio::join!(first, second);
        let first = first.unwrap();
        assert!(first["signature"].is_string());
        assert!(second.unwrap()["signature"].is_string());
        assert_eq!(nav_requests.load(Ordering::Relaxed), 1);
        assert_eq!(client.cookie_value("buvid3").as_deref(), Some("guest-3"));
        assert_eq!(client.cookie_value("buvid4").as_deref(), Some("guest-4"));
        assert!(client.take_cookies_dirty());

        let risk = client.endpoint(API, "/risk");
        assert!(matches!(
            client.get_json(&risk, Duration::ZERO).await,
            Err(BiliError::RateLimited { .. })
        ));
        let _general_gate = client.gate.lock().await;
        assert!(matches!(
            client.signed_get(&play, vec![], Duration::ZERO).await,
            Err(BiliError::RateLimited { .. }),
        ));
        let current = tokio::time::timeout(
            Duration::from_secs(2),
            client.signed_get_play(&play, vec![], Duration::ZERO),
        )
        .await
        .unwrap()
        .unwrap();
        assert_ne!(current["signature"], first["signature"]);
        assert_eq!(nav_requests.load(Ordering::Relaxed), 2);
    }

    #[tokio::test]
    async fn 并发相同_get_合并为一次请求且领队取消后等待者接管() {
        use std::future::{poll_fn, Future};
        use std::task::Poll;

        let hits = Arc::new(AtomicUsize::new(0));
        let seen = hits.clone();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut client = Client::build(true, None).unwrap();
        client.test_origin = Some(format!("http://{}", listener.local_addr().unwrap()));
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let seen = seen.clone();
                tokio::spawn(async move {
                    let mut reader = BufReader::new(stream);
                    let mut request = String::new();
                    if reader.read_line(&mut request).await.unwrap_or(0) == 0 {
                        return;
                    }
                    let path = request.split_whitespace().nth(1).unwrap_or("");
                    let mut headers = String::new();
                    while !headers.ends_with("\r\n\r\n") {
                        if reader.read_line(&mut headers).await.unwrap_or(0) == 0 {
                            return;
                        }
                    }
                    let body = if path == "/slow" {
                        let n = seen.fetch_add(1, Ordering::SeqCst) + 1;
                        tokio::time::sleep(Duration::from_millis(80)).await;
                        format!(r#"{{"code":0,"data":{{"hit":{n}}}}}"#)
                    } else if path == "/cancel" {
                        let n = seen.fetch_add(1, Ordering::SeqCst) + 1;
                        tokio::time::sleep(Duration::from_millis(40)).await;
                        format!(r#"{{"code":0,"data":{{"cancel_hit":{n}}}}}"#)
                    } else {
                        r#"{"code":0,"data":{}}"#.to_owned()
                    };
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = reader.get_mut().write_all(response.as_bytes()).await;
                });
            }
        });

        client.set_cookie("buvid3", "local-fixture");
        let slow = client.endpoint(API, "/slow");
        let started = Instant::now();
        let (a, b, c) = tokio::join!(
            client.get_json(&slow, Duration::from_millis(120)),
            client.get_json(&slow, Duration::from_millis(120)),
            client.get_json(&slow, Duration::from_millis(120)),
        );
        let elapsed = started.elapsed();
        let (a, b, c) = (a.unwrap(), b.unwrap(), c.unwrap());
        assert_eq!(a["data"]["hit"], 1);
        assert_eq!(b["data"]["hit"], 1);
        assert_eq!(c["data"]["hit"], 1);
        assert_eq!(hits.load(Ordering::SeqCst), 1, "3 个并发相同 GET 应只发 1 次请求");
        assert!(elapsed < Duration::from_millis(220), "合并请求不应叠加 3 次延迟与闸门：{elapsed:?}");

        let cancel_url = client.endpoint(API, "/cancel");
        {
            let mut leader = Some(Box::pin(client.get_json(&cancel_url, Duration::ZERO)));
            let mut waiter = Box::pin(client.get_json(&cancel_url, Duration::ZERO));
            poll_fn(|cx| {
                assert!(leader.as_mut().unwrap().as_mut().poll(cx).is_pending());
                assert!(waiter.as_mut().poll(cx).is_pending());
                Poll::Ready(())
            })
            .await;
            drop(leader.take());
            let res = waiter.await.unwrap();
            assert!(res["data"]["cancel_hit"].as_u64().is_some());
        }
        assert!(client.inflight.lock().unwrap().is_empty(), "完成后 inflight 映射应清空");
    }

    #[tokio::test]
    async fn 弹幕返回_http_错误而非_html() {
        let client = local_client(|path, _, _| match path {
            "/x/frontend/finger/spi" => (
                200,
                vec![],
                r#"{"code":0,"data":{"b_3":"guest"}}"#.to_owned(),
            ),
            "/missing" => (404, vec![], "<html>not found</html>".to_owned()),
            "/blocked" => (412, vec![], "<html>blocked</html>".to_owned()),
            "/ok" => (200, vec![], "<i>xml</i>".to_owned()),
            _ => panic!("意外的请求 {path}"),
        })
        .await;
        let endpoint = |path| client.endpoint(API, path);
        assert_eq!(
            client
                .get_text(&endpoint("/ok"), Duration::ZERO)
                .await
                .unwrap(),
            "<i>xml</i>"
        );
        assert!(matches!(
            client.get_text(&endpoint("/missing"), Duration::ZERO).await,
            Err(BiliError::Network(message)) if message.contains("404"),
        ));
        assert!(matches!(
            client.get_bytes(&endpoint("/blocked"), Duration::ZERO).await,
            Err(BiliError::RateLimited { message, .. }) if message.contains("412"),
        ));
    }

    #[tokio::test]
    async fn 登录与登出不复用旧会话的在途请求() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut client = Client::build(true, None).unwrap();
        client.test_origin = Some(format!("http://{}", listener.local_addr().unwrap()));

        let first_started = Arc::new(tokio::sync::Notify::new());
        let first_release = Arc::new(tokio::sync::Notify::new());
        let second_started = Arc::new(tokio::sync::Notify::new());
        let second_release = Arc::new(tokio::sync::Notify::new());
        let hits = Arc::new(AtomicUsize::new(0));

        let (s1, r1, s2, r2, seen) = (
            first_started.clone(),
            first_release.clone(),
            second_started.clone(),
            second_release.clone(),
            hits.clone(),
        );
        tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let (s1, r1, s2, r2, seen) =
                    (s1.clone(), r1.clone(), s2.clone(), r2.clone(), seen.clone());
                tokio::spawn(async move {
                    let mut reader = BufReader::new(stream);
                    let mut request = String::new();
                    if reader.read_line(&mut request).await.unwrap_or(0) == 0 {
                        return;
                    }
                    let path = request.split_whitespace().nth(1).unwrap_or("").to_owned();
                    let mut headers = String::new();
                    while !headers.ends_with("\r\n\r\n") {
                        if reader.read_line(&mut headers).await.unwrap_or(0) == 0 {
                            return;
                        }
                    }
                    let logged_in = headers.contains("SESSDATA=user-token");
                    let body = if path == "/profile" {
                        let n = seen.fetch_add(1, Ordering::SeqCst) + 1;
                        if n == 1 {
                            s1.notify_one();
                            r1.notified().await;
                        } else if n == 2 {
                            s2.notify_one();
                            r2.notified().await;
                        }
                        format!(r#"{{"code":0,"data":{{"auth":{logged_in},"hit":{n}}}}}"#)
                    } else {
                        r#"{"code":0,"data":{}}"#.to_owned()
                    };
                    let response = format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                        body.len()
                    );
                    let _ = reader.get_mut().write_all(response.as_bytes()).await;
                });
            }
        });

        client.set_cookie("buvid3", "local-fixture");
        let url = client.endpoint(API, "/profile");
        let client = Arc::new(client);

        // 1) 未登录请求在途时执行登录（import_cookies），登录后的请求不能合并到旧领队。
        let pre_login = {
            let client = client.clone();
            let url = url.clone();
            tokio::spawn(async move { client.get_json(&url, Duration::ZERO).await })
        };
        tokio::time::timeout(Duration::from_secs(2), first_started.notified())
            .await
            .unwrap();

        client.import_cookies(&[("SESSDATA".into(), "user-token".into())]);
        let post_login = {
            let client = client.clone();
            let url = url.clone();
            tokio::spawn(async move { client.get_json(&url, Duration::ZERO).await })
        };
        tokio::time::timeout(Duration::from_secs(2), second_started.notified())
            .await
            .unwrap();

        // 2) 已登录请求在途时执行登出（clear_cookies），inflight 被清空且登出后请求独立发出。
        client.clear_cookies();
        assert!(
            client.inflight.lock().unwrap().is_empty(),
            "clear_cookies 必须清空 inflight 映射"
        );
        let post_logout = client.get_json(&url, Duration::ZERO).await.unwrap();
        assert_eq!(post_logout["data"]["auth"], false);
        assert_eq!(post_logout["data"]["hit"], 3);

        first_release.notify_one();
        second_release.notify_one();
        let pre_res = pre_login.await.unwrap().unwrap();
        let post_res = post_login.await.unwrap().unwrap();
        assert_eq!(pre_res["data"]["auth"], false);
        assert_eq!(pre_res["data"]["hit"], 1);
        assert_eq!(post_res["data"]["auth"], true);
        assert_eq!(post_res["data"]["hit"], 2);
        assert_eq!(hits.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn 网络错误剥离_url_避免泄漏_qrcode_key_与_wbi_签名() {
        // 1) 连接阶段失败（send 边界）
        let dead_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dead_addr = dead_listener.local_addr().unwrap();
        drop(dead_listener);

        let mut client = Client::build(true, None).unwrap();
        client.test_origin = Some(format!("http://{dead_addr}"));
        client.set_cookie("buvid3", "local-fixture");
        let secret_url = format!(
            "http://{dead_addr}/x/passport-login/web/qrcode/poll?qrcode_key=SECRET_QR_123&w_rid=SECRET_WRID_456"
        );
        let err = client
            .get_json(&secret_url, Duration::ZERO)
            .await
            .unwrap_err();
        let rendered = err.to_string();
        assert!(matches!(err, BiliError::Network(_)), "{err:?}");
        assert!(!rendered.contains("SECRET_QR_123"), "不应泄漏 qrcode_key：{rendered}");
        assert!(!rendered.contains("SECRET_WRID_456"), "不应泄漏 w_rid：{rendered}");
        assert!(!rendered.contains("qrcode_key"), "不应泄漏查询参数：{rendered}");

        // 2) 响应体读取中途断开（read_bytes_bounded 边界）
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut req = [0u8; 1024];
            let _ = stream.read(&mut req).await;
            let _ = stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 4096\r\nConnection: close\r\n\r\npartial")
                .await;
        });
        let mut chunk_client = Client::build(true, None).unwrap();
        chunk_client.test_origin = Some(format!("http://{addr}"));
        chunk_client.set_cookie("buvid3", "local-fixture");
        let chunk_url = format!(
            "http://{addr}/x/web-interface/wbi/view?bvid=BV1xx&w_rid=SECRET_CHUNK_SIG&qrcode_key=SECRET_CHUNK_QR"
        );
        let chunk_err = chunk_client
            .get_json(&chunk_url, Duration::ZERO)
            .await
            .unwrap_err();
        let chunk_rendered = chunk_err.to_string();
        assert!(matches!(chunk_err, BiliError::Network(_)), "{chunk_err:?}");
        assert!(!chunk_rendered.contains("SECRET_CHUNK_SIG"), "{chunk_rendered}");
        assert!(!chunk_rendered.contains("SECRET_CHUNK_QR"), "{chunk_rendered}");
    }
}

#[cfg(test)]
mod logout_tests {
    use super::Client;

    /// 退出登录只该清账号凭据，设备指纹要留着。
    #[test]
    fn 退出登录保留设备指纹() {
        let client = Client::new().expect("client");
        client.import_cookies(&[
            ("buvid3".into(), "DEVICE-3".into()),
            ("buvid4".into(), "DEVICE-4".into()),
            ("b_nut".into(), "1700000000".into()),
            ("SESSDATA".into(), "session".into()),
            ("bili_jct".into(), "csrf".into()),
            ("DedeUserID".into(), "123".into()),
        ]);
        client.clear_cookies();

        assert_eq!(client.cookie_value("buvid3").as_deref(), Some("DEVICE-3"));
        assert_eq!(client.cookie_value("buvid4").as_deref(), Some("DEVICE-4"));
        assert_eq!(client.cookie_value("b_nut").as_deref(), Some("1700000000"));
        assert!(client.cookie_value("SESSDATA").is_none(), "登录凭据必须清掉");
        assert!(client.cookie_value("bili_jct").is_none(), "csrf 必须清掉");
        assert!(client.cookie_value("DedeUserID").is_none());
    }
}

#[cfg(test)]
mod cookie_dirty_tests {
    use super::Client;

    /// 服务端轮换 cookie 时必须标脏，否则只在内存里更新、重启就回到旧值。
    #[test]
    fn 值变化才标脏() {
        let client = Client::new().expect("client");
        client.import_cookies(&[("SESSDATA".into(), "old".into())]);
        // 清掉 import 可能留下的影响，从干净状态开始
        let _ = client.take_cookies_dirty();
        assert!(!client.take_cookies_dirty(), "干净状态不该是脏的");

        // 同一个值重复下发不算变化
        client.set_cookie("SESSDATA", "old");
        assert!(!client.take_cookies_dirty(), "值没变不该标脏");

        client.set_cookie("SESSDATA", "new");
        assert!(client.take_cookies_dirty(), "值变了要标脏");
        assert!(!client.take_cookies_dirty(), "取走之后要复位");

        // 退出登录清理凭据时也要标脏，持久化线程才能把空凭据写回磁盘。
        client.clear_cookies();
        assert!(client.take_cookies_dirty(), "clear_cookies 必须标脏");
        assert!(!client.take_cookies_dirty());

        // 服务端通过 Max-Age=0 或空值删除 cookie 时也要移除条目并标脏。
        client.set_cookie("SESSDATA", "active");
        let _ = client.take_cookies_dirty();
        let mut headers = reqwest::header::HeaderMap::new();
        headers.append(
            "set-cookie",
            "SESSDATA=gone; Max-Age=0; Path=/".parse().unwrap(),
        );
        client.absorb_cookies(&headers);
        assert!(client.cookie_value("SESSDATA").is_none());
        assert!(client.take_cookies_dirty(), "Max-Age=0 删 cookie 应标脏");
    }

    #[test]
    fn cookie_头缓存与原始排序完全一致且变更即失效() {
        let client = Client::new().expect("client");
        client.import_cookies(&[
            ("z".into(), "9".into()),
            ("a".into(), "1".into()),
            ("a-b".into(), "2".into()),
        ]);
        let header_str = |c: &Client| match c.cookie_header() {
            super::CachedCookieHeader::Header(v) => v.to_str().unwrap().to_owned(),
            super::CachedCookieHeader::Raw(s) => s,
            super::CachedCookieHeader::Empty => String::new(),
        };
        assert_eq!(header_str(&client), "a-b=2; a=1; z=9");
        // 再次读取命中缓存，值不变
        assert_eq!(header_str(&client), "a-b=2; a=1; z=9");
        // 更新后失效重建
        client.set_cookie("a", "3");
        assert_eq!(header_str(&client), "a-b=2; a=3; z=9");
        // 清空后只剩设备指纹（此处为空）
        client.clear_cookies();
        assert_eq!(header_str(&client), "");
    }
}

#[cfg(test)]
mod cookie_scope_tests {
    use super::Client;

    #[test]
    fn 只给安全的站内接口附带登录凭据() {
        let client = Client::new().unwrap();
        client.import_cookies(&[("SESSDATA".into(), "synthetic".into())]);
        for (url, expected) in [
            ("https://api.bilibili.com/", true),
            ("https://api.live.bilibili.com/", true),
            ("https://www.bilibili.com/", true),
            ("http://api.bilibili.com/", false),
            ("https://api.bilibili.com:8443/", false),
            ("https://aisubtitle.hdslb.com/", false),
            ("https://api.bilibili.com.example.invalid/", false),
            ("https://api.bilibili.com@example.invalid/", false),
        ] {
            let request = client
                .session_request(reqwest::Method::GET, url)
                .build()
                .unwrap();
            assert_eq!(
                request.headers().contains_key(reqwest::header::COOKIE),
                expected,
                "{url}"
            );
        }
    }

    #[test]
    fn expires_过去时间会标记_cookie_过期且_max_age_优先() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.append(
            "set-cookie",
            "OLD=abc; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/".parse().unwrap(),
        );
        headers.append(
            "set-cookie",
            "LIVE=abc; Expires=Wed, 01 Jan 2098 00:00:00 GMT; Path=/".parse().unwrap(),
        );
        headers.append(
            "set-cookie",
            "KEEP=abc; Max-Age=3600; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/".parse().unwrap(),
        );
        headers.append(
            "set-cookie",
            "DROP=abc; Max-Age=0; Expires=Wed, 01 Jan 2098 00:00:00 GMT; Path=/".parse().unwrap(),
        );
        let got: Vec<(&str, &str, bool)> = Client::response_cookie_updates(&headers).collect();
        assert_eq!(
            got,
            vec![
                ("OLD", "abc", true),
                ("LIVE", "abc", false),
                ("KEEP", "abc", false),
                ("DROP", "abc", true),
            ]
        );
    }

    #[tokio::test]
    async fn 无_code_或伪_code_0_的非_2xx_响应不会被当成成功() {
        let client = Client::new().unwrap();
        assert!(matches!(
            client.classify(502, None, "{\"error\":\"bad gateway\"}", false).await,
            Err(crate::BiliError::Blocked { status: 502, .. })
        ));
        assert!(matches!(
            client.classify(502, None, "{\"code\":0}", false).await,
            Err(crate::BiliError::Blocked { status: 502, .. })
        ));
        assert!(matches!(
            client.classify(429, Some(std::time::Duration::from_secs(7)), "{\"message\":\"too many requests\"}", false).await,
            Err(crate::BiliError::RateLimited { retry_after, .. }) if retry_after == std::time::Duration::from_secs(7)
        ));
        assert!(client.wait_cooldown().await.is_err(), "429 应进入冷却窗口");
        assert!(matches!(
            client.classify(429, Some(std::time::Duration::from_secs(5)), "<html>429</html>", false).await,
            Err(crate::BiliError::RateLimited { .. })
        ));
        assert!(client.classify(200, None, "{\"ok\":true}", false).await.is_ok());
        assert!(matches!(
            client.classify(412, None, "{\"message\":\"blocked\"}", false).await,
            Err(crate::BiliError::Blocked { status: 412, .. })
        ));
        assert!(!super::http_date_is_expired("Thu, 01 Jan 999999999999999999 00:00:00 GMT", 1_700_000_000));
        assert!(!super::http_date_is_expired("Thu, 01 Jan -5 00:00:00 GMT", 1_700_000_000));
        assert!(!super::http_date_is_expired("Thu, 01 Jan +5 00:00:00 GMT", 1_700_000_000));
        assert!(!super::http_date_is_expired("Mon, 30 Feb 2026 00:00:00 GMT", 1_800_000_000));
        assert!(!super::http_date_is_expired("Fri, 31 Apr 2026 00:00:00 GMT", 1_800_000_000));
        assert!(super::http_date_is_expired("Thu, 29 Feb 2024 00:00:00 GMT", 1_800_000_000));
    }

    #[tokio::test]
    async fn classify_保留_352_与_412_错误码且_keys_锁中毒可恢复() {
        use crate::wbi::WbiKeys;

        let client = Client::new().unwrap();
        let keys = WbiKeys::from_image_urls(
            &format!("https://img.invalid/{}.png", "a".repeat(32)),
            &format!("https://img.invalid/{}.png", "b".repeat(32)),
        )
        .unwrap();
        *client.keys.write().unwrap() = Some((keys.clone(), std::time::Instant::now()));

        let err_412 = client
            .classify(200, None, r#"{"code":-412,"message":"request was banned"}"#, false)
            .await
            .unwrap_err();
        match err_412 {
            crate::BiliError::RateLimited { message, .. } => {
                assert!(message.contains("-412"), "{message}");
                assert!(!message.contains("-352"), "{message}");
                assert!(message.contains("request was banned"), "{message}");
            }
            other => panic!("期望 RateLimited(-412)，实际 {other:?}"),
        }
        assert!(client.cached_wbi_keys().is_some(), "-412 不应清空 WBI 密钥");

        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = client.keys.write().unwrap();
            panic!("poison wbi keys");
        }));
        assert!(client.keys.is_poisoned());
        let err_352 = client
            .classify(200, None, r#"{"code":-352,"message":""}"#, false)
            .await
            .unwrap_err();
        match err_352 {
            crate::BiliError::RateLimited { message, .. } => {
                assert!(message.contains("-352"), "{message}");
                assert!(!message.contains("-412"), "{message}");
            }
            other => panic!("期望 RateLimited(-352)，实际 {other:?}"),
        }
        assert!(client.cached_wbi_keys().is_none(), "-352 应清空 WBI 密钥并从中毒锁恢复");
    }

    #[test]
    fn ua_匹配当前操作系统平台() {
        #[cfg(target_os = "macos")]
        assert!(super::UA.contains("Macintosh"));
        #[cfg(target_os = "windows")]
        assert!(super::UA.contains("Windows NT"));
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        assert!(super::UA.contains("Linux"));
    }

    #[tokio::test]
    async fn read_text_bounded_拦截超过上限的响应体() {
        let client = super::http_tests::local_client(|path, _, _| match path {
            "/x/frontend/finger/spi" => (200, vec![], r#"{"code":0,"data":{"b_3":"g"}}"#.into()),
            "/huge" => (200, vec![], "x".repeat(128)),
            other => panic!("意外请求：{other}"),
        })
        .await;
        let resp = client
            .get_raw(&client.endpoint(super::API, "/huge"), std::time::Duration::ZERO)
            .await
            .unwrap();
        let err = Client::read_text_bounded(resp, 64).await.unwrap_err();
        assert!(matches!(err, crate::BiliError::Parse(ref m) if m.contains("体积限制")));
    }

    #[test]
    fn 冷却分桶与秒数向上取整() {
        use super::{ceil_retry_after, cooldown_bucket, CooldownBucket};
        use std::time::Duration;

        assert_eq!(
            cooldown_bucket("https://api.bilibili.com/x/space/wbi/arc/search?mid=1&w_rid=abc"),
            CooldownBucket::Space
        );
        assert_eq!(
            cooldown_bucket("http://127.0.0.1:8080/x/space/wbi/acc/info?mid=1"),
            CooldownBucket::Space
        );
        assert_eq!(
            cooldown_bucket("https://api.bilibili.com/x/space/arc/search/?mid=1"),
            CooldownBucket::Space
        );
        for non_space in [
            "https://api.bilibili.com/x/space/wbi/arc/search/extra",
            "https://api.bilibili.com/x/web-interface/card?mid=1&photo=1",
            "https://api.bilibili.com/x/relation/stat?vmid=1",
            "https://api.bilibili.com/x/web-interface/popular?pn=1&ps=50",
            "https://api.bilibili.com/x/web-interface/wbi/search/type?keyword=a",
        ] {
            assert_eq!(cooldown_bucket(non_space), CooldownBucket::Global, "{non_space}");
        }

        assert_eq!(ceil_retry_after(Duration::ZERO), Duration::from_secs(1));
        assert_eq!(ceil_retry_after(Duration::from_nanos(1)), Duration::from_secs(1));
        assert_eq!(ceil_retry_after(Duration::new(54, 488_874_250)), Duration::from_secs(55));
        assert_eq!(format!("{:?}", ceil_retry_after(Duration::new(54, 488_874_250))), "55s");
        assert_eq!(ceil_retry_after(Duration::from_secs(55)), Duration::from_secs(55));
    }

    #[tokio::test]
    async fn 全局_799_触发全局冷却并向上取整秒数() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        use std::time::Duration;

        let hits = Arc::new(AtomicUsize::new(0));
        let seen_hits = hits.clone();
        let client = super::http_tests::local_client(move |path, _, _| match path {
            "/x/frontend/finger/spi" => (
                200,
                vec![],
                r#"{"code":0,"data":{"b_3":"guest-3","b_4":"guest-4"}}"#.into(),
            ),
            "/x/web-interface/nav" => (
                200,
                vec![],
                r#"{"code":-101,"data":{"wbi_img":{"img_url":"https://img.invalid/7cd084941338484aae1ad9425b84077c.png","sub_url":"https://img.invalid/4932caff0ff746eab6f01bf08b70ac45.png"}}}"#.into(),
            ),
            "/x/web-interface/popular?pn=1&ps=50" => {
                seen_hits.fetch_add(1, Ordering::Relaxed);
                (200, vec![], r#"{"code":-799,"message":"请求过于频繁"}"#.into())
            }
            other => panic!("冷却期间不应继续请求：{other}"),
        })
        .await;

        let popular = client.endpoint(super::API, "/x/web-interface/popular?pn=1&ps=50");
        let first = client.get_json(&popular, Duration::ZERO).await.unwrap_err();
        match first {
            crate::BiliError::RateLimited {
                retry_after,
                message,
            } => {
                assert_eq!(retry_after, Duration::from_secs(10));
                assert!(message.contains("-799"), "{message}");
            }
            other => panic!("期望 -799 RateLimited，实际：{other:?}"),
        }

        let second = client.get_json(&popular, Duration::ZERO).await.unwrap_err();
        match &second {
            crate::BiliError::RateLimited {
                retry_after,
                message,
            } => {
                assert_eq!(retry_after.subsec_nanos(), 0, "冷却秒数应为整数秒：{retry_after:?}");
                assert!(*retry_after >= Duration::from_secs(1) && *retry_after <= Duration::from_secs(10));
                assert!(message.contains("-799"), "{message}");
            }
            other => panic!("期望全局冷却 RateLimited，实际：{other:?}"),
        }
        let rendered = second.to_string();
        assert!(!rendered.contains('.'), "冷却提示不应带小数秒：{rendered}");
        assert!(rendered.contains(" 秒后重试"), "{rendered}");

        let space_url = client.endpoint(super::API, "/x/space/wbi/arc/search");
        assert!(matches!(
            client.signed_get(&space_url, vec![("mid", "1".into())], Duration::ZERO).await,
            Err(crate::BiliError::RateLimited { ref message, .. }) if message.contains("-799")
        ));
        assert_eq!(hits.load(Ordering::Relaxed), 1);
    }
}

fn parse_retry_after(headers: &reqwest::header::HeaderMap) -> Option<Duration> {
    let raw = headers.get("retry-after")?.to_str().ok()?.trim();
    if raw.is_empty() || !raw.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let secs = raw.parse::<u64>().ok()?.clamp(1, 300);
    Some(Duration::from_secs(secs))
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 => {
            if (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 {
                29
            } else {
                28
            }
        }
        _ => 0,
    }
}

/// 解析 IMF-fixdate / RFC 850 格式的 HTTP 日期并判断是否已过期（无需外部时间库）。
fn http_date_is_expired(raw: &str, now_secs: i64) -> bool {
    let body = raw
        .trim()
        .split_once(',')
        .map_or(raw.trim(), |(_, rest)| rest.trim());
    let mut parts = body.split_whitespace();
    let Some(date_or_day) = parts.next() else {
        return false;
    };
    let (day_str, mon_str, year_str, time_str) = if let Some((d, rest)) = date_or_day.split_once('-') {
        let Some((m, y)) = rest.split_once('-') else {
            return false;
        };
        let Some(t) = parts.next() else {
            return false;
        };
        (d, m, y, t)
    } else {
        let (Some(m), Some(y), Some(t)) = (parts.next(), parts.next(), parts.next()) else {
            return false;
        };
        (date_or_day, m, y, t)
    };
    if day_str.is_empty()
        || !day_str.bytes().all(|b| b.is_ascii_digit())
        || year_str.is_empty()
        || !year_str.bytes().all(|b| b.is_ascii_digit())
    {
        return false;
    }
    let Ok(day) = day_str.parse::<u32>() else { return false };
    let month: u32 = match mon_str.to_ascii_lowercase().as_str() {
        "jan" => 1,
        "feb" => 2,
        "mar" => 3,
        "apr" => 4,
        "may" => 5,
        "jun" => 6,
        "jul" => 7,
        "aug" => 8,
        "sep" => 9,
        "oct" => 10,
        "nov" => 11,
        "dec" => 12,
        _ => return false,
    };
    let Ok(mut year) = year_str.parse::<i64>() else { return false };
    if year_str.len() == 2 {
        year += if year >= 70 { 1900 } else { 2000 };
    }
    if !(1601..=9999).contains(&year) || !(1..=days_in_month(year, month)).contains(&day) {
        return false;
    }
    let mut hms = time_str.split(':');
    let (Some(h), Some(m), Some(s)) = (
        hms.next().and_then(|v| v.parse::<i64>().ok()),
        hms.next().and_then(|v| v.parse::<i64>().ok()),
        hms.next().and_then(|v| v.parse::<i64>().ok()),
    ) else {
        return false;
    };
    if !(0..24).contains(&h) || !(0..60).contains(&m) || !(0..61).contains(&s) {
        return false;
    }
    // Howard Hinnant 公历日期转 Unix 天数算法。
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = i64::from(month) + if month > 2 { -3 } else { 9 };
    let doy = (153 * mp + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let ts = days
        .saturating_mul(86_400)
        .saturating_add(h * 3600 + m * 60 + s);
    ts <= now_secs
}
