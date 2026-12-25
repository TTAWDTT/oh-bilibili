import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react'
import { StageDanmakuMoments } from './StageDanmakuMoments'
import type { DanmakuItem } from './danmakuMerge'
import type { LyricLine } from '../../shared/lib/contract'

const REDUCED_MOTION_QUERY = '(prefers-reduced-motion: reduce)'

type StageLyricsProps = {
  lines: readonly LyricLine[]
  danmaku: DanmakuItem[]
  synced: boolean
  active: number
  loading: boolean
  failed: string | null
  source: string
  trackKey: string
  onSeek: (atMs: number) => void
  onRetry: () => void
}

const StageLyricRow = memo(function StageLyricRow({
  index,
  line,
  current,
  onSelect,
  setRowRef,
}: {
  index: number
  line: LyricLine
  current: boolean
  onSelect: (event: MouseEvent<HTMLButtonElement>, atMs: number) => void
  setRowRef: (index: number, node: HTMLButtonElement | null) => void
}) {
  return (
    <button
      type="button"
      data-current={current ? 'true' : undefined}
      ref={(node) => setRowRef(index, node)}
      onClick={(event) => onSelect(event, line.at_ms)}
      className={[
        't block min-h-9 w-full rounded-[6px] px-3 py-1.5 text-left text-[20px] leading-[1.55]',
        current
          ? 'text-[var(--text-1)]'
          : 'text-[var(--text-2)] hover:bg-[var(--panel)]/55 hover:text-[var(--text-1)]',
      ].join(' ')}
    >
      <span className={`block origin-left transition-transform duration-200 motion-reduce:transition-none ${current ? 'scale-100' : 'scale-[.84]'}`}>
        {line.text}
      </span>
    </button>
  )
})

const PlainStageLyricLine = memo(function PlainStageLyricLine({ text }: { text: string }) {
  return <p className="px-3 py-1.5 text-[16px] leading-[1.55] text-[var(--text-2)]">{text}</p>
})

export const StageLyrics = memo(function StageLyrics({
  lines,
  danmaku,
  synced,
  active,
  loading,
  failed,
  source,
  trackKey,
  onSeek,
  onRetry,
}: StageLyricsProps) {
  const scroller = useRef<HTMLDivElement | null>(null)
  const rows = useRef<Array<HTMLButtonElement | null>>([])
  const [following, setFollowing] = useState(true)

  const visibleLines = useMemo(() => {
    const out: { line: LyricLine; index: number }[] = []
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!
      if (line.text.trim()) out.push({ line, index: i })
    }
    return out
  }, [lines])

  const setRowRef = useCallback((index: number, node: HTMLButtonElement | null) => {
    rows.current[index] = node
  }, [])

  const handleSelectRow = useCallback((event: MouseEvent<HTMLButtonElement>, atMs: number) => {
    const selection = window.getSelection()
    if (selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return
    onSeek(atMs)
    setFollowing(true)
  }, [onSeek])

  useEffect(() => {
    rows.current.length = lines.length
  }, [lines.length])

  useEffect(() => {
    setFollowing(true)
    if (scroller.current) scroller.current.scrollTop = 0
  }, [trackKey])

  useEffect(() => {
    const root = scroller.current
    if (!root || !following || !synced) return
    let frame = 0
    const reducedMotion = window.matchMedia(REDUCED_MOTION_QUERY)
    const recalc = (): void => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const row = rows.current[active]
        if (!row) return
        root.scrollTo({
          top: row.offsetTop - root.clientHeight * 0.38 + row.offsetHeight / 2,
          behavior: reducedMotion.matches ? 'auto' : 'smooth',
        })
      })
    }
    recalc()
    const observer = new ResizeObserver(recalc)
    observer.observe(root)
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [active, following, synced, lines])

  if (loading) {
    return <div className="grid min-h-[220px] place-items-center text-[14px] text-[var(--text-2)]">正在取歌词…</div>
  }

  if (failed) {
    return (
      <div className="grid min-h-[220px] place-items-center">
        <button
          type="button"
          onClick={onRetry}
          className="t press rounded-[6px] border border-[var(--line)] px-4 py-2 text-[14px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
        >
          {failed}，重新取一次
        </button>
      </div>
    )
  }

  if (lines.length === 0) {
    return <StageDanmakuMoments items={danmaku} onSeek={onSeek} />
  }

  const resumeFollowing = (): void => {
    scroller.current?.focus({ preventScroll: true })
    setFollowing(true)
  }

  return (
    <div data-stage-lyrics className="flex h-full min-h-0 flex-col">
      <div className="mb-2 flex h-8 shrink-0 items-center justify-between gap-3 px-2 text-[12px] text-[var(--text-2)]">
        <span>{source === 'bilibili-subtitle' ? '视频字幕' : synced ? '同步歌词' : '歌词'}</span>
        {!following && synced ? (
          <button
            type="button"
            onClick={resumeFollowing}
            className="t press rounded-full bg-[var(--panel)]/80 px-3 py-1 text-[12px] text-[var(--text-1)] shadow-sm hover:text-[var(--accent-strong)]"
          >
            回到当前句
          </button>
        ) : null}
      </div>
      <div
        ref={scroller}
        data-stage-lyric-scroll
        tabIndex={0}
        onWheel={() => setFollowing(false)}
        onKeyDown={(event) => {
          if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) {
            event.preventDefault()
            event.stopPropagation()
            setFollowing(false)
            const root = scroller.current
            if (!root) return
            if (event.key === 'Home') root.scrollTo({ top: 0 })
            else if (event.key === 'End') root.scrollTo({ top: root.scrollHeight })
            else {
              const step =
                event.key === 'PageUp' || event.key === 'PageDown'
                  ? root.clientHeight * 0.8
                  : 56
              root.scrollBy({ top: event.key === 'ArrowUp' || event.key === 'PageUp' ? -step : step })
            }
          }
        }}
        className="selectable no-scrollbar lyrics-mask relative min-h-0 flex-1 overflow-y-auto px-3 pb-16 pt-12 outline-none"
      >
        {visibleLines.map(({ line, index }) =>
          synced ? (
            <StageLyricRow
              key={`${line.at_ms}-${index}`}
              index={index}
              line={line}
              current={index === active}
              onSelect={handleSelectRow}
              setRowRef={setRowRef}
            />
          ) : (
            <PlainStageLyricLine key={index} text={line.text} />
          ),
        )}
      </div>
    </div>
  )
})
