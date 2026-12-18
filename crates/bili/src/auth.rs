//! 二维码登录与登录态续期。
//!
//! 流程三步：拿二维码 -> 轮询状态 -> 成功后从 Set-Cookie 里取 SESSDATA 与 bili_jct。
//! 这两个 cookie 是后续点赞、收藏、高码率取流的凭据。

use std::time::Duration;

use rsa::{rand_core::OsRng, sha2::Sha256, BigUint, Oaep, RsaPublicKey};

use crate::client::{
    Client, PendingSessionRotation, CONFIRM_REFRESH, COOKIE_REFRESH, PASSPORT, REFERER,
};
use crate::error::BiliError;

#[derive(Debug, Clone)]
pub struct QrChallenge {
    pub key: String,
    pub url: String,
    /// 直接可用的 SVG 字符串。二维码里是登录令牌，只能在本地生成，不能走第三方服务。
    pub svg: String,
}

/// 把文本渲染成二维码 SVG。用一个 path 合并所有深色模块，避免上万个 rect。
pub fn qr_svg(text: &str) -> Result<String, BiliError> {
    use qrcode::QrCode;
    let code = QrCode::new(text.as_bytes())
        .map_err(|e| BiliError::Parse(format!("二维码生成失败：{e}")))?;
    let width = code.width();
    let colors = code.to_colors();
    let mut path = String::new();
    for (i, c) in colors.iter().enumerate() {
        if *c == qrcode::Color::Dark {
            let x = i % width;
            let y = i / width;
            path.push_str(&format!("M{x} {y}h1v1h-1z"));
        }
    }
    Ok(format!(
        r##"<svg xmlns="http://www.w3.org/2000/svg" width="168" height="168" viewBox="0 0 {width} {width}" shape-rendering="crispEdges"><rect width="{width}" height="{width}" fill="#ffffff"/><path d="{path}" fill="#000000"/></svg>"##
    ))
}

fn challenge_from_response(value: &serde_json::Value) -> Result<QrChallenge, BiliError> {
    let key = value["data"]["qrcode_key"]
        .as_str()
        .ok_or_else(|| BiliError::Parse("没有 qrcode_key".into()))?
        .to_string();
    let url = value["data"]["url"]
        .as_str()
        .ok_or_else(|| BiliError::Parse("没有二维码内容".into()))?
        .to_string();
    let svg = qr_svg(&url)?;
    Ok(QrChallenge { key, url, svg })
}

fn refresh_token(value: &serde_json::Value) -> Option<&str> {
    value["data"]["refresh_token"]
        .as_str()
        .filter(|token| !token.is_empty())
}

fn correspond_path(timestamp: u64) -> Option<String> {
    let modulus = BigUint::parse_bytes(
        concat!(
            "cb81dd8e02470656da04dd38544446e2a3412051cfe9adc6a330a5ef90228509",
            "684960970b91c3360ca29c49e1690ff8fa068cb9dfc6179d1e9585cb9424e847",
            "db1ef59f33e37dd4dca8ccfb7631ee9b4a92640d00c8204300152a0ab7cd8028",
            "89d3445aec69918fe6022b534912e7b095be3424dad1ba81145e969b533181f1",
        )
        .as_bytes(),
        16,
    )?;
    let key = RsaPublicKey::new(modulus, BigUint::from(65_537u32)).ok()?;
    let plaintext = format!("refresh_{timestamp}");
    let ciphertext = key
        .encrypt(&mut OsRng, Oaep::new::<Sha256>(), plaintext.as_bytes())
        .ok()?;
    Some(
        ciphertext
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
    )
}

const MAX_CORRESPOND_BYTES: usize = 512 * 1024;
const MAX_REFRESH_JSON_BYTES: usize = 256 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QrStatus {
    Waiting,
    Scanned,
    Confirmed,
    Expired,
}

impl Client {
    async fn refresh_payload(&self, response: reqwest::Response) -> Option<serde_json::Value> {
        if !self.record_risk_status(&response).await {
            return None;
        }
        let bytes = Self::read_bytes_bounded(response, MAX_REFRESH_JSON_BYTES)
            .await
            .ok()?;
        let payload = serde_json::from_slice::<serde_json::Value>(&bytes).ok()?;
        let code = payload["code"].as_i64()?;
        self.record_risk_code(code).await;
        (code == 0).then_some(payload)
    }

    pub async fn qrcode_generate(&self) -> Result<QrChallenge, BiliError> {
        let v = self
            .get_json(
                &self.endpoint(PASSPORT, "/x/passport-login/web/qrcode/generate"),
                Duration::from_millis(300),
            )
            .await?;
        challenge_from_response(&v)
    }

    /// 轮询。`Confirmed` 时 cookie 已经落进罐里，调用方接着刷 nav。
    pub async fn qrcode_poll(&self, key: &str) -> Result<QrStatus, BiliError> {
        let encoded_key = crate::percent_encode(key);
        let url = self.endpoint(
            PASSPORT,
            &format!("/x/passport-login/web/qrcode/poll?qrcode_key={encoded_key}"),
        );
        let v = self.get_json(&url, Duration::from_millis(300)).await?;
        let code = v["data"]["code"].as_i64().unwrap_or(-1);
        let status = match code {
            0 => {
                self.set_refresh_token(refresh_token(&v).map(str::to_owned));
                QrStatus::Confirmed
            }
            86101 => QrStatus::Waiting,
            86090 => QrStatus::Scanned,
            86038 => QrStatus::Expired,
            _ => QrStatus::Waiting,
        };
        Ok(status)
    }

    pub(crate) async fn renew_session<F, Fut>(&self, persist_and_commit: F) -> Option<()>
    where
        F: FnOnce(PendingSessionRotation) -> Fut,
        Fut: std::future::Future<Output = bool>,
    {
        let _refresh = self.cookie_refresh.try_lock().ok()?;
        let old_token = self.refresh_token()?;
        let csrf = self.csrf()?;
        let interval = Duration::from_millis(200);
        let info = self.endpoint(PASSPORT, "/x/passport-login/web/cookie/info");
        let info = self
            .refresh_payload(self.send_session_get(&info, interval).await.ok()?)
            .await?;
        if !info["data"]["refresh"].as_bool()? {
            return Some(());
        }

        let path = correspond_path(info["data"]["timestamp"].as_u64()?)?;
        let url = self.endpoint(
            REFERER.trim_end_matches('/'),
            &format!("/correspond/1/{path}"),
        );
        let response = self.send_session_get(&url, interval).await.ok()?;
        if !self.record_risk_status(&response).await {
            return None;
        }
        let html = Self::read_text_bounded(response, MAX_CORRESPOND_BYTES)
            .await
            .ok()?;
        let (_, tail) = html.split_once(r#"<div id="1-name">"#)?;
        let (refresh_csrf, _) = tail.split_once("</div>")?;
        let refresh_csrf = refresh_csrf.trim();
        if refresh_csrf.is_empty() {
            return None;
        }

        let refresh = self.endpoint(PASSPORT, COOKIE_REFRESH);
        let form = [
            ("csrf", csrf.as_str()),
            ("refresh_csrf", refresh_csrf),
            ("refresh_token", old_token.as_str()),
            ("source", "main_web"),
        ];
        let response = self
            .send_session_post(&refresh, |req| req.form(&form))
            .await
            .ok()?;
        let headers = response.headers().clone();
        let payload = self.refresh_payload(response).await?;
        let new_token = refresh_token(&payload)?.to_owned();
        let (new_csrf, pending) =
            self.prepare_session_rotation(&old_token, new_token, &headers)?;
        if !persist_and_commit(pending).await {
            return None;
        }

        // 确认会使旧凭据失效。
        let confirm = self.endpoint(PASSPORT, CONFIRM_REFRESH);
        let form = [
            ("csrf", new_csrf.as_str()),
            ("refresh_token", old_token.as_str()),
        ];
        let response = self
            .send_session_post(&confirm, |req| req.form(&form))
            .await
            .ok()?;
        self.refresh_payload(response).await?;
        Some(())
    }

    pub fn logged_in_mid(&self) -> Option<u64> {
        self.nav_snapshot().mid
    }

    pub(crate) async fn require_mid(&self) -> Result<u64, BiliError> {
        match self.logged_in_mid() {
            Some(mid) => Ok(mid),
            None => self
                .refresh_nav()
                .await?
                .mid
                .ok_or_else(|| BiliError::NeedsLogin("还没有登录".into())),
        }
    }

    pub fn csrf(&self) -> Option<String> {
        self.cookie_value("bili_jct")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::client::{http_tests::local_client, SessionCookies};

    #[tokio::test]
    async fn 扫码确认保存续期令牌但不把它作为_cookie_发送() {
        let client = local_client(|path, headers, _| match path {
            "/x/frontend/finger/spi" => {
                (200, vec![], r#"{"code":0,"data":{"b_3":"guest"}}"#.into())
            }
            "/x/passport-login/web/qrcode/poll?qrcode_key=test" => (
                200,
                vec!["Set-Cookie: SESSDATA=test-session; Path=/"],
                r#"{"code":0,"data":{"code":0,"refresh_token":"test-renewal"}}"#.into(),
            ),
            "/next" => {
                assert!(headers.contains("SESSDATA=test-session"));
                assert!(!headers.contains("test-renewal"));
                (200, vec![], r#"{"code":0}"#.into())
            }
            _ => panic!("意外的请求 {path}"),
        })
        .await;
        assert_eq!(
            client.qrcode_poll("test").await.unwrap(),
            QrStatus::Confirmed
        );
        assert_eq!(
            client.export_session().refresh_token.as_deref(),
            Some("test-renewal")
        );
        client
            .get_json(&client.endpoint(PASSPORT, "/next"), Duration::ZERO)
            .await
            .unwrap();
        client.clear_cookies();
        assert!(client.export_session().refresh_token.is_none());
    }

    const REFRESH_NEEDED: &str = r#"{"code":0,"data":{"refresh":true,"timestamp":1684466082562}}"#;
    const REFRESHED: &str = r#"{"code":0,"data":{"status":0,"refresh_token":"new-token"}}"#;
    const NEW_COOKIES: [&str; 2] = [
        "Set-Cookie: SESSDATA=new-session; Path=/",
        "Set-Cookie: bili_jct=new-csrf; Path=/",
    ];

    fn load_old_session(client: &Client) {
        client.import_session(SessionCookies {
            cookies: vec![
                ("buvid3".into(), "guest".into()),
                ("SESSDATA".into(), "old-session".into()),
                ("bili_jct".into(), "old-csrf".into()),
            ],
            refresh_token: Some("old-token".into()),
        });
    }

    #[tokio::test]
    async fn 无需续期时只检查_cookie_info() {
        let requests = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let received = requests.clone();
        let client = local_client(move |path, headers, _| {
            received.lock().unwrap().push(path.to_owned());
            assert!(headers.contains("SESSDATA=old-session"));
            (200, vec![], r#"{"code":0,"data":{"refresh":false}}"#.into())
        })
        .await;
        load_old_session(&client);

        assert_eq!(
            client
                .renew_session(|_| async { panic!("无需写盘") })
                .await,
            Some(())
        );
        assert_eq!(
            *requests.lock().unwrap(),
            ["/x/passport-login/web/cookie/info"]
        );
        assert_eq!(client.refresh_token().as_deref(), Some("old-token"));
    }

    #[tokio::test]
    async fn 新凭据先落盘再用旧令牌确认() {
        let dir = std::env::temp_dir();
        let epoch = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap();
        let file = dir.join(format!(
            "bilimusic-cookie-refresh-{}-{}.json",
            std::process::id(),
            epoch.as_nanos()
        ));
        let saved_file = file.clone();
        let client = local_client(move |path, headers, body| match path {
            "/x/passport-login/web/cookie/info" => (200, vec![], REFRESH_NEEDED.into()),
            path if path.starts_with("/correspond/1/") => {
                let challenge = path.strip_prefix("/correspond/1/").unwrap();
                assert_eq!(challenge.len(), 256);
                assert!(challenge.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)));
                (200, vec![], r#"<div id="1-name">temporary-csrf</div>"#.into())
            }
            "/x/passport-login/web/cookie/refresh" => {
                assert!(headers.contains("SESSDATA=old-session"));
                assert_eq!(body, "csrf=old-csrf&refresh_csrf=temporary-csrf&refresh_token=old-token&source=main_web");
                assert!(!saved_file.exists());
                (200, NEW_COOKIES.to_vec(), REFRESHED.into())
            }
            "/x/passport-login/web/confirm/refresh" => {
                let saved: SessionCookies =
                    serde_json::from_slice(&std::fs::read(&saved_file).unwrap()).unwrap();
                assert_eq!(saved.refresh_token.as_deref(), Some("new-token"));
                assert!(saved.cookies.contains(&("SESSDATA".into(), "new-session".into())));
                assert!(saved.cookies.contains(&("buvid3".into(), "guest".into())));
                assert!(headers.contains("SESSDATA=new-session"));
                assert!(!headers.contains("new-token"));
                assert_eq!(body, "csrf=new-csrf&refresh_token=old-token");
                (200, vec![], r#"{"code":0}"#.into())
            }
            _ => panic!("意外的请求 {path}"),
        })
        .await;
        load_old_session(&client);

        let write_file = file.clone();
        let result = client
            .renew_session(|pending| async {
                client.commit_rotated_session(pending, |session| {
                    let writer = std::fs::OpenOptions::new()
                        .write(true)
                        .create_new(true)
                        .open(&write_file)?;
                    serde_json::to_writer(writer, session)?;
                    Ok(())
                })
            })
            .await;
        if file.exists() {
            std::fs::remove_file(&file).unwrap();
        }
        assert_eq!(result, Some(()));
        assert_eq!(
            client.cookie_value("SESSDATA").as_deref(),
            Some("new-session")
        );
        assert_eq!(client.refresh_token().as_deref(), Some("new-token"));
    }

    #[tokio::test]
    async fn 服务端或写盘失败都保留旧凭据() {
        use std::sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        };
        for status in [500, 200] {
            let confirm_called = Arc::new(AtomicBool::new(false));
            let observed = confirm_called.clone();
            let client = local_client(move |path, _, _| match path {
                "/x/passport-login/web/cookie/info" => (200, vec![], REFRESH_NEEDED.into()),
                path if path.starts_with("/correspond/1/") => (
                    200,
                    vec![],
                    r#"<div id="1-name">temporary-csrf</div>"#.into(),
                ),
                "/x/passport-login/web/cookie/refresh" => {
                    (status, NEW_COOKIES.to_vec(), REFRESHED.into())
                }
                "/x/passport-login/web/confirm/refresh" => {
                    observed.store(true, Ordering::Relaxed);
                    (200, vec![], r#"{"code":0}"#.into())
                }
                _ => panic!("意外的请求 {path}"),
            })
            .await;
            load_old_session(&client);
            let mut write_called = false;
            assert_eq!(
                client
                    .renew_session(|pending| async {
                        client.commit_rotated_session(pending, |_| {
                            write_called = true;
                            Err(std::io::ErrorKind::PermissionDenied.into())
                        })
                    })
                    .await,
                None
            );
            assert_eq!(write_called, status == 200);
            assert!(!confirm_called.load(Ordering::Relaxed));
            assert_eq!(
                client.cookie_value("SESSDATA").as_deref(),
                Some("old-session")
            );
            assert_eq!(client.refresh_token().as_deref(), Some("old-token"));
        }
    }

    #[tokio::test]
    async fn 续期提交时若会话已变更或变脏则保护新状态() {
        let client = local_client(|path, _, _| match path {
            "/x/passport-login/web/cookie/info" => (200, vec![], REFRESH_NEEDED.into()),
            path if path.starts_with("/correspond/1/") => (
                200,
                vec![],
                r#"<div id="1-name">temporary-csrf</div>"#.into(),
            ),
            "/x/passport-login/web/cookie/refresh" => (200, NEW_COOKIES.to_vec(), REFRESHED.into()),
            "/x/passport-login/web/confirm/refresh" => (200, vec![], r#"{"code":0}"#.into()),
            _ => panic!("意外的请求 {path}"),
        })
        .await;
        load_old_session(&client);
        let mut wrote = false;
        assert_eq!(
            client
                .renew_session(|pending| async {
                    client.clear_cookies();
                    client.commit_rotated_session(pending, |_| {
                        wrote = true;
                        Ok(())
                    })
                })
                .await,
            None
        );
        assert!(!wrote, "登出后不应再落盘旧账号续期结果");
        assert!(client.refresh_token().is_none());

        load_old_session(&client);
        assert_eq!(
            client
                .renew_session(|pending| async {
                    client.set_cookie("buvid4", "new-fp");
                    client.commit_rotated_session(pending, |_| Ok(()))
                })
                .await,
            Some(())
        );
        assert_eq!(client.cookie_value("buvid4").as_deref(), Some("new-fp"));
        assert_eq!(client.refresh_token().as_deref(), Some("new-token"));
        let mut saved_after_dirty = false;
        client
            .save_session(true, |session| {
                saved_after_dirty = session
                    .cookies
                    .contains(&("buvid4".into(), "new-fp".into()));
                Ok(())
            })
            .unwrap();
        assert!(saved_after_dirty, "提交期间发生的变更不应丢失 dirty 标记");
    }

    #[tokio::test]
    async fn 续期遇到风控码时触发冷却并保留旧凭据() {
        let client = local_client(|path, _, _| match path {
            "/x/passport-login/web/cookie/info" => (200, vec![], r#"{"code":-352,"message":"risk"}"#.into()),
            _ => panic!("意外的请求 {path}"),
        })
        .await;
        load_old_session(&client);
        assert_eq!(client.renew_session(|_| async { panic!("不应写盘") }).await, None);
        assert!(
            matches!(client.refresh_nav().await, Err(BiliError::RateLimited { .. })),
            "-352 后应进入冷却窗口"
        );
        assert_eq!(client.refresh_token().as_deref(), Some("old-token"));

        let client_429 = local_client(|path, _, _| match path {
            "/x/passport-login/web/cookie/info" => (200, vec![], REFRESH_NEEDED.into()),
            path if path.starts_with("/correspond/1/") => {
                (429, vec!["Retry-After: 5"], "slow down".into())
            }
            _ => panic!("意外的请求 {path}"),
        })
        .await;
        load_old_session(&client_429);
        assert_eq!(client_429.renew_session(|_| async { panic!("不应写盘") }).await, None);
        match client_429.refresh_nav().await {
            Err(BiliError::RateLimited { retry_after, .. }) => {
                assert!(
                    retry_after > Duration::from_secs(2) && retry_after <= Duration::from_secs(5),
                    "应遵守 Retry-After: {retry_after:?}"
                );
            }
            other => panic!("correspond 429 后应进入冷却窗口: {other:?}"),
        }

        let client_412 = local_client(|path, _, _| match path {
            "/x/passport-login/web/cookie/info" => (412, vec![], "blocked".into()),
            _ => panic!("意外的请求 {path}"),
        })
        .await;
        load_old_session(&client_412);
        assert_eq!(client_412.renew_session(|_| async { panic!("不应写盘") }).await, None);
        assert!(matches!(client_412.refresh_nav().await, Err(BiliError::RateLimited { .. })));

        let client_huge = local_client(|path, _, _| match path {
            "/x/passport-login/web/cookie/info" => (200, vec![], REFRESH_NEEDED.into()),
            path if path.starts_with("/correspond/1/") => {
                (200, vec![], "a".repeat(MAX_CORRESPOND_BYTES + 1))
            }
            _ => panic!("意外的请求 {path}"),
        })
        .await;
        load_old_session(&client_huge);
        assert_eq!(client_huge.renew_session(|_| async { panic!("不应写盘") }).await, None);
    }

    #[test]
    fn 二维码是合法_svg_且带深色模块() {
        let svg = qr_svg("https://passport.bilibili.com/h5-app/passport/login/scan?qrcode_key=abc123")
            .expect("应该能生成");
        assert!(svg.starts_with("<svg"), "必须是 svg");
        assert!(svg.contains("viewBox"), "必须有 viewBox 才能缩放");
        let modules = svg.matches("M").count();
        assert!(modules > 100, "深色模块太少，二维码会是空的：{modules}");
        assert!(svg.ends_with("</svg>"));
    }

    #[test]
    fn 不同内容生成不同图形() {
        let a = qr_svg("https://example.com/a").unwrap();
        let b = qr_svg("https://example.com/b").unwrap();
        assert_ne!(a, b);
    }

    #[test]
    fn 固定响应能解析出二维码挑战() {
        let value = serde_json::json!({
            "code": 0,
            "data": {
                "qrcode_key": "fixed-key",
                "url": "https://passport.bilibili.com/h5-app/passport/login/scan?qrcode_key=fixed-key"
            }
        });
        let qr = challenge_from_response(&value).expect("固定响应应该能解析");
        assert_eq!(qr.key, "fixed-key");
        assert!(qr.url.starts_with("https://passport.bilibili.com/"));
        assert!(qr.svg.starts_with("<svg"), "必须生成本地 SVG");
        assert!(
            qr.svg.matches("M").count() > 100,
            "深色模块太少，二维码会是空的"
        );
    }

    #[test]
    fn 缺少二维码字段时明确报解析错误() {
        let value = serde_json::json!({ "data": { "qrcode_key": "fixed-key" } });
        match challenge_from_response(&value) {
            Err(BiliError::Parse(message)) => {
                assert!(message.contains("二维码内容"), "错误应说明缺了什么：{message}");
            }
            other => panic!("预期解析错误，实际 {other:?}"),
        }
    }

    #[tokio::test]
    async fn 扫码轮询对特殊字符做标准百分号编码而不是删除() {
        let client = local_client(|path, _, _| match path {
            "/x/frontend/finger/spi" => {
                (200, vec![], r#"{"code":0,"data":{"b_3":"guest"}}"#.into())
            }
            "/x/passport-login/web/qrcode/poll?qrcode_key=k%21%27%28%29%2A" => {
                (200, vec![], r#"{"code":0,"data":{"code":86101}}"#.into())
            }
            other => panic!("unexpected path: {other}"),
        })
        .await;
        assert_eq!(client.qrcode_poll("k!'()*").await.unwrap(), QrStatus::Waiting);
    }
}
