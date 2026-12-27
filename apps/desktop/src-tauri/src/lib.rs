//! oh-bilibili 的 Tauri 外壳。
//!
//! 这里只做四件事：创建窗口、注册命令、把引擎事件转成前端事件、跑进度心跳。
//! 业务逻辑全在 `bilimusic-core` 里。

mod mv;
mod media_control;
mod listening_devices;
mod preload_network;
mod system;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use bilimusic_core::engine::download_space::{windows_device_name, DownloadPolicy, DownloadSpace};

use bilimusic_core::engine::Engine;
use bilimusic_core::engine::DownloadView;
use bilimusic_core::lyrics::LyricDoc;
use bilimusic_core::wire::{AuthSnapshot, HistoryEntry, HistoryResume, PlayerSnapshot, QueueView, SeasonView, SyncOutcome, WireError};
use bilimusic_model::{Track, TrackKey};
use serde::Serialize;
use tauri::{Emitter, Manager, Theme, WebviewWindow, WindowEvent, window::Color};

const CHANNEL: &str = "bilimusic://event";

#[derive(Serialize)]
struct Health {
    ok: bool,
    version: &'static str,
    engine: &'static str,
    platform: &'static str,
    database_backup: Option<String>,
}

#[derive(Serialize)]
struct PlaylistView {
    id: i64,
    name: String,
}

#[derive(Serialize)]
struct QrView {
    key: String,
    url: String,
    svg: String,
    expires_in_ms: u64,
}

#[derive(Serialize)]
struct QrStatusView {
    state: String,
    auth: Option<AuthSnapshot>,
}

/// MV 代理监听的端口，界面用它拼视频地址。
struct MvPort(u16);

#[tauri::command]
fn double_click_interval_ms() -> u32 {
    #[cfg(target_os = "macos")]
    {
        (objc2_app_kit::NSEvent::doubleClickInterval() * 1000.0).ceil() as u32
    }
    #[cfg(windows)]
    {
        unsafe { windows_sys::Win32::UI::Input::KeyboardAndMouse::GetDoubleClickTime() }
    }
    #[cfg(not(any(target_os = "macos", windows)))]
    {
        500
    }
}

#[tauri::command(rename_all = "snake_case")]
async fn listen_awake(
    engine: tauri::State<'_, Arc<Engine>>,
    power: tauri::State<'_, Arc<listening_devices::ListenPower>>,
    enabled: Option<bool>,
) -> Result<bool, WireError> {
    let engine = Arc::clone(engine.inner());
    let power = Arc::clone(power.inner());
    tauri::async_runtime::spawn_blocking(move || power.preference(&engine, enabled))
        .await
        .map_err(|e| WireError::internal(format!("更新常亮设置失败：{e}")))?
}

fn theme_background(theme: Theme) -> Color {
    match theme {
        Theme::Dark => Color(0x14, 0x16, 0x19, 0xff),
        _ => Color(0xf6, 0xf7, 0xf8, 0xff),
    }
}

fn apply_window_theme(window: &WebviewWindow, preference: &str) -> tauri::Result<()> {
    let theme = match preference {
        "light" => Some(Theme::Light),
        "dark" => Some(Theme::Dark),
        _ => None,
    };
    window.set_theme(theme)?;
    let resolved = match theme {
        Some(theme) => theme,
        None => window.theme()?,
    };
    window.set_background_color(Some(theme_background(resolved)))
}

#[derive(Default)]
struct ThemeSync {
    write_lock: std::sync::Mutex<()>,
    seq: std::sync::atomic::AtomicU64,
}

#[tauri::command]
async fn theme_preference(
    engine: tauri::State<'_, Arc<Engine>>,
    theme_sync: tauri::State<'_, Arc<ThemeSync>>,
    window: WebviewWindow,
    mode: Option<String>,
) -> Result<String, WireError> {
    let engine = Arc::clone(engine.inner());
    let sync = Arc::clone(theme_sync.inner());
    let has_mode = mode.is_some();
    let (preference, applied_seq) = tauri::async_runtime::spawn_blocking(move || {
        if has_mode {
            let _guard = sync
                .write_lock
                .lock()
                .unwrap_or_else(|error| error.into_inner());
            let preference = engine.theme_preference(mode.as_deref())?;
            let seq = sync.seq.fetch_add(1, Ordering::AcqRel) + 1;
            Ok::<_, WireError>((preference, seq))
        } else {
            let preference = engine.theme_preference(None)?;
            Ok::<_, WireError>((preference, sync.seq.load(Ordering::Acquire)))
        }
    })
    .await
    .map_err(|error| WireError::internal(format!("读写主题偏好中断：{error}")))??;
    if has_mode {
        let applied = preference.clone();
        let target = window.clone();
        let sync = Arc::clone(theme_sync.inner());
        let _ = window.run_on_main_thread(move || {
            if sync.seq.load(Ordering::Acquire) != applied_seq {
                return;
            }
            if let Err(error) = apply_window_theme(&target, &applied) {
                eprintln!("切换窗口主题失败：{error}");
            }
        });
    }
    Ok(preference)
}

fn show_window_once(window: &WebviewWindow, shown: &AtomicBool) -> tauri::Result<()> {
    if shown.swap(true, Ordering::Relaxed) {
        return Ok(());
    }
    if let Err(error) = window.show() {
        shown.store(false, Ordering::Relaxed);
        return Err(error);
    }
    let _ = window.set_focus();
    Ok(())
}

#[tauri::command]
fn show_main_window(window: WebviewWindow, shown: tauri::State<'_, Arc<AtomicBool>>) -> Result<(), String> {
    show_window_once(&window, &shown).map_err(|error| error.to_string())
}

/// 视频详情元信息。
#[tauri::command(rename_all = "snake_case")]
async fn video_meta(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
) -> Result<bilimusic_core::wire::VideoMetaView, WireError> {
    let m = engine.video_meta(&TrackKey::from_provider(key)).await?;
    let current_page = m.pages.first().map(|page| page.no).unwrap_or(1);
    Ok(bilimusic_core::wire::VideoMetaView {
        desc: m.meta.desc,
        pubdate: m.meta.pubdate,
        views: m.meta.views,
        danmaku: m.meta.danmaku,
        replies: m.meta.replies,
        favorites: m.meta.favorites,
        coins: m.meta.coins,
        shares: m.meta.shares,
        likes: m.meta.likes,
        current_page,
        pages: m.pages,
    })
}

#[derive(Serialize)]
struct InboxTags {
    category: Option<String>,
    season: Option<InboxSeason>,
}

#[derive(Serialize)]
struct InboxSeason {
    id: u64,
    title: String,
}

#[tauri::command(rename_all = "snake_case")]
async fn inbox_tags(engine: tauri::State<'_, Arc<Engine>>, key: String) -> Result<InboxTags, WireError> {
    let detail = engine.video_meta(&TrackKey::from_provider(key)).await?;
    Ok(InboxTags {
        category: detail.track.tname,
        season: detail.season.map(|s| InboxSeason { id: s.id, title: s.title }),
    })
}

/// 简介里的站内素材只需要列表级信息。
#[tauri::command(rename_all = "snake_case")]
async fn video_brief(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
) -> Result<Track, WireError> {
    engine.video_brief(&TrackKey::from_provider(key)).await
}

/// 这一稿所属的合集目录；没有合集时返回空。
#[tauri::command(rename_all = "snake_case")]
async fn season_of(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
) -> Result<Option<SeasonView>, WireError> {
    engine.season_of(&TrackKey::from_provider(key)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn season_follow_list(
    engine: tauri::State<'_, Arc<Engine>>,
) -> Result<Vec<bilimusic_core::season_follow::SeasonFollowSummary>, WireError> {
    engine.season_follow_list().await
}

#[tauri::command(rename_all = "snake_case")]
async fn season_follow(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
) -> Result<bilimusic_core::season_follow::SeasonFollowDetail, WireError> {
    engine.season_follow(&TrackKey::from_provider(key)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn season_follow_remove(
    engine: tauri::State<'_, Arc<Engine>>,
    id: u64,
) -> Result<Vec<bilimusic_core::season_follow::SeasonFollowSummary>, WireError> {
    engine.season_follow_remove(id).await
}

#[tauri::command(rename_all = "snake_case")]
async fn season_follow_refresh_all(
    engine: tauri::State<'_, Arc<Engine>>,
) -> Result<bilimusic_core::season_follow::SeasonFollowRefresh, WireError> {
    engine.season_follow_refresh_all().await
}

#[tauri::command(rename_all = "snake_case")]
async fn season_follow_open(
    engine: tauri::State<'_, Arc<Engine>>,
    id: u64,
) -> Result<bilimusic_core::season_follow::SeasonFollowOpen, WireError> {
    engine.season_follow_open(id).await
}

#[tauri::command(rename_all = "snake_case")]
async fn season_follow_ack(
    engine: tauri::State<'_, Arc<Engine>>,
    id: u64,
    episode_keys: Vec<String>,
) -> Result<Vec<bilimusic_core::season_follow::SeasonFollowSummary>, WireError> {
    engine.season_follow_ack(id, &episode_keys).await
}

#[tauri::command(rename_all = "snake_case")]
async fn season_follow_download_remaining(
    engine: tauri::State<'_, Arc<Engine>>,
    id: u64,
) -> Result<usize, WireError> {
    engine.season_follow_download_remaining(id).await
}

#[tauri::command(rename_all = "snake_case")]
fn season_follow_download_active(
    engine: tauri::State<'_, Arc<Engine>>,
    id: u64,
) -> bool {
    engine.season_follow_download_active(id)
}

/// 相关推荐。
#[tauri::command(rename_all = "snake_case")]
async fn related(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
) -> Result<Vec<Track>, WireError> {
    engine.related(&TrackKey::from_provider(key)).await
}

/// 带颜色的弹幕。颜色是 B 站用户发弹幕时选的，真实的。
#[tauri::command(rename_all = "snake_case")]
async fn danmaku_colored(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    cid: Option<u64>,
) -> Result<Vec<bilimusic_core::wire::DanmakuLine>, WireError> {
    engine.danmaku_colored(&TrackKey::from_provider(key), cid).await
}

/// 弹幕密度曲线，用来画高能进度条。
#[tauri::command(rename_all = "snake_case")]
async fn danmaku_heat(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    buckets: usize,
    cid: Option<u64>,
) -> Result<Vec<u32>, WireError> {
    engine
        .danmaku_heat(&TrackKey::from_provider(key), buckets, cid)
        .await
}

/// 切换看/听。从看到听时把画面当前位置传进来，音频从那里接着放。
#[tauri::command(rename_all = "snake_case")]
async fn set_mode(
    engine: tauri::State<'_, Arc<Engine>>,
    mode: bilimusic_core::wire::PlayMode,
    at_ms: Option<u64>,
    key: Option<String>,
    continuation: Option<bilimusic_core::wire::WatchContinuation>,
) -> Result<PlayerSnapshot, WireError> {
    let target = key.map(TrackKey::from_provider);
    engine.set_mode_with_continuation(mode, at_ms, target.as_ref(), continuation).await
}

/// 离开观看页。看模式下必须停掉声音，否则退出后视频还在后台放。
#[tauri::command(rename_all = "snake_case")]
async fn close_watch(
    engine: tauri::State<'_, Arc<Engine>>,
    key: Option<String>,
    session: Option<String>,
) -> Result<PlayerSnapshot, WireError> {
    let engine = Arc::clone(engine.inner());
    let key = key.map(TrackKey::from_provider);
    tauri::async_runtime::spawn_blocking(move || {
        engine.close_watch_session(key.as_ref(), session.as_deref())
    })
    .await
    .map_err(|error| WireError::internal(format!("关闭观看页中断：{error}")))
}

/// UP 主投稿。
#[tauri::command(rename_all = "snake_case")]
async fn space_videos(
    engine: tauri::State<'_, Arc<Engine>>,
    mid: u64,
    page: u32,
    order: String,
    keyword: Option<String>,
) -> Result<(Vec<Track>, u32), WireError> {
    engine.space_videos(mid, page, &order, keyword.as_deref().unwrap_or_default()).await
}

#[tauri::command(rename_all = "snake_case")]
async fn space_catalog_order(engine: tauri::State<'_, Arc<Engine>>, mid: u64) -> Result<Vec<u64>, WireError> {
    engine.space_catalog_order(mid).await
}

#[tauri::command(rename_all = "snake_case")]
async fn space_catalog(
    engine: tauri::State<'_, Arc<Engine>>,
    mid: u64,
    catalog: bilimusic_core::wire::Catalog,
    page: u32,
    offset: Option<String>,
) -> Result<bilimusic_core::wire::CatalogPage, WireError> {
    engine.space_catalog(mid, catalog, page, offset.as_deref()).await
}

#[tauri::command(rename_all = "snake_case")]
async fn space_picks(
    engine: tauri::State<'_, Arc<Engine>>,
    mid: u64,
    kind: bilimusic_core::wire::SpacePick,
) -> Result<Vec<Track>, WireError> {
    engine.space_picks(mid, kind).await
}

#[tauri::command(rename_all = "snake_case")]
async fn space_collections(
    engine: tauri::State<'_, Arc<Engine>>,
    mid: u64,
    page: u32,
) -> Result<(Vec<bilimusic_core::wire::SpaceCollection>, u64), WireError> {
    engine.space_collections(mid, page).await
}

#[tauri::command(rename_all = "snake_case")]
async fn space_collection_works(
    engine: tauri::State<'_, Arc<Engine>>,
    mid: u64,
    kind: bilimusic_core::wire::CollectionKind,
    id: u64,
    page: u32,
) -> Result<(Vec<Track>, u64), WireError> {
    engine.space_collection_works(mid, kind, id, page).await
}

/// UP 主粉丝与关注数。
#[tauri::command(rename_all = "snake_case")]
async fn space_stat(
    engine: tauri::State<'_, Arc<Engine>>,
    mid: u64,
) -> Result<(u64, u64), WireError> {
    engine.space_stat(mid).await
}

/// 我关注的人。
#[tauri::command(rename_all = "snake_case")]
async fn following(
    engine: tauri::State<'_, Arc<Engine>>,
    page: u32,
) -> Result<(Vec<bilimusic_core::wire::Followed>, u32), WireError> {
    engine.following(page).await
}

/// 稍后再看列表。
#[tauri::command(rename_all = "snake_case")]
async fn watch_later_list(
    engine: tauri::State<'_, Arc<Engine>>,
) -> Result<Vec<bilimusic_core::wire::WatchLaterEntry>, WireError> {
    engine.watch_later_entries().await
}

/// 首页推荐。
#[tauri::command(rename_all = "snake_case")]
async fn home_feed(
    engine: tauri::State<'_, Arc<Engine>>,
    fresh: u32,
) -> Result<Vec<bilimusic_model::Track>, WireError> {
    engine.home_feed(fresh).await
}

/// 关注动态。
#[tauri::command(rename_all = "snake_case")]
async fn dynamic_feed(
    engine: tauri::State<'_, Arc<Engine>>,
    offset: Option<String>,
) -> Result<bilimusic_core::wire::DynamicPage, WireError> {
    engine.dynamic_feed(offset).await
}

#[tauri::command(rename_all = "snake_case")]
async fn space_dynamics(
    engine: tauri::State<'_, Arc<Engine>>,
    mid: u64,
    offset: Option<String>,
) -> Result<bilimusic_core::wire::DynamicPage, WireError> {
    engine.space_dynamics(mid, offset).await
}

#[tauri::command(rename_all = "snake_case")]
async fn message_unread(
    engine: tauri::State<'_, Arc<Engine>>,
) -> Result<bilimusic_core::wire::MessageUnread, WireError> {
    engine.message_unread().await
}

#[tauri::command(rename_all = "snake_case")]
async fn messages(
    engine: tauri::State<'_, Arc<Engine>>,
    kind: bilimusic_core::wire::MessageKind,
    cursor: Option<String>,
    page: u32,
) -> Result<bilimusic_core::wire::MessagePage, WireError> {
    engine.messages(kind, cursor, page).await
}

#[tauri::command(rename_all = "snake_case")]
async fn direct_sessions(
    engine: tauri::State<'_, Arc<Engine>>,
    cursor: Option<String>,
) -> Result<bilimusic_core::wire::DirectSessions, WireError> {
    engine.direct_sessions(cursor).await
}

#[tauri::command(rename_all = "snake_case")]
async fn direct_history(
    engine: tauri::State<'_, Arc<Engine>>,
    mid: u64,
    cursor: Option<String>,
) -> Result<bilimusic_core::wire::DirectHistory, WireError> {
    engine.direct_history(mid, cursor).await
}

#[tauri::command(rename_all = "snake_case")]
async fn send_direct_text(
    engine: tauri::State<'_, Arc<Engine>>,
    mid: u64,
    text: String,
) -> Result<bilimusic_core::wire::DirectMessage, WireError> {
    engine.send_direct_text(mid, text).await
}

#[tauri::command(rename_all = "snake_case")]
async fn send_direct_image(
    engine: tauri::State<'_, Arc<Engine>>,
    mid: u64,
    mime: String,
    encoded: String,
) -> Result<bilimusic_core::wire::DirectMessage, WireError> {
    engine.send_direct_image(mid, mime, encoded).await
}

#[tauri::command(rename_all = "snake_case")]
async fn direct_ack(
    engine: tauri::State<'_, Arc<Engine>>,
    mid: u64,
    seqno: String,
) -> Result<(), WireError> {
    engine.direct_ack(mid, seqno).await
}

/// 取一页评论。评论区只读，取不到不该挡住看视频。
#[tauri::command(rename_all = "snake_case")]
async fn watch_comments(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    cursor: Option<String>,
    hot: Option<bool>,
) -> Result<bilimusic_core::wire::CommentPage, WireError> {
    engine
        .comments(&TrackKey::from_provider(key), cursor.as_deref(), hot.unwrap_or(true))
        .await
}

/// 取一页「查看对话」。
#[tauri::command(rename_all = "snake_case")]
async fn watch_dialog(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    root: String,
    dialog: String,
    cursor: Option<String>,
) -> Result<bilimusic_core::wire::CommentPage, WireError> {
    engine
        .comment_dialog(&TrackKey::from_provider(key), &root, &dialog, cursor.as_deref())
        .await
}

/// 取一页楼中楼。
#[tauri::command(rename_all = "snake_case")]
async fn watch_replies(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    root: String,
    cursor: Option<String>,
) -> Result<bilimusic_core::wire::CommentPage, WireError> {
    engine
        .comment_replies(&TrackKey::from_provider(key), &root, cursor.as_deref())
        .await
}

#[tauri::command(rename_all = "snake_case")]
async fn search_suggest(
    engine: tauri::State<'_, Arc<Engine>>,
    term: String,
) -> Result<Vec<String>, WireError> {
    engine.search_suggest(&term).await
}

/// 搜索页热搜榜。拿不到就是空表，界面会用内置建议。
#[tauri::command(rename_all = "snake_case")]
async fn hot_search(
    engine: tauri::State<'_, Arc<Engine>>,
) -> Result<Vec<bilimusic_core::wire::HotSearchItem>, WireError> {
    Ok(engine.hot_search().await)
}

#[tauri::command(rename_all = "snake_case")]
async fn comment_add(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    text: String,
    root: Option<String>,
    parent: Option<String>,
) -> Result<String, WireError> {
    engine
        .comment_add(
            &TrackKey::from_provider(key),
            &text,
            root.as_deref(),
            parent.as_deref(),
        )
        .await
}

#[tauri::command(rename_all = "snake_case")]
async fn comment_del(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    rpid: String,
) -> Result<(), WireError> {
    engine.comment_del(&TrackKey::from_provider(key), &rpid).await
}

#[tauri::command(rename_all = "snake_case")]
async fn comment_like(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    rpid: String,
    like: bool,
) -> Result<(), WireError> {
    engine
        .comment_like(&TrackKey::from_provider(key), &rpid, like)
        .await
}

#[tauri::command(rename_all = "snake_case")]
async fn comment_hate(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    rpid: String,
    hate: bool,
) -> Result<(), WireError> {
    engine
        .comment_hate(&TrackKey::from_provider(key), &rpid, hate)
        .await
}

/// 打开观看页。一次给齐清单地址与画质档位，前端看不到任何远端地址。
#[tauri::command(rename_all = "snake_case")]
async fn watch_open(
    engine: tauri::State<'_, Arc<Engine>>,
    port: tauri::State<'_, MvPort>,
    key: String,
    page: Option<u32>,
    resume_at: Option<u64>,
    paused: Option<bool>,
    preserve_listen_queue: Option<bool>,
    continue_audio: Option<bool>,
    backup_line: Option<bool>,
    refresh_media: Option<bool>,
    session: Option<String>,
) -> Result<bilimusic_core::wire::WatchView, WireError> {
    let origin = format!("http://127.0.0.1:{}", port.0);
    engine
        .open_watch_page_with_options(
            &TrackKey::from_provider(key),
            &origin,
            page,
            resume_at,
            bilimusic_core::engine::WatchOptions {
                paused: paused.unwrap_or(false),
                preserve_listen_queue: preserve_listen_queue.unwrap_or(false),
                continue_audio: continue_audio.unwrap_or(false),
                backup_line: backup_line.unwrap_or(false),
                refresh_media: refresh_media.unwrap_or(false),
                session,
            },
        )
        .await
}

#[tauri::command(rename_all = "snake_case")]
async fn watch_preload_next(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    page: u32,
    video: Option<bilimusic_core::engine::VideoHint>,
    policy: preload_network::Policy,
) -> Result<(), WireError> {
    let permitted = tokio::task::spawn_blocking(move || policy.allows(preload_network::uses_wifi))
        .await
        .unwrap_or(false);
    if permitted {
        engine.preload_next_page(&TrackKey::from_provider(key), page, video).await?;
    }
    Ok(())
}

fn database_backup_basename(path: &std::path::Path) -> Option<String> {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .filter(|name| !name.is_empty())
}

#[tauri::command]
fn health(engine: tauri::State<'_, Arc<Engine>>) -> Health {
    Health {
        ok: true,
        version: env!("CARGO_PKG_VERSION"),
        engine: "tauri",
        platform: std::env::consts::OS,
        database_backup: engine.database_backup().and_then(database_backup_basename),
    }
}

/// 将当前曲库一致性备份到文稿目录 `oh-bilibili/`，只返回安全文件名避免向前端泄露本机路径。
#[tauri::command]
async fn export_library_backup(
    app: tauri::AppHandle,
    engine: tauri::State<'_, Arc<Engine>>,
) -> Result<String, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let dir = documents_dir(&app)?;
        engine.export_library_backup(&dir)
    })
    .await
    .map_err(|error| WireError::internal(format!("备份曲库任务中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn search_page(
    engine: tauri::State<'_, Arc<Engine>>,
    query: String,
    page: u32,
    order: Option<String>,
    partition_ids: Option<Vec<u32>>,
    duration: Option<u32>,
) -> Result<bilimusic_model::SearchPage, WireError> {
    use bilimusic_model::SearchOrder;
    let order = match order.as_deref() {
        Some("click") => SearchOrder::Click,
        Some("pubdate") => SearchOrder::PubDate,
        Some("danmaku") => SearchOrder::Danmaku,
        _ => SearchOrder::TotalRank,
    };
    // 传一级分区 id 时直接用 B 站的 tids 参数，返回该分区下的全部结果；
    // 不传则全站搜索。原来拿 4 页再按 typeid 筛的做法已经不需要了。
    let tid = partition_ids.as_ref().and_then(|ids| ids.first().copied());
    engine
        .search_page(&query, page, order, tid, duration)
        .await
}

#[tauri::command]
fn player_state(engine: tauri::State<'_, Arc<Engine>>) -> PlayerSnapshot {
    engine.snapshot()
}

#[tauri::command(rename_all = "snake_case")]
async fn player_play(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
) -> Result<PlayerSnapshot, WireError> {
    let arc = engine.inner().clone();
    arc.play_key(&TrackKey::from_provider(key)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn player_play_local(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
) -> Result<PlayerSnapshot, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.play_local(&TrackKey::from_provider(key)))
        .await
        .map_err(|error| WireError::internal(format!("播放本地音频任务中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn player_play_context(
    engine: tauri::State<'_, Arc<Engine>>,
    keys: Vec<String>,
    index: usize,
    resume: Option<HistoryResume>,
) -> Result<PlayerSnapshot, WireError> {
    let arc = engine.inner().clone();
    arc.play_context(&keys, index, resume).await
}

#[tauri::command(rename_all = "snake_case")]
async fn player_play_local_context(
    engine: tauri::State<'_, Arc<Engine>>,
    keys: Vec<String>,
    index: usize,
) -> Result<PlayerSnapshot, WireError> {
    let arc = engine.inner().clone();
    arc.play_local_context(&keys, index).await
}

#[tauri::command(rename_all = "snake_case")]
async fn player_play_queue_index(
    engine: tauri::State<'_, Arc<Engine>>,
    index: usize,
) -> Result<PlayerSnapshot, WireError> {
    let arc = engine.inner().clone();
    arc.play_queue_index(index).await
}

#[tauri::command]
async fn player_toggle(
    engine: tauri::State<'_, Arc<Engine>>,
) -> Result<PlayerSnapshot, WireError> {
    let arc = engine.inner().clone();
    arc.toggle_or_load().await
}

#[tauri::command(rename_all = "snake_case")]
async fn player_next(
    engine: tauri::State<'_, Arc<Engine>>,
) -> Result<PlayerSnapshot, WireError> {
    let arc = engine.inner().clone();
    arc.next().await
}

#[tauri::command(rename_all = "snake_case")]
async fn player_prev(
    engine: tauri::State<'_, Arc<Engine>>,
) -> Result<PlayerSnapshot, WireError> {
    let arc = engine.inner().clone();
    arc.prev().await
}

#[tauri::command(rename_all = "snake_case")]
async fn player_seek(
    engine: tauri::State<'_, Arc<Engine>>,
    position_ms: u64,
) -> Result<PlayerSnapshot, WireError> {
    engine.seek_async(position_ms).await
}

#[tauri::command(rename_all = "snake_case")]
async fn player_replay(
    engine: tauri::State<'_, Arc<Engine>>,
) -> Result<PlayerSnapshot, WireError> {
    engine.replay().await
}

#[tauri::command(rename_all = "snake_case")]
async fn player_speed(
    engine: tauri::State<'_, Arc<Engine>>,
    speed: f32,
    import_default: Option<bool>,
) -> Result<PlayerSnapshot, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || {
        if import_default == Some(true) {
            engine.import_default_speed(speed)
        } else {
            engine.set_speed(speed)
        }
    })
    .await
    .map_err(|error| WireError::internal(format!("更新播放倍速中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn player_hold_speed(
    engine: tauri::State<'_, Arc<Engine>>,
    held: bool,
) -> Result<PlayerSnapshot, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.hold_speed(held))
        .await
        .map_err(|error| WireError::internal(format!("切换长按倍速中断：{error}")))
}

#[tauri::command(rename_all = "snake_case")]
async fn player_audio_effect(
    engine: tauri::State<'_, Arc<Engine>>,
    effect: bilimusic_core::wire::AudioEffect,
    enabled: bool,
) -> Result<PlayerSnapshot, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.set_audio_effect(effect, enabled))
        .await
        .map_err(|error| WireError::internal(format!("更新音效设置中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
fn player_volume(engine: tauri::State<'_, Arc<Engine>>, volume: f32) -> PlayerSnapshot {
    engine.set_volume(volume)
}

#[tauri::command(rename_all = "snake_case")]
async fn player_repeat(
    engine: tauri::State<'_, Arc<Engine>>,
    mode: String,
) -> Result<PlayerSnapshot, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.set_repeat(&mode))
        .await
        .map_err(|error| WireError::internal(format!("更新循环模式中断：{error}")))
}

#[tauri::command(rename_all = "snake_case")]
fn player_sleep(
    engine: tauri::State<'_, Arc<Engine>>,
    ends_at_ms: Option<u64>,
    end_of_track: bool,
) -> PlayerSnapshot {
    let timer = if end_of_track {
        Some(bilimusic_core::wire::SleepTimer::EndOfTrack)
    } else {
        ends_at_ms.map(|ends_at_ms| bilimusic_core::wire::SleepTimer::Minutes { ends_at_ms })
    };
    engine.set_sleep(timer)
}

#[tauri::command(rename_all = "snake_case")]
async fn player_shuffle(
    engine: tauri::State<'_, Arc<Engine>>,
    on: bool,
) -> Result<PlayerSnapshot, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.set_shuffle(on))
        .await
        .map_err(|error| WireError::internal(format!("更新随机模式中断：{error}")))
}

#[tauri::command(rename_all = "snake_case")]
fn queue_state(engine: tauri::State<'_, Arc<Engine>>) -> QueueView {
    engine.queue_view()
}

#[tauri::command(rename_all = "snake_case")]
async fn queue_append(
    engine: tauri::State<'_, Arc<Engine>>,
    tracks: Vec<Track>,
) -> Result<QueueView, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.queue_append(tracks))
        .await
        .map_err(|error| WireError::internal(format!("加入播放队列中断：{error}")))
}

#[tauri::command(rename_all = "snake_case")]
async fn queue_remove(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
) -> Result<QueueView, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.queue_remove(&key))
        .await
        .map_err(|error| WireError::internal(format!("移除队列曲目中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn queue_clear(engine: tauri::State<'_, Arc<Engine>>) -> Result<QueueView, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.queue_clear())
        .await
        .map_err(|error| WireError::internal(format!("清空队列中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn queue_undo_clear(engine: tauri::State<'_, Arc<Engine>>) -> Result<QueueView, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.queue_undo_clear())
        .await
        .map_err(|error| WireError::internal(format!("撤销清空队列中断：{error}")))?
}

/// 队列恢复进度 (已补, 总数)。没有在恢复时返回 null。
#[tauri::command(rename_all = "snake_case")]
fn queue_restore_progress(engine: tauri::State<'_, Arc<Engine>>) -> Option<(usize, usize)> {
    engine.queue_restore_progress()
}

#[tauri::command(rename_all = "snake_case")]
async fn queue_move(
    engine: tauri::State<'_, Arc<Engine>>,
    from: String,
    to: Option<String>,
) -> Result<QueueView, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.queue_move(&from, to.as_deref()))
        .await
        .map_err(|error| WireError::internal(format!("调整队列中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn history_delete(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
) -> Result<(), WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.history_delete(&key))
        .await
        .map_err(|error| WireError::internal(format!("删除历史中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn history_clear(engine: tauri::State<'_, Arc<Engine>>) -> Result<(), WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.history_clear())
        .await
        .map_err(|error| WireError::internal(format!("清空历史中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn local_search_catalog(
    engine: tauri::State<'_, Arc<Engine>>,
    note_keys: Vec<String>,
) -> Result<bilimusic_core::wire::LocalSearchCatalog, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.local_search_catalog(note_keys))
        .await
        .map_err(|error| WireError::internal(format!("读取本地搜索目录中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn save_local_search_cloud(
    engine: tauri::State<'_, Arc<Engine>>,
    mid: u64,
    groups: Vec<bilimusic_core::wire::SearchGroup>,
) -> Result<(), WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.save_local_search_cloud(mid, groups))
        .await
        .map_err(|error| WireError::internal(format!("保存搜索云端缓存中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn library_history_timed(
    engine: tauri::State<'_, Arc<Engine>>,
    limit: u32,
    before_played_at: Option<i64>,
    before_id: Option<i64>,
) -> Result<Vec<HistoryEntry>, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || {
        engine.history_with_time(limit, before_played_at.zip(before_id))
    })
    .await
    .map_err(|error| WireError::internal(format!("读取历史中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn history_positions(
    engine: tauri::State<'_, Arc<Engine>>,
    keys: Vec<String>,
) -> Result<Vec<(String, u64)>, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.history_positions(&keys))
        .await
        .map_err(|error| WireError::internal(format!("读取历史进度中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn watch_progress(
    engine: tauri::State<'_, Arc<Engine>>,
    keys: Vec<String>,
) -> Result<std::collections::HashMap<String, bilimusic_core::wire::WatchProgress>, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.watch_progress(&keys))
        .await
        .map_err(|error| WireError::internal(format!("读取观看进度中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn import_watch_progress(
    engine: tauri::State<'_, Arc<Engine>>,
    legacy: std::collections::HashMap<String, bilimusic_core::wire::WatchProgress>,
) -> Result<(), WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.import_watch_progress(legacy))
        .await
        .map_err(|error| WireError::internal(format!("导入观看进度中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn library_playlists(
    engine: tauri::State<'_, Arc<Engine>>,
) -> Result<Vec<PlaylistView>, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || {
        Ok(engine
            .playlists()?
            .into_iter()
            .map(|p| PlaylistView { id: p.id, name: p.name })
            .collect())
    })
    .await
    .map_err(|error| WireError::internal(format!("读取歌单中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn library_create(
    engine: tauri::State<'_, Arc<Engine>>,
    name: String,
) -> Result<PlaylistView, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let p = engine.create_playlist(&name)?;
        Ok(PlaylistView { id: p.id, name: p.name })
    })
    .await
    .map_err(|error| WireError::internal(format!("创建歌单中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn library_add(
    engine: tauri::State<'_, Arc<Engine>>,
    playlist_id: i64,
    key: String,
) -> Result<(), WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || {
        engine.add_to_playlist(playlist_id, &TrackKey::from_provider(key))
    })
    .await
    .map_err(|error| WireError::internal(format!("加入歌单中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn library_tracks(
    engine: tauri::State<'_, Arc<Engine>>,
    playlist_id: i64,
) -> Result<Vec<Track>, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.playlist_tracks(playlist_id))
        .await
        .map_err(|error| WireError::internal(format!("读取歌单曲目中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn library_rename(
    engine: tauri::State<'_, Arc<Engine>>,
    playlist_id: i64,
    name: String,
) -> Result<PlaylistView, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let p = engine.rename_playlist(playlist_id, &name)?;
        Ok(PlaylistView { id: p.id, name: p.name })
    })
    .await
    .map_err(|error| WireError::internal(format!("重命名歌单中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn library_delete(
    engine: tauri::State<'_, Arc<Engine>>,
    playlist_id: i64,
) -> Result<(), WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.delete_playlist(playlist_id))
        .await
        .map_err(|error| WireError::internal(format!("删除歌单中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn library_remove_track(
    engine: tauri::State<'_, Arc<Engine>>,
    playlist_id: i64,
    key: String,
) -> Result<(), WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || {
        engine.remove_from_playlist(playlist_id, &TrackKey::from_provider(key))
    })
    .await
    .map_err(|error| WireError::internal(format!("移除歌单曲目中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn library_reorder(
    engine: tauri::State<'_, Arc<Engine>>,
    playlist_id: i64,
    key: String,
    before_key: Option<String>,
) -> Result<Vec<Track>, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || {
        let before = before_key.map(TrackKey::from_provider);
        engine.reorder_playlist(playlist_id, &TrackKey::from_provider(key), before.as_ref())
    })
    .await
    .map_err(|error| WireError::internal(format!("重排歌单中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn like_set(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    liked: bool,
) -> Result<(), WireError> {
    engine.like_set(&TrackKey::from_provider(key), liked).await
}

#[tauri::command(rename_all = "snake_case")]
async fn relation_states(
    engine: tauri::State<'_, Arc<Engine>>,
    keys: Vec<String>,
) -> Result<Vec<(String, bool, bool, u32)>, WireError> {
    engine.relation_states(keys).await
}

#[tauri::command(rename_all = "snake_case")]
async fn coin_set(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    count: u8,
    also_like: bool,
) -> Result<(), WireError> {
    engine
        .coin_set(&TrackKey::from_provider(key), count, also_like)
        .await
}

#[tauri::command(rename_all = "snake_case")]
async fn author_card(
    engine: tauri::State<'_, Arc<Engine>>,
    mid: u64,
) -> Result<bilimusic_core::wire::AuthorCard, WireError> {
    engine.author_card(mid).await
}

#[tauri::command(rename_all = "snake_case")]
async fn space_notice(
    engine: tauri::State<'_, Arc<Engine>>,
    mid: u64,
) -> Result<Option<String>, WireError> {
    engine.space_notice(mid).await
}

#[tauri::command(rename_all = "snake_case")]
async fn space_room(
    engine: tauri::State<'_, Arc<Engine>>,
    mid: u64,
) -> Result<Option<bilimusic_core::wire::SpaceRoom>, WireError> {
    engine.space_room(mid).await
}

#[tauri::command(rename_all = "snake_case")]
async fn space_medal_wall(
    engine: tauri::State<'_, Arc<Engine>>,
    mid: u64,
) -> Result<bilimusic_core::wire::MedalWall, WireError> {
    engine.space_medal_wall(mid).await
}

#[tauri::command(rename_all = "snake_case")]
async fn space_profile(
    engine: tauri::State<'_, Arc<Engine>>,
    mid: u64,
) -> Result<bilimusic_core::wire::SpaceProfile, WireError> {
    engine.space_profile(mid).await
}

#[derive(Serialize)]
struct FavFolderView {
    id: i64,
    title: String,
    count: u32,
    cover: Option<String>,
}

#[tauri::command(rename_all = "snake_case")]
async fn fav_folders(
    engine: tauri::State<'_, Arc<Engine>>,
    all: Option<bool>,
) -> Result<Vec<FavFolderView>, WireError> {
    Ok(engine
        .fav_folders(all.unwrap_or(false))
        .await?
        .into_iter()
        .map(|f| FavFolderView {
            id: f.id,
            title: f.title,
            count: f.count,
            cover: f.cover,
        })
        .collect())
}

#[tauri::command(rename_all = "snake_case")]
async fn fav_covers(
    engine: tauri::State<'_, Arc<Engine>>,
    folder_id: i64,
    limit: u32,
) -> Result<Vec<String>, WireError> {
    engine.fav_covers(folder_id, limit).await
}

/// 观看页元信息：在看人数 + 可用字幕轨（同一个响应，只请求一次）。
#[tauri::command(rename_all = "snake_case")]
async fn watch_meta(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    cid: u64,
) -> Result<bilimusic_core::wire::VideoMeta, WireError> {
    engine
        .watch_meta(&TrackKey::from_provider(key), cid)
        .await
}

/// 这条视频的 AI 总结；没有总结的稿件返回 null。
#[tauri::command(rename_all = "snake_case")]
async fn watch_summary(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    cid: u64,
    up_mid: u64,
) -> Result<Option<bilimusic_core::wire::VideoSummary>, WireError> {
    engine
        .watch_summary(&TrackKey::from_provider(key), cid, up_mid)
        .await
}

/// 一条字幕轨的全部台词。
#[tauri::command(rename_all = "snake_case")]
async fn watch_subtitles(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    lan: Option<String>,
    cid: Option<u64>,
) -> Result<Vec<bilimusic_core::wire::SubtitleCue>, WireError> {
    engine
        .subtitle_cues(&TrackKey::from_provider(key), cid, lan.as_deref())
        .await
}

/// 进度条悬停预览的缩略图。
#[tauri::command(rename_all = "snake_case")]
async fn video_shots(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    cid: u64,
) -> Result<bilimusic_core::wire::VideoShots, WireError> {
    engine
        .video_shots(&TrackKey::from_provider(key), cid)
        .await
}

#[tauri::command(rename_all = "snake_case")]
async fn ranking(engine: tauri::State<'_, Arc<Engine>>, rid: u32) -> Result<Vec<Track>, WireError> {
    engine.ranking(rid).await
}

#[tauri::command]
async fn discovery_regions(
    engine: tauri::State<'_, Arc<Engine>>,
) -> Result<Vec<bilimusic_core::wire::DiscoveryRegion>, WireError> {
    engine.discovery_regions().await
}

#[tauri::command(rename_all = "snake_case")]
async fn discovery_region_feed(
    engine: tauri::State<'_, Arc<Engine>>,
    rid: u32,
    page: u32,
) -> Result<Vec<Track>, WireError> {
    engine.discovery_region_feed(rid, page).await
}

#[tauri::command(rename_all = "snake_case")]
async fn popular(
    engine: tauri::State<'_, Arc<Engine>>,
    page: u32,
) -> Result<bilimusic_core::wire::PopularPage, WireError> {
    engine.popular(page).await
}

#[tauri::command(rename_all = "snake_case")]
async fn live_rooms(
    engine: tauri::State<'_, Arc<Engine>>,
    count: u32,
    page: u32,
) -> Result<Vec<bilimusic_core::wire::LiveRoomView>, WireError> {
    engine.live_rooms(count, page).await
}

#[tauri::command(rename_all = "snake_case")]
async fn bangumi_rank(
    engine: tauri::State<'_, Arc<Engine>>,
    count: usize,
    season_type: u32,
) -> Result<Vec<bilimusic_core::wire::BangumiView>, WireError> {
    engine.bangumi_rank(count, season_type).await
}

#[tauri::command(rename_all = "snake_case")]
async fn followed_bangumi(
    engine: tauri::State<'_, Arc<Engine>>,
    page: u32,
) -> Result<(Vec<bilimusic_core::wire::BangumiView>, u32), WireError> {
    engine.followed_bangumi(page).await
}

#[tauri::command(rename_all = "snake_case")]
async fn bangumi_timeline(
    engine: tauri::State<'_, Arc<Engine>>,
) -> Result<Vec<bilimusic_core::wire::BangumiDayView>, WireError> {
    engine.bangumi_timeline().await
}

#[tauri::command(rename_all = "snake_case")]
async fn weekly_issues(
    engine: tauri::State<'_, Arc<Engine>>,
) -> Result<Vec<bilimusic_core::wire::WeeklyIssueView>, WireError> {
    engine.weekly_issues().await
}

#[tauri::command(rename_all = "snake_case")]
async fn weekly_issue(
    engine: tauri::State<'_, Arc<Engine>>,
    number: u32,
) -> Result<bilimusic_core::wire::WeeklyPage, WireError> {
    engine.weekly_issue(number).await
}

#[tauri::command(rename_all = "snake_case")]
async fn precious(
    engine: tauri::State<'_, Arc<Engine>>,
) -> Result<bilimusic_core::wire::PreciousView, WireError> {
    engine.precious().await
}

#[derive(Serialize)]
struct UserHitView {
    mid: u64,
    name: String,
    face: Option<String>,
    fans: u64,
    videos: u64,
    sign: String,
    level: u8,
    official: Option<i8>,
    verify: String,
    live: bool,
}

#[tauri::command(rename_all = "snake_case")]
async fn search_users(
    engine: tauri::State<'_, Arc<Engine>>,
    keyword: String,
    page: u32,
) -> Result<Vec<UserHitView>, WireError> {
    Ok(engine
        .search_users(&keyword, page)
        .await?
        .into_iter()
        .map(|u| UserHitView {
            mid: u.mid,
            name: u.name,
            face: u.face,
            fans: u.fans,
            videos: u.videos,
            sign: u.sign,
            level: u.level,
            official: u.official,
            verify: u.verify,
            live: u.live,
        })
        .collect())
}

#[tauri::command(rename_all = "snake_case")]
async fn comment_emotes(
    engine: tauri::State<'_, Arc<Engine>>,
) -> Result<Vec<(String, String)>, WireError> {
    engine.comment_emotes().await
}

#[tauri::command(rename_all = "snake_case")]
async fn video_tags(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
) -> Result<Vec<String>, WireError> {
    engine.video_tags(&TrackKey::from_provider(key)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn liked_videos(engine: tauri::State<'_, Arc<Engine>>) -> Result<Vec<Track>, WireError> {
    engine.liked_videos().await
}

#[tauri::command(rename_all = "snake_case")]
async fn unfav_from(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    folder_id: i64,
) -> Result<(), WireError> {
    engine
        .unfav_from(&TrackKey::from_provider(key), folder_id)
        .await
}

#[tauri::command(rename_all = "snake_case")]
async fn fav_tracks(
    engine: tauri::State<'_, Arc<Engine>>,
    folder_id: i64,
    page: u32,
) -> Result<bilimusic_core::wire::FavTrackPage, WireError> {
    engine.fav_tracks(folder_id, page).await
}

#[tauri::command(rename_all = "snake_case")]
async fn watch_later_set(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    on: bool,
) -> Result<(), WireError> {
    engine
        .watch_later_set(&TrackKey::from_provider(key), on)
        .await
}

#[tauri::command(rename_all = "snake_case")]
async fn follow_set(
    engine: tauri::State<'_, Arc<Engine>>,
    mid: u64,
    on: bool,
) -> Result<(), WireError> {
    engine.follow_set(mid, on).await
}

#[tauri::command(rename_all = "snake_case")]
async fn relation_followed(
    engine: tauri::State<'_, Arc<Engine>>,
    mid: u64,
) -> Result<bool, WireError> {
    engine.is_following(mid).await
}

#[tauri::command(rename_all = "snake_case")]
async fn relation_followed_many(
    engine: tauri::State<'_, Arc<Engine>>,
    mids: Vec<u64>,
) -> Result<Vec<(u64, bool)>, WireError> {
    engine.relation_followed_many(&mids).await
}

#[tauri::command(rename_all = "snake_case")]
async fn fav_set(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    faved: bool,
    folder_id: Option<i64>,
) -> Result<(), WireError> {
    engine
        .fav_set(&TrackKey::from_provider(key), faved, folder_id)
        .await
}

#[tauri::command(rename_all = "snake_case")]
async fn lyrics_get(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
) -> Result<LyricDoc, WireError> {
    engine.lyrics_get(&TrackKey::from_provider(key)).await
}

#[tauri::command(rename_all = "snake_case")]
fn auth_status(engine: tauri::State<'_, Arc<Engine>>) -> AuthSnapshot {
    engine.auth()
}

#[tauri::command(rename_all = "snake_case")]
async fn auth_refresh(engine: tauri::State<'_, Arc<Engine>>) -> Result<AuthSnapshot, WireError> {
    engine.refresh_session().await
}

#[tauri::command(rename_all = "snake_case")]
async fn qr_svg(
    engine: tauri::State<'_, Arc<Engine>>,
    text: String,
) -> Result<String, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.qr_svg(&text))
        .await
        .map_err(|error| WireError::internal(format!("生成二维码中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn auth_qrcode(engine: tauri::State<'_, Arc<Engine>>) -> Result<QrView, WireError> {
    let qr = engine.auth_qrcode().await?;
    Ok(QrView {
        key: qr.key,
        url: qr.url,
        svg: qr.svg,
        expires_in_ms: 180_000,
    })
}

#[tauri::command(rename_all = "snake_case")]
async fn auth_poll(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
) -> Result<QrStatusView, WireError> {
    let (state, auth) = engine.auth_poll(&key).await?;
    let auth = (state == "confirmed").then_some(auth);
    Ok(QrStatusView { state, auth })
}

#[tauri::command(rename_all = "snake_case")]
async fn auth_logout(engine: tauri::State<'_, Arc<Engine>>) -> Result<AuthSnapshot, WireError> {
    Ok(engine.auth_logout().await)
}

#[tauri::command(rename_all = "snake_case")]
async fn danmaku_send(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    text: String,
    progress_ms: u64,
    mode: u64,
    color: u32,
    cid: Option<u64>,
) -> Result<(), WireError> {
    engine
        .danmaku_send(
            &TrackKey::from_provider(key),
            cid,
            &text,
            progress_ms,
            mode,
            color,
        )
        .await
}

#[tauri::command(rename_all = "snake_case")]
async fn download_remove_record(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
) -> Result<Vec<DownloadView>, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.download_remove_record(&key))
        .await
        .map_err(|error| WireError::internal(format!("移除下载记录中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn download_cancel(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
) -> Result<Vec<DownloadView>, WireError> {
    let engine = engine.inner().clone();
    tokio::task::spawn_blocking(move || engine.download_cancel(&key))
        .await
        .map_err(|error| WireError::internal(format!("取消下载任务中断：{error}")))?
}

/// 删文件是单独的意图：界面只有在用户确认删除音频后才调用它。
#[tauri::command]
async fn download_space(engine: tauri::State<'_, Arc<Engine>>) -> Result<DownloadSpace, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.download_space())
        .await
        .map_err(|error| WireError::internal(format!("统计下载空间中断：{error}")))?
}

#[tauri::command]
async fn download_set_policy(
    engine: tauri::State<'_, Arc<Engine>>,
    policy: DownloadPolicy,
) -> Result<(), WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.set_download_policy(policy))
        .await
        .map_err(|error| WireError::internal(format!("更新下载策略中断：{error}")))?
}

#[tauri::command]
async fn download_rename(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
    name: String,
) -> Result<(), WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.rename_download(&key, &name))
        .await
        .map_err(|error| WireError::internal(format!("下载文件改名中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn download_delete_audio(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
) -> Result<Vec<DownloadView>, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.download_delete_audio(&key))
        .await
        .map_err(|error| WireError::internal(format!("删除下载音频中断：{error}")))?
}

/// 在系统文件管理器里定位这个文件。路径来自下载记录，不接受前端传任意路径。
#[tauri::command(rename_all = "snake_case")]
async fn download_reveal(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
) -> Result<(), WireError> {
    let engine = Arc::clone(engine.inner());
    run_system_action(move || {
        let path = engine.download_path(&key)
            .ok_or_else(|| WireError::input("key", "这条记录还没有落盘路径"))?;
        system::reveal(std::path::Path::new(&path))
            .map_err(|e| WireError::internal(format!("无法定位下载文件：{e}")))
    })
    .await
}

/// 在文件管理器里打开下载目录（没有就建一个再打开）。
#[tauri::command(rename_all = "snake_case")]
async fn download_open_dir() -> Result<(), WireError> {
    run_system_action(|| {
        let dir = bilimusic_core::engine::downloads_dir();
        std::fs::create_dir_all(&dir)
            .map_err(|e| WireError::internal(format!("建不了下载目录：{e}")))?;
        system::open(dir.as_os_str())
            .map_err(|e| WireError::internal(format!("打不开下载目录：{e}")))
    })
    .await
}

/// 用系统默认浏览器打开外部链接。只收 http/https：
/// 简介里的文字来自 B 站，不能让它拉起 file:// 之类任意 scheme。
#[tauri::command(rename_all = "snake_case")]
async fn open_external(url: String) -> Result<(), WireError> {
    let url = reqwest::Url::parse(&url)
        .ok()
        .filter(|url| {
            matches!(url.scheme(), "http" | "https")
                && url.has_host()
                && url.username().is_empty()
                && url.password().is_none()
        })
        .ok_or_else(|| WireError::input("url", "只允许不含凭据的 http/https 链接"))?;
    run_system_action(move || {
        system::open(url.as_str().as_ref())
            .map_err(|e| WireError::internal(format!("打不开浏览器：{e}")))
    })
    .await
}

async fn run_system_action(
    action: impl FnOnce() -> Result<(), WireError> + Send + 'static,
) -> Result<(), WireError> {
    tauri::async_runtime::spawn_blocking(action)
        .await
        .map_err(|e| WireError::internal(format!("系统启动任务失败：{e}")))?
}

fn truncate_chars_and_bytes(input: &str, max_chars: usize, max_bytes: usize) -> String {
    let mut chars = 0;
    let mut end = 0;
    for (idx, ch) in input.char_indices() {
        let next_end = idx + ch.len_utf8();
        if chars >= max_chars || next_end > max_bytes {
            break;
        }
        chars += 1;
        end = next_end;
    }
    input[..end].to_string()
}

fn is_stripped_filename_char(c: char) -> bool {
    matches!(c, '\x7f' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
}

/// 把截图写到系统图片目录的 `oh-bilibili` 文件夹。文件名只接受安全字符，
/// 前端传来的标题不能决定落盘路径的目录部分。
fn screenshot_stem(name: &str) -> String {
    const MAX_CHARS: usize = 80;
    // macOS/Linux 单段文件名上限 255 字节；预留后缀与扩展名空间，防止中文或 emoji 超限。
    const MAX_BYTES: usize = 200;
    let cleaned: String = name
        .chars()
        .filter(|&c| !is_stripped_filename_char(c))
        .map(|c| match c {
            '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0'..='\x1f' => '-',
            other => other,
        })
        .collect();
    let cleaned = cleaned.trim_matches(|c: char| c == '.' || c.is_whitespace());
    let mut cleaned = if cleaned.chars().count() <= MAX_CHARS && cleaned.len() <= MAX_BYTES {
        cleaned.to_string()
    } else if let Some((prefix, suffix)) = preserve_suffix(cleaned) {
        let suffix_chars = suffix.chars().count();
        let suffix_bytes = suffix.len();
        if suffix_chars >= MAX_CHARS || suffix_bytes >= MAX_BYTES {
            truncate_chars_and_bytes(suffix, MAX_CHARS, MAX_BYTES)
        } else {
            let head = truncate_chars_and_bytes(prefix, MAX_CHARS - suffix_chars, MAX_BYTES - suffix_bytes);
            let head = head.trim_end_matches(|c: char| c == '.' || c.is_whitespace());
            format!("{head}{suffix}")
        }
    } else {
        truncate_chars_and_bytes(cleaned, MAX_CHARS, MAX_BYTES)
    };
    let trimmed = cleaned.trim_matches(|c: char| c == '.' || c.is_whitespace());
    if trimmed.len() != cleaned.len() {
        cleaned = trimmed.to_string();
    }
    if cfg!(windows) && windows_device_name(&cleaned) {
        cleaned.insert(0, '_');
    }
    if cleaned.is_empty() {
        "截图".to_string()
    } else {
        cleaned
    }
}

fn preserve_suffix(s: &str) -> Option<(&str, &str)> {
    // 保留尾部 ` [BV...]` 等标识，避免长标题截断后导出文件重名互相覆盖。
    if let Some(open) = s.rfind(" [") {
        let suffix = &s[open..];
        if let Some(id) = suffix.strip_prefix(" [").and_then(|rest| rest.strip_suffix(']')) {
            if !id.is_empty()
                && id.chars().count() <= 32
                && !id.contains(']')
                && !id.chars().any(char::is_whitespace)
            {
                return Some((&s[..open], suffix));
            }
        }
    }
    // 保留尾部 `-mm-ss` 或 `-h-mm-ss` 时间戳后缀，避免长标题视频不同时间点截图重名覆盖。
    let bytes = s.as_bytes();
    let mut match_pos = None;
    let mut cursor = bytes.len();
    for part in 1..=3 {
        let seg_end = cursor;
        while cursor > 0 && bytes[cursor - 1].is_ascii_digit() {
            cursor -= 1;
        }
        let seg_len = seg_end - cursor;
        let valid_len = match part {
            1 => seg_len == 2,
            2 => (1..=2).contains(&seg_len),
            _ => (1..=3).contains(&seg_len),
        };
        if !valid_len || cursor == 0 || bytes[cursor - 1] != b'-' {
            break;
        }
        cursor -= 1;
        if part >= 2 {
            match_pos = Some(cursor);
        }
    }
    match_pos.map(|pos| (&s[..pos], &s[pos..]))
}

#[tauri::command(rename_all = "snake_case")]
async fn save_original_image(app: tauri::AppHandle, engine: tauri::State<'_, Arc<Engine>>, url: String) -> Result<String, WireError> {
    let dir = app.path().picture_dir()
        .map_err(|e| WireError::internal(format!("找不到图片目录：{e}")))?.join("oh-bilibili");
    let path = engine.save_original_image(&url, &dir).await?;
    Ok(path.to_string_lossy().into_owned())
}

const MAX_SCREENSHOT_BYTES: usize = 32 * 1024 * 1024;
const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const MAX_NOTE_BYTES: usize = 10 * 1024 * 1024;
const MAX_SUBTITLE_BYTES: usize = 16 * 1024 * 1024;

fn validate_screenshot_bytes(bytes: &[u8]) -> Result<(), WireError> {
    if bytes.is_empty() {
        return Err(WireError::input("bytes", "截图是空的"));
    }
    if bytes.len() > MAX_SCREENSHOT_BYTES {
        return Err(WireError::input("bytes", "截图体积超过上限"));
    }
    if !bytes.starts_with(PNG_MAGIC) {
        return Err(WireError::input("bytes", "截图不是有效的 PNG 图片"));
    }
    Ok(())
}

/// 创建新文件并拒绝覆盖或跟随符号链接：使用 `create_new` 原子占位，写入失败时清理残留文件。
fn write_new_atomic_file(
    dir: &std::path::Path,
    stem: &str,
    extension: &str,
    bytes: &[u8],
    label: &str,
) -> Result<std::path::PathBuf, WireError> {
    use std::io::Write;
    for attempt in 1..=1000u32 {
        let filename = if attempt == 1 {
            format!("{stem}.{extension}")
        } else {
            format!("{stem}-{attempt}.{extension}")
        };
        let target = dir.join(filename);
        let mut file = match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
        {
            Ok(file) => file,
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => {
                return Err(WireError::internal(format!("写不了{label}：{err}")));
            }
        };
        if let Err(err) = file.write_all(bytes).and_then(|()| file.sync_all()) {
            drop(file);
            let _ = std::fs::remove_file(&target);
            return Err(WireError::internal(format!("写不了{label}：{err}")));
        }
        return Ok(target);
    }
    Err(WireError::internal(format!("同名{label}过多，请先清理目录")))
}

#[tauri::command(rename_all = "snake_case")]
async fn save_screenshot(
    app: tauri::AppHandle,
    bytes: Vec<u8>,
    name: String,
) -> Result<String, WireError> {
    validate_screenshot_bytes(&bytes)?;
    tauri::async_runtime::spawn_blocking(move || {
        let dir = app
            .path()
            .picture_dir()
            .map_err(|e| WireError::internal(format!("找不到图片目录：{e}")))?
            .join("oh-bilibili");
        std::fs::create_dir_all(&dir)
            .map_err(|e| WireError::internal(format!("建不了截图目录：{e}")))?;
        let path = write_new_atomic_file(&dir, &screenshot_stem(&name), "png", &bytes, "截图")?;
        Ok(path.to_string_lossy().into_owned())
    })
    .await
    .map_err(|error| WireError::internal(format!("保存截图任务中断：{error}")))?
}

/// 笔记和字幕都落在文稿目录的 `oh-bilibili` 文件夹里，建不出来就一起报错。
fn documents_dir(app: &tauri::AppHandle) -> Result<std::path::PathBuf, WireError> {
    let dir = app.path().document_dir()
        .map_err(|e| WireError::internal(format!("找不到文稿目录：{e}")))?
        .join("oh-bilibili");
    std::fs::create_dir_all(&dir)
        .map_err(|e| WireError::internal(format!("建不了 oh-bilibili 目录：{e}")))?;
    Ok(dir)
}

#[tauri::command(rename_all = "snake_case")]
async fn save_note_markdown(
    app: tauri::AppHandle,
    name: String,
    content: String,
) -> Result<String, WireError> {
    if content.trim().is_empty() {
        return Err(WireError::input("content", "笔记是空的"));
    }
    if content.len() > MAX_NOTE_BYTES {
        return Err(WireError::input("content", "笔记体积超过上限"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let dir = documents_dir(&app)?;
        let path = write_new_atomic_file(
            &dir,
            &screenshot_stem(&name),
            "md",
            content.as_bytes(),
            "笔记",
        )?;
        Ok(path.to_string_lossy().into_owned())
    })
    .await
    .map_err(|error| WireError::internal(format!("保存笔记任务中断：{error}")))?
}

/// 字幕导出：目录与文件名清洗和笔记共用，扩展名只认 SRT 和纯文本。
#[tauri::command(rename_all = "snake_case")]
async fn save_subtitle_text(
    app: tauri::AppHandle,
    name: String,
    content: String,
    extension: String,
) -> Result<String, WireError> {
    if !matches!(extension.as_str(), "srt" | "txt") {
        return Err(WireError::input("extension", "字幕只能导出成 srt 或 txt"));
    }
    if content.trim().is_empty() {
        return Err(WireError::input("content", "没有可导出的字幕"));
    }
    if content.len() > MAX_SUBTITLE_BYTES {
        return Err(WireError::input("content", "字幕体积超过上限"));
    }
    tauri::async_runtime::spawn_blocking(move || {
        let dir = documents_dir(&app)?;
        let path = write_new_atomic_file(
            &dir,
            &screenshot_stem(&name),
            &extension,
            content.as_bytes(),
            "字幕",
        )?;
        Ok(path.to_string_lossy().into_owned())
    })
    .await
    .map_err(|error| WireError::internal(format!("保存字幕任务中断：{error}")))?
}

#[tauri::command(rename_all = "snake_case")]
async fn downloads_list(
    engine: tauri::State<'_, Arc<Engine>>,
) -> Result<Vec<DownloadView>, WireError> {
    let engine = Arc::clone(engine.inner());
    tauri::async_runtime::spawn_blocking(move || engine.downloads())
        .await
        .map_err(|error| WireError::internal(format!("读取下载列表中断：{error}")))
}

#[tauri::command(rename_all = "snake_case")]
async fn download_enqueue(
    engine: tauri::State<'_, Arc<Engine>>,
    key: String,
) -> Result<DownloadView, WireError> {
    engine.inner().enqueue_download(&TrackKey::from_provider(key)).await
}

#[tauri::command(rename_all = "snake_case")]
async fn sync_now(engine: tauri::State<'_, Arc<Engine>>) -> Result<SyncOutcome, WireError> {
    let arc = engine.inner().clone();
    arc.sync_now().await
}

struct ProfileLock {
    _file: std::fs::File,
}

impl Drop for ProfileLock {
    fn drop(&mut self) {
        // 显式释放 flock：并发子进程刚 fork/posix_spawn 时可能短暂复制了 fd 引用，
        // 只靠 File::drop 关句柄未必立刻放锁。
        let _ = fs2::FileExt::unlock(&self._file);
    }
}

fn lock_profile(dir: &std::path::Path) -> std::io::Result<ProfileLock> {
    let file = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(dir.join("instance.lock"))?;
    fs2::FileExt::try_lock_exclusive(&file).map_err(|error| {
        if error.raw_os_error() == fs2::lock_contended_error().raw_os_error() {
            std::io::Error::new(std::io::ErrorKind::WouldBlock, "oh-bilibili 已打开")
        } else {
            error
        }
    })?;
    Ok(ProfileLock { _file: file })
}

fn resolve_profile_dir<E>(
    override_dir: Option<std::ffi::OsString>,
    fallback: Result<std::path::PathBuf, E>,
) -> Result<std::path::PathBuf, E> {
    if let Some(dir) = override_dir.filter(|value| !value.is_empty()) {
        return Ok(std::path::PathBuf::from(dir));
    }
    fallback
}

/// 只允许主 WebView 导航到应用自身来源（含调试期 Vite 开发服务器）或 `about:blank`，
/// 阻断外部链接通过中键、快捷键或右键菜单在桌面壳内直接接管页面。
fn is_allowed_webview_navigation(url: &tauri::Url, debug: bool) -> bool {
    if url.as_str() == "about:blank" {
        return true;
    }
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    let Some(host) = url.host_str() else {
        return false;
    };
    match url.scheme() {
        "tauri" => host.eq_ignore_ascii_case("localhost") && url.port().is_none(),
        "http" => {
            (host.eq_ignore_ascii_case("tauri.localhost") && url.port().is_none())
                || (debug
                    && (host == "127.0.0.1" || host.eq_ignore_ascii_case("localhost"))
                    && url.port() == Some(1420))
        }
        "https" => host.eq_ignore_ascii_case("tauri.localhost") && url.port().is_none(),
        _ => false,
    }
}

/// 禁用 `main` 窗口的自动创建，统一在 `setup` 中通过 `WebviewWindowBuilder` 构建，
/// 确保普通与隔离两条路径都挂载 `on_navigation` 导航守卫。
fn take_main_window_config(
    windows: &mut [tauri::utils::config::WindowConfig],
) -> Option<tauri::utils::config::WindowConfig> {
    for window_cfg in windows {
        if window_cfg.label == "main" {
            let config = window_cfg.clone();
            window_cfg.create = false;
            return Some(config);
        }
    }
    None
}

fn has_isolated_profile_dir(override_dir: Option<&std::ffi::OsStr>) -> bool {
    override_dir.is_some_and(|value| !value.is_empty())
}

/// 将隔离数据目录映射为稳定的 16 字节 RFC 4122 UUID，供 WKWebView 自定义数据仓使用。
#[cfg(any(target_os = "macos", target_os = "ios", test))]
fn webview_store_id(dir: &std::path::Path) -> [u8; 16] {
    const FNV_OFFSET: u128 = 0x6c62272e07bb0142_62b821756295c58d;
    const FNV_PRIME: u128 = 0x0000000001000000_000000000000013b;
    let canonical = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let mut hash = FNV_OFFSET;
    for byte in b"oh-bilibili:webview-store:v1:\0"
        .iter()
        .chain(canonical.as_os_str().as_encoded_bytes())
    {
        hash ^= u128::from(*byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    let mut bytes = hash.to_be_bytes();
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    bytes
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
static SIGNAL_EXIT_REQUESTED: AtomicBool = AtomicBool::new(false);

#[cfg(any(target_os = "macos", target_os = "linux"))]
extern "C" fn handle_termination_signal(_sig: std::ffi::c_int) {
    SIGNAL_EXIT_REQUESTED.store(true, Ordering::Release);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn install_signal_handlers() {
    const SIGINT: std::ffi::c_int = 2;
    const SIGTERM: std::ffi::c_int = 15;
    const SIG_IGN: usize = 1;
    extern "C" {
        fn signal(signum: std::ffi::c_int, handler: usize) -> usize;
    }
    let handler = handle_termination_signal as *const () as usize;
    for sig in [SIGINT, SIGTERM] {
        // SAFETY: 处理器只执行一次无锁 AtomicBool::store，满足异步信号安全要求；
        // 若父进程已忽略该信号（SIG_IGN），则立即恢复。
        unsafe {
            if signal(sig, handler) == SIG_IGN {
                signal(sig, SIG_IGN);
            }
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn install_signal_handlers() {}

fn take_signal_exit() -> bool {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    {
        return SIGNAL_EXIT_REQUESTED.swap(false, Ordering::AcqRel);
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    {
        false
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    install_signal_handlers();
    let mut context = tauri::generate_context!();
    let override_data_dir = std::env::var_os("BILIMUSIC_DATA_DIR");
    let isolated_webview = has_isolated_profile_dir(override_data_dir.as_deref());
    let main_window_config = take_main_window_config(&mut context.config_mut().app.windows);
    let app = tauri::Builder::default()
        .plugin(
            tauri::plugin::Builder::<_, ()>::new("navigation-guard")
                .on_navigation(|_webview, url| {
                    is_allowed_webview_navigation(url, cfg!(debug_assertions))
                })
                .build(),
        )
        .setup(move |app| {
            let dir = resolve_profile_dir(override_data_dir, app.path().app_data_dir())?;
            std::fs::create_dir_all(&dir)?;
            app.manage(lock_profile(&dir)?);
            let db_path = dir.join("library.sqlite");

            let (window, engine) = if let Some(config) = main_window_config {
                let (window_res, engine_res) = std::thread::scope(|scope| {
                    let engine_task = scope.spawn(|| Engine::new(&db_path));
                    let window_res = (|| -> Result<WebviewWindow, Box<dyn std::error::Error>> {
                        let mut builder =
                            tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?
                                .on_navigation(|url| {
                                    is_allowed_webview_navigation(url, cfg!(debug_assertions))
                                });
                        if isolated_webview {
                            // WKWebView（macOS >= 14）不支持 data_directory，改用按数据目录哈希的独立数据仓；
                            // Windows/Linux 直接将 WebView 目录落在 BILIMUSIC_DATA_DIR/webview 下。
                            #[cfg(any(target_os = "macos", target_os = "ios"))]
                            {
                                builder = builder.data_store_identifier(webview_store_id(&dir));
                            }
                            #[cfg(not(any(target_os = "macos", target_os = "ios")))]
                            {
                                let webview_dir = dir.join("webview");
                                std::fs::create_dir_all(&webview_dir)?;
                                builder = builder.data_directory(webview_dir);
                            }
                        }
                        Ok(builder.build()?)
                    })();
                    let engine_res = engine_task
                        .join()
                        .unwrap_or_else(|_| Err(WireError::internal("初始化播放引擎线程崩溃")));
                    (window_res, engine_res)
                });
                let window = match window_res {
                    Ok(window) => window,
                    Err(error) => {
                        if let Ok(engine) = engine_res {
                            engine.shutdown();
                        }
                        return Err(error);
                    }
                };
                (window, engine_res?)
            } else {
                let window = app.get_webview_window("main").ok_or("找不到主窗口")?;
                let engine = Engine::new(&db_path)?;
                (window, engine)
            };
            #[cfg(windows)]
            window.set_decorations(false)?;

            #[cfg(any(debug_assertions, feature = "fault-injection"))]
            mv::apply_env_failures();
            let (preference, mv_port_res, power) = std::thread::scope(|scope| {
                let mv_engine = engine.clone();
                let mv_task = scope.spawn(move || mv::spawn(mv_engine));
                let staging_engine = engine.clone();
                let staging_task = scope.spawn(move || staging_engine.clean_download_staging());
                let power_engine = engine.clone();
                let power_task = scope.spawn(move || Arc::new(listening_devices::ListenPower::new(&power_engine)));
                let preference = engine.theme_preference(None).unwrap_or_else(|error| {
                    eprintln!("读取启动主题失败：{error}");
                    "system".into()
                });
                let _ = staging_task.join();
                let mv_port_res = mv_task
                    .join()
                    .unwrap_or_else(|_| Err(std::io::Error::other("启动 MV 代理线程崩溃")));
                let power = power_task
                    .join()
                    .unwrap_or_else(|_| Arc::new(listening_devices::ListenPower::new(&engine)));
                (preference, mv_port_res, power)
            });
            let mv_port = match mv_port_res {
                Ok(port) => port,
                Err(error) => {
                    engine.shutdown();
                    return Err(format!("MV 代理起不来：{error}").into());
                }
            };
            if let Err(error) = apply_window_theme(&window, &preference) {
                eprintln!("设置启动主题失败：{error}");
            }
            let theme_sync = Arc::new(ThemeSync::default());
            app.manage(theme_sync.clone());
            let themed_window = window.clone();
            let theme_engine = engine.clone();
            window.on_window_event(move |event| {
                if let WindowEvent::ThemeChanged(theme) = event {
                    let theme = *theme;
                    let expected_seq = theme_sync.seq.load(Ordering::Acquire);
                    let sync = theme_sync.clone();
                    let engine = theme_engine.clone();
                    let window = themed_window.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        let pref = engine
                            .theme_preference(None)
                            .unwrap_or_else(|_| "system".into());
                        if pref == "system" {
                            let target = window.clone();
                            let _ = window.run_on_main_thread(move || {
                                if sync.seq.load(Ordering::Acquire) != expected_seq {
                                    return;
                                }
                                if let Err(error) =
                                    target.set_background_color(Some(theme_background(theme)))
                                {
                                    eprintln!("切换窗口背景失败：{error}");
                                }
                            });
                        }
                    });
                }
            });
            app.manage(MvPort(mv_port));
            app.manage(engine.clone());
            #[cfg(any(target_os = "macos", windows))]
            listening_devices::watch_output(engine.clone());
            app.manage(power.clone());

            // 引擎事件 -> 前端事件。全应用只有这一处 emit。
            let handle = app.handle().clone();
            let power_engine = engine.clone();
            let mut rx = engine.subscribe();
            tauri::async_runtime::spawn(async move {
                loop {
                    let event = match rx.recv().await {
                        Ok(event) => event,
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            rx = rx.resubscribe();
                            let snapshot = power_engine.snapshot();
                            power.update(&snapshot);
                            let _ = handle.emit(
                                CHANNEL,
                                &bilimusic_core::wire::AppEvent::State { snapshot },
                            );
                            let _ = handle.emit(
                                CHANNEL,
                                &bilimusic_core::wire::AppEvent::AuthChanged {
                                    auth: power_engine.auth(),
                                },
                            );
                            let _ = handle.emit(
                                CHANNEL,
                                &bilimusic_core::wire::AppEvent::DownloadsChanged,
                            );
                            let _ = handle.emit(
                                CHANNEL,
                                &bilimusic_core::wire::AppEvent::LibraryChanged,
                            );
                            continue;
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    };
                    if let bilimusic_core::wire::AppEvent::State { snapshot } = &event {
                        power.update(snapshot);
                    } else if matches!(event, bilimusic_core::wire::AppEvent::Stopped) {
                        power.update(&power_engine.snapshot());
                    }
                    let _ = handle.emit(CHANNEL, &event);
                }
            });

            // 系统媒体控制跟着引擎快照走。封面先落到缓存目录，见 media_control.rs。
            let media = media_control::MediaSession::new(
                engine.clone(),
                dir.join("media-covers"),
                #[cfg(windows)]
                app.get_webview_window("main")
                    .and_then(|window| window.hwnd().ok())
                    .map(|hwnd| hwnd.0),
                #[cfg(not(windows))]
                None,
            )
            .inspect_err(|error| eprintln!("系统媒体控制起不来：{error:?}"))
            .ok();
            if let Some(media) = media {
                tauri::async_runtime::spawn(media.run(engine.subscribe()));
            }

            // 进度心跳。只有真的在播才发，退出后自动停止；顺便响应 SIGTERM/SIGINT 优雅退出。
            let ticker = Arc::downgrade(&engine);
            let exit_handle = app.handle().clone();
            std::thread::spawn(move || loop {
                std::thread::sleep(std::time::Duration::from_millis(200));
                if take_signal_exit() {
                    exit_handle.exit(0);
                    break;
                }
                let Some(engine) = ticker.upgrade() else {
                    break;
                };
                if engine.is_stopped() {
                    break;
                }
                engine.heartbeat();
            });

            let shown = Arc::new(AtomicBool::new(false));
            app.manage(shown.clone());
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(1200)).await;
                if let Err(error) = show_window_once(&window, &shown) {
                    eprintln!("超时后显示主窗口失败：{error}");
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            health,
            export_library_backup,
            listen_awake,
            theme_preference,
            show_main_window,
            double_click_interval_ms,
            danmaku_colored,
            danmaku_heat,
            related,
            video_meta,
            inbox_tags,
            video_brief,
            season_of,
            season_follow_list,
            season_follow,
            season_follow_remove,
            season_follow_refresh_all,
            season_follow_open,
            season_follow_ack,
            season_follow_download_remaining,
            season_follow_download_active,
            watch_open,
            watch_preload_next,
            watch_comments,
            watch_replies,
            watch_dialog,
            search_suggest,
            hot_search,
            comment_add,
            comment_del,
            comment_like,
            comment_hate,
            home_feed,
            dynamic_feed,
            space_dynamics,
            message_unread,
            messages,
            direct_sessions,
            direct_history,
            send_direct_text,
            send_direct_image,
            direct_ack,
            watch_later_list,
            following,
            space_videos,
            space_catalog,
            space_catalog_order,
            space_picks,
            space_collections,
            space_collection_works,
            space_stat,
            set_mode,
            close_watch,
            search_page,
            player_state,
            player_play,
            player_play_local,
            player_play_context,
            player_play_local_context,
            player_play_queue_index,
            player_toggle,
            player_next,
            player_prev,
            player_seek,
            player_replay,
            player_volume,
            player_speed,
            player_hold_speed,
            player_audio_effect,
            player_repeat,
            player_sleep,
            player_shuffle,
            queue_state,
            queue_append,
            queue_move,
            queue_remove,
            queue_clear,
            queue_undo_clear,
            queue_restore_progress,
            library_history_timed,
            local_search_catalog,
            save_local_search_cloud,
            history_positions,
            watch_progress,
            import_watch_progress,
            history_delete,
            history_clear,
            library_playlists,
            library_create,
            library_add,
            library_tracks,
            library_rename,
            library_delete,
            library_remove_track,
            library_reorder,
            like_set,
            coin_set,
            relation_states,
            follow_set,
            relation_followed,
            relation_followed_many,
            watch_later_set,
            fav_folders,
            fav_covers,
            liked_videos,
            video_tags,
            comment_emotes,
            search_users,
            ranking,
            discovery_regions,
            discovery_region_feed,
            live_rooms,
            bangumi_rank,
            followed_bangumi,
            bangumi_timeline,
            popular,
            precious,
            weekly_issues,
            weekly_issue,
            watch_meta,
            watch_summary,
            watch_subtitles,
            video_shots,
            author_card,
            space_notice,
            space_room,
            space_profile,
            space_medal_wall,
            fav_tracks,
            unfav_from,
            fav_set,
            lyrics_get,
            auth_status,
            auth_refresh,
            auth_qrcode,
            qr_svg,
            auth_poll,
            auth_logout,
            downloads_list,
            download_space,
            download_set_policy,
            download_rename,
            danmaku_send,
            download_remove_record,
            download_cancel,
            download_delete_audio,
            download_reveal,
            download_open_dir,
            open_external,
            save_screenshot,
            save_original_image,
            save_note_markdown,
            save_subtitle_text,
            download_enqueue,
            sync_now,
        ])
        .build(context);
    let app = match app {
        Ok(app) => app,
        Err(error) => {
            eprintln!("oh-bilibili 启动失败：{error}");
            std::process::exit(1);
        }
    };
    app.run(|app, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            app.state::<Arc<listening_devices::ListenPower>>().shutdown();
            app.state::<Arc<Engine>>().shutdown();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{lock_profile, resolve_profile_dir, screenshot_stem};
    use std::ffi::OsString;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
    use std::sync::Arc;

    #[test]
    fn 环境变量指定数据目录时覆盖默认路径且空值回退() {
        let fallback = PathBuf::from("/tmp/default-profile");
        let chosen = resolve_profile_dir::<&str>(
            Some(OsString::from("/tmp/custom-profile")),
            Ok(fallback.clone()),
        )
        .unwrap();
        assert_eq!(chosen, PathBuf::from("/tmp/custom-profile"));

        let empty = resolve_profile_dir::<&str>(Some(OsString::new()), Ok(fallback.clone())).unwrap();
        assert_eq!(empty, fallback);

        let absent = resolve_profile_dir::<&str>(None, Ok(fallback.clone())).unwrap();
        assert_eq!(absent, fallback);
    }

    struct TempProfileDir(std::path::PathBuf);

    impl TempProfileDir {
        fn new(tag: &str) -> std::io::Result<Self> {
            static SEQ: AtomicU64 = AtomicU64::new(0);
            let n = SEQ.fetch_add(1, Ordering::Relaxed);
            let dir = std::env::temp_dir().join(format!(
                "oh-bilibili-{tag}-{}-{n}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir)?;
            Ok(Self(dir))
        }
    }

    impl Drop for TempProfileDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn 同一个资料目录只能打开一个实例() -> std::io::Result<()> {
        let dir = TempProfileDir::new("profile-lock")?;
        let lock = lock_profile(&dir.0)?;
        let second = lock_profile(&dir.0);
        assert!(matches!(second, Err(error) if error.kind() == std::io::ErrorKind::WouldBlock));
        drop(lock);
        drop(lock_profile(&dir.0)?);
        Ok(())
    }

    #[test]
    fn 同一个资料目录解锁时不受并发子进程影响() -> std::io::Result<()> {
        struct SpawnerGuard {
            stop: Arc<AtomicBool>,
            handle: Option<std::thread::JoinHandle<()>>,
        }
        impl Drop for SpawnerGuard {
            fn drop(&mut self) {
                self.stop.store(true, Ordering::Relaxed);
                if let Some(handle) = self.handle.take() {
                    let _ = handle.join();
                }
            }
        }

        let dir = TempProfileDir::new("profile-lock-spawn")?;
        let stop = Arc::new(AtomicBool::new(false));
        let worker_stop = stop.clone();
        let _spawner = SpawnerGuard {
            stop,
            handle: Some(std::thread::spawn(move || {
                while !worker_stop.load(Ordering::Relaxed) {
                    #[cfg(windows)]
                    let _ = std::process::Command::new("cmd")
                        .args(["/C", "exit", "0"])
                        .status();
                    #[cfg(not(windows))]
                    let _ = std::process::Command::new("true").status();
                }
            })),
        };
        for _ in 0..50 {
            let lock = lock_profile(&dir.0)?;
            drop(lock);
        }
        Ok(())
    }

    #[test]
    fn 截图文件名去掉路径分隔符与隐形控制字符() {
        assert_eq!(screenshot_stem("a/b:c*?\"<>|"), "a-b-c------");
        assert_eq!(screenshot_stem("a\0\nb"), "a--b");
        assert_eq!(screenshot_stem("  ..  "), "截图");
        assert_eq!(
            screenshot_stem("cover\x7f\u{202A}\u{202B}\u{202C}\u{202D}\u{202E}gnp\u{2066}\u{2067}\u{2068}\u{2069}"),
            "covergnp"
        );
        assert_eq!(screenshot_stem("\x7f\u{202E}\u{2066}"), "截图");
    }

    #[test]
    fn 健康检查仅暴露数据库备份文件名() {
        assert_eq!(
            super::database_backup_basename(std::path::Path::new(
                "/Users/alice/Library/Application Support/dev.bilimusic.app/library.sqlite.corrupt-123"
            ))
            .as_deref(),
            Some("library.sqlite.corrupt-123")
        );
        assert_eq!(
            super::database_backup_basename(std::path::Path::new("library.sqlite.bak")).as_deref(),
            Some("library.sqlite.bak")
        );
        assert_eq!(super::database_backup_basename(std::path::Path::new("/")), None);
    }

    #[test]
    fn webview_导航白名单拦截外部页面与非法协议() {
        let parse = |raw: &str| tauri::Url::parse(raw).unwrap();

        for allowed in [
            "tauri://localhost",
            "tauri://localhost/",
            "tauri://localhost/watch?bvid=BV1xx411c7mD",
            "http://tauri.localhost/",
            "https://tauri.localhost/index.html",
            "about:blank",
        ] {
            assert!(
                super::is_allowed_webview_navigation(&parse(allowed), false),
                "正式版应允许应用内导航：{allowed}"
            );
            assert!(
                super::is_allowed_webview_navigation(&parse(allowed), true),
                "调试版应允许应用内导航：{allowed}"
            );
        }

        for dev_only in [
            "http://127.0.0.1:1420/",
            "http://127.0.0.1:1420/index.html",
            "http://localhost:1420/",
        ] {
            assert!(
                !super::is_allowed_webview_navigation(&parse(dev_only), false),
                "正式版不得允许开发服务器导航：{dev_only}"
            );
            assert!(
                super::is_allowed_webview_navigation(&parse(dev_only), true),
                "调试版应允许开发服务器导航：{dev_only}"
            );
        }

        for blocked in [
            "https://www.bilibili.com/",
            "https://evil.example/phish",
            "http://127.0.0.1:1421/",
            "http://127.0.0.1/",
            "https://127.0.0.1:1420/",
            "http://localhost:3000/",
            "http://tauri.localhost:8080/",
            "https://tauri.localhost:8443/",
            "tauri://localhost:1420/",
            "tauri://evil.localhost/",
            "http://user@tauri.localhost/",
            "http://user:pass@127.0.0.1:1420/",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<h1>x</h1>",
            "about:srcdoc",
            "about:blank?x=1",
        ] {
            assert!(
                !super::is_allowed_webview_navigation(&parse(blocked), false),
                "正式版必须拒绝外部或异常导航：{blocked}"
            );
            assert!(
                !super::is_allowed_webview_navigation(&parse(blocked), true),
                "调试版也必须拒绝外部或异常导航：{blocked}"
            );
        }
    }

    #[test]
    fn 长标题截断时保留编号与时间戳后缀() {
        let long = "这是一段非常非常长的视频标题".repeat(10);
        let note = screenshot_stem(&format!("{long} [BV1xx411c7mD]"));
        assert!(note.chars().count() <= 80);
        assert!(note.ends_with(" [BV1xx411c7mD]"), "实际: {note}");

        let shot_a = screenshot_stem(&format!("{long}-03:45"));
        let shot_b = screenshot_stem(&format!("{long}-1:05:12"));
        assert!(shot_a.chars().count() <= 80);
        assert!(shot_b.chars().count() <= 80);
        assert!(shot_a.ends_with("-03-45"), "实际: {shot_a}");
        assert!(shot_b.ends_with("-1-05-12"), "实际: {shot_b}");
        assert_ne!(shot_a, shot_b);
        let cjk = "中".repeat(90);
        let cjk_stem = screenshot_stem(&format!("{cjk} [BV1xx411c7mD]"));
        assert!(cjk_stem.len() <= 200, "字节长度超限: {}", cjk_stem.len());
        assert!(cjk_stem.ends_with(" [BV1xx411c7mD]"), "实际: {cjk_stem}");
        let emoji = "🎵".repeat(90);
        let emoji_stem = screenshot_stem(&emoji);
        assert!(emoji_stem.len() <= 200, "字节长度超限: {}", emoji_stem.len());
    }

    #[test]
    fn 截图文件名截断后去掉尾部点号与空白并拦截非法图片头() {
        let trailing_dot = format!("{}.tail", "a".repeat(79));
        assert_eq!(screenshot_stem(&trailing_dot), "a".repeat(79));

        let trailing_space = format!("{}   tail", "a".repeat(79));
        assert_eq!(screenshot_stem(&trailing_space), "a".repeat(79));

        let empty_head = format!("... [{}]", "x".repeat(80));
        assert!(!empty_head.is_empty());
        let stemmed = screenshot_stem(&empty_head);
        assert!(!stemmed.starts_with(['.', ' ']) && !stemmed.ends_with(['.', ' ']), "实际: {stemmed:?}");

        assert!(super::validate_screenshot_bytes(b"").is_err());
        assert!(super::validate_screenshot_bytes(b"<html>not a png</html>").is_err());
        assert!(super::validate_screenshot_bytes(b"\x89PNG\r\n\x1a\x00").is_err());
        assert!(super::validate_screenshot_bytes(b"\x89PNG\r\n\x1a\nIHDR").is_ok());
        assert!(super::windows_device_name("COM0"));
        assert!(super::windows_device_name("lpt0.png"));
        assert!(!super::windows_device_name("COM10"));
    }

    #[cfg(windows)]
    #[test]
    fn 截图文件名避开设备名() {
        assert_eq!(screenshot_stem("NUL"), "_NUL");
        assert_eq!(screenshot_stem("COM0"), "_COM0");
        assert_eq!(screenshot_stem("lpt0.png"), "_lpt0.png");
        assert_eq!(screenshot_stem("lpt².截图"), "_lpt².截图");
        assert_eq!(screenshot_stem("COM10"), "COM10");
    }

    #[test]
    fn 原子写入拒绝覆盖已有文件与符号链接() {
        let dir = TempProfileDir::new("atomic-write").unwrap();
        let first = super::write_new_atomic_file(&dir.0, "note", "md", b"first", "笔记").unwrap();
        assert_eq!(first.file_name().and_then(|s| s.to_str()), Some("note.md"));
        let second = super::write_new_atomic_file(&dir.0, "note", "md", b"second", "笔记").unwrap();
        assert_eq!(second.file_name().and_then(|s| s.to_str()), Some("note-2.md"));
        assert_eq!(std::fs::read(&first).unwrap(), b"first");
        assert_eq!(std::fs::read(&second).unwrap(), b"second");

        #[cfg(unix)]
        {
            let target = dir.0.join("outside.md");
            std::fs::write(&target, b"keep").unwrap();
            let link = dir.0.join("linked.md");
            std::os::unix::fs::symlink(&target, &link).unwrap();
            let third =
                super::write_new_atomic_file(&dir.0, "linked", "md", b"new", "笔记").unwrap();
            assert_eq!(
                third.file_name().and_then(|s| s.to_str()),
                Some("linked-2.md")
            );
            assert_eq!(std::fs::read(&target).unwrap(), b"keep");
            assert_eq!(std::fs::read(&third).unwrap(), b"new");
        }
    }

    #[test]
    fn 主窗口统一禁用自动建窗并按数据目录切换隔离存储标识() {
        let mut windows = vec![tauri::utils::config::WindowConfig {
            label: "main".into(),
            create: true,
            ..Default::default()
        }];
        assert!(!super::has_isolated_profile_dir(None));
        assert!(!super::has_isolated_profile_dir(Some(std::ffi::OsStr::new(""))));
        assert!(super::has_isolated_profile_dir(Some(std::ffi::OsStr::new(
            "/tmp/isolated-profile"
        ))));

        let extracted =
            super::take_main_window_config(&mut windows).expect("应取出 main 窗口配置");
        assert_eq!(extracted.label, "main");
        assert!(extracted.create);
        assert!(
            !windows[0].create,
            "必须禁止 Tauri 提前创建默认窗口以统一挂载 on_navigation"
        );
        assert!(super::take_main_window_config(&mut [
            tauri::utils::config::WindowConfig {
                label: "other".into(),
                create: true,
                ..Default::default()
            }
        ])
        .is_none());

        let dir_a = TempProfileDir::new("webview-id-a").unwrap();
        let dir_b = TempProfileDir::new("webview-id-b").unwrap();
        let id_a1 = super::webview_store_id(&dir_a.0);
        let id_a2 = super::webview_store_id(&dir_a.0);
        let id_b = super::webview_store_id(&dir_b.0);
        assert_eq!(id_a1, id_a2);
        assert_ne!(id_a1, id_b);
        assert_eq!(id_a1[6] & 0xf0, 0x50, "应符合 RFC 4122 version 位");
        assert_eq!(id_a1[8] & 0xc0, 0x80, "应符合 RFC 4122 variant 位");

        #[cfg(unix)]
        {
            let link = dir_b.0.join("alias-to-a");
            std::os::unix::fs::symlink(&dir_a.0, &link).unwrap();
            assert_eq!(super::webview_store_id(&link), id_a1);
        }
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    #[test]
    fn 终止信号标志消费后自动复位() {
        super::SIGNAL_EXIT_REQUESTED.store(false, Ordering::Release);
        assert!(!super::take_signal_exit());
        super::handle_termination_signal(15);
        assert!(super::take_signal_exit());
        assert!(!super::take_signal_exit());
    }
}
