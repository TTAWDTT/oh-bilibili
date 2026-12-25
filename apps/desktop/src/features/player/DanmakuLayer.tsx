import { memo, useEffect, useMemo, useState } from 'react'
import * as ipc from '../../shared/lib/ipc'
import { readPlayhead } from '../../shared/lib/playhead'
import { usePlayerStore } from './playerStore'
import { useDanmakuSettings } from './danmakuSettings'
import { danmakuPartKey, useSentDanmaku } from './sentDanmaku'
import { DanmakuField, isReadableDanmakuColor, toDanmakuItems } from './DanmakuField'
import { useThemePreference } from '../../shared/lib/theme'
import type { PageRef } from '../../shared/lib/contract'
import type { DanmakuItem } from './DanmakuField'
import { filterDanmaku } from './danmakuFilter'
import { withLocalEchoes } from './danmakuMerge'
import { useBiliCulture } from '../culture/biliPreferences'

const EMPTY: never[] = []

export function useStageDanmaku(trackKey: string | undefined, page: PageRef | null) {
  const [loaded, setLoaded] = useState<{
    trackKey: string
    cid: number | undefined
    items: DanmakuItem[]
  } | null>(null)
  const enabled = useDanmakuSettings((s) => s.enabled)
  const blockWords = useDanmakuSettings((s) => s.blockWords)
  const blockTypes = useDanmakuSettings((s) => s.blockTypes)
  const spamShield = useBiliCulture((s) => s.spamShield)
  const darkSurface = useThemePreference((s) => s.resolved === 'dark')
  const cid = page?.cid
  const key = trackKey ? danmakuPartKey(trackKey, page?.no) : ''
  const sent = useSentDanmaku((s) => s.byTrack[key] ?? EMPTY)

  useEffect(() => {
    if (!enabled || !trackKey) return
    let cancelled = false
    void ipc.danmakuColored(trackKey, cid)
      .then((list) => {
        if (!cancelled) setLoaded({ trackKey, cid, items: toDanmakuItems(list, 'var(--text-1)') })
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [trackKey, cid, enabled])

  const items = loaded && loaded.trackKey === trackKey && loaded.cid === cid ? loaded.items : EMPTY
  const all = useMemo(() => {
    if (!enabled || !trackKey) return EMPTY
    if (sent.length === 0) return items
    return withLocalEchoes(items, sent.map((s) => ({ ...s, mode: 1, own: true })))
  }, [enabled, trackKey, items, sent])
  const filtered = useMemo(() => {
    if (!enabled || !trackKey) return EMPTY
    return filterDanmaku(all, blockWords, blockTypes, { spamShield })
  }, [enabled, trackKey, all, blockWords, blockTypes, spamShield])
  return useMemo(() => {
    if (filtered.length === 0) return EMPTY
    let copy: DanmakuItem[] | null = null
    for (let i = 0; i < filtered.length; i += 1) {
      const item = filtered[i]!
      if (item.color.charCodeAt(0) === 35 && !isReadableDanmakuColor(item.color, darkSurface)) {
        if (copy === null) copy = filtered.slice(0, i)
        copy.push({ ...item, color: 'var(--text-1)' })
      } else if (copy !== null) {
        copy.push(item)
      }
    }
    return copy ?? filtered
  }, [filtered, darkSurface])
}

export const DanmakuLayer = memo(function DanmakuLayer({ items }: { items: DanmakuItem[] }) {
  const enabled = useDanmakuSettings((s) => s.enabled)
  const opacity = useDanmakuSettings((s) => s.opacity)
  const size = useDanmakuSettings((s) => s.size)
  const speed = useDanmakuSettings((s) => s.speed)
  const mergeSame = useDanmakuSettings((s) => s.mergeSame)
  const playbackRate = usePlayerStore((s) => s.snapshot?.speed ?? 1)
  const playing = usePlayerStore((s) => s.snapshot?.phase === 'playing')

  return (
    <DanmakuField
      items={items}
      position={readPlayhead}
      playing={playing}
      enabled={enabled}
      opacity={opacity}
      size={size}
      speed={speed}
      singleLine
      mergeSame={mergeSame}
      playbackRate={playbackRate}
    />
  )
})
