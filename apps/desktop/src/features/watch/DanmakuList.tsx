import { useMemo, useState } from 'react'
import { VirtualList } from '../../shared/ui/VirtualList'
import { formatTime } from '../../shared/lib/format'
import { Icon } from '../../shared/ui/Icon'
import { isReadableDanmakuColor, type DanmakuItem } from '../player/DanmakuField'
import { useThemePreference } from '../../shared/lib/theme'
import { useBiliCulture } from '../culture/biliPreferences'
import { useActiveDanmaku } from '../culture/danmakuContext'
import {
  HIGH_ENERGY_DEFAULT_BUCKETS,
  detectHighEnergyPeaks,
  findHighEnergyKeyword,
  parseDanmakuAirdrop,
} from '../culture/highEnergy'
import '../culture/culture.css'
import './watch-details.css'

const ROW_HEIGHT = 30

type AnnotatedDanmakuRow = {
  item: DanmakuItem
  airdropMs: number | null
  highEnergy: boolean
}

export function DanmakuList({
  items,
  durationMs = 0,
  onSeek,
}: {
  items: DanmakuItem[]
  durationMs?: number
  onSeek: (ms: number) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [highEnergyOnly, setHighEnergyOnly] = useState(false)
  const darkSurface = useThemePreference((s) => s.resolved === 'dark')
  const cultureEnabled = useBiliCulture((s) => s.enabled)
  const fillDraft = useActiveDanmaku((s) => s.fillDraft)

  const annotated = useMemo<AnnotatedDanmakuRow[]>(() => {
    if (!open) return []
    const sorted = [...items].sort((a, b) => a.at - b.at)
    if (!cultureEnabled) {
      return sorted.map((item) => ({ item, airdropMs: null, highEnergy: false }))
    }
    const safeDuration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0
    const peaks = safeDuration > 0 ? detectHighEnergyPeaks(sorted, 0, safeDuration) : []
    const peakBuckets = new Set(peaks.map((peak) => peak.bucketIndex))
    const bucketMs = safeDuration > 0 ? safeDuration / HIGH_ENERGY_DEFAULT_BUCKETS : 0
    return sorted.map((item) => {
      const airdropMs = safeDuration > 0 ? parseDanmakuAirdrop(item.text, safeDuration, item.at) : null
      const inPeakBucket =
        peakBuckets.size > 0 &&
        bucketMs > 0 &&
        Number.isFinite(item.at) &&
        item.at >= 0 &&
        item.at <= safeDuration &&
        peakBuckets.has(Math.min(HIGH_ENERGY_DEFAULT_BUCKETS - 1, Math.floor(item.at / bucketMs)))
      const highEnergy = findHighEnergyKeyword(item.text) !== null || inPeakBucket || airdropMs !== null
      return { item, airdropMs, highEnergy }
    })
  }, [items, open, cultureEnabled, durationMs])

  const highEnergyCount = useMemo(
    () => annotated.reduce((count, row) => count + (row.highEnergy ? 1 : 0), 0),
    [annotated],
  )

  const visibleRows = useMemo(() => {
    if (!cultureEnabled) return annotated
    const needle = query.trim().toLowerCase()
    if (!highEnergyOnly && !needle) return annotated
    return annotated.filter((row) => {
      if (highEnergyOnly && !row.highEnergy) return false
      if (needle && !row.item.text.toLowerCase().includes(needle)) return false
      return true
    })
  }, [annotated, cultureEnabled, highEnergyOnly, query])

  if (items.length === 0) return null

  return (
    <section className="watch-dm-directory">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="watch-dm-heading"
      >
        <span className="flex-1 text-left">弹幕列表</span>
        <span className="num text-xs font-normal text-[var(--text-3)]">{items.length} 条</span>
        <Icon name="chevronRight" size={14} className={open ? '-rotate-90' : 'rotate-90'} />
      </button>
      {open && (
        <>
          {cultureEnabled ? (
            <div data-dm-list-toolbar className="watch-dm-filter">
              <input
                type="text"
                inputMode="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜弹幕…"
                aria-label="搜弹幕"
                className="watch-dm-search"
              />
              <button
                type="button"
                aria-pressed={highEnergyOnly}
                title="只看高能与空降弹幕"
                onClick={() => setHighEnergyOnly((prev) => !prev)}
                className="t press watch-dm-energy-pill"
              >
                <span>高能</span>
                <span className="num">{highEnergyCount}</span>
              </button>
            </div>
          ) : null}
          <div
            role="region"
            aria-label="按时间排列的弹幕"
            className="flex flex-col"
            style={{ height: Math.max(1, Math.min(8, visibleRows.length)) * ROW_HEIGHT }}
          >
            {visibleRows.length === 0 ? (
              <div role="status" className="flex h-full items-center justify-center text-[12px] text-[var(--text-3)]">
                没有匹配的弹幕
              </div>
            ) : (
              <VirtualList
                items={visibleRows}
                rowHeight={ROW_HEIGHT}
                renderRow={(row) => (
                  <div className="watch-dm-item">
                    <button
                      type="button"
                      onClick={() => onSeek(row.item.at)}
                      title={row.item.text}
                      className="watch-dm-row"
                    >
                      <span className="num text-[var(--text-3)]">{formatTime(row.item.at)}</span>
                      <span
                        className="min-w-0 flex-1 truncate"
                        style={isReadableDanmakuColor(row.item.color, darkSurface) ? { color: row.item.color } : undefined}
                      >
                        {row.item.text}
                      </span>
                    </button>
                    {cultureEnabled && row.airdropMs !== null ? (
                      <button
                        type="button"
                        data-dm-airdrop={row.airdropMs}
                        onClick={() => onSeek(row.airdropMs!)}
                        title={`空降到 ${formatTime(row.airdropMs)}`}
                        className="t press watch-dm-airdrop num"
                      >
                        空降 {formatTime(row.airdropMs)}
                      </button>
                    ) : null}
                    {cultureEnabled && fillDraft ? (
                      <button
                        type="button"
                        data-dm-plus-one
                        aria-label="填入同款弹幕"
                        title="填入同款弹幕"
                        onClick={() => fillDraft(row.item.text)}
                        className="t press watch-dm-plus-one num"
                      >
                        +1
                      </button>
                    ) : null}
                  </div>
                )}
              />
            )}
          </div>
        </>
      )}
    </section>
  )
}
