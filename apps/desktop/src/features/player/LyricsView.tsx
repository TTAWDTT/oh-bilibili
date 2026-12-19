import { useEffect, useMemo, useRef, useState } from 'react'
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
import { useSmoothIndex } from '../../shared/lib/useSmoothIndex'

function ActiveLine({ line, nextAt, pausedAt }: { line: LyricLine; nextAt: number; pausedAt: number | null }) {
  const fillRef = useRef<HTMLSpanElement | null>(null)

  useEffect(() => {
    let frame = 0
    const paint = (): void => {
      const end = Math.max(nextAt, line.at_ms + 800)
      const progress = clamp(((pausedAt ?? readPlayhead()) - line.at_ms) / (end - line.at_ms), 0, 1)
      const node = fillRef.current
      if (node) node.style.clipPath = `inset(0 ${(1 - progress) * 100}% 0 0)`
      if (pausedAt === null) frame = requestAnimationFrame(paint)
    }
    paint()
    return () => cancelAnimationFrame(frame)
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

const EMPTY_TIMES: number[] = []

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

  const lineTimes = useMemo(() => doc?.synced ? doc.lines.map(line => line.at_ms) : EMPTY_TIMES, [doc])
  const active = useSmoothIndex(lineTimes, pausedAt)

  useEffect(() => {
    setFollowing(true)
    return () => window.clearTimeout(resumeTimer.current)
  }, [key, cid])

  useEffect(() => {
    const scroller = scrollerRef.current
    if (!visible || !scroller || !following) return
    let frame = 0
    // 量在帧回调里做：既不与 React 提交同帧布局，也能合并 ResizeObserver 的连续触发。
    const recalc = (): void => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        const line = lineRefs.current[active]
        if (line) scroller.scrollTo({ top: line.offsetTop - scroller.clientHeight * 0.42 + line.offsetHeight / 2,
          behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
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
          {doc.lines.map((line, index) => {
            const next = doc.lines[index + 1]
            const nextAt = next ? next.at_ms : line.at_ms + 4000
            const isActive = index === active
            return (
              <div
                key={`${line.at_ms}-${index}`}
                ref={(node) => {
                  lineRefs.current[index] = node
                }}
                className={isActive ? 'py-3' : 'py-2'}
              >
                  <button type="button" data-row="lyric" aria-current={isActive ? 'time' : undefined}
                    onClick={(event) => {
                      const selection = window.getSelection()
                      if (selection && !selection.isCollapsed && selection.containsNode(event.currentTarget, true)) return
                      setFollowing(true)
                      void seek(line.at_ms)
                    }}
                    onKeyDown={(event) => {
                      if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
                      const rows = scrollerRef.current?.querySelectorAll<HTMLButtonElement>('button[data-row="lyric"]')
                      if (!rows || rows.length === 0) return
                      const nextIndex =
                        event.key === 'Home' ? 0
                          : event.key === 'End' ? rows.length - 1
                            : Math.max(0, Math.min(rows.length - 1, index + (event.key === 'ArrowDown' ? 1 : -1)))
                      event.preventDefault()
                      setFollowing(false)
                      window.clearTimeout(resumeTimer.current)
                      resumeTimer.current = window.setTimeout(() => setFollowing(true), 3000)
                      rows[nextIndex]?.focus()
                    }}
                    className="t w-full rounded-[4px] text-center"
                    tabIndex={isActive || (active < 0 && index === 0) ? 0 : -1}>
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
          })}
        </div>
      </div>
    </div>
  )
}
