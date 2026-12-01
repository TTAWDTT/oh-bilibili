use super::{lock, Engine};
use crate::wire::WireError;
use bilimusic_bili::dash::{playable_tracks, VideoStream};
use bilimusic_bili::media::{MediaPrefix, RemoteMedia};
use bilimusic_bili::AudioStream;
use bilimusic_model::TrackKey;
use std::collections::HashMap;
use std::io::{Read, Seek, SeekFrom};
use std::time::{Duration, Instant};

pub(super) struct PreloadedPage {
    key: TrackKey,
    cid: u64,
    created: Instant,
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
        height: u32,
    ) -> Self {
        let mut tasks = tokio::task::JoinSet::new();
        let mut playable = playable_tracks(&video);
        playable.sort_by_key(|v| (v.height.abs_diff(height), v.bandwidth));
        // 预估下一 P 的首选清晰度。其余轨也留初始化段和索引，供自适应切档。
        for (index, track) in playable.into_iter().take(8).enumerate() {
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
        let audio_prefix = MediaPrefix::fetch(client, &audio.url, headers, 256 * 1024).await;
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
        height: u32,
    ) -> Result<(), WireError> {
        if !self.watch_gate.is_key(key.as_opaque())
            || self.active_page(key).is_none_or(|p| p.no != current)
        {
            return Ok(());
        }
        let generation = lock(&self.watch_gate.state).generation;
        let detail = self.source.detail(key).await?;
        let Some(next) = detail
            .pages
            .windows(2)
            .find(|pair| pair[0].no == current)
            .map(|pair| &pair[1])
        else {
            return Ok(());
        };
        if lock(&self.preloaded_page)
            .as_ref()
            .is_some_and(|page| page.matches(key, next.cid))
        {
            return Ok(());
        }
        let (video, audio) = self.source.page_streams(key, next.cid).await?;
        let headers = self.source.stream_headers();
        let page = PreloadedPage::prepare(
            key.clone(),
            next.cid,
            video,
            audio,
            &self.http,
            &headers,
            height,
        )
        .await;
        if self.watch_gate.is_current(generation) {
            *lock(&self.preloaded_page) = Some(page);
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
        let prefix = lock(&self.preloaded_page)
            .as_ref()?
            .video_prefixes
            .get(url)?
            .clone();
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
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let (record, requests) = std::sync::mpsc::channel();
        let server = std::thread::spawn(move || {
            for connection in listener.incoming() {
                let mut stream = connection.unwrap();
                let mut lines = BufReader::new(&stream).lines().map(Result::unwrap);
                let first = lines.next().unwrap();
                if first.contains("/done ") {
                    break;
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
                let is_video = first.contains("/video ");
                record.send((is_video, start, end)).unwrap();
                let data: Vec<u8> = (start..=end)
                    .map(|n| (n % 251) as u8 + u8::from(is_video))
                    .collect();
                std::thread::sleep(Duration::from_millis(12));
                write!(stream, "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {start}-{end}/{TOTAL}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", data.len()).unwrap();
                let _ = stream.write_all(&data);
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
        video[0].url = format!("{origin}/video");
        let audio = AudioStream {
            url: format!("{origin}/audio"),
            quality: Quality::K132,
            bandwidth: 132_000,
        };
        let cid = 24;
        let key = TrackKey::from_provider("BV1preload");
        let page = PreloadedPage::prepare(
            key.clone(),
            cid,
            video,
            audio,
            &reqwest::Client::builder().no_proxy().build().unwrap(),
            &[],
            720,
        )
        .await;
        assert!(page.matches(&key, cid));
        assert!(!page.matches(&key, cid + 1));
        assert!(!page.matches(&TrackKey::from_provider("BV1different"), cid));
        let mut seen: Vec<_> = requests.try_iter().collect();
        seen.sort();
        assert_eq!(
            seen,
            [(false, 0, 256 * 1024 - 1), (true, 0, 2 * 1024 * 1024 - 1)]
        );
        tokio::task::spawn_blocking(move || {
            let client = reqwest::blocking::Client::builder()
                .no_proxy()
                .build()
                .unwrap();
            let mut audio =
                RemoteMedia::open_with_prefix(page.audio.url, vec![], page.audio_prefix).unwrap();
            audio.seek(SeekFrom::End(0)).unwrap();
            audio.seek(SeekFrom::Start(7)).unwrap();
            let mut got = [0; 32];
            audio.read_exact(&mut got).unwrap();
            assert_eq!(got, std::array::from_fn(|i| (7 + i) as u8));

            let url = &page.video[0].url;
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

            let start = 2 * 1024 * 1024 - 16;
            let requested = format!("bytes={start}-{}", start + 31);
            let (_, _, _, mut overlap) =
                prefix_reader(&client, url, vec![], prefix.clone(), &requested).unwrap();
            overlap.read_exact(&mut got).unwrap();
            assert_eq!(got, std::array::from_fn(|i| ((start + i) % 251 + 1) as u8));
            assert_eq!(
                requests.try_iter().map(|r| (r.0, r.1)).collect::<Vec<_>>(),
                [(true, 2 * 1024 * 1024)]
            );
            let _ = client.get(format!("{origin}/done")).send();
            server.join().unwrap();
        })
        .await
        .unwrap();
    }
}
