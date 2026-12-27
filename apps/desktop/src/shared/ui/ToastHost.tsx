import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import type { Toast, ToastTone } from '../../app/appStore'
import { useAppStore } from '../../app/appStore'
import { Icon } from './Icon'
import type { IconName } from './Icon'

const TONE: Record<ToastTone, { icon: IconName; tint: string; edge: string }> = {
  error: { icon: 'alert', tint: 'text-[var(--danger)]', edge: 'border-[var(--danger)]/30' },
  warn: { icon: 'alert', tint: 'text-[var(--warn)]', edge: 'border-[var(--warn)]/30' },
  info: { icon: 'info', tint: 'text-[var(--accent)]', edge: 'border-[var(--accent)]/30' },
  success: { icon: 'check', tint: 'text-[var(--ok)]', edge: 'border-[var(--ok)]/30' },
}

const TOAST_TTL_MS = 5200

function ToastCard({ toast, onDismiss }: { toast: Toast; onDismiss: (id: number) => void }) {
  const remainingRef = useRef(TOAST_TTL_MS)
  const startedRef = useRef<number | null>(null)
  const timerRef = useRef<number | null>(null)
  const hoveredRef = useRef(false)
  const focusedRef = useRef(false)

  const pauseTimer = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
    if (startedRef.current !== null) {
      remainingRef.current = Math.min(TOAST_TTL_MS, Math.max(400, remainingRef.current - (performance.now() - startedRef.current)))
      startedRef.current = null
    }
  }

  const startTimer = () => {
    if (hoveredRef.current || focusedRef.current || timerRef.current !== null) return
    startedRef.current = performance.now()
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      startedRef.current = null
      onDismiss(toast.id)
    }, remainingRef.current)
  }

  useEffect(() => {
    remainingRef.current = TOAST_TTL_MS
    startTimer()
    return pauseTimer
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [toast.id, onDismiss])

  const tone = TONE[toast.tone]
  return (
    <div
      className={`toast-in pointer-events-auto flex items-start gap-2 rounded-[8px] border ${tone.edge} bg-[var(--panel)] px-3 py-2.5 shadow-[var(--shadow-popover)]`}
      role={toast.tone === 'error' ? 'alert' : 'status'}
      onMouseEnter={() => { hoveredRef.current = true; pauseTimer() }}
      onMouseLeave={() => { hoveredRef.current = false; startTimer() }}
      onFocus={() => { focusedRef.current = true; pauseTimer() }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          focusedRef.current = false
          startTimer()
        }
      }}
    >
      {toast.badge ? (
        <img
          src={toast.badge}
          alt=""
          width={28}
          height={28}
          draggable={false}
          className="mt-0.5 h-7 w-7 shrink-0 rounded-[6px] object-contain"
        />
      ) : (
        <span className={`mt-[2px] shrink-0 ${tone.tint}`}>
          <Icon name={tone.icon} size={15} />
        </span>
      )}
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium leading-snug text-[var(--text-1)]">{toast.title}</div>
        {toast.detail ? <div className="mt-0.5 break-words text-[12.5px] leading-snug text-[var(--text-2)]">{toast.detail}</div> : null}
      </div>
      <button
        type="button"
        onClick={() => onDismiss(toast.id)}
        aria-label="关闭提示"
        title="关闭提示"
        className="t press -mr-1 -mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-[4px] text-[var(--text-2)] hover:text-[var(--text-1)]"
      >
        <Icon name="close" size={13} />
      </button>
    </div>
  )
}

export function ToastHost() {
  const toasts = useAppStore((state) => state.toasts)
  const osFullscreen = useAppStore((state) => state.osFullscreen)
  const dismiss = useAppStore((state) => state.dismissToast)

  return createPortal(
    <div
      aria-live="polite"
      aria-relevant="additions text"
      className={`pointer-events-none fixed left-1/2 z-50 flex w-[min(320px,calc(100vw-32px))] -translate-x-1/2 flex-col gap-2 ${
        osFullscreen ? 'top-4' : 'top-[56px]'
      }`}
    >
      {toasts.map((toast) => (
        <ToastCard key={toast.id} toast={toast} onDismiss={dismiss} />
      ))}
    </div>,
    document.body,
  )
}
