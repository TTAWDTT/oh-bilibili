//! 封面缓存与原图保存。

use std::fs::File;
use std::path::{Path, PathBuf};

use super::Engine;
use crate::wire::WireError;

const COVER_CACHE_LIMIT: usize = 200;

impl Engine {
    /// 把封面拉到本地，给系统媒体面板用。它只认文件路径，且不会带 B 站要求的 Referer。
    pub async fn cache_cover(&self, url: &str, dir: &Path) -> Option<PathBuf> {
        const IMAGE_EXTS: [&str; 6] = [".jpg", ".png", ".webp", ".gif", ".avif", ".heic"];
        let local = url.trim_start_matches("file://");
        if !url.starts_with("http") {
            return Some(PathBuf::from(local));
        }
        let url = reqwest::Url::parse(url).ok()?;
        let stem = format!("{:016x}", fnv1a_64(url.as_str().as_bytes()));
        for ext in IMAGE_EXTS {
            let candidate = dir.join(format!("{stem}{ext}"));
            let mut prefix = [0; 12];
            if let Ok(mut file) = File::open(&candidate) {
                use std::io::Read;
                if file.read_exact(&mut prefix).is_ok() && image_extension(&prefix) == Some(ext) {
                    return Some(candidate);
                }
            }
        }
        let response = self
            .http
            .get(url)
            .header("Referer", bilimusic_bili::client::REFERER)
            .send()
            .await
            .ok()?;
        if !response.status().is_success() {
            return None;
        }
        let bytes = response.bytes().await.ok()?;
        let ext = image_extension(&bytes)?;
        let path = dir.join(format!("{stem}{ext}"));
        std::fs::create_dir_all(dir).ok()?;
        let mut temp = tempfile::Builder::new()
            .prefix(".cover-")
            .tempfile_in(dir)
            .ok()?;
        std::io::Write::write_all(&mut temp, &bytes).ok()?;
        temp.persist(&path).ok()?;
        prune_covers(dir, &path);
        Some(path)
    }

    pub async fn save_original_image(&self, url: &str, dir: &Path) -> Result<PathBuf, WireError> {
        let url = reqwest::Url::parse(url).map_err(|_| WireError::input("url", "图片地址无效"))?;
        if !matches!(url.scheme(), "http" | "https")
            || !url
                .domain()
                .is_some_and(|host| host.ends_with(".hdslb.com") || host.ends_with(".biliimg.com"))
        {
            return Err(WireError::input("url", "仅支持保存哔哩哔哩图床的图片"));
        }
        let bytes = self
            .http
            .get(url)
            .header("Referer", bilimusic_bili::client::REFERER)
            .send()
            .await
            .and_then(|response| response.error_for_status())
            .map_err(|e| WireError::internal(format!("下载原图失败：{e}")))?
            .bytes()
            .await
            .map_err(|e| WireError::internal(format!("读取原图失败：{e}")))?;
        save_image_bytes(&bytes, dir)
    }
}

pub(super) fn fnv1a_64(bytes: &[u8]) -> u64 {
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

fn prune_covers(dir: &Path, current: &Path) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut other: Vec<_> = entries
        .flatten()
        .filter_map(|entry| {
            let path = entry.path();
            if path == current || entry.file_name().to_string_lossy().starts_with(".cover-") {
                return None;
            }
            let metadata = entry.metadata().ok()?;
            metadata.is_file().then(|| (metadata.modified().ok(), path))
        })
        .collect();
    let excess = (other.len() + 1).saturating_sub(COVER_CACHE_LIMIT);
    if excess > 0 {
        other.sort_unstable();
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
}
