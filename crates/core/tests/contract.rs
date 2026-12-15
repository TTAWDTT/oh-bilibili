//! 契约漂移防线。
//!
//! Rust 侧改了字段名而 TS 没跟上，编译器和类型检查都不会报错，只会在运行时静默变成
//! undefined。这个测试把两边双向钉在一起：Rust 序列化出来的顶层键集与 TS 声明的键集完全一致。

use std::collections::BTreeSet;
use std::path::Path;

use bilimusic_bili::PageRef;
use bilimusic_core::dash_bridge::QualityOption;
use bilimusic_core::wire::{
    AppEvent, AuthSnapshot, AuthUser, DownloadView, PlayMode, PlayerSnapshot, PopularItemView,
    PopularPage, PreciousItemView, PreciousView, QueueView, SeasonEpisodeView, SeasonView,
    StaffView, VideoMetaView, WatchPart, WatchStats, WatchView, WireError,
};
use bilimusic_model::{Millis, Track, TrackKey};

fn contract() -> String {
    let path = Path::new("../../apps/desktop/src/shared/lib/contract.ts");
    std::fs::read_to_string(path).expect("读不到 contract.ts，测试要在 workspace 根跑")
}

/// 抽出 `export type TypeName = { ... }` 的顶层字段名，按花括号深度跳过嵌套对象类型与注释。
fn ts_fields(ts: &str, type_name: &str) -> BTreeSet<String> {
    let anchor = format!("export type {type_name} = {{");
    let start = ts
        .find(&anchor)
        .unwrap_or_else(|| panic!("contract.ts 里找不到 {type_name}"));
    let body_start = start + anchor.len();
    let rest = &ts[body_start..];
    let mut depth = 1usize;
    let mut top_level = String::new();
    let mut chars = rest.chars().peekable();
    let mut in_block_comment = false;
    let mut in_line_comment = false;

    while let Some(ch) = chars.next() {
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
            if ch == '*' && chars.peek() == Some(&'/') {
                chars.next();
                in_block_comment = false;
            }
            continue;
        }
        if ch == '/' && chars.peek() == Some(&'/') {
            chars.next();
            in_line_comment = true;
            continue;
        }
        if ch == '/' && chars.peek() == Some(&'*') {
            chars.next();
            in_block_comment = true;
            continue;
        }
        match ch {
            '{' => {
                depth += 1;
            }
            '}' => {
                depth -= 1;
                if depth == 0 {
                    break;
                }
            }
            _ if depth == 1 => top_level.push(ch),
            _ => {}
        }
    }
    assert_eq!(depth, 0, "contract.ts 里 {type_name} 的类型声明没有闭合");

    let mut fields = BTreeSet::new();
    for segment in top_level.split(['\n', ';']) {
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
}

#[test]
fn 全部事件类型标签与载荷字段_ts_联合里有() {
    let ts = contract();
    let app_event_section = ts
        .split("export type AppEvent =")
        .nth(1)
        .expect("contract.ts 里找不到 AppEvent");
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
    assert_eq!(events.len(), 11, "新增 AppEvent 变体时同步补齐此处");
    for event in events {
        let value = serde_json::to_value(&event).expect("可序列化");
        let obj = value.as_object().expect("事件必须是对象");
        let tag = obj["type"].as_str().expect("事件必须有 type 标签");
        let marker = format!("type: '{tag}'");
        let branch_start = app_event_section
            .find(&marker)
            .unwrap_or_else(|| panic!("Rust 发出事件 `{tag}`，但 contract.ts 的 AppEvent 联合里没有"));
        let branch_tail = &app_event_section[branch_start..];
        let branch_end = branch_tail.find('}').expect("事件分支闭合");
        let branch = &branch_tail[..branch_end];
        for key in obj.keys() {
            assert!(
                branch.contains(&format!("{key}:")) || branch.contains(&format!("{key}?:")),
                "事件 `{tag}` 的字段 `{key}` 在 contract.ts 对应分支里缺失"
            );
        }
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
