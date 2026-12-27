import { useEffect, useRef } from 'react'
import { useAppStore } from './appStore'
import { NowPlayingRail } from '../features/player/NowPlayingRail'
import { Icon } from '../shared/ui/Icon'
import { isImeComposing } from '../shared/lib/ime'
import { isTopOverlay } from '../shared/ui/dialogStack'

/**
 * 移动端的歌词 / 队列面板。
 *
 * 桌面端它是右侧一栏；手机上右侧没有空间，收成从底部升起的抽屉，
 * 高度占九成屏幕，顶部留一个抓手与关闭键——和 B 站 App 的播放页抽屉一致。
 */
export function MobileRailSheet({ tab }: { tab: 'lyrics' | 'queue' }) {
  const closeRail = useAppStore((state) => state.closeRail)
  const setRail = useAppStore((state) => state.setRail)
  const dialogRef = useRef<HTMLDivElement | null>(null)
  const panel = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null
    panel.current?.querySelector<HTMLButtonElement>('button[aria-label="关闭详情"]')?.focus()
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isImeComposing(event) || (event.key !== 'Escape' && event.key !== 'Tab')) return
      if (!isTopOverlay(dialogRef.current)) return
      if (event.key === 'Escape') {
        event.preventDefault()
        closeRail()
        return
      }
      if (!panel.current) return
      const focusable = [...panel.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      )].filter((element) => element.tabIndex >= 0 && element.getClientRects().length > 0)
      const first = focusable[0]
      const last = focusable.at(-1)
      if (!first || !last) return
      const active = document.activeElement
      const outside = !active || !panel.current.contains(active)
      if (event.shiftKey && (outside || active === first)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && (outside || active === last)) {
        event.preventDefault()
        first.focus()
      }
    }
    const dialog = dialogRef.current
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      const active = document.activeElement
      if (previous?.isConnected && (!active || active === document.body || dialog?.contains(active))) {
        previous.focus()
      }
    }
  }, [closeRail])

  return (
    <div ref={dialogRef} className="fixed inset-0 z-40 xl:hidden" role="dialog" aria-modal="true" aria-label="播放详情">
      <button
        type="button"
        aria-label="关闭"
        tabIndex={-1}
        onClick={closeRail}
        className="absolute inset-0 cursor-default bg-[var(--backdrop)] backdrop-blur-[2px]"
      />
      <div
        ref={panel}
        className="absolute inset-x-0 bottom-0 top-[10%] flex flex-col overflow-hidden rounded-t-[14px] border-t border-[var(--line)] bg-[var(--panel)] shadow-[var(--shadow-popover)]"
      >
        <div className="flex shrink-0 items-center justify-between border-b border-hairline px-3 py-2">
          <span aria-hidden className="h-1 w-9 rounded-full bg-[var(--line)]" />
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setRail('lyrics')}
              aria-pressed={tab === 'lyrics'}
              className={[
                't rounded-[4px] px-2 py-1 text-[13px]',
                tab === 'lyrics' ? 'text-[var(--accent)]' : 'text-[var(--text-3)]',
              ].join(' ')}
            >
              歌词
            </button>
            <button
              type="button"
              onClick={() => setRail('queue')}
              aria-pressed={tab === 'queue'}
              className={[
                't rounded-[4px] px-2 py-1 text-[13px]',
                tab === 'queue' ? 'text-[var(--accent)]' : 'text-[var(--text-3)]',
              ].join(' ')}
            >
              队列
            </button>
          </div>
          <button
            type="button"
            aria-label="关闭详情"
            title="关闭详情"
            onClick={closeRail}
            className="t flex h-7 w-7 items-center justify-center rounded-[4px] text-[var(--text-3)] hover:text-[var(--text-1)]"
          >
            <Icon name="close" size={15} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-hidden">
          <NowPlayingRail tab={tab} hideHeader />
        </div>
      </div>
    </div>
  )
}
