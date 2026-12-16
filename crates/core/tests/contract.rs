//! 契约漂移防线。
//!
//! Rust 侧改了字段名而 TS 没跟上，编译器和类型检查都不会报错，只会在运行时静默变成
//! undefined。这个测试把两边双向钉在一起：Rust 序列化出来的顶层键集与 TS 声明的键集完全一致。

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;

use bilimusic_bili::comments::CommentMedal;
use bilimusic_bili::PageRef;
use bilimusic_core::dash_bridge::QualityOption;
use bilimusic_core::lyrics::{LyricDoc, LyricLine};
use bilimusic_core::season_follow::{
    SeasonFollowDetail, SeasonFollowOpen, SeasonFollowRefresh, SeasonFollowSummary,
    SeasonNextEpisode,
};
use bilimusic_core::state::{Fault, LoadToken, PlayerState, Prepared};
use bilimusic_core::wire::{
    AppEvent, AuthSnapshot, AuthUser, Comment, CommentPage, DownloadView, Followed, PlayMode,
    PlayerSnapshot, PopularItemView, PopularPage, PreciousItemView, PreciousView, QueueView,
    SeasonEpisodeView, SeasonView, StaffView, VideoMetaView, WatchPart, WatchProgress, WatchStats,
    WatchView, WireError,
};
use bilimusic_model::{Millis, Quality, Track, TrackKey};

fn contract() -> String {
    let path = Path::new("../../apps/desktop/src/shared/lib/contract.ts");
    std::fs::read_to_string(path).expect("读不到 contract.ts，测试要在 workspace 根跑")
}

/// 剥离 `{ ... }` 对象字面量里的注释与嵌套花括号，返回仅含顶层成员文本以及闭合位置偏移。
fn extract_object_body(rest_after_open_brace: &str, label: &str) -> (String, usize) {
    let mut depth = 1usize;
    let mut top_level = String::new();
    let mut chars = rest_after_open_brace.char_indices().peekable();
    let mut in_block_comment = false;
    let mut in_line_comment = false;
    let mut quote: Option<char> = None;

    while let Some((idx, ch)) = chars.next() {
        if in_line_comment {
            if ch == '\n' {
                in_line_comment = false;
                if depth == 1 {
                    top_level.push('\n');
                }
            }
            continue;
        }
        if in_block_comment {
            if ch == '*' && chars.peek().is_some_and(|(_, next)| *next == '/') {
                chars.next();
                in_block_comment = false;
            }
            continue;
        }
        if let Some(q) = quote {
            if ch == '\\' {
                if depth == 1 {
                    top_level.push(ch);
                }
                if let Some((_, escaped)) = chars.next() {
                    if depth == 1 {
                        top_level.push(escaped);
                    }
                }
                continue;
            }
            if ch == q {
                quote = None;
            }
            if depth == 1 {
                top_level.push(ch);
            }
            continue;
        }
        if ch == '/' && chars.peek().is_some_and(|(_, next)| *next == '/') {
            chars.next();
            in_line_comment = true;
            continue;
        }
        if ch == '/' && chars.peek().is_some_and(|(_, next)| *next == '*') {
            chars.next();
            in_block_comment = true;
            continue;
        }
        if ch == '\'' || ch == '"' {
            quote = Some(ch);
            if depth == 1 {
                top_level.push(ch);
            }
            continue;
        }
        match ch {
            '{' => depth += 1,
            '}' => {
                depth -= 1;
                if depth == 0 {
                    return (top_level, idx + ch.len_utf8());
                }
            }
            _ if depth == 1 => top_level.push(ch),
            _ => {}
        }
    }
    panic!("contract.ts 里 {label} 的对象类型声明没有闭合");
}

fn parse_top_level_fields(top_level: &str) -> BTreeSet<String> {
    let mut fields = BTreeSet::new();
    for segment in top_level.split(['\n', ';', ',']) {
        let trimmed = segment.trim();
        let Some((left, _)) = trimmed.split_once(':') else {
            continue;
        };
        let name = left.trim().trim_end_matches('?').trim();
        if !name.is_empty()
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_')
            && name.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        {
            fields.insert(name.to_string());
        }
    }
    fields
}

/// 抽出 `export type TypeName = { ... }` 的顶层字段名。
fn ts_fields(ts: &str, type_name: &str) -> BTreeSet<String> {
    let anchor = format!("export type {type_name} = {{");
    let start = ts
        .find(&anchor)
        .unwrap_or_else(|| panic!("contract.ts 里找不到 {type_name}"));
    let (body, _) = extract_object_body(&ts[start + anchor.len()..], type_name);
    parse_top_level_fields(&body)
}

/// 解析 `export type AppEvent = ...` 联合里的每个对象分支：`tag -> 顶层字段名集合`。
fn ts_app_event_variants(ts: &str) -> BTreeMap<String, BTreeSet<String>> {
    let anchor = "export type AppEvent =";
    let start = ts
        .find(anchor)
        .expect("contract.ts 里找不到 export type AppEvent =");
    let after = &ts[start + anchor.len()..];
    let section = after
        .find("\nexport ")
        .map(|end| &after[..end])
        .unwrap_or(after);

    let mut out = BTreeMap::new();
    let mut cursor = 0usize;
    while let Some(rel) = section[cursor..].find('{') {
        let open_after = cursor + rel + 1;
        let (body, consumed) = extract_object_body(&section[open_after..], "AppEvent 分支");
        cursor = open_after + consumed;

        let fields = parse_top_level_fields(&body);
        let tag = body
            .split(['\n', ';', ','])
            .find_map(|segment| {
                let (left, right) = segment.trim().split_once(':')?;
                if left.trim() != "type" {
                    return None;
                }
                let val = right.trim();
                val.strip_prefix('\'')
                    .and_then(|s| s.strip_suffix('\''))
                    .or_else(|| val.strip_prefix('"').and_then(|s| s.strip_suffix('"')))
                    .map(str::to_owned)
            })
            .unwrap_or_else(|| panic!("AppEvent 分支缺少字面量 type 标签：{body:?}"));
        assert!(
            out.insert(tag.clone(), fields).is_none(),
            "contract.ts 的 AppEvent 重复声明了分支 `{tag}`"
        );
    }
    out
}

fn assert_exact_fields<T: serde::Serialize>(ts: &str, ts_name: &str, sample: &T) {
    let value = serde_json::to_value(sample).expect("可序列化");
    let rust_keys: BTreeSet<String> = value
        .as_object()
        .unwrap_or_else(|| panic!("{ts_name} 序列化结果必须是对象"))
        .keys()
        .cloned()
        .collect();
    let ts_keys = ts_fields(ts, ts_name);
    let missing: Vec<&String> = rust_keys.difference(&ts_keys).collect();
    let extra: Vec<&String> = ts_keys.difference(&rust_keys).collect();
    assert!(
        missing.is_empty(),
        "{ts_name}: Rust 发这些键但 TS 没声明：{missing:?}"
    );
    assert!(
        extra.is_empty(),
        "{ts_name}: TS 声明这些键但 Rust 从不发：{extra:?}"
    );
}

fn sample_track() -> Track {
    Track {
        key: TrackKey::from_provider("BV1xx411c7mD"),
        title: "晴天".into(),
        artist: "周杰伦".into(),
        duration: Some(Millis(269_000)),
        cover: Some("https://example.com/c.jpg".into()),
        accent: None,
        views: Some(1000),
        danmaku: Some(10),
        up_avatar: Some("https://i0.hdslb.com/x.jpg".into()),
        up_mid: Some(1234),
        tname: Some("音乐".into()),
        typeid: Some(3),
        pages: Some(8),
    }
}

fn sample_page_ref() -> PageRef {
    PageRef {
        no: 1,
        cid: 1001,
        title: "正片".into(),
        duration_ms: 269_000,
    }
}

fn sample_watch_part() -> WatchPart {
    WatchPart {
        page: 1,
        position_ms: 12_000,
        duration_ms: Some(269_000),
        finished: false,
    }
}

fn sample_season_episode() -> SeasonEpisodeView {
    SeasonEpisodeView {
        published_at: Some(1_700_000_000),
        key: "BV1xx411c7mD".into(),
        title: "第一集".into(),
        cover: Some("https://example.com/c.jpg".into()),
        duration_ms: 269_000,
        views: Some(1000),
        current: true,
    }
}

fn sample_season() -> SeasonView {
    SeasonView {
        work_count: Some(12),
        id: 42,
        title: "合集".into(),
        episodes: vec![sample_season_episode()],
    }
}

fn sample_quality() -> QualityOption {
    QualityOption {
        id: 80,
        label: "1080P".into(),
        width: 1920,
        height: 1080,
        bandwidth: 4_000_000,
    }
}

fn sample_staff() -> StaffView {
    StaffView {
        mid: Some(1234),
        name: "作者".into(),
        face: Some("https://example.com/a.jpg".into()),
        title: "词曲".into(),
    }
}

fn sample_auth_user() -> AuthUser {
    AuthUser {
        mid: 1234,
        uname: "测试用户".into(),
        avatar: Some("https://example.com/a.jpg".into()),
        level: 6,
        coins: 42.0,
    }
}

fn sample_auth() -> AuthSnapshot {
    AuthSnapshot {
        logged_in: true,
        user: Some(sample_auth_user()),
    }
}

fn sample_snapshot() -> PlayerSnapshot {
    PlayerSnapshot {
        page: Some(sample_page_ref()),
        mode: PlayMode::Listen,
        phase: "playing".into(),
        track: Some(sample_track()),
        local: false,
        position_ms: 1000,
        duration_ms: 269_000,
        volume: 0.7,
        speed: 1.0,
        normalize: false,
        voice: false,
        repeat: "off".into(),
        shuffle: false,
        quality_kbps: Some(192),
        sleep: None,
    }
}

fn sample_download() -> DownloadView {
    DownloadView {
        key: "BV1".into(),
        title: "晴天".into(),
        cover: None,
        state: "done".into(),
        progress: 1.0,
        path: Some("/tmp/晴天.m4a".into()),
        error: None,
    }
}

#[test]
fn 核心视图字段两边双向完全一致() {
    let ts = contract();
    assert_exact_fields(&ts, "Track", &sample_track());
    assert_exact_fields(&ts, "PlayerSnapshot", &sample_snapshot());
    assert_exact_fields(
        &ts,
        "QueueView",
        &QueueView {
            items: vec![sample_track()],
            index: Some(0),
        },
    );
    assert_exact_fields(&ts, "DownloadView", &sample_download());
    assert_exact_fields(&ts, "PageRef", &sample_page_ref());
    assert_exact_fields(&ts, "WatchPart", &sample_watch_part());
    assert_exact_fields(&ts, "WatchStats", &WatchStats::default());
    assert_exact_fields(&ts, "WatchStaff", &sample_staff());
    assert_exact_fields(&ts, "SeasonEpisodeView", &sample_season_episode());
    assert_exact_fields(&ts, "SeasonView", &sample_season());
    assert_exact_fields(&ts, "QualityOption", &sample_quality());
    assert_exact_fields(
        &ts,
        "WatchView",
        &WatchView {
            key: "BV1xx411c7mD".into(),
            desc: "简介".into(),
            owner: "周杰伦".into(),
            owner_mid: Some(1234),
            owner_avatar: Some("https://example.com/a.jpg".into()),
            stats: WatchStats::default(),
            pubdate: 1_700_000_000,
            tname: Some("音乐".into()),
            pages: vec![sample_page_ref()],
            current_page: 1,
            page_progress: vec![sample_watch_part()],
            resume_ms: 0,
            season: Some(sample_season()),
            staff: vec![sample_staff()],
            manifest_url: "http://127.0.0.1:9999/manifest.mpd".into(),
            has_backup: false,
            on_backup: false,
            duration_ms: 269_000,
            qualities: vec![sample_quality()],
            audio_quality: Some(192),
        },
    );
    assert_exact_fields(
        &ts,
        "VideoMeta",
        &VideoMetaView {
            desc: "简介".into(),
            pubdate: 1_700_000_000,
            views: 1000,
            danmaku: 10,
            replies: 5,
            favorites: 20,
            coins: 3,
            shares: 1,
            likes: 50,
            current_page: 1,
            pages: vec![sample_page_ref()],
        },
    );
    assert_exact_fields(&ts, "AuthUser", &sample_auth_user());
    assert_exact_fields(&ts, "AuthSnapshot", &sample_auth());
    assert_exact_fields(
        &ts,
        "PopularItemView",
        &PopularItemView {
            track: sample_track(),
            note: "百万播放".into(),
        },
    );
    assert_exact_fields(
        &ts,
        "PopularPage",
        &PopularPage {
            items: vec![PopularItemView {
                track: sample_track(),
                note: "百万播放".into(),
            }],
            no_more: false,
        },
    );
    assert_exact_fields(
        &ts,
        "PreciousItemView",
        &PreciousItemView {
            track: sample_track(),
            note: "推荐语".into(),
        },
    );
    assert_exact_fields(
        &ts,
        "PreciousView",
        &PreciousView {
            title: "入站必刷".into(),
            explain: "官方文案".into(),
            items: vec![PreciousItemView {
                track: sample_track(),
                note: "推荐语".into(),
            }],
        },
    );
    assert_exact_fields(
        &ts,
        "Followed",
        &Followed {
            mid: 1234,
            name: "UP主".into(),
            face: Some("https://example.com/a.jpg".into()),
            sign: "简介".into(),
            official: Some(0),
            vip: true,
            mutual: false,
            special: false,
        },
    );
    let medal = CommentMedal {
        name: "粉丝".into(),
        level: 10,
        color: 0xff112233,
        color_end: 0xff112233,
        color_border: 0xff112233,
        color_name: 0xffffffff,
        color_level: 0xff112233,
        level_bg: 0xffffffff,
    };
    assert_exact_fields(&ts, "CommentMedal", &medal);
    let comment = Comment {
        id: "1".into(),
        root: 1,
        parent: 0,
        dialog: 0,
        mid: 1234,
        author: "听众".into(),
        avatar: Some("https://example.com/a.jpg".into()),
        text: "好听".into(),
        emotes: vec![("[doge]".into(), "https://example.com/e.png".into())],
        mentions: vec![("作者".into(), 1234)],
        pictures: vec!["https://example.com/p.jpg".into()],
        level: 6,
        vip: true,
        likes: 9,
        at: 1_700_000_000,
        replies: vec![],
        reply_count: 0,
        pinned: false,
        up_liked: false,
        liked: false,
        disliked: false,
        medal: Some(medal),
        location: Some("IP属地：上海".into()),
    };
    assert_exact_fields(&ts, "Comment", &comment);
    assert_exact_fields(
        &ts,
        "CommentPage",
        &CommentPage {
            total: 1,
            page: 1,
            next: None,
            items: vec![comment],
            has_more: false,
        },
    );
    assert_exact_fields(
        &ts,
        "WatchProgress",
        &WatchProgress {
            last_page: Some(1),
            parts: vec![sample_watch_part()],
        },
    );
    let next_ep = SeasonNextEpisode {
        key: "BV1xx411c7mD".into(),
        title: "第一集".into(),
        cover: Some("https://example.com/c.jpg".into()),
        duration_ms: 269_000,
        resume_ms: Some(12_000),
    };
    assert_exact_fields(&ts, "SeasonNextEpisode", &next_ep);
    let summary = SeasonFollowSummary {
        id: 42,
        title: "合集".into(),
        cover: Some("https://example.com/c.jpg".into()),
        owner: "作者".into(),
        work_count: Some(12),
        episode_count: 1,
        watched_count: 0,
        new_count: 1,
        next: Some(next_ep),
    };
    assert_exact_fields(&ts, "SeasonFollowSummary", &summary);
    let detail = SeasonFollowDetail {
        season: sample_season(),
        owner: "作者".into(),
        anchor_key: "BV1xx411c7mD".into(),
        new_count: 1,
        new_keys: vec!["BV1xx411c7mD".into()],
        next_key: Some("BV1xx411c7mD".into()),
        added_at: 1_700_000_000,
        checked_at: 1_700_000_100,
    };
    assert_exact_fields(&ts, "SeasonFollowDetail", &detail);
    assert_exact_fields(
        &ts,
        "SeasonFollowRefresh",
        &SeasonFollowRefresh {
            items: vec![summary],
            failed: vec![],
        },
    );
    assert_exact_fields(
        &ts,
        "SeasonFollowOpen",
        &SeasonFollowOpen {
            detail,
            refreshed: true,
        },
    );
    let lyric_line = LyricLine {
        at_ms: 1_000,
        text: "故事的小黄花".into(),
    };
    assert_exact_fields(&ts, "LyricLine", &lyric_line);
    assert_exact_fields(
        &ts,
        "LyricDoc",
        &LyricDoc {
            lines: vec![lyric_line],
            synced: true,
            source: "lrc".into(),
        },
    );
}

#[test]
fn 播放器相位与_ts_联合类型完全一致() {
    let ts = contract();
    let anchor = "export type PlayerPhase =";
    let start = ts.find(anchor).expect("contract.ts 缺少 PlayerPhase");
    let after = &ts[start + anchor.len()..];
    let section = after.find("\nexport ").map(|end| &after[..end]).unwrap_or(after);
    let ts_phases: BTreeSet<String> = section
        .split('|')
        .filter_map(|part| {
            let trimmed = part.trim();
            trimmed
                .strip_prefix('\'')
                .and_then(|s| s.strip_suffix('\''))
                .map(str::to_owned)
        })
        .collect();

    let key = TrackKey::from_provider("BV1xx411c7mD");
    let prepared = Prepared {
        quality: Quality::BEST,
        duration: Millis(269_000),
    };
    let states = [
        PlayerState::Idle,
        PlayerState::Loading {
            token: LoadToken(1),
            track: key.clone(),
        },
        PlayerState::Ready {
            token: LoadToken(1),
            track: key.clone(),
            prepared: prepared.clone(),
        },
        PlayerState::Playing {
            token: LoadToken(1),
            track: key.clone(),
            prepared: prepared.clone(),
            prefetched: None,
        },
        PlayerState::Paused {
            token: LoadToken(1),
            track: key.clone(),
            prepared: prepared.clone(),
            since: std::time::Instant::now(),
        },
        PlayerState::Ended {
            token: LoadToken(1),
            track: key.clone(),
            prepared,
        },
        PlayerState::Stopped {
            track: key.clone(),
            duration_ms: 269_000,
        },
        PlayerState::Faulted {
            track: key,
            fault: Fault::NoStream,
        },
    ];
    let rust_phases: BTreeSet<String> = states
        .iter()
        .map(|s| {
            // 穷举匹配：Rust 新增 PlayerState 变体时此处编译报错。
            match s {
                PlayerState::Idle
                | PlayerState::Loading { .. }
                | PlayerState::Ready { .. }
                | PlayerState::Playing { .. }
                | PlayerState::Paused { .. }
                | PlayerState::Ended { .. }
                | PlayerState::Stopped { .. }
                | PlayerState::Faulted { .. } => s.phase().to_owned(),
            }
        })
        .collect();
    assert_eq!(rust_phases, ts_phases, "PlayerPhase 联合必须与 Rust PlayerState::phase 双向一致");
}

#[test]
fn 全部事件类型标签与载荷字段双向完全一致() {
    let ts = contract();
    let ts_variants = ts_app_event_variants(&ts);
    let events = [
        AppEvent::State {
            snapshot: sample_snapshot(),
        },
        AppEvent::Progress {
            position_ms: 0,
            duration_ms: 0,
            level: 0.0,
            sent_at_ms: 0,
        },
        AppEvent::NowPlaying {
            track: sample_track(),
            index: None,
        },
        AppEvent::Buffering {
            track: sample_track(),
            position_ms: 45_000,
        },
        AppEvent::WatchAudioRecovered {
            key: "BV1xx411c7mD".into(),
            page: 1,
            position_ms: 10_000,
            backup_line: true,
        },
        AppEvent::Stopped,
        AppEvent::AuthChanged {
            auth: sample_auth(),
        },
        AppEvent::Notice {
            error: WireError::internal("x"),
            op: "op".into(),
        },
        AppEvent::Download {
            view: sample_download(),
        },
        AppEvent::DownloadsChanged,
        AppEvent::LibraryChanged,
    ];

    let mut rust_variants: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for event in &events {
        // 穷举匹配：Rust 新增 AppEvent 变体时此处编译报错，避免静默漏检。
        let variant_name = match event {
            AppEvent::State { .. } => "State",
            AppEvent::Progress { .. } => "Progress",
            AppEvent::NowPlaying { .. } => "NowPlaying",
            AppEvent::Buffering { .. } => "Buffering",
            AppEvent::WatchAudioRecovered { .. } => "WatchAudioRecovered",
            AppEvent::Stopped => "Stopped",
            AppEvent::AuthChanged { .. } => "AuthChanged",
            AppEvent::Notice { .. } => "Notice",
            AppEvent::Download { .. } => "Download",
            AppEvent::DownloadsChanged => "DownloadsChanged",
            AppEvent::LibraryChanged => "LibraryChanged",
        };
        let value = serde_json::to_value(event).expect("可序列化");
        let obj = value.as_object().expect("事件必须是对象");
        let tag = obj["type"].as_str().expect("事件必须有 type 标签").to_string();
        let keys: BTreeSet<String> = obj.keys().cloned().collect();
        assert!(
            rust_variants.insert(tag.clone(), keys).is_none(),
            "重复的 Rust 事件样例 {variant_name} ({tag})"
        );
    }

    let rust_tags: BTreeSet<&String> = rust_variants.keys().collect();
    let ts_tags: BTreeSet<&String> = ts_variants.keys().collect();
    let missing_tags: Vec<&&String> = rust_tags.difference(&ts_tags).collect();
    let extra_tags: Vec<&&String> = ts_tags.difference(&rust_tags).collect();
    assert!(
        missing_tags.is_empty(),
        "Rust 发出事件但 contract.ts 的 AppEvent 联合里缺失：{missing_tags:?}"
    );
    assert!(
        extra_tags.is_empty(),
        "contract.ts 声明了 Rust 从不发的 AppEvent 变体：{extra_tags:?}"
    );

    for (tag, rust_keys) in &rust_variants {
        let ts_keys = &ts_variants[tag];
        let missing: Vec<&String> = rust_keys.difference(ts_keys).collect();
        let extra: Vec<&String> = ts_keys.difference(rust_keys).collect();
        assert!(
            missing.is_empty(),
            "事件 `{tag}`: Rust 发这些字段但 TS 没声明：{missing:?}"
        );
        assert!(
            extra.is_empty(),
            "事件 `{tag}`: TS 声明这些字段但 Rust 从不发：{extra:?}"
        );
    }
}

#[test]
fn 错误的类名_ts_侧都有() {
    let ts = contract();
    let errors = [
        WireError::Retryable {
            message: "x".into(),
            retry_after_ms: None,
        },
        WireError::RateLimited {
            message: "x".into(),
            retry_after_ms: 1,
        },
        WireError::NeedsLogin { message: "x".into() },
        WireError::Input {
            message: "x".into(),
            field: None,
        },
        WireError::Internal { message: "x".into() },
    ];
    for error in errors {
        let value = serde_json::to_value(&error).expect("可序列化");
        let class = value["class"].as_str().expect("错误必须有 class");
        assert!(
            ts.contains(&format!("'{class}'")),
            "Rust 的错误类 `{class}` 没进 contract.ts 的 ErrorClass 联合"
        );
    }
}
