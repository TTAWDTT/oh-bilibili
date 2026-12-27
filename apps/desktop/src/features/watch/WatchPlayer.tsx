import { memo, useCallback, useEffect, useEffectEvent, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useAppStore } from '../../app/appStore'
import { toastDone, toastFailure } from '../../app/notice'
import { reportActionError } from '../../shared/lib/actionError'
import { isImeComposing } from '../../shared/lib/ime'
import * as ipc from '../../shared/lib/ipc'
import type { QualityOption, Track, WatchView as WatchData } from '../../shared/lib/contract'
import { clamp, formatCount, formatTime } from '../../shared/lib/format'
import { readPlayhead } from '../../shared/lib/playhead'
import { copyText } from '../../shared/lib/clipboard'
import { readMigratedStorage } from '../../shared/lib/storage'
import { watchUrl } from './watchUrl'
import { canvasPng, recentQuotes, thumbnailOf } from './highlightFrame'
import { HighlightCapture, type HighlightDraft } from './HighlightCapture'
import { chaptersFrom, type Chapter } from '../../shared/lib/chapters'
import { DanmakuField } from '../player/DanmakuField'
import { filterDanmaku } from '../player/danmakuFilter'
import type { DanmakuItem } from '../player/DanmakuField'
import { DanmakuBeats } from '../player/DanmakuBeats'
import { useDanmakuSettings } from '../player/danmakuSettings'
import { bindingLabel, useShortcutSettings } from '../settings/shortcutSettings'
import { useAuthStore } from '../auth/authStore'
import { atPageEnd, usePreloadSettings } from './nextPagePreload'
import { useAutoplay, useLoopOne } from './autoplay'
import { SleepTimerMenu, formatSleepRemaining, setSleepTimer, useSleepRemainingSeconds } from '../player/sleepTimer'
import { PLAYBACK_SPEEDS, usePlayerStore } from '../player/playerStore'
import { MediaButton } from '../player/MediaButton'
import { VolumeControl } from '../player/VolumeControl'
import { AudioEffectOptions } from '../player/AudioEffectsButton'
import { PlaybackDiagnostics } from './PlaybackDiagnostics'
import { Icon, type IconName } from '../../shared/ui/Icon'
import { AnchoredPanel, buttonAnchor, type Anchor } from '../../shared/ui/AnchoredPanel'
import { Modal } from '../../shared/ui/Modal'
import { OVERLAY_SELECTOR, isTopOverlay } from '../../shared/ui/dialogStack'
import { WatchDanmakuTools } from './WatchDanmakuTools'
import { WatchPoster } from './WatchPoster'
import { useTimelineZoom } from './useTimelineZoom'
import { WatchSeekPreview, type PreviewTile } from './WatchSeekPreview'
import { useBiliCulture } from '../culture/biliPreferences'
import { useActiveDanmaku } from '../culture/danmakuContext'
import {
  QUICK_DANMAKU_PHRASES,
  detectHighEnergyPeaks,
  extractDanmakuHotWords,
  formatAirdropArrival,
  formatPeakBadge,
} from '../culture/highEnergy'
import { SubtitleSearchModal } from './SubtitleSearchModal'
import { WatchEndOverlay } from './WatchEndOverlay'
import { useWatchSubtitles } from './useWatchSubtitles'
import { useWatchMouseShortcuts } from './watchMouseShortcuts'
import { useWatchGestures } from './useWatchGestures'
import './watch-player.css'
import { isMacOS } from '../../shared/lib/runtime'
import {
  describePlaybackError,
  ensureShakaLoaded,
  isExpiredMedia,
  type PlaybackError,
  type ShakaGlobal,
  type ShakaPlayer,
} from './shaka'
import {
  DRIFT_LAG_SEEK_MS,
  HAVE_CURRENT_DATA,
  PROGRESS_POLL_ACTIVE_MS,
  PROGRESS_POLL_HIDDEN_MS,
  decideVideoSync,
  isFirstFrameReady,
  progressPollIntervalMs,
  sliderPercent,
} from './watchSync'
import {
  findLowerQualityHeight,
  findLowerQualityOption,
  matchQualityForVariant,
  selectVariantForQuality,
} from './watchQuality'
import type { NextUp } from './watchNextUp'
export type { NextUp } from './watchNextUp'

type PlayerMenu = 'danmaku' | 'subtitles' | 'pages' | 'quality' | 'speed' | 'sleep' | 'settings'

const cssColor = (value: number): string => `#${value.toString(16).padStart(6, '0')}`

/**
 * 上次选的画质。B 站网页端会记住这个偏好，下次进视频直接用。
 *
 * 画质 id 是 B 站全局的档位编号（80=1080P、112=1080P+），跨视频通用；
 * 只存高度会把同高的 1080P 和 1080P+ 混成一个，下次打开就落到高码率那档。
 */
const QUALITY_KEY = 'oh-bilibili:quality'
const QUALITY_ID_KEY = 'oh-bilibili:quality.id'
const QUALITY_AUTO_KEY = 'oh-bilibili:quality.auto'

const LEGACY_QUALITY_KEYS: Record<string, string> = {
  [QUALITY_KEY]: 'bilimusic.quality',
  [QUALITY_ID_KEY]: 'bilimusic.quality.id',
  [QUALITY_AUTO_KEY]: 'bilimusic.quality.auto',
}

const SUBTITLE_TOOL_ITEM = 't press px-3 py-1 text-left text-[12px] text-white/85 hover:bg-white/10'
const MIRROR_STYLE: React.CSSProperties = { transform: 'scaleX(-1)' }
const EMPTY_HEAT_MAP = new Map<number, number>()
const EMPTY_CHAPTERS: Chapter[] = []

function isSortedByAt(items: readonly { at: number }[]): boolean {
  for (let i = 1; i < items.length; i += 1) {
    if (items[i]!.at < items[i - 1]!.at) return false
  }
  return true
}

/** 升序列表里二分找最后一个 at <= ms 的下标；没有则返回 -1。 */
function findChapterIndexAt(sorted: readonly { at: number }[], ms: number): number {
  let lo = 0
  let hi = sorted.length - 1
  let hit = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (sorted[mid]!.at <= ms) {
      hit = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return hit
}

function findChapterAt(sorted: readonly Chapter[], ms: number): Chapter | null {
  const index = findChapterIndexAt(sorted, ms)
  return index >= 0 ? sorted[index]! : null
}

/** 升序列表里二分找最后一个 at < limit 的下标；没有则返回 -1。 */
function findLastAtBefore(sorted: readonly { at: number }[], limit: number): number {
  let lo = 0
  let hi = sorted.length - 1
  let hit = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (sorted[mid]!.at < limit) {
      hit = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return hit
}

/** 升序列表里二分找第一个 at > limit 的下标；没有则返回 -1。 */
function findFirstAtAfter(sorted: readonly { at: number }[], limit: number): number {
  let lo = 0
  let hi = sorted.length - 1
  let hit = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (sorted[mid]!.at > limit) {
      hit = mid
      hi = mid - 1
    } else {
      lo = mid + 1
    }
  }
  return hit
}

/** 第 second 秒对应雪碧图里的哪一张、哪一格。索引是升序的，二分找最后一个不大于它的。 */
function shotAt(shots: ipc.VideoShots | null, second: number): PreviewTile | null {
  if (!shots || shots.images.length === 0 || shots.index.length === 0) return null
  const per = Math.max(1, shots.columns * shots.rows)
  const total = Math.min(shots.index.length, shots.images.length * per)
  let lo = 0
  let hi = total - 1
  let best = 0
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if ((shots.index[mid] ?? 0) <= second) {
      best = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  const cell = best % per
  return {
    image: shots.images[Math.floor(best / per)] ?? '',
    col: cell % Math.max(1, shots.columns),
    row: Math.floor(cell / Math.max(1, shots.columns)),
  }
}

const MemoDanmakuField = memo(DanmakuField)
const MemoDanmakuBeats = memo(DanmakuBeats)
const MemoWatchSeekPreview = memo(WatchSeekPreview)
const MemoPlaybackDiagnostics = memo(PlaybackDiagnostics)
const MemoWatchEndOverlay = memo(WatchEndOverlay)
const MemoWatchDanmakuTools = memo(WatchDanmakuTools)

function readQualityStorage(key: string): string | null {
  return readMigratedStorage(key, LEGACY_QUALITY_KEYS[key] ?? key)
}

function writeQualityStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
    const legacyKey = LEGACY_QUALITY_KEYS[key]
    if (legacyKey) localStorage.removeItem(legacyKey)
  } catch {
    // 隐私模式写不进去，只影响这次会话
  }
}

/** 没手动选过档就是自动；手选一次以后按那一档走，直到用户点回「自动」。 */
function loadQualityAuto(): boolean {
  return readQualityStorage(QUALITY_AUTO_KEY) !== '0'
}

function saveQualityAuto(auto: boolean): void {
  writeQualityStorage(QUALITY_AUTO_KEY, auto ? '1' : '0')
}

function loadQualityId(): number {
  return Number(readQualityStorage(QUALITY_ID_KEY) ?? 0) || 0
}

function loadQualityHeight(): number {
  return Number(readQualityStorage(QUALITY_KEY) ?? 0) || 0
}

function saveQualityId(id: number): void {
  writeQualityStorage(QUALITY_ID_KEY, String(id))
}

function saveQualityHeight(height: number): void {
  writeQualityStorage(QUALITY_KEY, String(height))
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  const tag = target.tagName
  return (
    tag === 'INPUT' ||
    tag === 'TEXTAREA' ||
    tag === 'SELECT' ||
    target.isContentEditable ||
    target.getAttribute('role') === 'textbox'
  )
}

/**
 * 观看页的播放器：画面、弹幕层、悬浮控制条。
 *
 * 声音只有一个发声者，就是音频引擎。视频元素始终静音，只负责画面，
 * 并且跟着引擎的时钟走：暂停、拖动、换速都以引擎为准。
 * 清单与分片都走本机代理，前端拿不到任何远端地址。
 */
function DanmakuComposer({
  tone,
  signedIn,
  onLogin,
  value,
  onChange,
  onSend,
  sending,
  inputClass = '',
  inputRef,
  quickTrigger,
}: {
  tone: 'dark' | 'light'
  signedIn: boolean
  onLogin: () => void
  value: string
  onChange: (value: string) => void
  onSend: () => void
  sending: boolean
  inputClass?: string
  inputRef?: React.Ref<HTMLInputElement>
  quickTrigger?: React.ReactNode
}) {
  if (!signedIn) {
    return (
      <button
        type="button"
        onClick={onLogin}
        className={`flex h-8 min-w-0 flex-1 items-center gap-1 rounded-[4px] px-2 text-[12px] ${
          tone === 'dark' ? 'text-white/60 hover:text-white' : 'text-[var(--text-3)] hover:text-[var(--text-1)]'
        }`}
      >
        登录后发弹幕
      </button>
    )
  }

  return (
    <>
      <input
        ref={inputRef}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && !isImeComposing(event)) onSend()
        }}
        placeholder="发弹幕"
        aria-label="发弹幕"
        className={`h-8 min-w-0 rounded-[4px] border px-2 text-[12px] outline-none transition-colors ${
          tone === 'dark'
            ? 'border-white/15 bg-white/[0.08] text-white placeholder-white/55 hover:border-white/25 hover:bg-white/[0.12] focus:border-[var(--accent)] focus:bg-white/[0.12]'
            : 'border-[var(--line)] bg-[var(--panel)] text-[var(--text-1)] placeholder-[var(--text-3)] hover:border-[var(--accent)] focus:border-[var(--accent)]'
        } ${inputClass}`}
      />
      {quickTrigger}
      <button
        type="button"
        onClick={onSend}
        disabled={!value.trim() || sending}
        aria-label="发送"
        className="t press flex h-8 w-8 shrink-0 items-center justify-center rounded-[4px] bg-[var(--accent-fill)] text-[var(--accent-on-fill)] disabled:opacity-40"
      >
        发送
      </button>
    </>
  )
}

const MemoDanmakuComposer = memo(DanmakuComposer)

/** 冒烟脚本读的播放器状态；只在 dev 构建挂到 window 上。 */
type WatchProbe = {
  state: () => {
    now: number
    duration: number
    scrub: number | null
    playing: boolean
    ready: boolean
    error: string | null
    lastSeek: number | null
  }
}

/** 播完后那张「即将播放」卡要用的字段。 */
export function WatchPlayer({
  highlightRef,
  track,
  data,
  online,
  danmaku,
  subtitleTracks,
  onDanmakuSent,
  switchingPart,
  onLike,
  onFav,
  onCoin,
  onReplay,
  nextUp,
  onNext,
  seekSignal,
  currentPage,
  onPage,
  resumeAt,
  commentSeek,
  recovering,
  onRecover,
  chapters: chapterMeta,
  liked,
  faved,
  coins,
}: {
  highlightRef: React.Ref<() => void>
  track: Track
  data: WatchData
  online: number | null
  danmaku: DanmakuItem[]
  /** 这条视频的可用字幕轨。空表示没有字幕，控制条上就不出现「字幕」按钮。 */
  subtitleTracks: ipc.SubtitleTrack[]
  onDanmakuSent: (item: DanmakuItem) => void
  switchingPart: boolean
  /** 播完之后的收尾。B 站也是在这时候把三连与重播摆到画面上。 */
  onLike: () => void
  onFav: () => void
  /** 已投出去的币数，0/1/2。三连里投币要按真实状态置灰。 */
  onCoin: () => void
  onReplay: () => void
  /** 播完后的下一集标题；多 P 先走下一 P，否则走相关推荐。 */
  nextUp: NextUp | null
  onNext: () => void
  /** 外部点时间戳时发来的一次定位；播放器自己改声音与画面，保证暂停时也立刻落位。 */
  seekSignal: { at: number; nonce: number } | null
  /** 评论笔记跨 P 的定位：等目标分 P 的媒体就绪后再落位，并按跳转前恢复暂停。 */
  /** 多 P 时控制条上的选集。 */
  currentPage: number
  onPage: (no: number) => void
  /** 上次看到的位置，毫秒。太靠前或太靠后播放器会自己放弃。 */
  resumeAt: number | null
  commentSeek: boolean
  recovering: string | null
  onRecover: (backup: boolean, at: number, paused: boolean) => void
  /** UP 主设的章节；空表时退回简介里的时间戳。 */
  chapters: Chapter[]
  liked: boolean
  faved: boolean
  coins: number
}) {
  const nextTitle = nextUp?.title ?? null
  const frameRef = useRef<HTMLDivElement>(null)
  const previousFrame = useRef<HTMLCanvasElement>(null)
  const preloadPolicy = usePreloadSettings((state) => state.policy)
  const attemptedPreload = useRef('')
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const playerRef = useRef<ShakaPlayer | null>(null)
  const hideTimer = useRef<number | null>(null)
  /** 冒烟脚本读的最后一次落位；播放时钟在无头预览里没有真值。 */
  const lastSeek = useRef<number | null>(null)
  const pendingSeek = useRef<Promise<boolean> | null>(null)
  /** 当前生效的变体高度，降档时用它找下一档。 */
  const currentHeight = useRef<number>(0)
  /** 出错后想降到的目标高度；为 0 表示按 shaka 的默认选择。 */
  const wantHeight = useRef<number>(0)
  const refreshAttemptedPage = useRef('')
  const [retry, setRetry] = useState(0)
  const seekStartedAt = useRef<number | null>(null)
  const waitingForFrame = useRef<{ target: number; explicit: boolean; loaded: boolean } | null>(null)
  const [firstFrameMs, setFirstFrameMs] = useState<number | null>(null)
  const [seekMs, setSeekMs] = useState<number | null>(null)

  const [error, setError] = useState<string | null>(null)
  const [loaded, setLoaded] = useState<{ data: WatchData; retry: number } | null>(null)
  const ready = loaded?.data === data && loaded.retry === retry
  /** 播放器自己报的缓冲态：卡住时画面上要有转圈，不然只能看到画面定格。 */
  const [buffering, setBuffering] = useState(false)
  const [activeId, setActiveId] = useState<number | null>(null)
  const [qualityAuto, setQualityAuto] = useState(loadQualityAuto)
  const [controls, setControls] = useState(true)
  const [overControls, setOverControls] = useState(false)
  const [focusedControl, setFocusedControl] = useState(false)
  const [menu, setMenu] = useState<PlayerMenu | null>(null)
  const menuButton = useRef<HTMLButtonElement | null>(null)
  /** 画中画只在浏览器/WebView 支持时出现；不支持就不摆假按钮。 */
  const [pip, setPip] = useState(false)
  const pipSupported = typeof document !== 'undefined' && document.pictureInPictureEnabled
  const [now, setNow] = useState(data.resume_ms)
  const [draft, setDraft] = useState('')
  const draftInputRef = useRef<HTMLInputElement | null>(null)
  const [quickAnchor, setQuickAnchor] = useState<Anchor | null>(null)
  const [quickAtMs, setQuickAtMs] = useState(0)
  /** 发弹幕的位置；颜色跨视频沿用设置里的偏好。 */
  const [draftMode, setDraftMode] = useState(1)
  const [sending, setSending] = useState(false)
  const cinema = useAppStore((state) => state.cinema)
  const setCinema = useAppStore((state) => state.setCinema)
  const osFullscreen = useAppStore((state) => state.osFullscreen)
  const setOsFullscreen = useAppStore((state) => state.setOsFullscreen)
  const toggleWebFullscreenStore = useAppStore((state) => state.toggleWebFullscreen)
  const dismissedMenuEvent = useRef<PointerEvent | null>(null)
  const suppressVideoPointer = (event: PointerEvent): void => {
    dismissedMenuEvent.current = event
    window.setTimeout(() => {
      if (dismissedMenuEvent.current === event) dismissedMenuEvent.current = null
    }, 0)
  }
  const [playing, setPlaying] = useState(false)
  const audioLoading = usePlayerStore((state) => state.snapshot?.track?.key === track.key && state.snapshot.phase === 'loading')
  /** 播到结尾就掀开三连面板。 */
  const [finished, setFinished] = useState(false)
  /** 仅开发页：`?forceEnded=1` 直接把结束卡拉起来，用来验自动连播与取消。 */
  const [forceEnded] = useState(
    () => import.meta.env.DEV && new URLSearchParams(window.location.search).has('forceEnded'),
  )
  const ended = !switchingPart && (finished || forceEnded)
  /** 「已为你定位」提示里显示的位置；null 表示这条不该续播或用户已经撤销。 */
  const [resumeNotice, setResumeNotice] = useState<number | null>(null)
  /** 自动连播的倒计时；关掉开关或没有下一个时为空。 */
  const [countdown, setCountdown] = useState<number | null>(null)
  /** 只取消这一次自动连播，不改「自动连播」偏好。 */
  const [countdownCancelled, setCountdownCancelled] = useState(false)
  /** 鼠标停在倒计时行上时冻结倒计时，给「取消」留出点击时间。 */
  const countdownHovered = useRef(false)
  const [countdownHover, setCountdownHover] = useState(false)
  const nextFired = useRef(false)
  const autoplay = useAutoplay((state) => state.enabled)
  const setAutoplay = useAutoplay((state) => state.setEnabled)
  const loopOne = useLoopOne((state) => state.enabled)
  const setLoopOne = useLoopOne((state) => state.setEnabled)
  const sleep = usePlayerStore((state) => state.snapshot?.sleep ?? null)
  const sleepFired = usePlayerStore((state) => state.sleepFired)
  const sleepRemaining = useSleepRemainingSeconds()
  /** 「播完当前」生效后的这一次 ended 不起自动连播，也不单集循环。 */
  const sleepStopped = ended && sleepFired === 'end_of_track'
  const signedIn = useAuthStore((state) => Boolean(state.auth?.logged_in))
  const setAuthOpen = useAppStore((state) => state.setAuthOpen)
  const onNextRef = useRef(onNext)
  onNextRef.current = onNext
  const advance = useCallback((): void => {
    if (nextFired.current) return
    nextFired.current = true
    onNextRef.current()
  }, [])
  const onReplayRef = useRef(onReplay)
  onReplayRef.current = onReplay
  const onLikeRef = useRef(onLike)
  onLikeRef.current = onLike
  const onCoinRef = useRef(onCoin)
  onCoinRef.current = onCoin
  const onFavRef = useRef(onFav)
  onFavRef.current = onFav
  const handleReplay = useCallback(() => onReplayRef.current(), [])
  const handleEndLike = useCallback(() => onLikeRef.current(), [])
  const handleEndCoin = useCallback(() => onCoinRef.current(), [])
  const handleEndFav = useCallback(() => onFavRef.current(), [])
  const handleCancelCountdown = useCallback(() => setCountdownCancelled(true), [])
  const handleCountdownHover = useCallback((hovered: boolean) => {
    countdownHovered.current = hovered
    setCountdownHover(hovered)
  }, [])
  const openAuthModal = useCallback(() => setAuthOpen(true), [setAuthOpen])
  const openDiagnostics = useCallback(() => setStatsOn(true), [])
  const closeDiagnostics = useCallback(() => setStatsOn(false), [])

  const speed = usePlayerStore((state) => state.snapshot?.speed ?? 1)
  const setSpeed = usePlayerStore((state) => state.setSpeed)
  const preferDanmaku = useDanmakuSettings((s) => s.preferDanmaku)
  const danmakuOn = useDanmakuSettings((s) => s.enabled)
  const danmakuOpacity = useDanmakuSettings((s) => s.opacity)
  const danmakuSize = useDanmakuSettings((s) => s.size)
  const danmakuSpeed = useDanmakuSettings((s) => s.speed)
  const danmakuArea = useDanmakuSettings((s) => s.area)
  const danmakuBlockWords = useDanmakuSettings((s) => s.blockWords)
  const danmakuBlockTypes = useDanmakuSettings((s) => s.blockTypes)
  const sendColor = useDanmakuSettings((s) => s.sendColor)
  const danmakuMergeSame = useDanmakuSettings((s) => s.mergeSame)
  const cultureEnabled = useBiliCulture((s) => s.enabled)
  const spamShield = useBiliCulture((s) => s.spamShield)
  useEffect(() => {
    if (!cinema && menu === 'pages') setMenu(null)
  }, [cinema, menu])

  useEffect(() => {
    if (!signedIn || !cultureEnabled || cinema) setQuickAnchor(null)
  }, [signedIn, cultureEnabled, cinema])

  useEffect(() => {
    if (!menu) return
    const frame = requestAnimationFrame(() => {
      const container = menuButton.current?.closest('[data-watch-menu]')
      const dialog = container?.querySelector<HTMLElement>('[role="dialog"]')
      if (!dialog) return
      const target =
        dialog.querySelector<HTMLElement>('[aria-pressed="true"], [aria-checked="true"]') ??
        dialog.querySelector<HTMLElement>('button:not([disabled]), input:not([disabled]), summary') ??
        dialog
      target.focus({ preventScroll: true })
    })
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || isImeComposing(event) || menu === 'danmaku') return
      const dialog = menuButton.current?.closest('[data-watch-menu]')?.querySelector<HTMLElement>('[role="dialog"]') ?? null
      if (dialog && !isTopOverlay(dialog)) return
      if (!dialog) {
        if (document.querySelector('[data-shot-menu]')) return
        const modalOpen = [...document.querySelectorAll('[role="dialog"][aria-modal="true"]')].some(
          (el) => el.getClientRects().length > 0,
        )
        if (modalOpen) return
      }
      event.preventDefault()
      event.stopPropagation()
      setMenu(null)
      menuButton.current?.focus({ preventScroll: true })
    }
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Element && !event.target.closest('[data-watch-menu]')) {
        if (event.isPrimary && event.button === 0 && event.target === videoRef.current) {
          suppressVideoPointer(event)
        }
        setMenu(null)
      }
    }
    const onFocusIn = (event: FocusEvent): void => {
      if (menu === 'danmaku') return
      const container = menuButton.current?.closest('[data-watch-menu]')
      if (!container) return
      if (event.target instanceof Node && !container.contains(event.target)) {
        setMenu(null)
      }
    }
    document.addEventListener('keydown', onKeyDown, true)
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('focusin', onFocusIn, true)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('keydown', onKeyDown, true)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('focusin', onFocusIn, true)
    }
  }, [menu])

  const closeMenu = useCallback((): void => {
    setMenu(null)
  }, [])

  const finishMenuSelection = useCallback((): void => {
    setMenu(null)
    menuButton.current?.focus({ preventScroll: true })
  }, [])

  const toggleMenu = useCallback((next: PlayerMenu, button: HTMLButtonElement): void => {
    menuButton.current = button
    setMenu((current) => current === next ? null : next)
  }, [])

  const toggleDanmakuMenu = useCallback((button: HTMLButtonElement): void => {
    toggleMenu('danmaku', button)
  }, [toggleMenu])

  /** 屏蔽词、屏蔽类型和防刷屏护体只作用于画面与热度，右栏列表仍保留全部。 */
  const visibleDanmaku = useMemo(
    () => filterDanmaku(danmaku, danmakuBlockWords, danmakuBlockTypes, { spamShield }),
    [danmaku, danmakuBlockWords, danmakuBlockTypes, spamShield],
  )

  /** 引擎可能停在另一条视频上（比如这条没打开），别把别人的时间当成本条。 */
  const localPlayhead = useCallback((): number => {
    const snap = usePlayerStore.getState().snapshot
    return snap?.track?.key === track.key ? readPlayhead() : 0
  }, [track.key])
  const getPlayhead = useCallback((): number => Math.round(localPlayhead()), [localPlayhead])

  const poke = (): void => {
    setControls(true)
    if (hideTimer.current) window.clearTimeout(hideTimer.current)
    hideTimer.current = window.setTimeout(() => setControls(false), 2500)
  }
  const seekVideo = useCallback((at: number): void => {
    const target = at / 1000
    const waiting = waitingForFrame.current
    if (waiting) {
      waiting.target = target
      waiting.explicit = true
      if (!waiting.loaded) return
    }
    if (videoRef.current) videoRef.current.currentTime = target
  }, [])
  const seekAudio = useCallback(async (at: number): Promise<boolean> => {
    seekStartedAt.current = performance.now()
    const request = usePlayerStore.getState().seek(at)
    pendingSeek.current = request
    setNow(at)
    const applied = await request
    if (pendingSeek.current !== request) return false
    pendingSeek.current = null
    const snapshot = usePlayerStore.getState().snapshot
    if (snapshot?.track?.key === track.key && (!applied || snapshot.phase === 'stopped')) {
      const head = readPlayhead()
      if (head !== at) {
        setNow(head)
        seekVideo(head)
      }
    }
    return applied
  }, [seekVideo, track.key])
  useEffect(() => {
    return () => {
      if (hideTimer.current) window.clearTimeout(hideTimer.current)
    }
  }, [])

  // 播完自动进下一个：倒计时期间随时可以手动跳或关掉自动连播。
  useEffect(() => {
    if (!ended) {
      nextFired.current = false
      countdownHovered.current = false
      setCountdownHover(false)
    }
  }, [ended])

  useEffect(() => {
    if (!ended || !nextTitle || !autoplay || loopOne || nextFired.current || sleepStopped) {
      setCountdown(null)
      setCountdownCancelled(false)
      return
    }
    if (countdownCancelled) {
      setCountdown(null)
      return
    }
    let left = 5
    setCountdown(left)
    const timer = window.setInterval(() => {
      if (countdownHovered.current) return
      left -= 1
      setCountdown(left)
      if (left <= 0) window.clearInterval(timer)
    }, 1000)
    return () => window.clearInterval(timer)
  }, [ended, nextTitle, autoplay, loopOne, countdownCancelled, sleepStopped])

  /**
   * 单集循环：播完直接把时间拉回 0 继续放。
   * 必须排在自动连播之后判断，否则循环开着还会先闪一下倒计时。
   */
  useEffect(() => {
    if (!ended || !loopOne || sleepStopped) return
    const timer = window.setTimeout(() => {
      onReplayRef.current()
    }, 800)
    return () => window.clearTimeout(timer)
  }, [ended, loopOne, sleepStopped])

  useEffect(() => {
    if (countdown === 0 && ended && nextTitle && !countdownCancelled && !countdownHovered.current) {
      advance()
    }
  }, [countdown, countdownHover, ended, nextTitle, countdownCancelled])

  useEffect(() => {
    if (playing) poke()
  }, [playing])

  const togglePlay = (): void => {
    if (switchingPart) return
    void usePlayerStore.getState().toggle()
    poke()
  }

  const togglePip = (): void => {
    const v = videoRef.current
    if (!v || !pipSupported) return
    void (async () => {
      try {
        if (document.pictureInPictureElement === v) await document.exitPictureInPicture()
        else await v.requestPictureInPicture()
      } catch (cause) {
        reportActionError('画中画', cause)
      }
    })()
  }

  useEffect(() => {
    const v = videoRef.current
    if (!v) return
    const enter = (): void => setPip(true)
    const leave = (): void => setPip(false)
    v.addEventListener('enterpictureinpicture', enter)
    v.addEventListener('leavepictureinpicture', leave)
    return () => {
      v.removeEventListener('enterpictureinpicture', enter)
      v.removeEventListener('leavepictureinpicture', leave)
      if (document.pictureInPictureElement === v) {
        void document.exitPictureInPicture().catch(() => {})
      }
    }
  }, [])

  const timelineWindowRef = useRef<{ zoomed: boolean; start: number; end: number; reset: () => void } | null>(null)
  const resetZoomIfOutside = useCallback((at: number): void => {
    const win = timelineWindowRef.current
    if (win && win.zoomed && (at < win.start || at > win.end)) win.reset()
  }, [])

  const seekTo = async (ratio: number): Promise<boolean> => {
    const duration = data.duration_ms || track.duration_ms || 0
    if (switchingPart || !duration) return false
    const at = Math.round(Math.min(Math.max(ratio, 0), 1) * duration)
    resetZoomIfOutside(at)
    lastSeek.current = at
    seekVideo(at)
    poke()
    return seekAudio(at)
  }

  /** 声音真的开始走之前的进度锚点；画面要等它越过锚点才起播。 */
  const audioAnchor = useRef<number | null>(null)
  const audioLive = useRef(false)
  useEffect(() => {
    if (resumeNotice === null) return
    const timer = window.setTimeout(() => setResumeNotice(null), 6000)
    return () => window.clearTimeout(timer)
  }, [resumeNotice])

  /**
   * 两种「铺满」，和 B 站播放器一一对应：
   * - 网页全屏（W）：画面占满窗口，窗口本身不动，随时能拖走或切别的窗口
   * - 全屏（F）：同上，另外让窗口进系统全屏
   * 两者都靠隐藏应用外壳腾出空间；元素全屏在 WKWebView 里会把 MSE 画黑，不能用。
   */
  const setStageMode = (web: boolean, os: boolean): void => {
    setMenu(null)
    setCinema(web)
    setOsFullscreen(os)
  }
  const toggleWebFullscreen = (): void => {
    setMenu(null)
    toggleWebFullscreenStore()
  }

  /** 当前这一 P 的 cid：弹幕、字幕、预览图都按它取。 */
  const currentPageEntry = useMemo(
    () => data.pages.find((p) => p.no === data.current_page),
    [data.pages, data.current_page],
  )
  const cid = currentPageEntry?.cid
  const partRequest = useRef(0)
  useLayoutEffect(() => {
    return () => {
      partRequest.current += 1
      pendingSeek.current = null
    }
  }, [track.key, cid])

  const sendDanmaku = async (): Promise<void> => {
    const text = draft.trim()
    if (!text || sending || switchingPart) return
    const part = partRequest.current
    setSending(true)
    const at = Math.round(localPlayhead())
    try {
      await ipc.danmakuSend(track.key, text, at, draftMode, sendColor, cid)
      if (part !== partRequest.current) return
      setDraft('')
      onDanmakuSent({ at, text, color: cssColor(sendColor), mode: draftMode, own: true })
      poke()
    } catch (cause) {
      if (part === partRequest.current) reportActionError('发弹幕', cause)
    } finally {
      if (part === partRequest.current) setSending(false)
    }
  }
  const sendDanmakuRef = useRef<() => void>(() => {})
  sendDanmakuRef.current = () => {
    void sendDanmaku()
  }
  const handleSendDanmaku = useCallback(() => sendDanmakuRef.current(), [])

  // 画面跟随引擎：引擎在放就放，引擎暂停就停，偏差超了拉回来。
  // 只看引擎的状态，不看视频自己的 play/pause，避免两个真值打架。
  useEffect(() => {
    if (!ready) return
    let nudging = false
    const timer = window.setInterval(() => {
      const v = videoRef.current
      if (!v) return
      const snap = usePlayerStore.getState().snapshot
      // 引擎在放别人的时候，画面不能被它拖着走。
      const sameTrack = snap?.track?.key === track.key
      const enginePlaying = sameTrack && snap?.phase === 'playing'
      setPlaying(enginePlaying)
      setFinished(sameTrack && snap?.phase === 'ended')
      if (!sameTrack || !enginePlaying || pendingSeek.current !== null) {
        if (!v.paused) v.pause()
        if (sameTrack && pendingSeek.current === null && (snap?.phase === 'paused' || snap?.phase === 'ended' || snap?.phase === 'stopped')) {
          const head = Math.round(readPlayhead())
          setNow((prev) => (prev === head ? prev : head))
        }
        if (sameTrack && snap?.phase === 'stopped' && pendingSeek.current === null && !v.seeking) {
          const target = Math.min(snap.position_ms / 1000, v.duration)
          if (Math.abs(v.currentTime - target) > 0.02) v.currentTime = target
        }
        return
      }
      // 拉流时状态已经是 playing，但声卡可能还没拿到第一个样本。这时先让画面
      // 停住，等音频时钟真的走起来，再把画面接到同一个位置起播。
      if (!audioLive.current) {
        const reported = usePlayerStore.getState().progress.position_ms
        if (audioAnchor.current === null || reported < audioAnchor.current) audioAnchor.current = reported
        if (reported < audioAnchor.current + 150) {
          if (!v.paused) v.pause()
          return
        }
        audioLive.current = true
        if (Math.abs(v.currentTime * 1000 - reported) > DRIFT_LAG_SEEK_MS) {
          const targetSec = reported / 1000
          if (waitingForFrame.current) {
            waitingForFrame.current.target = targetSec
            waitingForFrame.current.explicit = false
          }
          v.currentTime = targetSec
        }
      }
      const decision = decideVideoSync({
        videoTimeSec: v.currentTime,
        videoDurationSec: v.duration,
        videoPaused: v.paused,
        videoEnded: v.ended,
        videoPlaybackRate: v.playbackRate,
        playheadMs: readPlayhead(),
        speed,
        nudging,
      })
      nudging = decision.nudging
      if (decision.kind === 'seek-and-play') {
        if (waitingForFrame.current) {
          waitingForFrame.current.target = decision.targetSec
          waitingForFrame.current.explicit = false
        }
        v.currentTime = decision.targetSec
        v.playbackRate = decision.playbackRate
        void v.play().catch(() => {})
        return
      }
      if (decision.kind === 'pause') {
        if (!v.paused) v.pause()
        return
      }
      if (decision.shouldPlay) void v.play().catch(() => {})
      if (decision.playbackRate !== null) v.playbackRate = decision.playbackRate
    }, 250)
    return () => window.clearInterval(timer)
  }, [ready, track.key, speed, data.manifest_url])

  // 换一条视频就重置降档状态：上一部的重试次数不该带到这一部。
  useEffect(() => {
    currentHeight.current = 0
    wantHeight.current = 0
    setActiveId(null)
    setFinished(false)
    audioAnchor.current = null
    audioLive.current = false
    setMenu(null)
    setQuickAnchor(null)
    setNow(data.resume_ms)
    setResumeNotice(null)
  }, [data.manifest_url, data.resume_ms])

  const refreshExpiredMedia = useEffectEvent((): boolean => {
    const page = `${track.key}/${currentPage}`
    if (refreshAttemptedPage.current === page) return false
    refreshAttemptedPage.current = page
    recover(data.on_backup)
    return true
  })

  // Shaka 的 destroy 会异步清空共用的 video.src。必须等旧实例释放后再挂下一 P。
  const releasingPlayer = useRef<Promise<void> | null>(null)
  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    let cancelled = false
    let handledFailure = false
    const onPlaying = (): void => {
      if (!handledFailure) refreshAttemptedPage.current = ''
    }
    video.addEventListener('playing', onPlaying)
    setError(null)
    setBuffering(false)
    setFirstFrameMs(null)
    setSeekMs(null)
    seekStartedAt.current = null
    const startedAt = performance.now()
    const startTime = (wantHeight.current ? localPlayhead() : data.resume_ms) / 1000
    const waiting = { target: startTime, explicit: false, loaded: false }
    waitingForFrame.current = waiting
    const removeFrameListeners = (): void => {
      video.removeEventListener('loadeddata', showFrame)
      video.removeEventListener('canplay', showFrame)
      video.removeEventListener('playing', showFrame)
      video.removeEventListener('timeupdate', showFrame)
      video.removeEventListener('seeked', showFrame)
    }
    const showFrame = (): void => {
      if (waitingForFrame.current !== waiting) return
      if (
        !isFirstFrameReady({
          loaded: waiting.loaded,
          seeking: video.seeking,
          readyState: video.readyState,
          currentTime: video.currentTime,
          duration: video.duration,
          target: waiting.target,
          explicit: waiting.explicit,
        })
      ) {
        return
      }
      waitingForFrame.current = null
      removeFrameListeners()
      if (previousFrame.current) previousFrame.current.hidden = true
      setFirstFrameMs(Math.round(performance.now() - startedAt))
    }
    video.addEventListener('loadeddata', showFrame)
    video.addEventListener('canplay', showFrame)
    video.addEventListener('playing', showFrame)
    video.addEventListener('timeupdate', showFrame)
    video.addEventListener('seeked', showFrame)
    const failed = (detail: PlaybackError | null, canLower: boolean): void => {
      if (cancelled || handledFailure) return
      handledFailure = true
      const expired = isExpiredMedia(detail)
      if (expired && refreshExpiredMedia()) return
      if (canLower || expired) {
        const active = playerRef.current?.getVariantTracks().find((variant) => variant.active)
        const fallbackHeight = data.qualities.reduce((max, option) => Math.max(max, option.height), 0)
        const height = active?.height || currentHeight.current || wantHeight.current || fallbackHeight
        const lower = findLowerQualityHeight(data.qualities, height)
        if (lower !== null) {
          currentHeight.current = 0
          wantHeight.current = lower
          setRetry((n) => n + 1)
          return
        }
      }
      waitingForFrame.current = null
      removeFrameListeners()
      if (previousFrame.current) previousFrame.current.hidden = true
      setError(describePlaybackError(detail))
    }
    const shakaPromise = ensureShakaLoaded()
    void (async () => {
      let shaka: ShakaGlobal
      try {
        ;[shaka] = await Promise.all([shakaPromise, releasingPlayer.current])
      } catch {
        if (!cancelled) {
          waitingForFrame.current = null
          removeFrameListeners()
          if (previousFrame.current) previousFrame.current.hidden = true
          setError('播放器没加载（缺少 shaka-player）')
        }
        return
      }
      if (cancelled) return
      try {
        shaka.polyfill?.installAll?.()
        const player = new shaka.Player(video)
        playerRef.current = player
        player.addEventListener('buffering', (event) => {
          if (!cancelled) setBuffering(Boolean(event.buffering))
        })
        const syncActiveVariant = (): void => {
          if (cancelled) return
          const active = player.getVariantTracks().find((variant) => variant.active)
          if (!active) return
          currentHeight.current = active.height
          const match = matchQualityForVariant(data.qualities, active)
          setActiveId(match?.id ?? null)
        }
        player.addEventListener('adaptation', syncActiveVariant)
        player.addEventListener('variantchanged', syncActiveVariant)
        player.addEventListener('error', (event: { detail?: unknown }) => {
          const detail = event.detail as PlaybackError | undefined
          if (!detail?.handled) failed(detail ?? null, true)
        })
        // 缓冲目标放宽：分片要经本机代理去 CDN 取，默认 10 秒的余量
        // 遇到一段网络抖动就会断供，画面上就是「转圈 / 停顿」。
        player.configure?.({
          streaming: { bufferingGoal: 30, rebufferingGoal: 3, bufferBehind: 30 },
          ...(wantHeight.current ? { abr: { restrictions: { maxHeight: wantHeight.current } } } : {}),
        })
        video.muted = true
        video.volume = 0
        await player.load(data.manifest_url, startTime)
        if (cancelled) return
        waiting.loaded = true
        // Shaka applies startTime during load, so apply any later user seek after it finishes.
        if (waiting.explicit) video.currentTime = waiting.target
        showFrame()
        const duration = data.duration_ms || track.duration_ms || 0
        if (!commentSeek && resumeAt !== null && resumeAt >= 5000 && resumeAt <= duration - 10_000) {
          setResumeNotice(resumeAt)
        }
        // shaka 会自动选一档。把当前档位映射回 B 站的画质 id，
        // 否则按钮上只能显示兜底文案，用户不知道现在是多少。
        // 降档重试优先；没有降档就按上次选的档位来。
        const preferredId = loadQualityId()
        const preferredQuality = data.qualities.find((q) => q.id === preferredId)
        // 自动档交给 shaka 的 ABR，只有降档重试或手选过档才强制某一档。
        const preferred =
          wantHeight.current || (loadQualityAuto() ? 0 : preferredQuality?.height || loadQualityHeight())
        if (preferred > 0) {
          const match = selectVariantForQuality(
            player.getVariantTracks(),
            preferred,
            preferredQuality?.bandwidth ?? null,
            true,
          )
          if (match) {
            player.configure?.({ abr: { enabled: false } })
            player.selectVariantTrack(match, true)
          }
          // 没有匹配到就没有「退档成功」可言，别再把它当成当前档。
          else wantHeight.current = 0
        }
        syncActiveVariant()
        setLoaded({ data, retry })
      } catch (e) {
        failed(e as PlaybackError | null, false)
      }
    })()
    return () => {
      cancelled = true
      waitingForFrame.current = null
      video.removeEventListener('playing', onPlaying)
      removeFrameListeners()
      const player = playerRef.current
      playerRef.current = null
      if (player) {
        const frame = previousFrame.current
        if (frame && video.readyState >= HAVE_CURRENT_DATA && video.videoWidth > 0) {
          frame.width = Math.min(video.videoWidth, 1280)
          frame.height = Math.round(frame.width * video.videoHeight / video.videoWidth)
          const context = frame.getContext('2d')
          if (context) {
            context.drawImage(video, 0, 0, frame.width, frame.height)
            frame.hidden = false
          }
        }
        releasingPlayer.current = player.destroy().catch(() => {})
      }
    }
  }, [data, retry])

  useEffect(() => {
    if (!seekSignal || switchingPart) return
    resetZoomIfOutside(seekSignal.at)
    lastSeek.current = seekSignal.at
    seekVideo(seekSignal.at)
    void seekAudio(seekSignal.at)
  }, [resetZoomIfOutside, seekAudio, seekSignal, seekVideo, switchingPart])

  // 换档。shaka 按变体轨道的高度匹配，B 站的画质 id 不直接出现在变体上。
  // 1080P 与 1080P+ 同高，只能再按码率找最近的一条；只按高度会永远选到高码率那档。
  const pickQuality = (q: QualityOption): void => {
    const player = playerRef.current
    if (!player) return
    const best = selectVariantForQuality(
      player.getVariantTracks(),
      q.height,
      q.bandwidth > 0 ? q.bandwidth : null,
      false,
    )
    if (!best) return
    player.configure?.({ abr: { enabled: false } })
    player.selectVariantTrack(best, true)
    setQualityAuto(false)
    saveQualityAuto(false)
    saveQualityId(q.id)
    saveQualityHeight(q.height)
  }

  /** 回到自动：重新打开 ABR，下一次开播不再强制某一档。 */
  const pickAutoQuality = (): void => {
    const player = playerRef.current
    if (!player) return
    player.configure?.({ abr: { enabled: true, restrictions: { maxHeight: Infinity } } })
    wantHeight.current = 0
    setActiveId(null)
    setQualityAuto(true)
    saveQualityAuto(true)
  }

  /** 章节优先用 UP 主设的，没设过再看简介里有没有时间戳；保证升序供二分查找和 [ / ] 共用。 */
  const chapters = useMemo(() => {
    if (chapterMeta.length > 0) {
      return isSortedByAt(chapterMeta) ? chapterMeta : [...chapterMeta].sort((a, b) => a.at - b.at)
    }
    return data.desc ? chaptersFrom(data.desc) : EMPTY_CHAPTERS
  }, [chapterMeta, data.desc])

  /** 正在拖动进度条时指针所在的百分比；null 表示没在拖。 */
  const [scrub, setScrub] = useState<number | null>(null)
  const [volumeEffectsOpen, setVolumeEffectsOpen] = useState(false)
  // WebKit 卸载正被聚焦的菜单项时不会发送 blur。
  useLayoutEffect(() => {
    if (focusedControl && !frameRef.current?.contains(document.activeElement)) setFocusedControl(false)
  })
  const controlsVisible = !playing || controls || overControls || focusedControl || scrub !== null || volumeEffectsOpen ||
    (menu !== null && (cinema || menu !== 'danmaku'))
  const {
    subTrack,
    selectSubTrack,
    toggleSubtitles,
    subCues,
    subLoadFailed,
    loadSubCues,
    cue,
    subtitleRef,
    subtitleBounds,
    protectSubtitle,
    subSearchOpen,
    setSubSearchOpen,
    subQuery,
    setSubQuery,
    matchedCues,
    openSubtitleSearch,
    primaryTrack,
    translations,
    exportBilingual,
    exportSubtitles,
  } = useWatchSubtitles({
    track,
    cid,
    currentPage,
    subtitleTracks,
    now,
    switchingPart,
    danmakuOn,
    preferDanmaku,
    controlsVisible,
    cinema,
    osFullscreen,
    frameRef,
    closeMenu,
    finishMenuSelection,
  })
  useEffect(() => {
    const intervalMs = progressPollIntervalMs({
      controlsVisible,
      hasSubtitles: subTrack !== null,
      subSearchOpen,
      playing,
    })
    if (intervalMs === null) return
    const syncNow = (): void => {
      if (pendingSeek.current !== null) return
      const next = Math.round(localPlayhead())
      setNow((prev) =>
        intervalMs === PROGRESS_POLL_HIDDEN_MS && Math.floor(prev / 1000) === Math.floor(next / 1000)
          ? prev
          : next,
      )
    }
    if (intervalMs === PROGRESS_POLL_ACTIVE_MS && usePlayerStore.getState().snapshot?.track?.key === track.key) {
      syncNow()
    }
    const timer = window.setInterval(syncNow, intervalMs)
    return () => window.clearInterval(timer)
  }, [controlsVisible, subTrack, subSearchOpen, playing, track.key])

  const duration = data.duration_ms || track.duration_ms || 0
  const [feedback, setFeedback] = useState<{ text: string; icon: IconName; volume?: number } | null>(null)
  const feedbackTimer = useRef<number | undefined>(undefined)
  const announce = (notice: NonNullable<typeof feedback>) => {
    clearTimeout(feedbackTimer.current)
    setFeedback(notice)
    feedbackTimer.current = window.setTimeout(() => setFeedback(null), 900)
  }
  useEffect(() => {
    const audio = usePlayerStore.subscribe(({ snapshot: next }, { snapshot: prev }) => {
      if (!next || !prev || next.track?.key !== track.key || prev.track?.key !== track.key) return
      if (prev.speed !== next.speed) announce({ icon: 'clock', text: `${next.speed} 倍速` })
      else if (prev.volume !== next.volume) announce({ icon: next.volume ? 'volume' : 'mute', text: `${Math.round(next.volume * 100)}%`, volume: next.volume })
      else if (prev.phase === 'playing' && next.phase === 'paused') announce({ icon: 'pause', text: '暂停' })
      else if (prev.phase === 'paused' && (next.phase === 'playing' || next.phase === 'loading')) announce({ icon: 'play', text: '播放' })
    })
    const danmaku = useDanmakuSettings.subscribe((next, prev) => {
      if (next.enabled !== prev.enabled) announce({ icon: 'danmaku', text: next.enabled ? '弹幕开' : '弹幕关' })
    })
    return () => {
      audio()
      danmaku()
      clearTimeout(feedbackTimer.current)
    }
  }, [track.key])
  const announceStep = (delta: number) => {
    announce({ icon: delta > 0 ? 'next' : 'prev', text: `${delta > 0 ? '+' : '−'}${Math.abs(delta) / 1000} 秒` })
  }
  const skipBy = (delta: number) => {
    if (switchingPart || !duration || usePlayerStore.getState().snapshot?.track?.key !== track.key) return
    announceStep(delta)
    void seekTo((localPlayhead() + delta) / duration)
  }
  useWatchGestures(
    videoRef,
    `${track.key}/${currentPage}`,
    togglePlay,
    toggleWebFullscreen,
    skipBy,
    (event) => {
      if (dismissedMenuEvent.current !== event) return false
      dismissedMenuEvent.current = null
      return true
    },
  )
  useWatchMouseShortcuts((action) => {
    if (switchingPart) return
    if (action === 'subtitles') {
      toggleSubtitles()
      return
    }
    skipBy(action === 'seekBack' ? -5000 : 30_000)
  })
  const timeline = useTimelineZoom(duration, `${track.key}/${data.current_page}`, scrub !== null)
  timelineWindowRef.current = { zoomed: timeline.zoomed, start: timeline.start, end: timeline.end, reset: timeline.reset }
  const scrubOrigin = useRef(0)
  const dragged = useRef(false)
  const pointerRatio = (x: number, box: DOMRect, allowSnap: boolean): number => {
    const ratio = Math.min(1, Math.max(0, (x - box.left) / box.width))
    if (!allowSnap) return ratio
    if (Math.abs(x - scrubOrigin.current) >= 4) dragged.current = true
    if (!dragged.current) return ratio
    const at = timeline.timeAt(ratio)
    let distance = Math.min(1500, 6 * timeline.span / box.width)
    let nearest = ratio
    const idx = findChapterIndexAt(chapters, at)
    // chapters 已按时间升序，最近的可视章节只可能是 at 左侧或右侧相邻项。
    for (let i = idx; i <= idx + 1; i += 1) {
      const chapter = chapters[i]
      if (!chapter || chapter.at < timeline.start || chapter.at > timeline.end) continue
      const gap = Math.abs(chapter.at - at)
      if (gap <= distance) {
        nearest = timeline.ratioAt(chapter.at)
        distance = gap
      }
    }
    return nearest
  }
  const shownTime = scrub === null ? now : scrub * duration
  const shownPercent = timeline.ratioAt(shownTime) * 100
  const shownChapter = findChapterAt(chapters, shownTime)?.title

  // 冒烟脚本读的探针。无头预览取不到流，播放时钟始终是 0，seek 之后
  // 500ms 就被它覆盖回去，只能让播放器自己报出收过的落点。
  useEffect(() => {
    if (!import.meta.env.DEV) return
    const probe: WatchProbe = {
      state: () => ({ now, duration, scrub, playing, ready, error, lastSeek: lastSeek.current }),
    }
    ;(window as unknown as { __ohBilibiliWatch?: WatchProbe }).__ohBilibiliWatch = probe
    return () => {
      delete (window as unknown as { __ohBilibiliWatch?: WatchProbe }).__ohBilibiliWatch
    }
  }, [now, duration, scrub, playing, ready, error])

  const pageTitle = useMemo(
    () => (currentPage === data.current_page
      ? currentPageEntry?.title
      : data.pages.find((page) => page.no === currentPage)?.title) ?? '',
    [currentPage, data.current_page, currentPageEntry, data.pages],
  )
  const activeQualityLabel = useMemo(
    () => (activeId === null ? undefined : data.qualities.find((q) => q.id === activeId)?.label),
    [data.qualities, activeId],
  )

  /** 进度条悬停预览。整条视频的雪碧图只在第一次悬停时取，平时不发请求。 */
  const [shots, setShots] = useState<ipc.VideoShots | null>(null)
  const shotsAsked = useRef(false)
  const [hoverAt, setHoverAt] = useState<number | null>(null)
  const [timelineHovered, setTimelineHovered] = useState(false)
  // 预览图按 P 分，换 P 要重新要；否则悬停显示的是上一集的时间轴。
  useLayoutEffect(() => {
    shotsAsked.current = false
    setShots(null)
    setHoverAt(null)
    setTimelineHovered(false)
    setScrub(null)
    setSending(false)
  }, [cid, track.key])
  /** 右键菜单的位置；null 表示没开。 */
  const [shotMenu, setShotMenu] = useState<{ x: number; y: number } | null>(null)
  const shotMenuRef = useRef<HTMLDivElement | null>(null)
  const shotMenuPrevFocus = useRef<HTMLElement | null>(null)
  const closeShotMenu = (restoreFocus = false): void => {
    const previous = shotMenuPrevFocus.current
    shotMenuPrevFocus.current = null
    setShotMenu(null)
    if (restoreFocus && previous?.isConnected) previous.focus({ preventScroll: true })
  }
  const [helpOpen, setHelpOpen] = useState(false)
  const shortcutBindings = useShortcutSettings()
  const playKey = bindingLabel(shortcutBindings.playPause, isMacOS)
  const shortcutRows = useMemo(
    () => [
      [bindingLabel(shortcutBindings.playPause, isMacOS), '播放 / 暂停'],
      ['长按画面', '临时 2 倍速，松手恢复'],
      ['画面滚轮', '调整音量'],
      [
        `${bindingLabel(shortcutBindings.seekBack, isMacOS)} / ${bindingLabel(shortcutBindings.seekForward, isMacOS)}`,
        '后退 / 前进 5 秒',
      ],
      ['[ / ]', '上一 / 下一章节或高能'],
      [
        `${bindingLabel(shortcutBindings.volumeDown, isMacOS)} / ${bindingLabel(shortcutBindings.volumeUp, isMacOS)}`,
        '音量 ±5%',
      ],
      [bindingLabel(shortcutBindings.mute, isMacOS), '静音'],
      [bindingLabel(shortcutBindings.danmaku, isMacOS), '弹幕开 / 关'],
      [bindingLabel(shortcutBindings.fullscreen, isMacOS), '全屏 / 退出'],
      [bindingLabel(shortcutBindings.webFullscreen, isMacOS), '网页全屏 / 退出'],
      [bindingLabel(shortcutBindings.favorite, isMacOS), '收藏'],
      [bindingLabel(shortcutBindings.bookmark, isMacOS), '记下当前时间'],
      [bindingLabel(shortcutBindings.search, isMacOS), '聚焦搜索框'],
      ['/', '搜索字幕'],
      ['Esc', '退出全屏或收起右栏'],
      ['右键', '截图 / 快捷键'],
    ].map(([key, action]) => (
      <div
        key={action}
        className="flex items-center justify-between gap-4 border-t border-hairline py-2 first:border-t-0"
      >
        <dt className="num shrink-0 rounded-[3px] border border-hairline bg-[var(--panel-raised)] px-1.5 py-0.5 text-[11px] text-[var(--text-2)]">
          {key}
        </dt>
        <dd className="text-right text-[var(--text-1)]">{action}</dd>
      </div>
    )),
    [shortcutBindings],
  )
const MENU_ITEM_SELECTOR = '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"]'

  /** 镜像画面只翻转视频元素，弹幕和字幕保持正向。 */
  const [mirror, setMirror] = useState(false)
  const [statsOn, setStatsOn] = useState(false)
  useEffect(() => {
    if (!shotMenu) return
    const frame = requestAnimationFrame(() => {
      const first = shotMenuRef.current?.querySelector<HTMLButtonElement>(MENU_ITEM_SELECTOR)
      ;(first ?? shotMenuRef.current)?.focus({ preventScroll: true })
    })
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target
      if (target instanceof Element && target.closest('[data-shot-menu]')) return
      if (event.isPrimary && event.button === 0 && target === videoRef.current) {
        suppressVideoPointer(event)
      }
      closeShotMenu(false)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || isImeComposing(event)) return
      if (shotMenuRef.current && !isTopOverlay(shotMenuRef.current)) return
      event.preventDefault()
      event.stopPropagation()
      dismissedMenuEvent.current = null
      closeShotMenu(true)
    }
    const onBlur = (): void => {
      dismissedMenuEvent.current = null
      closeShotMenu(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    document.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('blur', onBlur)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('pointerdown', onPointerDown, true)
      document.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [shotMenu])

  const localAudio = usePlayerStore((state) => state.snapshot?.track?.key === track.key && state.snapshot.local)
  const recover = (backup: boolean): void => {
    const snap = usePlayerStore.getState().snapshot
    const current = snap?.track?.key === track.key && (!snap.page || snap.page.no === currentPage)
    const startPaused = current && (snap.phase === 'paused' || snap.phase === 'stopped')
    const at = current && (snap.phase === 'playing' || startPaused)
      ? localPlayhead()
      : (videoRef.current?.currentTime ?? 0) * 1000 || (current ? localPlayhead() : 0) || resumeAt || 0
    onRecover(backup, Math.round(at), startPaused)
  }
  const activeHeight = statsOn ? playerRef.current?.getVariantTracks().find((variant) => variant.active)?.height : undefined
  const lowerQuality = statsOn
    ? findLowerQualityOption(
        data.qualities,
        activeHeight || currentHeight.current || data.qualities[0]?.height || 0,
      ) ?? undefined
    : undefined
  const lower = (): void => {
    if (!lowerQuality) return
    if (ready && !error && playerRef.current?.getVariantTracks().some((variant) => variant.height === lowerQuality.height)) {
      pickQuality(lowerQuality)
    } else {
      saveQualityAuto(false)
      saveQualityId(lowerQuality.id)
      saveQualityHeight(lowerQuality.height)
      setQualityAuto(false)
      recover(data.on_backup)
    }
  }
  const diagActionsRef = useRef({
    onSwitch: () => {},
    onLower: () => {},
    onReload: () => {},
  })
  diagActionsRef.current.onSwitch = () => recover(!data.on_backup)
  diagActionsRef.current.onLower = lower
  diagActionsRef.current.onReload = () => recover(data.on_backup)
  const handleDiagSwitch = useCallback(() => diagActionsRef.current.onSwitch(), [])
  const handleDiagLower = useCallback(() => diagActionsRef.current.onLower(), [])
  const handleDiagReload = useCallback(() => diagActionsRef.current.onReload(), [])

  const copyWatchLink = (): void => {
    closeShotMenu(true)
    void copyText(watchUrl(track.key, currentPage)).then((ok) => {
      if (ok) toastDone('已复制视频链接')
      else toastFailure('复制链接', { class: 'internal', message: '剪贴板不可用' })
    })
  }

  const copyAirdropLink = (): void => {
    closeShotMenu(true)
    const seconds = Math.max(0, Math.floor(localPlayhead() / 1000))
    const link = `${watchUrl(track.key, currentPage)}${currentPage > 1 ? '&' : '?'}t=${seconds}`
    void copyText(link).then((ok) => {
      if (ok) {
        toastDone(cultureEnabled ? '已复制空降链接' : '已复制带时间链接', formatTime(seconds * 1000))
      } else {
        toastFailure('复制链接', { class: 'internal', message: '剪贴板不可用' })
      }
    })
  }

  const copyCurrentTime = (): void => {
    closeShotMenu(true)
    void copyText(formatTime(Math.round(localPlayhead()))).then((ok) => {
      if (ok) toastDone('已复制当前时间')
      else toastFailure('复制时间', { class: 'internal', message: '剪贴板不可用' })
    })
  }

  const [highlightDraft, setHighlightDraft] = useState<HighlightDraft | null>(null)

  function captureFrame(): { frame: HTMLCanvasElement; atMs: number } {
    const video = videoRef.current
    if (!ready || previousFrame.current?.hidden === false || !video || video.readyState < 2 || !video.videoWidth) throw new Error('画面还没准备好')
    const frame = document.createElement('canvas')
    frame.width = video.videoWidth
    frame.height = video.videoHeight
    const ctx = frame.getContext('2d')
    if (!ctx) throw new Error('无法读取画面')
    ctx.drawImage(video, 0, 0)
    return { frame, atMs: Math.round(video.currentTime * 1000) }
  }

  const captureHighlight = (): void => {
    closeShotMenu(true)
    try {
      const { frame, atMs } = captureFrame()
      setHighlightDraft({
        frame, thumbnail: thumbnailOf(frame), track, page: currentPage, atMs,
        quotes: danmakuOn ? recentQuotes(visibleDanmaku, atMs) : [],
      })
    } catch (error) { toastFailure('收藏名场面', error) }
  }
  useImperativeHandle(highlightRef, () => captureHighlight)

  const captureShot = async (): Promise<void> => {
    closeShotMenu(true)
    try {
      const { frame, atMs } = captureFrame()
      const blob = await canvasPng(frame)
      const path = await ipc.saveScreenshot(Array.from(new Uint8Array(await blob.arrayBuffer())), `${track.title}-${formatTime(atMs)}`)
      toastDone('截图已保存', path)
    } catch (error) { toastFailure('截图', error) }
  }

  const askShots = (): void => {
    if (shotsAsked.current || !cid || switchingPart) return
    const part = partRequest.current
    shotsAsked.current = true
    void ipc
      .videoShots(track.key, cid)
      .then((shots) => {
        if (part === partRequest.current) setShots(shots)
      })
      .catch(() => {
        if (part === partRequest.current) shotsAsked.current = false
      })
  }

  const isHovering = hoverAt !== null
  const heatBySecond = useMemo(() => {
    if (!danmakuOn || !(timelineHovered || isHovering)) return EMPTY_HEAT_MAP
    const counts = new Map<number, number>()
    for (const line of visibleDanmaku) {
      const second = Math.floor(line.at / 1000)
      counts.set(second, (counts.get(second) ?? 0) + 1)
    }
    return counts
  }, [danmakuOn, timelineHovered, isHovering, visibleDanmaku])
  const previewTime = timeline.timeAt(hoverAt ?? 0)
  const previewSecond = isHovering ? Math.floor(previewTime / 1000) : 0
  const previewTile = useMemo(
    () => (isHovering ? shotAt(shots, previewSecond) : null),
    [isHovering, shots, previewSecond],
  )
  const previewChapter = useMemo(
    () => (isHovering ? findChapterAt(chapters, previewTime)?.title : undefined),
    [isHovering, chapters, previewTime],
  )
  const previewHeat = danmakuOn && isHovering ? heatBySecond.get(previewSecond) : undefined
  const fullPeaks = useMemo(
    () => (cultureEnabled && danmakuOn && duration > 0 && visibleDanmaku.length > 0
      ? detectHighEnergyPeaks(visibleDanmaku, 0, duration)
      : []),
    [cultureEnabled, danmakuOn, duration, visibleDanmaku],
  )
  const timelinePeaks = useMemo(
    () => (!timeline.zoomed
      ? fullPeaks
      : cultureEnabled && danmakuOn && timeline.span > 0 && visibleDanmaku.length > 0
        ? detectHighEnergyPeaks(visibleDanmaku, timeline.start, timeline.span)
        : []),
    [timeline.zoomed, fullPeaks, cultureEnabled, danmakuOn, timeline.start, timeline.span, visibleDanmaku],
  )
  const visibleChapters = useMemo(
    () => chapters.filter((chapter) => chapter.at >= timeline.start && chapter.at <= timeline.end),
    [chapters, timeline.start, timeline.end],
  )
  const peakMarkers = useMemo(() => {
    const span = Math.max(1, timeline.span)
    return timelinePeaks.map((peak) => (
      <span
        key={`peak-${peak.bucketIndex}-${peak.atMs}`}
        data-watch-peak
        aria-hidden="true"
        title={formatPeakBadge(peak)}
        className="watch-seek-peak"
        style={{ left: `${clamp((peak.atMs - timeline.start) / span, 0, 1) * 100}%` }}
      />
    ))
  }, [timelinePeaks, timeline.start, timeline.span])
  const chapterMarkers = useMemo(() => {
    const span = Math.max(1, timeline.span)
    return visibleChapters.map((chapter) => (
      <span
        key={chapter.at}
        role="img"
        aria-label={chapter.title || formatTime(chapter.at)}
        title={chapter.title || formatTime(chapter.at)}
        className="watch-seek-chapter"
        style={{ left: `${clamp((chapter.at - timeline.start) / span, 0, 1) * 100}%` }}
      />
    ))
  }, [visibleChapters, timeline.start, timeline.span])
  const jumpTargets = useMemo(() => {
    if (chapters.length > 0) {
      return chapters.map((chapter) => ({
        at: chapter.at,
        label: chapter.title.trim(),
        kind: 'chapter' as const,
      }))
    }
    if (cultureEnabled && fullPeaks.length > 0) {
      return fullPeaks.map((peak) => ({
        at: peak.atMs,
        label: '',
        kind: 'peak' as const,
      }))
    }
    return []
  }, [chapters, cultureEnabled, fullPeaks])
  const topPeak = cultureEnabled ? (fullPeaks[0] ?? null) : null
  const replayPeak = (atMs: number): void => {
    if (!duration || switchingPart) return
    nextFired.current = true
    setCountdownCancelled(true)
    setFinished(false)
    announce({ icon: 'flame', text: `回味高能 ${formatTime(atMs)}` })
    void seekTo(atMs / duration).then((applied) => {
      if (!applied) return
      const snap = usePlayerStore.getState().snapshot
      if (snap?.track?.key === track.key && snap.phase === 'paused') {
        void usePlayerStore.getState().toggle()
      }
    })
  }
  const replayPeakRef = useRef(replayPeak)
  replayPeakRef.current = replayPeak
  const handleReplayPeak = useCallback((atMs: number) => replayPeakRef.current(atMs), [])
  const jumpByBracketRef = useRef<(key: '[' | ']') => boolean>(() => false)
  jumpByBracketRef.current = (key) => {
    if (
      switchingPart ||
      ended ||
      !duration ||
      jumpTargets.length === 0 ||
      useAppStore.getState().stage ||
      menu !== null ||
      shotMenu !== null ||
      helpOpen ||
      subSearchOpen ||
      highlightDraft !== null
    ) {
      return false
    }
    const overlayOpen = [...document.querySelectorAll<HTMLElement>(OVERLAY_SELECTOR)].some(
      (el) => el.getClientRects().length > 0 && !el.classList.contains('stage'),
    )
    if (overlayOpen) return false
    const at = pendingSeek.current ? lastSeek.current ?? now : localPlayhead()
    const isPrev = key === '['
    const targetIndex = isPrev
      ? findLastAtBefore(jumpTargets, at - 1500)
      : findFirstAtAfter(jumpTargets, at + 500)
    const target = targetIndex >= 0 ? jumpTargets[targetIndex] : undefined
    if (!target) return false
    const stamp = formatTime(target.at)
    const shortTitle = target.label.length > 16 ? `${target.label.slice(0, 15)}…` : target.label
    const text = target.kind === 'peak'
      ? (isPrev ? `← 上一高能 ${stamp}` : `下一高能 ${stamp} →`)
      : shortTitle
        ? (isPrev ? `← ${shortTitle} ${stamp}` : `${shortTitle} ${stamp} →`)
        : (isPrev ? `← 上一章节 ${stamp}` : `下一章节 ${stamp} →`)
    announce({ icon: isPrev ? 'prev' : 'next', text })
    void seekTo(target.at / duration)
    return true
  }
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isImeComposing(event)) return
      if (event.metaKey || event.ctrlKey || event.altKey) return
      if (event.key !== '[' && event.key !== ']') return
      if (isEditableTarget(event.target) || isEditableTarget(document.activeElement)) return
      if (jumpByBracketRef.current(event.key)) event.preventDefault()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])
  const hoverPeak = useMemo(() => {
    if (hoverAt === null || timelinePeaks.length === 0) return null
    const toleranceMs = Math.min(4000, Math.max(1500, timeline.span * 0.02))
    let best: (typeof timelinePeaks)[number] | null = null
    let bestGap = toleranceMs
    for (const peak of timelinePeaks) {
      const gap = Math.abs(peak.atMs - previewTime)
      if (gap <= bestGap) {
        best = peak
        bestGap = gap
      }
    }
    return best
  }, [hoverAt, timelinePeaks, timeline.span, previewTime])

  const danmakuSeekOwner = useRef<symbol>(Symbol('watch-player'))
  const danmakuSeekRef = useRef<(ms: number) => void>(() => {})
  danmakuSeekRef.current = (ms: number) => {
    if (!duration) return
    const paused = usePlayerStore.getState().snapshot?.phase === 'paused'
    void seekTo(ms / duration).then((applied) => {
      if (applied && paused && usePlayerStore.getState().snapshot?.phase === 'paused') togglePlay()
    })
  }
  const jumpToDanmaku = useCallback((ms: number) => danmakuSeekRef.current(ms), [])
  const fillDanmakuDraft = useCallback((text: string): void => {
    const clean = text.trim()
    if (!clean) return
    setDraft(clean)
    const input = draftInputRef.current
    if (input?.isConnected) {
      input.focus({ preventScroll: true })
    }
    requestAnimationFrame(() => {
      const el = draftInputRef.current
      if (!el?.isConnected) return
      el.focus({ preventScroll: true })
      el.setSelectionRange(clean.length, clean.length)
    })
  }, [])
  const pickQuickPhrase = useCallback((phrase: string): void => {
    fillDanmakuDraft(phrase)
    setQuickAnchor(null)
  }, [fillDanmakuDraft])
  const toggleQuickDanmaku = useCallback((event: React.MouseEvent<HTMLButtonElement>): void => {
    if (quickAnchor) {
      setQuickAnchor(null)
      return
    }
    setMenu(null)
    setQuickAtMs(Math.round(localPlayhead()))
    setQuickAnchor(buttonAnchor(event.currentTarget, 248))
  }, [quickAnchor, localPlayhead])
  const quickHotWords = useMemo(
    () => (quickAnchor && cultureEnabled && visibleDanmaku.length > 0
      ? extractDanmakuHotWords(visibleDanmaku, 3)
      : []),
    [quickAnchor, cultureEnabled, visibleDanmaku],
  )
  useEffect(() => {
    useActiveDanmaku.getState().setActive(
      danmakuSeekOwner.current,
      visibleDanmaku,
      duration > 0 ? jumpToDanmaku : null,
      signedIn ? fillDanmakuDraft : null,
    )
  }, [visibleDanmaku, duration, jumpToDanmaku, signedIn, fillDanmakuDraft])
  useEffect(() => {
    const owner = danmakuSeekOwner.current
    return () => useActiveDanmaku.getState().clearActive(owner)
  }, [])

  const danmakuTools = (
    <MemoWatchDanmakuTools
      cinema={cinema}
      open={menu === 'danmaku'}
      onToggle={toggleDanmakuMenu}
      onClose={closeMenu}
      draftMode={draftMode}
      setDraftMode={setDraftMode}
    />
  )

  return (
    <>
    {highlightDraft && <HighlightCapture draft={highlightDraft} onClose={() => setHighlightDraft(null)} />}
    <div
      ref={frameRef}
      onFocusCapture={(event) => setFocusedControl(event.target.matches(':focus-visible, input, textarea'))}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocusedControl(false)
      }}
      onMouseMove={poke}
      onMouseLeave={() => setControls(false)}
      onContextMenu={(event) => {
        const target = event.target
        if (target instanceof Element && target.closest('input, textarea')) return
        event.preventDefault()
        const box = event.currentTarget.getBoundingClientRect()
        const menuWidth = 180
        const menuHeight = 352
        const keyboard = event.clientX === 0 && event.clientY === 0
        const rawX = keyboard ? (box.width - menuWidth) / 2 : event.clientX - box.left
        const rawY = keyboard ? (box.height - menuHeight) / 2 : event.clientY - box.top
        shotMenuPrevFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
        setShotMenu({
          x: Math.max(8, Math.min(rawX, Math.max(8, box.width - menuWidth))),
          y: Math.max(8, Math.min(rawY, Math.max(8, box.height - menuHeight))),
        })
        poke()
      }}
      data-watch-player
      data-controls-visible={controlsVisible}
      data-watch-cinema={cinema}
      className={
        cinema
          ? 'relative flex h-full w-full flex-col justify-center bg-black'
          : 'relative aspect-video w-full shrink-0 bg-black'
      }
    >
      <video
        ref={videoRef}
        onSeeked={() => {
          if (seekStartedAt.current === null) return
          setSeekMs(Math.round(performance.now() - seekStartedAt.current))
          seekStartedAt.current = null
        }}
        onTimeUpdate={(event) => {
          if (!playing || !autoplay || loopOne || sleep?.kind === 'end_of_track' || preloadPolicy === 'off') return
          const hasNext = data.pages.length > 1 && data.pages.at(-1)?.no !== data.current_page
          if (!hasNext || !atPageEnd(event.currentTarget.currentTime * 1000, duration)) return
          const active = playerRef.current?.getVariantTracks().find((variant) => variant.active)
          const video = { height: active?.height ?? currentHeight.current, bandwidth: active?.bandwidth ?? 0 }
          const attempt = `${data.manifest_url}/${preloadPolicy}/${video.height}/${video.bandwidth}`
          if (attemptedPreload.current === attempt) return
          attemptedPreload.current = attempt
          void ipc.watchPreloadNext(track.key, data.current_page, video, preloadPolicy).catch(() => {})
        }}
        muted
        playsInline
        className="h-full w-full cursor-pointer object-contain"
        style={mirror ? MIRROR_STYLE : undefined}
        aria-label="视频画面"
      />
      {firstFrameMs === null && !error && <WatchPoster cover={track.cover} />}
      <canvas ref={previousFrame} hidden aria-hidden className="pointer-events-none absolute inset-0 h-full w-full object-contain"
        style={mirror ? MIRROR_STYLE : undefined} />
      {feedback && <div role="status" className="watch-feedback">
        <Icon name={feedback.icon} size={20} />
        <span>{feedback.text}</span>
        {feedback.volume !== undefined && <span className="watch-feedback-volume" aria-hidden><i style={{ width: `${feedback.volume * 100}%` }} /></span>}
      </div>}
      <MemoDanmakuField
        items={visibleDanmaku}
        subtitle={protectSubtitle ? subtitleBounds : null}
        position={getPlayhead}
        playing={playing}
        enabled={danmakuOn}
        opacity={danmakuOpacity}
        size={danmakuSize}
        speed={danmakuSpeed}
        area={danmakuArea}
        mergeSame={danmakuMergeSame}
        playbackRate={speed}
      />
      {/* 字幕压在画面下缘、控制条之上；关掉字幕就整块不渲染。 */}
      {cue ? (
        <div className={`watch-subtitle pointer-events-none absolute inset-x-0 flex justify-center px-4 ${danmakuOn && preferDanmaku ? 'z-[9]' : 'z-[15]'}`}>
          <span ref={subtitleRef}
            className="max-w-[86%] rounded-[3px] bg-black/55 px-2 py-0.5 text-center leading-[1.45] text-white"
          >
            {cue.text}
          </span>
        </div>
      ) : null}
      {cinema ? (
        <div className="watch-cinema-heading pointer-events-none absolute inset-x-0 top-0 z-30 flex items-start justify-between gap-2 bg-gradient-to-b from-black/65 to-transparent px-4 pb-8 pt-3 text-white">
          <div className="min-w-0 max-w-[72%]">
            <div className="truncate text-[14px] text-white/90" title={track.title}>
              {track.title}
            </div>
            {data.pages.length > 1 ? (
              <div className="mt-0.5 flex items-baseline gap-2 text-[12px] text-white/55">
                <span className="num shrink-0 text-white/80">P{currentPage}</span>
                <span className="truncate">{pageTitle || `第 ${currentPage} P`}</span>
              </div>
            ) : null}
          </div>
          {!osFullscreen ? (
            <button
              type="button"
              onClick={() => setStageMode(false, false)}
              className="watch-cinema-exit flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[12px]"
            >
              <Icon name="close" size={15} />
              退出网页全屏
            </button>
          ) : null}
        </div>
      ) : null}
      {error && !recovering && !forceEnded ? (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-black/70 px-4 pb-[58px] pt-2 text-center text-[13px] text-white sm:gap-2 sm:px-6 sm:pb-[68px]">
          <span>{error}</span>
          <div className="mt-0.5 flex gap-2 sm:mt-1">
            <button type="button" onClick={() => recover(data.on_backup)}
              className="t press rounded-full border border-white/30 px-3 py-1 text-[12px] hover:border-white/70">
              从这里重试
            </button>
            {data.has_backup && (
              <button type="button" onClick={() => recover(!data.on_backup)}
                className="t press rounded-full border border-white/30 px-3 py-1 text-[12px] hover:border-white/70">
                换线路
              </button>
            )}
          </div>
          <button type="button" onClick={() => setStatsOn(true)} className="text-[12px] underline underline-offset-2">播放诊断</button>
        </div>
      ) : null}

      {/* 播完的结束卡：B 站先给「即将播放」，三连与重播退到下一层。 */}
      {ended && (!error || forceEnded) ? (
        <MemoWatchEndOverlay
          nextUp={nextUp}
          nextTitle={nextTitle}
          autoplay={autoplay}
          onAutoplayChange={setAutoplay}
          countdown={countdown}
          onHoverChange={handleCountdownHover}
          onCancelCountdown={handleCancelCountdown}
          onAdvance={advance}
          onReplay={handleReplay}
          topPeak={topPeak}
          onReplayPeak={handleReplayPeak}
          liked={liked}
          coins={coins}
          faved={faved}
          onLike={handleEndLike}
          onCoin={handleEndCoin}
          onFav={handleEndFav}
        />
      ) : null}

      {sleep ? (
        <div role="status" className="absolute right-3 top-3 z-30 flex items-center gap-2 rounded-[4px] bg-black/80 px-2.5 py-1 text-[12px] text-white">
          <Icon name="moon" size={13} className="text-[var(--accent)]" />
          <span className="num">
            {sleep.kind === 'minutes' && sleepRemaining !== null
              ? `${formatSleepRemaining(sleepRemaining * 1000)} 后暂停`
              : '播完当前视频后暂停'}
          </span>
          <button
            type="button"
            onClick={() => void setSleepTimer(null)}
            className="t press text-white/70 hover:text-white"
          >
            取消
          </button>
        </div>
      ) : null}

      {resumeNotice !== null ? (
        <div role="status" className="absolute bottom-14 left-3 z-30 flex items-center gap-3 rounded-[4px] bg-black/80 px-3 py-1.5 text-[12px] text-white">
          <span className="num">已为你定位至上次观看位置 {formatTime(resumeNotice)}</span>
          <button
            type="button"
            onClick={() => {
              seekTo(0)
              setResumeNotice(null)
            }}
            className="t press shrink-0 text-[var(--accent)] hover:underline"
          >
            撤销
          </button>
        </div>
      ) : null}

      {shotMenu ? (
        <div
          ref={shotMenuRef}
          data-shot-menu
          role="menu"
          aria-label="画面菜单"
          tabIndex={-1}
          onKeyDown={(event) => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
            const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(MENU_ITEM_SELECTOR)]
            if (items.length === 0) return
            const index = items.indexOf(document.activeElement as HTMLButtonElement)
            event.preventDefault()
            event.stopPropagation()
            const next = index < 0 ? 0 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
            items[next]?.focus()
          }}
          className="absolute z-40 min-w-[164px] overflow-y-auto rounded-[6px] border border-white/15 bg-black/90 py-1 shadow-[0_8px_24px_rgba(0,0,0,0.45)] backdrop-blur"
          style={{ left: shotMenu.x, top: shotMenu.y, maxHeight: `calc(100% - ${shotMenu.y + 4}px)` }}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              closeShotMenu(true)
              togglePlay()
            }}
            className="t flex w-full items-center justify-between gap-6 px-3 py-1.5 text-left text-[12px] text-white/90 hover:bg-white/15"
          >
            播放 / 暂停
            <span className="text-[11px] text-white/60">{playKey}</span>
          </button>
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={loopOne}
            onClick={() => {
              closeShotMenu(true)
              setLoopOne(!loopOne)
            }}
            className="t flex w-full items-center justify-between gap-6 px-3 py-1.5 text-left text-[12px] text-white/90 hover:bg-white/15"
          >
            循环播放
            <span className="text-[11px] text-white/80">{loopOne ? '✓' : ''}</span>
          </button>
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={mirror}
            onClick={() => {
              closeShotMenu(true)
              setMirror(!mirror)
            }}
            className="t flex w-full items-center justify-between gap-6 px-3 py-1.5 text-left text-[12px] text-white/90 hover:bg-white/15"
          >
            镜像画面
            <span className="text-[11px] text-white/80">{mirror ? '✓' : ''}</span>
          </button>
          <div className="my-1 h-px bg-white/10" />
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={cinema && !osFullscreen}
            onClick={() => {
              closeShotMenu(true)
              toggleWebFullscreen()
            }}
            className="t flex w-full items-center justify-between gap-6 px-3 py-1.5 text-left text-[12px] text-white/90 hover:bg-white/15"
          >
            网页全屏
            <span className="text-[11px] text-white/75">
              {cinema && !osFullscreen ? '✓ ' : ''}
              {bindingLabel(shortcutBindings.webFullscreen, isMacOS)}
            </span>
          </button>
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={cinema && osFullscreen}
            onClick={() => {
              closeShotMenu(true)
              const full = cinema && osFullscreen
              setStageMode(!full, !full)
            }}
            className="t flex w-full items-center justify-between gap-6 px-3 py-1.5 text-left text-[12px] text-white/90 hover:bg-white/15"
          >
            全屏
            <span className="text-[11px] text-white/75">
              {cinema && osFullscreen ? '✓ ' : ''}
              {bindingLabel(shortcutBindings.fullscreen, isMacOS)}
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={captureShot}
            className="t flex w-full items-center justify-between gap-6 px-3 py-1.5 text-left text-[12px] text-white/90 hover:bg-white/15"
          >
            视频截图
            <span className="text-[11px] text-white/60" />
          </button>
          <button type="button" role="menuitem" onClick={captureHighlight} className="t flex w-full px-3 py-1.5 text-left text-[12px] text-white/90 hover:bg-white/15">
            收藏名场面
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={copyWatchLink}
            className="t flex w-full items-center px-3 py-1.5 text-left text-[12px] text-white/90 hover:bg-white/15"
          >
            复制视频网址
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={copyAirdropLink}
            className="t flex w-full items-center px-3 py-1.5 text-left text-[12px] text-white/90 hover:bg-white/15"
          >
            {cultureEnabled ? '复制空降链接' : '复制带时间链接'}
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={copyCurrentTime}
            className="t flex w-full items-center px-3 py-1.5 text-left text-[12px] text-white/90 hover:bg-white/15"
          >
            复制当前时间
          </button>
          <div className="my-1 h-px bg-white/10" />
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={statsOn}
            onClick={() => {
              closeShotMenu(true)
              setStatsOn(!statsOn)
            }}
            className="t flex w-full items-center justify-between gap-6 px-3 py-1.5 text-left text-[12px] text-white/90 hover:bg-white/15"
          >
            播放诊断
            <span className="text-[11px] text-white/80">{statsOn ? '✓' : ''}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              closeShotMenu(true)
              setHelpOpen(true)
            }}
            className="t flex w-full items-center justify-between gap-6 border-t border-white/10 px-3 py-1.5 text-left text-[12px] text-white/90 hover:bg-white/15"
          >
            快捷键
            <span className="text-[11px] text-white/60">右键</span>
          </button>
        </div>
      ) : null}
      {(!ended || statsOn) && (
        <MemoPlaybackDiagnostics videoRef={videoRef} source={data.manifest_url} open={statsOn}
          playing={playing} onOpen={openDiagnostics}
          quality={`${qualityAuto ? '自动画质' : activeQualityLabel ?? '手动画质'} · ${data.on_backup ? '备用线路' : '主线路'}`}
          buffering={buffering} waitingForAudio={audioLoading} localAudio={!!localAudio} loading={!ready}
          firstFrameMs={firstFrameMs} seekMs={seekMs}
          recovering={recovering} error={error} canSwitch={data.has_backup} lowerQuality={lowerQuality?.label}
          onSwitch={handleDiagSwitch} onLower={handleDiagLower} onReload={handleDiagReload}
          onClose={closeDiagnostics} />
      )}
      <Modal
        open={helpOpen}
        title="播放器快捷键"
        description={null}
        onClose={() => setHelpOpen(false)}
        width="max-w-[420px]"
      >
        <dl className="text-[13px]">{shortcutRows}</dl>
      </Modal>
      <SubtitleSearchModal
        open={subSearchOpen}
        cues={subCues}
        failed={subLoadFailed}
        onRetry={() => void loadSubCues(subTrack).catch(() => {})}
        query={subQuery}
        now={now}
        onQuery={setSubQuery}
        onSeek={(at) => void seekTo(at / duration)}
        onClose={() => setSubSearchOpen(false)}
      />

      <div
        data-watch-overlay
        data-visible={controlsVisible}
        className="watch-overlay absolute inset-x-0 bottom-0 z-20 text-white"
        onMouseEnter={() => setOverControls(true)}
        onMouseLeave={() => setOverControls(false)}
      >

        {/* 热度条和进度条各占一层：热度在上、进度条在下，热度不能溢出进度条自己的盒，
            WebKit 不会把命中区给溢出的绝对定位子元素。 */}
        <div ref={timeline.timelineRef} className="watch-timeline relative">
          <MemoDanmakuBeats
            items={visibleDanmaku}
            startMs={timeline.start}
            durationMs={timeline.span}
            enabled={danmakuOn}
            resetKey={data.current_page}
            onSeek={jumpToDanmaku}
          />
        <div
          role="slider"
          aria-label="播放进度"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={sliderPercent(shownTime, duration)}
          title={duration >= 90_000 ? '滚轮缩放进度条，左右键逐秒定位' : undefined}
          aria-valuetext={`${formatTime(shownTime)} / ${formatTime(duration)}`}
          data-scrubbing={scrub !== null}
          tabIndex={0}
          // B 站可以按住进度条拖：拖的时候填充、时间、预览图跟着指针走，
          // 松手才真的落位。只做点击的话，拖到一半松手会跳到松手那一点，
          // 中间完全没有反馈。
          onPointerDown={(event) => {
            // 辅助功能直接 press 进度条时事件没有坐标，clientX 会是 0；
            // 那不是「拖到最左边」，交给方向键处理。
            if (event.button !== 0 || event.clientX <= 0 || !duration) return
            const box = event.currentTarget.getBoundingClientRect()
            // 指针在事件之间被松开时 capture 会抛，抓不住也不影响后续按坐标算比例。
            try {
              event.currentTarget.setPointerCapture(event.pointerId)
            } catch {
              /* 不影响拖动 */
            }
            scrubOrigin.current = event.clientX
            dragged.current = false
            const ratio = pointerRatio(event.clientX, box, false)
            setScrub(timeline.timeAt(ratio) / duration)
            setTimelineHovered(true)
            setHoverAt(ratio)
            askShots()
          }}
          onPointerUp={(event) => {
            if (event.button !== 0 || scrub === null) return
            const box = event.currentTarget.getBoundingClientRect()
            const ratio = pointerRatio(event.clientX, box, true)
            setScrub(null)
            seekTo(timeline.timeAt(ratio) / duration)
            const inside = event.clientX >= box.left && event.clientX <= box.right &&
              event.clientY >= box.top && event.clientY <= box.bottom
            setHoverAt(inside ? ratio : null)
          }}
          onPointerCancel={() => {
            setScrub(null)
            setHoverAt(null)
          }}
          onLostPointerCapture={() => {
            if (scrub !== null) {
              setScrub(null)
              setHoverAt(null)
            }
          }}
          onKeyDown={(event) => {
            if (!duration) return
            const step = event.shiftKey ? 30_000 : 5_000
            const fineStep = duration >= 90_000 && !event.shiftKey ? 1000 : step
            const at = pendingSeek.current ? lastSeek.current ?? now : localPlayhead()
            const keys: Record<string, number | undefined> = {
              Home: 0,
              // 正好落在 duration 上会被解码器当成越界忽略，留 1.5 秒。
              End: Math.max(0, 1 - 1500 / duration),
              ArrowLeft: (at - fineStep) / duration,
              ArrowDown: (at - step) / duration,
              ArrowRight: (at + fineStep) / duration,
              ArrowUp: (at + step) / duration,
            }
            const target = keys[event.key]
            if (target === undefined) return
            event.preventDefault()
            if (timeline.zoomed && (target * duration < timeline.start || target * duration > timeline.end)) timeline.reset()
            if (event.key.startsWith('Arrow')) announceStep(Math.round(target * duration - at))
            seekTo(target)
          }}
          onMouseEnter={() => {
            setTimelineHovered(true)
            askShots()
          }}
          onPointerMove={(event) => {
            if (!duration) return
            const box = event.currentTarget.getBoundingClientRect()
            const ratio = pointerRatio(event.clientX, box, scrub !== null)
            if (!timelineHovered) setTimelineHovered(true)
            setHoverAt(ratio)
            setScrub(current => current === null ? null : timeline.timeAt(ratio) / duration)
          }}
          onMouseLeave={() => { if (scrub === null) setHoverAt(null) }}
          className="bili-progress watch-seek absolute inset-x-0 bottom-0 cursor-pointer touch-none"
        >
          {hoverAt !== null && (
            <span
              className="watch-seek-preview-wrap"
              data-has-peak={hoverPeak ? 'true' : undefined}
              style={{ left: `clamp(var(--preview-half), ${hoverAt * 100}%, calc(100% - var(--preview-half)))` }}
            >
              <MemoWatchSeekPreview
                key={previewTile?.image ?? ''}
                ratio={hoverAt}
                time={previewTime}
                heat={previewHeat}
                chapter={previewChapter}
                tile={previewTile}
                sheet={shots}
              />
              {hoverPeak && (
                <span data-watch-seek-peak-badge aria-hidden="true" className="watch-seek-peak-badge">
                  <span className="watch-seek-peak-pill">{hoverPeak.label}</span>
                  {hoverPeak.sample !== hoverPeak.label && (
                    <span className="truncate">{hoverPeak.sample}</span>
                  )}
                </span>
              )}
            </span>
          )}
          <span className="watch-seek-rail">
            <span className="watch-seek-fill" style={{ width: `${shownPercent}%` }} />
          </span>
          {peakMarkers}
          {chapterMarkers}
          <span className="watch-seek-thumb" style={{ left: `${shownPercent}%` }} />
        </div>
        </div>

        <div data-watch-controls className="flex items-center gap-0.5 sm:gap-1">
          <MediaButton primary icon={playing ? 'pause' : 'play'} label={playing ? '暂停' : '播放'}
            title={playing ? `暂停（${playKey}）` : `播放（${playKey}）`} onClick={togglePlay} />
          {nextUp && <MediaButton icon="next" label={nextUp.page ? '下一 P' : '下一个视频'} title={nextUp.title}
            className="media-watch-next" onClick={onNext} />}
          <VolumeControl compact onEffectsOpenChange={setVolumeEffectsOpen} />
          <span data-watch-time className="num shrink-0 whitespace-nowrap text-[12px] text-white/90">
            {formatTime(shownTime)}
            <span className="text-white/70"> / {formatTime(duration)}</span>
          </span>

          {timeline.zoomed && (
            <button type="button" aria-label="恢复全片时间轴" title="恢复全片时间轴"
              onClick={timeline.reset} className="num shrink-0 rounded px-1 text-[11px] text-white/85 hover:bg-white/15">
              <span className="hidden sm:inline">{formatTime(timeline.start)}–{formatTime(timeline.end)} · </span>全片
            </button>
          )}
          <div className="watch-chapter-space min-w-0 flex-1">
            {shownChapter && <span title={shownChapter}>{shownChapter}</span>}
          </div>

          {cinema ? (
            <div className="watch-cinema-discussion flex items-center gap-2">
              {danmakuTools}
              <MemoDanmakuComposer
                tone="dark"
                signedIn={signedIn}
                onLogin={openAuthModal}
                value={draft}
                onChange={setDraft}
                onSend={handleSendDanmaku}
                sending={sending}
                inputClass="flex-1 lg:w-[150px] lg:flex-none"
                inputRef={draftInputRef}
              />
            </div>
          ) : null}

          {/* 字幕。没有字幕轨的条目不出现这颗按钮——B 站也是这样。 */}
          {subtitleTracks.length > 0 ? (
            <div className="relative shrink-0" data-watch-menu>
              <button
                type="button"
                onClick={(event) => toggleMenu('subtitles', event.currentTarget)}
                aria-haspopup="dialog"
                aria-expanded={menu === 'subtitles'}
                aria-label="字幕"
                title="字幕"
                className={`flex h-7 shrink-0 items-center justify-center rounded-[4px] px-1.5 text-[11px] font-medium tracking-wide ${
                  subTrack ? 'text-[var(--accent)]' : 'text-white/85 hover:bg-white/15'
                }`}
              >
                CC
              </button>
              {menu === 'subtitles' ? (
                <div
                  role="dialog"
                  aria-label="字幕"
                  tabIndex={-1}
                  className="absolute bottom-9 right-0 z-30 flex max-h-[260px] w-[168px] flex-col overflow-y-auto rounded-[6px] border border-white/15 bg-black/90 py-1 backdrop-blur"
                >
                  <button
                    type="button"
                    aria-pressed={subTrack === null}
                    onClick={() => {
                      selectSubTrack(null)
                      finishMenuSelection()
                    }}
                    className={`t press px-3 py-1 text-left text-[12px] ${
                      subTrack === null ? 'text-[var(--accent)]' : 'text-white/85 hover:bg-white/10'
                    }`}
                  >
                    关闭字幕
                  </button>
                  {subtitleTracks.map((t) => (
                    <button
                      key={t.lan}
                      type="button"
                      aria-pressed={subTrack === t.lan}
                      onClick={() => {
                        selectSubTrack(t.lan)
                        finishMenuSelection()
                      }}
                      className={`t press px-3 py-1 text-left text-[12px] ${
                        subTrack === t.lan ? 'text-[var(--accent)]' : 'text-white/85 hover:bg-white/10'
                      }`}
                    >
                      {t.label || t.lan}
                    </button>
                  ))}
                  <div className="my-1 border-t border-white/10" />
                  <button
                    type="button"
                    onClick={() => {
                      finishMenuSelection()
                      openSubtitleSearch()
                    }}
                    className={SUBTITLE_TOOL_ITEM}
                  >
                    搜索字幕
                  </button>
                  <button type="button" onClick={() => void exportSubtitles('srt')} className={SUBTITLE_TOOL_ITEM}>
                    导出 SRT{matchedCues ? `（匹配 ${matchedCues.length} 条）` : ''}
                  </button>
                  {primaryTrack && translations.length > 0 && (
                    <details>
                      <summary className={`${SUBTITLE_TOOL_ITEM} cursor-pointer`}>
                        导出双语 SRT{matchedCues ? `（匹配 ${matchedCues.length} 条）` : ''}
                      </summary>
                      {translations.map((other) => (
                        <button key={other.lan} type="button"
                          onClick={() => void exportBilingual(primaryTrack, other)}
                          className={`${SUBTITLE_TOOL_ITEM} block w-full pl-5`}>
                          {primaryTrack.label || primaryTrack.lan} + {other.label || other.lan}
                        </button>
                      ))}
                    </details>
                  )}
                  <button type="button" onClick={() => void exportSubtitles('txt')} className={SUBTITLE_TOOL_ITEM}>
                    导出文本{matchedCues ? `（匹配 ${matchedCues.length} 条）` : ''}
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* 普通布局另有目录入口（窄窗在播放器下方，宽窗在右栏），这里只留给影院/全屏。 */}
          {data.pages.length > 1 && cinema ? (
            <div className="relative flex shrink-0" data-watch-menu>
              <button
                type="button"
                onClick={(event) => toggleMenu('pages', event.currentTarget)}
                aria-haspopup="dialog"
                aria-expanded={menu === 'pages'}
                aria-label="选集"
                title="选集"
                className="t press flex h-7 items-center gap-1 rounded-[4px] px-1 text-[12px] hover:bg-white/15 sm:px-2"
              >
                <span className="hidden sm:inline">选集</span>
                <span className="num text-[11px] text-white/55">P{currentPage}</span>
              </button>
              {menu === 'pages' ? (
                <div
                  role="dialog"
                  aria-label="选集"
                  tabIndex={-1}
                  className="fixed inset-x-3 bottom-20 z-40 flex max-h-[60vh] w-auto flex-col overflow-y-auto rounded-[6px] border border-white/15 bg-black/90 py-1 backdrop-blur md:absolute md:inset-auto md:bottom-8 md:right-0 md:z-30 md:max-h-[320px] md:w-[280px]"
                >
                  <div className="sticky top-0 z-10 flex items-center justify-between border-b border-white/10 bg-black/90 px-3 py-2 md:hidden">
                    <span className="text-[12px] text-white/60">选集</span>
                    <button
                      type="button"
                      onClick={finishMenuSelection}
                      className="text-[12px] text-white/80 hover:text-white"
                    >
                      关闭
                    </button>
                  </div>
                  {data.pages.map((page) => {
                    const on = page.no === currentPage
                    return (
                      <button
                        key={page.cid}
                        type="button"
                        aria-pressed={on}
                        onClick={() => {
                          onPage(page.no)
                          finishMenuSelection()
                        }}
                        className={`t flex w-full items-baseline gap-2 px-3 py-1.5 text-left text-[12px] ${
                          on
                            ? 'bg-white/10 text-[var(--accent)]'
                            : 'text-white/85 hover:bg-white/10'
                        }`}
                      >
                        <span className="num shrink-0">P{page.no}</span>
                        <span className="min-w-0 flex-1 truncate">
                          {page.title || `第 ${page.no} P`}
                        </span>
                        {page.duration_ms ? (
                          <span className="num shrink-0 text-[11px] text-white/45">
                            {formatTime(page.duration_ms)}
                          </span>
                        ) : null}
                      </button>
                    )
                  })}
                </div>
              ) : null}
            </div>
          ) : null}

          {data.qualities.length > 0 ? (
            <div className="watch-secondary-control relative shrink-0" data-watch-menu>
              <button
                type="button"
                onClick={(event) => toggleMenu('quality', event.currentTarget)}
                title="画质"
                aria-haspopup="dialog"
                aria-expanded={menu === 'quality'}
                className="t press flex h-7 items-center rounded-[4px] px-2 text-[12px] hover:bg-white/15"
              >
                {qualityAuto ? '自动' : (activeQualityLabel ?? '画质')}
              </button>
              {menu === 'quality' ? (
                <div
                  role="dialog"
                  aria-label="画质"
                  tabIndex={-1}
                  className="absolute bottom-8 right-0 z-30 flex max-h-[220px] w-[104px] flex-col overflow-y-auto rounded-[6px] border border-white/15 bg-black/90 py-1 backdrop-blur"
                >
                  <button
                    type="button"
                    aria-pressed={qualityAuto}
                    onClick={() => {
                      pickAutoQuality()
                      finishMenuSelection()
                    }}
                    className={`t press px-2 py-1 text-left text-[12px] ${
                      qualityAuto ? 'text-[var(--accent)]' : 'text-white/85 hover:bg-white/10'
                    }`}
                  >
                    自动
                  </button>
                  {data.qualities.map((q) => (
                    <button
                      key={`${q.id}-${q.height}`}
                      type="button"
                      aria-pressed={!qualityAuto && activeId === q.id}
                      onClick={() => {
                        pickQuality(q)
                        finishMenuSelection()
                      }}
                      className={`t press px-2 py-1 text-left text-[12px] ${
                        !qualityAuto && activeId === q.id
                          ? 'text-[var(--accent)]'
                          : 'text-white/85 hover:bg-white/10'
                      }`}
                    >
                      {q.label}
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          ) : null}

          <div className="watch-secondary-control relative shrink-0" data-watch-menu>
            <button
              type="button"
              onClick={(event) => toggleMenu('sleep', event.currentTarget)}
              aria-haspopup="dialog"
              aria-expanded={menu === 'sleep'}
              aria-label="睡眠定时"
              title="睡眠定时"
              className={`t press flex h-7 items-center gap-1 rounded-[4px] px-1.5 ${
                sleep ? 'text-[var(--accent)]' : menu === 'sleep' ? 'text-white' : 'text-white/85 hover:bg-white/15'
              }`}
            >
              <Icon name="moon" size={16} />
              {sleep?.kind === 'minutes' && sleepRemaining !== null ? (
                <span className="num text-[11px]">{formatSleepRemaining(sleepRemaining * 1000)}</span>
              ) : null}
            </button>
            {menu === 'sleep' ? (
              <div
                role="dialog"
                aria-label="睡眠定时"
                tabIndex={-1}
                className="absolute bottom-8 right-0 z-30 w-[132px] rounded-[6px] border border-white/15 bg-black/90 py-1 text-white backdrop-blur"
              >
                <SleepTimerMenu dark onPick={finishMenuSelection} />
              </div>
            ) : null}
          </div>

          <div className="watch-secondary-control relative shrink-0" data-watch-menu>
            <button
              type="button"
              onClick={(event) => toggleMenu('speed', event.currentTarget)}
              aria-haspopup="dialog"
              aria-expanded={menu === 'speed'}
              title="播放倍速"
              aria-label={`播放倍速 ${speed}x`}
              className={`t press num flex h-7 items-center rounded-[4px] px-2 text-[12px] ${
                menu === 'speed' || speed !== 1 ? 'text-[var(--accent)]' : 'hover:bg-white/15'
              }`}
            >
              {speed}x
            </button>
            {menu === 'speed' ? (
              <div
                role="dialog"
                aria-label="播放倍速"
                tabIndex={-1}
                className="absolute bottom-8 right-0 z-30 flex w-[84px] flex-col rounded-[6px] border border-white/15 bg-black/90 py-1 text-white backdrop-blur"
              >
                {PLAYBACK_SPEEDS.map((rate) => (
                  <button
                    key={rate}
                    type="button"
                    aria-pressed={rate === speed}
                    onClick={() => {
                      void setSpeed(rate)
                      finishMenuSelection()
                    }}
                    className={`t press px-3 py-1 text-left text-[12px] ${
                      rate === speed
                        ? 'text-[var(--accent)]'
                        : 'text-white/85 hover:bg-white/10'
                    }`}
                  >
                    {rate}x
                  </button>
                ))}
              </div>
            ) : null}
          </div>

          <div className="relative shrink-0" data-watch-menu>
            <MediaButton icon="gear" label="播放设置" aria-haspopup="dialog" aria-expanded={menu === 'settings'}
              onClick={(event) => toggleMenu('settings', event.currentTarget)} />
            {menu === 'settings' && (
              <div
                role="dialog"
                aria-label="播放设置"
                tabIndex={-1}
                className="watch-settings absolute bottom-9 right-0 z-30 w-[156px] overflow-y-auto rounded-md border py-1 text-[13px]"
              >
                <button type="button" onClick={() => { finishMenuSelection(); captureShot() }}>
                  <Icon name="camera" size={16} />截图
                </button>
                {pipSupported && <button type="button" aria-pressed={pip}
                  onClick={() => { finishMenuSelection(); togglePip() }}>
                  <Icon name="pip" size={16} />{pip ? '退出画中画' : '画中画'}
                </button>}
                <button type="button" aria-pressed={loopOne} onClick={() => setLoopOne(!loopOne)}>
                  <Icon name="repeatOne" size={16} />单集循环{loopOne && <Icon name="check" size={14} />}
                </button>
                <div className="watch-compact-settings mt-1 border-t border-white/15 pt-1">
                  {data.qualities.length > 0 && (
                    <details className="watch-compact-group">
                      <summary className="watch-compact-summary">
                        <span>画质</span>
                        <span className="text-white/60">
                          {qualityAuto ? '自动' : (activeQualityLabel ?? '画质')}
                        </span>
                      </summary>
                      <div className="flex flex-wrap gap-1 px-2.5 pb-1.5 pt-0.5">
                        <button
                          type="button"
                          aria-pressed={qualityAuto}
                          onClick={() => {
                            pickAutoQuality()
                            finishMenuSelection()
                          }}
                          className="watch-compact-chip"
                        >
                          自动
                        </button>
                        {data.qualities.map((q) => (
                          <button
                            key={`compact-${q.id}-${q.height}`}
                            type="button"
                            aria-pressed={!qualityAuto && activeId === q.id}
                            onClick={() => {
                              pickQuality(q)
                              finishMenuSelection()
                            }}
                            className="watch-compact-chip"
                          >
                            {q.label}
                          </button>
                        ))}
                      </div>
                    </details>
                  )}
                  <details className="watch-compact-group">
                    <summary className="watch-compact-summary">
                      <span>倍速</span>
                      <span className="num text-white/60">{speed}x</span>
                    </summary>
                    <div className="flex flex-wrap gap-1 px-2.5 pb-1.5 pt-0.5">
                      {PLAYBACK_SPEEDS.map((rate) => (
                        <button
                          key={`compact-speed-${rate}`}
                          type="button"
                          aria-pressed={rate === speed}
                          onClick={() => {
                            void setSpeed(rate)
                            finishMenuSelection()
                          }}
                          className="watch-compact-chip num"
                        >
                          {rate}x
                        </button>
                      ))}
                    </div>
                  </details>
                  <details className="watch-compact-group">
                    <summary className="watch-compact-summary">
                      <span>睡眠定时</span>
                      <span className="num text-white/60">
                        {sleep?.kind === 'minutes' && sleepRemaining !== null
                          ? formatSleepRemaining(sleepRemaining * 1000)
                          : sleep?.kind === 'end_of_track'
                            ? '播完当前'
                            : '关'}
                      </span>
                    </summary>
                    <div className="pb-1">
                      <SleepTimerMenu dark onPick={finishMenuSelection} />
                    </div>
                  </details>
                </div>
                <div className="mt-1 border-t border-white/15 pt-1"><AudioEffectOptions /></div>
              </div>
            )}
          </div>
          {/* B 站播放器在这两个位置摆的是「网页全屏」和「全屏」。
              桌面端也保留这个层次：前者只铺满窗口，后者再进系统全屏。 */}
          <button
            type="button"
            onClick={toggleWebFullscreen}
            aria-label={cinema && !osFullscreen ? '退出网页全屏' : '网页全屏'}
            title={`网页全屏（${bindingLabel(shortcutBindings.webFullscreen, isMacOS)}）`}
            className={`hidden h-[22px] w-9 shrink-0 items-center justify-center rounded-[4px] md:flex ${
              cinema && !osFullscreen ? 'text-[var(--accent)]' : 'hover:bg-white/15'
            }`}
          >
            <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden>
              <rect x="2.8" y="4.7" width="18.4" height="14.6" rx="1.8" />
              <path d="M3.8 8.5h16.4" />
            </svg>
          </button>
          <button
            type="button"
            onClick={() => (osFullscreen ? setStageMode(false, false) : setStageMode(true, true))}
            aria-label={osFullscreen ? '退出全屏' : '全屏'}
            title={`全屏（${bindingLabel(shortcutBindings.fullscreen, isMacOS)}）`}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[4px] hover:bg-white/15"
          >
            <Icon name={osFullscreen ? 'close' : 'fullscreen'} size={22} />
          </button>
        </div>
      </div>
    </div>
    {!cinema ? (
      <div data-watch-danmaku-toolbar className="watch-dm-toolbar">
        {danmakuTools}
        {online !== null && online > 0 ? (
          <span className="watch-online num flex shrink-0 items-center gap-1 text-[12px] text-[var(--text-3)]">
            <Icon name="user" size={13} />
            {formatCount(online)} 人在看
          </span>
        ) : null}
        <div className="watch-composer flex min-w-0 flex-1 items-center gap-1">
          <MemoDanmakuComposer
            tone="light"
            signedIn={signedIn}
            onLogin={openAuthModal}
            value={draft}
            onChange={setDraft}
            onSend={handleSendDanmaku}
            sending={sending}
            inputClass="flex-1"
            inputRef={draftInputRef}
            quickTrigger={
              signedIn && cultureEnabled ? (
                <button
                  type="button"
                  data-quick-danmaku-trigger
                  aria-label="快捷弹幕"
                  title="快捷弹幕"
                  aria-haspopup="dialog"
                  aria-expanded={quickAnchor !== null}
                  onClick={toggleQuickDanmaku}
                  className="t press watch-quick-dm-trigger"
                >
                  <Icon name="battery" size={15} />
                </button>
              ) : undefined
            }
          />
        </div>
      </div>
    ) : null}
    {!cinema && signedIn && cultureEnabled ? (
      <AnchoredPanel anchor={quickAnchor} onClose={() => setQuickAnchor(null)} label="快捷弹幕" width={248}>
        <div data-quick-danmaku-panel className="watch-quick-dm-panel">
          <div className="watch-quick-dm-head">
            <span>快捷弹幕</span>
            <span className="text-[11px] text-[var(--text-3)]">填入后回车发送</span>
          </div>
          {quickHotWords.length > 0 ? (
            <div className="watch-quick-dm-group">
              <div className="watch-quick-dm-label">当前热词 +1</div>
              <div className="watch-quick-dm-list">
                {quickHotWords.map((entry) => (
                  <button
                    key={entry.word}
                    type="button"
                    data-quick-danmaku-chip
                    onClick={() => pickQuickPhrase(entry.word)}
                    className="t press watch-quick-dm-chip watch-quick-dm-chip-hot"
                  >
                    <span className="truncate">{entry.word}</span>
                    <span className="num text-[11px]">+1</span>
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          <div className="watch-quick-dm-group">
            <div className="watch-quick-dm-label">常用短句</div>
            <div className="watch-quick-dm-list">
              {QUICK_DANMAKU_PHRASES.map((phrase) => (
                <button
                  key={phrase}
                  type="button"
                  data-quick-danmaku-chip
                  onClick={() => pickQuickPhrase(phrase)}
                  className="t press watch-quick-dm-chip"
                >
                  {phrase}
                </button>
              ))}
            </div>
          </div>
          <div className="watch-quick-dm-group">
            <button
              type="button"
              data-quick-danmaku-chip
              onClick={() => pickQuickPhrase(formatAirdropArrival(quickAtMs))}
              className="t press watch-quick-dm-airdrop num"
            >
              {formatAirdropArrival(quickAtMs)}
            </button>
          </div>
        </div>
      </AnchoredPanel>
    ) : null}
    </>
  )
}
