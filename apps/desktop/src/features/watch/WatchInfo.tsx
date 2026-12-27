import { useShortcutLabel } from '../settings/shortcutSettings'
import { TimeMark } from '../../shared/ui/TimeMark'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useAppStore } from '../../app/appStore'
import * as ipc from '../../shared/lib/ipc'
import type { Track, WatchView as WatchData } from '../../shared/lib/contract'
import { formatCount, formatDate, formatTime } from '../../shared/lib/format'
import { readPlayhead } from '../../shared/lib/playhead'
import { copyText } from '../../shared/lib/clipboard'
import { reportActionError } from '../../shared/lib/actionError'
import { toastDone, toastFailure } from '../../app/notice'
import { useAuthStore } from '../auth/authStore'
import { useBiliCulture } from '../culture/biliPreferences'
import { useReactionStore } from '../reactions/reactionStore'
import { useDownloadsStore } from '../downloads/downloadsStore'
import { usePlayerStore } from '../player/playerStore'
import { useVideoNoteStore } from './videoNoteStore'
import { parseBookmarks } from './bookmarkNotes'
import { AnchoredPanel, type Anchor } from '../../shared/ui/AnchoredPanel'
import { Icon } from '../../shared/ui/Icon'
import { parseSources } from './sources'
import { SourceLinks } from './SourceLinks'

/** 简介展开状态按 BV 记住：从素材里的站内作品返回，简介仍是展开的。 */
const descOpenMemory = new Map<string, boolean>()
import { Modal } from '../../shared/ui/Modal'
import { BiliCoin, BiliStar, BiliThumb } from '../../shared/ui/BiliTri'
import { SharePanel } from './SharePanel'
import { SummaryCard } from './SummaryCard'
import { watchUrl } from './watchUrl'
import './watch-details.css'
import './watch-reactions.css'

const TRIPLE_START_MS = 180
const TRIPLE_CHARGE_MS = 550
const EMPTY_BOOKMARKS: ReturnType<typeof parseBookmarks> = []
const EMPTY_SOURCES: ReturnType<typeof parseSources> = []
const ACTION_BASE = 'bili-icon-btn t press inline-flex min-w-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[6px]'
const ACTION_ON = `${ACTION_BASE} text-[var(--accent)]`
const ACTION_OFF = `${ACTION_BASE} text-[var(--text-2)] hover:bg-[var(--ga0)] hover:text-[var(--text-1)]`

function ReactionGlyph({
  kind, holding, burst, children,
}: {
  kind: 'like' | 'coin' | 'favorite'
  holding: boolean
  burst: number
  children: React.ReactNode
}) {
  const iconRef = useRef<HTMLSpanElement | null>(null)
  useEffect(() => {
    if (!holding || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const pulse = iconRef.current?.animate(
      [{ transform: 'scale(1)' }, { transform: 'scale(.92)' }, { transform: 'scale(1.06)' }],
      { duration: TRIPLE_CHARGE_MS, easing: 'ease-in-out', fill: 'both' },
    )
    return () => pulse?.cancel()
  }, [holding])

  return (
    <span className={`bili-tri-glyph bili-tri-${kind}`}>
      {holding ? (
        <svg aria-hidden className="bili-tri-charge" viewBox="0 0 36 36">
          <circle cx="18" cy="18" r="16" pathLength="1" />
        </svg>
      ) : null}
      <span key={burst} ref={iconRef} className={burst ? 'bili-tri-celebrate' : 'inline-flex'}>
        {children}
      </span>
    </span>
  )
}

/** 简介里的链接单独成段；长 URL 可以断行，点开走系统浏览器。 */
/** `01:23` / `1:02:03` 转毫秒。B 站简介里的时间戳点一下就跳到那一刻。 */
function timestampMs(token: string): number | null {
  const parts = token.split(':').map(Number)
  if (parts.some((n) => Number.isNaN(n))) return null
  if (parts.length === 2) return ((parts[0] ?? 0) * 60 + (parts[1] ?? 0)) * 1000
  if (parts.length === 3) {
    return ((parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0)) * 1000
  }
  return null
}

function descriptionNodes(text: string, onSeek: (ms: number) => void): React.ReactNode[] {
  return text.split(/(https?:\/\/[^\s]+|\b(?:\d{1,2}:)?[0-5]?\d:[0-5]\d\b)/g).map((part, index) => {
    if (/^https?:\/\//.test(part)) {
      const url = part.replace(/[.,;:!?，。；、）…]+$/, '')
      return (
        <button
          key={index}
          type="button"
          onClick={() => void ipc.openExternal(url).catch((cause) => toastFailure('打开链接', cause))}
          className="t break-all text-left text-[var(--accent)] hover:underline"
        >
          {url}
        </button>
      )
    }
    const at = timestampMs(part)
    if (at === null) return part
    return (
      <button
        key={index}
        type="button"
        onClick={() => onSeek(at)}
        className="t text-[var(--accent)] hover:underline"
      >
        {part}
      </button>
    )
  })
}

export function WatchStats({
  track,
  data,
  currentPage,
  listenDisabled,
  onListen,
}: {
  track: Track
  data: WatchData
  currentPage: number
  listenDisabled: boolean
  onListen: () => void
}) {
  const page = data.pages.find((entry) => entry.no === currentPage)
  const partTitle = page?.title.trim()
  return (
    <div className="watch-head-stats">
      {data.pages.length > 1 && page ? (
        <span className="inline-flex max-w-full items-baseline gap-1.5">
          <span className="num shrink-0 rounded bg-[var(--accent-soft)] px-1.5 text-[var(--accent-strong-hover)]">P{page.no}</span>
          {partTitle && partTitle !== track.title.trim() && <span className="truncate" title={partTitle}>{partTitle}</span>}
        </span>
      ) : null}
      <span className="num"><Icon name="play" size={13} />{formatCount(data.stats.views)} 播放</span>
      <span className="num"><Icon name="danmaku" size={14} />{formatCount(data.stats.danmaku)} 弹幕</span>
      <button
        type="button"
        onClick={() =>
          document
            .getElementById('watch-comments')
            ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
        }
        className="num t hover:text-[var(--accent)]"
      >
        {formatCount(data.stats.replies)} 评论
      </button>
      {/* B 站这一行的尾巴是投稿日期，分区名跟在后面。 */}
      {data.pubdate > 0 ? <span className="num">{formatDate(data.pubdate)}</span> : null}
      {data.tname ? (
        <span className="rounded-[3px] bg-[var(--panel-raised)] px-1.5 leading-[18px] text-[var(--text-2)]">
          {data.tname}
        </span>
      ) : null}
      {/* B 站视频页在统计行尾巴挂着 BV 号，点一下就是分享链接。 */}
      <button
        type="button"
        title="复制 BV 号与链接"
        onClick={() => {
          void copyText(watchUrl(track.key, currentPage)).then((ok) => {
            if (ok) toastDone(`已复制 ${track.key}`)
            else toastFailure('复制链接', { class: 'internal', message: '剪贴板不可用' })
          })
        }}
        className="num rounded-[3px] px-1.5 leading-[18px] text-[var(--text-3)] hover:bg-[var(--panel-raised)] hover:text-[var(--accent)]"
      >
        {track.key}
      </button>
      <button type="button" className="watch-listen-button t disabled:opacity-50"
        disabled={listenDisabled} onClick={onListen}>
        <Icon name="headphones" size={14} /> 听视频
      </button>
    </div>
  )
}

export function WatchInfo({
  track,
  data,
  currentPage,
  likeDelta,
  favDelta,
  coinDelta,
  onLike,
  onFav,
  onCoin,
  onTriple,
  burst,
  onSeek,
  onSeekPage,
  ownerRow,
}: {
  track: Track
  data: WatchData
  currentPage: number
  /** 点赞与收藏的计数偏移由观看页统一持有，这里只负责显示。 */
  likeDelta: number
  favDelta: number
  coinDelta: number
  onLike: () => void
  onFav: () => void
  onCoin: (count: number, alsoLike: boolean) => void
  /** 长按点赞：B 站的一键三连。 */
  onTriple: () => void
  burst: number
  /** 简介里的时间戳跳转。 */
  onSeek: (ms: number) => void
  onSeekPage: (ms: number, page: number) => void
  /** 窄屏主栏的 UP 主行；宽屏只在右栏放名片。 */
  ownerRow?: React.ReactNode
}) {
  const favoriteKey = useShortcutLabel('favorite')
  const accountMid = useAuthStore((s) => (s.auth?.logged_in ? (s.auth.user?.mid ?? 0) : null))
  const cultureEnabled = useBiliCulture((s) => s.enabled)
  const liked = useReactionStore((st) => st.liked[track.key] ?? false)
  const faved = useReactionStore((st) => st.faved[track.key] ?? false)
  const coins = useReactionStore((st) => st.coins[track.key] ?? 0)
  const cid = useMemo(
    () => data.pages.find((page) => page.no === data.current_page)?.cid ?? data.pages[0]?.cid ?? 0,
    [data.pages, data.current_page],
  )
  const onSeekRef = useRef(onSeek)
  onSeekRef.current = onSeek
  const handleSeek = useCallback((ms: number) => onSeekRef.current(ms), [])

  const [saved, setSaved] = useState(false)
  /** 视频标签。公开接口，取不到就不显示这一行。 */
  const [tags, setTags] = useState<string[]>([])
  /** 简介默认收两行，长简介给一个展开。null 表示尚未测量。 */
  const [descOpen, setDescOpen] = useState(() => descOpenMemory.get(track.key) ?? false)
  const [descCanExpand, setDescCanExpand] = useState<boolean | null>(null)
  const descRef = useRef<HTMLParagraphElement | null>(null)
  const sources = useMemo(
    () => (data.desc ? parseSources(data.desc, data.key) : EMPTY_SOURCES),
    [data.desc, data.key],
  )
  const renderedDesc = useMemo(
    () => (data.desc ? descriptionNodes(data.desc, handleSeek) : null),
    [data.desc, handleSeek],
  )

  // 换了稿件才重置；从出处返回同一稿时沿用这次会话里记下的展开状态。
  useEffect(() => {
    setDescOpen(descOpenMemory.get(track.key) ?? false)
  }, [track.key])

  useLayoutEffect(() => {
    const el = descRef.current
    if (!el) return
    setDescCanExpand(null)
    let lastWidth = -1
    const measure = (): void => {
      const width = el.clientWidth
      if (width === 0 || width === lastWidth) return
      lastWidth = width
      if (!descOpen && el.scrollHeight > el.clientHeight + 1) {
        setDescCanExpand(true)
        return
      }
      // 展开时元素本身已是全文高度；仅在收起且浏览器未报溢出时退回克隆测量。
      let full = el.scrollHeight
      if (!descOpen) {
        const clone = el.cloneNode(true) as HTMLElement
        clone.classList.remove('line-clamp-2')
        clone.style.position = 'absolute'
        clone.style.visibility = 'hidden'
        clone.style.left = '-9999px'
        clone.style.top = '0'
        clone.style.width = `${width}px`
        clone.style.display = 'block'
        clone.style.webkitLineClamp = 'unset'
        document.body.appendChild(clone)
        full = clone.scrollHeight
        clone.remove()
      }
      const twoLines = (Number.parseFloat(getComputedStyle(el).lineHeight) || 20) * 2
      setDescCanExpand(full > twoLines + 1)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [data.desc, descOpen])
  /** 投币面板锚定到触发按钮。 */
  const [coinAt, setCoinAt] = useState<Anchor | null>(null)
  const [shareAt, setShareAt] = useState<Anchor | null>(null)
  const trackKeyRef = useRef(track.key)
  trackKeyRef.current = track.key
  const mountedRef = useRef(true)
  const watchLaterBusy = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])
  const [noteOpen, setNoteOpen] = useState(false)
  const [noteDraft, setNoteDraft] = useState('')
  const noteRef = useRef<HTMLTextAreaElement | null>(null)
  const downloadKey = currentPage > 1 ? `${track.key}_p${currentPage}` : track.key
  const downloadPending = useDownloadsStore((state) => state.pending.has(downloadKey))
  // 仅订阅状态字段，避免下载进度 tick 让整个信息区跟着重渲染。
  const downloadState = useDownloadsStore((state) =>
    state.items?.find((entry) => entry.key === downloadKey)?.state,
  )
  const enqueueDownload = useDownloadsStore((state) => state.enqueue)
  const downloading = downloadPending || downloadState === 'queued' || downloadState === 'running'
  const downloaded = downloadState === 'done'
  const [coinPick, setCoinPick] = useState(1)
  const [alsoLike, setAlsoLike] = useState(true)
  const [holding, setHolding] = useState(false)
  const holdTimer = useRef<number | null>(null)
  const skipPointerClick = useRef(false)
  /** 详情里的投币数是打开那一刻的快照，自己投出去的要自己加上。 */
  const setHeroQuery = useAppStore((state) => state.setHeroQuery)

  useEffect(() => {
    let cancelled = false
    watchLaterBusy.current = false
    setSaved(false)
    setCoinAt(null)
    setShareAt(null)
    void ipc
      .watchLaterList()
      .then((list) => {
        if (!cancelled) setSaved(list.some((t) => t.key === track.key))
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [track.key, accountMid])

  useEffect(() => {
    let cancelled = false
    setTags([])
    void ipc
      .videoTags(track.key)
      .then((list) => {
        if (!cancelled) setTags(list)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [track.key])

  useEffect(() => {
    setHolding(false)
    const cancel = (): void => {
      if (holdTimer.current === null) return
      window.clearTimeout(holdTimer.current)
      holdTimer.current = null
      skipPointerClick.current = true
      setHolding(false)
    }
    window.addEventListener('blur', cancel)
    return () => {
      window.removeEventListener('blur', cancel)
      if (holdTimer.current !== null) window.clearTimeout(holdTimer.current)
      holdTimer.current = null
      skipPointerClick.current = true
    }
  }, [track.key])

  useEffect(() => {
    if (!noteOpen) return
    const timer = window.setTimeout(() => noteRef.current?.focus(), 0)
    return () => window.clearTimeout(timer)
  }, [noteOpen])

  const closeCoin = (restoreFocus = false): void => {
    const trigger = coinAt?.trigger
    setCoinAt(null)
    if (restoreFocus && trigger?.isConnected) trigger.focus({ preventScroll: true })
  }

  const closeShare = (restoreFocus = false): void => {
    const trigger = shareAt?.trigger
    setShareAt(null)
    if (restoreFocus && trigger?.isConnected) trigger.focus({ preventScroll: true })
  }

  const openCoin = (event: React.MouseEvent<HTMLButtonElement>): void => {
    if (coinAt) {
      setCoinAt(null)
      return
    }
    if (coins >= 2) {
      toastDone('已经投过两枚', 'B 站上限 2 枚')
      return
    }
    const trigger = event.currentTarget
    const rect = trigger.getBoundingClientRect()
    setShareAt(null)
    setCoinAt({
      left: Math.max(8, Math.min(rect.left, window.innerWidth - 276)),
      top: rect.bottom + 8,
      anchorTop: rect.top,
      trigger,
    })
    setCoinPick(1)
    setAlsoLike(!liked)
  }

  const tapLike = (button: HTMLButtonElement): void => {
    onLike()
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    button.querySelector('.bili-tri-like')?.animate(
      [
        { transform: 'none' },
        { transform: 'translateY(-2px) scale(1.13) rotate(-5deg)', offset: 0.4 },
        { transform: 'none' },
      ],
      { id: 'watch-like-tap', duration: 260, easing: 'ease-out' },
    )
  }

  const startHold = (): void => {
    if (holdTimer.current !== null) {
      window.clearTimeout(holdTimer.current)
      holdTimer.current = null
    }
    skipPointerClick.current = false
    holdTimer.current = window.setTimeout(() => {
      setHolding(true)
      holdTimer.current = window.setTimeout(() => {
        holdTimer.current = null
        skipPointerClick.current = true
        setHolding(false)
        onTriple()
      }, TRIPLE_CHARGE_MS)
    }, TRIPLE_START_MS)
  }

  const endHold = (cancelled = false): void => {
    if (holdTimer.current === null) return
    window.clearTimeout(holdTimer.current)
    holdTimer.current = null
    skipPointerClick.current = cancelled
    setHolding(false)
  }

  const noteTimes = useMemo(
    () => (noteOpen ? parseBookmarks(noteDraft, null, data.pages.length, data.pages.length) : EMPTY_BOOKMARKS),
    [noteOpen, noteDraft, data.pages.length],
  )
  const openNote = (): void => {
    useVideoNoteStore.getState().load(track.key)
    setNoteDraft(useVideoNoteStore.getState().notes[track.key] ?? '')
    setNoteOpen(true)
  }
  const insertNoteTime = (): void => {
    const prefix = data.pages.length > 1 ? `P${currentPage} ` : ''
    const stamp = `${prefix}[${formatTime(readPlayhead())}] `
    const el = noteRef.current
    const start = el?.selectionStart ?? noteDraft.length
    const end = el?.selectionEnd ?? start
    const next = noteDraft.slice(0, start) + stamp + noteDraft.slice(end)
    setNoteDraft(next)
    window.requestAnimationFrame(() => {
      el?.focus()
      el?.setSelectionRange(start + stamp.length, start + stamp.length)
    })
  }
  const saveNote = (): void => {
    const store = useVideoNoteStore.getState()
    const previous = store.notes[track.key] ?? ''
    store.set(track.key, noteDraft)
    if (useVideoNoteStore.getState().save(track.key)) {
      setNoteOpen(false)
      toastDone(noteDraft.trim() ? '笔记已保存' : '笔记已清空')
    } else {
      store.set(track.key, previous)
      toastFailure('保存笔记', new Error('本地存储不可用'))
    }
  }
  const closeNote = (): void => {
    setNoteOpen(false)
  }

  /**
   * 操作项。B 站网页版的工具栏没有边框：图标 + 数字平铺一排，悬停才给一层浅底。
   * 做成胶囊会让这一行看起来像一排按钮，而 B 站把它当成视频信息的附注。
   */
  const action = (on: boolean): string => (on ? ACTION_ON : ACTION_OFF)

  return (
    <div className="watch-details">
      <div
        data-watch-actions
        className="watch-actions"
        style={{ '--hold-duration': `${TRIPLE_CHARGE_MS}ms` } as React.CSSProperties}
      >
        <button
          type="button"
          aria-pressed={liked}
          aria-label={liked ? '取消点赞' : '点赞'}
          aria-description="长按点赞或按住空格键、回车键可一键三连"
          onPointerDown={(event) => { if (event.button === 0) startHold() }}
          onPointerUp={() => endHold()}
          onPointerLeave={() => endHold(true)}
          onPointerCancel={() => endHold(true)}
          onBlur={() => endHold(true)}
          onKeyDown={(event) => {
            if (event.key !== ' ' && event.key !== 'Enter') return
            event.preventDefault()
            if (!event.repeat) startHold()
          }}
          onKeyUp={(event) => {
            if (event.key !== ' ' && event.key !== 'Enter') return
            event.preventDefault()
            if (holdTimer.current === null) return
            endHold()
            tapLike(event.currentTarget)
          }}
          onClick={(event) => {
            if (!skipPointerClick.current || event.detail === 0) tapLike(event.currentTarget)
          }}
          className={`${action(liked)} bili-tri-btn`}
          title={liked ? '取消点赞（长按一键三连）' : '点赞（长按一键三连）'}
        >
          <ReactionGlyph kind="like" holding={holding} burst={burst}>
            <BiliThumb size={26} filled={liked} />
          </ReactionGlyph>
          {formatCount(Math.max(0, data.stats.likes + likeDelta))}
        </button>
        <button
          type="button"
          aria-pressed={coins > 0}
          aria-label="投币"
          aria-haspopup="dialog"
          aria-expanded={coinAt !== null}
          onClick={openCoin}
          className={`${action(coins > 0)} bili-tri-btn`}
          title="投币"
        >
          <ReactionGlyph kind="coin" holding={holding} burst={burst}>
            <BiliCoin size={24} filled={coins > 0} />
          </ReactionGlyph>
          {formatCount(data.stats.coins + coinDelta)}
        </button>
        <button
          type="button"
          aria-pressed={faved}
          aria-label={faved ? '取消收藏' : '收藏'}
          onClick={onFav}
          className={`${action(faved)} bili-tri-btn`}
          title={`${faved ? '取消收藏' : '收藏'}（${favoriteKey}）`}
        >
          <ReactionGlyph kind="favorite" holding={holding} burst={burst}>
            <BiliStar size={24} filled={faved} />
          </ReactionGlyph>
          {formatCount(Math.max(0, data.stats.favorites + favDelta))}
        </button>
        <button
          type="button"
          title="分享"
          aria-label="分享"
          aria-haspopup="dialog"
          aria-expanded={shareAt !== null}
          onClick={(event) => {
            if (shareAt) {
              setShareAt(null)
              return
            }
            const trigger = event.currentTarget
            const rect = trigger.getBoundingClientRect()
            setCoinAt(null)
            setShareAt({
              left: Math.max(8, Math.min(rect.left, window.innerWidth - 536)),
              top: rect.bottom + 8,
              anchorTop: rect.top,
              trigger,
            })
          }}
          className={action(false)}
        >
          <Icon name="share" size={22} />
          {formatCount(data.stats.shares)}
        </button>
        <button type="button" aria-label="视频笔记" onClick={openNote} className={`${action(false)} watch-personal watch-tools-start`}>
          <Icon name="note" size={20} />
          笔记
        </button>
        <button
          type="button"
          aria-pressed={downloaded}
          onClick={() => {
            if (downloading || downloaded) return
            void enqueueDownload(downloadKey)
          }}
          className={`${action(downloaded)} watch-personal`}
        >
          <Icon name={downloaded ? 'check' : downloading ? 'clock' : 'download'} size={20} />
          {downloaded ? '已下载' : downloading ? '下载中' : '下载'}
        </button>
        <button
          type="button"
          aria-pressed={saved}
          onClick={() => {
            if (watchLaterBusy.current) return
            const targetKey = track.key
            const next = !saved
            watchLaterBusy.current = true
            void ipc
              .watchLaterSet(targetKey, next)
              .then(() => {
                if (!mountedRef.current || trackKeyRef.current !== targetKey) return
                setSaved(next)
                toastDone(next ? '已加入稍后再看' : '已从稍后再看移除')
              })
              .catch((cause) => {
                if (!mountedRef.current || trackKeyRef.current !== targetKey) return
                reportActionError(next ? '加入稍后再看' : '移出稍后再看', cause)
              })
              .finally(() => {
                if (mountedRef.current && trackKeyRef.current === targetKey) watchLaterBusy.current = false
              })
          }}
          className={`${action(saved)} watch-personal`}
        >
          <Icon name="watchLater" size={20} />
          {saved ? '已加入' : '稍后再看'}
        </button>
        <button
          type="button"
          onClick={() => {
            const hydrated = {
              ...track,
              title: track.title || track.key,
              artist: track.artist || data?.owner || '',
              duration_ms: track.duration_ms ?? data?.duration_ms ?? null,
              up_mid: track.up_mid ?? data?.owner_mid ?? null,
              up_avatar: track.up_avatar ?? data?.owner_avatar ?? null,
              pages: track.pages ?? (data?.pages?.length ? data.pages.length : null),
            }
            void usePlayerStore.getState().appendToQueue([hydrated])
          }}
          className={`${action(false)} watch-personal`}
        >
          <Icon name="queue" size={20} />
          加入队列
        </button>
      </div>
      <AnchoredPanel anchor={coinAt} onClose={() => closeCoin(false)} label="投币">
        <div className="p-3">
            <div className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-2 text-[13px] text-[var(--text-2)]">
                {cultureEnabled ? (
                  <img
                    src="/assets/2233-coin.png"
                    alt=""
                    width={26}
                    height={26}
                    draggable={false}
                    className="watch-culture-sticker h-[26px] w-[26px] shrink-0 rounded-[4px] object-contain"
                  />
                ) : null}
                <span>给 UP 主投上硬币</span>
              </span>
              <button
                type="button"
                aria-label="关闭"
                title="关闭"
                onClick={() => closeCoin(true)}
                className="t text-[var(--text-3)] hover:text-[var(--text-1)]"
              >
                <Icon name="close" size={12} />
              </button>
            </div>
            <div className="mt-3 flex gap-2">
              {Array.from({ length: Math.max(0, 2 - coins) }, (_, index) => index + 1).map((n) => (
                <button
                  key={n}
                  type="button"
                  aria-pressed={coinPick === n}
                  onClick={() => setCoinPick(n)}
                  className={`t flex h-16 w-16 flex-col items-center justify-center gap-1 rounded-[6px] border text-[13px] ${
                    coinPick === n
                      ? 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
                      : 'border-[var(--line)] text-[var(--text-2)] hover:border-[var(--accent)]'
                  }`}
                >
                  <BiliCoin size={18} filled={coinPick === n} />
                  {n} 枚
                </button>
              ))}
            </div>
            {!liked ? (
              <label className="mt-3 flex items-center gap-2 text-[12px] text-[var(--text-2)]">
                <input
                  type="checkbox"
                  checked={alsoLike}
                  onChange={(event) => setAlsoLike(event.target.checked)}
                  className="h-3.5 w-3.5 accent-[var(--accent)]"
                />
                同时点赞
              </label>
            ) : null}
            <div className="mt-3 flex items-center gap-2">
              {(() => {
                const maxPick = Math.max(0, 2 - coins)
                const pick = maxPick > 0 ? Math.min(coinPick, maxPick) : 0
                return (
                  <button
                    type="button"
                    disabled={maxPick === 0}
                    onClick={() => {
                      closeCoin(true)
                      onCoin(pick, alsoLike)
                    }}
                    className="t press h-8 flex-1 rounded-[4px] bg-[var(--accent-fill)] text-[13px] text-[var(--accent-on-fill)] hover:bg-[var(--accent-fill-hover)] disabled:opacity-45"
                  >
                    {maxPick === 0 ? '已投满 2 枚' : `投 ${pick} 枚`}
                  </button>
                )
              })()}
              <button
                type="button"
                onClick={() => closeCoin(true)}
                className="t shrink-0 px-2 text-[13px] text-[var(--text-3)] hover:text-[var(--accent)]"
              >
                下次一定
              </button>
            </div>
        </div>
      </AnchoredPanel>
      <AnchoredPanel anchor={shareAt} onClose={() => closeShare(false)} label="分享" width={520}>
        <SharePanel track={track} page={data.current_page} onClose={() => closeShare(true)} />
      </AnchoredPanel>
      <Modal
        open={noteOpen}
        title="视频笔记"
        description={null}
        onClose={closeNote}
        width="max-w-[620px]"
      >
        <textarea
          ref={noteRef}
          value={noteDraft}
          onChange={(event) => setNoteDraft(event.target.value)}
          rows={10}
          aria-label="视频笔记"
          placeholder="点「插入当前时间」，把想法和播放位置一起记下来"
          className="w-full resize-y rounded-[6px] border border-[var(--line)] bg-[var(--panel)] px-3 py-2 text-[13px] leading-[1.6] text-[var(--text-1)] outline-none focus:border-[var(--accent)]"
        />
        {noteTimes.length > 0 ? (
          <div className="mt-3 flex flex-wrap gap-1.5">
            {noteTimes.map((bookmark, index) => (
              <button
                key={`${index}-${bookmark.page}-${bookmark.at}-${bookmark.remark}`}
                type="button"
                onClick={() => {
                  closeNote()
                  onSeekPage(bookmark.at, bookmark.page)
                }}
                className="t press"
              >
                <TimeMark at={bookmark.at} page={bookmark.page}>{bookmark.label}</TimeMark>
              </button>
            ))}
          </div>
        ) : null}
        <div className="mt-3 flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={insertNoteTime}
            className="t press text-[12px] text-[var(--accent)] hover:underline"
          >
            插入当前时间
          </button>
          <div className="flex items-center gap-2">
            <button
              type="button"
                onClick={closeNote}
              className="t press rounded-[6px] px-3 py-1.5 text-[13px] text-[var(--text-3)] hover:bg-[var(--panel-alt)]"
            >
              取消
            </button>
            <button
              type="button"
              onClick={saveNote}
              className="t press rounded-[6px] bg-[var(--accent-fill)] px-3 py-1.5 text-[13px] text-[var(--accent-on-fill)] hover:bg-[var(--accent-fill-hover)]"
            >
              保存
            </button>
          </div>
        </div>
      </Modal>

      {/* B 站宽屏只在右栏放 UP 名片；窄屏没有右栏，这里补一行。 */}
      {ownerRow}

      {data.desc ? (
        <div className="mt-3 max-w-[820px]">
          <p
            ref={descRef}
            className={`selectable whitespace-pre-wrap text-[13px] leading-[1.6] text-[var(--text-2)] ${
              descOpen ? '' : 'line-clamp-2'
            }`}
          >
            {descOpen || descCanExpand === false ? renderedDesc : data.desc}
          </p>
          {/* 长简介按 B 站收两行；短简介不需要那个按钮。 */}
          {descCanExpand === true ? (
            <button
              type="button"
              onClick={() => {
                const next = !descOpen
                descOpenMemory.set(track.key, next)
                setDescOpen(next)
              }}
              className="t mt-1 text-[12px] text-[var(--accent)] hover:underline"
            >
              {descOpen ? '收起' : '展开更多'}
            </button>
          ) : null}
          <SourceLinks entries={sources} />
        </div>
      ) : null}

      {data.owner_mid ? (
        <SummaryCard trackKey={track.key} cid={cid} upMid={data.owner_mid} onSeek={handleSeek} />
      ) : null}

      {tags.length > 0 ? (
        <div className="mt-2 flex max-w-[820px] flex-wrap items-center gap-1.5">
          {tags.map((tag) => (
            <button
              key={tag}
              type="button"
              onClick={() => setHeroQuery(tag)}
              className="t rounded-[3px] bg-[var(--ga0)] px-2 text-[12px] leading-[22px] text-[var(--text-2)] hover:bg-[var(--ga1)] hover:text-[var(--text-1)]"
            >
              {tag}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}
