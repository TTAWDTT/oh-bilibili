import { useEffect } from 'react'
import { usePlayerStore } from '../features/player/playerStore'
import { useDanmakuSettings } from '../features/player/danmakuSettings'
import { readPlayhead } from '../shared/lib/playhead'
import { addCurrentBookmark, handleWatchSeekKey, isWatchPartSwitching, openSubtitleSearch, watchFav } from '../features/watch/watchActions'
import {
  SHORTCUT_ACTIONS,
  isSearchShortcut,
  sameBinding,
  useShortcutSettings,
  type ShortcutBinding,
} from '../features/settings/shortcutSettings'
import { useAppStore } from './appStore'
import { OVERLAY_SELECTOR } from '../shared/ui/dialogStack'

const TEXT_INPUT_TYPES = new Set([
  '',
  'text',
  'search',
  'url',
  'tel',
  'email',
  'password',
  'number',
  'date',
  'time',
  'datetime-local',
  'month',
  'week',
])
const ACTIVATION_INPUT_TYPES = new Set([
  'checkbox',
  'button',
  'submit',
  'reset',
  'file',
  'color',
  'image',
])
const NATIVE_ACTIVATION = new Set(['BUTTON', 'A', 'SUMMARY'])
const ACTIVATION_ROLES = new Set([
  'button',
  'link',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'switch',
  'tab',
  'checkbox',
])

/**
 * 焦点元素自己会不会用空格、方向键或字母键：输入类往里打字，按钮/链接/ARIA 控件由空格/回车原生激活，
 * 单选框与滑块保留方向键原生切换，但不拦截 M/D/F/W 等单键快捷键。
 */
function keyTarget(element: Element | null): 'text' | 'activation' | 'radio' | 'range' | 'other' {
  if (!(element instanceof HTMLElement)) return 'other'
  if (element instanceof HTMLInputElement) {
    if (element.disabled) return 'other'
    const type = (element.type || 'text').toLowerCase()
    if (type === 'range') return 'range'
    if (type === 'radio') return 'radio'
    if (TEXT_INPUT_TYPES.has(type)) return 'text'
    if (ACTIVATION_INPUT_TYPES.has(type)) return 'activation'
    return 'other'
  }
  if (element instanceof HTMLTextAreaElement) {
    return element.disabled ? 'other' : 'text'
  }
  if (
    element.tagName === 'SELECT' ||
    element.isContentEditable ||
    element.getAttribute('role') === 'textbox'
  ) {
    return 'text'
  }
  const role = element.getAttribute('role')
  if (role === 'slider') return 'range'
  if (role === 'radio') return 'radio'
  if (NATIVE_ACTIVATION.has(element.tagName) || (role !== null && ACTIVATION_ROLES.has(role))) {
    return 'activation'
  }
  return 'other'
}

/** 静音前的音量：按 M 恢复时用它，避免恢复成 0。 */

function seekBy(delta: number): void {
  const player = usePlayerStore.getState()
  const duration = player.snapshot?.duration_ms ?? 0
  if (!player.snapshot?.track) return
  const target = readPlayhead() + delta
  const upper = duration > 0 ? duration : target
  void player.seek(Math.min(upper, Math.max(0, target)))
}

/**
 * 全局快捷键。键位存在 shortcutSettings 里，用户可以在设置页改。
 * 放在 window 上而不是某个组件里，这样焦点在页面任何角落都成立。
 */
export function useShortcuts(): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      const target = keyTarget(document.activeElement)
      const plainKey = !event.metaKey && !event.ctrlKey && !event.altKey
      if (plainKey && (
        event.code === 'Tab' ||
        ((target === 'activation' || target === 'radio') && (event.code === 'Space' || event.key === 'Enter')) ||
        (target === 'radio' && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) ||
        (target === 'range' && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown'].includes(event.key))
      )) return

      // 只看真正显示出来的浮层与弹窗：移动端右栏一直挂在 DOM 里（md:hidden），
      // 用 getClientRects 判断可见；听歌舞台本身支持空格/方向键/M/D，排除出 overlayOpen，但计入 modalOpen。
      const app = useAppStore.getState()
      const overlays = [
        ...document.querySelectorAll<HTMLElement>(OVERLAY_SELECTOR),
      ].filter((el) => el.getClientRects().length > 0 && !el.classList.contains('stage'))
      const overlayOpen = overlays.length > 0
      const modalOpen = app.stage || overlays.some((el) => el.getAttribute('aria-modal') === 'true')
      const back = !event.ctrlKey && !event.shiftKey && (
        (event.metaKey && !event.altKey && event.code === 'BracketLeft') ||
        (event.altKey && !event.metaKey && event.code === 'ArrowLeft')
      )
      if (back && !overlayOpen && !modalOpen && target !== 'text') {
        if (app.history.length || app.view.kind === 'watch') {
          event.preventDefault()
          if (!event.repeat) app.goBack()
          return
        }
      }
      const binding: ShortcutBinding = {
        code: event.code,
        meta: event.metaKey,
        ctrl: event.ctrlKey,
        alt: event.altKey,
        shift: event.shiftKey,
      }
      const bindings = useShortcutSettings.getState()
      const action =
        SHORTCUT_ACTIONS.find((candidate) => sameBinding(bindings[candidate], binding)) ??
        (isSearchShortcut(event, bindings.search) ? 'search' : undefined)

      if (event.key === 'Escape') {
        if (app.stage) return
        // 弹窗自己在 Modal 里处理 Esc，这里只负责没有弹窗时的收尾：
        // 先退出全屏，再收右栏。
        if (!overlayOpen) {
          if (app.cinema) {
            app.setCinema(false)
            app.setOsFullscreen(false)
          }
          else app.closeRail()
        }
        return
      }
      if (action === 'search') {
        // 模态或浮层打开时全局快捷键让路，焦点不能穿到遮罩后的搜索框。
        if (modalOpen || overlayOpen || (target === 'text' && !binding.ctrl && !binding.meta)) return
        event.preventDefault()
        app.focusSearch()
        return
      }
      if (!action && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'f') {
        // 只在观看页、没有模态或浮层、焦点不在输入框时才接；别的地方留给系统查找。
        if (modalOpen || overlayOpen || app.view.kind !== 'watch' || target === 'text') return
        if (openSubtitleSearch()) event.preventDefault()
        return
      }
      if (overlayOpen || target === 'text') return

      if (!action) {
        // 没有绑定命中时，/ 仍是观看页的字幕搜索。
        if (event.key === '/' && !app.stage && app.view.kind === 'watch') {
          if (openSubtitleSearch()) event.preventDefault()
        }
        return
      }

      const player = usePlayerStore.getState()
      switch (action) {
        case 'playPause': {
          event.preventDefault()
          if (!isWatchPartSwitching() && player.snapshot?.track) void player.toggle()
          return
        }
        case 'seekBack':
        case 'seekForward': {
          event.preventDefault()
          if (isWatchPartSwitching()) return
          const step = action === 'seekBack' ? -5000 : 5000
          const hold = action === 'seekForward' && plainKey && !binding.shift && event.code === 'ArrowRight'
          if (!handleWatchSeekKey(step, hold)) seekBy(step)
          return
        }
        case 'volumeDown':
        case 'volumeUp': {
          if (!player.snapshot?.track) return
          // 音量跟 B 站播放器一致：上下键各 5%。
          event.preventDefault()
          const step = action === 'volumeUp' ? 0.05 : -0.05
          void player.setVolume(Math.min(1, Math.max(0, (player.snapshot.volume ?? 0) + step)))
          return
        }
        case 'danmaku': {
          event.preventDefault()
          const danmaku = useDanmakuSettings.getState()
          danmaku.setEnabled(!danmaku.enabled)
          return
        }
        case 'mute': {
          if (!player.snapshot?.track) return
          event.preventDefault()
          void player.toggleMute()
          return
        }
        case 'fullscreen':
        case 'webFullscreen': {
          // 只在观看页有意义：其他页面或听歌舞台打开时没有可放大的画面。
          if (app.stage || app.view.kind !== 'watch') return
          event.preventDefault()
          if (action === 'fullscreen') {
            if (app.osFullscreen) {
              app.setCinema(false)
              app.setOsFullscreen(false)
            } else {
              app.setCinema(true)
              app.setOsFullscreen(true)
            }
          } else {
            app.toggleWebFullscreen()
          }
          return
        }
        case 'favorite':
          // 和收藏按钮同一个入口。
          if (app.stage || app.view.kind !== 'watch') return
          event.preventDefault()
          watchFav()
          return
        case 'bookmark':
          if (app.stage || app.view.kind !== 'watch' || event.repeat) return
          event.preventDefault()
          addCurrentBookmark()
          return
      }
    }

    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}
