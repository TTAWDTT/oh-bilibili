/**
 * 播放位置的真值在声卡侧，UI 只有 10Hz 级别的投影。把最后一次快照当作锚点，
 * 播放中按单调时钟外推，进度条和歌词才不会一格一格地跳。
 */
type Anchor = { position: number; at: number; rate: number; duration: number }

let anchor: Anchor = { position: 0, at: performance.now(), rate: 0, duration: 0 }

// 引擎和前端的单调时钟起点不同。最早到达的心跳给出时钟差的估计。
let clockOffset = Number.POSITIVE_INFINITY

export function syncPlayhead(
  position: number,
  playing: boolean,
  duration: number,
  speed: number,
  sentAtMs?: number,
): void {
  const now = performance.now()
  const rate = playing ? speed : 0
  let corrected = position
  if (sentAtMs !== undefined) {
    const offset = now - sentAtMs
    clockOffset = Math.min(clockOffset, offset)
    const delay = offset - clockOffset
    if (delay < 2000) corrected += delay * rate
  }
  anchor = { position: corrected, at: now, rate, duration }
}

export function readPlayhead(): number {
  if (anchor.rate === 0) return anchor.position
  const next = anchor.position + (performance.now() - anchor.at) * anchor.rate
  return anchor.duration > 0 ? Math.min(next, anchor.duration) : next
}
