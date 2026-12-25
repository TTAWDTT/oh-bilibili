import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { DanmakuLine } from '../../shared/lib/ipc'
import { scheduleDanmaku, visibleDanmaku } from './danmakuMerge'
import { subtitleMask, subtitleSafeLanes, type SubtitleBounds } from './danmakuSubtitles'
import type { DanmakuItem, Flight } from './danmakuMerge'
import './danmaku-field.css'
export type { DanmakuItem } from './danmakuMerge'

const LIFE_MS = 9000
const LANES = 10
const SPAWN_TICK_MS = 160
const SEEK_TOLERANCE_MS = 750

/**
 * 弹幕层本体。
 *
 * 位置从外面给，不自己读时钟：音乐模式给音频时钟，观看页给视频的 currentTime。
 * 同一份实现服务两个时间轴，也就不会出现「一处修好、另一处还是旧行为」。
 *
 * 运动的连续性靠 CSS 动画自己跑，React 只负责「什么时候把一条放上去」。
 */
export function DanmakuField({
  items,
  position,
  playing,
  enabled,
  opacity,
  size,
  speed,
  area = 1,
  singleLine = false,
  mergeSame = false,
  playbackRate = 1,
  subtitle = null,
}: {
  items: DanmakuItem[]
  /** 返回当前位置（毫秒）。存进 ref，所以父组件不需要为它重渲染。 */
  position: () => number
  playing: boolean
  enabled: boolean
  opacity: number
  size: number
  speed: number
  /** 弹幕只铺画面的这个比例：0.25 / 0.5 / 1。 */
  area?: number
  singleLine?: boolean
  /** 同一时段完全相同的滚动弹幕合成一条并累计条数。 */
  mergeSame?: boolean
  playbackRate?: number
  subtitle?: SubtitleBounds | null
}) {
  const clock = useRef({ position, playing, playbackRate })
  clock.current = { position, playing, playbackRate }
  const boxRef = useRef<HTMLDivElement | null>(null)
  const [box, setBox] = useState({ width: 0, height: 0 })

  useEffect(() => {
    const el = boxRef.current
    if (!el) return
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry!.contentRect
      setBox((prev) => (prev.width === width && prev.height === height ? prev : { width, height }))
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const lineHeight = Math.ceil(size * 1.4)
  const inset = 4
  const availableHeight = Math.max(0, box.height - 2 * inset)
  const visibleRows = Math.floor(availableHeight / lineHeight)
  const lanes = singleLine ? 1 : Math.max(1, Math.min(Math.ceil(LANES * area), visibleRows))
  const laneStep = lanes > 1 ? (availableHeight - lineHeight) / (lanes - 1) : 0
  const life = LIFE_MS / speed
  const schedule = useMemo(
    () => scheduleDanmaku(items, mergeSame, lanes, life),
    [items, mergeSame, lanes, life],
  )
  const [frame, setFrame] = useState({ now: 0, epoch: 0 })
  useEffect(() => {
    if (!enabled) return
    let previous = clock.current.position()
    let wasPlaying = clock.current.playing
    let sampledAt = performance.now()
    setFrame((frame) => (frame.now === previous ? frame : { ...frame, now: previous }))
    const timer = window.setInterval(() => {
      const { position, playing, playbackRate } = clock.current
      const now = position()
      const sampled = performance.now()
      const elapsed = sampled - sampledAt
      sampledAt = sampled
      const advance = now - previous
      const stayedPaused = !wasPlaying && !playing
      const justPaused = wasPlaying && !playing
      const expected = (wasPlaying || playing) ? elapsed * Math.max(1, playbackRate) : 0
      wasPlaying = playing
      const largeJump = advance < -SEEK_TOLERANCE_MS || advance > expected + SEEK_TOLERANCE_MS
      if (justPaused && !largeJump) {
        previous = now
        if (advance > 0) setFrame((frame) => ({ ...frame, now }))
        return
      }
      const seek = (stayedPaused && Math.abs(advance) > 1) || largeJump
      if (advance <= 0 && !seek) return
      previous = now
      setFrame((frame) => ({ now, epoch: frame.epoch + Number(seek) }))
    }, SPAWN_TICK_MS)
    return () => window.clearInterval(timer)
  }, [enabled])

  const flights = useMemo(
    () => (enabled ? visibleDanmaku(schedule, frame.now, life) : []),
    [enabled, schedule, frame.now, life],
  )
  const tops = useMemo(
    () => Array.from({ length: lanes }, (_, lane) => inset + lane * laneStep),
    [lanes, laneStep],
  )
  const moves = useMemo(
    () => (subtitle ? subtitleSafeLanes(flights, tops, lineHeight, subtitle) : null),
    [subtitle, flights, tops, lineHeight],
  )
  const mask = useMemo(
    () => (subtitle ? subtitleMask(subtitle) : undefined),
    [subtitle],
  )

  return (
    <div
      ref={boxRef}
      className={`pointer-events-none absolute inset-x-0 z-10 overflow-hidden ${singleLine ? 'stage-danmaku top-1/2 -translate-y-1/2' : 'video-danmaku top-0'}`}
      aria-hidden
      style={{
        ['--dm-travel' as string]: `${box.width}px`,
        height: singleLine ? size * 1.75 : `${area * 100}%`,
        opacity,
        maskImage: mask,
        WebkitMaskImage: mask,
        fontSize: size,
        lineHeight: singleLine ? undefined : `${lineHeight}px`,
      }}
    >
      {flights.map(({ flight, count }) => {
        const top = singleLine ? '6%' : tops[moves?.get(flight.id) ?? flight.lane]!
        const key = `${flight.id}:${flight.at}:${flight.mode}:${flight.text}`
        if (flight.mode === 4 || flight.mode === 5) {
          const bottomPinned = singleLine && flight.mode === 4
          return (
            <span
              key={key}
              className="danmaku-pinned absolute left-1/2 -translate-x-1/2 whitespace-nowrap"
              style={{ color: flight.color, top: bottomPinned ? undefined : top, bottom: bottomPinned ? '16%' : undefined }}
            >
              {flight.text}
            </span>
          )
        }
        return (
          <ScrollingLine
            key={`${frame.epoch}:${key}`} flight={flight} count={count} now={frame.now} top={top}
            playing={playing} playbackRate={playbackRate} life={life} merge={mergeSame}
          />
        )
      })}
    </div>
  )
}

const ScrollingLine = memo(function ScrollingLine({
  flight, count, now, top, playing, playbackRate, life, merge,
}: {
  flight: Flight; count: number; now: number; top: number | string
  playing: boolean; playbackRate: number; life: number; merge: boolean
}) {
  const lineRef = useRef<HTMLSpanElement | null>(null)
  const [elapsed] = useState(() => now - flight.at)
  const appliedRate = useRef(1)

  useLayoutEffect(() => {
    if (appliedRate.current === playbackRate) return
    appliedRate.current = playbackRate
    lineRef.current?.getAnimations()[0]?.updatePlaybackRate(playbackRate)
  }, [playbackRate])

  return (
    <span ref={lineRef} className="danmaku absolute whitespace-nowrap" style={{
      top,
      color: flight.color,
      animationDuration: `${life}ms`,
      animationDelay: `${-elapsed}ms`,
      animationPlayState: playing ? 'running' : 'paused',
    }}>
      {flight.text}
      {merge && flight.mode === 1 ? (
        <span className="danmaku-count num ml-1 inline-block min-w-[3ch] tabular-nums text-[0.82em]">
          {count > 1 ? `×${count}` : ''}
        </span>
      ) : null}
    </span>
  )
}, (prev, next) =>
  // now 仅在挂载时初始化 elapsed，后续每 160ms 帧更新不应重渲染已在屏上的弹幕。
  prev.flight === next.flight &&
  prev.count === next.count &&
  prev.top === next.top &&
  prev.playing === next.playing &&
  prev.playbackRate === next.playbackRate &&
  prev.life === next.life &&
  prev.merge === next.merge,
)

const COLOR_CACHE_LIMIT = 512
const SRGB_LINEAR = new Float64Array(256)
for (let i = 0; i < 256; i += 1) {
  const s = i / 255
  SRGB_LINEAR[i] = s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}
const readableDarkCache = new Map<string, boolean>()
const readableLightCache = new Map<string, boolean>()
const colorHexCache = new Map<number, string>()

function hexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48
  if (code >= 97 && code <= 102) return code - 87
  if (code >= 65 && code <= 70) return code - 55
  return -1
}

/** 判断十六进制弹幕颜色在浅底或深底上是否可读；过浅或过暗时退回默认文字色。 */
export function isReadableDanmakuColor(hex: string, darkSurface: boolean): boolean {
  const cache = darkSurface ? readableDarkCache : readableLightCache
  const cached = cache.get(hex)
  if (cached !== undefined) return cached
  const offset = hex.charCodeAt(0) === 35 ? 1 : 0
  if (hex.length - offset !== 6) {
    if (cache.size >= COLOR_CACHE_LIMIT) cache.clear()
    cache.set(hex, false)
    return false
  }
  const r1 = hexNibble(hex.charCodeAt(offset))
  const r2 = hexNibble(hex.charCodeAt(offset + 1))
  const g1 = hexNibble(hex.charCodeAt(offset + 2))
  const g2 = hexNibble(hex.charCodeAt(offset + 3))
  const b1 = hexNibble(hex.charCodeAt(offset + 4))
  const b2 = hexNibble(hex.charCodeAt(offset + 5))
  if ((r1 | r2 | g1 | g2 | b1 | b2) < 0) {
    if (cache.size >= COLOR_CACHE_LIMIT) cache.clear()
    cache.set(hex, false)
    return false
  }
  const luminance =
    0.2126 * SRGB_LINEAR[(r1 << 4) | r2]! +
    0.7152 * SRGB_LINEAR[(g1 << 4) | g2]! +
    0.0722 * SRGB_LINEAR[(b1 << 4) | b2]!
  const readable = darkSurface ? luminance >= 0.16 : luminance <= 0.30
  if (cache.size >= COLOR_CACHE_LIMIT) cache.clear()
  cache.set(hex, readable)
  return readable
}

function toHexColor(color: number): string {
  const cached = colorHexCache.get(color)
  if (cached !== undefined) return cached
  const hex = `#${color.toString(16).padStart(6, '0')}`
  if (colorHexCache.size >= COLOR_CACHE_LIMIT) colorHexCache.clear()
  colorHexCache.set(color, hex)
  return hex
}

/** 把接口返回的弹幕转成带毫秒时间轴的条目。 */
export function toDanmakuItems(list: DanmakuLine[], white = '#ffffff'): DanmakuItem[] {
  const out = new Array<DanmakuItem>(list.length)
  let sorted = true
  let prevAt = -Infinity
  for (let i = 0; i < list.length; i += 1) {
    const line = list[i]!
    const at = Math.round(line.secs * 1000)
    if (at < prevAt) sorted = false
    prevAt = at
    out[i] = {
      at,
      text: line.text,
      color: line.color === 0xffffff ? white : toHexColor(line.color),
      mode: line.mode,
    }
  }
  if (!sorted) out.sort((a, b) => a.at - b.at)
  return out
}
