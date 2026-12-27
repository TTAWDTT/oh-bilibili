import type { DownloadView, QrStatus, Track, WatchContinuation, WatchProgress, WireError } from './contract'
import type { DownloadPolicy, HistoryEntry, LocalSearchCatalog, SearchGroup } from './ipc'
import { DISCOVERY_REGIONS } from './discoveryRegions'
import { CATALOG, avatarArt, buildLyrics, findTrack, registerTrack, trackByTitle } from './mockCatalog'
import { bool, num, sleep, str } from './mockArgs'
import { emit, ensureClock, fail, playlistOf, previewPages, saveMockWatchProgress, setDuration, snapshot, state, trackOf } from './mockEngine'
import { playerCommand } from './mockPlayer'
import { isThemePreference, useThemePreference } from './theme'
import { mockDirectAck, mockDirectHistory, mockDirectSessions, mockDirectUnread, mockSendDirect } from './mockDirect'
import {
  mockSeasonDownloadKeys,
  mockSeasonFollow,
  mockSeasonFollowAck,
  mockSeasonFollowList,
  mockSeasonFollowOpen,
  mockSeasonFollowRefreshAll,
  mockSeasonFollowRemove,
  mockSeasonOf,
} from './mockSeasonFollow'

export { mockSubscribe } from './mockEngine'

const DEFAULT_DOWNLOAD_POLICY: DownloadPolicy = { limit_mib: 0, keep_recent: 0 }
let listenAwakeFallback = false
let downloadPolicyFallback: DownloadPolicy = { ...DEFAULT_DOWNLOAD_POLICY }

function parseMockDownloadPolicy(value: unknown): DownloadPolicy {
  if (!value || typeof value !== 'object') return { ...DEFAULT_DOWNLOAD_POLICY }
  const limit = 'limit_mib' in value && typeof value.limit_mib === 'number' && Number.isFinite(value.limit_mib)
    ? value.limit_mib
    : 0
  const keep = 'keep_recent' in value && typeof value.keep_recent === 'number' && Number.isFinite(value.keep_recent)
    ? value.keep_recent
    : 0
  return { limit_mib: limit, keep_recent: keep }
}

function readMockDownloadPolicy(): DownloadPolicy {
  let stored: string | null
  try {
    stored = localStorage.getItem('preview.downloadPolicy')
  } catch {
    return { ...downloadPolicyFallback }
  }
  if (stored === null) return { ...DEFAULT_DOWNLOAD_POLICY }
  try {
    return parseMockDownloadPolicy(JSON.parse(stored))
  } catch {
    return { ...DEFAULT_DOWNLOAD_POLICY }
  }
}

const COMMENT_SEEDS: { author: string; mid: number; text: string; level: number; medal: string | null }[] = [
  { author: 'UP主本人', mid: 90000, text: '置顶：这条在预览模式里用来验置顶标记。', level: 6, medal: null },
  {
    author: '耳机党',
    mid: 90002,
    text: '00:27 前奏一响，DNA 动了。https://b23.tv/BV1xx411c7mD',
    level: 5,
    medal: '周杰伦',
  },
  {
    author: '夜航船',
    mid: 90003,
    text: '第五遍循环，还是这首。前奏一响，DNA 动了，副歌一进来整个人就被拽回第一次听它的那个下午。那时候还没有现在这么多事情，耳机里循环的只有这一首；现在再听，旋律没变，听歌的人已经被生活推着走了很远。每次到那一句都会想起当时的自己，想起一起听歌的人，想起那些再也回不去的下午。歌还是那首歌，人却已经不是那个人了。但没关系，音乐就是这样，替我们把时间存起来，什么时候按下播放，什么时候就能回去。这些年换过很多耳机，从有线到无线，从入耳到头戴，听歌的场景从书桌换到地铁，从深夜换到通勤。唯一没换的是这首歌的前奏，一响起来，时间就像被人按了倒带。朋友问我为什么总听老歌，我说不是老歌好听，是那些歌里存着我还认得出来的自己。所以第五遍、第十遍、第一百遍都不腻，每一遍都能捡回一点当时的心情。如果有一天我忘了这些，希望这首歌还记得。',
    level: 3,
    medal: null,
  },
  {
    author: '课代表',
    mid: 90004,
    text: 'P2 00:12 花絮从这里开始；P1 00:05 是正片的高能段；00:20 结尾还有一段。',
    level: 4,
    medal: null,
  },
]

type FollowSeed = {
  name: string
  sign: string
  official: number | null
  vip: boolean
  mutual: boolean
  special: boolean
}

/** 第一个账号的 320 个关注：第 286 人签名含「混音」且互关，另有一对同名作者。 */
const FOLLOW_SEEDS: FollowSeed[] = Array.from({ length: 320 }, (_, i) => {
  if (i === 0) {
    return { name: '造梦阿瑄', sign: '每周五更新', official: 0, vip: true, mutual: true, special: true }
  }
  if (i === 1) {
    return { name: '传送门研究所', sign: '音乐区 UP 主', official: 1, vip: false, mutual: false, special: false }
  }
  if (i === 2) {
    return { name: '不睡觉的鹿', sign: '翻唱 / 现场', official: null, vip: false, mutual: false, special: false }
  }
  if (i === 285) {
    return {
      name: '夜间母带师',
      sign: '夜间混音与母带制作',
      official: null,
      vip: true,
      mutual: true,
      special: false,
    }
  }
  if (i === 10 || i === 300) {
    return {
      name: '同名作者',
      sign: i === 10 ? '一号的签名' : '二号的签名',
      official: null,
      vip: false,
      mutual: false,
      special: false,
    }
  }
  if (i === 100) {
    return {
      name: 'LoFi 电台',
      sign: 'Chill beats 与夜晚',
      official: null,
      vip: false,
      mutual: false,
      special: false,
    }
  }
  if (i === 50) {
    return {
      name: '这个名字长到可以把整行撑开的作者',
      sign: '',
      official: null,
      vip: false,
      mutual: false,
      special: false,
    }
  }
  if (i === 51) {
    return {
      name: '没有投稿的作者',
      sign: '',
      official: null,
      vip: false,
      mutual: false,
      special: false,
    }
  }
  return {
    name: `关注作者 ${i + 1}`,
    sign: i % 3 === 0 ? '日常更新' : i % 3 === 1 ? '偶尔直播' : '翻唱与现场',
    official: null,
    vip: false,
    mutual: i % 13 === 0,
    special: i % 29 === 0,
  }
})

/** 扫码登录后的第二个账号：名单和第一个账号完全不同，用来验证换账号后不串数据。 */
const FOLLOW_SEEDS_B: FollowSeed[] = Array.from({ length: 60 }, (_, i) => ({
  name: i === 0 ? '造梦阿瑄' : i === 1 ? '账号二专属' : `账号二作者 ${i + 1}`,
  sign: `第二账号的第 ${i + 1} 位关注`,
  official: null,
  vip: false,
  mutual: false,
  special: false,
}))

const FOLLOW_MID_BASE = 5000
const FOLLOW_B_MID_BASE = 6000

function followByMid(mid: number): { seed: FollowSeed; index: number } | null {
  for (const [base, seeds] of [
    [FOLLOW_MID_BASE, FOLLOW_SEEDS],
    [FOLLOW_B_MID_BASE, FOLLOW_SEEDS_B],
  ] as const) {
    const index = mid - base
    if (index >= 0 && index < seeds.length) return { seed: seeds[index]!, index }
  }
  return null
}

const followTrackCache = new Map<number, Track[]>()

/** 关注名单里的人不一定在首页目录里；给预览造几条确定归属他的投稿。 */
function followTracks(mid: number): Track[] | null {
  const found = followByMid(mid)
  if (!found) return null
  if (mid === FOLLOW_MID_BASE + 51) return []
  const cached = followTrackCache.get(mid)
  if (cached) return cached
  const tracks = Array.from({ length: 4 }, (_, i) => ({
    key: `BVfollow${mid}${i}`,
    title: `${found.seed.name} 的近期投稿 ${i + 1}`,
    artist: found.seed.name,
    duration_ms: 180_000 + i * 1000,
    cover: CATALOG[(found.index + i) % CATALOG.length]?.cover ?? null,
    views: 12_000 + i * 1300,
    danmaku: 80 + i,
    up_avatar: avatarArt(),
    up_mid: mid,
    tname: '音乐',
    typeid: 3,
  }))
  for (const track of tracks) registerTrack(track)
  followTrackCache.set(mid, tracks)
  return tracks
}

/** 预览里发出去的评论，按视频 key 存着，刷新评论列表时插到最前面。 */
const sentComments = new Map<string, { text: string; at: number; id: string }[]>()
/** 预览里写不了磁盘，导出的字幕留在内存里，冒烟脚本据此核对内容。 */
export const savedSubtitles: { name: string; content: string; extension: string }[] = []
let dynamicLoaded = false
/** 历史的假时间戳固定在一次会话里：同一条记录每次查回来 played_at 都一样。 */
const HISTORY_EPOCH = Date.now()

const inboxRetry = import.meta.env.DEV && new URLSearchParams(window.location.search).has('inboxRetry')
let inboxRetryPending = inboxRetry
const laterKeys = new Set(CATALOG.slice(0, 9).map((track) => track.key))
const laterOrganizer = import.meta.env.DEV && new URLSearchParams(location.search).has('laterOrganizer')
let laterRemoveFailed = false
const settledListFailures = new Set<string>()
const followSlow = import.meta.env.DEV && new URLSearchParams(window.location.search).has('followSlow')
const followFailPage = import.meta.env.DEV
  ? Number(new URLSearchParams(window.location.search).get('followFailPage') ?? 0)
  : 0
let profileFailurePending = import.meta.env.DEV && new URLSearchParams(window.location.search).has('failSpaceProfileOnce')
const spaceShowcase = import.meta.env.DEV && new URLSearchParams(window.location.search).has('spaceShowcase')
const spaceEmpty = import.meta.env.DEV && new URLSearchParams(window.location.search).has('spaceEmpty')
function previewSpaceWorks(mid: number): Track[] {
  return followTracks(mid) ?? CATALOG.filter(track => track.up_mid === mid)
}
const spaceSlowMid = import.meta.env.DEV
  ? Number(new URLSearchParams(window.location.search).get('spaceSlowMid') ?? 0)
  : 0
const failedFollowPages = new Set<number>()
const libraryPartial = import.meta.env.DEV && new URLSearchParams(window.location.search).has('libraryPartial')
const libraryBrokenCover =
  import.meta.env.DEV && new URLSearchParams(window.location.search).has('libraryBrokenCover')
const libraryEmpty = import.meta.env.DEV && new URLSearchParams(window.location.search).has('libraryEmpty')
/** 预览冒烟专用：让舞台详情晚于首帧到达，复现左栏被撑高、唱片上移。 */
const slowStage = import.meta.env.DEV && new URLSearchParams(window.location.search).has('slowStage')
let libraryPartialRecovered = false
const popularFailOnce =
  import.meta.env.DEV && new URLSearchParams(window.location.search).has('popularFailOnce')
let popularFailedOnce = false


const typographyMode = import.meta.env.DEV ? new URLSearchParams(window.location.search).get('typographySample') : null
const sampleName = '云上的实验室 LongName 混合声学观测与现场录制小组'
const sampleNote = '从一段阴天的环境录音进入正片，键盘带出旋律。第二段保留了转场时楼外的雨声，再回到没有人声的现场版本。'
const sampleTrack: Track = {
  ...CATALOG[0]!,
  key: 'BV1xx411c7mD',
  up_mid: 5000,
  artist: sampleName,
  title: '跨越昼夜 An Ambient Session｜Live 演出手记及工作室版本的对照 [Vol. 2]',
  cover: typographyMode === 'missing' ? null : '/assets/illustrations/precious-editing-desk.webp',
}

function eightPartTrack(track: Track): Track {
  const result = { ...track, pages: 8 }
  registerTrack(result)
  return result
}

/** 和真机 screenshot_stem 同一套清洗，预览里不算 Windows 设备名。 */
function documentStem(name: string): string {
  const cleaned = name
    .replace(/[/\\:*?"<>|\u0000-\u001f]/g, '-')
    .replace(/^[.\s]+|[.\s]+$/g, '')
  if (cleaned.length <= 80) return cleaned || '截图'
  const bracket = cleaned.match(/^(.*)( \[[^\s\]]{1,32}\])$/)
  const stamp = bracket
    ? null
    : cleaned.match(/^(.*)(-\d{1,3}-\d{1,2}-\d{2})$/) ?? cleaned.match(/^(.*)(-\d{1,2}-\d{2})$/)
  const match = bracket ?? stamp
  if (match) {
    const [, prefix = '', suffix = ''] = match
    if (suffix.length >= 80) return suffix.slice(0, 80) || '截图'
    const head = prefix.slice(0, 80 - suffix.length).replace(/[.\s]+$/g, '')
    return `${head}${suffix}` || '截图'
  }
  return cleaned.slice(0, 80) || '截图'
}

const localSearchCloud = new Map<number, SearchGroup[]>()
const highlightMedia = import.meta.env.DEV ? new URLSearchParams(location.search).get('highlightMedia') : null

type MockWatchOpen = { key: string; session: unknown }
let activeWatch: MockWatchOpen | null = null
let pendingWatch: MockWatchOpen | null = null

function mockTimedHistory(args: Record<string, unknown>): HistoryEntry[] {
  // 预览模式造三个不同日期的记录，用来验证「今天 / 昨天 / 更早」分组。
  if (state.historyCleared) return []
  const now = HISTORY_EPOCH
  const limit = Math.max(1, Math.min(500, Number(args.limit ?? 60) || 60))
  const beforePlayed =
    args.before_played_at == null ? null : Number(args.before_played_at)
  const beforeId = args.before_id == null ? null : Number(args.before_id)
  const seed = CATALOG[0]
  if (!seed) return []
  const long = import.meta.env.DEV && new URLSearchParams(window.location.search).has('historyLong')
  const manyPages = new URLSearchParams(window.location.search).has('manyPages')
  const watchHistory = new URLSearchParams(window.location.search).has('watchHistory')
  const all: HistoryEntry[] = long
    ? [
        ...Array.from({ length: 98 }, (_, i) => {
          const track = { ...seed, key: `history-${i}`, title: `历史记录 ${i + 1} · ${seed.title}` }
          const page = manyPages && (i === 1 || i === 2) ? previewPages(track)[1] : undefined
          const position = i % 5 === 0 ? seed.duration_ms ?? 0 : i % 5 === 4 ? 0 : 12_000
          return {
            id: i + 1,
            track,
            played_at: now - Math.floor(i / 3) * 86_400_000 - (i % 3) * 3_600_000,
            page_no: page?.no ?? null,
            page_duration_ms: page?.duration_ms ?? null,
            position_ms: page && i === 2 ? page.duration_ms - 500 : position,
          }
        }),
        {
          id: 99,
          track: {
            ...seed,
            key: `${seed.key}-cross-2025`,
            title: '跨年同日 · 2025 一段很长的标题用来确认窄窗里也不挤掉播放时间',
            duration_ms: 1_500_000,
          },
          played_at: new Date(2025, 3, 10, 12).getTime(),
          position_ms: 1_122_000,
        },
        {
          id: 100,
          track: { ...seed, key: `${seed.key}-cross-2024`, title: '跨年同日 · 2024', duration_ms: null },
          played_at: new Date(2024, 3, 10, 12).getTime(),
          position_ms: 90_000,
        },
      ]
    : CATALOG.slice(0, 7).map((track, i) => ({
        id: i + 1,
        track,
        played_at: now - i * 9.5 * 3600_000,
        page_no: watchHistory && i === 0 ? 2 : null,
        page_duration_ms: watchHistory && i === 0 ? previewPages(track)[1]?.duration_ms ?? null : null,
        position_ms: watchHistory && i === 0 ? 77_000 : [12_000, 0, 20_000, 0, 0, 26_000, 0][i] ?? 0,
      }))
  for (const entry of all) registerTrack(entry.track)
  return all
    .filter((entry) => !state.historyHidden.has(entry.track.key))
    .filter(
      (entry) =>
        beforePlayed === null ||
        entry.played_at < beforePlayed ||
        (entry.played_at === beforePlayed && entry.id < (beforeId ?? 0)),
    )
    .sort((a, b) => b.played_at - a.played_at)
    .slice(0, limit)
    .map((entry) => {
      const progress = state.watchProgress.get(entry.track.key)
      const part = progress?.parts.find((part) => part.page === progress.last_page)
      return entry.page_no == null && part && part.position_ms > 0
        ? { ...entry, page_no: part.page, page_duration_ms: part.duration_ms, position_ms: part.position_ms }
        : entry
    })
}

export async function mockInvoke(command: string, args: Record<string, unknown>): Promise<unknown> {
  ensureClock()
  // 队列相关命令都在 player 侧实现
  if (command.startsWith('queue_') || command.startsWith('player_')) {
    return playerCommand(command, args)
  }

  if (inboxRetry && command === 'watch_later_set') {
    const key = str(args, 'key')
    performance.mark('inbox-preview-watch-later', { detail: key })
    if (key === 'BV1yy411c7mE' && inboxRetryPending) {
      inboxRetryPending = false
      throw { class: 'retryable', message: '稍后再看暂时没取到' } satisfies WireError
    }
  }

  const listError = import.meta.env.DEV ? new URLSearchParams(window.location.search).get('listError') : null
  if (listError && ['watch_later_list', 'following', 'fav_folders', 'library_playlists', 'downloads_list', 'library_history_timed'].includes(command)) {
    if (listError === 'needs_login' && !state.auth.logged_in) throw fail('needs_login', '需要登录')
    if (listError === 'rate_limited' && !settledListFailures.has(command)) {
      await sleep(50)
      settledListFailures.add(command)
      throw { class: 'rate_limited', message: '请求太频繁', retry_after_ms: 3000 } satisfies WireError
    }
    if (!settledListFailures.has(command) && (listError === 'retryable' || listError === 'input')) {
      await sleep(50)
      settledListFailures.add(command)
      const message = listError === 'retryable' ? 'operation timed out' : '列表请求无效'
      throw { class: listError, message } satisfies WireError
    }
  }

  switch (command) {
    case 'search_page': {
      const raw = str(args, 'query').trim()
      // 预览用开关：关键词以「限流」开头时，第 2 页起报错，
      // 用来验证翻页失败后的「重试这一页」入口。
      const simulateFailure = raw.startsWith('限流')
      const query = simulateFailure ? raw.slice(2) : raw
      const page = Math.max(1, Math.trunc(num(args, 'page')))
      await sleep(140)
      if (simulateFailure && page > 1) throw fail('internal', '预览：模拟翻页被限流')
      // 时长筛选：mock 的曲目都在 30 秒内，只做「10 分钟以下」这一档的语义
      // duration 是可选参数，未选时传 null，不能走会抛错的 num()
      const dur = typeof args.duration === 'number' ? args.duration : 0
      const matched = CATALOG.filter((track) => {
        const ms = track.duration_ms ?? 0
        if (dur === 1 && ms >= 600_000) return false
        if (dur === 2 && (ms < 600_000 || ms > 1_800_000)) return false
        if (dur === 3 && (ms < 1_800_000 || ms > 3_600_000)) return false
        if (dur === 4 && ms <= 3_600_000) return false
        if (query.length === 0) return true
        return track.title.includes(query) || track.artist.toLowerCase().includes(query.toLowerCase())
      }).sort((left, right) => {
        const leftStarts = left.title.startsWith(query) ? 0 : 1
        const rightStarts = right.title.startsWith(query) ? 0 : 1
        return leftStarts - rightStarts
      })
      const tracks = matched.slice((page - 1) * 8, page * 8)
      return { tracks, page, has_more: page * 8 < matched.length }
    }
    case 'search_users': {
      const keyword = str(args, 'keyword').trim()
      const page = Math.max(1, Math.trunc(num(args, 'page')))
      // 预览用开关：模拟接口分页重叠（第 2 页重复第 1 页、第 3 页整页重复），
      // 用来验证按 mid 去重后仍会继续翻页。
      if (keyword.startsWith('重叠')) {
        const make = (mid: number, name: string) => ({
          mid,
          name,
          face: null,
          fans: 12000 * mid,
          videos: 40,
          sign: '预览模式的占位签名',
          level: 6,
          official: null,
          verify: '',
          live: false,
        })
        const pages = [
          [make(101, '重叠UP-A'), make(102, '重叠UP-B')],
          [make(102, '重叠UP-B'), make(103, '重叠UP-C')],
          [make(103, '重叠UP-C')],
          [],
        ]
        await sleep(80)
        return pages[page - 1] ?? []
      }
      const seen = new Map<number, string>()
      for (const t of CATALOG) {
        if (!t.up_mid || !t.artist) continue
        if (keyword && !t.artist.includes(keyword) && !keyword.includes(t.artist)) continue
        seen.set(t.up_mid, t.artist)
      }
      const start = (page - 1) * 4
      return [...seen].slice(start, start + 4).map(([mid, name], offset) => {
        const i = start + offset
        return {
          mid,
          name,
          face: null,
          fans: 12000 * (i + 1),
          videos: 40 + i * 7,
          sign: '预览模式的占位签名',
          level: 6,
          // 前后两条各带一种认证，第三条挂直播，预览里能核对徽章。
          official: i === 0 ? 1 : i === 3 ? 0 : null,
          verify: i === 0 ? '机构认证' : i === 3 ? '个人认证' : '',
          live: i === 2,
        }
      })
    }
    case 'space_notice': return spaceShowcase && !spaceEmpty ? '周五晚上更新下一期。' : null
    case 'space_room': return spaceShowcase && !spaceEmpty
      ? { id: 173551, title: '剪辑室', cover: '/assets/cover-fallback.jpg', live: false, looping: true } : null
    case 'space_medal_wall':
      if (!state.auth.logged_in) throw fail('needs_login', '请登录后查看粉丝勋章墙')
      return spaceEmpty ? { status: 'private' } : { status: 'public', items: spaceShowcase ? [{ name: '同行', level: 18, creator: '云上的实验室' }] : [] }
    case 'space_profile': {
      if (profileFailurePending) {
        profileFailurePending = false
        throw fail('internal', '空间资料暂时不可用')
      }
      return {
        official_icon: null, sex: null, birthday: spaceShowcase && !spaceEmpty ? '05-16' : null, school: null,
        fans_medal: spaceShowcase && !spaceEmpty ? { name: '剪辑', level: 18, background: '#F8EBF0', color: '#AB6890' } : null,
        charging: spaceShowcase && !spaceEmpty ? { url: `https://member.bilibili.com/mall/upower-pay?mid=${num(args, 'mid')}`, icon: null, count: 250 } : null,
      }
    }
    case 'author_card': {
      const mid = num(args, 'mid')
      const owner = CATALOG.find((t) => t.up_mid === mid)
      const follow = followByMid(mid)
      const self = state.auth.user?.mid === mid ? state.auth.user : null
      if (!owner && !follow && !self) throw fail('input', '这个 UP 主不在目录里')
      return {
        name: self?.uname ?? follow?.seed.name ?? owner!.artist,
        banner: spaceShowcase && !spaceEmpty ? '/assets/illustrations/precious-editing-desk.webp' : null,
        banner_small: spaceShowcase && !spaceEmpty ? '/assets/cover-fallback.jpg' : null,
        following_count: 430,
        dress: spaceShowcase && !spaceEmpty ? {
          pendant: 'https://i2.hdslb.com/bfs/garb/open/efe5e579cbb95a404c2ba289f37c5965dee7a3a2.png',
          pendant_name: '箱庭少女之梦头像',
          nameplate: {
            name: '见习偶像', condition: '所有自制视频总播放数>=10万，数据次日更新',
            image: 'https://i2.hdslb.com/bfs/face/e93dd9edfa7b9e18bf46fd8d71862327a2350923.png',
            small: 'https://i1.hdslb.com/bfs/face/275b468b043ec246737ab8580a2075bee0b1263b.png',
          },
          membership: {
            label: '十年大会员', nickname_color: '#FB7299',
            image: 'https://i0.hdslb.com/bfs/vip/802418ff03911645648b63aa193ba67997b5a0bc.png',
            animated: 'https://i0.hdslb.com/bfs/activity-plat/static/20220608/e369244d0b14644f5e1a06431e22a4d5/wltavwHAkL.gif',
          },
        } : null,
        face: self?.avatar ?? (follow ? avatarArt() : owner?.up_avatar ?? ''),
        // 按 mid 造一个稳定的粉丝数，同一个 UP 每次一样
        fans: 1_200_000 + ((mid ?? 0) % 800_000) * 7,
        sign: follow?.seed.sign ?? '这里是 B 站的占位签名，真机走真实接口。',
        official_type: 1,
        vip: follow?.seed.vip ?? true,
        official: null,
        level: 6,
        videos: spaceEmpty ? 0 : 952,
        likes: 131_000_000,
      }
    }
    case 'related': {
      if (slowStage) await sleep(120)
      // 预览模式给同目录里的相邻几首，够看清右栏推荐的样子。
      const key = str(args, 'key')
      const idx = CATALOG.findIndex((t) => t.key === key)
      const start = idx >= 0 ? idx : 0
      return Array.from({ length: 6 }, (_, i) => CATALOG[(start + i + 1) % CATALOG.length])
    }
    case 'fav_folders': {
      if (new URLSearchParams(location.search).has('favManyFolders')) {
        return Array.from({length: args.all ? 101 : 100}, (_, index) => ({ id: index + 1, title: `收藏夹 ${index + 1}`, count: 1, cover: null }))
      }
      // 三个夹子（含一个空夹）用来验宽窗目录与切夹记忆；默认只有一个两页的夹子。
      if (new URLSearchParams(window.location.search).has('favThree')) {
        return [
          { id: 1, title: '默认收藏夹', count: 95, cover: CATALOG[0]?.cover ?? null },
          { id: 2, title: '长标题的稍后精读合集·第二季', count: 12, cover: CATALOG[2]?.cover ?? null },
          { id: 3, title: '空收藏夹', count: 0, cover: null },
        ]
      }
      return [{ id: 1, title: '默认收藏夹', count: 70, cover: CATALOG[0]?.cover ?? null }]
    }
    case 'fav_covers': {
      const limit = Math.max(1, Math.trunc(num(args, 'limit')) || 4)
      return CATALOG.slice(0, limit)
        .map((t) => t.cover)
        .filter((c): c is string => Boolean(c))
    }
    case 'liked_videos':
      return CATALOG.slice(0, 12)
    case 'video_tags':
      return ['翻唱', '虚拟UP主', '音乐']
    case 'comment_emotes':
      // 只放确认能取到的图；编出来的 hash 在面板里就是一个碎图标。
      return [
        ['[doge]', 'https://i0.hdslb.com/bfs/emote/3087d273a78ccaff4bb1e9972e2ba2a7583c9f11.png'],
        ['[2233娘_大笑]', 'https://i0.hdslb.com/bfs/emote/16b8794be990cefa6caeba4d901b934a227ee3b8.png'],
      ]
    case 'ranking': {
      // 第一条带上分区：预览里换分区能看出榜单真的换了，而不只是选中态动了。
      // key 保持原样，观看页还要按它找这条视频。
      if (new URL(window.location.href).searchParams.has('slowRanking')) await sleep(1500)
      const rid = num(args, 'rid')
      return CATALOG.slice(0, 20).map((track, index) =>
        index === 0 ? { ...track, title: `${track.title} · 分区 ${rid}` } : track,
      )
    }
    case 'discovery_regions':
      return DISCOVERY_REGIONS
    case 'discovery_region_feed': {
      const rid = num(args, 'rid')
      const page = num(args, 'page')
      const region = DISCOVERY_REGIONS.find((item) => item.rid === rid)
      if (!region) return []
      const start = (page - 1) * 15
      return CATALOG.slice(start, start + 15).map((track, index) => {
        const item = { ...track, title: `${track.title} · ${region.name}`, tname: region.name }
        return start + index === 0 ? eightPartTrack(item) : item
      })
    }
    case 'live_rooms': {
      // 每页换一批 room_id，预览翻页时不会把同一间房重复挂到列表中。
      const page = Math.max(1, Math.trunc(num(args, 'page')))
      const params = new URLSearchParams(window.location.search)
      const onlyOne = params.get('liveRooms') === '1'
      const noCover = params.get('liveCover') === 'none'
      if (onlyOne && page > 1) return []
      const count = onlyOne && page === 1 ? 1 : Math.max(1, Math.trunc(num(args, 'count')))
      const start = (page - 1) * count
      return Array.from({ length: count }, (_, i) => {
        const at = start + i
        const track = CATALOG[at % CATALOG.length]!
        return {
          room_id: 1000 + at,
          title: track.title,
          uname: track.artist,
          face: track.up_avatar ?? null,
          cover: noCover ? null : track.cover,
          area: '音乐',
          online: 700_000 - (at % 6) * 90_000,
          url: `https://live.bilibili.com/${1000 + at}`,
        }
      })
    }
    case 'bangumi_rank': {
      if (![1, 2, 3, 4, 5].includes(num(args, 'season_type'))) {
        throw fail('input', '分类必须为 1 到 5')
      }
      return CATALOG.slice(0, 6).map((track, i) => ({
        season_id: 33_000 + i,
        title: track.title,
        cover: track.cover,
        rank: i + 1,
        rating: '9.6分',
        index_show: '更新至第12话',
        play_text: '1.2亿',
        url: `https://www.bilibili.com/bangumi/play/ss${33_000 + i}`,
      }))
    }
    case 'followed_bangumi': {
      const page = num(args, 'page')
      const list = page === 1 ? CATALOG.slice(0, 6) : page === 2 ? CATALOG.slice(6, 8) : []
      return [list.map((track, i) => {
        const seasonId = 33_000 + (page === 1 ? i : 6 + i)
        return {
          season_id: seasonId,
          title: track.title,
          cover: track.cover,
          rank: 0,
          rating: '9.6分',
          index_show: '更新至第12话',
          play_text: '',
          url: `https://www.bilibili.com/bangumi/play/ss${seasonId}`,
        }
      }), 8]
    }
    case 'bangumi_timeline':
      return Array.from({ length: 7 }, (_, i) => ({
        date: `11-${String(9 + i).padStart(2, '0')}`,
        weekday: i + 1,
        today: i === 5,
        episodes: CATALOG.slice(i, i + 3).map((track, j) => ({
          season_id: 40_000 + i * 10 + j,
          title: track.title,
          cover: track.cover,
          pub_index: `更新至第${i + 8}话`,
          pub_time: '12:00',
          url: `https://www.bilibili.com/bangumi/play/ss${40_000 + i * 10 + j}`,
        })),
      }))
    case 'popular': {
      const page = Math.max(1, Math.trunc(num(args, 'page')))
      if (page === 2 && popularFailOnce && !popularFailedOnce) {
        popularFailedOnce = true
        throw Object.assign(new Error('预览：热门第二页失败'), { class: 'retryable' })
      }
      const items = Array.from({ length: 20 }, (_, i) => {
        const at = (page - 1) * 20 + i
        const base = CATALOG[at % CATALOG.length]!
        return {
          // 第二页起换 key，模拟真实分页返回新条目；第一页保持稳定。
          track: page === 1 ? base : { ...base, key: `${base.key}:p${page}:${i}`, title: `${base.title} · 第${page}页` },
          // 和真接口一样：多数条目带标签，少数留空。
          note: i % 3 === 0 ? '' : i % 2 === 0 ? '百万播放' : '7万点赞',
        }
      })
      return { items, no_more: page >= 2 }
    }
    case 'weekly_issues':
      return Array.from({ length: 8 }, (_, i) => ({
        number: 399 - i,
        subject: `第 ${399 - i} 期的主题`,
        name: `2026第${399 - i}期`,
      }))
    case 'weekly_issue': {
      const number = Math.max(1, Math.trunc(num(args, 'number')))
      await sleep(120)
      // 第一条带期号：预览里能核对期号、下拉和作品属于同一期。
      const tracks = CATALOG.slice(0, 12).map((track, index) =>
        index === 0 ? { ...track, title: `${track.title} · 第 ${number} 期` } : track,
      )
      if (typographyMode !== null) tracks[0] = sampleTrack
      return {
        subject: `第 ${number} 期的主题`,
        label: `第${number}期`,
        tracks,
        notes: Object.fromEntries(tracks.map((track) => [track.key, track === sampleTrack ? sampleNote : '预览模式的推荐语'])),
      }
    }
    case 'precious':
      return {
        title: '入站必刷',
        explain: '预览模式',
        items: CATALOG.slice(0, 12).map((track, index) => ({
          track,
          note:
            index === 0
              ? '预览模式的长推荐语：它把现场录音、乐手调度和镜头运动放在同一条叙事里，从第一句就能听出空间感；副歌之后没有急着堆情绪，而是把音量收回来，让最后一分钟真正落地。这条足够长，用来检查展开理由不会压住封面，也不会触发播放。'
              : index === 2
                ? ''
                : '预览模式的推荐语',
        })),
      }
    case 'video_shots':
      return {
        images: ['https://bimp.hdslb.com/videoshotpvhdboss/43538251892_bgvhzb-0001.jpg'],
        index: [0, 5, 10, 15, 20, 25, 30, 35, 40, 45],
        columns: 10,
        rows: 10,
        tile_w: 480,
        tile_h: 270,
      }
    case 'watch_meta':
      return {
        online: 128,
        // `?noSubtitles` 造一条没有字幕轨的视频，用来验菜单项和搜索面板的空态。
        subtitles: new URLSearchParams(window.location.search).has('noSubtitles')
          ? []
          : [
              { lan: 'zh-CN', label: '中文（中国）' },
              ...(new URLSearchParams(window.location.search).has('bilingualSubtitles')
                ? [{ lan: 'en-US', label: '英语' }] : []),
            ],
        chapters: [
          { at_ms: 5_000, title: '开场' },
          { at_ms: 15_000, title: '副歌' },
          { at_ms: 25_000, title: '尾声' },
        ],
      }
    case 'watch_summary':
      return {
        summary:
          '预览模式的 AI 总结：这条视频用三段时间讲了同一个主题，先给结论，再补两个例子，最后收回到现场。',
        outline: [
          {
            title: '开场',
            at_ms: 5_000,
            points: [
              { at_ms: 5_000, content: '先把问题摆出来' },
              { at_ms: 15_000, content: '给出第一个例子' },
            ],
          },
          {
            title: '尾声',
            at_ms: 25_000,
            points: [{ at_ms: 25_000, content: '收回到主题' }],
          },
        ],
      }
    case 'watch_subtitles':
      if (new URLSearchParams(location.search).has('subtitlePriority')) return [
        { at_ms: 0, end_ms: 3000, text: '字幕显示时固定弹幕避开这里' },
        { at_ms: 4500, end_ms: 15000, text: '这是一句需要在窄窗换行的字幕。'.repeat(4) },
      ]
      if (args.lan === 'en-US') return [
        { at_ms: 0, end_ms: 2400, text: 'First line' },
        { at_ms: 2600, end_ms: 5200, text: 'Second line' },
      ]
      if (new URLSearchParams(window.location.search).has('noSubtitles')) return []
      return [
        { at_ms: 0, end_ms: 2400, text: '预览字幕第一句' },
        { at_ms: 2600, end_ms: 5200, text: '预览字幕第二句' },
      ]
    case 'history_positions': {
      const keys = Array.isArray(args.keys) ? (args.keys as unknown[]).map(String) : []
      if (!new URLSearchParams(window.location.search).has('seasonProgress')) {
        return keys.slice(0, 2).map((key) => [key, 12_000] as [string, number])
      }
      return keys.flatMap((key) => {
        const position = state.historyPositions.get(key)
        return position === undefined ? [] : [[key, position] as [string, number]]
      })
    }
    case 'import_watch_progress': {
      const legacy = args.legacy as Record<string, WatchProgress>
      for (const [key, progress] of Object.entries(legacy)) {
        if (!state.watchProgress.has(key)) state.watchProgress.set(key, progress)
      }
      return null
    }
    case 'watch_progress': {
      const keys = args.keys as string[]
      return Object.fromEntries(keys.flatMap((key) => {
        const progress = state.watchProgress.get(key)
        return progress ? [[key, progress]] : []
      }))
    }
    case 'fav_tracks': {
      if (new URLSearchParams(location.search).has('favManyFolders')) return { tracks: CATALOG.slice(0,1), has_more: false }
      // `?favError` 让第一页失败，用来验「失败」与「空夹」没有混在一起。
      if (new URLSearchParams(window.location.search).has('favError')) {
        throw fail('internal', '预览：收藏夹读取失败')
      }
      const page = Math.max(1, Math.trunc(num(args, 'page')) || 1)
      const size = 40
      // `?favThree` 造一个 40 + 40 + 15、共 95 项的收藏夹，用来验「播放全部」读全集。
      if (new URLSearchParams(window.location.search).has('favThree')) {
        const folder = Math.trunc(num(args, 'folder_id')) || 1
        if (folder === 2) return { tracks: page === 1 ? CATALOG.slice(0, 12) : [], has_more: false }
        if (folder === 3) return { tracks: [], has_more: false }
        const start = (page - 1) * size
        const total = 95
        const tracks = Array.from({ length: Math.max(0, Math.min(size, total - start)) }, (_, i) => {
          const n = start + i
          const base = CATALOG[n % CATALOG.length]!
          const track = {
            ...base,
            key: `${base.key}-fav${n}`,
            title: `${base.title} · 收藏 ${n + 1}`,
            // 每五条给一个多 P 稿，用来验封面右缘的书脊。
            ...(n % 5 === 0 ? { pages: 8 } : {}),
          }
          registerTrack(track)
          return track
        })
        return { tracks, has_more: start + size < total }
      }
      const start = (page - 1) * size
      return { tracks: CATALOG.slice(start, start + size), has_more: start + size < CATALOG.length }
    }
    case 'history_delete': {
      const key = str(args, 'key')
      state.historyHidden.add(key)
      state.watchProgress.delete(key)
      return null
    }
    case 'history_clear':
      state.historyCleared = true
      state.watchProgress.clear()
      return null
    case 'local_search_catalog': {
      const rows = await mockInvoke('library_history_timed', { limit: 500 }) as HistoryEntry[]
      const library: LocalSearchCatalog['library'] = rows.map((row) => ({
        track: row.track, in_history: true, page: row.page_no ?? null, position_ms: row.position_ms, downloaded: false,
      }))
      for (const download of state.downloads.filter((d) => d.state === 'done')) {
        const row = library.find((item) => item.track.key === download.key)
        if (row) row.downloaded = true
        else library.push({ track: trackOf(download.key), in_history: false, page: null, position_ms: 0, downloaded: true })
      }
      return {
        library,
        seasons: mockSeasonFollowList().map((follow) => ({
          label: follow.title, tracks: mockSeasonFollowOpen(follow.id).detail.season.episodes.map((ep) => trackOf(ep.key)),
        })),
        cloud_changed: false,
        cloud: state.auth.user ? localSearchCloud.get(state.auth.user.mid) ?? null : null,
        note_tracks: (args.note_keys as string[]).flatMap((key) => findTrack(key) ?? []),
      } satisfies LocalSearchCatalog
    }
    case 'save_local_search_cloud': {
      if (state.auth.user?.mid !== num(args, 'mid')) throw fail('needs_login', '登录账号已改变')
      localSearchCloud.set(num(args, 'mid'), args.groups as SearchGroup[])
      return null
    }
    case 'library_history_timed':
      return mockTimedHistory(args)
    case 'set_mode': {
      const previous = snapshot()
      state.mode = str(args, 'mode') === 'watch' ? 'watch' : 'listen'
      if (state.mode === 'listen') {
        pendingWatch = null
        activeWatch = null
      }
      // 「听视频」切到听模式时会带上当前曲目与位置：真实引擎从这里接着放，
      // 预览也要接上，否则回到列表就变成「还没有在播放」。
      const key = str(args, 'key')
      const at = num(args, 'at_ms')
      if (key && state.mode === 'listen') {
        const track = findTrack(key)
        if (track) {
          if (!state.keys.includes(key)) state.keys.push(key)
          state.index = state.keys.indexOf(key)
          const context = args.continuation as WatchContinuation | undefined
          if (context) {
            const following = (context.following ?? []).filter((item) => item.key !== key)
            for (const item of following) registerTrack(item)
            const keys = [...new Set(following.map((item) => item.key))]
            const inserted = new Set(keys)
            state.keys = state.keys.filter((item) => !inserted.has(item))
            state.index = state.keys.indexOf(key)
            state.keys.splice(state.index + 1, 0, ...keys)
            const tail = context.following === null ? null : keys.at(-1) ?? key
            for (const item of [key, ...keys]) {
              state.watchAutoplay.set(item, !context.autoplay ? 'off' : item === tail ? 'parts' : 'next')
            }
          }
          state.localKey = null
          state.duration = state.watchPage?.key === key ? state.watchPage.page.duration_ms : track.duration_ms ?? 30_000
          state.position = context && previous.phase === 'ended' && previous.track?.key === key ? 0 : at
          state.phase = previous.track?.key === key && previous.phase === 'paused' ? 'paused' : 'playing'
        }
      }
      // 真实引擎切模式后会推一条 state 事件；界面靠它更新底部播放条与右栏。
      const next = snapshot()
      emit({ type: 'state', snapshot: next })
      return next
    }
    case 'close_watch': {
      const matches = (watch: MockWatchOpen | null): boolean => watch !== null
        && (args.key == null || args.key === watch.key)
        && (args.session == null || args.session === watch.session)
      if (matches(pendingWatch)) pendingWatch = null
      if (state.mode === 'watch' && matches(activeWatch)) {
        activeWatch = null
        saveMockWatchProgress()
        state.mode = 'listen'
        if (highlightMedia) {
          state.phase = 'stopped'
          emit({ type: 'state', snapshot: snapshot() })
        } else if (state.phase === 'playing') state.phase = 'paused'
      }
      return snapshot()
    }
    case 'home_feed': {
      const allocation = import.meta.env.DEV ? new URLSearchParams(window.location.search).get('heroAllocation') : null
      if (allocation !== null) {
        const fresh = Math.max(0, Math.trunc(num(args, 'fresh')))
        const original = CATALOG.slice(0, 16).map((track, index) => ({
          ...track,
          key: `allocation-${index}`,
          title: `首页分配 ${index + 1}`,
        }))
        if (fresh === 1) return allocation === 'short' ? original.slice(0, 8) : original
        return [
          ...Array.from({ length: 5 }, (_, index) => ({
            ...original[index],
            key: `swap-${index}`,
            title: `换一换 ${index + 1}`,
          })),
          ...original.slice(11),
          ...Array.from({ length: 5 }, (_, index) => ({
            ...original[index + 5],
            key: `swap-${index + 5}`,
            title: `换一换 ${index + 6}`,
          })),
        ]
      }
      if (import.meta.env.DEV && new URLSearchParams(window.location.search).has('failHome')) {
        await sleep(120)
        throw Object.assign(new Error('连不上 B 站，检查一下网络。'), { class: 'retryable' })
      }
      if (import.meta.env.DEV && new URLSearchParams(window.location.search).has('slowHome')) {
        await sleep(10_000)
      }
      const fresh = Math.max(0, Math.trunc(num(args, 'fresh')))
      const size = 30
      const start = (fresh * size) % CATALOG.length
      const list = CATALOG.slice(start, start + size)
      // ?multiPages 给首页前几张卡配上分 P 数，用来验「所属合集」入口。
      if (import.meta.env.DEV && new URLSearchParams(window.location.search).has('multiPages')) {
        return list.map(eightPartTrack)
      }
      // ?seasonPeek：多 P + 合集的组合，用来验卡片上的「所属合集」入口。
      if (import.meta.env.DEV && new URLSearchParams(window.location.search).has('seasonPeek')) {
        return list.map((track, index) => (index < 3 ? eightPartTrack(track) : track))
      }
      return list
    }
    case 'direct_sessions':
      return mockDirectSessions(args.cursor)
    case 'direct_history':
      return mockDirectHistory(num(args, 'mid'), args.cursor)
    case 'direct_ack':
      return mockDirectAck(num(args, 'mid'), str(args, 'seqno'))
    case 'send_direct_image':
      return mockSendDirect(num(args, 'mid'), '[图片]', `data:${str(args, 'mime')};base64,${str(args, 'encoded')}`)
    case 'send_direct_text':
      return mockSendDirect(num(args, 'mid'), str(args, 'text'))
    case 'message_unread': {
      const direct = mockDirectUnread()
      return { reply: 3, at: 2, like: 5, direct, total: 10 + direct }
    }
    case 'messages': {
      const kind = str(args, 'kind')
      const page = num(args, 'page')
      const start = typeof args.cursor === 'string' ? Number(args.cursor.split(':')[0] || 0) : 0
      return {
        items: CATALOG.slice(start, start + 8).map((track, index) => ({
          id: `${kind}-${start + index}`,
          kind,
          users: (kind === 'like' ? CATALOG.slice(index, index + 3) : [track]).map((user, i) => ({
            mid: user.up_mid ?? 5000 + i,
            name: user.artist,
            avatar: user.up_avatar ?? '',
          })),
          title: track.title,
          cover: track.cover,
          url: `https://www.bilibili.com/video/${track.key}`,
          bvid: track.key,
          quote: kind === 'like' ? '' : kind === 'at' ? '@你 这首歌一起听！[2233娘_大笑]' : '这段副歌太好听了，已经循环好多次。',
          at: Math.floor(Date.now() / 1000) - (start + index + 1) * 1800,
          count: kind === 'like' ? index + 3 : 1,
          mentions: kind === 'at' ? [{ mid: 1960976249, name: '你' }] : [],
        })),
        page,
        has_more: start + 8 < 24,
        next_cursor: start + 8 < 24 ? `${start + 8}:0` : null,
      }
    }
    case 'space_dynamics': {
      const now = Math.floor(Date.now() / 1000)
      const params = import.meta.env.DEV ? new URLSearchParams(window.location.search) : undefined
      if (params?.has('spaceDynamicsBlocked')) throw fail('input', '作者动态暂时没取到')
      const mid = num(args, 'mid')
      const named = CATALOG.find(track => track.up_mid === mid)
      const author = named?.artist ?? FOLLOW_SEEDS[mid - 5000]?.name ?? 'UP 主'
      const item = {
        id: '{{SECRET_8pepx2sb}}',
        mid,
        kind: 'video',
        author,
        face: named?.up_avatar ?? '',
        official: 0,
        vip: true,
        pub_time: '3小时前',
        pub_ts: now - 10_800,
        text: '新一期翻唱上啦，这次把副歌改成了双声部。',
        bvid: 'BV1xx411c7mD',
        title: '【翻唱】晴天｜一人双声部',
        cover: CATALOG[0]?.cover ?? '',
        duration_ms: CATALOG[0]?.duration_ms ?? null,
        images: [],
        views: 128_000,
        danmaku: 2_340,
        forwards: 3,
        comments: 12,
        likes: 45,
      }
      if (typographyMode !== null) {
        Object.assign(item, { author: sampleName, text: sampleNote.repeat(6), bvid: sampleTrack.key,
          title: sampleTrack.title, cover: sampleTrack.cover ?? '' })
      }
      if (spaceEmpty) return { items: [], offset: '', has_more: false }
      if (args.offset) return { items: [{ ...item, id: '1129036400123456390', pinned: false }], offset: '', has_more: false }
      return { items: [{ ...item, kind: 'opus', pinned: true, title: '', text: '投票 [doge]', nodes: [
        { kind: 'text', text: '投票 ' }, { kind: 'emoji', text: '[doge]', image: '/assets/2233-coin.png' },
      ], decoration: { name: '2233夏日摇滚派对粉丝', image: '/assets/cover-fallback.jpg', large: null,
        url: 'https://www.bilibili.com/h5/mall/equity-link/collect-home?item_id=1685952496002', number: '000102', color: '#FB72BC' },
        attachment: { label: '投票', title: '下一期想看什么？', detail: '345人参与', cover: null,
        ends_at: null, url: 'https://www.bilibili.com/h5/vote?vote_id=14989681' } }], offset: '1129036400123456391', has_more: true }
    }
    case 'dynamic_feed': {
      const now = Math.floor(Date.now() / 1000)
      const params = import.meta.env.DEV ? new URLSearchParams(window.location.search) : undefined
      const longBody = params?.has('longDynamicBody')
      const firstVideo = {
        id: '{{SECRET_8pepx2sb}}',
        mid: 5000,
        kind: 'video',
        author: '造梦阿瑄',
        face: CATALOG[0]?.up_avatar ?? '',
        official: 0,
        vip: true,
        pub_time: '3小时前',
        pub_ts: now - 10_800,
        text: '新一期翻唱上啦，这次把副歌改成了双声部。',
        bvid: 'BV1xx411c7mD',
        title: '【翻唱】晴天｜一人双声部',
        cover: CATALOG[0]?.cover ?? '',
        duration_ms: CATALOG[0]?.duration_ms ?? null,
        images: [],
        views: 128_000,
        danmaku: 2_340,
        forwards: 3,
        comments: 12,
        likes: 45,
      }
      if (typographyMode !== null) {
        Object.assign(firstVideo, { author: sampleName, text: sampleNote.repeat(6), bvid: sampleTrack.key,
          title: sampleTrack.title, cover: sampleTrack.cover ?? '' })
      }
      const page = {
        items: [
          firstVideo,
          {
            id: '{{SECRET_6mt0ir88}}',
            mid: 5002,
            kind: 'video',
            author: '不睡觉的鹿',
            face: CATALOG[1]?.up_avatar ?? '',
            official: null,
            vip: false,
            pub_time: '昨天 18:20',
            pub_ts: now - 79_200,
            text: longBody ? '录音那天，窗外一直在下雨。\n'.repeat(28) : '',
            bvid: 'BV1yy411c7mE',
            title: '起风了｜深夜卧室版',
            cover: CATALOG[1]?.cover ?? '',
            duration_ms: CATALOG[1]?.duration_ms ?? null,
            images: [],
            views: 64_500,
            danmaku: 896,
            forwards: 0,
            comments: 6,
            likes: 18,
          },
          {
            id: '1129036400123456791',
            kind: 'opus',
            mid: 5000,
            author: '造梦阿瑄',
            face: CATALOG[0]?.up_avatar ?? '',
            official: 0,
            vip: true,
            pub_time: '昨天 12:00',
            pub_ts: now - 102_000,
            text: '分享几张最近的拍摄花絮，下一期翻唱正在准备中。',
            bvid: '',
            title: '十一月的拍摄日记',
            cover: CATALOG[0]?.cover ?? '',
            images: ['/assets/2233.jpg', '/assets/illustrations/precious-editing-desk.webp', '/assets/illustrations/messages-mail-desk.webp'],
            duration_ms: null,
            views: 0,
            danmaku: 0,
            forwards: 2,
            comments: 8,
            likes: 36,
          },
          {
            id: '1129036400123456800',
            kind: 'forward',
            mid: 5003,
            author: '路过的听歌人',
            face: CATALOG[2]?.up_avatar ?? '',
            official: null,
            vip: false,
            pub_time: '2天前',
            pub_ts: now - 172_800,
            text: '这个现场我循环了一整天 #音乐现场#',
            bvid: '',
            title: '',
            cover: '',
            images: [],
            duration_ms: null,
            views: 0,
            danmaku: 0,
            forwards: 1,
            comments: 2,
            likes: 9,
            orig: {
              id: '1129036400123456799',
              kind: 'video',
              mid: 5004,
              author: '被转的 UP',
              face: CATALOG[2]?.up_avatar ?? '',
              official: 0,
              vip: false,
              pub_time: '3天前',
              pub_ts: now - 259_200,
              text: '',
              bvid: 'BV1xx411c7mD',
              title: CATALOG[2]?.title ?? '被转的视频',
              cover: CATALOG[2]?.cover ?? '',
              images: [],
              duration_ms: CATALOG[2]?.duration_ms ?? null,
              views: 88_000,
              danmaku: 1_200,
              forwards: 4,
              comments: 6,
              likes: 21,
            },
          },
          {
            id: '1129036400123456801',
            kind: 'article',
            mid: 5005,
            author: '深夜唱片店',
            face: CATALOG[3]?.up_avatar ?? '',
            official: 1,
            vip: true,
            pub_time: '3天前',
            pub_ts: now - 259_200,
            text: '从氛围到后摇，这十张唱片撑住了整个十一月。',
            bvid: '',
            title: '十一月歌单：适合夜里听的十张专辑',
            cover: CATALOG[3]?.cover ?? '',
            images: [],
            duration_ms: null,
            views: 0,
            danmaku: 0,
            article_id: '246810',
            forwards: 5,
            comments: 3,
            likes: 52,
          },
          {
            id: '1129036400123456802',
            kind: 'live',
            mid: 5006,
            author: '深夜电台',
            face: CATALOG[1]?.up_avatar ?? '',
            official: null,
            vip: false,
            pub_time: '正在直播',
            pub_ts: now,
            text: '',
            bvid: '',
            title: '点歌台｜今晚只放你点的歌',
            cover: CATALOG[1]?.cover ?? '',
            images: [],
            duration_ms: null,
            views: 2_172,
            danmaku: 0,
            room_id: 21204307,
            live_area: '音乐台',
            forwards: 0,
            comments: 0,
            likes: 0,
          },
        ],
        offset: '',
        has_more: false,
      }
      if (typographyMode !== null) {
        for (const item of page.items) if (item.mid === sampleTrack.up_mid) item.author = sampleName
      }
      if (longBody) {
        page.items.push(...Array.from({ length: 4 }, (_, index) => ({
          ...firstVideo,
          id: `long-body-followup-${index}`,
          title: `录音片段 ${index + 1}`,
        })))
      }
      if (params?.has('inboxLateMatch')) {
        const batch = Number(args.offset || 0) + 1
        performance.mark('inbox-preview-batch', { detail: batch })
        return {
          items: [{ ...firstVideo, id: 'batch-' + batch, bvid: 'BVbatch' + batch,
            duration_ms: batch < 6 ? 60_000 : 3_600_000, title: '第 ' + batch + ' 批投稿' }],
          offset: String(batch), has_more: batch < 6,
        }
      }
      if (params?.has('removeDynamicOnReturn')) {
        if (dynamicLoaded) page.items.splice(1, 1)
        dynamicLoaded = true
      }
      return page
    }
    case 'watch_dialog': {
      return {
        total: 0,
        page: 0,
        next: null,
        has_more: false,
        items: [
          {
            id: 'd1',
            root: 1,
            parent: 1,
            dialog: 2,
            mid: 90002,
            author: '对话起点',
            avatar: null,
            text: '这是这条对话的起点。',
            pictures: ['/assets/illustrations/precious-editing-desk.webp'],
            emotes: [],
            mentions: [],
            level: 5,
            likes: 8,
            at: Math.floor(Date.now() / 1000) - 600,
            replies: [],
            reply_count: 0,
            pinned: false,
            up_liked: false,
            liked: false,
            medal: null,
          },
          {
            id: 'd2',
            root: 1,
            parent: 2,
            dialog: 2,
            mid: 90003,
            author: '接话的人',
            avatar: null,
            text: '后面接的一句。',
            emotes: [],
            mentions: [],
            level: 4,
            likes: 3,
            at: Math.floor(Date.now() / 1000) - 540,
            replies: [],
            reply_count: 0,
            pinned: false,
            up_liked: false,
            liked: false,
            medal: null,
          },
        ],
      }
    }
    case 'search_suggest': {
      const term = str(args, 'term').trim()
      return term ? [term, `${term} 完整版`, `${term} MV`, `${term} 现场`, `${term} 合集`] : []
    }
    case 'hot_search':
      return [
        { keyword: '周杰伦', label: '周杰伦', icon: '', heat: 98_200 },
        { keyword: '晴天', label: '晴天', icon: '', heat: 76_500 },
        { keyword: '纯音乐', label: '纯音乐', icon: '', heat: 61_300 },
        { keyword: '夜空中最亮的星', label: '夜空中最亮的星', icon: '', heat: 45_100 },
        { keyword: '起风了', label: '起风了', icon: '', heat: 33_800 },
        { keyword: '海底', label: '海底', icon: '', heat: 21_600 },
      ]
    case 'watch_preload_next':
      if (import.meta.env.DEV && new URLSearchParams(window.location.search).has('preloadCheck')) {
        performance.mark('preload-next', { detail: args })
      }
      return undefined
    case 'watch_open': {
      const track = findTrack(str(args, 'key'))
      if (!track) throw fail('input', '预览模式没有这条视频')
      const opening = { key: track.key, session: args.session }
      pendingWatch = opening
      const commentJumps = import.meta.env.DEV && new URLSearchParams(window.location.search).has('commentJumps')
      const pages = previewPages(track)
      const rows = mockTimedHistory({ limit: 500 })
      const saved = rows.find((entry) => entry.track.key === track.key)
      saveMockWatchProgress()
      const progress = state.watchProgress.get(track.key)
      const selected = saved?.page_no ?? progress?.last_page
      const chosen = pages.find((entry) => entry.no === (args.page ?? selected))
      const part = chosen ?? pages[0]!
      const savedAt = saved?.page_no === part.no ? saved.position_ms : null
      const partAt = progress?.parts.find((entry) => entry.page === part.no)?.position_ms
      const legacyAt = args.page == null && part.no === 1 && saved?.page_no == null ? saved?.position_ms : null
      const explicitAt = args.page == null || args.page === part.no ? args.resume_at as number | null : null
      const resume = Math.min(explicitAt ?? savedAt ?? partAt ?? legacyAt ?? 0, part.duration_ms)
      if (commentJumps && part.no === 2) await sleep(600)
      if (pendingWatch !== opening) throw fail('internal', '打开已过期，用户已经切走')
      pendingWatch = null
      activeWatch = opening
      if (commentJumps || highlightMedia) performance.mark('comment-page-ready', { detail: {
        page: part.no, paused: args.paused, at: args.resume_at,
        backup: args.backup_line, refresh: args.refresh_media, continueAudio: args.continue_audio,
      } })
      const currentPage = part.no
      state.watchPage = { key: track.key, page: part }
      if (!args.preserve_listen_queue) {
        state.keys = [track.key]
        state.index = 0
      } else {
        const existing = state.keys.indexOf(track.key)
        if (existing >= 0) {
          state.index = existing
        } else {
          const at = state.index === null ? 0 : state.index + 1
          state.keys.splice(at, 0, track.key)
          state.index = at
        }
      }
      const wasWatch = state.mode === 'watch'
      state.mode = 'watch'
      setDuration(part.duration_ms)
      if (highlightMedia) {
        state.position = resume
        state.phase = args.paused ? 'paused' : 'playing'
        emit({ type: 'state', snapshot: snapshot() })
      } else if (args.continue_audio || !wasWatch) {
        emit({ type: 'state', snapshot: snapshot() })
      }
      return {
        key: track.key,
        desc: '预览模式的简介：00:12 开场，01:03 副歌，这里放 UP 主写的正文，链接会做成可点的 https://www.bilibili.com/video/BV1xx411c7mD 下面的文字用来验证简介超过两行时的展开与收起，以及窄屏下的排版是否会把按钮挤掉。展开之后应该能看到这一段完整的介绍，收起时恢复到两行，按钮本身不遮挡下面的标签。\n原舞参考：BV1Mk4y11666\n伴奏下载：https://example.com/inst',
        owner: track.artist,
        owner_mid: track.up_mid ?? null,
        owner_avatar: track.up_avatar ?? null,
        stats: {
          views: track.views ?? 0,
          danmaku: 233,
          likes: 1200,
          coins: 88,
          favorites: 166,
          shares: 7,
          replies: 12,
        },
        pubdate: Math.floor(Date.now() / 1000) - 86400,
        tname: track.tname ?? null,
        pages,
        current_page: currentPage,
        page_progress: progress?.parts ?? [],
        resume_ms: resume,
        // 预览给一个三集合集：换成别的视频时把当前这条换进第一集，右栏合集能验到。
        season: new URLSearchParams(window.location.search).has('seasonNone') ? null : {
          id: 1,
          title: '预览合集 · 精选现场',
          work_count: 3,
          episodes: [track, ...CATALOG.filter((t) => t.key !== track.key).slice(0, 2)].map((t) => ({
            key: t.key,
            title: t.title,
            cover: t.cover ?? null,
            duration_ms: t.duration_ms ?? 30_000,
            views: t.views ?? null,
            current: t.key === track.key,
          })),
        },
        // 联合投稿：默认给四个署名（同一个人两个角色、一个长昵称），?staff=none 看单作者布局。
        staff:
          new URLSearchParams(window.location.search).get('staff') === 'none'
            ? []
            : [
                { mid: track.up_mid ?? 9001, name: track.artist, face: track.up_avatar ?? null, title: 'UP主' },
                { mid: 9002, name: '陈亦洺', face: null, title: '作曲' },
                { mid: 9003, name: '音阙诗听', face: null, title: '后期' },
                { mid: 9003, name: '音阙诗听', face: null, title: '混音' },
                { mid: 9004, name: '一个很长的合作成员昵称用来验证换行', face: null, title: '动画' },
              ],
        // 预览模式不真的取流，播放器会落到错误层；这里给一个不存在的本机地址。
        manifest_url: highlightMedia || `http://127.0.0.1:1/m/${track.key}-${currentPage}${args.backup_line ? '-backup' : ''}.mpd`,
        has_backup: !new URLSearchParams(location.search).has('singleLine'),
        on_backup: Boolean(args.backup_line),
        // 观看页拿到的 duration 是当前这一 P 的时长，不是整条投稿的总长。
        duration_ms: pages.find((entry) => entry.no === currentPage)?.duration_ms ?? track.duration_ms ?? 30_000,
        qualities: [
          { id: 80, label: '1080P', width: 1920, height: 1080, bandwidth: 2_400_000 },
          { id: 64, label: '720P', width: 1280, height: 720, bandwidth: 1_200_000 },
        ],
        audio_quality: 192,
      }
    }
    case 'comment_add': {
      const key = str(args, 'key')
      const text = str(args, 'text').trim()
      if (!text) throw fail('input', '评论不能为空')
      const list = sentComments.get(key) ?? []
      const id = `local-${Date.now()}`
      list.unshift({ text, at: Date.now(), id })
      sentComments.set(key, list)
      await sleep(120)
      return id
    }
    case 'watch_comments': {
      const cursor = args.cursor == null ? null : str(args, 'cursor')
      const ownerMid = findTrack(str(args, 'key'))?.up_mid ?? null
      // 浏览器预览的长列表压测夹具：1000 条长评论，每页 20 条。
      if (import.meta.env.DEV && new URLSearchParams(window.location.search).has('manyComments')) {
        const page = Number(cursor ?? '1') || 1
        const pageSize = 20
        const total = 1000
        const longText =
          '前奏一响，DNA 动了。副歌一进来，整个人被拽回第一次听它的下午。耳机里循环的只有这一首，旋律没变，听歌的人已经被生活推着走了很远。'.repeat(7)
        const items = Array.from({ length: pageSize }, (_, index) => {
          const n = (page - 1) * pageSize + index
          return {
            id: `many-${n}`,
            mid: 9000 + n,
            author: `预览用户${n}`,
            avatar: null,
            text: `这是第 ${n + 1} 条压测评论。${longText}`,
            emotes: [],
            mentions: [],
            pictures: [],
            level: (n % 6) + 1,
            vip: false,
            likes: n % 97,
            at: Math.floor(Date.now() / 1000) - n * 60,
            replies: [],
            reply_count: 0,
            pinned: false,
            up_liked: false,
            liked: false,
            medal: null,
          }
        })
        return {
          total,
          page,
          next: page * pageSize < total ? String(page + 1) : null,
          items,
          has_more: page * pageSize < total,
        }
      }
      // 预览只造一页评论：带游标再来就回空，界面上不会原样重复一遍。
      if (cursor) return { total: COMMENT_SEEDS.length, page: 1, next: null, items: [], has_more: false }
      const mine = (sentComments.get(str(args, 'key')) ?? []).map((c) => ({
        id: c.id,
        mid: 1,
        author: '我',
        avatar: null,
        text: c.text,
        emotes: [],
        mentions: [],
        level: 6,
        vip: false,
        likes: 0,
        at: Math.floor(c.at / 1000),
        replies: [],
        reply_count: 0,
        pinned: false,
        up_liked: false,
        liked: false,
        medal: null,
      }))
      return {
        total: COMMENT_SEEDS.length + mine.length,
        page: 1,
        next: null,
        has_more: false,
        items: [...mine, ...COMMENT_SEEDS.map((seed, i) => ({
          id: i === 0 ? '1' : `seed-${i}`,
          // 第一条是「UP主本人」，mid 要和当前视频作者一致，只看 UP 主才筛得出来。
          mid: i === 0 && ownerMid !== null ? ownerMid : seed.mid,
          author: seed.author,
          avatar: null,
          text: i === 0 && import.meta.env.DEV && new URLSearchParams(window.location.search).has('commentJumps')
            ? 'P1 03:20 正片演示\nP2 03:20 对照演示\n03:20 无页码的小结\nP3 09:00 跳过不存在的页'
            : i === 1 ? '@阿明 谢谢 @阿明，这段前奏我也循环了很久。' : seed.text,
          emotes: [],
          mentions: i === 1 ? [['阿明', 90002]] : [],
          pictures:
            i === 0
              ? ['七里香', '晴天', '起风了', '江南']
                  .map((name) => trackByTitle(name)?.cover)
                  .filter((src): src is string => Boolean(src))
              : [],
          level: seed.level,
          vip: i === 1,
          likes: 30 - i * 3,
          at: Math.floor(Date.now() / 1000) - i * 600,
          replies: i === 0
            ? [
                {
                  id: 'seed-0-r1',
                  root: 1,
                  parent: 1,
                  dialog: 9001,
                  mid: 9001,
                  author: '楼里的路人',
                  avatar: null,
                  text: '这是楼中楼预览的第一条。',
                  emotes: [],
                  mentions: [],
                  level: 4,
                  vip: false,
                  likes: 2,
                  at: Math.floor(Date.now() / 1000) - 500,
                  replies: [],
                  reply_count: 0,
                  pinned: false,
                  up_liked: false,
                  liked: false,
                  medal: null,
                },
                {
                  id: 'seed-0-r2',
                  root: 1,
                  parent: 9001,
                  dialog: 9001,
                  mid: 9002,
                  author: '接话的人',
                  avatar: null,
                  text: '这是回复楼里路人的一条，点查看对话。',
                  emotes: [],
                  mentions: [],
                  level: 5,
                  vip: false,
                  likes: 1,
                  at: Math.floor(Date.now() / 1000) - 400,
                  replies: [],
                  reply_count: 0,
                  pinned: false,
                  up_liked: false,
                  liked: false,
                  medal: null,
                },
              ]
            : [],
          reply_count: i === 0 ? 2 : 0,
          pinned: i === 0,
          up_liked: i === 2,
          liked: false,
          medal: seed.medal
            ? {
                name: seed.medal,
                level: 12,
                color: 0xff87a1bc,
                color_end: 0xff3d3d3d,
                color_border: 0xff87a1bc,
                color_name: 0xffffffff,
                color_level: 0xffffffff,
                level_bg: 0xff3d3d3d,
              }
            : null,
        }))],
      }
    }
    case 'watch_replies': {
      const cursor = typeof args.cursor === 'string' ? args.cursor : null
      return {
        total: 2,
        page: 0,
        next: null,
        has_more: false,
        items:
          cursor === null
            ? [
                {
                  id: 'r1',
                  root: 1,
                  parent: 1,
                  dialog: 1,
                  mid: 90001,
                  author: '楼里的路人',
                  avatar: null,
                  text: '这条是楼中楼预览数据。',
                  emotes: [],
                  mentions: [],
                  level: 4,
                  vip: false,
                  likes: 2,
                  at: Math.floor(Date.now() / 1000) - 300,
                  replies: [],
                  reply_count: 0,
                  pinned: false,
                  up_liked: false,
                  liked: false,
                  medal: null,
                },
              ]
            : [],
      }
    }
    case 'watch_later_set': {
      const key = str(args, 'key')
      if (bool(args, 'on')) laterKeys.add(key)
      else {
        if (laterOrganizer && !laterRemoveFailed && key === CATALOG[2]!.key) {
          laterRemoveFailed = true
          throw fail('internal', '预览服务器暂时未移除这条视频')
        }
        laterKeys.delete(key)
      }
      return null
    }
    case 'health':
      return { ok: true, version: '0.1.0', engine: 'browser-mock', platform: 'web' }
    case 'export_library_backup': {
      const now = new Date()
      const pad = (value: number) => String(value).padStart(2, '0')
      const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`
      return `backup-${stamp}.sqlite`
    }
    case 'open_external':
      return null
    case 'save_screenshot':
      return `~/Pictures/oh-bilibili/${str(args, 'name')}.png`
    case 'save_original_image':
      return '~/Pictures/oh-bilibili/B站图片-预览.jpg'
    case 'save_note_markdown':
      return `~/Documents/oh-bilibili/${documentStem(str(args, 'name'))}.md`
    case 'save_subtitle_text': {
      const extension = str(args, 'extension')
      if (extension !== 'srt' && extension !== 'txt') throw fail('input', '字幕只能导出成 srt 或 txt')
      const name = str(args, 'name')
      const content = str(args, 'content')
      if (!content.trim()) throw fail('input', '没有可导出的字幕')
      savedSubtitles.push({ name, content, extension })
      return `~/Documents/oh-bilibili/${documentStem(name)}.${extension}`
    }
    case 'comment_del': {
      const list = sentComments.get(str(args, 'key'))
      if (list) sentComments.set(str(args, 'key'), list.filter((c) => c.id !== str(args, 'rpid')))
      return null
    }
    case 'comment_like':
      return null
    case 'comment_hate':
      return null
    case 'video_meta': {
      if (slowStage) await sleep(170)
      const track = findTrack(str(args, 'key'))
      if (!track) throw fail('input', '预览模式没有这条视频')
      return {
        desc: '预览模式下的视频简介。',
        pubdate: Math.floor(Date.now() / 1000) - 86400,
        views: track.views ?? 0,
        danmaku: track.danmaku ?? 0,
        replies: 42,
        favorites: 1_024,
        coins: 186,
        shares: 57,
        likes: 2_048,
        tname: track.tname ?? null,
        current_page: 1,
        pages: previewPages(track),
        season: null,
      }
    }
    case 'inbox_tags': {
      const key = str(args, 'key')
      if (import.meta.env.DEV && key === 'BV1xx411c7mD' && new URLSearchParams(location.search).has('inboxHoldFirstTag')) {
        await new Promise(resolve => window.addEventListener('preview-inbox-release-tag', resolve, { once: true }))
      }
      const track = findTrack(key)
      const season = key === 'BV1xx411c7mD' ? mockSeasonOf(key) : null
      return { category: track?.tname ?? (season ? '音乐' : '生活'), season: season && { id: season.id, title: season.title } }
    }
    case 'double_click_interval_ms':
      return 500
    case 'theme_preference':
      if (args.mode == null) return useThemePreference.getState().preference
      if (!isThemePreference(args.mode)) throw fail('input', '主题只能是 light、dark 或 system')
      return args.mode
    case 'show_main_window':
      return
    case 'listen_awake': {
      if (typeof args.enabled === 'boolean') {
        listenAwakeFallback = args.enabled
        try {
          localStorage.setItem('preview.listenAwake', String(args.enabled))
        } catch {
          // 受限存储环境回退到内存态
        }
      }
      try {
        return localStorage.getItem('preview.listenAwake') === 'true'
      } catch {
        return listenAwakeFallback
      }
    }
    case 'video_brief': {
      const key = str(args, 'key')
      const found = CATALOG.find((track) => track.key === key)
      if (found) return found
      return {
        key,
        title: '站内素材预览',
        artist: '预览 UP',
        duration_ms: 180_000,
        cover: CATALOG[0]?.cover ?? null,
      }
    }
    case 'season_of': {
      return mockSeasonOf(str(args, 'key'))
    }
    case 'season_follow_list':
      return mockSeasonFollowList()
    case 'season_follow':
      return mockSeasonFollow(str(args, 'key'))
    case 'season_follow_remove':
      return mockSeasonFollowRemove(num(args, 'id'))
    case 'season_follow_refresh_all':
      return {
        items: mockSeasonFollowRefreshAll(),
        failed: new URLSearchParams(window.location.search).has('seasonFollowRefreshFail') ? [1] : [],
      }
    case 'season_follow_open':
      return mockSeasonFollowOpen(num(args, 'id'))
    case 'season_follow_ack':
      return mockSeasonFollowAck(num(args, 'id'), args.episode_keys as string[] | undefined)
    case 'season_follow_download_remaining': {
      const keys = mockSeasonDownloadKeys(num(args, 'id'))
      for (const key of keys) await mockInvoke('download_enqueue', { key })
      return keys.length
    }
    case 'season_follow_download_active':
      return false
    case 'danmaku_heat':
      return []
    case 'download_open_dir':
      return null
    case 'follow_set':
      // 预览里不真的改关注关系，返回成功即可；界面上按钮会切成「已关注」。
      await sleep(250)
      // ?followFail=1 专门用来看失败后重试的就地状态。
      if (new URLSearchParams(window.location.search).get('followFail') === '1') {
        throw fail('internal', '预览：关注请求失败')
      }
      return null
    case 'relation_followed':
      return false
    case 'relation_followed_many': {
      const mids = Array.isArray(args.mids) ? (args.mids as number[]) : []
      return mids.map((mid): [number, boolean] => [mid, false])
    }
    case 'following': {
      const page = Math.max(1, Math.trunc(num(args, 'page')))
      if (import.meta.env.DEV) performance.mark('following_page', { detail: page })
      // 真接口登录态失效会报 needs_login；listError 场景由上面的开关单独覆盖。
      if (!state.auth.logged_in && !listError) throw fail('needs_login', '需要登录')
      if (followSlow) await sleep(450)
      if (followFailPage === page && !failedFollowPages.has(page)) {
        failedFollowPages.add(page)
        throw { class: 'retryable', message: 'operation timed out' } satisfies WireError
      }
      const second = state.auth.user?.mid === 4381285
      const seeds = second ? FOLLOW_SEEDS_B : FOLLOW_SEEDS
      const base = second ? FOLLOW_B_MID_BASE : FOLLOW_MID_BASE
      const users = seeds.map((seed, i) => ({
        mid: base + i,
        name: seed.name,
        face: null,
        sign: seed.sign,
        official: seed.official,
        vip: seed.vip,
        mutual: seed.mutual,
        special: seed.special,
      }))
      if (typographyMode !== null && users[0]) Object.assign(users[0], { name: sampleName, sign: sampleNote })
      const start = (page - 1) * 50
      return [users.slice(start, start + 50), users.length]
    }
    case 'space_picks': {
      if (!spaceShowcase || spaceEmpty) return []
      const tracks = previewSpaceWorks(num(args, 'mid'))
      return str(args, 'kind') === 'pinned' ? tracks.slice(-1) : tracks.slice(0, 3)
    }
    case 'space_catalog_order': return [2, 1, 8, 7, 3, 4, 5, 10, 9, 23, 26, 21, 22, 25]
    case 'space_catalog': {
      const { kind } = args.catalog as { kind: string }
      const empty = { status: 'public', items: [], more: false, offset: null }
      if (!spaceShowcase || spaceEmpty) return empty
      const page = num(args, 'page')
      if (kind === 'anime') return { status: 'private' }
      const track = previewSpaceWorks(num(args, 'mid'))[0]
      const item = kind === 'created' ? { title: '影像收藏', destination: { kind: 'folder', id: 100 } }
        : kind === 'folder' && track ? { title: track.title, destination: { kind: 'video', track } }
        : kind === 'reading_lists' ? { title: '拍摄笔记', destination: { kind: 'reading_list', id: 10 } }
        : kind === 'reading_list' || kind === 'opus' ? { title: page > 1 ? '拍摄续记' : '开拍啦', destination: { kind: 'web', url: 'https://www.bilibili.com/' } }
        : null
      const more = kind === 'opus' && page === 1
      return { ...empty, items: item ? [{ cover: track?.cover ?? null, detail: null, ...item }] : [], more, offset: more ? '1271245104890249267' : null }
    }
    case 'space_collections': {
      const tracks = previewSpaceWorks(num(args, 'mid'))
      if (!spaceShowcase || spaceEmpty || !tracks.length) return [[], 0]
      return [[
        { kind: 'season', id: 1, name: '镜头背后', total: tracks.length, cover: tracks[0]?.cover ?? null },
        { kind: 'series', id: 2, name: '拍摄手记', total: 1, cover: tracks.at(-1)?.cover ?? null },
      ], 2]
    }
    case 'space_collection_works': {
      if (!spaceShowcase || spaceEmpty) return [[], 0]
      const tracks = previewSpaceWorks(num(args, 'mid'))
      const works = str(args, 'kind') === 'series' ? tracks.slice(-1) : tracks
      return [works, works.length]
    }
    case 'space_videos': {
      if (spaceEmpty) return [[], 0]
      const page = Math.max(1, Math.trunc(num(args, 'page')))
      const size = 50
      const start = (page - 1) * size
      // 空间接口按 mid 返回自己的投稿；排序参数要真的改变顺序，
      // 否则「切排序不换页首」这类测试永远是假通过。
      const mid = num(args, 'mid')
      const order = str(args, 'order')
      if (mid === spaceSlowMid) await sleep(1200)
      let owned = CATALOG.filter((track) => !mid || track.up_mid === mid)
      if (owned.length === 0 && mid) owned = followTracks(mid) ?? []
      // 预览里有一位「多页作者」：用来验证翻页、切排序后页码和总数不丢。
      const longAuthor =
        import.meta.env.DEV && new URLSearchParams(window.location.search).has('authorLong')
      if (longAuthor && mid) {
        const base = owned.length > 0 ? owned : CATALOG.slice(0, 5)
        owned = Array.from({ length: 125 }, (_, index) => {
          const seed = base[index % base.length]!
          return {
            ...seed,
            key: `${seed.key}-long-${index}`,
            title: `${seed.title} 第 ${index + 1} 期`,
            // 播放量随期数递增：切「最多播放」后第一张卡必须真的换人，
            // 否则「切排序不换页首」验的是假数据。
            views: 1_000_000 + index * 1000,
          }
        })
      }
      const keyword = str(args, 'keyword').trim().toLocaleLowerCase()
      const sorted = keyword ? owned.filter(track => track.title.toLocaleLowerCase().includes(keyword)) : [...owned]
      if (typographyMode !== null && mid === sampleTrack.up_mid) sorted[0] = sampleTrack
      if (order === 'click') sorted.sort((a, b) => (b.views ?? 0) - (a.views ?? 0))
      if (order === 'stow') sorted.sort((a, b) => (b.danmaku ?? 0) - (a.danmaku ?? 0))
      return [sorted.slice(start, start + size), sorted.length]
    }
    case 'space_stat':
      return [36, 1_240_000]
    case 'watch_later_list':
      return [...laterKeys].map((key) => {
        const track = trackOf(key)
        if (key === CATALOG[0]!.key) {
          if (laterOrganizer) return { ...track, pages: 2, progress_seconds: -1 }
          return eightPartTrack(track)
        }
        if (laterOrganizer && key === CATALOG[3]!.key) return { ...track, pages: null, progress_seconds: -1 }
        const finished = laterOrganizer && (key === CATALOG[1]!.key || key === CATALOG[2]!.key)
        return { ...track, pages: track.pages ?? 1, progress_seconds: finished ? -1 : 0 }
      })
    case 'danmaku_send':
      return null
    case 'danmaku_colored': {
      if (new URLSearchParams(location.search).has('subtitlePriority')) {
        return Array.from({ length: 5 }, (_, i) => ({ secs: 0, text: `底部弹幕 ${i + 1}`, color: 0xffffff, mode: 4 }))
      }
      // 造 12 条带时间点的弹幕（第 1~24 秒），用来验证「按时间轴出现」。
      const texts = [
        '爷青回', '这段真的顶', '耳机党狂喜', '循环第 8 遍了', '这就是 B 站',
        '前奏一响 青春就回来了', '谁 2026 年还在听', '音量调大', '泪目',
        '这个转场绝了', '单曲循环中', '干杯',
      ]
      if (num(args, 'cid') === 2) {
        texts[2] = '这段变奏好喜欢'
        texts[3] = '5'
        texts[4] = '？！'
        texts[9] = '尾奏适合循环'
      }
      // 第 3 条做成顶部弹幕、第 6 条做成底部，用来验证钉住的两种位置。
      const base = texts.map((text, i) => ({
        secs: 1 + i * 2,
        text,
        color: i % 4 === 0 ? 0xff6699 : 0xffffff,
        mode: i === 2 ? 5 : i === 5 ? 4 : 1,
      }))
      // `?mergeDanmaku` 再造三条同句滚动弹幕：10.0 / 10.8 / 11.9 秒在同一窗口，
      // 12.0 秒那条已经出窗，应该另起一条。
      if (new URLSearchParams(window.location.search).has('mergeDanmaku')) {
        base.push(
          { secs: 10, text: '前方高能', color: 0xffffff, mode: 1 },
          { secs: 10.8, text: '前方高能', color: 0xffffff, mode: 1 },
          { secs: 11.9, text: '前方高能', color: 0xffffff, mode: 1 },
          { secs: 12, text: '前方高能', color: 0xffffff, mode: 1 },
          { secs: 10.4, text: '前方高能！', color: 0xffffff, mode: 1 },
        )
      }
      return base
    }
    case 'library_playlists':
      if (libraryEmpty) return []
      return state.playlists.map((item) => ({ id: item.id, name: item.name }))
    case 'library_create': {
      const name = str(args, 'name').trim()
      if (name.length === 0) throw fail('input', '歌单名不能为空')
      if (state.playlists.some((item) => item.name === name)) throw fail('input', '已经有同名歌单了')
      const nextId = Math.max(0, ...state.playlists.map((item) => item.id)) + 1
      const playlist = { id: nextId, name, keys: [] as string[] }
      state.playlists.push(playlist)
      emit({ type: 'library_changed' })
      return { id: playlist.id, name: playlist.name }
    }
    case 'library_add': {
      const playlist = playlistOf(Math.trunc(num(args, 'playlist_id')))
      const key = str(args, 'key')
      trackOf(key)
      if (playlist.keys.includes(key)) throw fail('input', `《${playlist.name}》里已经有这首歌了`)
      playlist.keys.push(key)
      emit({ type: 'library_changed' })
      return null
    }
    case 'library_rename': {
      const playlist = playlistOf(Math.trunc(num(args, 'playlist_id')))
      const name = str(args, 'name').trim()
      if (name.length === 0) throw fail('input', '歌单名不能为空')
      if (state.playlists.some((item) => item.id !== playlist.id && item.name === name)) {
        throw fail('input', '已经有同名歌单了')
      }
      playlist.name = name
      emit({ type: 'library_changed' })
      return { id: playlist.id, name: playlist.name }
    }
    case 'library_delete': {
      const id = Math.trunc(num(args, 'playlist_id'))
      state.playlists = state.playlists.filter((item) => item.id !== id)
      emit({ type: 'library_changed' })
      return null
    }
    case 'library_remove_track': {
      const playlist = playlistOf(Math.trunc(num(args, 'playlist_id')))
      const key = str(args, 'key')
      playlist.keys = playlist.keys.filter((item) => item !== key)
      emit({ type: 'library_changed' })
      return null
    }
    case 'library_reorder': {
      const playlist = playlistOf(Math.trunc(num(args, 'playlist_id')))
      const key = str(args, 'key')
      const beforeKey = typeof args.before_key === 'string' ? args.before_key : null
      const from = playlist.keys.indexOf(key)
      if (from < 0) throw fail('input', '要移动的项不在这个歌单里')
      if (beforeKey !== null && !playlist.keys.includes(beforeKey)) {
        throw fail('input', '目标项不在这个歌单里')
      }
      if (beforeKey !== key) {
        playlist.keys.splice(from, 1)
        if (beforeKey === null) {
          playlist.keys.push(key)
        } else {
          playlist.keys.splice(playlist.keys.indexOf(beforeKey), 0, key)
        }
        emit({ type: 'library_changed' })
      }
      return playlist.keys.flatMap((k) => {
        const track = findTrack(k)
        return track ? [track] : []
      })
    }
    case 'library_tracks': {
      const playlist = playlistOf(Math.trunc(num(args, 'playlist_id')))
      const failing = libraryPartial && playlist.id === 2 && !libraryPartialRecovered
      if (libraryPartial) performance.mark('library_tracks', { detail: playlist.id })
      await sleep(90)
      if (failing) {
        libraryPartialRecovered = true
        throw Object.assign(new Error('预览：歌单读取失败'), { class: 'retryable' })
      }
      if (libraryPartial && playlist.id === 3) return []
      return playlist.keys.flatMap((key) => {
        const track = findTrack(key)
        if (!track) return []
        return [
          libraryBrokenCover && playlist.id === 4
            ? { ...track, cover: 'https://example.invalid/broken.jpg' }
            : track,
        ]
      })
    }
    case 'coin_set': {
      if (new URL(window.location.href).searchParams.has('failCoin')) {
        throw fail('internal', '投币回执超时')
      }
      const key = str(args, 'key')
      state.coins.set(key, Math.min(2, (state.coins.get(key) ?? 0) + num(args, 'count')))
      if (bool(args, 'also_like')) state.likes.add(key)
      return null
    }
    case 'relation_states': {
      const keys = Array.isArray(args.keys) ? (args.keys as string[]) : []
      return keys.map((key) => [key, state.likes.has(key), state.favs.has(key), state.coins.get(key) ?? 0])
    }
    case 'like_set': {
      const key = str(args, 'key')
      if (bool(args, 'liked')) state.likes.add(key)
      else state.likes.delete(key)
      return null
    }
    case 'unfav_from':
      return null
    case 'fav_set': {
      const key = str(args, 'key')
      if (bool(args, 'faved')) state.favs.add(key)
      else state.favs.delete(key)
      return null
    }
    case 'lyrics_get':
      return buildLyrics(trackOf(str(args, 'key')))
    case 'auth_status':
      return state.auth
    case 'auth_refresh':
      return state.auth
    case 'auth_qrcode': {
      const key = `qr-${Date.now().toString(36)}`
      state.qr = {
        key,
        url: `https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1&qrcode_key=${key}`,
        startedAt: Date.now(),
        expiresIn: 180_000,
        confirmed: false,
      }
      return { key, url: state.qr.url, expires_in_ms: state.qr.expiresIn }
    }
    case 'qr_svg': {
      const text = str(args, 'text')
      const cells: string[] = []
      for (let i = 0; i < 21 * 21; i += 1) {
        if ((i * 7 + text.length) % 5 < 2) cells.push(`M${i % 21} ${Math.floor(i / 21)}h1v1h-1z`)
      }
      return `<svg xmlns="http://www.w3.org/2000/svg" width="168" height="168" viewBox="0 0 21 21" shape-rendering="crispEdges"><rect width="21" height="21" fill="#ffffff"/><path d="${cells.join('')}" fill="#000000"/></svg>`
    }
    case 'auth_poll': {
      const key = str(args, 'key')
      if (!state.qr || state.qr.key !== key) return { state: 'expired', auth: null } satisfies QrStatus
      const elapsed = Date.now() - state.qr.startedAt
      if (elapsed >= state.qr.expiresIn) return { state: 'expired', auth: null } satisfies QrStatus
      if (elapsed >= 5200) {
        state.auth = {
          logged_in: true,
          user: { mid: 4381285, uname: '夜航星', avatar: avatarArt(), level: 6, coins: 308.6 },
        }
        if (!state.qr.confirmed) {
          state.qr.confirmed = true
          emit({ type: 'auth_changed', auth: state.auth })
        }
        return { state: 'confirmed', auth: state.auth } satisfies QrStatus
      }
      if (elapsed >= 2400) return { state: 'scanned', auth: null } satisfies QrStatus
      return { state: 'waiting', auth: null } satisfies QrStatus
    }
    case 'auth_logout':
      state.auth = { logged_in: false, user: null }
      state.qr = null
      emit({ type: 'auth_changed', auth: state.auth })
      return state.auth
    case 'download_enqueue': {
      const key = str(args, 'key')
      const part = key.match(/^(BV[a-zA-Z0-9]+)_p([1-9][0-9]*)$/)
      const track = trackOf(part?.[1] ?? key)
      const existing = state.downloads.find((item) => item.key === key)
      if (existing && (existing.state === 'queued' || existing.state === 'running')) return { ...existing }
      const title = part ? `${track.title} · P${part[2]}` : track.title
      const view: DownloadView = { key, title, cover: track.cover, state: 'queued', progress: 0, path: null, error: null }
      const index = state.downloads.findIndex((item) => item.key === key)
      if (index >= 0) state.downloads[index] = view
      else state.downloads.push(view)
      emit({ type: 'download', view: { ...view } })
      return { ...view }
    }
    case 'download_remove_record': {
      const key = str(args, 'key')
      state.downloads = state.downloads.filter((d) => d.key !== key)
      return state.downloads
    }
    case 'download_cancel': {
      const key = str(args, 'key')
      const existing = state.downloads.find((d) => d.key === key)
      if (existing && (existing.state === 'queued' || existing.state === 'running')) {
        state.downloads = state.downloads.filter((d) => d.key !== key)
        emit({ type: 'downloads_changed' })
      }
      return state.downloads.map((item) => ({ ...item }))
    }
    case 'download_delete_audio': {
      const key = str(args, 'key')
      state.downloads = state.downloads.filter((d) => d.key !== key)
      return state.downloads
    }
    case 'download_reveal':
      return null
    case 'download_space': {
      const done = state.downloads.filter(item => item.state === 'done')
      return {
        sizes: Object.fromEntries(done.map((item, i) => [item.key, (i + 1) * 3700000])),
        heard: done.filter(item => (state.historyPositions.get(item.key) ?? 0) > 0).map(item => item.key),
        policy: readMockDownloadPolicy(),
      }
    }
    case 'download_set_policy': {
      const policy = parseMockDownloadPolicy(args.policy)
      downloadPolicyFallback = policy
      try {
        localStorage.setItem('preview.downloadPolicy', JSON.stringify(policy))
      } catch {
        // 受限存储环境回退到内存态
      }
      return null
    }
    case 'download_rename': {
      const item = state.downloads.find(item => item.key === str(args, 'key'))
      if (item?.path) item.path = item.path.replace(/[^/]+(\.[^.]+)$/, str(args, 'name') + '$1')
      return null
    }
    case 'downloads_list':
      return state.downloads.map((item) => ({ ...item }))
    case 'sync_now':
      setTimeout(() => emit({ type: 'library_changed' }), 400)
      if (import.meta.env.DEV && new URLSearchParams(window.location.search).has('syncPartial')) {
        return { synced: 1, deferred: 2, rejected: 0, detail: '请求超时' }
      }
      return { synced: 0, deferred: 0, rejected: 0, detail: null }
    default:
      throw fail('internal', `浏览器 mock 还没有实现 ${command}`)
  }
}
