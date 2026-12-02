import { getCurrentWindow } from '@tauri-apps/api/window'
import type { MouseEvent } from 'react'

export function dragTitleBar(event: MouseEvent<HTMLElement>): void {
  if (event.button !== 0 || !(event.target instanceof Element)) return
  if (event.target.closest('button, input, textarea, select, a, [role="button"], [role="dialog"], [contenteditable="true"]')) return
  event.preventDefault()
  const appWindow = getCurrentWindow()
  if (event.detail === 2) void appWindow.toggleMaximize()
  else void appWindow.startDragging()
}
