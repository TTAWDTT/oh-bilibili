/**
 * 播放位置的真值在声卡侧，UI 只有 10Hz 级别的投影。把最后一次快照当作锚点，
 * 播放中按单调时钟外推，进度条和歌词才不会一格一格地跳。
 */
type Anchor = { position: number; at: number; rate: number; duration: number }

let anchor: Anchor = { position: 0, at: performance.now(), rate: 0, duration: 0 }

// 引擎和前端的单调时钟起点不同。最早到达的心跳给出时钟差的估计。
let clockOffset = Number.POSITIVE_INFINITY
let lastSentSampleAt = Number.NEGATIVE_INFINITY
const MAX_CLOCK_DELAY_MS = 2000
const RECALIBRATE_GAP_MS = 5000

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
    // 睡眠唤醒或长时间没有心跳后，单调时钟差可能向上漂移；重新标定，不再永久锁死在旧最小值。
    if (
      !Number.isFinite(clockOffset) ||
      offset < clockOffset ||
      now - lastSentSampleAt > RECALIBRATE_GAP_MS ||
      offset - clockOffset > MAX_CLOCK_DELAY_MS
    ) {
      clockOffset = offset
    }
    lastSentSampleAt = now
    const delay = offset - clockOffset
    if (delay < MAX_CLOCK_DELAY_MS) corrected += delay * rate
  }
  anchor = { position: corrected, at: now, rate, duration }
}

export function readPlayhead(): number {
  if (anchor.rate === 0) return anchor.position
  const next = anchor.position + (performance.now() - anchor.at) * anchor.rate
  return anchor.duration > 0 ? Math.min(next, anchor.duration) : next
}

/** 仅供单元测试隔离模块级时钟基线。 */
export function resetPlayheadForTest(): void {
  anchor = { position: 0, at: performance.now(), rate: 0, duration: 0 }
  clockOffset = Number.POSITIVE_INFINITY
  lastSentSampleAt = Number.NEGATIVE_INFINITY
}
