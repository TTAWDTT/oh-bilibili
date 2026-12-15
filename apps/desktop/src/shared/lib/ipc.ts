import type { DiscoveryRegion } from './discoveryRegions'
import { invoke } from '@tauri-apps/api/core'
import type { CommentPage, Followed, PlayMode, WatchContinuation, WatchProgress, WatchView,
  AuthSnapshot,
  DownloadView,
  LyricDoc,
  PlayerSnapshot,
  Playlist,
  QrChallenge,
  QrStatus,
  QueueView,
  SleepTimer,
  PopularPage,
  PreciousView,
  RepeatMode,
  SearchPage,
  SeasonFollowDetail,
  SeasonFollowOpen,
  SeasonFollowRefresh,
  SeasonFollowSummary,
  SeasonView,
  Track,
} from './contract'
import { mockInvoke } from './mock'
import { isTauri } from './runtime'
import type { ThemePreference } from './theme'
import { clearLegacyHistory, readLegacyWatchProgress } from './legacyWatchProgress'

export type Health = {
  ok: boolean
  version: string
  engine: string
  platform: string
  database_backup?: string | null
}

type Args = Record<string, unknown>

async function call<T>(command: string, args: Args): Promise<T> {
  return isTauri ? invoke<T>(command, args) : (mockInvoke(command, args) as Promise<T>)
}

export function themePreference(mode: ThemePreference | null): Promise<ThemePreference> {
  return call<ThemePreference>('theme_preference', { mode })
}

export function showMainWindow(): Promise<void> {
  return call<void>('show_main_window', {})
}

export function listenAwake(enabled: boolean | null): Promise<boolean> {
  return call<boolean>('listen_awake', { enabled })
}

export function doubleClickIntervalMs(): Promise<number> {
  return call<number>('double_click_interval_ms', {})
}

export function health(): Promise<Health> {
  if (isTauri) return invoke<Health>('health')
  return Promise.resolve({ ok: true, version: '0.1.0', engine: 'browser-mock', platform: 'web' })
}

export async function searchPage(
  query: string,
  page: number,
  order?: string,
  partitionIds?: number[],
  duration?: number,
): Promise<SearchPage> {
  return call<SearchPage>('search_page', {
    query,
    page,
    order,
    // 只取第一个当作一级分区 id（B 站 tids 的含义），空数组表示全站
    partition_ids: partitionIds && partitionIds.length > 0 ? [partitionIds[0]] : [],
    duration: duration === undefined ? null : duration,
  })
}

export async function searchQ(...args: Parameters<typeof searchPage>): Promise<Track[]> {
  return (await searchPage(...args)).tracks
}

export function playerState(): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('player_state', {})
}

export function playerPlay(key: string): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('player_play', { key })
}

export function playerPlayLocal(key: string): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('player_play_local', { key })
}

export type PlaybackResume = { page: number; position_ms: number }

export function playerPlayContext(keys: string[], index: number, resume?: PlaybackResume): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('player_play_context', { keys, index, resume })
}

export function playerPlayQueueIndex(index: number): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('player_play_queue_index', { index })
}

export function playerPlayLocalContext(keys: string[], index: number): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('player_play_local_context', { keys, index })
}

/** 只暂停；已经在暂停时什么也不做。离开观看页用它收声音。 */
export function playerPause(): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('player_pause', {})
}

export function playerToggle(): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('player_toggle', {})
}

export function playerNext(): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('player_next', {})
}

export function playerPrev(): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('player_prev', {})
}

export function playerSeek(positionMs: number): Promise<PlayerSnapshot> {
  // 进度条给的是「比例 × 时长」，天然带小数；Rust 侧是 u64，带小数过去
  // 整条命令会被拒（实测拖到 100% 就弹「invalid type: floating point」）。
  // 单位换算是这里的边界，四舍五入一次就够了。
  return call<PlayerSnapshot>('player_seek', { position_ms: Math.max(0, Math.round(positionMs)) })
}

export function playerReplay(): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('player_replay', {})
}

/** 设置播放倍速 0.5..2.0。 */
export function playerSetSpeed(speed: number, importDefault = false): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('player_speed', { speed, import_default: importDefault })
}

export function playerAudioEffect(effect: 'normalize' | 'voice', enabled: boolean): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('player_audio_effect', { effect, enabled })
}

export function playerHoldSpeed(held: boolean): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('player_hold_speed', { held })
}

export function playerVolume(volume: number): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('player_volume', { volume })
}

export function playerRepeat(mode: RepeatMode): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('player_repeat', { mode })
}

/** 睡眠定时：传 null 取消。 */
export function playerSleep(timer: SleepTimer | null): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('player_sleep', {
    ends_at_ms: timer?.kind === 'minutes' ? timer.ends_at_ms : null,
    end_of_track: timer?.kind === 'end_of_track',
  })
}

export function playerShuffle(on: boolean): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('player_shuffle', { on })
}

export function queueAppend(tracks: Track[]): Promise<QueueView> {
  return call<QueueView>('queue_append', { tracks })
}

export function queueState(): Promise<QueueView> {
  return call<QueueView>('queue_state', {})
}

/** 从队列移除一首。 */
export function queueRemove(key: string): Promise<QueueView> {
  return call<QueueView>('queue_remove', { key })
}

/** 清空队列。 */
export function queueClear(): Promise<QueueView> {
  return call<QueueView>('queue_clear', {})
}

/** 撤销最近一次清空。 */
export function queueUndoClear(): Promise<QueueView> {
  return call<QueueView>('queue_undo_clear', {})
}

/** 队列恢复进度 (已补, 总数)；没有在恢复时为 null。 */
export function queueRestoreProgress(): Promise<[number, number] | null> {
  return call<[number, number] | null>('queue_restore_progress', {})
}

export function queueMove(from: string, before: string | null): Promise<QueueView> {
  return call<QueueView>('queue_move', { from, to: before })
}

export function libraryPlaylists(): Promise<Playlist[]> {
  return call<Playlist[]>('library_playlists', {})
}

export function libraryCreate(name: string): Promise<Playlist> {
  return call<Playlist>('library_create', { name })
}

export function libraryAdd(playlistId: number, key: string): Promise<null> {
  return call<null>('library_add', { playlist_id: playlistId, key })
}

export function libraryRename(playlistId: number, name: string): Promise<Playlist> {
  return call<Playlist>('library_rename', { playlist_id: playlistId, name })
}

export function libraryDelete(playlistId: number): Promise<null> {
  return call<null>('library_delete', { playlist_id: playlistId })
}

export function libraryRemoveTrack(playlistId: number, key: string): Promise<null> {
  return call<null>('library_remove_track', { playlist_id: playlistId, key })
}

export function libraryReorder(
  playlistId: number,
  key: string,
  beforeKey: string | null,
): Promise<Track[]> {
  return call<Track[]>('library_reorder', {
    playlist_id: playlistId,
    key,
    before_key: beforeKey,
  })
}

export type SearchGroup = { label: string; tracks: Track[] }
export type LocalSearchCatalog = {
  library: { track: Track; in_history: boolean; page: number | null; position_ms: number; downloaded: boolean }[]
  seasons: SearchGroup[]
  cloud: SearchGroup[] | null
  cloud_changed: boolean
  note_tracks: Track[]
}

export function localSearchCatalog(noteKeys: string[]): Promise<LocalSearchCatalog> {
  return call<LocalSearchCatalog>('local_search_catalog', { note_keys: noteKeys })
}

export function saveLocalSearchCloud(mid: number, groups: SearchGroup[]): Promise<void> {
  return call<void>('save_local_search_cloud', { mid, groups })
}

export type HistoryEntry = {
  id: number
  track: Track
  played_at: number
  position_ms: number
  page_no?: number | null
  page_duration_ms?: number | null
}

/** 带播放时间的历史。翻页传上一页最旧一条的 (played_at, id) 作为边界。 */
export async function libraryHistoryTimed(
  limit: number,
  before?: { played_at: number; id: number },
): Promise<HistoryEntry[]> {
  await prepareWatchProgress()
  return call<HistoryEntry[]>('library_history_timed', {
    limit,
    before_played_at: before?.played_at ?? null,
    before_id: before?.id ?? null,
  })
}

/** 某条视频上次看到的位置。没看过返回 null，和「看过但从 0 开始」区分开。 */
export function historyPosition(key: string): Promise<number | null> {
  return call<number | null>('history_position', { key })
}

/** 批量查历史进度：[key, position_ms]。右栏推荐用它画看过的进度条。 */
export async function historyPositions(keys: string[]): Promise<[string, number][]> {
  await prepareWatchProgress()
  return call<[string, number][]>('history_positions', { keys })
}

let watchProgressReady: Promise<void> | undefined

export function prepareWatchProgress(): Promise<void> {
  watchProgressReady ??= Promise.resolve().then(async () => {
    const { records, keys } = readLegacyWatchProgress()
    if (keys.length === 0) return
    await call<void>('import_watch_progress', { legacy: records })
    for (const key of keys) localStorage.removeItem(key)
  }).catch(() => { watchProgressReady = undefined })
  return watchProgressReady
}

export async function watchProgress(keys: string[]): Promise<Record<string, WatchProgress>> {
  await prepareWatchProgress()
  return call<Record<string, WatchProgress>>('watch_progress', { keys })
}

export async function historyDelete(key: string): Promise<null> {
  await prepareWatchProgress()
  const result = await call<null>('history_delete', { key })
  clearLegacyHistory(key)
  return result
}

export async function historyClear(): Promise<null> {
  await prepareWatchProgress()
  const result = await call<null>('history_clear', {})
  clearLegacyHistory()
  return result
}

export function libraryHistory(limit: number): Promise<Track[]> {
  return call<Track[]>('library_history', { limit })
}

export function libraryTracks(playlistId: number): Promise<Track[]> {
  return call<Track[]>('library_tracks', { playlist_id: playlistId })
}

export function likeSet(key: string, liked: boolean): Promise<null> {
  return call<null>('like_set', { key, liked })
}

export function favSet(key: string, faved: boolean, folderId?: number | null): Promise<null> {
  return call<null>('fav_set', { key, faved, folder_id: folderId ?? null })
}

export function lyricsGet(key: string): Promise<LyricDoc> {
  return call<LyricDoc>('lyrics_get', { key })
}

export type AuthorCard = {
  banner?: string | null
  banner_small?: string | null
  following_count?: number | null
  dress?: {
    pendant: string | null
    pendant_name: string | null
    nameplate: { name: string; image: string; small: string | null; condition: string | null } | null
    membership: { label: string | null; image: string | null; animated: string | null; nickname_color: string | null } | null
  }
  name: string
  face: string
  fans: number | null
  sign: string
  official: string | null
  /** 0 个人、1 机构；null 未认证。 */
  official_type?: number | null
  level: number
  /** 大会员。 */
  vip?: boolean
  videos: number | null
  likes: number | null
}

/** UP 主名片：粉丝数、签名、认证。 */
export function authorCard(mid: number): Promise<AuthorCard> {
  return call<AuthorCard>('author_card', { mid })
}

export type SpaceRoom = { id: number; title: string | null; cover: string | null; live: boolean; looping: boolean }
export type SpaceProfile = {
  official_icon: string | null
  fans_medal: { name: string; level: number; background: string | null; color: string | null } | null
  charging: { url: string; icon: string | null; count: number | null } | null
  sex: string | null
  birthday: string | null
  profession: string | null
  school: string | null
}
export type WallMedal = { name: string; level: number; creator: string | null }
export type SpaceMedalWall = { status: 'public'; items: WallMedal[] } | { status: 'private' | 'wearing_only' }
export function spaceMedalWall(mid: number): Promise<SpaceMedalWall> {
  return call<SpaceMedalWall>('space_medal_wall', { mid })
}
export function spaceNotice(mid: number): Promise<string | null> {
  return call<string | null>('space_notice', { mid })
}
export function spaceRoom(mid: number): Promise<SpaceRoom | null> {
  return call<SpaceRoom | null>('space_room', { mid })
}
export function spaceProfile(mid: number): Promise<SpaceProfile> {
  return call<SpaceProfile>('space_profile', { mid })
}

export type FavFolder = { id: number; title: string; count: number; cover: string | null }

/** 当前账号的收藏夹。 */
export function favFolders(all = false): Promise<FavFolder[]> {
  return call<FavFolder[]>('fav_folders', { all })
}

/** 收藏夹列表页的四宫格封面。 */
export function favCovers(folderId: number, limit = 4): Promise<string[]> {
  return call<string[]>('fav_covers', { folder_id: folderId, limit })
}

/** 我赞过的视频（账号里的真实点赞）。 */
export function likedVideos(): Promise<Track[]> {
  return call<Track[]>('liked_videos', {})
}

/** 视频标签。 */
export function videoTags(key: string): Promise<string[]> {
  return call<string[]>('video_tags', { key })
}

/** 评论表情面板：代号 → 图片。 */
export function commentEmotes(): Promise<[string, string][]> {
  return call<[string, string][]>('comment_emotes', {})
}

export type UserHit = {
  mid: number
  name: string
  face: string | null
  fans: number
  videos: number
  sign: string
  level: number
  /** 0 个人认证、1 机构认证；null 表示未认证。 */
  official?: number | null
  verify?: string
  live?: boolean
}

/** 搜 UP 主。 */
export function searchUsers(keyword: string, page = 1): Promise<UserHit[]> {
  return call<UserHit[]>('search_users', { keyword, page })
}

/** 排行榜。rid=0 是全站。 */
export function ranking(rid = 0): Promise<Track[]> {
  return call<Track[]>('ranking', { rid })
}

let regionCatalog: Promise<DiscoveryRegion[]> | undefined

export function discoveryRegions(): Promise<DiscoveryRegion[]> {
  return regionCatalog ??= call<DiscoveryRegion[]>('discovery_regions', {}).catch((error) => {
    regionCatalog = undefined
    throw error
  })
}

export function discoveryRegionFeed(rid: number, page = 1): Promise<Track[]> {
  return call<Track[]>('discovery_region_feed', { rid, page })
}

/** 直播推荐位的一张卡。 */
export type LiveRoom = {
  room_id: number
  title: string
  uname: string
  face: string | null
  cover: string | null
  area: string
  online: number
  url: string
}

/** 番剧排行的一条。 */
export type Bangumi = {
  season_id: number
  title: string
  cover: string | null
  rank: number
  rating: string
  index_show: string
  play_text: string
  url: string
}

/** 正在直播的房间。直播流本机解不了，点开交给系统浏览器。 */
export function liveRooms(count = 6, page = 1): Promise<LiveRoom[]> {
  return call<LiveRoom[]>('live_rooms', { count, page })
}

/** 番剧时间表的一天。 */
export type BangumiDay = {
  date: string
  /** 1=周一 … 7=周日 */
  weekday: number
  today: boolean
  episodes: {
    season_id: number
    title: string
    cover: string | null
    pub_index: string
    pub_time: string
    url: string
  }[]
}

/** 一周的番剧更新表。 */
export function bangumiTimeline(): Promise<BangumiDay[]> {
  return call<BangumiDay[]>('bangumi_timeline', {})
}

/** 番剧排行。 */
export function bangumiRank(count = 6, seasonType = 1): Promise<Bangumi[]> {
  return call<Bangumi[]>('bangumi_rank', { count, season_type: seasonType })
}

/** 当前账号的追番，每页 20 条。 */
export function followedBangumi(page = 1): Promise<[Bangumi[], number]> {
  return call<[Bangumi[], number]>('followed_bangumi', { page })
}

/** 综合热门。一次 50 条，`no_more` 表示是否到底；每条带 B 站的小标签。 */
export function popular(page = 1): Promise<PopularPage> {
  return call<PopularPage>('popular', { page })
}

/** 入站必刷。一次取完，每条带一句 B 站写的推荐语。 */
export type WeeklyIssue = {
  number: number
  subject: string
  name: string
}

export type WeeklyPage = {
  subject: string
  label: string
  tracks: Track[]
  /** 每条的推荐语，按曲目 key 对齐。 */
  notes: Record<string, string>
}

/** 每周必看的期数列表。 */
export function weeklyIssues(): Promise<WeeklyIssue[]> {
  return call<WeeklyIssue[]>('weekly_issues', {})
}

/** 每周必看某一期的片单。 */
export function weeklyIssue(number: number): Promise<WeeklyPage> {
  return call<WeeklyPage>('weekly_issue', { number })
}

export function precious(): Promise<PreciousView> {
  return call<PreciousView>('precious', {})
}

/** 一条字幕：出现在 `at_ms`，`end_ms` 之后不该再显示。 */
export type SubtitleCue = { at_ms: number; end_ms: number; text: string }

export type SubtitleTrack = { lan: string; label: string }

/** 观看页元信息：在看人数 + 可用字幕轨（后端一次请求拿齐）。 */
export type WatchMeta = {
  online: number
  subtitles: SubtitleTrack[]
  /** UP 主设的播放器章节；`at_ms` 已从接口的秒换算成毫秒。 */
  chapters: { at_ms: number; title: string }[]
}

export function watchMeta(key: string, cid: number): Promise<WatchMeta> {
  return call<WatchMeta>('watch_meta', { key, cid })
}

/** B 站给这条视频生成的 AI 总结；没有总结的稿件返回 null。 */
export type SummaryPoint = { at_ms: number; content: string }
export type SummarySection = { title: string; at_ms: number; points: SummaryPoint[] }
export type VideoSummary = { summary: string; outline: SummarySection[] }

export function watchSummary(
  key: string,
  cid: number,
  upMid: number,
): Promise<VideoSummary | null> {
  return call<VideoSummary | null>('watch_summary', { key, cid, up_mid: upMid })
}

/** 取一条字幕轨的全部台词；`lan` 为空时后端优先中文。 */
export function watchSubtitles(key: string, lan: string | null, cid?: number): Promise<SubtitleCue[]> {
  return call<SubtitleCue[]>('watch_subtitles', { key, lan, cid })
}

/** 进度条悬停预览：一张切成 columns×rows 的雪碧图 + 每格对应的秒数。 */
export type VideoShots = {
  images: string[]
  index: number[]
  columns: number
  rows: number
  tile_w: number
  tile_h: number
}

export function videoShots(key: string, cid: number): Promise<VideoShots> {
  return call<VideoShots>('video_shots', { key, cid })
}

/** 某个收藏夹里的曲目。 */
export type FavTrackPage = { tracks: Track[]; has_more: boolean }

export function favTracks(folderId: number, page = 1): Promise<FavTrackPage> {
  return call<FavTrackPage>('fav_tracks', { folder_id: folderId, page })
}

/** 从指定收藏夹移出。 */
export function unfavFrom(key: string, folderId: number): Promise<null> {
  return call<null>('unfav_from', { key, folder_id: folderId })
}

/** 只移除下载记录，不碰磁盘。 */
export function downloadRemoveRecord(key: string): Promise<DownloadView[]> {
  return call<DownloadView[]>('download_remove_record', { key })
}

/** 取消排队中或下载中的任务，并清理临时文件。 */
export function downloadCancel(key: string): Promise<DownloadView[]> {
  return call<DownloadView[]>('download_cancel', { key })
}

/** 用户确认后删除本地音频文件，并移除记录。 */
export function downloadDeleteAudio(key: string): Promise<DownloadView[]> {
  return call<DownloadView[]>('download_delete_audio', { key })
}

/** 在文件管理器里定位这个文件。 */
export function downloadReveal(key: string): Promise<null> {
  return call<null>('download_reveal', { key })
}

export function openExternal(url: string): Promise<null> {
  return call<null>('open_external', { url })
}

/** 把播放器截图写到 ~/Pictures/oh-bilibili，返回落盘路径。 */
export function saveScreenshot(png: number[], name: string): Promise<string> {
  return call<string>('save_screenshot', { bytes: png, name })
}

export function saveOriginalImage(url: string): Promise<string> {
  return call<string>('save_original_image', { url })
}

export function saveNoteMarkdown(name: string, content: string): Promise<string> {
  return call<string>('save_note_markdown', { name, content })
}

/** 把字幕写成 SRT 或纯文本，放到 ~/Documents/oh-bilibili，返回落盘路径。 */
export function saveSubtitleText(name: string, content: string, extension: 'srt' | 'txt'): Promise<string> {
  return call<string>('save_subtitle_text', { name, content, extension })
}

/** 加入或移出稍后再看。 */
export function watchLaterSet(key: string, on: boolean): Promise<null> {
  return call<null>('watch_later_set', { key, on })
}

/** 关注或取关 UP 主。 */
export function followSet(mid: number, on: boolean): Promise<null> {
  return call<null>('follow_set', { mid, on })
}

/** 在文件管理器里打开下载目录。 */
export function downloadOpenDir(): Promise<null> {
  return call<null>('download_open_dir', {})
}

/** 当前账号有没有关注这个 UP 主。 */
export function relationFollowed(mid: number): Promise<boolean> {
  return call<boolean>('relation_followed', { mid })
}

/** 批量查关注状态，顺序与入参一致。 */
export function relationFollowedMany(mids: number[]): Promise<[number, boolean][]> {
  return call<[number, boolean][]>('relation_followed_many', { mids })
}

/** 发评论。root 与 parent 都为空时是评论，否则是回复。 */
export function commentAdd(
  key: string,
  text: string,
  root?: string,
  parent?: string,
): Promise<string> {
  return call<string>('comment_add', { key, text, root, parent })
}

/** 删掉自己发的一条评论。 */
export function commentDel(key: string, rpid: string): Promise<null> {
  return call<null>('comment_del', { key, rpid })
}

/** 给一条评论点赞或取消点赞。 */
export function commentLike(key: string, rpid: string, like: boolean): Promise<null> {
  return call<null>('comment_like', { key, rpid, like })
}

/** 点踩 / 取消点踩一条评论。 */
export function commentHate(key: string, rpid: string, hate: boolean): Promise<null> {
  return call<null>('comment_hate', { key, rpid, hate })
}

/** 投币。count 1 或 2；also_like 为真时同时点赞（一键三连）。 */
/** 批量读互动状态：[key, liked, faved, coin][]。 */
export function relationStates(keys: string[]): Promise<[string, boolean, boolean, number][]> {
  return call<[string, boolean, boolean, number][]>('relation_states', { keys })
}

export function coinAdd(key: string, count: number, alsoLike: boolean): Promise<null> {
  return call<null>('coin_set', { key, count, also_like: alsoLike })
}

/** 视频详情元信息。 */
export function videoMeta(key: string): Promise<import('./contract').VideoMeta> {
  return call<import('./contract').VideoMeta>('video_meta', { key })
}

export type InboxTags = { category: string | null; season: { id: number; title: string } | null }

export function inboxTags(key: string): Promise<InboxTags> {
  return call<InboxTags>('inbox_tags', { key })
}

/** 简介里的站内素材预览：标题、封面与 UP。 */
export function videoBrief(key: string): Promise<Track> {
  return call<Track>('video_brief', { key })
}

/** 这一稿所属的合集目录；没有合集时为 null。 */
export function seasonOf(key: string): Promise<SeasonView | null> {
  return call<SeasonView | null>('season_of', { key })
}

export function seasonFollowList(): Promise<SeasonFollowSummary[]> {
  return call<SeasonFollowSummary[]>('season_follow_list', {})
}

export function seasonFollow(key: string): Promise<SeasonFollowDetail> {
  return call<SeasonFollowDetail>('season_follow', { key })
}

export function seasonFollowRemove(id: number): Promise<SeasonFollowSummary[]> {
  return call<SeasonFollowSummary[]>('season_follow_remove', { id })
}

export function seasonFollowRefreshAll(): Promise<SeasonFollowRefresh> {
  return call<SeasonFollowRefresh>('season_follow_refresh_all', {})
}

export function seasonFollowOpen(id: number): Promise<SeasonFollowOpen> {
  return call<SeasonFollowOpen>('season_follow_open', { id })
}

export function seasonFollowAck(id: number, episodeKeys: string[]): Promise<SeasonFollowSummary[]> {
  return call<SeasonFollowSummary[]>('season_follow_ack', { id, episode_keys: episodeKeys })
}

export function seasonFollowDownloadRemaining(id: number): Promise<number> {
  return call<number>('season_follow_download_remaining', { id })
}

export function seasonFollowDownloadActive(id: number): Promise<boolean> {
  return call<boolean>('season_follow_download_active', { id })
}

/** 相关推荐。 */
export function related(key: string): Promise<Track[]> {
  return call<Track[]>('related', { key })
}

/** 带颜色的弹幕：时间、文本、十进制 RGB。 */
/** 发一条弹幕，落在 progress_ms 这一刻。 */
/** `mode`：1 滚动、4 底部、5 顶部；`color` 是十进制 RGB。 */
export function danmakuSend(
  key: string,
  text: string,
  progressMs: number,
  mode = 1,
  color = 0xffffff,
  cid?: number,
): Promise<null> {
  return call<null>('danmaku_send', { key, text, progress_ms: progressMs, mode, color, cid })
}

/** 一条弹幕。`mode` 是位置：1 滚动、4 底部、5 顶部。 */
export type DanmakuLine = { secs: number; text: string; color: number; mode: number }

export function danmakuColored(key: string, cid?: number): Promise<DanmakuLine[]> {
  return call<DanmakuLine[]>('danmaku_colored', { key, cid })
}

/** 弹幕密度曲线，用来画高能进度条。 */
export function danmakuHeat(key: string, buckets: number, cid?: number): Promise<number[]> {
  return call<number[]>('danmaku_heat', { key, buckets, cid })
}

/** 切换看/听。从看到听时传画面当前位置。 */
export function setMode(mode: PlayMode, atMs?: number, key?: string, continuation?: WatchContinuation): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('set_mode', { mode, at_ms: atMs ?? null, key: key ?? null, continuation })
}

export function closeWatch(key?: string, session?: string): Promise<PlayerSnapshot> {
  return call<PlayerSnapshot>('close_watch', { key: key ?? null, session: session ?? null })
}

/** UP 主投稿。返回 (列表, 总数)。`order`：pubdate 最新、click 最多播放、stow 最多收藏。 */
export function spaceVideos(
  mid: number,
  page: number,
  order: 'pubdate' | 'click' | 'stow' = 'pubdate',
  keyword = '',
): Promise<[Track[], number]> {
  return call<[Track[], number]>('space_videos', { mid, page, order, keyword })
}

export type CatalogKind = 'opus' | 'articles' | 'reading_lists' | 'audio' | 'courses' | 'reservations'
  | 'created' | 'collected' | 'anime' | 'cinema' | 'tags' | 'games' | 'coins' | 'likes'
export type CatalogChild = { kind: 'reading_list' | 'folder'; id: number } | { kind: 'subscribed_season'; id: number; owner: number }
export type CatalogItem = {
  title: string; cover: string | null; detail: string | null
  destination: CatalogChild | { kind: 'web'; url: string } | { kind: 'video'; track: Track }
    | { kind: 'search'; keyword: string } | { kind: 'reservation'; mid: number; starts_at: number | null } | { kind: 'unavailable' }
}
export type CatalogPage = { status: 'private' }
  | { status: 'public'; items: CatalogItem[]; more: boolean; offset: string | null }
export function spaceCatalogOrder(mid: number): Promise<number[]> {
  return call<number[]>('space_catalog_order', { mid })
}
export function spaceCatalog(mid: number, catalog: { kind: CatalogKind } | CatalogChild, page: number, offset?: string | null): Promise<CatalogPage> {
  return call<CatalogPage>('space_catalog', { mid, catalog, page, offset: offset ?? null })
}

export type SpaceCollection = { id: number; kind: 'season' | 'series'; name: string; cover: string | null; total: number }
export function spacePicks(mid: number, kind: 'pinned' | 'masterpieces'): Promise<Track[]> {
  return call<Track[]>('space_picks', { mid, kind })
}
export function spaceCollections(mid: number, page: number): Promise<[SpaceCollection[], number]> {
  return call<[SpaceCollection[], number]>('space_collections', { mid, page })
}
export function spaceCollectionWorks(mid: number, kind: SpaceCollection['kind'], id: number, page: number): Promise<[Track[], number]> {
  return call<[Track[], number]>('space_collection_works', { mid, kind, id, page })
}

/** UP 主粉丝与关注数。 */
export function spaceStat(mid: number): Promise<[number, number]> {
  return call<[number, number]>('space_stat', { mid })
}

/** 我关注的人。返回 (列表, 总数)。 */
export function following(page: number): Promise<[Followed[], number]> {
  return call<[Followed[], number]>('following', { page })
}

/** 稍后再看列表。 */
export type WatchLaterEntry = Track & { progress_seconds?: number | null }

export function watchLaterList(): Promise<WatchLaterEntry[]> {
  return call<WatchLaterEntry[]>('watch_later_list', {})
}

/** 首页推荐。风控拒绝时返回空列表。 */
export function homeFeed(fresh: number): Promise<Track[]> {
  return call<Track[]>('home_feed', { fresh })
}

export type DynamicNode =
  | { kind: 'text' | 'topic'; text: string }
  | { kind: 'emoji'; text: string; image: string }
  | { kind: 'mention'; text: string; mid: number }
  | { kind: 'video'; text: string; bvid: string }
  | { kind: 'link'; text: string; url: string }

export type DynamicAttachment = {
  label: string; title: string; detail: string; cover: string | null; url: string; ends_at: number | null
}

export type DynamicItem = {
  id: string
  kind: 'video' | 'opus' | 'forward' | 'article' | 'live'
  mid: number
  author: string
  face: string
  /** 0 个人认证、1 机构认证；null 未认证。 */
  official: number | null
  /** 大会员。 */
  vip: boolean
  pub_time: string
  pub_ts: number
  nodes?: DynamicNode[]
  pinned?: boolean
  decoration?: {
    name: string; image: string; large: string | null; number: string | null; color: string | null; url: string | null
  } | null
  attachment?: DynamicAttachment | null
  text: string
  bvid: string
  title: string
  cover: string
  images: string[]
  duration_ms: number | null
  views: number
  danmaku: number
  /** 专栏稿件的 cv 号，kind 为 article 时才有。 */
  article_id?: string
  /** 直播推荐卡片的房间号，kind 为 live 时才有。 */
  room_id?: number
  /** 直播分区名，kind 为 live 时才有。 */
  live_area?: string
  /** 转发动态里实际可读的被转条目。 */
  orig?: DynamicItem | null
  forwards: number
  comments: number
  likes: number
}

export type DynamicPage = {
  items: DynamicItem[]
  offset: string
  has_more: boolean
}

/** 关注动态。`offset` 是上一页返回的游标。 */
export function dynamicFeed(offset?: string | null): Promise<DynamicPage> {
  return call<DynamicPage>('dynamic_feed', { offset: offset ?? null })
}

export function spaceDynamics(mid: number, offset: string | null): Promise<DynamicPage> {
  return call<DynamicPage>('space_dynamics', { mid, offset })
}

export type MessageKind = 'reply' | 'at' | 'like'

export type DirectPeer = { mid: number; name: string; avatar: string }
export type DirectSession = DirectPeer & { preview: string; at: number; unread: number }
export type DirectCard = { title: string; cover: string | null; url: string | null; description: string | null; author: string | null }
export type DirectMessage = { id: string; sender_mid: number; text: string; image: string | null; cards?: DirectCard[]; emotes?: [string, string][]; at: number }
export type DirectPage<T> = { items: T[]; next_cursor: string | null }

export type DirectSessionPage = DirectPage<DirectSession>

export function directSessions(cursor: string | null): Promise<DirectSessionPage> {
  return call<DirectSessionPage>('direct_sessions', { cursor })
}

export type DirectHistoryPage = DirectPage<DirectMessage> & {
  latest_seqno: string | null; latest_at: number | null
  withdrawals: { target_id: string; remove: boolean }[]
}

export function directHistory(mid: number, cursor: string | null): Promise<DirectHistoryPage> {
  return call<DirectHistoryPage>('direct_history', { mid, cursor })
}

export function directAck(mid: number, seqno: string): Promise<void> {
  return call<void>('direct_ack', { mid, seqno })
}

export function sendDirectText(mid: number, text: string): Promise<DirectMessage> {
  return call<DirectMessage>('send_direct_text', { mid, text })
}

export async function sendDirectImage(mid: number, file: File): Promise<DirectMessage> {
  const encoded = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(new Error('无法读取图片'))
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
    reader.readAsDataURL(file)
  })
  return call<DirectMessage>('send_direct_image', { mid, mime: file.type, encoded })
}

export type MessageUser = {
  mid: number
  name: string
  avatar: string
}

export type MessageMention = {
  mid: number
  name: string
}

export type MessageItem = {
  id: string
  kind: MessageKind
  users: MessageUser[]
  title: string
  cover: string | null
  url: string
  bvid: string | null
  quote: string
  at: number
  count: number
  mentions: MessageMention[]
}

export type MessagePage = {
  items: MessageItem[]
  page: number
  has_more: boolean
  next_cursor: string | null
}

export type MessageUnread = {
  direct: number
  reply: number
  at: number
  like: number
  total: number
}

export function messageUnread(): Promise<MessageUnread> {
  return call<MessageUnread>('message_unread', {})
}

export function messages(kind: MessageKind, cursor: string | null, page: number): Promise<MessagePage> {
  return call<MessagePage>('messages', { kind, cursor, page })
}

/** 取一页评论。 */
export function watchComments(key: string, cursor: string | null, hot = true): Promise<CommentPage> {
  return call<CommentPage>('watch_comments', { key, cursor, hot })
}

/** 取一页楼中楼。`root` 是一级评论的 rpid；`cursor` 是上一页的 next，第一页传 null。 */
export function watchReplies(key: string, root: string, cursor: string | null): Promise<CommentPage> {
  return call<CommentPage>('watch_replies', { key, root, cursor })
}

/** 取一页「查看对话」。`root` 是一级评论，`dialog` 是分支里的二级评论。 */
export function watchDialog(
  key: string,
  root: string,
  dialog: string,
  cursor: string | null,
): Promise<CommentPage> {
  return call<CommentPage>('watch_dialog', { key, root, dialog, cursor })
}

/** 热搜榜的一条。`keyword` 是真正要搜的词，`label` 是展示名。 */
export type HotSearchItem = {
  keyword: string
  label: string
  icon: string
  heat: number
}

export function searchSuggest(term: string): Promise<string[]> {
  return call<string[]>('search_suggest', { term })
}

/** 搜索页热搜榜。游客可用；失败时返回空表。 */
export function hotSearch(): Promise<HotSearchItem[]> {
  return call<HotSearchItem[]>('hot_search', {})
}

/** 打开观看页。返回的清单地址指向本机代理，不含任何远端地址。 */
export async function watchOpen(
  key: string,
  page?: number,
  resumeAt?: number,
  { paused = false, preserveListenQueue = false, continueAudio = false, backupLine = false, refreshMedia = false, signal, session }: {
    session?: string
    signal?: AbortSignal
    backupLine?: boolean
    paused?: boolean
    preserveListenQueue?: boolean
    continueAudio?: boolean
    refreshMedia?: boolean
  } = {},
): Promise<WatchView> {
  await prepareWatchProgress()
  signal?.throwIfAborted()
  return call<WatchView>('watch_open', {
    key,
    page: page ?? null,
    resume_at: resumeAt ?? null,
    paused,
    preserve_listen_queue: preserveListenQueue,
    continue_audio: continueAudio,
    backup_line: backupLine,
    refresh_media: refreshMedia,
    session: session ?? null,
  })
}

export function watchPreloadNext(key: string, page: number, video: { height: number; bandwidth: number } | null, policy: 'wifi' | 'always'): Promise<void> {
  return call<void>('watch_preload_next', { key, page, video, policy })
}

export function authStatus(): Promise<AuthSnapshot> {
  return call<AuthSnapshot>('auth_status', {})
}

/** 离线启动后重新拉一次设备指纹与登录态。 */
export function authRefresh(): Promise<AuthSnapshot> {
  return call<AuthSnapshot>('auth_refresh', {})
}

export function authQrCode(): Promise<QrChallenge> {
  return call<QrChallenge>('auth_qrcode', {})
}

/** 把文本渲染成二维码 SVG。分享面板在本地生成，不走第三方二维码服务。 */
export function qrSvg(text: string): Promise<string> {
  return call<string>('qr_svg', { text })
}

export function authPoll(key: string): Promise<QrStatus> {
  return call<QrStatus>('auth_poll', { key })
}

export function authLogout(): Promise<AuthSnapshot> {
  return call<AuthSnapshot>('auth_logout', {})
}

export function downloadEnqueue(key: string): Promise<DownloadView> {
  return call<DownloadView>('download_enqueue', { key })
}

export type DownloadPolicy = { limit_mib: number; keep_recent: number }
export type DownloadSpace = { policy: DownloadPolicy; sizes: Record<string, number>; heard: string[] }
export const downloadSpace = () => call<DownloadSpace>('download_space', {})
export const downloadSetPolicy = (policy: DownloadPolicy) => call<void>('download_set_policy', { policy })
export const downloadRename = (key: string, name: string) => call<void>('download_rename', { key, name })

export function downloadsList(): Promise<DownloadView[]> {
  return call<DownloadView[]>('downloads_list', {})
}

export type SyncOutcome = {
  synced: number
  deferred: number
  rejected: number
  detail: string | null
}

export function syncNow(): Promise<SyncOutcome> {
  return call<SyncOutcome>('sync_now', {})
}
