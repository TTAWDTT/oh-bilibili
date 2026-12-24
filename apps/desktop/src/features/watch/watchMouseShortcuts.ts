import { useEffect, useEffectEvent } from 'react'
import { create } from 'zustand'
import { readMigratedStorage } from '../../shared/lib/storage.ts'

export const mouseActions = {
  system: '系统默认',
  seekBack: '快退 5 秒',
  seekForward: '快进 30 秒',
  subtitles: '开关字幕',
} as const

export type MouseAction = keyof typeof mouseActions
type Side = 'back' | 'forward'
type MouseSettings = Record<Side, MouseAction> & { setAction: (side: Side, action: MouseAction) => void }
const storageKey = 'oh-bilibili:mouse-shortcut:'
const legacyStorageKey = 'bilimusic.mouseShortcut.'

export function isMouseAction(value: string | null): value is MouseAction {
  return value !== null && Object.hasOwn(mouseActions, value)
}

function load(side: Side): MouseAction {
  const value = readMigratedStorage(storageKey + side, legacyStorageKey + side)
  return isMouseAction(value) ? value : 'system'
}

export const useMouseShortcuts = create<MouseSettings>((set) => ({
  back: load('back'),
  forward: load('forward'),
  setAction: (side, action) => {
    set({ [side]: action })
    try {
      localStorage.setItem(storageKey + side, action)
    } catch {
      // 保留本次的选择。
    }
  },
}))

export function useWatchMouseShortcuts(perform: (action: Exclude<MouseAction, 'system'>) => void) {
  const onMouse = useEffectEvent((event: MouseEvent) => {
    if (event.button !== 3 && event.button !== 4) return
    const action = useMouseShortcuts.getState()[event.button === 3 ? 'back' : 'forward']
    if (action === 'system') return
    const focused = document.activeElement
    if (focused?.closest('input, textarea') || (focused instanceof HTMLElement && focused.isContentEditable)) return
    const dialogs = document.querySelectorAll('[role="dialog"], [aria-modal="true"]')
    if ([...dialogs].some((dialog) => dialog.getClientRects().length > 0)) return
    event.preventDefault()
    event.stopPropagation()
    // 一次侧键操作还会派发 mouseup 和 auxclick，只在 pointerup 执行动作。
    if (event.type === 'pointerup') perform(action)
  })
  useEffect(() => {
    const events = ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'auxclick'] as const
    for (const name of events) window.addEventListener(name, onMouse, true)
    return () => {
      for (const name of events) window.removeEventListener(name, onMouse, true)
    }
  }, [])
}
