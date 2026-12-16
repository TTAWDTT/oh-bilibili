import { getCurrentWindow, PhysicalPosition } from '@tauri-apps/api/window'
import type { MouseEvent } from 'react'
import { isMacOS } from './runtime'

export function dragTitleBar(event: MouseEvent<HTMLElement>): void {
  if (event.button !== 0 || !(event.target instanceof Element)) return
  if (event.target.closest('button, input, textarea, select, a, form, [role="button"], [role="dialog"], [role="listbox"], [role="menu"], [data-search-suggest-panel], [contenteditable="true"]')) return
  event.preventDefault()
  const appWindow = getCurrentWindow()
  if (event.detail === 2) {
    void appWindow.toggleMaximize()
    return
  }
  if (isMacOS) watchMacDrag(event.screenX, event.screenY)
  void appWindow.startDragging()
}

// WebKit 异步发出拖窗命令时，AppKit 的按下事件可能已经结束。此时 startDragging 成功返回，窗口却留在原地。
function watchMacDrag(startX: number, startY: number) {
  const appWindow = getCurrentWindow()
  const origin = Promise.all([appWindow.outerPosition(), appWindow.scaleFactor(), appWindow.isMaximized()])
  const listeners = new AbortController()
  const stop = () => listeners.abort()
  let fallback: Promise<boolean> | undefined
  function move(event: PointerEvent) {
    const dx = event.screenX - startX
    const dy = event.screenY - startY
    if (!fallback && Math.max(Math.abs(dx), Math.abs(dy)) < 2) return
    fallback ??= origin.then(async ([p, , maximized]) => {
      if (maximized) return false
      const current = await appWindow.outerPosition()
      return p.x === current.x && p.y === current.y
    })
    void Promise.all([fallback, origin]).then(([manual, [p, scale]]) => {
      if (manual) return appWindow.setPosition(new PhysicalPosition(
        Math.round(p.x + dx * scale), Math.round(p.y + dy * scale),
      ))
    })
  }
  const { signal } = listeners
  window.addEventListener('pointermove', move, { signal })
  window.addEventListener('pointerup', event => { move(event); stop() }, { signal })
  window.addEventListener('pointercancel', stop, { signal })
  window.addEventListener('blur', stop, { signal })
}
