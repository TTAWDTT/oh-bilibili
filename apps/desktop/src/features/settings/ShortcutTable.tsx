import { useEffect, useState } from 'react'
import { toastDone } from '../../app/notice'
import { isMacOS } from '../../shared/lib/runtime'
import {
  DEFAULT_BINDINGS,
  bindingLabel,
  isModifierOnly,
  useShortcutSettings,
  type ShortcutAction,
} from './shortcutSettings'

const ROWS: ReadonlyArray<{ action: ShortcutAction; label: string; detail: string }> = [
  { action: 'playPause', label: '播放 / 暂停', detail: '输入框里不触发，不会打断打字' },
  { action: 'seekBack', label: '快退 5 秒', detail: '焦点在进度条上时交给滑块处理' },
  { action: 'seekForward', label: '快进 5 秒', detail: '焦点在进度条上时交给滑块处理' },
  { action: 'volumeDown', label: '音量 -5%', detail: '和 B 站播放器同一档步长' },
  { action: 'volumeUp', label: '音量 +5%', detail: '和 B 站播放器同一档步长' },
  { action: 'danmaku', label: '开关弹幕', detail: '设置会记住，重开还是这个状态' },
  { action: 'mute', label: '静音 / 恢复', detail: '再按一次回到静音前的音量' },
  { action: 'fullscreen', label: '全屏播放', detail: '窗口进系统全屏' },
  { action: 'webFullscreen', label: '网页全屏', detail: '只铺满窗口，不切系统全屏' },
  { action: 'favorite', label: '收藏', detail: '输入框和弹窗里不触发' },
  { action: 'bookmark', label: '记下当前时间', detail: '输入框和弹窗里不触发' },
  { action: 'search', label: '聚焦搜索框', detail: '任何页面都直接回到搜索' },
]

function rowLabel(action: ShortcutAction): string {
  return ROWS.find((row) => row.action === action)?.label ?? action
}

/** 快捷键写进设置页而不是藏在文档里，用户找不到的快捷键等于没有。 */
export function ShortcutTable() {
  const bindings = useShortcutSettings()
  const setBinding = useShortcutSettings((state) => state.setBinding)
  const reset = useShortcutSettings((state) => state.reset)
  const [listening, setListening] = useState<ShortcutAction | null>(null)

  useEffect(() => {
    if (!listening) return
    const onKey = (event: KeyboardEvent): void => {
      // 捕获阶段先停掉传播，按下的键不会顺手触发它原来的全局动作。
      event.preventDefault()
      event.stopPropagation()
      if (event.code === 'Escape') {
        setListening(null)
        return
      }
      if (event.code === 'Backspace' || event.code === 'Delete') {
        const conflict = setBinding(listening, DEFAULT_BINDINGS[listening])
        if (conflict) toastDone(`已和「${rowLabel(conflict)}」交换`)
        setListening(null)
        return
      }
      if (isModifierOnly(event.code) || event.isComposing || !event.code) return
      if (event.code === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey) {
        toastDone('Tab 用于切换焦点，请选其他键')
        return
      }
      const conflict = setBinding(listening, {
        code: event.code,
        meta: event.metaKey,
        ctrl: event.ctrlKey,
        alt: event.altKey,
        shift: event.shiftKey,
      })
      if (conflict) toastDone(`已和「${rowLabel(conflict)}」交换`)
      setListening(null)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [listening, setBinding])

  return (
    <div>
      <table className="w-full border-collapse text-left">
        <caption className="sr-only">键盘快捷键</caption>
        <tbody>
          {ROWS.map((row) => {
            const isListening = listening === row.action
            return (
              <tr
                key={row.action}
                data-shortcut-action={row.action}
                className="border-t border-hairline first:border-t-0"
              >
                <td className="w-[76px] py-1 pr-3 align-middle sm:w-[88px] sm:pr-4">
                  {isListening ? (
                    <span className="text-[12px] text-[var(--accent)]">按下组合键…</span>
                  ) : (
                    <kbd className="kbd">{bindingLabel(bindings[row.action], isMacOS)}</kbd>
                  )}
                </td>
                <td className="w-[116px] py-1 pr-3 align-middle text-[14px] text-[var(--text-1)] sm:w-[168px] sm:pr-4">
                  {row.label}
                </td>
                <td className="hidden py-1 align-middle text-[12px] text-[var(--text-2)] sm:table-cell">
                  {row.detail}
                </td>
                <td className="w-[52px] py-1 text-right align-middle">
                  <button
                    type="button"
                    data-shortcut-edit={row.action}
                    aria-label={`${isListening ? '取消修改' : '修改'}「${row.label}」快捷键`}
                    onClick={() => setListening(isListening ? null : row.action)}
                    className={`t press text-[12px] ${
                      isListening ? 'text-[var(--accent)]' : 'text-[var(--text-2)] hover:text-[var(--accent)]'
                    }`}
                  >
                    {isListening ? '取消' : '修改'}
                  </button>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <button
        type="button"
        data-shortcut-reset
        onClick={() => { setListening(null); reset() }}
        className="t press mt-3 text-[12px] text-[var(--text-2)] hover:text-[var(--accent)]"
      >
        恢复默认
      </button>
    </div>
  )
}
