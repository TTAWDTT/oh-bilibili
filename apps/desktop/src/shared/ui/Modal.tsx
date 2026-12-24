import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { isImeComposing } from '../lib/ime'
import { Icon } from './Icon'
import { isTopOverlay } from './dialogStack'

type ModalProps = {
  open: boolean
  title: string
  description: string | null
  onClose: () => void
  children: ReactNode
  width?: string
}

export function Modal({ open, title, description, onClose, children, width = 'max-w-md' }: ModalProps) {
  const panelRef = useRef<HTMLDivElement | null>(null)
  const closeRef = useRef(onClose)

  useEffect(() => {
    closeRef.current = onClose
  }, [onClose])

  /** 打开那一刻的焦点。effect 跑的时候 autoFocus 子元素已经抢走焦点，所以要在这之前记。 */
  const wasOpen = useRef(false)
  const focusBeforeOpen = useRef<HTMLElement | null>(null)
  if (open && !wasOpen.current) focusBeforeOpen.current = document.activeElement as HTMLElement | null
  wasOpen.current = open

  useEffect(() => {
    if (!open) return
    // 关闭后把焦点还回去，键盘用户不会「跳到页面顶部」
    const previous = focusBeforeOpen.current

    const focusables = (): HTMLElement[] => {
      const panel = panelRef.current
      if (!panel) return []
      return [...panel.querySelectorAll<HTMLElement>('a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])')]
        .filter((el) => !el.hasAttribute('disabled') && el.tabIndex >= 0 && el.getClientRects().length > 0)
    }

    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isImeComposing(event) || (event.key !== 'Escape' && event.key !== 'Tab')) return
      if (!isTopOverlay(panelRef.current)) return
      if (event.key === 'Escape') {
        event.preventDefault()
        closeRef.current()
        return
      }
      // 焦点陷阱：Tab 走到两端就绕回，不会跑到弹窗后面的页面上
      const list = focusables()
      if (list.length === 0) {
        event.preventDefault()
        panelRef.current?.focus()
        return
      }
      const first = list[0]
      const last = list[list.length - 1]
      const active = document.activeElement as HTMLElement | null
      const inside = panelRef.current?.contains(active) ?? false
      if (!inside) {
        event.preventDefault()
        ;(event.shiftKey ? last : first)?.focus()
        return
      }
      if (event.shiftKey && (active === first || active === panelRef.current)) {
        event.preventDefault()
        last?.focus()
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first?.focus()
      }
    }

    document.addEventListener('keydown', onKey)
    // 子元素带 autoFocus 时 React 已经聚焦好了，别再把焦点抢回面板本身。
    const timer = window.setTimeout(() => {
      if (!panelRef.current?.contains(document.activeElement)) panelRef.current?.focus({ preventScroll: true })
    }, 0)
    const panel = panelRef.current
    return () => {
      document.removeEventListener('keydown', onKey)
      window.clearTimeout(timer)
      const active = document.activeElement
      const lostFocus = !active || active === document.body || (panel !== null && panel.contains(active))
      if (lostFocus && previous?.isConnected) {
        previous.focus({ preventScroll: true })
      }
    }
  }, [open])

  if (!open) return null

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-6">
      <button
        type="button"
        aria-label="关闭遮罩"
        tabIndex={-1}
        onClick={onClose}
        className="t absolute inset-0 cursor-default bg-[var(--backdrop)] backdrop-blur-[3px]"
      />
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        /* ui.css 的 :focus-visible 未进 @layer，会覆盖 Tailwind v4 工具类；WKWebView 会在
           programmatic focus 上触发它。用行内 outline:none 只消掉容器外框，不伤内部焦点环。 */
        style={{ outline: 'none' }}
        /* 窗口矮的时候整块要能压缩：内容在 body 里滚，标题与关闭键始终留在视口内。 */
        className={`modal-panel relative flex max-h-[calc(100vh-3rem)] w-full flex-col ${width} rounded-[10px] border border-[var(--line)] bg-[var(--panel)] shadow-[var(--shadow-popover)]`}
      >
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-hairline px-5 py-4">
          <div className="min-w-0">
            <h2 className="text-[18px] font-semibold text-[var(--text-1)]">{title}</h2>
            {description ? <p className="mt-1 max-w-lg text-[13px] leading-relaxed text-[var(--text-3)]">{description}</p> : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            title="关闭（Esc）"
            className="t press -mr-1 rounded-[4px] p-1.5 text-[var(--text-3)] hover:bg-[var(--hover)] hover:text-[var(--text-1)]"
          >
            <Icon name="close" size={16} />
          </button>
        </div>
        <div className="min-h-0 overflow-y-auto px-5 py-4">{children}</div>
      </div>
    </div>,
    document.body,
  )
}
