//! 把一条带签名的音轨 URL 变成 `Read + Seek`。
//!
//! 这是「音频层不认识 B 站」那条边界的实现处：Referer 和 cookie 都在这里加上，
//! seek 靠重新发 Range 请求完成。

use std::io::{self, Read, Seek, SeekFrom};
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// 一次 Range 最多拉这么多。长连接一旦被 CDN 挂住，整条流会永久停住；
/// 分成小块后，单块超时就能丢掉连接、从当前偏移重连。
const CHUNK_SIZE: u64 = 256 * 1024;

pub struct RemoteMedia {
    client: reqwest::blocking::Client,
    url: String,
    headers: Vec<(String, String)>,
    pos: u64,
    total: Option<u64>,
    prefix: Arc<[u8]>,
    response: Mutex<Option<RangeResponse>>,
}

struct RangeResponse {
    body: reqwest::blocking::Response,
    end: Option<u64>,
}

fn content_range(headers: &reqwest::header::HeaderMap) -> Option<(u64, u64, Option<u64>)> {
    let value = headers.get(reqwest::header::CONTENT_RANGE)?.to_str().ok()?;
    let (range, total) = value.strip_prefix("bytes ")?.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let start = start.parse::<u64>().ok()?;
    let end = end.parse::<u64>().ok()?.checked_add(1)?;
    let total = total.parse::<u64>().ok();
    (start < end && total.map_or(true, |total| end <= total)).then_some((start, end, total))
}

#[derive(Clone)]
pub struct MediaPrefix {
    bytes: Arc<[u8]>,
    total: u64,
}

impl MediaPrefix {
    pub async fn fetch(
        client: &reqwest::Client,
        url: &str,
        headers: &[(String, String)],
        limit: usize,
    ) -> Option<Self> {
        if limit == 0 {
            return None;
        }
        let parsed = validate_media_url(url).ok()?;
        let mut request = client
            .get(parsed)
            .timeout(Duration::from_secs(6))
            .header("Accept-Encoding", "identity");
        for (key, value) in headers {
            request = request.header(key, value);
        }
        let mut response = request
            .header("Range", format!("bytes=0-{}", limit - 1))
            .send()
            .await
            .ok()?;
        if response.status() != reqwest::StatusCode::PARTIAL_CONTENT {
            return None;
        }
        for encoding in response.headers().get_all(reqwest::header::CONTENT_ENCODING) {
            let value = encoding.to_str().ok()?.trim();
            if !value.is_empty() && !value.eq_ignore_ascii_case("identity") {
                return None;
            }
        }
        let (start, end, total) = content_range(response.headers())?;
        if start != 0 || end > limit as u64 {
            return None;
        }
        let mut bytes = Vec::with_capacity(end as usize);
        while let Some(chunk) = response.chunk().await.ok()? {
            if bytes.len() + chunk.len() > end as usize {
                return None;
            }
            bytes.extend_from_slice(&chunk);
        }
        (bytes.len() == end as usize).then_some(Self {
            bytes: bytes.into(),
            total: total?,
        })
    }

    #[cfg(any(test, feature = "test-fixtures"))]
    pub fn from_bytes_for_test(bytes: Vec<u8>, total: u64) -> Self {
        Self {
            bytes: bytes.into(),
            total,
        }
    }

    pub fn range(&self, range: &str) -> Option<(u64, u64, u64)> {
        let last = self.total.checked_sub(1)?;
        let (start, end) = range.strip_prefix("bytes=")?.split_once('-')?;
        let start: u64 = start.parse().ok()?;
        let end: u64 = if end.is_empty() {
            last
        } else {
            end.parse::<u64>().ok()?.min(last)
        };
        (start <= end && start < self.bytes.len() as u64).then_some((start, end, self.total))
    }
}

const ALLOW_TEST_LOOPBACK: bool = cfg!(any(test, feature = "test-fixtures"));

fn is_tun_fake_ip_v4(v4: std::net::Ipv4Addr) -> bool {
    matches!(v4.octets(), [198, 18..=19, _, _])
}

fn is_test_loopback_ip(ip: std::net::IpAddr) -> bool {
    match ip {
        std::net::IpAddr::V4(v4) => v4 == std::net::Ipv4Addr::LOCALHOST,
        std::net::IpAddr::V6(v6) => v6 == std::net::Ipv6Addr::LOCALHOST,
    }
}

fn is_non_public_v4(v4: std::net::Ipv4Addr) -> bool {
    if is_tun_fake_ip_v4(v4) {
        // 显式放行 Clash/Surge/sing-box 等 TUN 代理使用的 198.18.0.0/15 Fake-IP。
        return false;
    }
    let octets = v4.octets();
    v4.is_loopback()
        || v4.is_unspecified()
        || v4.is_link_local()
        || v4.is_private()
        || v4.is_broadcast()
        || v4.is_multicast()
        || v4.is_documentation()
        || octets[0] == 0
        || octets[0] >= 240
        || matches!(octets, [100, 64..=127, _, _] | [192, 0, 0, _])
}

fn is_non_public_v6(v6: std::net::Ipv6Addr) -> bool {
    let s = v6.segments();
    let nat64_well_known = matches!(s, [0x0064, 0xff9b, 0, 0, 0, 0, _, _]);
    let nat64_local = s[0] == 0x0064 && s[1] == 0xff9b && s[2] == 0x0001;
    let ipv4_translated = matches!(s, [0, 0, 0, 0, 0xffff, 0, _, _]);
    let teredo = s[0] == 0x2001 && s[1] == 0x0000;
    let benchmarking = s[0] == 0x2001 && s[1] == 0x0002 && s[2] == 0x0000;
    let documentation =
        (s[0] == 0x2001 && s[1] == 0x0db8) || (s[0] == 0x3fff && (s[1] & 0xf000) == 0);
    let discard = matches!(s, [0x0100, 0, 0, 0, _, _, _, _]);
    let site_local = (s[0] & 0xffc0) == 0xfec0;
    let six_to_four_non_public = s[0] == 0x2002
        && is_non_public_v4(std::net::Ipv4Addr::from((u32::from(s[1]) << 16) | u32::from(s[2])));
    let nat64_non_public = nat64_well_known
        && is_non_public_v4(std::net::Ipv4Addr::from((u32::from(s[6]) << 16) | u32::from(s[7])));
    let translated_non_public = ipv4_translated
        && is_non_public_v4(std::net::Ipv4Addr::from((u32::from(s[6]) << 16) | u32::from(s[7])));
    v6.is_loopback()
        || v6.is_unspecified()
        || v6.is_multicast()
        || (s[0] & 0xffc0) == 0xfe80
        || (s[0] & 0xfe00) == 0xfc00
        || site_local
        || discard
        || benchmarking
        || documentation
        || nat64_local
        || teredo
        || six_to_four_non_public
        || nat64_non_public
        || translated_non_public
        || v6.to_ipv4_mapped().is_some_and(is_non_public_v4)
        || v6.to_ipv4().is_some_and(is_non_public_v4)
}

fn is_allowed_media_ip_with_loopback(ip: std::net::IpAddr, allow_loopback: bool) -> bool {
    if allow_loopback && is_test_loopback_ip(ip) {
        return true;
    }
    match ip {
        std::net::IpAddr::V4(v4) => !is_non_public_v4(v4),
        std::net::IpAddr::V6(v6) => !is_non_public_v6(v6),
    }
}

pub fn is_allowed_media_ip(ip: std::net::IpAddr) -> bool {
    is_allowed_media_ip_with_loopback(ip, ALLOW_TEST_LOOPBACK)
}

fn is_loopback_url_host(url: &reqwest::Url) -> bool {
    let Some(host) = url.host_str() else {
        return false;
    };
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    if lower == "localhost" {
        return true;
    }
    let bare = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.');
    bare.parse::<std::net::IpAddr>()
        .is_ok_and(is_test_loopback_ip)
}

fn validate_parsed_media_url(url: &reqwest::Url, allow_loopback: bool) -> Result<(), String> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err("媒体地址仅支持 HTTP(S) 协议".into());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("媒体地址不允许包含凭据".into());
    }
    let Some(host) = url.host_str() else {
        return Err("媒体地址缺少主机名".into());
    };
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    if lower.is_empty() {
        return Err("媒体地址缺少主机名".into());
    }
    if lower == "localhost" {
        if !allow_loopback {
            return Err("媒体地址指向受限主机".into());
        }
        return Ok(());
    }
    if lower.ends_with(".localhost") {
        return Err("媒体地址指向受限主机".into());
    }
    let bare = host
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.');
    if let Ok(ip) = bare.parse::<std::net::IpAddr>() {
        if !is_allowed_media_ip_with_loopback(ip, allow_loopback) {
            return Err("媒体地址指向受限网络地址".into());
        }
    }
    Ok(())
}

fn validate_media_url_with_loopback(
    raw: &str,
    allow_loopback: bool,
) -> Result<reqwest::Url, String> {
    if raw.is_empty() || raw.chars().any(char::is_whitespace) {
        return Err("媒体地址无效".into());
    }
    let parsed = reqwest::Url::parse(raw).map_err(|_| "媒体地址无效".to_string())?;
    validate_parsed_media_url(&parsed, allow_loopback)?;
    Ok(parsed)
}

/// 校验媒体流地址：仅允许无凭据的 HTTP(S) 公网地址，拦截环回、链路本地、私网及保留字面量，
/// 显式放行 TUN Fake-IP（`198.18.0.0/15`）；仅测试/夹具构建放行 `127.0.0.1`/`::1`/`localhost`。
pub fn validate_media_url(raw: &str) -> Result<reqwest::Url, String> {
    validate_media_url_with_loopback(raw, ALLOW_TEST_LOOPBACK)
}

fn filter_resolved_media_addrs(
    addrs: Vec<std::net::SocketAddr>,
    allow_loopback: bool,
) -> Result<Vec<std::net::SocketAddr>, Box<dyn std::error::Error + Send + Sync>> {
    if addrs.is_empty() {
        return Err(Box::new(io::Error::new(
            io::ErrorKind::NotFound,
            "未解析到可用的媒体服务器地址",
        )));
    }
    if addrs
        .iter()
        .any(|addr| !is_allowed_media_ip_with_loopback(addr.ip(), allow_loopback))
    {
        return Err(Box::new(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "媒体域名解析到了受限网络地址",
        )));
    }
    Ok(addrs)
}

/// 媒体客户端专用 DNS 解析器：拒绝解析到环回、链路本地、RFC1918、ULA 与未指定地址，
/// 显式放行 `198.18.0.0/15` TUN Fake-IP（测试/夹具构建放行本机环回）。
#[derive(Debug, Clone, Copy)]
pub struct SafeMediaDnsResolver {
    allow_loopback: bool,
}

impl Default for SafeMediaDnsResolver {
    fn default() -> Self {
        Self::new()
    }
}

impl SafeMediaDnsResolver {
    pub const fn new() -> Self {
        Self {
            allow_loopback: ALLOW_TEST_LOOPBACK,
        }
    }

    #[cfg(test)]
    fn with_loopback(allow_loopback: bool) -> Self {
        Self { allow_loopback }
    }
}

impl reqwest::dns::Resolve for SafeMediaDnsResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        let host = name.as_str().to_owned();
        let allow_loopback = self.allow_loopback;
        Box::pin(async move {
            let lower = host.trim_end_matches('.').to_ascii_lowercase();
            if lower.is_empty()
                || (lower == "localhost" && !allow_loopback)
                || lower.ends_with(".localhost")
            {
                return Err(Box::new(io::Error::new(
                    io::ErrorKind::PermissionDenied,
                    "媒体地址指向受限主机",
                )) as Box<dyn std::error::Error + Send + Sync>);
            }
            let addrs: Vec<std::net::SocketAddr> =
                tokio::net::lookup_host((host.as_str(), 0u16))
                    .await
                    .map_err(|err| Box::new(err) as Box<dyn std::error::Error + Send + Sync>)?
                    .collect();
            let filtered = filter_resolved_media_addrs(addrs, allow_loopback)?;
            Ok(Box::new(filtered.into_iter()) as reqwest::dns::Addrs)
        })
    }
}

fn is_allowed_media_redirect_with_loopback(
    origin: &reqwest::Url,
    next: &reqwest::Url,
    allow_test_loopback: bool,
) -> bool {
    let allow_loopback = allow_test_loopback && is_loopback_url_host(origin);
    validate_parsed_media_url(origin, allow_loopback).is_ok()
        && validate_parsed_media_url(next, allow_loopback).is_ok()
}

/// 校验媒体上游重定向目标：仅允许 HTTP(S) 且不含凭据，禁止公网或非公网初始地址跳往内网、本机或保留地址，
/// 显式放行 `198.18.0.0/15` TUN Fake-IP（测试/夹具构建仅在源地址本身为本机环回时放行环回跳转）。
pub fn is_allowed_media_redirect(origin: &reqwest::Url, next: &reqwest::Url) -> bool {
    is_allowed_media_redirect_with_loopback(origin, next, ALLOW_TEST_LOOPBACK)
}

pub fn safe_media_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 10 {
            return attempt.error("重定向次数过多");
        }
        let next = attempt.url();
        let previous = attempt.previous();
        let all_loopback_prev = ALLOW_TEST_LOOPBACK
            && !previous.is_empty()
            && previous.iter().all(is_loopback_url_host);
        let valid_prev = previous
            .iter()
            .all(|hop| validate_parsed_media_url(hop, all_loopback_prev).is_ok());
        if !valid_prev || validate_parsed_media_url(next, all_loopback_prev).is_err() {
            return attempt.error("上游重定向目标不被允许");
        }
        attempt.follow()
    })
}

pub fn build_async_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(5))
        .timeout(Duration::from_secs(12))
        .no_gzip()
        .redirect(safe_media_redirect_policy())
        .dns_resolver(Arc::new(SafeMediaDnsResolver::new()))
        .build()
        .map_err(|e| e.without_url().to_string())
}

fn is_permanent_media_error(err: &io::Error) -> bool {
    matches!(
        err.kind(),
        io::ErrorKind::InvalidData
            | io::ErrorKind::InvalidInput
            | io::ErrorKind::NotFound
            | io::ErrorKind::PermissionDenied
    )
}

impl RemoteMedia {
    pub fn build_client() -> Result<reqwest::blocking::Client, String> {
        reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(8))
            .connect_timeout(Duration::from_secs(4))
            .pool_max_idle_per_host(4)
            .pool_idle_timeout(Duration::from_secs(90))
            .tcp_nodelay(true)
            .tcp_keepalive(Duration::from_secs(30))
            .no_gzip()
            .redirect(safe_media_redirect_policy())
            .dns_resolver(Arc::new(SafeMediaDnsResolver::new()))
            .build()
            .map_err(|e| e.without_url().to_string())
    }

    pub fn open(
        url: impl Into<String>,
        headers: Vec<(String, String)>,
    ) -> Result<RemoteMedia, String> {
        Self::open_with_prefix(url.into(), headers, None)
    }

    pub fn open_with_prefix(
        url: String,
        headers: Vec<(String, String)>,
        prefix: Option<MediaPrefix>,
    ) -> Result<RemoteMedia, String> {
        validate_media_url(&url)?;
        let client = Self::build_client()?;
        Self::open_with_client(client, url, headers, prefix)
    }

    pub fn open_with_client(
        client: reqwest::blocking::Client,
        url: String,
        headers: Vec<(String, String)>,
        prefix: Option<MediaPrefix>,
    ) -> Result<RemoteMedia, String> {
        validate_media_url(&url)?;
        if let Some(prefix) = prefix {
            return Ok(Self::from_prefix(client, url, headers, prefix));
        }
        // MP4 读取器需要完整长度来计算 seek 边界。
        let mut probe = client.get(&url);
        for (k, v) in &headers {
            probe = probe.header(k.as_str(), v.as_str());
        }
        let head = probe
            .header("Range", "bytes=0-0")
            .send()
            .and_then(reqwest::blocking::Response::error_for_status)
            .map_err(|e| e.without_url().to_string())?;
        let total = match head.status() {
            reqwest::StatusCode::PARTIAL_CONTENT => {
                content_range(head.headers()).and_then(|(_, _, total)| total)
            }
            reqwest::StatusCode::OK => head.content_length(),
            _ => None,
        };
        Ok(RemoteMedia {
            client,
            url,
            headers,
            pos: 0,
            total,
            prefix: Arc::default(),
            response: Mutex::new(None),
        })
    }

    pub fn from_prefix(
        client: reqwest::blocking::Client,
        url: String,
        headers: Vec<(String, String)>,
        prefix: MediaPrefix,
    ) -> Self {
        Self {
            client,
            url,
            headers,
            pos: 0,
            total: Some(prefix.total),
            prefix: prefix.bytes,
            response: Mutex::new(None),
        }
    }

    fn open_response(&mut self) -> io::Result<RangeResponse> {
        validate_media_url(&self.url)
            .map_err(|msg| io::Error::new(io::ErrorKind::InvalidInput, msg))?;
        let mut req = self.client.get(&self.url);
        for (k, v) in &self.headers {
            req = req.header(k.as_str(), v.as_str());
        }
        let end = match self.total {
            Some(total) if self.pos < total => self
                .pos
                .saturating_add(CHUNK_SIZE - 1)
                .min(total.saturating_sub(1)),
            _ => self.pos.saturating_add(CHUNK_SIZE - 1),
        };
        let body = req
            .header("Range", format!("bytes={}-{}", self.pos, end))
            .send()
            .map_err(|err| {
                let sanitized = err.without_url();
                if sanitized.is_redirect() || sanitized.is_builder() {
                    io::Error::new(io::ErrorKind::InvalidInput, sanitized)
                } else {
                    io::Error::other(sanitized)
                }
            })?;
        let response_end = match body.status() {
            reqwest::StatusCode::PARTIAL_CONTENT => {
                let (_, response_end, total) = content_range(body.headers())
                    .filter(|(start, response_end, _)| {
                        *start == self.pos && *response_end <= end.saturating_add(1)
                    })
                    .ok_or_else(|| {
                        io::Error::new(
                            io::ErrorKind::InvalidData,
                            "音频源返回了错误的 Content-Range",
                        )
                    })?;
                self.total = total.or(self.total);
                Some(response_end)
            }
            reqwest::StatusCode::OK if self.pos == 0 => {
                self.total = body.content_length().or(self.total);
                self.total
            }
            reqwest::StatusCode::OK => {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "音频源忽略了 Range 请求并返回 200 OK",
                ));
            }
            status => {
                let kind = match status.as_u16() {
                    401 | 403 => io::ErrorKind::PermissionDenied,
                    404 | 410 => io::ErrorKind::NotFound,
                    416 => io::ErrorKind::InvalidInput,
                    408 | 429 => io::ErrorKind::Other,
                    400..=499 => io::ErrorKind::InvalidData,
                    _ => io::ErrorKind::Other,
                };
                return Err(io::Error::new(kind, format!("音频源返回 {status}")));
            }
        };
        Ok(RangeResponse {
            body,
            end: response_end,
        })
    }

    fn read_range(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self
            .response
            .get_mut()
            .unwrap_or_else(|e| e.into_inner())
            .is_none()
        {
            let response = self.open_response()?;
            *self.response.get_mut().unwrap_or_else(|e| e.into_inner()) = Some(response);
        }
        let slot = self.response.get_mut().unwrap_or_else(|e| e.into_inner());
        let Some(response) = slot.as_mut() else {
            return Err(io::Error::other("音频响应状态异常"));
        };
        let count = response.body.read(buf)?;
        if count == 0 && response.end.is_some_and(|end| self.pos < end) {
            return Err(io::Error::new(
                io::ErrorKind::ConnectionAborted,
                "音频流在到达末尾前断开",
            ));
        }
        self.pos += count as u64;
        if response.end == Some(self.pos) {
            *slot = None;
        }
        Ok(count)
    }
}

impl Read for RemoteMedia {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if buf.is_empty() || self.total.is_some_and(|total| self.pos >= total) {
            return Ok(0);
        }
        if self.pos < self.prefix.len() as u64 {
            let count = (&self.prefix[self.pos as usize..]).read(buf)?;
            self.pos += count as u64;
            return Ok(count);
        }
        // B 站 CDN 的长连接会中途断掉。早先这里直接往上抛错，而解码线程遇到
        // 任何 IO 错误就 set_playing(false)——表现就是「播到随机位置突然停住」，
        // 进度冻结、按钮回到播放态。
        //
        // 现在在这里自己接住：只要还没读到末尾，就按当前偏移重发一次 Range 续上。
        let mut attempts = 0;
        loop {
            match self.read_range(buf) {
                Ok(n) => return Ok(n),
                Err(e) => {
                    *self.response.get_mut().unwrap_or_else(|e| e.into_inner()) = None;
                    if is_permanent_media_error(&e) {
                        return Err(e);
                    }
                    attempts += 1;
                    if attempts == 3 {
                        return Err(e);
                    }
                    std::thread::sleep(Duration::from_millis(120 * attempts));
                }
            }
        }
    }
}

impl Seek for RemoteMedia {
    fn seek(&mut self, target: SeekFrom) -> std::io::Result<u64> {
        let out_of_range = || {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "seek out of range",
            )
        };
        let next = match target {
            SeekFrom::Start(n) => n,
            SeekFrom::Current(delta) => self.pos.checked_add_signed(delta).ok_or_else(out_of_range)?,
            SeekFrom::End(delta) => {
                let total = self
                    .total
                    .ok_or_else(|| std::io::Error::other("不知道音频总长"))?;
                total.checked_add_signed(delta).ok_or_else(out_of_range)?
            }
        };
        if next != self.pos {
            self.pos = next;
            // 换位置就丢掉旧连接，下次 read 会重新发 Range。
            *self.response.get_mut().unwrap_or_else(|e| e.into_inner()) = None;
        }
        Ok(self.pos)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seek_换位后位置正确() {
        let mut m = RemoteMedia {
            client: reqwest::blocking::Client::new(),
            url: "http://127.0.0.1:1/none".into(),
            headers: Vec::new(),
            pos: 0,
            total: Some(1000),
            prefix: Arc::default(),
            response: Mutex::new(None),
        };
        assert_eq!(m.seek(SeekFrom::Start(100)).unwrap(), 100);
        assert_eq!(m.seek(SeekFrom::Current(50)).unwrap(), 150);
        assert_eq!(m.seek(SeekFrom::End(-150)).unwrap(), 850);
        assert_eq!(
            m.seek(SeekFrom::Current(i64::MIN)).unwrap_err().kind(),
            std::io::ErrorKind::InvalidInput
        );
        assert_eq!(
            m.seek(SeekFrom::End(-1001)).unwrap_err().kind(),
            std::io::ErrorKind::InvalidInput
        );
    }

    #[test]
    fn 响应锁中毒后_seek_与_read_可恢复() {
        let mut m = RemoteMedia {
            client: reqwest::blocking::Client::new(),
            url: "http://127.0.0.1:1/none".into(),
            headers: Vec::new(),
            pos: 0,
            total: Some(100),
            prefix: Arc::from(b"hello".as_slice()),
            response: Mutex::new(None),
        };
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _guard = m.response.lock().unwrap();
            panic!("poison response mutex");
        }));
        assert!(m.response.is_poisoned());
        assert_eq!(m.seek(SeekFrom::Start(2)).unwrap(), 2);
        let mut buf = [0u8; 3];
        assert_eq!(m.read(&mut buf).unwrap(), 3);
        assert_eq!(&buf, b"llo");
    }
}

#[cfg(test)]
mod reconnect_tests {
    use super::*;
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;

    #[test]
    fn 正常的_range_边界不退避() {
        use std::io::BufRead;
        use std::time::Instant;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let fixture = include_bytes!("../../audio/tests/fixtures/fragmented.m4s").repeat(25);
        let server_fixture = fixture.clone();
        let server = std::thread::spawn(move || {
            let mut starts = Vec::new();
            loop {
                let (mut stream, _) = listener.accept().unwrap();
                let range = std::io::BufReader::new(&stream)
                    .lines()
                    .map_while(Result::ok)
                    .take_while(|line| !line.is_empty())
                    .find_map(|line| line.strip_prefix("range: bytes=").map(str::to_owned))
                    .unwrap();
                let (start, end) = range.split_once('-').unwrap();
                let start: usize = start.parse().unwrap();
                let end = end.parse::<usize>().unwrap().min(server_fixture.len() - 1);
                let bytes = &server_fixture[start..=end];
                write!(
                    stream,
                    "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{end}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    server_fixture.len(),
                    bytes.len()
                )
                .unwrap();
                stream.write_all(bytes).unwrap();
                starts.push(start);
                if end == server_fixture.len() - 1 {
                    return starts;
                }
            }
        });

        let mut media = RemoteMedia::open(format!("http://{addr}/audio"), Vec::new()).unwrap();
        let start = Instant::now();
        let mut got = Vec::new();
        media.read_to_end(&mut got).unwrap();
        let elapsed = start.elapsed();
        let starts = server.join().unwrap();
        let expected = std::iter::once(0)
            .chain((0..fixture.len()).step_by(CHUNK_SIZE as usize))
            .collect::<Vec<_>>();
        println!("{} bytes, {} ranges, {elapsed:?}", got.len(), starts.len());
        assert_eq!(got, fixture);
        assert_eq!(starts, expected);
        assert!(elapsed < Duration::from_millis(550), "{elapsed:?}");
    }

    /// 前两次连接都在发了一小段后强行断开，第三次才把剩余字节发完。
    ///
    /// 这是 B 站 CDN 的真实行为：长连接会中途断。早先 read() 直接把错往上抛，
    /// 解码线程遇到 IO 错误就停播——表现就是「播到随机位置突然停住」。
    #[test]
    fn 断线后能按偏移续上() {
        let hits = Arc::new(AtomicUsize::new(0));
        let listener = TcpListener::bind("127.0.0.1:0").expect("端口");
        let port = listener.local_addr().expect("地址").port();
        let counter = hits.clone();
        let bounded = Arc::new(AtomicBool::new(false));
        let bounded_server = bounded.clone();

        std::thread::spawn(move || {
            const BODY: usize = 4096;
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { break };
                let n = counter.fetch_add(1, Ordering::SeqCst);
                // 读掉请求头
                let mut head = [0u8; 2048];
                let _ = s.read(&mut head);
                // 解析 Range 起点
                let text = String::from_utf8_lossy(&head).to_string();
                let start = text
                    .split("bytes=")
                    .nth(1)
                    .and_then(|r| r.split('-').next())
                    .and_then(|v| v.trim().parse::<usize>().ok())
                    .unwrap_or(0);
                let end = text
                    .split("bytes=")
                    .nth(1)
                    .and_then(|r| r.split('-').nth(1))
                    .map(|v| {
                        v.chars()
                            .take_while(|c| c.is_ascii_digit())
                            .collect::<String>()
                    })
                    .and_then(|v| v.parse::<usize>().ok())
                    .unwrap_or(0);
                if end > start {
                    bounded_server.store(true, Ordering::SeqCst);
                }
                let _ = s.write_all(
                    format!(
                        "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\n\r\n",
                        start, BODY - 1, BODY, BODY - start
                    )
                    .as_bytes(),
                );
                if n < 2 {
                    // 前两次只发 16 字节就断
                    let _ = s.write_all(&vec![b'A'; 16]);
                    continue;
                }
                let _ = s.write_all(&vec![b'B'; BODY - start]);
            }
        });

        let mut media =
            RemoteMedia::open(format!("http://127.0.0.1:{port}/x"), Vec::new()).expect("打开");

        let mut got = Vec::new();
        let mut buf = [0u8; 512];
        // 读到总长为止；断线应该被自动续上而不是报错
        for _ in 0..20 {
            match media.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => got.extend_from_slice(&buf[..n]),
                Err(e) => panic!("不该把断线抛给上层: {e}"),
            }
            if got.len() >= 4096 {
                break;
            }
        }
        println!(
            "读到 {} 字节，建立了 {} 次连接",
            got.len(),
            hits.load(Ordering::SeqCst)
        );
        assert!(got.len() >= 4096, "应该读完整段，实际 {}", got.len());
        assert!(hits.load(Ordering::SeqCst) >= 3, "应该重连过");
        assert!(bounded.load(Ordering::SeqCst), "Range 必须带有限终点");
    }

    /// 一直断流且没读到文件末尾时，必须把错误交给解码器，
    /// 不能返回 0 让它误判成自然播完。
    #[test]
    fn 中途断流不能被当成自然播完() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("端口");
        let port = listener.local_addr().expect("地址").port();

        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { break };
                let mut head = [0u8; 2048];
                let _ = s.read(&mut head);
                let _ = s.write_all(
                    b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-0/4096\r\nContent-Length: 0\r\n\r\n",
                );
            }
        });

        let mut media =
            RemoteMedia::open(format!("http://127.0.0.1:{port}/x"), Vec::new()).expect("打开");
        let mut buf = [0u8; 128];
        let err = media.read(&mut buf).expect_err("断流不能被当成 EOF");
        assert_eq!(err.kind(), std::io::ErrorKind::ConnectionAborted);
    }

    #[test]
    fn media_prefix_支持开放区间并在总长为零时不溢崩() {
        let prefix = MediaPrefix {
            bytes: Arc::from(vec![1u8, 2, 3, 4]),
            total: 10,
        };
        assert_eq!(prefix.range("bytes=0-"), Some((0, 9, 10)));
        assert_eq!(prefix.range("bytes=2-"), Some((2, 9, 10)));
        assert_eq!(prefix.range("bytes=4-"), None);

        let empty = MediaPrefix {
            bytes: Arc::from(Vec::<u8>::new()),
            total: 0,
        };
        assert_eq!(empty.range("bytes=0-"), None);
        assert_eq!(empty.range("bytes=0-0"), None);
    }

    #[test]
    fn 媒体重定向策略阻止公网跳往本机或非法协议() {
        let public = reqwest::Url::parse("https://upos-sz-mirror.bilivideo.com/a.m4s").unwrap();
        let cdn = reqwest::Url::parse("https://xy.bilivideo.com/b.m4s").unwrap();
        let blocked = [
            "http://127.0.0.1:8080/secret",
            "http://localhost.:8080/secret",
            "http://a.localhost./secret",
            "http://169.254.169.254/latest/meta-data",
            "http://10.0.0.1/internal",
            "http://192.168.1.1/router",
            "http://100.64.0.1/cgnat",
            "http://0.1.2.3/this-net",
            "http://192.0.0.1/ietf",
            "http://240.0.0.1/reserved",
            "http://[::ffff:127.0.0.1]/secret",
            "http://[::ffff:0:127.0.0.1]/translated",
            "http://[::ffff:0:169.254.169.254]/translated-meta",
            "http://[::127.0.0.1]/secret",
            "http://[64:ff9b::127.0.0.1]/nat64-loopback",
            "http://[64:ff9b::10.0.0.1]/nat64-private",
            "http://[64:ff9b:1::1]/nat64-local",
            "http://[2001::1]/teredo",
            "http://[2001:2::1]/bench6",
            "http://[2001:db8::1]/doc6",
            "http://[3fff::1]/doc6-new",
            "http://[100::1]/discard",
            "http://[fec0::1]/site-local",
            "http://[2002:7f00:0001::1]/six-to-four-loopback",
            "http://[fc00::1]/ula",
            "file:///etc/passwd",
        ];
        let local_origin = reqwest::Url::parse("http://127.0.0.1:18080/a").unwrap();
        let local_next = reqwest::Url::parse("http://127.0.0.1:18080/b").unwrap();

        assert!(is_allowed_media_redirect(&public, &cdn));
        assert!(is_allowed_media_redirect(
            &public,
            &reqwest::Url::parse("http://198.18.0.1/fake-ip").unwrap()
        ));
        assert!(is_allowed_media_redirect(
            &public,
            &reqwest::Url::parse("http://[64:ff9b::1.1.1.1]/public-nat64").unwrap()
        ));
        for target in blocked {
            let parsed = reqwest::Url::parse(target).unwrap();
            assert!(!is_allowed_media_redirect(&public, &parsed), "应拦截重定向：{target}");
        }
        assert!(is_allowed_media_redirect(&local_origin, &local_next));
        assert!(!is_allowed_media_redirect_with_loopback(&local_origin, &local_next, false));
        // 非公网初始地址不能跳往任何内网或元数据地址。
        let internal_origin = reqwest::Url::parse("http://10.0.0.1/start").unwrap();
        let meta = reqwest::Url::parse("http://169.254.169.254/latest/meta-data").unwrap();
        let internal_next = reqwest::Url::parse("http://10.0.0.2/next").unwrap();
        assert!(!is_allowed_media_redirect(&internal_origin, &meta));
        assert!(!is_allowed_media_redirect(&internal_origin, &internal_next));
        assert!(!is_allowed_media_redirect(&internal_origin, &local_next));
        assert!(!is_allowed_media_redirect(&local_origin, &meta));
        assert!(!is_allowed_media_redirect(&local_origin, &internal_next));
    }

    #[test]
    fn 校验媒体_url_放行_tun_假地址并拦截私网与凭据() {
        assert!(validate_media_url_with_loopback("https://upos-sz-mirror.bilivideo.com/a.m4s", false).is_ok());
        assert!(validate_media_url_with_loopback("http://198.18.0.1/a.m4s", false).is_ok());
        assert!(validate_media_url_with_loopback("https://198.19.255.254:443/a.m4s", false).is_ok());

        for bad in [
            "",
            "   ",
            "https://cdn.example.com/a b.m4s",
            "file:///etc/passwd",
            "ftp://cdn.example.com/a.m4s",
            "https://user:pass@cdn.example.com/a.m4s",
            "https://user@cdn.example.com/a.m4s",
            "http://169.254.169.254/latest/meta-data",
            "http://2852039166/latest/meta-data",
            "http://10.0.0.1/internal",
            "http://172.16.0.1/internal",
            "http://192.168.1.1/router",
            "http://0.0.0.0/zero",
            "http://[::]/zero6",
            "http://[fe80::1]/link-local",
            "http://[fc00::1]/ula",
            "http://[fd12:3456::1]/ula2",
            "http://sub.localhost/secret",
            "http://127.0.0.1:8080/loopback",
            "http://[::1]:8080/loopback6",
            "http://localhost:8080/loopback-name",
            "http://2130706433/decimal-loopback",
        ] {
            assert!(
                validate_media_url_with_loopback(bad, false).is_err(),
                "生产策略必须拦截：{bad}"
            );
        }

        // 测试/夹具模式下仅放行 127.0.0.1 / ::1 / localhost，仍拦截元数据、私网与 *.localhost。
        assert!(validate_media_url_with_loopback("http://127.0.0.1:8080/a.m4s", true).is_ok());
        assert!(validate_media_url_with_loopback("http://[::1]:8080/a.m4s", true).is_ok());
        assert!(validate_media_url_with_loopback("http://localhost:8080/a.m4s", true).is_ok());
        assert!(validate_media_url_with_loopback("http://169.254.169.254/latest/meta-data", true).is_err());
        assert!(validate_media_url_with_loopback("http://10.0.0.1/a.m4s", true).is_err());
        assert!(validate_media_url_with_loopback("http://sub.localhost/a.m4s", true).is_err());
        assert!(validate_media_url_with_loopback("http://[::ffff:127.0.0.1]/a.m4s", true).is_err());

        // RemoteMedia::open 必须直接拒绝受限初始 URL，不发起网络请求。
        assert!(RemoteMedia::open("http://169.254.169.254/latest/meta-data", Vec::new()).is_err());
        assert!(RemoteMedia::open("file:///etc/passwd", Vec::new()).is_err());
    }

    #[tokio::test]
    async fn dns_解析器放行_198_18_并拦截内网与重绑定地址() {
        use reqwest::dns::Resolve;
        use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

        let addr = |ip: IpAddr| SocketAddr::new(ip, 443);
        assert!(filter_resolved_media_addrs(vec![addr(IpAddr::V4(Ipv4Addr::new(198, 18, 0, 1)))], false).is_ok());
        assert!(filter_resolved_media_addrs(vec![addr(IpAddr::V4(Ipv4Addr::new(198, 19, 10, 2)))], false).is_ok());
        assert!(filter_resolved_media_addrs(vec![addr(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34)))], false).is_ok());

        for blocked_ip in [
            IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254)),
            IpAddr::V4(Ipv4Addr::new(127, 0, 0, 1)),
            IpAddr::V4(Ipv4Addr::new(10, 0, 0, 1)),
            IpAddr::V4(Ipv4Addr::new(172, 16, 0, 1)),
            IpAddr::V4(Ipv4Addr::new(192, 168, 1, 1)),
            IpAddr::V4(Ipv4Addr::UNSPECIFIED),
            IpAddr::V6(Ipv6Addr::LOCALHOST),
            IpAddr::V6(Ipv6Addr::UNSPECIFIED),
            IpAddr::V6("fe80::1".parse().unwrap()),
            IpAddr::V6("fc00::1".parse().unwrap()),
            IpAddr::V6("fd00::1".parse().unwrap()),
        ] {
            assert!(
                filter_resolved_media_addrs(vec![addr(blocked_ip)], false).is_err(),
                "DNS 解析器必须拦截 {blocked_ip}"
            );
        }
        // 混合公网 + 链路本地的 DNS 响应也必须整组拒绝。
        assert!(filter_resolved_media_addrs(
            vec![
                addr(IpAddr::V4(Ipv4Addr::new(93, 184, 216, 34))),
                addr(IpAddr::V4(Ipv4Addr::new(169, 254, 169, 254))),
            ],
            false
        )
        .is_err());
        assert!(filter_resolved_media_addrs(Vec::new(), false).is_err());

        // 测试模式放行环回，生产模式拒绝 localhost。
        let strict = SafeMediaDnsResolver::with_loopback(false);
        let test_resolver = SafeMediaDnsResolver::with_loopback(true);
        assert!(strict.resolve("localhost".parse().unwrap()).await.is_err());
        assert!(test_resolver.resolve("sub.localhost".parse().unwrap()).await.is_err());
        let resolved: Vec<_> = test_resolver
            .resolve("localhost".parse().unwrap())
            .await
            .unwrap()
            .collect();
        assert!(!resolved.is_empty());
        assert!(resolved.iter().all(|s| is_test_loopback_ip(s.ip())));
        assert!(strict.resolve("169.254.169.254".parse().unwrap()).await.is_err());
        let fake_ip: Vec<_> = strict
            .resolve("198.18.0.1".parse().unwrap())
            .await
            .unwrap()
            .collect();
        assert_eq!(fake_ip[0].ip(), IpAddr::V4(Ipv4Addr::new(198, 18, 0, 1)));

        // MediaPrefix::fetch 必须在发请求前拒绝受限地址。
        let client = build_async_client().unwrap();
        assert!(MediaPrefix::fetch(&client, "http://169.254.169.254/latest/meta-data", &[], 64).await.is_none());
    }

    #[test]
    fn 永久错误不重试且支持_200_探针总长() {
        let hits = Arc::new(AtomicUsize::new(0));
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let counter = hits.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut s) = stream else { break };
                let n = counter.fetch_add(1, Ordering::SeqCst);
                let mut head = [0u8; 2048];
                let _ = s.read(&mut head);
                if n == 0 {
                    let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1024\r\nConnection: close\r\n\r\n");
                } else {
                    let _ = s.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                }
            }
        });
        let mut media = RemoteMedia::open(format!("http://127.0.0.1:{port}/a"), Vec::new()).unwrap();
        assert_eq!(media.total, Some(1024));
        let mut buf = [0u8; 16];
        let err = media.read(&mut buf).unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::NotFound);
        assert_eq!(hits.load(Ordering::SeqCst), 2, "404 应只请求一次而不退避重试");

        let hits2 = Arc::new(AtomicUsize::new(0));
        let listener2 = TcpListener::bind("127.0.0.1:0").unwrap();
        let port2 = listener2.local_addr().unwrap().port();
        let counter2 = hits2.clone();
        std::thread::spawn(move || {
            for stream in listener2.incoming() {
                let Ok(mut s) = stream else { break };
                let n = counter2.fetch_add(1, Ordering::SeqCst);
                let mut head = [0u8; 2048];
                let _ = s.read(&mut head);
                if n == 0 {
                    let _ = s.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-0/1024\r\nContent-Length: 1\r\nConnection: close\r\n\r\na");
                } else {
                    let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 1024\r\nConnection: close\r\n\r\n");
                }
            }
        });
        let mut media2 = RemoteMedia::open(format!("http://127.0.0.1:{port2}/b"), Vec::new()).unwrap();
        media2.seek(SeekFrom::Start(64)).unwrap();
        let err2 = media2.read(&mut buf).unwrap_err();
        assert_eq!(err2.kind(), io::ErrorKind::InvalidData);
        assert_eq!(hits2.load(Ordering::SeqCst), 2, "非零偏移收到 200 OK 不应重试");
    }

    #[tokio::test]
    async fn media_prefix_零上限直接返回_none() {
        let client = reqwest::Client::new();
        assert!(MediaPrefix::fetch(&client, "http://127.0.0.1:1/a", &[], 0).await.is_none());
    }

    #[tokio::test]
    async fn media_prefix_发送_identity_编码请求头() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut buf = [0u8; 2048];
            let n = s.read(&mut buf).unwrap();
            let req = String::from_utf8_lossy(&buf[..n]).to_ascii_lowercase();
            let _ = s.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-3/4\r\nContent-Length: 4\r\nConnection: close\r\n\r\nabcd");
            req
        });
        let client = reqwest::Client::new();
        let prefix = MediaPrefix::fetch(&client, &format!("http://127.0.0.1:{port}/a"), &[], 4).await;
        let req = handle.join().unwrap();
        assert!(prefix.is_some());
        assert!(req.contains("accept-encoding: identity"), "{req}");

        let listener2 = TcpListener::bind("127.0.0.1:0").unwrap();
        let port2 = listener2.local_addr().unwrap().port();
        let handle2 = std::thread::spawn(move || {
            let (mut s, _) = listener2.accept().unwrap();
            let mut buf = [0u8; 2048];
            let _ = s.read(&mut buf);
            let _ = s.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Encoding: gzip\r\nContent-Range: bytes 0-3/4\r\nContent-Length: 4\r\nConnection: close\r\n\r\nabcd");
        });
        let gzipped = MediaPrefix::fetch(&client, &format!("http://127.0.0.1:{port2}/a"), &[], 4).await;
        handle2.join().unwrap();
        assert!(gzipped.is_none());
    }
}
