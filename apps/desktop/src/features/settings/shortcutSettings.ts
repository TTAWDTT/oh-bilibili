import { create } from 'zustand'
import { isMacOS } from '../../shared/lib/runtime.ts'
import { readMigratedStorage } from '../../shared/lib/storage.ts'

export type ShortcutAction =
  | 'playPause'
  | 'seekBack'
  | 'seekForward'
  | 'volumeDown'
  | 'volumeUp'
  | 'danmaku'
  | 'mute'
  | 'fullscreen'
  | 'webFullscreen'
  | 'favorite'
  | 'bookmark'
  | 'search'

export type ShortcutBinding = {
  code: string
  meta: boolean
  ctrl: boolean
  alt: boolean
  shift: boolean
}

export const SHORTCUT_ACTIONS: readonly ShortcutAction[] = [
  'playPause',
  'seekBack',
  'seekForward',
  'volumeDown',
  'volumeUp',
  'danmaku',
  'mute',
  'fullscreen',
  'webFullscreen',
  'favorite',
  'bookmark',
  'search',
]

/** 顶栏搜索默认跟平台走：Mac 是 ⌘K，其余是 Ctrl+K。 */
export const DEFAULT_BINDINGS: Record<ShortcutAction, ShortcutBinding> = {
  playPause: { code: 'Space', meta: false, ctrl: false, alt: false, shift: false },
  seekBack: { code: 'ArrowLeft', meta: false, ctrl: false, alt: false, shift: false },
  seekForward: { code: 'ArrowRight', meta: false, ctrl: false, alt: false, shift: false },
  volumeDown: { code: 'ArrowDown', meta: false, ctrl: false, alt: false, shift: false },
  volumeUp: { code: 'ArrowUp', meta: false, ctrl: false, alt: false, shift: false },
  danmaku: { code: 'KeyD', meta: false, ctrl: false, alt: false, shift: false },
  mute: { code: 'KeyM', meta: false, ctrl: false, alt: false, shift: false },
  fullscreen: { code: 'KeyF', meta: false, ctrl: false, alt: false, shift: false },
  webFullscreen: { code: 'KeyW', meta: false, ctrl: false, alt: false, shift: false },
  favorite: { code: 'KeyE', meta: false, ctrl: false, alt: false, shift: false },
  bookmark: { code: 'KeyB', meta: false, ctrl: false, alt: false, shift: false },
  search: { code: 'KeyK', meta: isMacOS, ctrl: !isMacOS, alt: false, shift: false },
}

const KEY = 'oh-bilibili:shortcuts'
const LEGACY_KEY = 'bilimusic.shortcuts'

const CODE_LABELS: Record<string, string> = {
  Space: '空格',
  ArrowLeft: '←',
  ArrowRight: '→',
  ArrowUp: '↑',
  ArrowDown: '↓',
  Slash: '/',
  Comma: ',',
  Period: '.',
  Semicolon: ';',
  Quote: "'",
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Minus: '-',
  Equal: '=',
  Backquote: '`',
  Enter: '回车',
  Tab: 'Tab',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  Delete: 'Delete',
  Insert: 'Insert',
}

/** 物理键位转显示名；认不出的 code 原样显示，至少用户知道按的是哪个键。 */
export function codeLabel(code: string): string {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3)
  if (/^Digit\d$/.test(code)) return code.slice(5)
  if (/^F([1-9]|1[0-2])$/.test(code)) return code
  return CODE_LABELS[code] ?? code
}

export function bindingLabel(binding: ShortcutBinding, isMac: boolean): string {
  const parts: string[] = []
  if (binding.ctrl) parts.push(isMac ? '⌃' : 'Ctrl')
  if (binding.alt) parts.push(isMac ? '⌥' : 'Alt')
  if (binding.shift) parts.push(isMac ? '⇧' : 'Shift')
  if (binding.meta) parts.push(isMac ? '⌘' : 'Win')
  parts.push(codeLabel(binding.code))
  return parts.join(isMac ? '' : '+')
}

const MODIFIER_CODES = new Set([
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
])

export function isModifierOnly(code: string): boolean {
  return MODIFIER_CODES.has(code)
}

export function sameBinding(a: ShortcutBinding, b: ShortcutBinding): boolean {
  return a.code === b.code && a.meta === b.meta && a.ctrl === b.ctrl && a.alt === b.alt && a.shift === b.shift
}

/**
 * 顶栏搜索同时接 ⌘ 和 Ctrl：改造前两个键都生效，Windows 键盘接 Mac 时也还能用。
 * 只对搜索动作放宽，别的动作仍按精确组合匹配。
 */
export function isSearchShortcut(event: KeyboardEvent, binding: ShortcutBinding): boolean {
  if (event.code !== binding.code) return false
  if (event.altKey !== binding.alt || event.shiftKey !== binding.shift) return false
  return sameBinding(binding, DEFAULT_BINDINGS.search) && event.metaKey !== event.ctrlKey
}

type ShortcutSettings = Record<ShortcutAction, ShortcutBinding> & {
  setBinding: (action: ShortcutAction, binding: ShortcutBinding) => ShortcutAction | null
  reset: () => void
}

/** 只挑要落盘的绑定，store 上的方法不进 localStorage。 */
export function bindingsOf(state: ShortcutSettings): Record<ShortcutAction, ShortcutBinding> {
  const bindings = {} as Record<ShortcutAction, ShortcutBinding>
  for (const action of SHORTCUT_ACTIONS) bindings[action] = state[action]
  return bindings
}

function readBinding(value: unknown, fallback: ShortcutBinding): ShortcutBinding {
  if (!value || typeof value !== 'object') return { ...fallback }
  const raw = value as Record<string, unknown>
  if (typeof raw.code !== 'string' || raw.code.length === 0) return { ...fallback }
  return {
    code: raw.code,
    meta: raw.meta === true,
    ctrl: raw.ctrl === true,
    alt: raw.alt === true,
    shift: raw.shift === true,
  }
}

function load(): Record<ShortcutAction, ShortcutBinding> {
  const bindings = { ...DEFAULT_BINDINGS }
  try {
    const raw = readMigratedStorage(KEY, LEGACY_KEY)
    if (!raw) return bindings
    const stored = JSON.parse(raw) as Record<string, unknown>
    for (const action of SHORTCUT_ACTIONS) {
      bindings[action] = readBinding(stored[action], DEFAULT_BINDINGS[action])
    }
  } catch {
    // 读不到就用默认值，不值得为它中断启动
  }
  return bindings
}

function save(state: ShortcutSettings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(bindingsOf(state)))
  } catch {
    // 隐私模式下写不进去，忽略
  }
}

const initial = load()

export const useShortcutSettings = create<ShortcutSettings>((set, get) => ({
  ...initial,
  setBinding: (action, binding) => {
    const current = bindingsOf(get())
    const conflict = SHORTCUT_ACTIONS.find(
      (other) => other !== action && sameBinding(current[other], binding),
    )
    const next = { ...current, [action]: binding }
    if (conflict) next[conflict] = current[action]
    set(next)
    save(get())
    return conflict ?? null
  },
  reset: () => {
    set({ ...DEFAULT_BINDINGS })
    save(get())
  },
}))

export function useShortcutLabel(action: ShortcutAction): string {
  return useShortcutSettings((state) => bindingLabel(state[action], isMacOS))
}
