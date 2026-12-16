export const OVERLAY_SELECTOR =
  '[role="dialog"]:not([data-hover-card]), [role="menu"], [role="listbox"], [data-search-suggest-panel], [data-shot-menu]'

/**
 * 判断某个浮层/弹窗是不是当前视觉最顶层。
 * 统一用于 Esc 与焦点陷阱，避免关子菜单时顺带把外层 Modal / 舞台 / 抽屉一起关掉。
 */
export function isTopOverlay(el: HTMLElement | null): boolean {
  if (!el || el.getClientRects().length === 0) return false
  const active = document.activeElement
  const elHasFocus = active instanceof Node && el.contains(active)
  const elIsModal = el.getAttribute('aria-modal') === 'true'
  const candidates = [...document.querySelectorAll<HTMLElement>(OVERLAY_SELECTOR)].filter(
    (node) => node.getClientRects().length > 0,
  )
  for (const other of candidates) {
    if (other === el) continue
    if (el.contains(other)) {
      // 非模态浮层（如 AnchoredPanel）内部直接包一层 role="menu" 时，它属于浮层本体而不是叠在上面的子浮层。
      if (!elIsModal && !other.matches('[role="dialog"]')) {
        continue
      }
      return false
    }
    if (other.contains(el)) continue
    const otherIsModal = other.getAttribute('aria-modal') === 'true'
    const otherHasFocus = active instanceof Node && other.contains(active)
    // 同为非模态浮层时，持有焦点的浮层优先（避免顶栏先于正文 DOM 顺序被正文浮层反抢 Esc）。
    if (!elIsModal && !otherIsModal && elHasFocus !== otherHasFocus) {
      if (otherHasFocus) return false
      continue
    }
    if (el.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING) {
      return false
    }
  }
  return true
}
