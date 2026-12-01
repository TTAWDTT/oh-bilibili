import { useEffect, useRef, useState } from 'react'
import { clamp } from '../../shared/lib/format'

type TimeWindow = { start: number; end: number }

export function useTimelineZoom(duration: number, pageKey: string, dragging: boolean) {
  const timelineRef = useRef<HTMLDivElement>(null)
  const [zoom, setZoom] = useState<TimeWindow | null>(null)
  const start = zoom?.start ?? 0
  const end = zoom?.end ?? duration
  const span = end - start

  useEffect(() => {
    setZoom(null)
  }, [pageKey, duration])

  useEffect(() => {
    const rail = timelineRef.current
    if (!rail || duration < 90_000) return

    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey || !event.deltaY) return
      event.preventDefault()
      if (dragging) return
      const box = rail.getBoundingClientRect()
      const pointer = clamp((event.clientX - box.left) / box.width, 0, 1)
      const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? box.width : 1)
      setZoom((previous) => {
        const from = previous?.start ?? 0
        const width = (previous?.end ?? duration) - from
        const next = Math.round(clamp(width * 2 ** clamp(pixels / 100, -3, 3), 30_000, duration))
        if (next === duration) return null
        const left = clamp(Math.round(from + pointer * (width - next)), 0, duration - next)
        return { start: left, end: left + next }
      })
    }
    // React 的 wheel 监听是被动的，缩放时要能拦住整页滚动。
    rail.addEventListener('wheel', onWheel, { passive: false })
    return () => rail.removeEventListener('wheel', onWheel)
  }, [duration, dragging])

  return {
    timelineRef, start, end, span, zoomed: zoom !== null,
    reset: () => setZoom(null),
    timeAt: (ratio: number) => start + ratio * span,
    ratioAt: (time: number) => clamp((time - start) / Math.max(1, span), 0, 1),
  }
}
