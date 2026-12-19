//! 歌词：LRC 解析、lrclib 抓取、B 站字幕。
//!
//! 三级回退，任何一级失败都往下走，最后给出空文档而不是报错。

use bilimusic_model::{Millis, SearchQuery, Track};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LyricLine {
    pub at_ms: u64,
    pub text: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LyricDoc {
    pub lines: Vec<LyricLine>,
    pub synced: bool,
    pub source: String,
}

impl LyricDoc {
    pub fn empty() -> LyricDoc {
        LyricDoc {
            lines: Vec::new(),
            synced: false,
            source: "none".into(),
        }
    }

    pub fn current_index(&self, position: Millis) -> Option<usize> {
        if self.lines.is_empty() {
            return None;
        }
        let pos = position.0;
        let mut idx = None;
        for (i, line) in self.lines.iter().enumerate() {
            if line.at_ms <= pos {
                idx = Some(i);
            } else {
                break;
            }
        }
        // 前奏期间返回 None：B 站播放器此时也不显示歌词。
        // 原来这里 or(Some(0))，导致 29 秒前奏里一直挂着第一句。
        idx
    }
}

/// 解析标准 LRC。`[mm:ss.xx]` 一行可带多个时间戳。
pub fn parse_lrc(raw: &str) -> LyricDoc {
    let mut lines: Vec<LyricLine> = Vec::new();
    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut rest = trimmed;
        let mut stamps: Vec<u64> = Vec::new();
        while let Some(stripped) = rest.strip_prefix('[') {
            let Some(end) = stripped.find(']') else { break };
            let tag = &stripped[..end];
            if let Some(ms) = parse_stamp(tag) {
                stamps.push(ms);
            }
            rest = &stripped[end + 1..];
        }
        if stamps.is_empty() {
            continue;
        }
        let text = rest.trim().to_string();
        for ms in stamps {
            lines.push(LyricLine { at_ms: ms, text: text.clone() });
        }
    }
    lines.sort_by_key(|l| l.at_ms);
    LyricDoc {
        synced: !lines.is_empty(),
        lines,
        source: "lrc".into(),
    }
}

fn parse_stamp(tag: &str) -> Option<u64> {
    let (m, rest) = tag.split_once(':')?;
    let minutes: u64 = m.trim().parse().ok()?;
    let (s, frac) = match rest.split_once(['.', ':']) {
        Some((s, f)) => (s, Some(f)),
        None => (rest, None),
    };
    let seconds: u64 = s.trim().parse().ok()?;
    let millis = frac
        .map(|f| {
            let digits: String = f.chars().filter(|c| c.is_ascii_digit()).take(3).collect();
            let padded = format!("{digits:0<3}");
            padded.parse::<u64>().unwrap_or(0)
        })
        .unwrap_or(0);
    minutes.checked_mul(60_000)?
        .checked_add(seconds.checked_mul(1000)?)?
        .checked_add(millis)
}

#[derive(Deserialize)]
struct LrclibHit {
    #[serde(default)]
    duration: Option<f64>,
    #[serde(default)]
    #[serde(rename = "syncedLyrics")]
    synced_lyrics: Option<String>,
    #[serde(default)]
    #[serde(rename = "plainLyrics")]
    plain_lyrics: Option<String>,
}

/// 把 B 站投稿标题洗成能拿去搜歌词的歌名。
///
/// 投稿标题里塞满了【4K修复】【Hi-Res】这类前缀和「MV」「官方版」这类后缀，
/// 直接拿去搜命中率很低。
pub fn clean_title(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut depth = 0i32;
    for ch in raw.chars() {
        match ch {
            // 书名号里是歌名，要保留内容，只把符号本身换成空格。
            '《' | '》' => out.push(' '),
            '【' | '[' | '（' | '(' => depth += 1,
            '】' | ']' | '）' | ')' => depth = (depth - 1).max(0),
            _ if depth == 0 => out.push(ch),
            _ => {}
        }
    }
    let mut cleaned = out.trim().to_string();
    for noise in [
        "MV", "mv", "官方版", "高清", "修复版", "完整版", "无损", "动态歌词", "歌词版", "翻唱",
        "2160P", "1080P", "720P", "4K", "8K", "Hi-Res", "HiRes", "杜比音效",
        // 帧率标记：标题里大量出现，不清掉会让同一首歌的缓存彼此对不上
        "120FPS", "60FPS", "30FPS", "fps", "FPS",
    ] {
        cleaned = cleaned.replace(noise, " ");
    }
    cleaned = cleaned.replace(['-', '｜', '|', '/', '\\', ':', '·', '・', '—', '~'], " ");
    cleaned.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 搜索歌词时依次尝试的候选查询。
///
/// B 站投稿标题结构千奇百怪，单次查询命中率不够，用一组由粗到细的候选去试。
pub fn lyric_queries(raw: &str) -> Vec<String> {
    let whole = clean_title(raw);
    let mut out = Vec::new();
    if whole.is_empty() {
        return out;
    }
    out.push(whole.clone());

    let words: Vec<&str> = whole.split_whitespace().collect();
    if words.len() > 1 {
        // 歌名和歌手通常在前面，取前两个词命中率最高。
        out.push(words[..2.min(words.len())].join(" "));
        // 有些标题是「歌手 - 歌名」，尾部两个词也要试。
        if words.len() > 2 {
            out.push(words[words.len().saturating_sub(2)..].join(" "));
        }
        // 最后退到单个词：只要有一个能命中就行。
        for w in words.iter().filter(|w| w.chars().count() >= 2).take(3) {
            out.push((*w).to_string());
        }
    }
    // 去重且保序，避免重复打同一个查询。
    let mut seen = std::collections::HashSet::new();
    out.retain(|q| seen.insert(q.clone()));
    out
}

const MAX_LRC_BYTES: u64 = 2 * 1024 * 1024;
const MAX_LRCLIB_BYTES: usize = 2 * 1024 * 1024;

#[cfg(unix)]
fn open_lrc_nonblock(path: &std::path::Path) -> Option<std::fs::File> {
    use std::os::unix::fs::OpenOptionsExt;
    #[cfg(all(
        any(target_os = "linux", target_os = "android"),
        any(
            target_arch = "aarch64",
            target_arch = "arm",
            target_arch = "loongarch64",
            target_arch = "powerpc",
            target_arch = "powerpc64",
            target_arch = "riscv32",
            target_arch = "riscv64",
            target_arch = "s390x",
            target_arch = "x86",
            target_arch = "x86_64",
        )
    ))]
    const O_NONBLOCK: i32 = 0x0800;
    #[cfg(any(
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly",
    ))]
    const O_NONBLOCK: i32 = 0x0004;
    #[cfg(not(any(
        all(
            any(target_os = "linux", target_os = "android"),
            any(
                target_arch = "aarch64",
                target_arch = "arm",
                target_arch = "loongarch64",
                target_arch = "powerpc",
                target_arch = "powerpc64",
                target_arch = "riscv32",
                target_arch = "riscv64",
                target_arch = "s390x",
                target_arch = "x86",
                target_arch = "x86_64",
            )
        ),
        target_os = "macos",
        target_os = "ios",
        target_os = "freebsd",
        target_os = "netbsd",
        target_os = "openbsd",
        target_os = "dragonfly",
    )))]
    const O_NONBLOCK: i32 = 0;

    if O_NONBLOCK == 0 {
        let pre_meta = std::fs::metadata(path).ok()?;
        if !pre_meta.is_file() || pre_meta.len() > MAX_LRC_BYTES {
            return None;
        }
    }
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(O_NONBLOCK)
        .open(path)
        .ok()
}

fn read_lrc_file(path: &std::path::Path) -> Option<LyricDoc> {
    use std::io::Read;
    #[cfg(unix)]
    let file = open_lrc_nonblock(path)?;
    #[cfg(not(unix))]
    let file = {
        let pre_meta = std::fs::metadata(path).ok()?;
        if !pre_meta.is_file() || pre_meta.len() > MAX_LRC_BYTES {
            return None;
        }
        std::fs::File::open(path).ok()?
    };
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_LRC_BYTES {
        return None;
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(MAX_LRC_BYTES + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > MAX_LRC_BYTES {
        return None;
    }
    let raw = String::from_utf8(bytes).ok()?;
    let doc = parse_lrc(&raw);
    (!doc.lines.is_empty()).then_some(doc)
}

/// 本地 lrc：优先查找下载音频同路径的 `.lrc` 伴随文件，再回退到下载目录下的 `{clean_title}.lrc`。
pub fn from_local_in(
    track: &Track,
    download_path: Option<&std::path::Path>,
    dir: &std::path::Path,
) -> Option<LyricDoc> {
    if let Some(audio_path) = download_path {
        let sidecar = audio_path.with_extension("lrc");
        if sidecar != audio_path {
            if let Some(doc) = read_lrc_file(&sidecar) {
                return Some(doc);
            }
        }
    }
    let base = clean_title(&track.title);
    if base.is_empty() {
        return None;
    }
    let path = dir.join(format!("{base}.lrc"));
    if path.parent() != Some(dir) {
        return None;
    }
    read_lrc_file(&path)
}

/// 本地 lrc：和下载目录同名放一份 `.lrc` 就能用。
pub fn from_local(track: &Track) -> Option<LyricDoc> {
    from_local_in(track, None, &crate::engine::downloads_dir())
}

pub(crate) const LRCLIB_SEARCH_URL: &str = "https://lrclib.net/api/search";

#[derive(Debug)]
pub(crate) struct LyricFetchFailed;

pub(crate) async fn from_lrclib(
    http: &reqwest::Client,
    search_url: &str,
    track: &Track,
) -> Result<Option<LyricDoc>, LyricFetchFailed> {
    let duration = track.duration.filter(|duration| duration.0 > 0);
    let mut queries = tokio::task::JoinSet::new();
    for (priority, keyword) in lyric_queries(&track.title).into_iter().enumerate() {
        let client = http.clone();
        let url = format!("{search_url}?q={}", urlencode(&keyword));
        queries.spawn(async move { (priority, query_lrclib(&client, &url, duration).await) });
    }

    const SETTLE: std::time::Duration = std::time::Duration::from_millis(250);
    let mut best: Option<(usize, LyricDoc)> = None;
    let mut deadline = None;
    let mut failed = false;
    loop {
        let result = if let Some(until) = deadline {
            match tokio::time::timeout_at(until, queries.join_next()).await {
                Ok(result) => result,
                Err(_) => break,
            }
        } else {
            queries.join_next().await
        };
        match result {
            Some(Ok((0, Ok(Some(doc))))) => return Ok(Some(doc)),
            Some(Ok((priority, Ok(Some(doc))))) => {
                if best.as_ref().is_none_or(|(current, _)| priority < *current) {
                    best = Some((priority, doc));
                }
                deadline.get_or_insert_with(|| tokio::time::Instant::now() + SETTLE);
            }
            Some(Ok((_, Ok(None)))) => {}
            Some(_) => failed = true,
            None => break,
        }
    }
    match best {
        Some((_, doc)) => Ok(Some(doc)),
        None if failed => Err(LyricFetchFailed),
        None => Ok(None),
    }
}

async fn query_lrclib(
    http: &reqwest::Client,
    url: &str,
    duration: Option<Millis>,
) -> Result<Option<LyricDoc>, LyricFetchFailed> {
    let mut response = http
        .get(url)
        .header("User-Agent", "oh-bilibili/0.1 (https://github.com/bilimusic)")
        .timeout(std::time::Duration::from_secs(2))
        .send()
        .await
        .map_err(|_| LyricFetchFailed)?
        .error_for_status()
        .map_err(|_| LyricFetchFailed)?;
    if response
        .content_length()
        .is_some_and(|len| len > MAX_LRCLIB_BYTES as u64)
    {
        return Err(LyricFetchFailed);
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| LyricFetchFailed)? {
        if body.len().saturating_add(chunk.len()) > MAX_LRCLIB_BYTES {
            return Err(LyricFetchFailed);
        }
        body.extend_from_slice(&chunk);
    }
    let hits: Vec<LrclibHit> = serde_json::from_slice(&body).map_err(|_| LyricFetchFailed)?;
    Ok(recording_lyrics(hits, duration))
}

fn recording_lyrics(mut hits: Vec<LrclibHit>, duration: Option<Millis>) -> Option<LyricDoc> {
    if let Some(duration) = duration {
        let target = duration.as_secs();
        hits.retain(|hit| hit.duration.is_some_and(|d| (d - target).abs() <= 2.0));
        hits.sort_by(|first, second| {
            let a = first.duration.map_or(f64::INFINITY, |d| (d - target).abs());
            let b = second.duration.map_or(f64::INFINITY, |d| (d - target).abs());
            a.total_cmp(&b)
        });
    }
    let mut plain = None;
    for doc in hits.into_iter().filter_map(hit_to_doc) {
        if doc.synced {
            return Some(doc);
        }
        plain.get_or_insert(doc);
    }
    plain
}

/// 命中结果转成歌词文档。
fn hit_to_doc(hit: LrclibHit) -> Option<LyricDoc> {
    if let Some(synced) = hit.synced_lyrics {
        let mut doc = parse_lrc(&synced);
        if !doc.lines.is_empty() {
            doc.source = "lrclib".into();
            return Some(doc);
        }
    }
    let plain = hit.plain_lyrics?;
    let lines: Vec<LyricLine> = plain
        .lines()
        .filter(|l| !l.trim().is_empty())
        .enumerate()
        .map(|(i, l)| LyricLine {
            at_ms: i as u64 * 1000,
            text: l.trim().to_string(),
        })
        .collect();
    if lines.is_empty() {
        return None;
    }
    Some(LyricDoc {
        synced: false,
        lines,
        source: "lrclib-plain".into(),
    })
}

/// 用「歌手 - 歌名」拼一个用于搜歌词的查询。
pub fn guess_query(track: &Track) -> Option<SearchQuery> {
    SearchQuery::parse(&format!("{} {}", track.artist, track.title), 1).ok()
}

fn urlencode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 3);
    for b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lrclib_uses_the_playing_recordings_duration() {
        let hits = || serde_json::from_value(serde_json::json!([
            { "duration": 244.0, "syncedLyrics": "[00:01.00]vocal" },
            { "duration": 270.306667, "syncedLyrics": "[00:02.00]band" }
        ])).unwrap();

        assert!(recording_lyrics(hits(), Some(Millis(295_000))).is_none());
        let band = recording_lyrics(hits(), Some(Millis(271_000))).unwrap();
        assert_eq!(band.lines[0].text, "band");
        assert!(band.synced);
    }

    #[test]
    fn lrclib_tolerates_null_duration_rows() {
        let hits: Vec<LrclibHit> = serde_json::from_value(serde_json::json!([
            { "duration": null, "syncedLyrics": "[00:01.00]unknown" },
            { "duration": 270.3, "syncedLyrics": "[00:02.00]matched" }
        ]))
        .unwrap();
        let matched = recording_lyrics(hits, Some(Millis(270_000))).unwrap();
        assert_eq!(matched.lines[0].text, "matched");

        let hits_without_target: Vec<LrclibHit> = serde_json::from_value(serde_json::json!([
            { "duration": null, "syncedLyrics": "[00:01.00]unknown" }
        ]))
        .unwrap();
        let fallback = recording_lyrics(hits_without_target, None).unwrap();
        assert_eq!(fallback.lines[0].text, "unknown");
    }

    #[test]
    fn clean_title_strips_backslashes_and_colons_and_local_finds_sidecar() {
        assert_eq!(clean_title("C:\\dir:周杰伦:晴天"), "C dir 周杰伦 晴天");

        let dir = tempfile::tempdir().unwrap();
        let audio = dir.path().join("我的改名 [BV1xx].m4a");
        let sidecar = dir.path().join("我的改名 [BV1xx].lrc");
        let fallback = dir.path().join("周杰伦 晴天.lrc");
        std::fs::write(&audio, b"m4a").unwrap();
        std::fs::write(&sidecar, "[00:01.00]伴随歌词\n").unwrap();
        std::fs::write(&fallback, "[00:02.00]标题歌词\n").unwrap();

        let track = Track {
            key: bilimusic_model::TrackKey::from_provider("BV1xx"),
            title: "【4K】周杰伦:晴天".into(),
            artist: "周杰伦".into(),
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
        };
        let from_sidecar = from_local_in(&track, Some(&audio), dir.path()).unwrap();
        assert_eq!(from_sidecar.lines[0].text, "伴随歌词");

        let from_title = from_local_in(&track, None, dir.path()).unwrap();
        assert_eq!(from_title.lines[0].text, "标题歌词");
    }

    #[test]
    fn 解析带毫秒的_lrc() {
        let doc = parse_lrc("[00:01.10]第一行\n[00:05.500]第二行\n");
        assert_eq!(doc.lines.len(), 2);
        assert_eq!(doc.lines[0].at_ms, 1100);
        assert_eq!(doc.lines[1].at_ms, 5500);
        assert!(doc.synced);
    }

    #[test]
    fn lrc_ignores_overflowing_timestamps() {
        let doc = parse_lrc(
            "[18446744073709551615:01.00]bad minute\n\
             [307445734561825:52.00]bad sum\n\
             [00:18446744073709551615][00:02.5]kept\n",
        );
        assert_eq!(doc.lines, [LyricLine { at_ms: 2_500, text: "kept".into() }]);
    }

    #[test]
    fn 一行多个时间戳会展开() {
        let doc = parse_lrc("[00:01.00][00:09.00]副歌");
        assert_eq!(doc.lines.len(), 2);
        assert_eq!(doc.lines[1].at_ms, 9000);
    }

    #[test]
    fn 没有时间戳的行被忽略() {
        let doc = parse_lrc("这是一句没有时间轴的话\n[00:02.00]有时间的");
        assert_eq!(doc.lines.len(), 1);
    }

    #[test]
    fn 当前行随时间推进() {
        let doc = parse_lrc("[00:01.00]a\n[00:03.00]b\n[00:06.00]c");
        assert_eq!(doc.current_index(Millis(1500)), Some(0));
        assert_eq!(doc.current_index(Millis(3500)), Some(1));
        assert_eq!(doc.current_index(Millis(99_000)), Some(2));
    }

    #[test]
    fn 投稿标题能洗成歌名() {
        assert_eq!(
            clean_title("【4K修复】周杰伦 - 晴天MV 2160P修复版"),
            "周杰伦 晴天"
        );
        assert_eq!(clean_title("晴天"), "晴天");
        assert_eq!(clean_title("【纯音乐】"), "");
    }

    #[test]
    fn 歌词候选查询由粗到细() {
        let q = lyric_queries("【4K修复】周杰伦 - 晴天MV 2160P修复版");
        assert!(q[0].contains("周杰伦"));
        assert!(q.iter().any(|s| s.contains("晴天")));
    }

    #[test]
    fn 前奏期间不该显示第一句() {
        // 《晴天》实测首行在 29300ms，前奏 29 秒里不该已经显示「故事的小黃花」
        let doc = parse_lrc("[00:29.30]故事的小黃花\n[00:33.00]从出生那年就飘着");
        assert_eq!(doc.current_index(Millis(0)), None, "前奏期间不该有当前行");
        assert_eq!(doc.current_index(Millis(10_000)), None, "前奏期间不该有当前行");
        assert_eq!(doc.current_index(Millis(29_300)), Some(0), "到点才显示");
    }

    #[test]
    fn 空文档不崩溃() {
        let doc = LyricDoc::empty();
        assert_eq!(doc.current_index(Millis(1000)), None);
    }
}

#[cfg(test)]
mod clean_tests {
    use super::{clean_title, lyric_queries};

    #[test]
    fn 中文书名号也要去掉() {
        // 实测拿不到歌词的那几条标题，都带《》而且没被清理
        assert_eq!(clean_title("【杜比音效】周杰伦《晴天》4K"), "周杰伦 晴天");
        assert_eq!(clean_title("【𝐇𝐢-𝐑𝐞𝐬无损音质】｜《晴天》-周杰伦"), "晴天 周杰伦");
    }

    #[test]
    fn 候选查询覆盖整串与尾部() {
        let q = lyric_queries("【4K】周杰伦 晴天 完整版");
        assert!(q.contains(&"周杰伦 晴天".to_string()), "整串候选: {q:?}");
    }
}


#[cfg(test)]
mod real_lrc_tests {
    use super::{parse_lrc, Millis};

    /// 用 lrclib 真实返回的《晴天》逐字时间轴（44 行）核对「位置 → 该显示哪一句」。
    const QING_TIAN: &str = "[00:29.30] 故事的小黃花\n[00:32.77] 從出生那年就飄著\n[00:36.18] 童年的盪鞦韆\n[00:39.61] 隨記憶一直晃到現在\n[00:42.87] Re So So Si Do Si La\n[00:45.80] So La Si Si Si Si La Si La So\n[00:49.65] 吹著前奏望著天空\n[00:53.04] 我想起花瓣試著掉落\n[00:56.55] 為妳翹課的那一天 花落的那一天\n[01:00.57] 教室的那一間 我怎麼看不見\n[01:04.07] 消失的下雨天 我好想再淋一遍\n[01:09.84] 沒想到失去的勇氣我還留著\n[01:15.88] 好想再問一遍 妳會等待還是離開\n[01:24.87] 颳風這天 我試過握著妳手\n[01:30.48] 但偏偏 雨漸漸 大到我看妳不見\n[01:38.83] 還要多久 我才能在妳身邊\n[01:45.43] 等到放晴的那天 也許我會比較好一點\n[01:52.98] 從前從前 有個人愛妳很久\n[01:58.46] 但偏偏 風漸漸 把距離吹得好遠\n[02:06.72] 好不容易 又能再多愛一天\n[02:13.37] 但故事的最後妳好像還是說了拜拜\n[02:22.87] \n[02:34.62] 為妳翹課的那一天 花落的那一天\n[02:38.66] 教室的那一間 我怎麼看不見\n[02:42.11] 消失的下雨天 我好想再淋一遍\n[02:48.07] 沒想到失去的勇氣我還留著\n[02:54.03] 好想再問一遍 妳會等待還是離開\n[03:02.86] 颳風這天 我試過握著妳手\n[03:08.76] 但偏偏 雨漸漸 大到我看妳不見\n[03:16.71] 還要多久 我才能在妳身邊\n[03:23.49] 等到放晴的那天 也許我會比較好一點\n[03:30.93] 從前從前 有個人愛妳很久\n[03:36.92] 但偏偏 風漸漸 把距離吹得好遠\n[03:44.97] 好不容易 又能再多愛一天\n[03:51.42] 但故事的最後妳好像還是說了拜拜\n[03:58.23] 颳風這天 我試過握著妳手\n[04:01.74] 但偏偏 雨漸漸 大到我看妳不見\n[04:05.53] 還要多久 我才能在妳身邊\n[04:08.99] 等到放晴的那天 也許我會比較好一點\n[04:12.69] 從前從前 有個人愛妳很久\n[04:15.69] 但偏偏 雨漸漸 把距離吹得好遠\n[04:19.26] 好不容易 又能再多愛一天\n[04:22.76] 但故事的最後妳好像還是說了拜\n[04:25.78] ";

    #[test]
    fn 真实歌词的时间轴对得上() {
        let doc = parse_lrc(QING_TIAN);
        assert_eq!(doc.lines.len(), 44, "这首歌应该是 44 行");

        // 前奏 29.3 秒，此前不该显示任何一句
        assert_eq!(doc.current_index(Millis(0)), None);
        assert_eq!(doc.current_index(Millis(29_000)), None);

        // 到点显示第一句
        let first = doc.current_index(Millis(29_300)).expect("该有当前行");
        assert_eq!(doc.lines[first].text.trim(), "故事的小黃花");

        // 跳进主歌：60.57 秒那句
        let mid = doc.current_index(Millis(61_000)).expect("该有当前行");
        assert_eq!(doc.lines[mid].text.trim(), "教室的那一間 我怎麼看不見");

        // 再往后：69.84 秒那句
        let late = doc.current_index(Millis(70_000)).expect("该有当前行");
        assert_eq!(doc.lines[late].text.trim(), "沒想到失去的勇氣我還留著");

        // 每行时间戳必须严格递增，否则滚动会来回跳
        for w in doc.lines.windows(2) {
            assert!(w[0].at_ms < w[1].at_ms, "时间戳应递增：{} -> {}", w[0].at_ms, w[1].at_ms);
        }
    }

    #[test]
    fn 超过上限的本地歌词文件被拒绝() {
        let dir = tempfile::tempdir().unwrap();
        let oversized = dir.path().join("big.lrc");
        let content = format!("[00:01.00] {}", "a".repeat(super::MAX_LRC_BYTES as usize + 10));
        std::fs::write(&oversized, content).unwrap();
        assert!(super::read_lrc_file(&oversized).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn 命名管道本地歌词文件立即返回none不阻塞() {
        let dir = tempfile::tempdir().unwrap();
        let fifo = dir.path().join("pipe.lrc");
        let status = std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .expect("mkfifo");
        assert!(status.success());
        assert!(super::read_lrc_file(&fifo).is_none());
    }

    #[tokio::test]
    async fn 超过上限的lrclib响应被拒绝() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let payload_len = super::MAX_LRCLIB_BYTES + 128;
        let handle = std::thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            let mut req = [0u8; 1024];
            let _ = s.read(&mut req);
            let header = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {payload_len}\r\nConnection: close\r\n\r\n"
            );
            let _ = s.write_all(header.as_bytes());
        });
        let client = reqwest::Client::new();
        let url = format!("http://127.0.0.1:{port}/api/search?q=test");
        let res = super::query_lrclib(&client, &url, None).await;
        handle.join().unwrap();
        assert!(res.is_err());
    }
}
