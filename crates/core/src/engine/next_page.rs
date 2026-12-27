use super::{lock, Engine};
use crate::wire::{PlayMode, WireError};
use bilimusic_bili::dash::{playable_tracks, VideoStream};
use bilimusic_bili::media::{build_async_client, validate_media_url, MediaPrefix, RemoteMedia};
use bilimusic_bili::AudioStream;
use bilimusic_model::TrackKey;
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::time::{Duration, Instant};

#[derive(Clone, Copy, PartialEq, serde::Deserialize)]
pub struct VideoHint {
    pub height: u32,
    pub bandwidth: u64,
}

pub(super) struct PreloadedPage {
    key: TrackKey,
    cid: u64,
    created: Instant,
    hint: Option<VideoHint>,
    pub(super) video: Vec<VideoStream>,
    pub(super) audio: AudioStream,
    pub(super) audio_prefix: Option<MediaPrefix>,
    video_prefixes: HashMap<String, MediaPrefix>,
}

impl PreloadedPage {
    async fn prepare(
        key: TrackKey,
        cid: u64,
        video: Vec<VideoStream>,
        audio: AudioStream,
        client: &reqwest::Client,
        headers: &[(String, String)],
        hint: Option<VideoHint>,
    ) -> Self {
        let mut tasks = tokio::task::JoinSet::new();
        let playable = match hint {
            Some(hint) => {
                let mut tracks = playable_tracks(&video);
                tracks.sort_by_key(|v| {
                    (
                        v.height.abs_diff(hint.height),
                        v.bandwidth.abs_diff(hint.bandwidth),
                    )
                });
                tracks
            }
            None => Vec::new(),
        };
        for (index, track) in playable.into_iter().take(8).enumerate() {
            if validate_media_url(&track.url).is_err() {
                continue;
            }
            let limit = if index == 0 {
                2 * 1024 * 1024
            } else {
                256 * 1024
            };
            let (client, url, headers) = (client.clone(), track.url.clone(), headers.to_vec());
            tasks.spawn(async move {
                let prefix = MediaPrefix::fetch(&client, &url, &headers, limit).await?;
                Some((url, prefix))
            });
        }
        let audio_prefix = if validate_media_url(&audio.url).is_ok() {
            MediaPrefix::fetch(client, &audio.url, headers, 256 * 1024).await
        } else {
            None
        };
        let mut video_prefixes = HashMap::new();
        while let Some(result) = tasks.join_next().await {
            if let Ok(Some((url, prefix))) = result {
                video_prefixes.insert(url, prefix);
            }
        }
        Self {
            key,
            cid,
            created: Instant::now(),
            hint,
            video,
            audio,
            audio_prefix,
            video_prefixes,
        }
    }

    pub(super) fn matches(&self, key: &TrackKey, cid: u64) -> bool {
        self.key == *key && self.cid == cid && self.created.elapsed() < Duration::from_secs(300)
    }
}

impl Engine {
    pub async fn preload_next_page(
        &self,
        key: &TrackKey,
        current: u32,
        hint: Option<VideoHint>,
    ) -> Result<(), WireError> {
        let mode = *lock(&self.mode);
        let allowed = match mode {
            PlayMode::Watch => hint.is_some() && self.watch_gate.is_key(key.as_opaque()),
            PlayMode::Listen => {
                hint.is_none()
                    && self
                        .watch_autoplay_for(key)
                        .is_some_and(|p| p.permits(true))
            }
        };
        if !allowed || self.active_page(key).map_or(true, |p| p.no != current) {
            return Ok(());
        }
        let token = self.token.load(std::sync::atomic::Ordering::SeqCst);
        let auth_epoch = self.auth_epoch.load(std::sync::atomic::Ordering::Acquire);
        let detail = self.source.detail(key).await?;
        let Some(next) = detail
            .pages
            .windows(2)
            .find(|pair| pair[0].no == current)
            .map(|pair| &pair[1])
        else {
            return Ok(());
        };
        if lock(&self.preloaded_page).as_ref().is_some_and(|page| {
            page.matches(key, next.cid) && (hint.is_none() || page.hint == hint)
        }) {
            return Ok(());
        }
        let (video, audio) = self.source.page_streams(key, next.cid).await?;
        let headers = self.source.stream_headers();
        let media_client = build_async_client().unwrap_or_else(|_| self.http.clone());
        let page = PreloadedPage::prepare(
            key.clone(),
            next.cid,
            video,
            audio,
            &media_client,
            &headers,
            hint,
        )
        .await;
        let same_watch = match mode {
            PlayMode::Watch => self.watch_gate.is_key(key.as_opaque()),
            PlayMode::Listen => true,
        };
        if self.token.load(std::sync::atomic::Ordering::SeqCst) == token
            && *lock(&self.mode) == mode
            && same_watch
            && self.active_page(key).is_some_and(|p| p.no == current)
        {
            let mut slot = lock(&self.preloaded_page);
            if self.token.load(std::sync::atomic::Ordering::SeqCst) == token
                && self.auth_epoch.load(std::sync::atomic::Ordering::Acquire) == auth_epoch
            {
                *slot = Some(page);
            }
        }
        Ok(())
    }

    /// 由本机代理在兑换票据后调用。跨过缓存末尾的 Range 从同一条流接着读。
    pub fn preloaded_video_range(
        &self,
        client: &reqwest::blocking::Client,
        url: &str,
        range: &str,
    ) -> Option<(u64, u64, u64, impl Read)> {
        self.preloaded_video_range_at(client, url, range, Instant::now())
    }

    fn preloaded_video_range_at(
        &self,
        client: &reqwest::blocking::Client,
        url: &str,
        range: &str,
        now: Instant,
    ) -> Option<(u64, u64, u64, impl Read)> {
        let prefix = {
            let guard = lock(&self.preloaded_page);
            let page = guard.as_ref()?;
            if now.saturating_duration_since(page.created) >= Duration::from_secs(300) {
                return None;
            }
            page.video_prefixes.get(url)?.clone()
        };
        prefix_reader(client, url, self.source.stream_headers(), prefix, range)
    }
}

fn prefix_reader(
    client: &reqwest::blocking::Client,
    url: &str,
    headers: Vec<(String, String)>,
    prefix: MediaPrefix,
    range: &str,
) -> Option<(u64, u64, u64, impl Read)> {
    validate_media_url(url).ok()?;
    let (start, end, total) = prefix.range(range)?;
    let mut media = RemoteMedia::from_prefix(client.clone(), url.to_owned(), headers, prefix);
    media.seek(SeekFrom::Start(start)).ok()?;
    Some((start, end, total, media.take(end - start + 1)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use bilimusic_model::Quality;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;

    #[tokio::test]
    async fn 片尾准备下一分集并复用视频和音频首段() {
        const TOTAL: usize = 3 * 1024 * 1024;
        const VIDEO_PREFIX: usize = 2 * 1024 * 1024;
        const IDLE_TIMEOUT: Duration = Duration::from_millis(450);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let (record, requests) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || {
            for connection in listener.incoming() {
                let mut stream = connection.unwrap();
                let mut lines = BufReader::new(&stream).lines().map(Result::unwrap);
                let Some(first) = lines.next() else { continue };
                let path = first.split_whitespace().nth(1).unwrap_or_default();
                match path {
                    "/done" => break,
                    "/audio" | "/low" | "/mid" | "/high" => {}
                    _ => {
                        write!(stream, "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
                        continue;
                    }
                }
                let range = lines
                    .take_while(|line| !line.is_empty())
                    .find_map(|line| {
                        line.to_lowercase()
                            .strip_prefix("range: bytes=")
                            .map(str::to_owned)
                    })
                    .unwrap();
                let (start, end) = range.split_once('-').unwrap();
                let start: usize = start.parse().unwrap();
                let end = end.parse::<usize>().unwrap().min(TOTAL - 1);
                let is_video = path != "/audio";
                record.send((path.to_owned(), start, end)).unwrap();
                let data: Vec<u8> = (start..=end)
                    .map(|n| (n % 251) as u8 + u8::from(is_video))
                    .collect();
                std::thread::sleep(Duration::from_millis(12));
                write!(stream, "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{end}/{TOTAL}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", data.len()).unwrap();
                let remaining = if path == "/high" && start == VIDEO_PREFIX {
                    for (index, chunk) in data[..16].chunks_exact(4).enumerate() {
                        if index > 0 {
                            std::thread::sleep(Duration::from_millis(180));
                        }
                        stream.write_all(chunk).unwrap();
                    }
                    &data[16..]
                } else {
                    &data
                };
                let _ = stream.write_all(remaining);
            }
        });

        let mut video: Vec<VideoStream> = serde_json::from_value(
            serde_json::from_str::<serde_json::Value>(include_str!(
                "../../../bili/tests/fixtures/dash.json"
            ))
            .unwrap()["video"]
                .clone(),
        )
        .unwrap();
        video.truncate(1);
        let template = &video[0];
        let video: Vec<_> = [
            (360, 300_000, "low"),
            (1080, 2_000_000, "mid"),
            (1080, 3_000_000, "high"),
        ]
        .into_iter()
        .map(|(height, bandwidth, path)| VideoStream {
            height,
            bandwidth,
            url: format!("{origin}/{path}"),
            ..template.clone()
        })
        .collect();
        let audio = AudioStream {
            url: format!("{origin}/audio"),
            quality: Quality::K132,
            backup: None,
            bandwidth: 132_000,
        };
        let cid = 24;
        let key = TrackKey::from_provider("BV1preload");
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let probe = client.get(format!("{origin}/")).send().await;
        assert_eq!(probe.unwrap().status(), reqwest::StatusCode::NOT_FOUND);
        let listening = PreloadedPage::prepare(
            key.clone(),
            cid,
            video.clone(),
            audio.clone(),
            &client,
            &[],
            None,
        )
        .await;
        assert!(listening.video_prefixes.is_empty());
        assert!(listening.audio_prefix.is_some());
        assert_eq!(
            requests.try_iter().collect::<Vec<_>>(),
            [(String::from("/audio"), 0, 256 * 1024 - 1)]
        );
        let page = PreloadedPage::prepare(
            key.clone(),
            cid,
            video,
            audio,
            &client,
            &[],
            Some(VideoHint {
                height: 1080,
                bandwidth: 2_900_000,
            }),
        )
        .await;
        assert!(page.matches(&key, cid));
        assert!(!page.matches(&key, cid + 1));
        assert!(!page.matches(&TrackKey::from_provider("BV1different"), cid));
        let mut seen: Vec<_> = requests.try_iter().collect();
        seen.sort();
        assert_eq!(
            seen,
            [
                (String::from("/audio"), 0, 256 * 1024 - 1),
                (String::from("/high"), 0, VIDEO_PREFIX - 1),
                (String::from("/low"), 0, 256 * 1024 - 1),
                (String::from("/mid"), 0, 256 * 1024 - 1)
            ]
        );
        tokio::task::spawn_blocking(move || {
            let client = reqwest::blocking::Client::builder()
                .no_proxy()
                .timeout(IDLE_TIMEOUT)
                .build()
                .unwrap();
            let mut audio =
                RemoteMedia::open_with_prefix(page.audio.url, vec![], page.audio_prefix).unwrap();
            audio.seek(SeekFrom::End(0)).unwrap();
            audio.seek(SeekFrom::Start(7)).unwrap();
            let mut got = [0; 32];
            audio.read_exact(&mut got).unwrap();
            assert_eq!(got, std::array::from_fn(|i| (7 + i) as u8));

            let url = &page.video[2].url;
            let prefix = page.video_prefixes.get(url).unwrap();
            let (_, _, total, mut within) =
                prefix_reader(&client, url, vec![], prefix.clone(), "bytes=10-41").unwrap();
            within.read_exact(&mut got).unwrap();
            assert_eq!(total, TOTAL as u64);
            assert_eq!(got, std::array::from_fn(|i| (11 + i) as u8));
            assert_eq!(
                requests.try_iter().count(),
                0,
                "切 P 后不应重复请求已缓存的开头"
            );

            let start = VIDEO_PREFIX - 16;
            let requested = format!("bytes={start}-{}", start + 31);
            let (_, _, _, mut overlap) =
                prefix_reader(&client, url, vec![], prefix.clone(), &requested).unwrap();
            let started = Instant::now();
            overlap.read_exact(&mut got).unwrap();
            assert!(started.elapsed() > IDLE_TIMEOUT);
            assert_eq!(got, std::array::from_fn(|i| ((start + i) % 251 + 1) as u8));
            assert_eq!(
                requests.try_iter().map(|r| (r.0, r.1)).collect::<Vec<_>>(),
                [(String::from("/high"), VIDEO_PREFIX)]
            );
            drop(overlap);
            let _ = client.get(format!("{origin}/done")).send();
            server.join().unwrap();
        })
        .await
        .unwrap();
    }

    #[test]
    fn 过期的预加载视频分片不会被代理继续复用() {
        let dir = tempfile::Builder::new()
            .prefix("bilimusic-preload-ttl-")
            .tempdir()
            .unwrap();
        let engine = Engine::open_offline(&dir.path().join("library.sqlite"), dir.path().join("dl"))
            .unwrap();
        let url = "https://cdn.example.com/v.m4s".to_string();
        let mut prefixes = HashMap::new();
        prefixes.insert(url.clone(), MediaPrefix::from_bytes_for_test(vec![1u8; 64], 64));
        let created = Instant::now();
        let page = PreloadedPage {
            key: TrackKey::from_provider("BV1TTL000001"),
            cid: 77,
            created,
            hint: None,
            video: Vec::new(),
            audio: AudioStream {
                url: "https://cdn.example.com/a.m4s".into(),
                quality: bilimusic_model::Quality::K132,
                backup: None,
                bandwidth: 128_000,
            },
            audio_prefix: None,
            video_prefixes: prefixes,
        };
        *lock(&engine.preloaded_page) = Some(page);
        let client = reqwest::blocking::Client::builder().no_proxy().build().unwrap();
        assert!(
            engine
                .preloaded_video_range_at(&client, &url, "bytes=0-15", created + Duration::from_secs(299))
                .is_some(),
            "未超过 300 秒的预加载分片应命中缓存"
        );
        assert!(
            engine
                .preloaded_video_range_at(&client, &url, "bytes=0-15", created + Duration::from_secs(300))
                .is_none(),
            "达到 300 秒的预加载分片必须失效"
        );
    }

    #[tokio::test]
    async fn 预加载跳过非法与内网媒体地址() {
        let mut video: Vec<VideoStream> = serde_json::from_value(
            serde_json::from_str::<serde_json::Value>(include_str!(
                "../../../bili/tests/fixtures/dash.json"
            ))
            .unwrap()["video"]
                .clone(),
        )
        .unwrap();
        video.truncate(1);
        video[0].url = "http://169.254.169.254/latest/meta-data".into();
        let audio = AudioStream {
            url: "file:///etc/passwd".into(),
            quality: Quality::K132,
            backup: None,
            bandwidth: 132_000,
        };
        let client = build_async_client().unwrap();
        let page = PreloadedPage::prepare(
            TrackKey::from_provider("BV1SSRF00001"),
            99,
            video,
            audio,
            &client,
            &[],
            Some(VideoHint {
                height: 1080,
                bandwidth: 2_000_000,
            }),
        )
        .await;
        assert!(page.audio_prefix.is_none());
        assert!(page.video_prefixes.is_empty());

        tokio::task::spawn_blocking(move || {
            let blocking = reqwest::blocking::Client::builder().no_proxy().build().unwrap();
            let prefix = MediaPrefix::from_bytes_for_test(vec![1u8; 32], 32);
            assert!(prefix_reader(
                &blocking,
                "http://169.254.169.254/latest/meta-data",
                vec![],
                prefix,
                "bytes=0-15",
            )
            .is_none());
        })
        .await
        .unwrap();
    }
}
