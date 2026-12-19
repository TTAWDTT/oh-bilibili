import { useEffect, useRef } from 'react'
import type { KeyboardEvent, PointerEvent as ReactPointerEvent } from 'react'
import { clamp } from '../lib/format'
import { isImeComposing } from '../lib/ime'

type SliderProps = {
  value: number
  label: string
  step: number
  onChange: (value: number) => void
  onCommit: (value: number) => void
  /** 手势被系统取消或指针捕获丢失：只清预览，不提交。 */
  onCancel?: () => void
  /** 悬停预览；不拖动时才有值，移出轨道为 null。 */
  onHover?: (value: number | null) => void
  /** 读屏读出的实际单位（时间、百分比），而不是 0–100 的比例。 */
  ariaValueText?: string
  disabled?: boolean
  buffered?: number | null
  size?: 'sm' | 'md'
  insetThumb?: boolean
}

/** 拖拽期间只回报 onChange，松手才 onCommit；这样 seek 不会在拖动途中被反复发出。 */
export function Slider({
  value,
  label,
  step,
  onChange,
  onCommit,
  onCancel,
  onHover,
  ariaValueText,
  disabled = false,
  buffered = null,
  size = 'md',
  insetThumb = false,
}: SliderProps) {
  const trackRef = useRef<HTMLDivElement | null>(null)
  const dragging = useRef(false)
  const activePointerId = useRef<number | null>(null)
  const safeValue = Number.isFinite(value) ? clamp(value, 0, 1) : 0
  const stopWindowDrag = useRef<(() => void) | null>(null)

  const clearWindowDrag = (): void => {
    stopWindowDrag.current?.()
    stopWindowDrag.current = null
  }

  useEffect(() => clearWindowDrag, [])

  const ratioAt = (clientX: number): number => {
    const rect = trackRef.current?.getBoundingClientRect()
    if (!rect || rect.width === 0) return 0
    return clamp((clientX - rect.left) / rect.width, 0, 1)
  }

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (disabled || event.button !== 0 || dragging.current) return
    event.preventDefault()
    clearWindowDrag()
    const pointerId = event.pointerId
    activePointerId.current = pointerId
    let captured = false
    try {
      event.currentTarget.setPointerCapture(pointerId)
      captured = true
    } catch {
      // 合成指针事件或窗口失焦时捕获可能失败，改用 window 兜底监听结束本次拖动。
    }
    dragging.current = true
    if (!captured) {
      const onWindowUp = (upEvent: PointerEvent): void => {
        if (!dragging.current || upEvent.pointerId !== pointerId) return
        dragging.current = false
        activePointerId.current = null
        clearWindowDrag()
        onCommit(ratioAt(upEvent.clientX))
      }
      const onWindowCancel = (cancelEvent: Event): void => {
        if (!dragging.current) return
        if (cancelEvent instanceof PointerEvent && cancelEvent.pointerId !== pointerId) return
        dragging.current = false
        activePointerId.current = null
        clearWindowDrag()
        onCancel?.()
      }
      window.addEventListener('pointerup', onWindowUp)
      window.addEventListener('pointercancel', onWindowCancel)
      window.addEventListener('blur', onWindowCancel)
      stopWindowDrag.current = () => {
        window.removeEventListener('pointerup', onWindowUp)
        window.removeEventListener('pointercancel', onWindowCancel)
        window.removeEventListener('blur', onWindowCancel)
      }
    }
    onChange(ratioAt(event.clientX))
  }

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!dragging.current) {
      onHover?.(ratioAt(event.clientX))
      return
    }
    if (activePointerId.current !== event.pointerId) return
    onChange(ratioAt(event.clientX))
  }

  const onPointerUp = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!dragging.current || activePointerId.current !== event.pointerId) return
    dragging.current = false
    activePointerId.current = null
    clearWindowDrag()
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    onCommit(ratioAt(event.clientX))
  }

  const onPointerCancel = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!dragging.current || activePointerId.current !== event.pointerId) return
    dragging.current = false
    activePointerId.current = null
    clearWindowDrag()
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
    onCancel?.()
  }

  const onLostPointerCapture = (event: ReactPointerEvent<HTMLDivElement>): void => {
    if (!dragging.current || activePointerId.current !== event.pointerId) return
    dragging.current = false
    activePointerId.current = null
    clearWindowDrag()
    onCancel?.()
  }

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (disabled || event.metaKey || event.ctrlKey || event.altKey || isImeComposing(event)) return
    const delta = event.shiftKey ? step * 5 : step
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
      event.preventDefault()
      onCommit(clamp(safeValue - delta, 0, 1))
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
      event.preventDefault()
      onCommit(clamp(safeValue + delta, 0, 1))
    } else if (event.key === 'Home') {
      event.preventDefault()
      onCommit(0)
    } else if (event.key === 'End') {
      event.preventDefault()
      onCommit(1)
    }
  }

  return (
    <div
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(safeValue * 100)}
      aria-valuetext={ariaValueText}
      aria-disabled={disabled}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onLostPointerCapture={onLostPointerCapture}
      onPointerLeave={() => {
        if (!dragging.current) onHover?.(null)
      }}
      onKeyDown={onKeyDown}
      className={[
        'group relative flex touch-none items-center rounded-full',
        size === 'sm' ? 'h-4' : 'h-5',
        insetThumb ? 'px-2' : '',
        disabled ? 'cursor-default opacity-45' : 'cursor-pointer',
      ].join(' ')}
    >
      <div ref={trackRef} className="relative h-[3px] w-full rounded-full bg-[var(--line)]">
        {buffered === null ? null : (
          <div
            className="absolute inset-y-0 left-0 rounded-full bg-[color-mix(in_oklab,var(--accent)_22%,var(--line))]"
            style={{ width: `${clamp(buffered, 0, 1) * 100}%` }}
          />
        )}
        <div
          className="absolute inset-y-0 left-0 rounded-full"
          style={{
            width: `${safeValue * 100}%`,
            background: 'var(--accent)',
          }}
        />
        <div
          data-slider-thumb
          className="t pointer-events-none absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-[var(--accent)] bg-[var(--panel)] shadow-sm opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 group-active:opacity-100"
          style={{ left: `${safeValue * 100}%` }}
        />
      </div>
    </div>
  )
}
