import { create } from 'zustand'
import type { PageRef, PlayerSnapshot, QueueView, RepeatMode, SleepTimer, Track } from '../../shared/lib/contract'
import * as ipc from '../../shared/lib/ipc'
import { formatDuration } from '../../shared/lib/format'
import { readPlayhead, syncPlayhead } from '../../shared/lib/playhead'
import { setLevel } from '../../shared/lib/level'
import { readMigratedStorage } from '../../shared/lib/storage'
import { toastDone, toastFailure } from '../../app/notice'

/** 只认最后一次发起的播放/定位命令，迟到的响应不能覆盖用户更晚的操作。 */
let ticket = 0
type ConfigLane = 'speed' | 'effects' | 'repeat' | 'shuffle'
const configTickets: Record<ConfigLane, number> = {
  speed: 0,
  effects: 0,
  repeat: 0,
  shuffle: 0,
}
let initPromise: Promise<void> | null = null
/** 队列写操作串行化，防止并发追加/移除/清空相互覆盖或算错新增条数。 */
let queueChain: Promise<void> = Promise.resolve()
let queueTicket = 0

function serializeQueue<T>(work: () => Promise<T>): Promise<T> {
  const next = queueChain.then(work, work)
  queueChain = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

type PlayerStore = {
  /** 轻量进度切片：只有明确订阅它的组件才会因进度变化重渲染。 */
  progress: { position_ms: number; duration_ms: number }
  setProgress: (p: { position_ms: number; duration_ms: number }) => void
  snapshot: PlayerSnapshot | null
  /** 睡眠定时刚生效的原因。相位离开 ended 时清空，观看页据此拦住自动连播。 */
  sleepFired: 'deadline' | 'end_of_track' | null
  queue: QueueView | null
  init: () => Promise<void>
  refreshQueue: () => Promise<void>
  play: (key: string) => Promise<void>
  playContext: (keys: string[], index: number, resume?: ipc.PlaybackResume) => Promise<void>
  playQueueIndex: (index: number) => Promise<void>
  /** 队列里的 offline 标记让下一条也走本地。 */
  playLocalContext: (keys: string[], index: number) => Promise<boolean>
  toggle: () => Promise<void>
  replay: () => Promise<boolean>
  next: () => Promise<void>
  prev: () => Promise<void>
  seek: (positionMs: number) => Promise<boolean>
  setVolume: (volume: number, persist?: boolean) => Promise<void>
  toggleMute: () => Promise<void>
  setSpeed: (speed: number) => Promise<void>
  holdSpeed: (held: boolean) => Promise<void>
  setAudioEffect: (effect: 'normalize' | 'voice', enabled: boolean) => Promise<void>
  cycleRepeat: () => Promise<void>
  setShuffle: (on: boolean) => void
  appendToQueue: (tracks: Track[]) => Promise<void>
  moveInQueue: (from: string, to: string | null) => Promise<void>
  removeFromQueue: (key: string) => Promise<void>
  clearQueue: () => Promise<void>
  undoClearQueue: () => Promise<void>
  /** 最近一次清空的撤销窗口。放在 store 上，切右栏标签不会重置。 */
  clearUndo: { count: number; expiresAt: number } | null
  applyProgress: (positionMs: number, durationMs: number, level?: number, sentAtMs?: number) => void
  applySnapshot: (snapshot: PlayerSnapshot) => void
  applyTrack: (track: Track) => void
  applyBuffering: (track: Track, positionMs: number) => void
  applyStopped: () => void
}

export const PLAYBACK_SPEEDS = [2, 1.5, 1.25, 1, 0.75, 0.5] as const

/** 旧版只在浏览器里保存全局倍速。迁移成功后移除。 */
const SPEED_KEY = 'bilimusic.speed'
/** 上次的音量。引擎重新启动时也把用户的选择补回去。 */
const VOLUME_KEY = 'oh-bilibili:volume'
const LEGACY_VOLUME_KEY = 'bilimusic.volume'
const AUDIBLE_VOLUME_KEY = 'oh-bilibili:audible-volume'
const LEGACY_AUDIBLE_VOLUME_KEY = 'bilimusic.audibleVolume'
const CLEAR_UNDO_MS = 6000
let clearUndoTimer: number | null = null

function loadVolume(key = VOLUME_KEY, legacyKey = LEGACY_VOLUME_KEY): number | null {
  const raw = readMigratedStorage(key, legacyKey)
  if (raw === null) return null
  const value = Number(raw)
  if (!Number.isFinite(value)) return null
  return Math.min(1, Math.max(0, value))
}

function samePageRef(a: PageRef | null | undefined, b: PageRef | null | undefined): boolean {
  if (a === b) return true
  if (!a && !b) return true
  if (!a || !b) return false
  return a.no === b.no && a.cid === b.cid && a.title === b.title && a.duration_ms === b.duration_ms
}

function sameTrack(a: Track | null | undefined, b: Track | null | undefined): boolean {
  if (a === b) return true
  if (!a && !b) return true
  if (!a || !b) return false
  return (
    a.key === b.key &&
    a.title === b.title &&
    a.artist === b.artist &&
    a.duration_ms === b.duration_ms &&
    a.cover === b.cover &&
    a.views === b.views &&
    a.danmaku === b.danmaku &&
    a.up_avatar === b.up_avatar &&
    a.up_mid === b.up_mid &&
    a.tname === b.tname &&
    a.typeid === b.typeid &&
    a.pages === b.pages
  )
}

function sameSleep(a: SleepTimer | null, b: SleepTimer | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.kind !== b.kind) return false
  return a.kind === 'end_of_track' || (b.kind === 'minutes' && a.ends_at_ms === b.ends_at_ms)
}

function sameSnapshot(a: PlayerSnapshot | null, b: PlayerSnapshot): boolean {
  if (a === b) return true
  if (!a) return false
  return (
    samePageRef(a.page, b.page) &&
    a.phase === b.phase &&
    sameTrack(a.track, b.track) &&
    a.local === b.local &&
    a.position_ms === b.position_ms &&
    a.duration_ms === b.duration_ms &&
    a.volume === b.volume &&
    a.speed === b.speed &&
    a.normalize === b.normalize &&
    a.voice === b.voice &&
    a.repeat === b.repeat &&
    a.shuffle === b.shuffle &&
    a.quality_kbps === b.quality_kbps &&
    a.mode === b.mode &&
    sameSleep(a.sleep, b.sleep)
  )
}

function sameQueue(a: QueueView | null, b: QueueView): boolean {
  if (a === b) return true
  if (!a || a.index !== b.index) return false
  if (a.items === b.items) return true
  if (a.items.length !== b.items.length) return false
  for (let i = 0; i < a.items.length; i += 1) {
    if (!sameTrack(a.items[i], b.items[i])) return false
  }
  return true
}

export const usePlayerStore = create<PlayerStore>()((set, get) => {
  let audibleVolume = loadVolume(AUDIBLE_VOLUME_KEY, LEGACY_AUDIBLE_VOLUME_KEY) || loadVolume() || 0.7
  let requestedVolume: { value: number; persist: boolean } | null = null
  let sendingVolume: Promise<void> | null = null
  let volumeTicket = 0
  const sendVolume = async (): Promise<void> => {
    try {
      while (requestedVolume !== null) {
        const { value, persist } = requestedVolume
        requestedVolume = null
        try {
          await ipc.playerVolume(value)
        } catch (cause) {
          toastFailure('调整音量', cause)
          if (!requestedVolume) {
            const actual = await ipc.playerState().catch(() => null)
            const snapshot = get().snapshot
            if (actual && snapshot && !requestedVolume && snapshot.volume !== actual.volume) {
              set({ snapshot: { ...snapshot, volume: actual.volume } })
            }
          }
          continue
        }
        if (persist) {
          if (value > 0) audibleVolume = value
          try {
            localStorage.setItem(VOLUME_KEY, String(value))
            localStorage.setItem(AUDIBLE_VOLUME_KEY, String(audibleVolume))
          } catch {}
        }
      }
    } finally {
      sendingVolume = null
    }
  }
  const apply = (next: PlayerSnapshot): void => {
    // 进度与快照一起换。换曲时只更新快照会让 progress 停在上一条的位置，
    // 观看页拿它判断声音是否真的起播，就会误判。
    const state = get()
    const previous = state.snapshot
    let sleepFired = next.phase === 'ended' ? state.sleepFired : null
    if (previous?.sleep?.kind === 'minutes' && next.sleep === null && previous.sleep.ends_at_ms <= Date.now()) {
      sleepFired = 'deadline'
    } else if (previous?.sleep?.kind === 'end_of_track' && previous.phase !== 'ended' && next.phase === 'ended') {
      sleepFired = 'end_of_track'
    }
    const snapshotChanged = !sameSnapshot(previous, next)
    const sleepChanged = state.sleepFired !== sleepFired
    const progressChanged =
      state.progress.position_ms !== next.position_ms || state.progress.duration_ms !== next.duration_ms
    if (snapshotChanged || sleepChanged || progressChanged) {
      const patch: Partial<PlayerStore> = {}
      if (snapshotChanged) patch.snapshot = next
      if (sleepChanged) patch.sleepFired = sleepFired
      if (progressChanged) patch.progress = { position_ms: next.position_ms, duration_ms: next.duration_ms }
      set(patch)
    }
    syncPlayhead(next.position_ms, next.phase === 'playing', next.duration_ms, next.speed)
  }

  const run = async (op: string, task: () => Promise<PlayerSnapshot>): Promise<boolean> => {
    const current = ++ticket
    try {
      const next = await task()
      if (current === ticket) {
        apply(next)
        return true
      }
    } catch (cause) {
      if (current === ticket) toastFailure(op, cause)
    }
    return false
  }

  /** 倍速、音效、循环、随机只改自身配置字段，不打断进行中的播放/定位请求。 */
  const runConfig = async <K extends keyof PlayerSnapshot>(
    lane: ConfigLane,
    op: string,
    keys: readonly K[],
    task: () => Promise<PlayerSnapshot>,
  ): Promise<boolean> => {
    const currentTicket = ++configTickets[lane]
    try {
      const next = await task()
      if (currentTicket !== configTickets[lane]) return false
      const current = get().snapshot
      if (!current) {
        apply(next)
        return true
      }
      let changed = false
      for (const key of keys) {
        if (!Object.is(current[key], next[key])) {
          changed = true
          break
        }
      }
      if (!changed) {
        if (lane === 'speed') {
          syncPlayhead(readPlayhead(), current.phase === 'playing', current.duration_ms, current.speed)
        }
        return true
      }
      const patched: PlayerSnapshot = { ...current }
      for (const key of keys) {
        patched[key] = next[key]
      }
      set({ snapshot: patched })
      if (lane === 'speed') {
        syncPlayhead(readPlayhead(), patched.phase === 'playing', patched.duration_ms, patched.speed)
      }
      return true
    } catch (cause) {
      if (currentTicket === configTickets[lane]) toastFailure(op, cause)
    }
    return false
  }

  const setQueueIfChanged = (queue: QueueView): void => {
    if (!sameQueue(get().queue, queue)) set({ queue })
  }

  const refreshQueue = async (): Promise<void> => {
    const currentQueueTicket = ++queueTicket
    try {
      const queue = await ipc.queueState()
      if (currentQueueTicket !== queueTicket) return
      setQueueIfChanged(queue)
    } catch {
      // 队列只是播放状态的投影，读失败不该影响用户按下一次播放。
    }
  }

  return {
    snapshot: null,
    progress: { position_ms: 0, duration_ms: 0 },
    setProgress: (p) => {
      const prev = get().progress
      if (prev.position_ms === p.position_ms && prev.duration_ms === p.duration_ms) return
      set({ progress: p })
    },
    queue: null,
    clearUndo: null,
    init: () => {
      if (initPromise) return initPromise
      initPromise = (async () => {
        try {
          const initQueueTicket = queueTicket
          const [snapshot, queue] = await Promise.all([ipc.playerState(), ipc.queueState()])
          if (ticket === 0) apply(snapshot)
          if (initQueueTicket === queueTicket) setQueueIfChanged(queue)
          try {
            const legacySpeed = localStorage.getItem(SPEED_KEY)
            const parsedSpeed = legacySpeed !== null && legacySpeed.trim().length > 0 ? Number(legacySpeed) : Number.NaN
            if (legacySpeed !== null) {
              if (Number.isFinite(parsedSpeed) && parsedSpeed > 0 && configTickets.speed === 0) {
                const migrated = await ipc.playerSetSpeed(parsedSpeed, true)
                if (configTickets.speed === 0) {
                  const current = get().snapshot
                  if (current) {
                    if (current.speed !== migrated.speed) {
                      set({ snapshot: { ...current, speed: migrated.speed } })
                    }
                    syncPlayhead(readPlayhead(), current.phase === 'playing', current.duration_ms, migrated.speed)
                  } else {
                    apply(migrated)
                  }
                }
              }
              if (Number.isFinite(parsedSpeed) && parsedSpeed > 0) {
                localStorage.removeItem(SPEED_KEY)
              }
            }
          } catch {
            // 旧设置暂时不可读时，仍要恢复音量并启动播放器。
          }
          const savedVolume = loadVolume()
          if (
            savedVolume !== null &&
            volumeTicket === 0 &&
            sendingVolume === null &&
            requestedVolume === null &&
            Math.abs((snapshot.volume ?? 0.7) - savedVolume) > 0.001
          ) {
            void ipc
              .playerVolume(savedVolume)
              .then((next) => {
                const current = get().snapshot
                if (
                  current &&
                  volumeTicket === 0 &&
                  sendingVolume === null &&
                  requestedVolume === null &&
                  current.volume !== next.volume
                ) {
                  set({ snapshot: { ...current, volume: next.volume } })
                }
              })
              .catch(() => {})
          }
        } catch (cause) {
          initPromise = null
          toastFailure('读取播放状态', cause)
        }
      })()
      return initPromise
    },
    refreshQueue,
    play: async (key) => {
      await run('播放', () => ipc.playerPlay(key))
      await refreshQueue()
    },
    playContext: async (keys, index, resume) => {
      await run('开始播放', () => ipc.playerPlayContext(keys, index, resume))
      await refreshQueue()
    },
    playLocalContext: async (keys, index) => {
      const ok = await run('开始播放', () => ipc.playerPlayLocalContext(keys, index))
      await refreshQueue()
      return ok
    },
    playQueueIndex: async (index) => {
      await run('开始播放', () => ipc.playerPlayQueueIndex(index))
      await refreshQueue()
    },
    toggle: async () => {
      await run('播放控制', () => ipc.playerToggle())
    },
    next: async () => {
      await run('下一首', () => ipc.playerNext())
      await refreshQueue()
    },
    prev: async () => {
      await run('上一首', () => ipc.playerPrev())
      await refreshQueue()
    },
    seek: (positionMs) => run('调整进度', () => ipc.playerSeek(positionMs)),
    replay: () => run('重新播放', ipc.playerReplay),
    setSpeed: async (speed) => {
      await runConfig('speed', '调整倍速', ['speed'], () => ipc.playerSetSpeed(speed))
    },
    holdSpeed: async (held) => {
      await runConfig('speed', '临时倍速', ['speed'], () => ipc.playerHoldSpeed(held))
    },
    setAudioEffect: async (effect, enabled) => {
      await runConfig('effects', '调整音效', ['normalize', 'voice'], () => ipc.playerAudioEffect(effect, enabled))
    },
    setVolume: async (volume, persist = true) => {
      volumeTicket += 1
      const value = Math.min(1, Math.max(0, volume))
      const current = get().snapshot
      if (current && current.volume !== value) set({ snapshot: { ...current, volume: value } })
      requestedVolume = { value, persist }
      sendingVolume ??= sendVolume()
      await sendingVolume
    },
    toggleMute: async () => {
      const current = get().snapshot?.volume ?? 0
      if (current > 0) audibleVolume = current
      await get().setVolume(current > 0 ? 0 : audibleVolume)
    },
    cycleRepeat: async () => {
      const order: readonly RepeatMode[] = ['off', 'all', 'one']
      const current = get().snapshot?.repeat ?? 'off'
      const next = order[(order.indexOf(current) + 1) % order.length] ?? 'off'
      await runConfig('repeat', '循环模式', ['repeat'], () => ipc.playerRepeat(next))
    },
    setShuffle: (on) => {
      void runConfig('shuffle', '随机播放', ['shuffle'], () => ipc.playerShuffle(on))
    },
    appendToQueue: async (tracks) => {
      if (tracks.length === 0) return
      await serializeQueue(async () => {
        const currentQueueTicket = ++queueTicket
        try {
          let prevQueue = get().queue
          if (prevQueue === null) {
            prevQueue = await ipc.queueState().catch(() => null)
          }
          const prevKeys = prevQueue ? new Set(prevQueue.items.map((item) => item.key)) : null
          const next = await ipc.queueAppend(tracks)
          if (currentQueueTicket === queueTicket) {
            setQueueIfChanged(next)
          } else {
            void refreshQueue()
          }
          if (next.items.length > 0) {
            if (clearUndoTimer !== null) {
              window.clearTimeout(clearUndoTimer)
              clearUndoTimer = null
            }
            if (get().clearUndo !== null) set({ clearUndo: null })
          }
          const added = prevKeys
            ? next.items.filter((item) => !prevKeys.has(item.key)).length
            : next.items.length
          if (added > 0) {
            toastDone('已加入播放队列', tracks.length === 1 ? `《${tracks[0]!.title}》` : `${added} 首`)
          } else {
            toastDone('已在播放队列中')
          }
        } catch (cause) {
          toastFailure('加入播放队列', cause)
        }
      })
    },
    moveInQueue: async (from, to) => {
      await serializeQueue(async () => {
        // 乐观更新：先动本地顺序，接口失败再回滚，拖拽不会卡顿。
        const current = get().queue
        if (!current) return
        const items = [...current.items]
        const fromIdx = items.findIndex((t) => t.key === from)
        if (fromIdx < 0 || from === to) return
        const moved = items.splice(fromIdx, 1)[0]
        if (!moved) return
        const before = to === null ? items.length : items.findIndex(t => t.key === to)
        if (before < 0 || before === fromIdx) return
        items.splice(before, 0, moved)
        const currentItem =
          current.index !== null && current.index >= 0 && current.index < current.items.length
            ? current.items[current.index]
            : undefined
        const foundIndex = currentItem ? items.indexOf(currentItem) : -1
        const index = foundIndex >= 0 ? foundIndex : null
        const currentQueueTicket = ++queueTicket
        set({ queue: { items, index } })
        try {
          const next = await ipc.queueMove(from, to)
          if (currentQueueTicket !== queueTicket) {
            void refreshQueue()
            return
          }
          setQueueIfChanged(next)
        } catch {
          if (currentQueueTicket === queueTicket) setQueueIfChanged(current)
        }
      })
    },
    removeFromQueue: async (key) => {
      await serializeQueue(async () => {
        const currentQueueTicket = ++queueTicket
        try {
          const next = await ipc.queueRemove(key)
          if (currentQueueTicket !== queueTicket) {
            void refreshQueue()
            return
          }
          setQueueIfChanged(next)
        } catch {
          // 移除失败就保持原样，界面不动比乱动好
        }
      })
    },
    clearQueue: async () => {
      await serializeQueue(async () => {
        const count = get().queue?.items.length ?? 0
        const currentQueueTicket = ++queueTicket
        try {
          const next = await ipc.queueClear()
          const stale = currentQueueTicket !== queueTicket
          if (stale) {
            void refreshQueue()
          } else {
            setQueueIfChanged(next)
          }
          if (count === 0 || next.items.length !== 0) return
          if (stale && (get().queue?.items.length ?? 0) !== 0) return
          if (clearUndoTimer !== null) window.clearTimeout(clearUndoTimer)
          set({ clearUndo: { count, expiresAt: Date.now() + CLEAR_UNDO_MS } })
          clearUndoTimer = window.setTimeout(() => {
            clearUndoTimer = null
            if (get().clearUndo !== null) set({ clearUndo: null })
          }, CLEAR_UNDO_MS)
        } catch {
          // 同上
        }
      })
    },
    undoClearQueue: async () => {
      await serializeQueue(async () => {
        if (!get().clearUndo) return
        const currentQueueTicket = ++queueTicket
        try {
          const next = await ipc.queueUndoClear()
          if (currentQueueTicket === queueTicket) {
            setQueueIfChanged(next)
          } else {
            void refreshQueue()
          }
          if (clearUndoTimer !== null) {
            window.clearTimeout(clearUndoTimer)
            clearUndoTimer = null
          }
          if (get().clearUndo !== null) set({ clearUndo: null })
        } catch (cause) {
          toastFailure('撤销清空', cause)
        }
      })
    },
    applyProgress: (positionMs, durationMs, level = 0, sentAtMs) => {
      const state = get()
      const current = state.snapshot
      if (!current) return
      setLevel(level)
      // 位置只放在 anchor 里，不写回 snapshot：写回会让所有订阅 snapshot 的
      // 组件每秒重渲染 5 次，而它们真正需要的只有「当前是第几行」。
      syncPlayhead(positionMs, current.phase === 'playing', durationMs, current.speed, sentAtMs)
      if (state.progress.position_ms === positionMs && state.progress.duration_ms === durationMs) return
      set({ progress: { position_ms: positionMs, duration_ms: durationMs } })
    },
    applySnapshot: (snapshot) => apply(snapshot),
    applyTrack: (track) => {
      const current = get().snapshot
      if (!current) {
        void get().init()
        return
      }
      const page = current.track?.key === track.key ? current.page ?? null : null
      const durationMs = page?.duration_ms || track.duration_ms || 0
      if (
        !current.local &&
        current.duration_ms === durationMs &&
        samePageRef(current.page, page) &&
        sameTrack(current.track, track)
      ) {
        void refreshQueue()
        return
      }
      apply({ ...current, track, page, local: false, duration_ms: durationMs })
      void refreshQueue()
    },
    applyBuffering: (track, positionMs) => {
      const current = get().snapshot
      if (!current) return
      const durationMs = track.duration_ms ?? 0
      if (
        current.phase === 'loading' &&
        !current.local &&
        samePageRef(current.page, null) &&
        current.position_ms === positionMs &&
        current.duration_ms === durationMs &&
        sameTrack(current.track, track)
      ) {
        syncPlayhead(positionMs, false, durationMs, current.speed)
        return
      }
      apply({ ...current, track, page: null, local: false, phase: 'loading', position_ms: positionMs, duration_ms: durationMs })
    },
    applyStopped: () => {
      const state = get()
      const current = state.snapshot
      if (!current) return
      const snapshotChanged = current.phase !== 'ended' || current.position_ms !== current.duration_ms
      const progressChanged =
        state.progress.position_ms !== current.duration_ms || state.progress.duration_ms !== current.duration_ms
      if (snapshotChanged || progressChanged) {
        const patch: Partial<PlayerStore> = {}
        if (snapshotChanged) patch.snapshot = { ...current, phase: 'ended', position_ms: current.duration_ms }
        if (progressChanged) patch.progress = { position_ms: current.duration_ms, duration_ms: current.duration_ms }
        set(patch)
      }
      syncPlayhead(current.duration_ms, false, current.duration_ms, current.speed)
    },
    sleepFired: null,
  }
})

/**
 * 这次会话在不在放。全应用只在这里定义「在放」。
 *
 * 早先每个组件各写一遍 `snapshot?.phase === 'playing'`，语义靠各自理解；
 * 「会话是否活着」（播放条要不要出现）和「是否正在出声」（动画要不要跑）
 * 是两件事，分开给名字，读代码的人不用再猜。
 */
export function useIsPlaying(): boolean {
  return usePlayerStore((state) => state.snapshot?.phase === 'playing')
}

export function playbackSubtitle(track: Track, page?: PageRef | null): string {
  if (!page || (track.pages ?? page.no) < 2) return track.artist
  const part = page.title && page.title !== track.title ? `P${page.no} ${page.title}` : `P${page.no}`
  return [part, track.artist].filter(Boolean).join(' · ')
}

export type QueueDurationMeta = {
  primary: string
  secondary: string | null
  title?: string
}

/** 区分多 P 曲目的当前分 P 时长与全片总时长，避免队列和底栏读数看似矛盾。 */
export function multiPartDurationMeta(
  track: Track,
  activePage?: PageRef | null,
  activeDurationMs?: number | null,
): QueueDurationMeta {
  const totalMs = track.duration_ms
  const pages = track.pages ?? null
  const partMs = activePage?.duration_ms || activeDurationMs || null
  const isMulti = (pages !== null && pages >= 2) || (activePage != null && activePage.no >= 2)
  const differs =
    partMs !== null &&
    partMs > 0 &&
    totalMs !== null &&
    totalMs > 0 &&
    Math.abs(totalMs - partMs) > 2000

  if (activePage && partMs !== null && partMs > 0 && (isMulti || differs)) {
    return {
      primary: formatDuration(partMs),
      secondary: totalMs !== null && differs ? `总 ${formatDuration(totalMs)}` : null,
      title: totalMs !== null && differs
        ? `当前 P${activePage.no} 时长 ${formatDuration(partMs)}，全片总时长 ${formatDuration(totalMs)}`
        : `当前 P${activePage.no} 时长 ${formatDuration(partMs)}`,
    }
  }
  if (!activePage && differs && partMs !== null && totalMs !== null) {
    return {
      primary: formatDuration(partMs),
      secondary: `总 ${formatDuration(totalMs)}`,
      title: `当前分 P 时长 ${formatDuration(partMs)}，全片总时长 ${formatDuration(totalMs)}`,
    }
  }
  if (pages !== null && pages >= 2 && totalMs !== null) {
    return {
      primary: formatDuration(totalMs),
      secondary: `共 ${pages}P`,
      title: `共 ${pages} 个分 P，总时长 ${formatDuration(totalMs)}`,
    }
  }
  return {
    primary: formatDuration(totalMs),
    secondary: null,
  }
}

/** 会话是否活着：有加载、在放、暂停、播完都算，没有会话（idle）就不算。 */
export function useHasSession(): boolean {
  return usePlayerStore((state) => {
    const phase = state.snapshot?.phase ?? 'idle'
    return phase !== 'idle'
  })
}

/** 这次会话是不是「听」模式。看视频时不跑音频动画，也不显示播放条。 */
export function useIsListening(): boolean {
  return usePlayerStore((state) => (state.snapshot?.mode ?? 'listen') === 'listen')
}
