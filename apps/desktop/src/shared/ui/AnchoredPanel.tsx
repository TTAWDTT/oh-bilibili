import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { isImeComposing } from '../lib/ime'
import { isTopOverlay } from './dialogStack'
import { shouldDismissOnScroll } from './popoverDismiss'

export type Anchor = { left: number; top: number; anchorTop: number; trigger?: HTMLElement }

export function buttonAnchor(trigger: HTMLButtonElement, width: number): Anchor {
  const rect = trigger.getBoundingClientRect()
  return {
    trigger, left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
    top: rect.bottom + 6, anchorTop: rect.top,
  }
}

export function AnchoredPanel({
  anchor,
  onClose,
  label,
  width = 268,
  children,
}: {
  anchor: Anchor | null
  onClose: () => void
  label: string
  width?: number
  children: ReactNode
}) {
  const panelRef = useRef<HTMLDivElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose
  const [top, setTop] = useState<number | null>(null)
  const hadAnchor = useRef(false)
  const focusBeforeOpen = useRef<HTMLElement | null>(null)
  if (anchor && !hadAnchor.current) {
    focusBeforeOpen.current = document.activeElement as HTMLElement | null
  } else if (!anchor && hadAnchor.current) {
    focusBeforeOpen.current = null
  }
  hadAnchor.current = anchor !== null

  useEffect(() => {
    if (!anchor) return
    const panel = panelRef.current
    const restoreTarget = anchor.trigger ?? focusBeforeOpen.current
    let closedByPointerOutside = false
    const close = (): void => onCloseRef.current()
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return
      if (!isTopOverlay(panelRef.current)) return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    const onScroll = (event: Event): void => {
      if (!shouldDismissOnScroll(event.target, panelRef.current, anchor.trigger)) return
      close()
    }
    const onOutside = (event: PointerEvent): void => {
      const target = event.target
      if (!(target instanceof Node) || panelRef.current?.contains(target) || anchor.trigger?.contains(target)) return
      closedByPointerOutside = true
      close()
    }
    if (anchor.trigger) document.addEventListener('pointerdown', onOutside, true)
    document.addEventListener('keydown', onKey)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('pointerdown', onOutside, true)
      document.removeEventListener('keydown', onKey)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', close)
      const active = document.activeElement
      const lostFocus = !active || active === document.body || (panel !== null && panel.contains(active))
      if (!closedByPointerOutside && lostFocus && restoreTarget?.isConnected) {
        restoreTarget.focus({ preventScroll: true })
      }
    }
  }, [anchor])

  useLayoutEffect(() => {
    if (!anchor) return
    const panel = panelRef.current
    const first = panel?.querySelector<HTMLElement>(
      'button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
    )
    ;(first ?? panel)?.focus({ preventScroll: true })
  }, [anchor])

  useLayoutEffect(() => {
    const panel = panelRef.current
    if (!anchor || !panel) return
    const reposition = (): void => {
      const height = panel.offsetHeight
      const fitsBelow = anchor.top + height <= window.innerHeight - 8
      setTop(fitsBelow ? anchor.top : Math.max(8, anchor.anchorTop - height - 8))
    }
    reposition()
    const observer = new ResizeObserver(reposition)
    observer.observe(panel)
    return () => observer.disconnect()
  }, [anchor])

  if (!anchor) return null

  return (
    <>
      {!anchor.trigger ? <button
        type="button"
        aria-label="关闭"
        tabIndex={-1}
        onClick={onClose}
        className="no-press fixed inset-0 z-40 cursor-default"
      /> : null}
      <div
        ref={panelRef}
        tabIndex={-1}
        onBlur={(event) => {
          if (anchor.trigger && event.relatedTarget && event.relatedTarget !== anchor.trigger && !event.currentTarget.contains(event.relatedTarget)) onClose()
        }}
        role="dialog"
        aria-label={label}
        style={{ left: anchor.left, top: top ?? anchor.top, width }}
        className="floating-panel fixed z-50 max-h-[calc(100vh-16px)] max-w-[calc(100vw-16px)] overflow-y-auto rounded-[8px] border border-[var(--line)] bg-[var(--panel)] shadow-[var(--shadow-popover)]"
      >
        {children}
      </div>
    </>
  )
}
