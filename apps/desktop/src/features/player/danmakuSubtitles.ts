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
  let hasPinned = false
  for (let i = 0; i < flights.length; i += 1) {
    const mode = flights[i]!.flight.mode
    if (mode === 4 || mode === 5) {
      hasPinned = true
      break
    }
  }
  if (!hasPinned) return new Map()

  const laneCount = tops.length
  const safe = new Uint8Array(laneCount)
  const vacant = new Uint8Array(laneCount)
  for (let i = 0; i < laneCount; i += 1) {
    const top = tops[i]!
    const isSafe = top + lineHeight <= bounds.top - 3 || top >= bounds.bottom + 3 ? 1 : 0
    safe[i] = isSafe
    vacant[i] = isSafe
  }
  for (let i = 0; i < flights.length; i += 1) {
    const lane = flights[i]!.flight.lane
    if (lane >= 0 && lane < laneCount) vacant[lane] = 0
  }
  let moved: Map<number, number> | null = null
  for (let i = 0; i < flights.length; i += 1) {
    const flight = flights[i]!.flight
    if (safe[flight.lane] || (flight.mode !== 4 && flight.mode !== 5)) continue
    let next = -1
    if (flight.mode === 4) {
      for (let lane = laneCount - 1; lane >= 0; lane -= 1) {
        if (vacant[lane]) {
          next = lane
          break
        }
      }
    } else {
      for (let lane = 0; lane < laneCount; lane += 1) {
        if (vacant[lane]) {
          next = lane
          break
        }
      }
    }
    if (next < 0) continue
    vacant[next] = 0
    if (moved === null) moved = new Map()
    moved.set(flight.id, next)
  }
  return moved ?? new Map()
}
