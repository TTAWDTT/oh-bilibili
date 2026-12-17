/**
 * 音画同步与首帧揭幕的纯状态判定。
 *
 * 硬 seek 会让 MSE 丢掉已缓冲分片、立刻重新拉流，观感是一顿；
 * 只有偏差超过阈值（或短片重播时画面已停在片尾）才 seek，其余用轻微变速追齐。
 */
export const DRIFT_SEEK_MS = 1200
export const DRIFT_NUDGE_MS = 80
export const DRIFT_ALIGNED_MS = 40
export const DRIFT_LAG_SEEK_MS = 1500
export const REPLAY_DRIFT_SEEK_MS = 5000
export const NUDGE_RATIO = 0.06
export const HAVE_CURRENT_DATA = 2

export type VideoSyncInput = {
  videoTimeSec: number
  videoDurationSec: number
  videoPaused: boolean
  videoEnded: boolean
  videoPlaybackRate: number
  playheadMs: number
  speed: number
  nudging: boolean
}

export type VideoSyncDecision =
  | { kind: 'seek-and-play'; targetSec: number; playbackRate: number; nudging: false }
  | { kind: 'pause'; nudging: boolean }
  | { kind: 'adjust'; shouldPlay: boolean; playbackRate: number | null; nudging: boolean }

export function decideVideoSync(input: VideoSyncInput): VideoSyncDecision {
  const {
    videoTimeSec,
    videoDurationSec,
    videoPaused,
    videoEnded,
    videoPlaybackRate,
    playheadMs,
    speed,
    nudging,
  } = input
  const drift = videoTimeSec * 1000 - playheadMs
  const hasDuration = Number.isFinite(videoDurationSec) && videoDurationSec > 0
  const atOrPastVideoEnd = hasDuration && playheadMs >= videoDurationSec * 1000 - DRIFT_NUDGE_MS
  const endedBeforeAudio = videoEnded && hasDuration && !atOrPastVideoEnd

  if (drift > REPLAY_DRIFT_SEEK_MS || endedBeforeAudio) {
    return {
      kind: 'seek-and-play',
      targetSec: Math.max(0, playheadMs / 1000),
      playbackRate: speed,
      nudging: false,
    }
  }
  if (videoEnded) {
    return { kind: 'adjust', shouldPlay: false, playbackRate: null, nudging: false }
  }
  if (drift > DRIFT_SEEK_MS) {
    return { kind: 'pause', nudging }
  }
  if (drift < -DRIFT_LAG_SEEK_MS) {
    if (atOrPastVideoEnd) {
      return { kind: 'adjust', shouldPlay: false, playbackRate: null, nudging: false }
    }
    return {
      kind: 'seek-and-play',
      targetSec: Math.max(0, playheadMs / 1000),
      playbackRate: speed,
      nudging: false,
    }
  }
  const nextNudging = Math.abs(drift) > (nudging ? DRIFT_ALIGNED_MS : DRIFT_NUDGE_MS)
  const wanted = nextNudging ? speed * (1 - Math.sign(drift) * NUDGE_RATIO) : speed
  const playbackRate = Math.abs(videoPlaybackRate - wanted) > 0.001 ? wanted : null
  return { kind: 'adjust', shouldPlay: videoPaused, playbackRate, nudging: nextNudging }
}

export type FirstFrameInput = {
  loaded: boolean
  seeking: boolean
  readyState: number
  currentTime: number
  duration: number
  target: number
  explicit: boolean
}

/**
 * 首帧是否可以安全揭掉封面与上一帧画布。
 *
 * 浏览器按关键帧落位时，`currentTime` 可能比目标早或晚数百毫秒；
 * 但显式回退（如 27s 退到 26s）时，旧目标帧仍不能提前撤掉封面。
 */
export function isFirstFrameReady(input: FirstFrameInput): boolean {
  if (!input.loaded || input.seeking || input.readyState < HAVE_CURRENT_DATA) return false
  const goal =
    Number.isFinite(input.duration) && input.duration > 0
      ? Math.min(input.target, input.duration)
      : input.target
  const offset = input.currentTime - goal
  if (offset < -0.25) return false
  if (input.explicit && offset > 0.5) return false
  return true
}
