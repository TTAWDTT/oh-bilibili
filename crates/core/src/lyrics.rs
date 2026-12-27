//! 歌词：LRC 解析、lrclib 抓取、B 站字幕。
//!
//! 三级回退，任何一级失败都往下走，最后给出空文档而不是报错。

use std::borrow::Cow;
use std::collections::HashSet;
use std::sync::{Arc, OnceLock};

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
        // 前奏期间返回 None：B 站播放器此时也不显示歌词。
        // 原来这里 or(Some(0))，导致 29 秒前奏里一直挂着第一句。
        self.lines
            .partition_point(|line| line.at_ms <= position.0)
            .checked_sub(1)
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
        let mut first_stamp: Option<u64> = None;
        let mut extra_stamps: Vec<u64> = Vec::new();
        while let Some(stripped) = rest.strip_prefix('[') {
            let Some(end) = stripped.find(']') else { break };
            let tag = &stripped[..end];
            if let Some(ms) = parse_stamp(tag) {
                if first_stamp.is_none() {
                    first_stamp = Some(ms);
                } else {
                    extra_stamps.push(ms);
                }
            }
            rest = &stripped[end + 1..];
        }
        let Some(first_ms) = first_stamp else {
            continue;
        };
        let text = rest.trim().to_string();
        if extra_stamps.is_empty() {
            lines.push(LyricLine { at_ms: first_ms, text });
        } else {
            lines.push(LyricLine {
                at_ms: first_ms,
                text: text.clone(),
            });
            let (last, mid) = extra_stamps.split_last().expect("non-empty extra_stamps");
            for &ms in mid {
                lines.push(LyricLine {
                    at_ms: ms,
                    text: text.clone(),
                });
            }
            lines.push(LyricLine { at_ms: *last, text });
        }
    }
    lines.sort_by_key(|l| l.at_ms);
    LyricDoc {
        synced: !lines.is_empty(),
        lines,
        source: "lrc".into(),
    }
}

/// Zero-allocation check equivalent to `!parse_lrc(raw).lines.is_empty()`.
fn has_valid_lrc_line(raw: &str) -> bool {
    for line in raw.lines() {
        let mut rest = line.trim();
        while let Some(stripped) = rest.strip_prefix('[') {
            let Some(end) = stripped.find(']') else { break };
            if parse_stamp(&stripped[..end]).is_some() {
                return true;
            }
            rest = &stripped[end + 1..];
        }
    }
    false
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
            let mut value = 0u64;
            let mut mult = 100u64;
            for b in f.bytes() {
                if b.is_ascii_digit() {
                    value += u64::from(b - b'0') * mult;
                    mult /= 10;
                    if mult == 0 {
                        break;
                    }
                }
            }
            value
        })
        .unwrap_or(0);
    minutes
        .checked_mul(60_000)?
        .checked_add(seconds.checked_mul(1000)?)?
        .checked_add(millis)
}

#[derive(Deserialize)]
struct LrclibHit {
    #[serde(default)]
    #[serde(rename = "trackName")]
    track_name: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    #[serde(rename = "artistName")]
    artist_name: Option<String>,
    #[serde(default)]
    duration: Option<f64>,
    #[serde(default)]
    instrumental: Option<bool>,
    #[serde(default)]
    #[serde(rename = "syncedLyrics")]
    synced_lyrics: Option<String>,
    #[serde(default)]
    #[serde(rename = "plainLyrics")]
    plain_lyrics: Option<String>,
}

impl LrclibHit {
    fn title(&self) -> Option<&str> {
        self.track_name
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| self.name.as_deref().filter(|s| !s.trim().is_empty()))
    }

    fn artist(&self) -> Option<&str> {
        self.artist_name.as_deref().filter(|s| !s.trim().is_empty())
    }
}

const CLEAN_TITLE_NOISE: &[&str] = &[
    "MV", "mv", "官方版", "高清", "修复版", "完整版", "无损", "动态歌词", "歌词版", "翻唱",
    "2160P", "1080P", "720P", "4K", "8K", "Hi-Res", "HiRes", "杜比音效",
    // 帧率标记：标题里大量出现，不清掉会让同一首歌的缓存彼此对不上
    "120FPS", "60FPS", "30FPS", "fps", "FPS",
];

fn noise_table() -> &'static [Vec<&'static str>; 256] {
    static TABLE: OnceLock<Box<[Vec<&'static str>; 256]>> = OnceLock::new();
    TABLE.get_or_init(|| {
        let mut table: Box<[Vec<&'static str>; 256]> = vec![Vec::new(); 256]
            .into_boxed_slice()
            .try_into()
            .expect("256 buckets");
        for &word in CLEAN_TITLE_NOISE {
            table[word.as_bytes()[0] as usize].push(word);
        }
        table
    })
}

fn strip_brackets(raw: &str) -> Cow<'_, str> {
    if !raw.chars().any(|ch| {
        matches!(
            ch,
            '《' | '》' | '【' | '[' | '（' | '(' | '】' | ']' | '）' | ')'
        )
    }) {
        return Cow::Borrowed(raw);
    }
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
    Cow::Owned(out)
}

/// 把 B 站投稿标题洗成能拿去搜歌词的歌名。
///
/// 投稿标题里塞满了【4K修复】【Hi-Res】这类前缀和「MV」「官方版」这类后缀，
/// 直接拿去搜命中率很低。
pub fn clean_title(raw: &str) -> String {
    let stripped = strip_brackets(raw);
    let src = stripped.as_ref();
    let table = noise_table();
    let bytes = src.as_bytes();
    let mut out = String::with_capacity(src.len());
    let mut i = 0;
    let mut last_space = true;
    while i < bytes.len() {
        let rem = &src[i..];
        let bucket = &table[bytes[i] as usize];
        if !bucket.is_empty() {
            if let Some(word) = bucket.iter().copied().find(|w| rem.starts_with(w)) {
                if !last_space {
                    out.push(' ');
                    last_space = true;
                }
                i += word.len();
                continue;
            }
        }
        let ch = rem.chars().next().expect("non-empty UTF-8 slice");
        if ch.is_whitespace()
            || matches!(
                ch,
                '-' | '｜' | '|' | '/' | '\\' | ':' | '·' | '・' | '—' | '~'
            )
        {
            if !last_space {
                out.push(' ');
                last_space = true;
            }
        } else {
            out.push(ch);
            last_space = false;
        }
        i += ch.len_utf8();
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
}

/// 搜索歌词时依次尝试的候选查询。
///
/// B 站投稿标题结构千奇百怪，单次查询命中率不够，用一组由粗到细的候选去试。
pub fn lyric_queries(raw: &str) -> Vec<String> {
    lyric_queries_from_clean(&clean_title(raw))
}

fn lyric_queries_from_clean(whole: &str) -> Vec<String> {
    let mut out = Vec::new();
    if whole.is_empty() {
        return out;
    }
    out.push(whole.to_string());

    let words: Vec<&str> = whole.split_whitespace().collect();
    if words.len() > 1 {
        let push_unique = |out: &mut Vec<String>, candidate: String| {
            if !out.iter().any(|existing| existing == &candidate) {
                out.push(candidate);
            }
        };
        // 歌名和歌手通常在前面，取前两个词命中率最高。
        push_unique(&mut out, words[..2.min(words.len())].join(" "));
        // 有些标题是「歌手 - 歌名」，尾部两个词也要试。
        if words.len() > 2 {
            push_unique(&mut out, words[words.len().saturating_sub(2)..].join(" "));
        }
        // 最后退到单个词：只要有一个能命中就行。
        for w in words.iter().filter(|w| w.chars().count() >= 2).take(3) {
            if !out.iter().any(|existing| existing == *w) {
                out.push((*w).to_string());
            }
        }
    }
    out
}

const MAX_LRC_BYTES: u64 = 2 * 1024 * 1024;
const MAX_LRCLIB_BYTES: usize = 2 * 1024 * 1024;

#[cfg(unix)]
pub(crate) fn open_nonblock_read(path: &std::path::Path) -> Option<std::fs::File> {
    open_nonblock_read_with_limit(path, None)
}

#[cfg(unix)]
fn open_nonblock_read_with_limit(
    path: &std::path::Path,
    max_bytes: Option<u64>,
) -> Option<std::fs::File> {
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
        if !pre_meta.is_file() || max_bytes.is_some_and(|limit| pre_meta.len() > limit) {
            return None;
        }
    }
    std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(O_NONBLOCK)
        .open(path)
        .ok()
}

#[cfg(test)]
fn read_lrc_file(path: &std::path::Path) -> Option<LyricDoc> {
    read_lrc_file_checked(path, None)
}

fn read_lrc_file_in(path: &std::path::Path, allowed_root: &std::path::Path) -> Option<LyricDoc> {
    read_lrc_file_checked(path, Some(allowed_root))
}

fn read_lrc_file_checked(
    path: &std::path::Path,
    allowed_root: Option<&std::path::Path>,
) -> Option<LyricDoc> {
    use std::io::Read;
    let lmeta = std::fs::symlink_metadata(path).ok()?;
    if lmeta.file_type().is_symlink() || !lmeta.is_file() || lmeta.len() > MAX_LRC_BYTES {
        return None;
    }
    let open_path = if let Some(root) = allowed_root {
        let canonical_root = std::fs::canonicalize(root).ok()?;
        let canonical_path = std::fs::canonicalize(path).ok()?;
        if canonical_path == canonical_root || !canonical_path.starts_with(&canonical_root) {
            return None;
        }
        std::borrow::Cow::Owned(canonical_path)
    } else {
        std::borrow::Cow::Borrowed(path)
    };
    #[cfg(unix)]
    let file = open_nonblock_read_with_limit(open_path.as_ref(), Some(MAX_LRC_BYTES))?;
    #[cfg(not(unix))]
    let file = std::fs::File::open(open_path.as_ref()).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > MAX_LRC_BYTES {
        return None;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.dev() != lmeta.dev() || meta.ino() != lmeta.ino() {
            return None;
        }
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
    let mut checked_sidecar = None;
    if let Some(audio_path) = download_path {
        let sidecar = audio_path.with_extension("lrc");
        if sidecar != audio_path {
            if let Some(doc) = read_lrc_file_in(&sidecar, dir) {
                return Some(doc);
            }
            checked_sidecar = Some(sidecar);
        }
    }
    let base = clean_title(&track.title);
    if base.is_empty() {
        return None;
    }
    let path = dir.join(format!("{base}.lrc"));
    if path.parent() != Some(dir) || checked_sidecar.as_ref() == Some(&path) {
        return None;
    }
    read_lrc_file_in(&path, dir)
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
    let cleaned = clean_title(&track.title);
    let prepared = Arc::new(PreparedTrack::new(track, &cleaned));
    let mut queries = tokio::task::JoinSet::new();
    for (priority, keyword) in lyric_queries_from_clean(&cleaned).into_iter().enumerate() {
        let client = http.clone();
        let url = format!("{search_url}?q={}", urlencode(&keyword));
        let candidate = Arc::clone(&prepared);
        queries.spawn(async move {
            (priority, query_lrclib_prepared(&client, &url, &candidate).await)
        });
    }

    const SETTLE: std::time::Duration = std::time::Duration::from_millis(250);
    let mut best: Option<(MatchRank, usize, LyricDoc)> = None;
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
            Some(Ok((0, Ok(Some((rank, doc)))))) if rank.title_tier >= TitleTier::Exact => {
                return Ok(Some(doc));
            }
            Some(Ok((priority, Ok(Some((rank, doc)))))) => {
                let better = best.as_ref().is_none_or(|(cur_rank, cur_priority, _)| {
                    rank.cmp(cur_rank)
                        .then_with(|| cur_priority.cmp(&priority))
                        .is_gt()
                });
                if better {
                    best = Some((rank, priority, doc));
                }
                deadline.get_or_insert_with(|| tokio::time::Instant::now() + SETTLE);
            }
            Some(Ok((_, Ok(None)))) => {}
            Some(_) => failed = true,
            None => break,
        }
    }
    match best {
        Some((_, _, doc)) => Ok(Some(doc)),
        None if failed => Err(LyricFetchFailed),
        None => Ok(None),
    }
}

#[cfg(test)]
async fn query_lrclib(
    http: &reqwest::Client,
    url: &str,
    track: &Track,
) -> Result<Option<(MatchRank, LyricDoc)>, LyricFetchFailed> {
    let prepared = PreparedTrack::new(track, &clean_title(&track.title));
    query_lrclib_prepared(http, url, &prepared).await
}

async fn query_lrclib_prepared(
    http: &reqwest::Client,
    url: &str,
    prepared: &PreparedTrack,
) -> Result<Option<(MatchRank, LyricDoc)>, LyricFetchFailed> {
    let mut response = http
        .get(url)
        .header(
            "User-Agent",
            "oh-bilibili/0.1 (https://github.com/TTAWDTT/oh-bilibili)",
        )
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
    Ok(select_lrclib_match_prepared(hits, prepared))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum TitleTier {
    Segment = 1,
    Exact = 2,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum ArtistTier {
    InTitle = 1,
    TrackArtist = 2,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct MatchRank {
    title_tier: TitleTier,
    artist_tier: ArtistTier,
    synced: bool,
    /// Smaller duration difference ranks higher (quantized to milliseconds).
    duration_diff_ms: u64,
}

impl Ord for MatchRank {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.title_tier
            .cmp(&other.title_tier)
            .then_with(|| self.artist_tier.cmp(&other.artist_tier))
            .then_with(|| self.synced.cmp(&other.synced))
            .then_with(|| other.duration_diff_ms.cmp(&self.duration_diff_ms))
    }
}

impl PartialOrd for MatchRank {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

const GENERIC_TOKENS: &[&str] = &[
    "mv", "pv", "ep", "ost", "op", "ed", "bgm", "ver", "version", "cover", "live", "official",
    "audio", "video", "music", "lyrics", "lyric", "hd", "4k", "8k", "1080p", "2160p", "720p",
    "hires", "hi", "res", "fps", "120fps", "60fps", "30fps", "feat", "ft", "remix", "mix", "edit",
    "tv", "size", "full", "short", "theme", "song", "soundtrack", "翻唱", "完整版", "官方版",
    "高清", "修复版", "无损", "动态歌词", "歌词版", "纯音乐", "杜比音效",
];

fn is_generic_token(token: &str) -> bool {
    static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
    SET.get_or_init(|| GENERIC_TOKENS.iter().copied().collect())
        .contains(token)
}

fn has_cjk(s: &str) -> bool {
    !s.is_ascii()
        && s.chars().any(|c| {
            matches!(
                c,
                '\u{3040}'..='\u{30FF}'
                    | '\u{3400}'..='\u{4DBF}'
                    | '\u{4E00}'..='\u{9FFF}'
                    | '\u{AC00}'..='\u{D7AF}'
            )
        })
}

fn is_already_normalized_ascii(raw: &str) -> bool {
    if raw.is_empty() {
        return true;
    }
    let mut last_space = true;
    for b in raw.bytes() {
        if b.is_ascii_lowercase() || b.is_ascii_digit() {
            last_space = false;
        } else if b == b' ' && !last_space {
            last_space = true;
        } else {
            return false;
        }
    }
    !last_space
}

fn normalize_match_text_cow(raw: &str) -> Cow<'_, str> {
    if is_already_normalized_ascii(raw) {
        return Cow::Borrowed(raw);
    }
    let mut out = String::with_capacity(raw.len());
    let mut last_space = true;
    for ch in raw.chars() {
        if ch.is_ascii() {
            if ch.is_ascii_alphanumeric() {
                out.push(ch.to_ascii_lowercase());
                last_space = false;
            } else if ch != '\'' && !last_space {
                out.push(' ');
                last_space = true;
            }
        } else if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
            last_space = false;
        } else if ch != '’' && !last_space {
            out.push(' ');
            last_space = true;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    Cow::Owned(out)
}

fn normalize_match_text(raw: &str) -> String {
    normalize_match_text_cow(raw).into_owned()
}

fn normalize_raw_title_keeping_brackets(raw: &str) -> String {
    let mut spaced = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '《' | '》' | '【' | '】' | '[' | ']' | '（' | '）' | '(' | ')' | '-' | '｜' | '|'
            | '/' | '\\' | ':' | '：' | '·' | '・' | '—' | '~' => spaced.push(' '),
            _ => spaced.push(ch),
        }
    }
    normalize_match_text(&spaced)
}

fn compact_text_cow(norm: &str) -> Cow<'_, str> {
    if !norm.contains(char::is_whitespace) {
        return Cow::Borrowed(norm);
    }
    Cow::Owned(norm.chars().filter(|c| !c.is_whitespace()).collect())
}

fn compact_text(norm: &str) -> String {
    compact_text_cow(norm).into_owned()
}

fn match_feat_delimiter_len(rem: &str) -> usize {
    if rem.starts_with("feat.") || rem.starts_with("Feat.") || rem.starts_with("FEAT.") {
        5
    } else if rem.starts_with("ft.") || rem.starts_with("Ft.") || rem.starts_with("FT.") {
        3
    } else {
        0
    }
}

fn split_artists_cow(raw: &str) -> Vec<Cow<'_, str>> {
    let bytes = raw.as_bytes();
    let mut parts: Vec<Cow<'_, str>> = Vec::new();
    let mut start = 0;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'f' || b == b'F' {
            let skip = match_feat_delimiter_len(&raw[i..]);
            if skip > 0 {
                let norm = normalize_match_text_cow(&raw[start..i]);
                if !norm.is_empty() && !is_generic_token(&norm) {
                    parts.push(norm);
                }
                i += skip;
                start = i;
                continue;
            }
        }
        let ch = raw[i..].chars().next().expect("non-empty UTF-8 slice");
        if matches!(
            ch,
            '/' | '／' | ',' | '，' | '&' | '、' | '×' | ';' | '；' | '|' | '｜'
        ) {
            let norm = normalize_match_text_cow(&raw[start..i]);
            if !norm.is_empty() && !is_generic_token(&norm) {
                parts.push(norm);
            }
            i += ch.len_utf8();
            start = i;
        } else {
            i += ch.len_utf8();
        }
    }
    let norm = normalize_match_text_cow(&raw[start..]);
    if !norm.is_empty() && !is_generic_token(&norm) {
        parts.push(norm);
    }

    let whole = normalize_match_text_cow(raw);
    if !whole.is_empty()
        && !is_generic_token(&whole)
        && !parts.iter().any(|p| p.as_ref() == whole.as_ref())
    {
        parts.insert(0, whole);
    }
    parts
}

struct PreparedTrack {
    target_duration: Option<Millis>,
    raw_title_tokens: Vec<String>,
    raw_title_compact: String,
    track_artist_parts: HashSet<String>,
    track_artist_norm: String,
    cleaned_title_norm: String,
    cleaned_title_tokens: Vec<String>,
    cleaned_title_compact: String,
    segments: Vec<(String, String)>,
}

impl PreparedTrack {
    fn new(track: &Track, cleaned_title: &str) -> Self {
        let raw_title_norm = normalize_raw_title_keeping_brackets(&track.title);
        let raw_title_tokens = raw_title_norm
            .split_whitespace()
            .map(str::to_string)
            .collect();
        let raw_title_compact = compact_text(&raw_title_norm);
        let track_artist_parts = split_artists_cow(&track.artist)
            .into_iter()
            .map(Cow::into_owned)
            .collect();
        let track_artist_norm = normalize_match_text(&track.artist);
        let cleaned_title_norm = normalize_match_text(cleaned_title);
        let cleaned_title_tokens = cleaned_title_norm
            .split_whitespace()
            .map(str::to_string)
            .collect();
        let cleaned_title_compact = compact_text(&cleaned_title_norm);
        let segments = title_segments(&track.title);
        Self {
            target_duration: track.duration.filter(|duration| duration.0 > 0),
            raw_title_tokens,
            raw_title_compact,
            track_artist_parts,
            track_artist_norm,
            cleaned_title_norm,
            cleaned_title_tokens,
            cleaned_title_compact,
            segments,
        }
    }
}

fn contains_token_sequence(haystack: &[String], needle: &[&str]) -> bool {
    if needle.is_empty() || needle.len() > haystack.len() {
        return false;
    }
    haystack
        .windows(needle.len())
        .any(|w| w.iter().zip(needle).all(|(a, b)| a == *b))
}

fn eq_after_removing_tokens(
    haystack: &[String],
    needle: &[&str],
    hit_norm: &str,
    hit_compact: &str,
) -> bool {
    if needle.is_empty() || needle.len() > haystack.len() {
        return false;
    }
    let Some(idx) = haystack
        .windows(needle.len())
        .position(|w| w.iter().zip(needle).all(|(a, b)| a == *b))
    else {
        return false;
    };
    let mut rem = haystack[..idx]
        .iter()
        .chain(&haystack[idx + needle.len()..])
        .peekable();
    if rem.peek().is_none() {
        return false;
    }
    let mut target = hit_norm;
    let mut first = true;
    let mut norm_ok = true;
    for tok in rem.clone() {
        if !first {
            let Some(rest) = target.strip_prefix(' ') else {
                norm_ok = false;
                break;
            };
            target = rest;
        }
        first = false;
        let Some(rest) = target.strip_prefix(tok.as_str()) else {
            norm_ok = false;
            break;
        };
        target = rest;
    }
    if norm_ok && target.is_empty() {
        return true;
    }
    if hit_compact.is_empty() {
        return false;
    }
    let mut target = hit_compact;
    for tok in rem {
        let Some(rest) = target.strip_prefix(tok.as_str()) else {
            return false;
        };
        target = rest;
    }
    target.is_empty()
}

fn match_artist_in_track<'a>(
    hit_parts: &'a [Cow<'_, str>],
    prepared: &PreparedTrack,
    hp_tokens: &mut Vec<&'a str>,
) -> Option<(ArtistTier, &'a str)> {
    if hit_parts.is_empty() {
        return None;
    }
    for hp in hit_parts {
        let hp = hp.as_ref();
        if prepared.track_artist_parts.contains(hp) {
            return Some((ArtistTier::TrackArtist, hp));
        }
    }

    for hp in hit_parts {
        let hp = hp.as_ref();
        let matched = if !hp.contains(' ') {
            contains_token_sequence(&prepared.raw_title_tokens, std::slice::from_ref(&hp))
        } else {
            hp_tokens.clear();
            hp_tokens.extend(hp.split_whitespace());
            contains_token_sequence(&prepared.raw_title_tokens, hp_tokens)
        };
        if matched {
            let char_len = hp.chars().filter(|c| !c.is_whitespace()).count();
            let meaningful = if has_cjk(hp) {
                char_len >= 2
            } else {
                char_len >= 2 && !is_generic_token(hp)
            };
            if meaningful {
                return Some((ArtistTier::InTitle, hp));
            }
        }
        // Handle CJK titles written without spaces around the artist (e.g. "周杰伦晴天").
        if has_cjk(hp) {
            let hp_compact = compact_text_cow(hp);
            if hp_compact.chars().count() >= 2
                && prepared.raw_title_compact.contains(hp_compact.as_ref())
            {
                return Some((ArtistTier::InTitle, hp));
            }
        }
    }
    None
}

fn title_segments(raw_title: &str) -> Vec<(String, String)> {
    let mut segs: Vec<(String, String)> = Vec::new();
    let mut push_seg = |seg: &str| {
        let inner = normalize_match_text(&clean_title(seg));
        if !inner.is_empty() && !is_generic_token(&inner) && !segs.iter().any(|(n, _)| n == &inner)
        {
            let compact = compact_text(&inner);
            segs.push((inner, compact));
        }
    };
    // Collect explicit book-title segments 《...》 as strong candidates.
    let mut rest = raw_title;
    while let Some(open) = rest.find('《') {
        let after = &rest[open + '《'.len_utf8()..];
        let Some(close) = after.find('》') else { break };
        push_seg(&after[..close]);
        rest = &after[close + '》'.len_utf8()..];
    }
    for part in raw_title.split(['|', '｜', '-', '—', '/', '\\', ':', '：', '~']) {
        push_seg(part);
    }
    segs
}

fn match_title_against_track(
    hit_title: &str,
    prepared: &PreparedTrack,
    matched_artist: &str,
    artist_tokens: &[&str],
    artist_tier: ArtistTier,
) -> Option<TitleTier> {
    let hit_norm = normalize_match_text_cow(hit_title);
    if hit_norm.is_empty() {
        return None;
    }
    let hit_norm = hit_norm.as_ref();
    let hit_compact_cow = compact_text_cow(hit_norm);
    let hit_compact = hit_compact_cow.as_ref();

    if hit_norm == prepared.cleaned_title_norm
        || (!hit_compact.is_empty() && hit_compact == prepared.cleaned_title_compact)
    {
        return Some(TitleTier::Exact);
    }

    // Check remaining title after stripping the matched artist (e.g. "周杰伦 晴天" -> "晴天").
    if eq_after_removing_tokens(
        &prepared.cleaned_title_tokens,
        artist_tokens,
        hit_norm,
        hit_compact,
    ) {
        return Some(TitleTier::Exact);
    }
    // Handle CJK title glued to artist with no separator (e.g. "周杰伦晴天").
    if !artist_tokens.is_empty() {
        let artist_compact = compact_text_cow(matched_artist);
        let artist_compact = artist_compact.as_ref();
        if has_cjk(artist_compact) && artist_compact.chars().count() >= 2 {
            if let Some(rem) = prepared
                .cleaned_title_compact
                .strip_prefix(artist_compact)
                .or_else(|| prepared.cleaned_title_compact.strip_suffix(artist_compact))
            {
                if !rem.is_empty() && rem == hit_compact {
                    return Some(TitleTier::Exact);
                }
            }
        }
    }

    // Allow exact segment / book-title matches (e.g. "《绝区零》挽昼EP | Triple Threat")
    // when the artist is strongly verified against `track.artist` or appears as a separate
    // non-identical segment in the title. Never accept the artist name itself as a segment title.
    if !prepared.track_artist_norm.is_empty() && hit_norm == prepared.track_artist_norm {
        return None;
    }
    if artist_tier == ArtistTier::TrackArtist
        && !is_generic_token(hit_norm)
        && prepared
            .segments
            .iter()
            .any(|(seg_norm, seg_compact)| {
                seg_norm == hit_norm || (!hit_compact.is_empty() && seg_compact == hit_compact)
            })
    {
        return Some(TitleTier::Segment);
    }

    None
}

fn score_lrclib_hit(hit: &LrclibHit, prepared: &PreparedTrack) -> Option<MatchRank> {
    if hit.instrumental == Some(true) {
        return None;
    }
    let duration_diff_ms = match prepared.target_duration {
        Some(target) => {
            let hit_secs = hit.duration?;
            let diff = (hit_secs - target.as_secs()).abs();
            if !diff.is_finite() || diff > 2.0 {
                return None;
            }
            (diff * 1000.0).round() as u64
        }
        None => 0,
    };

    let hit_title = hit.title()?;
    let hit_artist = hit.artist()?;
    let hit_parts = split_artists_cow(hit_artist);
    let mut local_tokens = Vec::new();
    let (artist_tier, matched_artist) =
        match_artist_in_track(&hit_parts, prepared, &mut local_tokens)?;
    let title_tier = if !matched_artist.contains(' ') {
        match_title_against_track(
            hit_title,
            prepared,
            matched_artist,
            std::slice::from_ref(&matched_artist),
            artist_tier,
        )?
    } else {
        local_tokens.clear();
        local_tokens.extend(matched_artist.split_whitespace());
        match_title_against_track(
            hit_title,
            prepared,
            matched_artist,
            &local_tokens,
            artist_tier,
        )?
    };

    let has_synced = hit
        .synced_lyrics
        .as_deref()
        .is_some_and(has_valid_lrc_line);
    let has_plain = hit
        .plain_lyrics
        .as_deref()
        .is_some_and(|s| s.lines().any(|l| !l.trim().is_empty()));
    if !has_synced && !has_plain {
        return None;
    }

    Some(MatchRank {
        title_tier,
        artist_tier,
        synced: has_synced,
        duration_diff_ms,
    })
}

fn select_lrclib_match_prepared(
    hits: Vec<LrclibHit>,
    prepared: &PreparedTrack,
) -> Option<(MatchRank, LyricDoc)> {
    let mut best: Option<(MatchRank, LyricDoc)> = None;
    for hit in hits {
        let Some(rank) = score_lrclib_hit(&hit, prepared) else {
            continue;
        };
        if !best.as_ref().is_none_or(|(cur, _)| rank > *cur) {
            continue;
        }
        let Some(doc) = hit_to_doc(hit) else {
            continue;
        };
        best = Some((rank, doc));
    }
    best
}

#[cfg(test)]
fn select_lrclib_match(hits: Vec<LrclibHit>, track: &Track) -> Option<(MatchRank, LyricDoc)> {
    let prepared = PreparedTrack::new(track, &clean_title(&track.title));
    select_lrclib_match_prepared(hits, &prepared)
}

#[cfg(test)]
fn recording_lyrics(hits: Vec<LrclibHit>, track: &Track) -> Option<LyricDoc> {
    select_lrclib_match(hits, track).map(|(_, doc)| doc)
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
        .filter_map(|l| {
            let trimmed = l.trim();
            (!trimmed.is_empty()).then_some(trimmed)
        })
        .enumerate()
        .map(|(i, text)| LyricLine {
            at_ms: i as u64 * 1000,
            text: text.to_string(),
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
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(s.len() * 3);
    for &b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => {
                out.push('%');
                out.push(HEX[(b >> 4) as usize] as char);
                out.push(HEX[(b & 0x0f) as usize] as char);
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_track(title: &str, artist: &str, duration_ms: Option<u64>) -> Track {
        Track {
            key: bilimusic_model::TrackKey::from_provider("BVTEST"),
            title: title.into(),
            artist: artist.into(),
            duration: duration_ms.map(Millis),
            cover: None,
            accent: None,
            views: None,
            danmaku: None,
            up_avatar: None,
            up_mid: None,
            tname: None,
            typeid: None,
            pages: None,
        }
    }

    #[test]
    fn lrclib_uses_the_playing_recordings_duration() {
        let hits = || {
            serde_json::from_value(serde_json::json!([
                { "trackName": "晴天", "artistName": "周杰伦", "duration": 244.0, "syncedLyrics": "[00:01.00]vocal" },
                { "trackName": "晴天", "artistName": "周杰伦", "duration": 270.306667, "syncedLyrics": "[00:02.00]band" }
            ]))
            .unwrap()
        };

        assert!(recording_lyrics(hits(), &sample_track("晴天", "周杰伦", Some(295_000))).is_none());
        let band = recording_lyrics(hits(), &sample_track("晴天", "周杰伦", Some(271_000))).unwrap();
        assert_eq!(band.lines[0].text, "band");
        assert!(band.synced);
    }

    #[test]
    fn lrclib_tolerates_null_duration_rows() {
        let hits: Vec<LrclibHit> = serde_json::from_value(serde_json::json!([
            { "trackName": "晴天", "artistName": "周杰伦", "duration": null, "syncedLyrics": "[00:01.00]unknown" },
            { "trackName": "晴天", "artistName": "周杰伦", "duration": 270.3, "syncedLyrics": "[00:02.00]matched" }
        ]))
        .unwrap();
        let matched =
            recording_lyrics(hits, &sample_track("晴天", "周杰伦", Some(270_000))).unwrap();
        assert_eq!(matched.lines[0].text, "matched");

        let hits_without_target: Vec<LrclibHit> = serde_json::from_value(serde_json::json!([
            { "trackName": "晴天", "artistName": "周杰伦", "duration": null, "syncedLyrics": "[00:01.00]unknown" }
        ]))
        .unwrap();
        let fallback =
            recording_lyrics(hits_without_target, &sample_track("晴天", "周杰伦", None)).unwrap();
        assert_eq!(fallback.lines[0].text, "unknown");
    }

    #[test]
    fn lrclib_rejects_unrelated_english_subtitle_and_artist_or_duration_mismatches() {
        let drill_hit = serde_json::json!([
            {
                "trackName": "Triple Threat",
                "artistName": "M1onTheBeat / Ghosty / Likkledotz",
                "duration": 200.0,
                "syncedLyrics": "[00:01.00]She ask me why am I stressin', I'm tryna get some of my opps addresses"
            }
        ]);
        let hits = || serde_json::from_value::<Vec<LrclibHit>>(drill_hit.clone()).unwrap();

        // 实测 QA 案例：游戏 EP 多语种标题，绝不能命中只共享英文副标题的英国 drill rap。
        assert!(recording_lyrics(
            hits(),
            &sample_track("《绝区零》挽昼EP | Triple Threat", "绝区零", Some(200_000))
        )
        .is_none());
        // 分集标题已被替换为 "Triple Threat"，但歌手仍是 "绝区零"。
        assert!(recording_lyrics(
            hits(),
            &sample_track("Triple Threat", "绝区零", Some(200_000))
        )
        .is_none());
        // 总时长 801s 也拒绝。
        assert!(recording_lyrics(
            hits(),
            &sample_track("《绝区零》挽昼EP | Triple Threat", "绝区零", Some(801_000))
        )
        .is_none());
        // 缺少歌手或标题元数据的一律拒绝。
        let missing_meta: Vec<LrclibHit> = serde_json::from_value(serde_json::json!([
            { "duration": 200.0, "syncedLyrics": "[00:01.00]mystery" },
            { "trackName": "Triple Threat", "duration": 200.0, "syncedLyrics": "[00:01.00]no artist" },
            { "artistName": "绝区零", "duration": 200.0, "syncedLyrics": "[00:01.00]no title" }
        ]))
        .unwrap();
        assert!(recording_lyrics(
            missing_meta,
            &sample_track("《绝区零》挽昼EP | Triple Threat", "绝区零", Some(200_000))
        )
        .is_none());

        // 同歌名但歌手不匹配必须拒绝。
        let wrong_artist: Vec<LrclibHit> = serde_json::from_value(serde_json::json!([
            { "trackName": "晴天", "artistName": "别的歌手", "duration": 269.0, "syncedLyrics": "[00:01.00]wrong" }
        ]))
        .unwrap();
        assert!(recording_lyrics(
            wrong_artist,
            &sample_track("晴天", "周杰伦", Some(269_000))
        )
        .is_none());

        // 同歌手但副标题/歌名不一致（多出 Demo/不同歌）必须拒绝。
        let wrong_subtitle = || -> Vec<LrclibHit> {
            serde_json::from_value(serde_json::json!([
                { "trackName": "晴天 (Demo Version)", "artistName": "周杰伦", "duration": 269.0, "syncedLyrics": "[00:01.00]demo" },
                { "trackName": "晴天娃娃", "artistName": "周杰伦", "duration": 269.0, "syncedLyrics": "[00:01.00]doll" },
                { "trackName": "绝区零", "artistName": "绝区零", "duration": 200.0, "syncedLyrics": "[00:01.00]game-name" }
            ]))
            .unwrap()
        };
        assert!(recording_lyrics(
            wrong_subtitle(),
            &sample_track("周杰伦 - 晴天", "周杰伦", Some(269_000))
        )
        .is_none());
        assert!(recording_lyrics(
            wrong_subtitle(),
            &sample_track("《绝区零》挽昼EP | Triple Threat", "绝区零", Some(200_000))
        )
        .is_none());

        // 纯音乐条目即便同名同歌手也不应返回。
        let instrumental: Vec<LrclibHit> = serde_json::from_value(serde_json::json!([
            { "trackName": "晴天", "artistName": "周杰伦", "duration": 269.0, "instrumental": true, "syncedLyrics": "[00:01.00]fake" }
        ]))
        .unwrap();
        assert!(recording_lyrics(
            instrumental,
            &sample_track("晴天", "周杰伦", Some(269_000))
        )
        .is_none());
    }

    #[test]
    fn lrclib_matches_legitimate_zh_and_cover_and_ep_titles_and_ranks_best_hit() {
        let qingtian_hits = || -> Vec<LrclibHit> {
            serde_json::from_value(serde_json::json!([
                { "trackName": "晴天", "artistName": "无关歌手", "duration": 269.0, "syncedLyrics": "[00:01.00]wrong" },
                { "trackName": "晴天", "artistName": "周杰伦", "duration": 269.6, "plainLyrics": "plain" },
                { "trackName": "晴天", "artistName": "周杰伦", "duration": 269.8, "syncedLyrics": "[00:29.30]故事的小黃花" }
            ]))
            .unwrap()
        };

        // 歌手 - 歌名 / 歌名 - 歌手 / UP 主搬运 / 翻唱注明原唱均能命中正确歌词。
        for (title, artist) in [
            ("周杰伦 - 晴天", "周杰伦"),
            ("晴天 - 周杰伦", "4K音乐修复"),
            ("【4K修复】周杰伦《晴天》MV 2160P修复版", "老歌收藏馆"),
            ("晴天 (cover 周杰伦)", "小王同学"),
            ("【翻唱】周杰伦 - 晴天", "小王同学"),
            ("周杰伦晴天", "音乐频道"),
        ] {
            let doc = recording_lyrics(qingtian_hits(), &sample_track(title, artist, Some(269_500)))
                .unwrap_or_else(|| panic!("应命中合法标题: {title} / {artist}"));
            assert!(doc.synced, "{title}");
            assert_eq!(doc.lines[0].text, "故事的小黃花", "{title}");
        }

        // 游戏 EP 若歌手与分曲名确实一致，则允许片段匹配。
        let official_ep: Vec<LrclibHit> = serde_json::from_value(serde_json::json!([
            { "trackName": "Triple Threat", "artistName": "M1onTheBeat / Ghosty / Likkledotz", "duration": 200.0, "syncedLyrics": "[00:01.00]wrong" },
            { "trackName": "Triple Threat", "artistName": "绝区零", "duration": 200.2, "syncedLyrics": "[00:01.00]official" }
        ]))
        .unwrap();
        let matched_ep = recording_lyrics(
            official_ep,
            &sample_track("《绝区零》挽昼EP | Triple Threat", "绝区零", Some(200_000)),
        )
        .unwrap();
        assert_eq!(matched_ep.lines[0].text, "official");

        // 合作曲目命中其中一位原唱。
        let collab: Vec<LrclibHit> = serde_json::from_value(serde_json::json!([
            { "trackName": "千里之外", "artistName": "周杰伦 / 费玉清", "duration": 256.0, "syncedLyrics": "[00:01.00]屋檐如悬崖" }
        ]))
        .unwrap();
        let matched_collab =
            recording_lyrics(collab, &sample_track("千里之外 - 周杰伦", "音乐搬运", Some(256_000)))
                .unwrap();
        assert_eq!(matched_collab.lines[0].text, "屋檐如悬崖");

        // 无原唱信息且 uploader 不匹配的翻唱标题宁可返回 None，也不错配。
        assert!(recording_lyrics(
            qingtian_hits(),
            &sample_track("《晴天》- 翻唱版", "小王同学", Some(269_500))
        )
        .is_none());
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

        let track = super::Track {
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
    fn from_local_in_rejects_outside_sidecars_and_symlinks() {
        let root = tempfile::tempdir().unwrap();
        let dl_dir = root.path().join("downloads");
        let outside_dir = root.path().join("outside");
        std::fs::create_dir_all(&dl_dir).unwrap();
        std::fs::create_dir_all(&outside_dir).unwrap();

        let outside_audio = outside_dir.join("secret.m4a");
        let outside_lrc = outside_dir.join("secret.lrc");
        std::fs::write(&outside_audio, b"m4a").unwrap();
        std::fs::write(&outside_lrc, "[00:01.00]外部歌词\n").unwrap();

        let track = sample_track("不存在标题", "歌手", None);
        assert!(
            from_local_in(&track, Some(&outside_audio), &dl_dir).is_none(),
            "下载目录之外的伴随 .lrc 必须被拒绝"
        );

        #[cfg(unix)]
        {
            let inside_real_lrc = dl_dir.join("real.lrc");
            std::fs::write(&inside_real_lrc, "[00:01.00]内部真歌词\n").unwrap();

            // 1. 指向目录外部的伴随 .lrc 符号链接
            let audio_ext = dl_dir.join("ext.m4a");
            let link_ext = dl_dir.join("ext.lrc");
            std::fs::write(&audio_ext, b"m4a").unwrap();
            std::os::unix::fs::symlink(&outside_lrc, &link_ext).unwrap();
            assert!(from_local_in(&track, Some(&audio_ext), &dl_dir).is_none());

            // 2. 指向目录内部的伴随 .lrc 符号链接同样拒绝
            let audio_int = dl_dir.join("int.m4a");
            let link_int = dl_dir.join("int.lrc");
            std::fs::write(&audio_int, b"m4a").unwrap();
            std::os::unix::fs::symlink(&inside_real_lrc, &link_int).unwrap();
            assert!(from_local_in(&track, Some(&audio_int), &dl_dir).is_none());

            // 3. 标题回退 {clean_title}.lrc 为符号链接时拒绝
            let title_link = dl_dir.join("不存在标题.lrc");
            std::os::unix::fs::symlink(&outside_lrc, &title_link).unwrap();
            assert!(from_local_in(&track, None, &dl_dir).is_none());

            // 4. 通过符号链接子目录越界到外部目录时拒绝
            let sub_link = dl_dir.join("escape_dir");
            std::os::unix::fs::symlink(&outside_dir, &sub_link).unwrap();
            let escaped_audio = sub_link.join("secret.m4a");
            assert!(from_local_in(&track, Some(&escaped_audio), &dl_dir).is_none());
        }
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
        assert_eq!(clean_title("M【x】V"), "");
        assert_eq!(clean_title("动态歌词版"), "版");
        assert_eq!(clean_title("120FPS 晴天 Hi-Res"), "晴天");
    }

    #[test]
    fn has_valid_lrc_line_matches_parse_lrc() {
        for sample in [
            "",
            "没有时间轴",
            "[ar:周杰伦]\n[ti:晴天]\n",
            "[18446744073709551615:01.00]overflow",
            "[00:01.5]ok",
            "[ar:x][00:02.00]",
            "[00:01.00]第一行\n[00:02.00]第二行",
        ] {
            assert_eq!(
                has_valid_lrc_line(sample),
                !parse_lrc(sample).lines.is_empty(),
                "sample={sample:?}"
            );
        }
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
        let track = super::Track {
            key: bilimusic_model::TrackKey::from_provider("BVTEST"),
            title: "test".into(),
            artist: "artist".into(),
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
        let res = super::query_lrclib(&client, &url, &track).await;
        handle.join().unwrap();
        assert!(res.is_err());
    }
}
