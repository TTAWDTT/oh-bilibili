import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import type { LyricDoc, LyricLine, Track } from '../../shared/lib/contract'
import * as ipc from '../../shared/lib/ipc'
import { clamp } from '../../shared/lib/format'
import { toWireError } from '../../shared/lib/errors'
import { readPlayhead } from '../../shared/lib/playhead'
import { EmptyState } from '../../shared/ui/EmptyState'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { toastFailure } from '../../app/notice'
import { useAppStore } from '../../app/appStore'
import { usePlayerStore } from './playerStore'

const EMPTY_TIMES: readonly number[] = []
const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

/**
 * 游标提示 + O(log N) 二分查找当前歌词行索引。
 * 播放中绝大多数帧停留在同一行，先查 hint 仅需两次数组读取（O(1)）。
 */
export function findActiveLyricIndex(
  times: readonly number[],
  ms: number,
  hint = -1,
  sorted = true,
): number {
  const len = times.length
  if (len === 0) return -1
  if (!sorted) {
    let idx = -1
    for (let i = 0; i < len; i += 1) {
      if (times[i]! <= ms) idx = i
      else break
    }
    return idx
  }
  if (hint >= 0 && hint < len && times[hint]! <= ms && (hint + 1 >= len || times[hint + 1]! > ms)) {
    return hint
  }
  if (ms < times[0]!) return -1
  let lo = 0
  let hi = len
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (times[mid]! <= ms) lo = mid + 1
    else hi = mid
  }
  return lo - 1
}

function useBinarySmoothIndex(
  times: readonly number[],
  sorted: boolean,
  pausedAt: number | null,
): number {
  const [index, setIndex] = useState(-1)

  useEffect(() => {
    if (times.length === 0) {
      setIndex(-1)
      return
    }
    let raf = 0
    let last = -2
    const tick = (): void => {
      raf = 0
      const ms = pausedAt ?? readPlayhead()
      const idx = findActiveLyricIndex(times, ms, last, sorted)
      if (idx !== last) {
        last = idx
        setIndex(idx)
      }
      if (pausedAt === null && !document.hidden) {
        raf = requestAnimationFrame(tick)
      }
    }
    const onVisibility = (): void => {
      if (document.hidden) {
        if (raf) {
          cancelAnimationFrame(raf)
          raf = 0
        }
      } else if (pausedAt === null && !raf) {
        tick()
      }
    }
    tick()
    if (pausedAt === null) {
      document.addEventListener('visibilitychange', onVisibility)
    }
    return () => {
      if (raf) cancelAnimationFrame(raf)
      if (pausedAt === null) {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  }, [times, sorted, pausedAt])

  return index
}

function ActiveLine({ line, nextAt, pausedAt }: { line: LyricLine; nextAt: number; pausedAt: number | null }) {
  const fillRef = useRef<HTMLSpanElement | null>(null)

  useEffect(() => {
    let frame = 0
    let lastProgress = -1
    const startAt = line.at_ms
    const span = Math.max(nextAt, startAt + 800) - startAt
    const paint = (): void => {
      frame = 0
      const progress = clamp(((pausedAt ?? readPlayhead()) - startAt) / span, 0, 1)
      const node = fillRef.current
      if (
        node &&
        (lastProgress < 0 ||
          progress === 0 ||
          progress === 1 ||
          Math.abs(progress - lastProgress) >= 0.0005)
      ) {
        lastProgress = progress
        node.style.clipPath = `inset(0 ${(1 - progress) * 100}% 0 0)`
      }
      if (pausedAt === null && !document.hidden) {
        frame = requestAnimationFrame(paint)
      }
    }
    const onVisibility = (): void => {
      if (document.hidden) {
        if (frame) {
          cancelAnimationFrame(frame)
          frame = 0
        }
      } else if (pausedAt === null && !frame) {
        paint()
      }
    }
    paint()
    if (pausedAt === null) {
      document.addEventListener('visibilitychange', onVisibility)
    }
    return () => {
      if (frame) cancelAnimationFrame(frame)
      if (pausedAt === null) {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  }, [line.at_ms, nextAt, pausedAt])

  return (
    <span className="relative block">
      <span className="text-[var(--text-2)]">{line.text}</span>
      <span
        ref={fillRef}
        aria-hidden
        className="absolute inset-0 block"
        style={{
          // 已唱部分用深色正文到强调蓝；原来是 #ffffff 起头，
          // 在白底上等于没唱过的字反而更清楚，唱到的部分直接消失。
          backgroundImage: 'linear-gradient(96deg, var(--text-1) 8%, var(--accent) 92%)',
          WebkitBackgroundClip: 'text',
          backgroundClip: 'text',
          color: 'transparent',
        }}
      >
        {line.text}
      </span>
    </span>
  )
}

const PlainLyrics = memo(function PlainLyrics({ doc }: { doc: LyricDoc }) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="px-5 pb-2 pt-4 text-[12px] tracking-[0.14em] text-[var(--text-2)]">纯文本 · {doc.source}</div>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-8">
        {doc.lines.map((line, index) => (
          <p key={index} className="py-2 text-[14px] leading-relaxed text-[var(--text-2)]">
            {line.text}
          </p>
        ))}
      </div>
    </div>
  )
})

const LyricRow = memo(function LyricRow({
  index,
  line,
  nextAt,
  isActive,
  isTabStop,
  pausedAt,
  onSelect,
  onKeyDown,
  setRowRef,
}: {
  index: number
  line: LyricLine
  nextAt: number
  isActive: boolean
  isTabStop: boolean
  pausedAt: number | null
  onSelect: (event: MouseEvent<HTMLButtonElement>, atMs: number) => void
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>, index: number) => void
  setRowRef: (index: number, node: HTMLDivElement | null) => void
}) {
  return (
    <div
      ref={(node) => setRowRef(index, node)}
      className={isActive ? 'py-3' : 'py-2'}
    >
      <button
        type="button"
        data-row="lyric"
        aria-current={isActive ? 'time' : undefined}
        onClick={(event) => onSelect(event, line.at_ms)}
        onKeyDown={(event) => onKeyDown(event, index)}
        className="t w-full rounded-[4px] text-center"
        tabIndex={isTabStop ? 0 : -1}
      >
        {isActive ? (
          <span className="block text-[22px] font-medium leading-[1.5] tracking-[-0.01em] text-[var(--text-1)]">
            <ActiveLine line={line} nextAt={nextAt} pausedAt={pausedAt} />
          </span>
        ) : (
          <span className="t block text-[14px] leading-[1.6] text-[var(--text-3)] hover:text-[var(--text-2)]">
            {line.text}
          </span>
        )}
      </button>
    </div>
  )
})

export function LyricsView({ track, active: visible }: { track: Track | null; active: boolean }) {
  const seek = usePlayerStore((state) => state.seek)
  const focusSearch = useAppStore((state) => state.focusSearch)
  const toggleRail = useAppStore((state) => state.toggleRail)
  const [doc, setDoc] = useState<LyricDoc | null>(null)
  const [loading, setLoading] = useState(false)
  const [failed, setFailed] = useState<string | null>(null)
  const [nonce, setNonce] = useState(0)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const lineRefs = useRef<Array<HTMLDivElement | null>>([])
  const [following, setFollowing] = useState(true)
  const resumeTimer = useRef(0)
  const loadedTarget = useRef<string | null>(null)
  const snapshotPausedAt = usePlayerStore(state => state.snapshot?.phase === 'playing' ? null : state.snapshot?.position_ms ?? 0)
  const frozenAt = useMemo(() => (visible ? null : readPlayhead()), [visible])
  const pausedAt = visible ? snapshotPausedAt : frozenAt
  const key = track?.key ?? null
  const cid = usePlayerStore((state) => state.snapshot?.page?.cid)

  useEffect(() => {
    lineRefs.current.length = doc?.lines.length ?? 0
  }, [doc])

  useEffect(() => {
    if (!visible) return
    if (!key) {
      loadedTarget.current = null
      setDoc(null)
      setLoading(false)
      setFailed(null)
      return
    }
    const target = `${key}:${cid ?? ''}:${nonce}`
    if (loadedTarget.current === target) return
    let cancelled = false
    loadedTarget.current = null
    setLoading(true)
    setDoc(null)
    setFailed(null)
    /*
     * 歌词要并发打 lrclib 与 B 站字幕两路外网，任意一路卡住时这里会一直转骨架屏——
     * 真机上见过右栏空 8 秒以上。兜底 12 秒：超时就当没歌词，给出重试，
     * 不让一个可选的右栏拖住整个播放界面。
     */
    let timeoutId = 0
    const timeout = new Promise<'timeout' | 'ok'>((resolve) => {
      timeoutId = window.setTimeout(() => resolve('timeout'), 12000)
    })
    Promise.race([ipc.lyricsGet(key).then((next) => ['ok', next] as const), timeout.then((t) => [t, null] as const)])
      .then(([state, next]) => {
        window.clearTimeout(timeoutId)
        if (cancelled) return
        setLoading(false)
        if (state === 'ok' && next) {
          loadedTarget.current = target
          setDoc(next)
          return
        }
        loadedTarget.current = state === 'timeout' ? null : target
        setDoc(null)
        if (state === 'timeout') setFailed('歌词加载超时')
      })
      .catch((cause: unknown) => {
        window.clearTimeout(timeoutId)
        if (cancelled) return
        loadedTarget.current = null
        setLoading(false)
        setDoc(null)
        setFailed(toWireError(cause).message)
        toastFailure('读取歌词', cause)
      })
    return () => {
      cancelled = true
      window.clearTimeout(timeoutId)
    }
  }, [key, cid, nonce, visible])

  const lyricMeta = useMemo(() => {
    if (!doc?.synced || doc.lines.length === 0) {
      return { times: EMPTY_TIMES, sorted: true, nextAts: EMPTY_TIMES }
    }
    const lines = doc.lines
    const times = new Array<number>(lines.length)
    const nextAts = new Array<number>(lines.length)
    let sorted = true
    let prev = -Infinity
    for (let i = 0; i < lines.length; i += 1) {
      const at = lines[i]!.at_ms
      times[i] = at
      if (at < prev) sorted = false
      prev = at
      nextAts[i] = i + 1 < lines.length ? lines[i + 1]!.at_ms : at + 4000
    }
    return { times, sorted, nextAts }
  }, [doc])
  const active = useBinarySmoothIndex(lyricMeta.times, lyricMeta.sorted, pausedAt)

  const setLineRef = useCallback((index: number, node: HTMLDivElement | null) => {
    lineRefs.current[index] = node
  }, [])

  const handleSelectLine = useCallback((event: MouseEvent<HTMLButtonElement>, atMs: number) => {
    const selection = window.getSelection()
    if (selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return
    setFollowing(true)
    void seek(atMs)
  }, [seek])

  const handleKeyDownRow = useCallback((event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
    const count = lineRefs.current.length
    if (count === 0) return
    const nextIndex =
      event.key === 'Home' ? 0
        : event.key === 'End' ? count - 1
          : Math.max(0, Math.min(count - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))
    event.preventDefault()
    setFollowing(false)
    window.clearTimeout(resumeTimer.current)
    resumeTimer.current = window.setTimeout(() => setFollowing(true), 3000)
    const target = lineRefs.current[nextIndex]?.firstElementChild
    if (target instanceof HTMLButtonElement) target.focus()
  }, [])

  useEffect(() => {
    setFollowing(true)
    return () => window.clearTimeout(resumeTimer.current)
  }, [key, cid])

  useEffect(() => {
    const scroller = scrollerRef.current
    if (!visible || !scroller || !following) return
    let frame = 0
    const reducedMotion = window.matchMedia(REDUCED_MOTION_QUERY)
    // 量在帧回调里做：既不与 React 提交同帧布局，也能合并 ResizeObserver 的连续触发。
    const recalc = (): void => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const line = lineRefs.current[active]
        if (line) {
          scroller.scrollTo({
            top: line.offsetTop - scroller.clientHeight * 0.42 + line.offsetHeight / 2,
            behavior: reducedMotion.matches ? 'auto' : 'smooth',
          })
        }
      })
    }
    recalc()
    const observer = new ResizeObserver(recalc)
    observer.observe(scroller)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [active, doc, following, visible])

  if (loading) return <BiliLoader compact label="正在取歌词…" />

  if (!doc || doc.lines.length === 0) {
    return (
      <EmptyState
        icon="biliTv"
        title={failed ?? (track ? '暂无匹配歌词' : '还没有在播放')}
        action={
          track
            ? { label: failed ? '重新取一次' : '看看队列', onClick: failed ? () => setNonce((n) => n + 1) : () => toggleRail('queue') }
            : { label: '去搜索', onClick: () => focusSearch() }
        }
        compact
      />
    )
  }

  if (!doc.synced) {
    return <PlainLyrics doc={doc} />
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between px-5 pb-1 pt-4 text-[12px] tracking-[0.14em] text-[var(--text-2)]">
        <span>歌词</span>
        <span>{doc.source}</span>
      </div>
      <div ref={scrollerRef} data-lyrics-following={following} onWheel={() => {
        setFollowing(false)
        window.clearTimeout(resumeTimer.current)
        resumeTimer.current = window.setTimeout(() => setFollowing(true), 3000)
      }} className="selectable lyrics-mask relative min-h-0 flex-1 overflow-y-auto overscroll-contain px-5">
        <div className="pb-16 pt-6">
          {doc.lines.map((line, index) => (
            <LyricRow
              key={`${line.at_ms}-${index}`}
              index={index}
              line={line}
              nextAt={lyricMeta.nextAts[index]!}
              isActive={index === active}
              isTabStop={index === active || (active < 0 && index === 0)}
              pausedAt={pausedAt}
              onSelect={handleSelectLine}
              onKeyDown={handleKeyDownRow}
              setRowRef={setLineRef}
            />
          ))}
        </div>
      </div>
    </div>
  )
}
