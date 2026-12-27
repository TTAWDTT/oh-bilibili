//! 封面缓存与原图保存。

use std::fs::File;
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use super::Engine;
use crate::wire::WireError;

const COVER_CACHE_LIMIT: usize = 200;
const MAX_COVER_BYTES: usize = 8 * 1024 * 1024;
const MAX_ORIGINAL_IMAGE_BYTES: usize = 32 * 1024 * 1024;

pub(super) fn is_allowed_image_url(url: &reqwest::Url, allow_loopback: bool) -> bool {
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return false;
    }
    if allow_loopback && url.host_str() == Some("127.0.0.1") {
        return true;
    }
    if url.port().is_some() {
        return false;
    }
    if let Some(host) = url.domain() {
        let host = host.strip_suffix('.').unwrap_or(host);
        if host == "hdslb.com"
            || host.ends_with(".hdslb.com")
            || host == "biliimg.com"
            || host.ends_with(".biliimg.com")
        {
            return true;
        }
    }
    false
}

async fn read_bounded(mut response: reqwest::Response, max_bytes: usize) -> Result<Vec<u8>, String> {
    let content_len = response.content_length();
    if content_len.is_some_and(|len| len > max_bytes as u64) {
        return Err("图片体积超过上限".into());
    }
    if content_len == Some(0) {
        return Ok(Vec::new());
    }
    let initial_cap = content_len.map_or(0, |len| (len as usize).min(256 * 1024));
    let mut bytes = Vec::with_capacity(initial_cap);
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|e| format!("读取图片失败：{}", e.without_url()))?
    {
        if bytes.len().saturating_add(chunk.len()) > max_bytes {
            return Err("图片体积超过上限".into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

const IMAGE_EXTS: [&str; 6] = [".jpg", ".png", ".webp", ".gif", ".avif", ".heic"];

fn hex_u64(value: u64) -> [u8; 16] {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = [0u8; 16];
    let mut v = value;
    for slot in out.iter_mut().rev() {
        *slot = HEX[(v & 0x0f) as usize];
        v >>= 4;
    }
    out
}

fn format_cover_name<'a>(buf: &'a mut [u8; 21], stem: &[u8; 16], ext: &str) -> &'a str {
    let ext_bytes = ext.as_bytes();
    buf[..16].copy_from_slice(stem);
    buf[16..16 + ext_bytes.len()].copy_from_slice(ext_bytes);
    // stem is ASCII hex and ext is one of IMAGE_EXTS.
    std::str::from_utf8(&buf[..16 + ext_bytes.len()]).expect("ascii cover name")
}

fn probe_cached_cover(mut dir: PathBuf, stem: &[u8; 16]) -> Result<PathBuf, PathBuf> {
    use std::io::Read;
    let mut name_buf = [0u8; 21];
    let mut prefix = [0u8; 12];
    for ext in IMAGE_EXTS {
        let name = format_cover_name(&mut name_buf, stem, ext);
        dir.push(name);
        match File::open(&dir) {
            Ok(mut file) => {
                if file.read_exact(&mut prefix).is_ok() && image_extension(&prefix) == Some(ext) {
                    return Ok(dir);
                }
            }
            Err(err)
                if matches!(
                    err.kind(),
                    std::io::ErrorKind::NotADirectory | std::io::ErrorKind::PermissionDenied
                ) =>
            {
                dir.pop();
                return Err(dir);
            }
            Err(_) => {}
        }
        dir.pop();
    }
    Err(dir)
}

fn resolve_allowed_local_path(path: PathBuf, allowed_roots: &[PathBuf]) -> Option<PathBuf> {
    let canonical = std::fs::canonicalize(path).ok()?;
    if !canonical.is_file() {
        return None;
    }
    let allowed = allowed_roots.iter().any(|root| {
        std::fs::canonicalize(root)
            .ok()
            .is_some_and(|canonical_root| canonical.starts_with(canonical_root))
    });
    allowed.then_some(canonical)
}

impl Engine {
    /// 把封面拉到本地，给系统媒体面板用。它只认文件路径，且不会带 B 站要求的 Referer。
    pub async fn cache_cover(&self, url: &str, dir: &Path) -> Option<PathBuf> {
        let url = reqwest::Url::parse(url).ok()?;
        if url.scheme() == "file" {
            if url.host().is_some() || !url.username().is_empty() || url.password().is_some() {
                return None;
            }
            let path = url.to_file_path().ok()?;
            let allowed_roots = [dir.to_path_buf(), self.downloads_dir.clone()];
            return tokio::task::spawn_blocking(move || {
                resolve_allowed_local_path(path, &allowed_roots)
            })
            .await
            .ok()?;
        }
        if !is_allowed_image_url(&url, self.allow_loopback_images.load(Ordering::Relaxed)) {
            return None;
        }
        let stem = hex_u64(fnv1a_64(url.as_str().as_bytes()));
        let probe_dir = dir.to_path_buf();
        let write_dir = match tokio::task::spawn_blocking(move || probe_cached_cover(probe_dir, &stem))
            .await
        {
            Ok(Ok(hit)) => return Some(hit),
            Ok(Err(dir)) => dir,
            Err(_) => dir.to_path_buf(),
        };
        let response = self
            .image_http
            .get(url)
            .header(reqwest::header::REFERER, bilimusic_bili::client::REFERER)
            .send()
            .await
            .ok()?;
        if !response.status().is_success() {
            return None;
        }
        let bytes = read_bounded(response, MAX_COVER_BYTES).await.ok()?;
        let ext = image_extension(&bytes)?;
        tokio::task::spawn_blocking(move || {
            let mut name_buf = [0u8; 21];
            let name = format_cover_name(&mut name_buf, &stem, ext);
            let mut temp = match tempfile::Builder::new()
                .prefix(".cover-")
                .tempfile_in(&write_dir)
            {
                Ok(temp) => temp,
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                    std::fs::create_dir_all(&write_dir).ok()?;
                    tempfile::Builder::new()
                        .prefix(".cover-")
                        .tempfile_in(&write_dir)
                        .ok()?
                }
                Err(_) => return None,
            };
            std::io::Write::write_all(&mut temp, &bytes).ok()?;
            let path = write_dir.join(name);
            temp.persist(&path).ok()?;
            prune_covers(&write_dir, name);
            Some(path)
        })
        .await
        .ok()?
    }

    pub async fn save_original_image(&self, url: &str, dir: &Path) -> Result<PathBuf, WireError> {
        let url = reqwest::Url::parse(url).map_err(|_| WireError::input("url", "图片地址无效"))?;
        if !is_allowed_image_url(&url, self.allow_loopback_images.load(Ordering::Relaxed)) {
            return Err(WireError::input("url", "仅支持保存哔哩哔哩图床的图片"));
        }
        let response = self
            .image_http
            .get(url)
            .header(reqwest::header::REFERER, bilimusic_bili::client::REFERER)
            .send()
            .await
            .and_then(|response| response.error_for_status())
            .map_err(|e| WireError::internal(format!("下载原图失败：{}", e.without_url())))?;
        let bytes = read_bounded(response, MAX_ORIGINAL_IMAGE_BYTES)
            .await
            .map_err(WireError::internal)?;
        let save_dir = dir.to_path_buf();
        tokio::task::spawn_blocking(move || save_image_bytes(&bytes, &save_dir))
            .await
            .map_err(|e| WireError::internal(format!("保存原图任务中断：{e}")))?
    }
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for &byte in bytes {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn image_extension(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\xff\xd8\xff") {
        return Some(".jpg");
    }
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some(".png");
    }
    if bytes.starts_with(b"GIF8") {
        return Some(".gif");
    }
    if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        return Some(".webp");
    }
    match bytes.get(4..12) {
        Some(b"ftypavif" | b"ftypavis") => Some(".avif"),
        Some(b"ftypheic") => Some(".heic"),
        _ => None,
    }
}

fn save_image_bytes(bytes: &[u8], dir: &Path) -> Result<PathBuf, WireError> {
    let extension =
        image_extension(bytes).ok_or_else(|| WireError::input("image", "原图格式无法识别"))?;
    let write = || -> std::io::Result<PathBuf> {
        std::fs::create_dir_all(dir)?;
        let mut file = tempfile::Builder::new()
            .prefix("B站图片-")
            .suffix(extension)
            .tempfile_in(dir)?;
        std::io::Write::write_all(&mut file, bytes)?;
        Ok(file.keep()?.1)
    };
    write().map_err(|e| WireError::internal(format!("保存原图失败：{e}")))
}

fn prune_covers(dir: &Path, current_name: &str) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let current_os = std::ffi::OsStr::new(current_name);
    let mut candidates = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        if name == current_os || name.to_string_lossy().starts_with(".cover-") {
            continue;
        }
        candidates.push(entry);
    }
    // 即使把目录项都算作普通文件也未超过上限，无需逐个 stat()。
    if candidates.len() + 1 <= COVER_CACHE_LIMIT {
        return;
    }
    let mut other = Vec::with_capacity(candidates.len());
    for entry in candidates {
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if metadata.is_file() {
            other.push((metadata.modified().ok(), entry.path()));
        }
    }
    let excess = (other.len() + 1).saturating_sub(COVER_CACHE_LIMIT);
    if excess > 0 {
        other.select_nth_unstable(excess - 1);
        for (_, path) in other.into_iter().take(excess) {
            let _ = std::fs::remove_file(path);
        }
    }
}

#[cfg(test)]
mod media_cover_tests {
    use super::*;
    use std::io::{Read, Write};

    const PNG: &[u8] = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";

    #[test]
    fn 保存原图保留字节和格式() {
        let dir = tempfile::tempdir().unwrap();
        let image = b"GIF89a\x01\0\x01\0\x80\0\0\0\0\0\xff\xff\xff,\0\0\0\0\x01\0\x01\0\0\x02\x02D\x01\0;";
        let path = save_image_bytes(image, dir.path()).unwrap();
        assert_eq!(path.extension().unwrap(), "gif");
        assert_eq!(std::fs::read(path).unwrap(), image.as_slice());
        assert!(save_image_bytes(b"<html>blocked</html>", dir.path()).is_err());
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    fn cover_origin(status: &str, body: &'static [u8]) -> String {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/test.png", listener.local_addr().unwrap());
        let status = status.to_owned();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream.read(&mut [0; 4096]).unwrap();
            write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                body.len()
            )
            .unwrap();
            stream.write_all(body).unwrap();
        });
        url
    }

    #[tokio::test]
    async fn 错误响应和空封面不落盘() {
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open(&dir.path().join("library.sqlite")).unwrap();
        let covers = dir.path().join("media-covers");
        for (status, body) in [
            ("403 Forbidden", PNG),
            ("404 Not Found", PNG),
            ("200 OK", b"<html>blocked</html>"),
            ("200 OK", b""),
        ] {
            assert!(engine
                .cache_cover(&cover_origin(status, body), &covers)
                .await
                .is_none());
            assert!(
                std::fs::read_dir(&covers).map_or(true, |mut entries| entries.next().is_none())
            );
        }
    }

    #[tokio::test]
    async fn 原子替换封面并淘汰最旧文件() {
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open(&dir.path().join("library.sqlite")).unwrap();
        let covers = dir.path().join("media-covers");
        std::fs::create_dir(&covers).unwrap();
        for index in 0..COVER_CACHE_LIMIT {
            std::fs::write(covers.join(format!("cover-{index}")), PNG).unwrap();
        }
        let oldest = covers.join("cover-0");
        std::fs::OpenOptions::new()
            .write(true)
            .open(&oldest)
            .unwrap()
            .set_times(std::fs::FileTimes::new().set_modified(std::time::SystemTime::UNIX_EPOCH))
            .unwrap();

        let url = cover_origin("200 OK", PNG);
        let parsed = reqwest::Url::parse(&url).unwrap();
        let expected = covers.join(format!(
            "{:016x}.png",
            super::fnv1a_64(parsed.as_str().as_bytes())
        ));
        #[cfg(unix)]
        let outside = {
            let outside = dir.path().join("old-response");
            std::fs::write(&outside, b"<html>blocked</html>").unwrap();
            std::os::unix::fs::symlink(&outside, &expected).unwrap();
            outside
        };
        let path = engine.cache_cover(&url, &covers).await.unwrap();
        assert_eq!(path, expected);
        assert_eq!(std::fs::read(path).unwrap(), PNG);
        assert!(!oldest.exists());
        assert_eq!(
            std::fs::read_dir(&covers).unwrap().count(),
            COVER_CACHE_LIMIT
        );
        #[cfg(unix)]
        assert_eq!(std::fs::read(outside).unwrap(), b"<html>blocked</html>");
    }

    #[tokio::test]
    async fn 封面缓存校验来源限制重定向与体积上限() {
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open(&dir.path().join("library.sqlite")).unwrap();
        let covers = dir.path().join("media-covers");

        assert!(engine.cache_cover("https://evil.example/a.png", &covers).await.is_none());
        assert!(engine.cache_cover(r"\\evil.example\share\a.png", &covers).await.is_none());
        assert!(engine.cache_cover("file://evil.example/share/a.png", &covers).await.is_none());
        let downloads = dir.path().join("downloads");
        std::fs::create_dir_all(&covers).unwrap();
        std::fs::create_dir_all(&downloads).unwrap();
        let offline = Engine::open_offline(&dir.path().join("offline.sqlite"), downloads.clone()).unwrap();
        let outside = dir.path().join("outside-cover.png");
        let in_cache = covers.join("cached.png");
        let in_downloads = downloads.join("album.png");
        std::fs::write(&outside, PNG).unwrap();
        std::fs::write(&in_cache, PNG).unwrap();
        std::fs::write(&in_downloads, PNG).unwrap();
        let file_url = |path: &Path| reqwest::Url::from_file_path(path).unwrap().to_string();
        assert!(offline.cache_cover(&file_url(&outside), &covers).await.is_none());
        assert!(offline.cache_cover(&file_url(&covers), &covers).await.is_none());
        assert!(offline
            .cache_cover(&format!("{}/../outside-cover.png", file_url(&covers)), &covers)
            .await
            .is_none());
        assert_eq!(
            offline.cache_cover(&file_url(&in_cache), &covers).await,
            Some(std::fs::canonicalize(&in_cache).unwrap())
        );
        assert_eq!(
            offline.cache_cover(&file_url(&in_downloads), &covers).await,
            Some(std::fs::canonicalize(&in_downloads).unwrap())
        );
        #[cfg(unix)]
        {
            assert!(offline.cache_cover("file:///tmp/local-cover.png", &covers).await.is_none());
            let symlink = covers.join("escape.png");
            std::os::unix::fs::symlink(&outside, &symlink).unwrap();
            assert!(offline.cache_cover(&file_url(&symlink), &covers).await.is_none());
        }

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let redir_url = format!("http://{}/redir.png", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut [0; 4096]);
            let _ = write!(
                stream,
                "HTTP/1.1 302 Found\r\nLocation: https://evil.example/secret.png\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
        });
        assert!(engine.cache_cover(&redir_url, &covers).await.is_none());

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let huge_url = format!("http://{}/huge.png", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut [0; 4096]);
            let _ = write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                MAX_COVER_BYTES + 1
            );
        });
        assert!(engine.cache_cover(&huge_url, &covers).await.is_none());

        assert!(!is_allowed_image_url(
            &reqwest::Url::parse("https://u:p@i0.hdslb.com/a.png").unwrap(),
            false
        ));
        assert!(!is_allowed_image_url(
            &reqwest::Url::parse("https://i0.hdslb.com:8443/a.png").unwrap(),
            false
        ));
        assert!(!is_allowed_image_url(
            &reqwest::Url::parse("https://i0.hdslb.com../a.png").unwrap(),
            false
        ));
        assert!(is_allowed_image_url(
            &reqwest::Url::parse("https://hdslb.com/a.png").unwrap(),
            false
        ));
        assert!(is_allowed_image_url(
            &reqwest::Url::parse("https://biliimg.com/a.png").unwrap(),
            false
        ));
    }

    #[tokio::test]
    async fn 原图下载错误剥离_url_避免泄漏查询参数() {
        let dir = tempfile::tempdir().unwrap();
        let engine = Engine::open(&dir.path().join("library.sqlite")).unwrap();
        let save_dir = dir.path().join("saved");

        // 1) 非 2xx 状态（error_for_status 边界）
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut [0; 4096]);
            let _ = write!(
                stream,
                "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            );
        });
        let status_url = format!("http://{addr}/cover.png?auth_key=SECRET_IMG_KEY&w_rid=SECRET_IMG_SIG");
        let err = engine
            .save_original_image(&status_url, &save_dir)
            .await
            .unwrap_err();
        let msg = err.message();
        assert!(!msg.contains("SECRET_IMG_KEY"), "不应泄漏 auth_key：{msg}");
        assert!(!msg.contains("SECRET_IMG_SIG"), "不应泄漏 w_rid：{msg}");
        assert!(!msg.contains(&addr.to_string()), "不应泄漏地址：{msg}");

        // 2) 响应体截断（read_bounded chunk 边界）
        let listener2 = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr2 = listener2.local_addr().unwrap();
        std::thread::spawn(move || {
            let (mut stream, _) = listener2.accept().unwrap();
            let _ = stream.read(&mut [0; 4096]);
            let _ = write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Length: 4096\r\nConnection: close\r\n\r\nshort"
            );
        });
        let chunk_url = format!("http://{addr2}/cover.png?qrcode_key=SECRET_CHUNK_IMG");
        let err2 = engine
            .save_original_image(&chunk_url, &save_dir)
            .await
            .unwrap_err();
        let msg2 = err2.message();
        assert!(!msg2.contains("SECRET_CHUNK_IMG"), "不应泄漏 qrcode_key：{msg2}");
        assert!(!msg2.contains(&addr2.to_string()), "不应泄漏地址：{msg2}");
    }
}
