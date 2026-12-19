import { getCurrentWindow, PhysicalPosition } from '@tauri-apps/api/window'
import type { MouseEvent } from 'react'
import { isMacOS } from './runtime'

export function dragTitleBar(event: MouseEvent<HTMLElement>): void {
  if (event.button !== 0 || !(event.target instanceof Element)) return
  if (event.target.closest('button, input, textarea, select, a, form, [role="button"], [role="dialog"], [role="listbox"], [role="menu"], [data-search-suggest-panel], [contenteditable="true"]')) return
  event.preventDefault()
  const appWindow = getCurrentWindow()
  if (event.detail === 2) {
    void appWindow.toggleMaximize().catch(() => {})
    return
  }
  if (isMacOS) watchMacDrag(event.screenX, event.screenY)
  void appWindow.startDragging().catch(() => {})
}

// WebKit 异步发出拖窗命令时，AppKit 的按下事件可能已经结束。此时 startDragging 成功返回，窗口却留在原地。
function watchMacDrag(startX: number, startY: number) {
  const appWindow = getCurrentWindow()
  const origin = Promise.all([appWindow.outerPosition(), appWindow.scaleFactor(), appWindow.isMaximized()]).catch(() => null)
  const listeners = new AbortController()
  let active = true
  let cancelled = false
  const stop = (cancel = false) => {
    active = false
    if (cancel) cancelled = true
    listeners.abort()
  }
  let fallback: Promise<boolean> | undefined
  function move(event: PointerEvent, isFinal = false) {
    const dx = event.screenX - startX
    const dy = event.screenY - startY
    if (!fallback && Math.max(Math.abs(dx), Math.abs(dy)) < 2) return
    fallback ??= origin.then(async (initial) => {
      if (!initial || initial[2] || cancelled) return false
      const current = await appWindow.outerPosition()
      return initial[0].x === current.x && initial[0].y === current.y
    }).catch(() => false)
    void Promise.all([fallback, origin]).then(([manual, initial]) => {
      if (manual && initial && !cancelled && (active || isFinal)) return appWindow.setPosition(new PhysicalPosition(
        Math.round(initial[0].x + dx * initial[1]), Math.round(initial[0].y + dy * initial[1]),
      ))
    }).catch(() => {})
  }
  const { signal } = listeners
  window.addEventListener('pointermove', (event) => move(event), { signal })
  window.addEventListener('pointerup', (event) => { move(event, true); stop(false) }, { signal })
  window.addEventListener('pointercancel', () => stop(true), { signal })
  window.addEventListener('blur', () => stop(true), { signal })
}
