import type { Flight } from './danmakuMerge'

export type SubtitleBounds = { left: number; right: number; top: number; bottom: number }

export function subtitleMask(bounds: SubtitleBounds): string {
  const { left, right, top, bottom } = bounds
  const fade = 10
  return [
    `linear-gradient(to right, black ${left - fade}px, transparent ${left}px ${right}px, black ${right + fade}px)`,
    `linear-gradient(to bottom, black ${top - fade}px, transparent ${top}px ${bottom}px, black ${bottom + fade}px)`,
    'linear-gradient(rgb(0 0 0 / 18%), rgb(0 0 0 / 18%))',
  ].join(', ')
}

export function subtitleSafeLanes(
  flights: { flight: Flight }[], tops: number[], lineHeight: number, bounds: SubtitleBounds,
): Map<number, number> {
  const moved = new Map<number, number>()
  const vacant = tops.map((top) => top + lineHeight <= bounds.top - 3 || top >= bounds.bottom + 3)
  const safe = vacant.slice()
  for (const { flight } of flights) vacant[flight.lane] = false
  for (const { flight } of flights) {
    if (safe[flight.lane] || (flight.mode !== 4 && flight.mode !== 5)) continue
    const next = flight.mode === 4 ? vacant.lastIndexOf(true) : vacant.indexOf(true)
    if (next < 0) continue
    vacant[next] = false
    moved.set(flight.id, next)
  }
  return moved
}
