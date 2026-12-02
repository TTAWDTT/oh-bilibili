import type { AppEvent, AuthSnapshot, DownloadView, PageRef, PlayerPhase, PlayerSnapshot, RepeatMode, SleepTimer, Track, WatchProgress } from './contract'
import { CATALOG, findTrack, PLAYLIST_SEEDS, trackByTitle } from './mockCatalog'
import type { PlaybackResume } from './ipc'
import { clamp } from './format'

export type MockPlaylist = { id: number; name: string; keys: string[] }

export type MockState = {
  watchAutoplay: Map<string, 'off' | 'parts' | 'next'>
  watchPage: { key: string; page: PageRef } | null
  keys: string[]
  index: number | null
  localKey: string | null
  /** 最近一次清空前的队列，供撤销恢复。 */
  clearedQueue: { keys: string[]; index: number | null } | null
  phase: PlayerPhase
  /** 观看页打开时是 watch，退回列表就回到 listen。 */
  mode: 'listen' | 'watch'
  position: number
  duration: number
  volume: number
  holdingSpeed: boolean
  repeat: RepeatMode
  sleep: SleepTimer | null
  shuffle: boolean
  likes: Set<string>
  favs: Set<string>
  coins: Map<string, number>
  playlists: MockPlaylist[]
  downloads: DownloadView[]
  historyPositions: Map<string, number>
  watchProgress: Map<string, WatchProgress>
  offlineKeys: Set<string>
  /** 被删掉的历史条目 key。 */
  historyHidden: Set<string>
  historyCleared: boolean
  auth: AuthSnapshot
  qr: { key: string; url: string; startedAt: number; expiresIn: number; confirmed: boolean } | null
}

const downloadSeeds: Omit<DownloadView, 'key' | 'cover'>[] = [
  {
    title: '晴天',
    state: 'done',
    progress: 1,
    path: '~/Music/BiliMusic/周杰伦 - 晴天.m4a',
    error: null,
  },
  {
    title: '海底',
    state: 'running',
    progress: 0.38,
    path: null,
    error: null,
  },
  {
    title: '起风了',
    state: 'missing',
    progress: 0,
    path: '~/Music/BiliMusic/起风了.m4a',
    error: null,
  },
]

const loggedIn =
  import.meta.env.DEV && new URLSearchParams(window.location.search).has('loggedIn')

const reactedKeys = CATALOG.slice(0, 1).map((track) => track.key)

function initialHistoryPositions(): Map<string, number> {
  const value = new URLSearchParams(window.location.search).get('seasonProgress')
  if (value) {
    return new Map(value.split(',').flatMap((entry) => {
      const [index = 0, position = 0] = entry.split(':').map(Number)
      const track = CATALOG[index - 1]
      return track ? [[track.key, position] as [string, number]] : []
    }))
  }
  return new Map(CATALOG.slice(0, 2).map((track) => [track.key, 12_000]))
}

export const state: MockState = {
  watchAutoplay: new Map(),
  watchPage: null,
  keys: [],
  index: null,
  localKey: null,
  clearedQueue: null,
  phase: 'idle',
  mode: 'listen',
  position: 0,
  duration: 0,
  volume: 0.72,
  holdingSpeed: false,
  repeat: 'off',
  sleep: null,
  shuffle: false,
  likes: new Set(reactedKeys),
  favs: new Set(reactedKeys),
  coins: new Map(reactedKeys.map((key) => [key, 1])),
  playlists: PLAYLIST_SEEDS.map((seed) => ({
    id: seed.id,
    name: seed.name,
    keys: seed.titles.flatMap((title) => {
      const track = trackByTitle(title)
      return track ? [track.key] : []
    }),
  })),
  downloads: downloadSeeds.flatMap((view) => {
    const track = trackByTitle(view.title)
    return track ? [{ ...view, key: track.key, cover: track.cover }] : []
  }),
  historyPositions: initialHistoryPositions(),
  watchProgress: new Map(),
  offlineKeys: new Set(),
  historyHidden: new Set<string>(),
  historyCleared: false,
  auth: loggedIn
    ? {
        logged_in: true,
        user: {
          mid: 1960976249,
          uname: '-芜芜芜芜芜芜芜湖-',
          avatar: null,
          level: 5,
          coins: 307.6,
        },
      }
    : { logged_in: false, user: null },
  qr: null,
}

const listeners = new Set<(event: AppEvent) => void>()

export function emit(event: AppEvent): void {
  for (const listener of [...listeners]) listener(event)
}

export function mockSubscribe(listener: (event: AppEvent) => void): () => void {
  ensureClock()
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function fail(kind: 'input' | 'internal' | 'needs_login', message: string): Error & { class: string } {
  const error = new Error(message) as Error & { class: string }
  error.class = kind
  return error
}

export function trackOf(key: string): Track {
  const track = findTrack(key)
  if (!track) throw fail('input', '找不到这首歌')
  return track
}

export function playlistOf(id: number): MockPlaylist {
  const playlist = state.playlists.find((item) => item.id === id)
  if (!playlist) throw fail('input', '歌单不存在')
  return playlist
}

function currentTrack(): Track | null {
  if (state.localKey) return findTrack(state.localKey)
  return state.index === null ? null : findTrack(state.keys[state.index] ?? '')
}

type MockAudioSettings = Pick<PlayerSnapshot, 'speed' | 'normalize' | 'voice'>
const audioProfiles = new Map<string, MockAudioSettings>()
const audioDefaults: MockAudioSettings = { speed: 1, normalize: false, voice: false }

function audioScope(track: Track | null): string {
  if (!track) return ''
  if (!new URLSearchParams(location.search).has('seasonNone')) return 'season:1'
  return previewPages(track).length > 1 ? track.key : ''
}

export function updateMockAudio(patch: Partial<MockAudioSettings>, importDefault = false): void {
  const scope = importDefault ? '' : audioScope(currentTrack())
  if (importDefault && audioProfiles.has(scope)) return
  const previous = audioProfiles.get(scope) ?? audioProfiles.get('') ?? audioDefaults
  audioProfiles.set(scope, { ...previous, ...patch })
}

export function snapshot(): PlayerSnapshot {
  const track = currentTrack()
  return {
    phase: state.phase,
    page: !state.localKey && state.watchPage?.key === track?.key ? state.watchPage?.page ?? null : null,
    track: track && state.localKey ? { ...track, cover: null } : track,
    local: state.localKey !== null,
    mode: state.mode,
    position_ms: Math.round(state.position),
    duration_ms: state.duration,
    volume: state.volume,
    ...(audioProfiles.get(audioScope(track)) ?? audioProfiles.get('') ?? audioDefaults),
    ...(state.holdingSpeed ? { speed: 2 } : {}),
    repeat: state.repeat,
    sleep: state.sleep,
    shuffle: state.shuffle,
    quality_kbps: track && !state.localKey ? 192 : null,
  }
}

export function queueView() {
  const items = state.keys.flatMap((key) => {
    const track = findTrack(key)
    return track ? [track] : []
  })
  return { items, index: state.index }
}

export function previewPages(track: Track): PageRef[] {
  const params = new URLSearchParams(window.location.search)
  const many = params.has('manyPages')
  const commentJumps = params.has('commentJumps')
  const history = params.has('watchHistory') && track.key === CATALOG[0]?.key
  const count = history ? 3 : many ? 80 : params.has('multiP') || commentJumps ? 2 : track.pages ?? 1
  return Array.from({ length: count }, (_, index) => ({
    no: index + 1,
    cid: (many ? 100 : 1) + index,
    title: index === 0 ? track.title : index === 61 ? '晴天 · 现场版' : index === 1 ? '第二 P · 预览' : `第 ${index + 1} 集 · 预览`,
    duration_ms: history ? (index === 1 ? 192_000 : 197_000) : many ? 30_000 + index * 1000 : commentJumps ? 300_000 : track.duration_ms ?? 30_000,
  }))
}

export function playIndex(index: number, resume?: PlaybackResume): void {
  const track = findTrack(state.keys[index] ?? '')
  if (!track) {
    endPlayback()
    return
  }
  state.index = index
  state.localKey = state.offlineKeys.has(track.key) ? track.key : null
  const pages = resume || state.watchAutoplay.has(track.key) ? previewPages(track) : []
  const page = pages.find((part) => part.no === resume?.page) ?? pages[0]
  state.watchPage = page ? { key: track.key, page } : null
  state.duration = page?.duration_ms ?? track.duration_ms ?? 30_000
  state.position = resume && page?.no === resume.page ? clamp(resume.position_ms, 0, state.duration) : 0
  state.phase = 'playing'
  emit({ type: 'now_playing', track, index })
  emit({ type: 'state', snapshot: snapshot() })
  emit({ type: 'progress', position_ms: state.position, duration_ms: state.duration, level: 0 })
}

export function saveMockWatchProgress(finished = false): void {
  const current = state.watchPage
  if (state.mode !== 'watch' || !current || currentTrack()?.key !== current.key) return
  if (!finished && (!['playing', 'paused'].includes(state.phase) || state.position < 5000)) return
  const old = state.watchProgress.get(current.key)
  const part = {
    page: current.page.no,
    position_ms: finished ? 0 : Math.round(state.position),
    duration_ms: current.page.duration_ms,
    finished: finished || Boolean(old?.parts.find((part) => part.page === current.page.no)?.finished),
  }
  state.watchProgress.set(current.key, {
    last_page: part.page,
    parts: [...(old?.parts.filter((item) => item.page !== part.page) ?? []), part],
  })
}

export function endPlayback(): void {
  saveMockWatchProgress(true)
  state.phase = 'ended'
  state.position = state.duration
  emit({ type: 'progress', position_ms: state.position, duration_ms: state.duration, level: 0.35 })
  emit({ type: 'stopped' })
}

export function step(direction: 1 | -1, announce = false): void {
  const total = state.keys.length
  const current = state.index
  if (total === 0 || current === null) return
  const track = currentTrack()
  if (direction === 1 && track && state.watchAutoplay.has(track.key)) {
    const page = state.watchPage?.key === track.key ? state.watchPage.page.no : 1
    const following = previewPages(track).find((item) => item.no === page + 1)
    if (following) {
      playIndex(current, { page: following.no, position_ms: 0 })
      return
    }
  }
  let target = current
  if (state.shuffle && total > 1) {
    do {
      target = Math.floor(Math.random() * total)
    } while (target === current)
  } else {
    target = current + direction
    if (target < 0) {
      if (state.repeat !== 'all') {
        state.position = 0
        emit({ type: 'progress', position_ms: 0, duration_ms: state.duration, level: 0 })
        return
      }
      target = total - 1
    }
    if (target >= total) {
      if (state.repeat !== 'all') {
        if (announce) {
          emit({ type: 'notice', error: { class: 'input', message: '已经是最后一首了' }, op: '下一首' })
          return
        }
        endPlayback()
        return
      }
      target = 0
    }
  }
  playIndex(target)
}

let lastTick = performance.now()
let clock: ReturnType<typeof setInterval> | null = null

function tick(): void {
  const now = performance.now()
  const delta = Math.min(now - lastTick, 2000)
  lastTick = now

  if (state.sleep?.kind === 'minutes' && Date.now() >= state.sleep.ends_at_ms) {
    state.sleep = null
    if (state.phase === 'playing' || state.phase === 'loading') state.phase = 'paused'
    emit({ type: 'state', snapshot: snapshot() })
  }
  if (state.phase === 'playing') {
    state.position = Math.min(state.position + delta, state.duration)
    emit({ type: 'progress', position_ms: state.position, duration_ms: state.duration, level: 0.35 })
    if (state.position >= state.duration) {
      const track = currentTrack()
      const policy = state.watchAutoplay.get(track?.key ?? '')
      const lastPart = track && (state.watchPage?.page.no ?? 1) >= previewPages(track).length
      if (state.sleep?.kind === 'end_of_track') {
        state.sleep = null
        state.phase = 'ended'
        emit({ type: 'state', snapshot: snapshot() })
      }
      else if (state.repeat === 'one') state.position = 0
      else if (state.mode === 'watch' || (state.localKey && !state.offlineKeys.has(track?.key ?? '')) || policy === 'off' || (policy === 'parts' && lastPart)) endPlayback()
      else step(1)
    }
  }

  tickDownloads(delta)
}

function tickDownloads(delta: number): void {
  for (const item of state.downloads) {
    if (item.state === 'queued') {
      item.state = 'running'
      emit({ type: 'download', view: { ...item } })
    } else if (item.state === 'running') {
      item.progress = Math.min(1, item.progress + delta / 9000)
      if (item.progress >= 1) {
        item.state = 'done'
        const track = findTrack(item.key)
        item.path = `~/Music/BiliMusic/${track ? `${track.artist} - ${track.title}` : item.title}.m4a`
      }
      emit({ type: 'download', view: { ...item } })
    }
  }
}

export function ensureClock(): void {
  if (clock !== null) return
  lastTick = performance.now()
  clock = setInterval(tick, 250)
}

export function setPosition(position: number): void {
  state.position = clamp(position, 0, state.duration)
  if (state.phase === 'playing') emit({ type: 'progress', position_ms: state.position, duration_ms: state.duration, level: 0.35 })
}

/** 预览里没有真实音频：观看页打开时把这条视频的时长交给播放器状态。 */
export function setDuration(duration: number): void {
  state.duration = Math.max(1, duration)
  emit({ type: 'progress', position_ms: state.position, duration_ms: state.duration, level: 0.35 })
}
