//! 把 B 站的 DASH 清单变成 shaka 能吃的 MPD。
//!
//! 只产出视频轨。音频永远由 Rust 引擎出声，所以这份 MPD 里没有音频
//! AdaptationSet，视频元素上也就没有音轨，不会出现两路声音。

use serde::Deserialize;

/// 一条视频轨。字段来自 playurl 的 `dash.video[]`。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(from = "RawVideo")]
pub struct VideoStream {
    pub id: u32,
    pub url: String,
    pub backup: Option<String>,
    pub bandwidth: u64,
    pub codecs: String,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub frame_rate: Option<String>,
    #[serde(rename = "SegmentBase")]
    pub segment_base: SegmentBase,
}

/// 原始形态。B 站的响应里 `baseUrl` 与 `base_url` 会同时出现，
/// 直接给字段加 alias 会报重复字段，所以先收原始结构再归一。
#[derive(Deserialize)]
struct RawVideo {
    id: u32,
    #[serde(default)]
    base_url: Option<String>,
    #[serde(rename = "baseUrl", default)]
    base_url_camel: Option<String>,
    backup_url: Option<Vec<String>>,
    #[serde(rename = "backupUrl")]
    backup_url_camel: Option<Vec<String>>,
    bandwidth: u64,
    codecs: String,
    width: u32,
    height: u32,
    #[serde(default)]
    frame_rate: Option<String>,
    #[serde(rename = "SegmentBase")]
    segment_base: SegmentBase,
}

impl From<RawVideo> for VideoStream {
    fn from(r: RawVideo) -> VideoStream {
        let url = r
            .base_url_camel
            .filter(|s| crate::media::validate_media_url(s).is_ok())
            .or_else(|| {
                r.base_url
                    .filter(|s| crate::media::validate_media_url(s).is_ok())
            })
            .unwrap_or_default();
        let backup = if url.is_empty() {
            None
        } else {
            r.backup_url_camel
                .into_iter()
                .chain(r.backup_url)
                .flatten()
                .find(|candidate| {
                    candidate != &url && crate::media::validate_media_url(candidate).is_ok()
                })
        };
        VideoStream {
            id: r.id,
            url,
            backup,
            bandwidth: r.bandwidth,
            codecs: r.codecs,
            width: r.width,
            height: r.height,
            frame_rate: r.frame_rate,
            segment_base: r.segment_base,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct SegmentBase {
    /// 初始化段的范围，形如 `0-1008`。
    #[serde(rename = "Initialization")]
    pub init: String,
    /// sidx 的范围，shaka 靠它定位分段。
    #[serde(rename = "indexRange")]
    pub index: String,
}

/// 有 AVC 时优先使用它，一些 WebView 无法解码 HEVC 或 AV1。
pub fn playable_tracks(video: &[VideoStream]) -> Vec<&VideoStream> {
    let valid: Vec<_> = video
        .iter()
        .filter(|v| crate::media::validate_media_url(&v.url).is_ok())
        .collect();
    let avc: Vec<_> = valid
        .iter()
        .copied()
        .filter(|v| v.codecs.starts_with("avc1"))
        .collect();
    if avc.is_empty() { valid } else { avc }
}

pub fn backup_tracks(video: &[VideoStream]) -> Vec<VideoStream> {
    playable_tracks(video)
        .into_iter()
        .filter_map(|track| {
            let mut stream = track.clone();
            let backup = stream.backup.take()?;
            crate::media::validate_media_url(&backup).ok()?;
            stream.url = backup;
            Some(stream)
        })
        .collect()
}

fn xml_escape(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            _ => out.push(ch),
        }
    }
    out
}

/// 生成只含视频轨的 MPD。
///
/// `handle_of` 把远端地址换成播放器能访问的本机句柄。远端地址不进 MPD，
/// 也就不会出现在任何界面能读到的地方。
pub fn to_video_mpd(video: &[VideoStream], duration_ms: u64, handle_of: impl Fn(&str) -> String) -> String {
    let picks = playable_tracks(video);
    let seconds = (duration_ms as f64 / 1000.0).max(0.1);
    let max_w = picks.iter().map(|v| v.width).max().unwrap_or(0);
    let max_h = picks.iter().map(|v| v.height).max().unwrap_or(0);
    let frame = picks
        .first()
        .and_then(|v| v.frame_rate.clone())
        .filter(|f| !f.is_empty())
        .unwrap_or_else(|| "25".into());

    let frame = xml_escape(&frame);

    let mut out = String::with_capacity(512 + picks.len() * 320);
    out.push_str("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    out.push_str(&format!(
        "<MPD xmlns=\"urn:mpeg:dash:schema:mpd:2011\" type=\"static\" mediaPresentationDuration=\"PT{seconds:.3}S\" minBufferTime=\"PT1.5S\" profiles=\"urn:mpeg:dash:profile:isoff-on-demand:2011\">\n"
    ));
    out.push_str(&format!("<Period duration=\"PT{seconds:.3}S\">\n"));
    out.push_str(&format!(
        "<AdaptationSet contentType=\"video\" mimeType=\"video/mp4\" segmentAlignment=\"true\" startWithSAP=\"1\" frameRate=\"{frame}\" maxWidth=\"{max_w}\" maxHeight=\"{max_h}\">\n"
    ));
    let mut seen_ids = std::collections::HashMap::<u32, usize>::new();
    for v in picks {
        let count = seen_ids.entry(v.id).or_insert(0);
        let rep_id = if *count == 0 {
            format!("v{}", v.id)
        } else {
            format!("v{}-{}", v.id, *count)
        };
        *count += 1;
        out.push_str(&format!(
            "<Representation id=\"{rep_id}\" bandwidth=\"{bw}\" codecs=\"{codecs}\" width=\"{w}\" height=\"{h}\">\
<BaseURL>{base}</BaseURL>\
<SegmentBase indexRange=\"{index}\"><Initialization range=\"{init}\"/></SegmentBase>\
</Representation>\n",
            bw = v.bandwidth,
            codecs = xml_escape(&v.codecs),
            w = v.width,
            h = v.height,
            base = xml_escape(&handle_of(&v.url)),
            index = xml_escape(&v.segment_base.index),
            init = xml_escape(&v.segment_base.init),
        ));
    }
    out.push_str("</AdaptationSet>\n</Period>\n</MPD>\n");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Vec<VideoStream> {
        let raw = include_str!("../tests/fixtures/dash.json");
        let value: serde_json::Value = serde_json::from_str(raw).expect("fixture 可解析");
        serde_json::from_value(value["video"].clone()).expect("视频轨可解析")
    }

    #[test]
    fn 备用清单只使用实际不同的线路() {
        let main = fixture();
        let backups = backup_tracks(&main);
        assert!(!backups.is_empty());
        let mpd = to_video_mpd(&backups, 20_000, |source| {
            assert!(!main.iter().any(|track| source == track.url));
            assert!(main.iter().any(|track| track.backup.as_deref() == Some(source)));
            "http://127.0.0.1:9/m/alternate".into()
        });
        assert!(mpd.contains("/alternate"));
        assert!(!mpd.contains("https://"));
        let mut primary_only = main;
        for track in &mut primary_only {
            track.backup = None;
        }
        assert!(backup_tracks(&primary_only).is_empty());
    }

    #[test]
    fn 清单里只有视频没有音频() {
        let mpd = to_video_mpd(&fixture(), 213_000, |_| "http://127.0.0.1:1/m/x".into());
        assert!(mpd.contains("contentType=\"video\""));
        assert!(
            !mpd.contains("contentType=\"audio\""),
            "音频不许出现在这份 MPD 里，否则 webview 会二次发声"
        );
    }

    #[test]
    fn 每条轨道都带索引范围() {
        let mpd = to_video_mpd(&fixture(), 213_000, |_| "http://127.0.0.1:1/m/x".into());
        let reps = mpd.matches("<Representation").count();
        let indexes = mpd.matches("indexRange=").count();
        let inits = mpd.matches("Initialization range=").count();
        assert_eq!(reps, indexes, "每个 Representation 都要有 indexRange");
        assert_eq!(reps, inits, "每个 Representation 都要有初始化段");
        assert!(reps >= 3, "真实响应里应该有多个档位，实际 {reps}");
    }

    #[test]
    fn 远端地址不出现只出现句柄() {
        let mpd = to_video_mpd(&fixture(), 213_000, |_| "http://127.0.0.1:9/m/abc".into());
        assert!(!mpd.contains("fixture.invalid"), "远端地址不许进 MPD");
        assert!(mpd.contains("http://127.0.0.1:9/m/abc"));
    }

    #[test]
    fn 优先只放能解的编码() {
        let mpd = to_video_mpd(&fixture(), 213_000, |_| "h".into());
        if mpd.contains("codecs=\"") {
            // 只要存在 avc1 的轨道，就不该混进 hevc 或 av01
            assert!(!mpd.contains("hev1."), "混进了 HEVC");
            assert!(!mpd.contains("av01."), "混进了 AV1");
        }
    }

    #[test]
    fn 清单字段中的特殊字符做_xml_转义() {
        let streams = vec![VideoStream {
            id: 80,
            url: "https://example.invalid/v".into(),
            backup: None,
            bandwidth: 1000,
            codecs: "avc1\" onclick='<x>&".into(),
            width: 1920,
            height: 1080,
            frame_rate: Some("30\"<x>&'".into()),
            segment_base: SegmentBase {
                init: "0-10\"&".into(),
                index: "11-20'<>".into(),
            },
        }];
        let mpd = to_video_mpd(&streams, 10_000, |_| "http://127.0.0.1:9/m/a&b<c>\"'".into());
        assert!(mpd.contains("frameRate=\"30&quot;&lt;x&gt;&amp;&apos;\""));
        assert!(mpd.contains("codecs=\"avc1&quot; onclick=&apos;&lt;x&gt;&amp;\""));
        assert!(mpd.contains("<BaseURL>http://127.0.0.1:9/m/a&amp;b&lt;c&gt;&quot;&apos;</BaseURL>"));
        assert!(mpd.contains("indexRange=\"11-20&apos;&lt;&gt;\""));
        assert!(mpd.contains("Initialization range=\"0-10&quot;&amp;\""));
    }

    #[test]
    fn 空_camel_base_url_回退到_snake_且重复档位生成唯一_id() {
        let raw: RawVideo = serde_json::from_value(serde_json::json!({
            "id": 80,
            "baseUrl": "",
            "base_url": "https://cdn.example/video.m4s",
            "bandwidth": 1200,
            "codecs": "avc1.640028",
            "width": 1920,
            "height": 1080,
            "SegmentBase": { "Initialization": "0-10", "indexRange": "11-20" }
        }))
        .unwrap();
        let stream: VideoStream = raw.into();
        assert_eq!(stream.url, "https://cdn.example/video.m4s");

        let mut second = stream.clone();
        second.bandwidth = 900;
        let mpd = to_video_mpd(&[stream, second], 10_000, |_| "http://127.0.0.1:9/v".into());
        assert!(mpd.contains("id=\"v80\""), "{mpd}");
        assert!(mpd.contains("id=\"v80-1\""), "{mpd}");
    }

    #[test]
    fn dash_跳过非法和内网媒体地址而不签发票据() {
        let raw_bad: RawVideo = serde_json::from_value(serde_json::json!({
            "id": 80,
            "baseUrl": "http://169.254.169.254/latest/meta-data",
            "base_url": "https://cdn.example/valid.m4s",
            "backupUrl": [
                "file:///etc/passwd",
                "http://10.0.0.1/internal.m4s",
                "https://user:pass@cdn.example/secret.m4s",
                "https://backup.example/valid-backup.m4s"
            ],
            "bandwidth": 1200,
            "codecs": "avc1.640028",
            "width": 1920,
            "height": 1080,
            "SegmentBase": { "Initialization": "0-10", "indexRange": "11-20" }
        }))
        .unwrap();
        let stream: VideoStream = raw_bad.into();
        assert_eq!(stream.url, "https://cdn.example/valid.m4s");
        assert_eq!(
            stream.backup.as_deref(),
            Some("https://backup.example/valid-backup.m4s")
        );

        let all_bad: RawVideo = serde_json::from_value(serde_json::json!({
            "id": 64,
            "baseUrl": "http://169.254.169.254/meta",
            "backupUrl": ["http://192.168.1.1/a.m4s"],
            "bandwidth": 800,
            "codecs": "avc1.640028",
            "width": 1280,
            "height": 720,
            "SegmentBase": { "Initialization": "0-10", "indexRange": "11-20" }
        }))
        .unwrap();
        let bad_stream: VideoStream = all_bad.into();
        assert!(bad_stream.url.is_empty());
        assert!(bad_stream.backup.is_none());

        // 手工构造含非法地址的 VideoStream 也会被 playable_tracks / backup_tracks / to_video_mpd 过滤。
        let mut forged = stream.clone();
        forged.url = "http://169.254.169.254/forged".into();
        forged.backup = Some("http://10.0.0.1/forged-backup".into());
        let mut bad_backup_only = stream.clone();
        bad_backup_only.backup = Some("http://169.254.169.254/bad-backup".into());
        assert_eq!(playable_tracks(&[forged.clone(), stream.clone()]).len(), 1);
        assert!(backup_tracks(&[bad_backup_only]).is_empty());
        let mpd = to_video_mpd(&[forged, stream], 10_000, |u| {
            assert!(!u.contains("169.254.169.254"));
            "http://127.0.0.1:9/ok".into()
        });
        assert_eq!(mpd.matches("<Representation").count(), 1);
    }
}
