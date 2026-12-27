import type { WireError } from '../shared/lib/contract'
import { describeWireError, toWireError } from '../shared/lib/errors'
import type { ToastTone } from './appStore'
import { useAppStore } from './appStore'

const TONE: Record<WireError['class'], ToastTone> = {
  retryable: 'warn',
  rate_limited: 'warn',
  needs_login: 'info',
  input: 'warn',
  internal: 'error',
}

const PLAYBACK_OPS = new Set([
  '播放',
  '开始播放',
  '播放控制',
  '重新播放',
  '下一首',
  '上一首',
  '播放下一首',
  '重播当前曲目',
])
const DEDUP_WINDOW_MS = 1500
let recentToast: { key: string; at: number } | null = null

export function toastWire(error: WireError, op: string): void {
  const wire = toWireError(error)
  const { title, detail } = describeWireError(wire)
  const scope = PLAYBACK_OPS.has(op) ? 'playback' : op
  const key = `${scope}\0${wire.class}\0${title}\0${detail}`
  const now = Date.now()
  if (recentToast && recentToast.key === key && now - recentToast.at < DEDUP_WINDOW_MS) {
    return
  }
  recentToast = { key, at: now }
  useAppStore.getState().pushToast(TONE[wire.class], title, `${op}：${detail}`)
}

export function toastFailure(op: string, cause: unknown): void {
  toastWire(toWireError(cause), op)
}

export function toastDone(title: string, detail: string | null = null, badge?: string): void {
  useAppStore.getState().pushToast('success', title, detail, badge)
}

export function toastWarn(title: string, detail: string): void {
  useAppStore.getState().pushToast('warn', title, detail)
}

export function toastInfo(title: string, detail: string | null = null): void {
  useAppStore.getState().pushToast('info', title, detail)
}
