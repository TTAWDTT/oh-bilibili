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
    let mut queries = tokio::task::JoinSet::new();
    for (priority, keyword) in lyric_queries(&track.title).into_iter().enumerate() {
        let client = http.clone();
        let url = format!("{search_url}?q={}", urlencode(&keyword));
        let candidate_track = track.clone();
        queries.spawn(async move {
            (priority, query_lrclib(&client, &url, &candidate_track).await)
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

async fn query_lrclib(
    http: &reqwest::Client,
    url: &str,
    track: &Track,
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
    Ok(select_lrclib_match(hits, track))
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
    GENERIC_TOKENS.contains(&token)
}

fn has_cjk(s: &str) -> bool {
    s.chars().any(|c| {
        matches!(
            c,
            '\u{3040}'..='\u{30FF}'
                | '\u{3400}'..='\u{4DBF}'
                | '\u{4E00}'..='\u{9FFF}'
                | '\u{AC00}'..='\u{D7AF}'
        )
    })
}

fn normalize_match_text(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut last_space = true;
    for ch in raw.chars() {
        if ch.is_alphanumeric() {
            for lc in ch.to_lowercase() {
                out.push(lc);
            }
            last_space = false;
        } else if !matches!(ch, '\'' | '’') && !last_space {
            out.push(' ');
            last_space = true;
        }
    }
    if out.ends_with(' ') {
        out.pop();
    }
    out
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

fn compact_text(norm: &str) -> String {
    norm.chars().filter(|c| !c.is_whitespace()).collect()
}

fn split_artists(raw: &str) -> Vec<String> {
    let replaced = raw
        .replace("feat.", "/")
        .replace("Feat.", "/")
        .replace("FEAT.", "/")
        .replace("ft.", "/")
        .replace("Ft.", "/")
        .replace("FT.", "/");
    let mut parts: Vec<String> = replaced
        .split(['/', '／', ',', '，', '&', '、', '×', ';', '；', '|', '｜'])
        .map(normalize_match_text)
        .filter(|s| !s.is_empty() && !is_generic_token(s))
        .collect();
    let whole = normalize_match_text(raw);
    if !whole.is_empty() && !is_generic_token(&whole) && !parts.contains(&whole) {
        parts.insert(0, whole);
    }
    parts
}

fn contains_token_sequence(haystack: &[&str], needle: &[&str]) -> bool {
    if needle.is_empty() || needle.len() > haystack.len() {
        return false;
    }
    haystack.windows(needle.len()).any(|w| w == needle)
}

fn remove_token_sequence(haystack: &[&str], needle: &[&str]) -> Option<Vec<String>> {
    if needle.is_empty() || needle.len() > haystack.len() {
        return None;
    }
    let idx = haystack.windows(needle.len()).position(|w| w == needle)?;
    let mut out = Vec::with_capacity(haystack.len() - needle.len());
    out.extend(haystack[..idx].iter().map(|s| (*s).to_string()));
    out.extend(haystack[idx + needle.len()..].iter().map(|s| (*s).to_string()));
    Some(out)
}

fn match_artist_in_track(
    hit_artist: &str,
    track_artist: &str,
    raw_title_norm: &str,
) -> Option<(ArtistTier, Vec<String>)> {
    let hit_parts = split_artists(hit_artist);
    if hit_parts.is_empty() {
        return None;
    }
    let track_artist_parts = split_artists(track_artist);
    for hp in &hit_parts {
        if track_artist_parts.iter().any(|tp| tp == hp) {
            let tokens = hp.split_whitespace().map(str::to_string).collect();
            return Some((ArtistTier::TrackArtist, tokens));
        }
    }

    let raw_tokens: Vec<&str> = raw_title_norm.split_whitespace().collect();
    let raw_compact = compact_text(raw_title_norm);
    for hp in &hit_parts {
        let hp_tokens: Vec<&str> = hp.split_whitespace().collect();
        if contains_token_sequence(&raw_tokens, &hp_tokens) {
            let meaningful = if has_cjk(hp) {
                hp.chars().filter(|c| !c.is_whitespace()).count() >= 2
            } else {
                hp.chars().filter(|c| !c.is_whitespace()).count() >= 2 && !is_generic_token(hp)
            };
            if meaningful {
                return Some((
                    ArtistTier::InTitle,
                    hp_tokens.into_iter().map(str::to_string).collect(),
                ));
            }
        }
        // Handle CJK titles written without spaces around the artist (e.g. "周杰伦晴天").
        if has_cjk(hp) {
            let hp_compact = compact_text(hp);
            if hp_compact.chars().count() >= 2 && raw_compact.contains(&hp_compact) {
                return Some((
                    ArtistTier::InTitle,
                    hp_tokens.into_iter().map(str::to_string).collect(),
                ));
            }
        }
    }
    None
}

fn title_segments(raw_title: &str) -> Vec<String> {
    let mut segs = Vec::new();
    // Collect explicit book-title segments 《...》 as strong candidates.
    let mut rest = raw_title;
    while let Some(open) = rest.find('《') {
        let after = &rest[open + '《'.len_utf8()..];
        let Some(close) = after.find('》') else { break };
        let inner = normalize_match_text(&clean_title(&after[..close]));
        if !inner.is_empty() && !is_generic_token(&inner) {
            segs.push(inner);
        }
        rest = &after[close + '》'.len_utf8()..];
    }
    for part in raw_title.split(['|', '｜', '-', '—', '/', '\\', ':', '：', '~']) {
        let cleaned = normalize_match_text(&clean_title(part));
        if !cleaned.is_empty() && !is_generic_token(&cleaned) {
            segs.push(cleaned);
        }
    }
    segs
}

fn match_title_against_track(
    hit_title: &str,
    track: &Track,
    matched_artist_tokens: &[String],
    artist_tier: ArtistTier,
) -> Option<TitleTier> {
    let hit_norm = normalize_match_text(hit_title);
    if hit_norm.is_empty() {
        return None;
    }
    let hit_compact = compact_text(&hit_norm);

    let cleaned = normalize_match_text(&clean_title(&track.title));
    let cleaned_tokens: Vec<&str> = cleaned.split_whitespace().collect();
    let cleaned_compact = compact_text(&cleaned);

    if hit_norm == cleaned || (!hit_compact.is_empty() && hit_compact == cleaned_compact) {
        return Some(TitleTier::Exact);
    }

    // Check remaining title after stripping the matched artist (e.g. "周杰伦 晴天" -> "晴天").
    let artist_refs: Vec<&str> = matched_artist_tokens.iter().map(String::as_str).collect();
    if let Some(remaining) = remove_token_sequence(&cleaned_tokens, &artist_refs) {
        let rem_norm = remaining.join(" ");
        let rem_compact = compact_text(&rem_norm);
        if !rem_norm.is_empty()
            && (rem_norm == hit_norm || (!hit_compact.is_empty() && rem_compact == hit_compact))
        {
            return Some(TitleTier::Exact);
        }
    }
    // Handle CJK title glued to artist with no separator (e.g. "周杰伦晴天").
    if !artist_refs.is_empty() {
        let artist_compact = compact_text(&artist_refs.join(" "));
        if has_cjk(&artist_compact) && artist_compact.chars().count() >= 2 {
            if let Some(rem) = cleaned_compact
                .strip_prefix(&artist_compact)
                .or_else(|| cleaned_compact.strip_suffix(&artist_compact))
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
    let track_artist_norm = normalize_match_text(&track.artist);
    if !track_artist_norm.is_empty() && hit_norm == track_artist_norm {
        return None;
    }
    let segs = title_segments(&track.title);
    if artist_tier == ArtistTier::TrackArtist
        && !is_generic_token(&hit_norm)
        && segs.iter().any(|seg| {
            seg == &hit_norm || (!hit_compact.is_empty() && compact_text(seg) == hit_compact)
        })
    {
        return Some(TitleTier::Segment);
    }

    None
}

fn score_lrclib_hit(hit: &LrclibHit, track: &Track) -> Option<MatchRank> {
    if hit.instrumental == Some(true) {
        return None;
    }
    let target_duration = track.duration.filter(|duration| duration.0 > 0);
    let duration_diff_ms = match target_duration {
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
    let raw_title_norm = normalize_raw_title_keeping_brackets(&track.title);
    let (artist_tier, artist_tokens) =
        match_artist_in_track(hit_artist, &track.artist, &raw_title_norm)?;
    let title_tier = match_title_against_track(hit_title, track, &artist_tokens, artist_tier)?;

    let has_synced = hit
        .synced_lyrics
        .as_deref()
        .is_some_and(|s| !parse_lrc(s).lines.is_empty());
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

fn select_lrclib_match(hits: Vec<LrclibHit>, track: &Track) -> Option<(MatchRank, LyricDoc)> {
    let mut best: Option<(MatchRank, LyricDoc)> = None;
    for hit in hits {
        let Some(rank) = score_lrclib_hit(&hit, track) else {
            continue;
        };
        let Some(doc) = hit_to_doc(hit) else {
            continue;
        };
        if best.as_ref().is_none_or(|(cur, _)| rank > *cur) {
            best = Some((rank, doc));
        }
    }
    best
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
