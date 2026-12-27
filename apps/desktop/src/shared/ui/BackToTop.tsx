import { useEffect, useRef, useState } from 'react'
import { useAppStore } from '../../app/appStore'
import { Icon } from './Icon'

/**
 * 回到顶部。滚动超过一屏才出现，B 站网页端右下角也是这个行为。
 *
 * 监听容器自己的 scroll 事件，而不是 window：内容区是独立滚动的。
 */
export function BackToTop({ targetId }: { targetId: string }) {
  const [show, setShow] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const view = useAppStore((state) => state.view)

  useEffect(() => {
    let el: HTMLElement | null = null
    const onScroll = (): void => {
      const visible = el !== null && el.scrollTop > el.clientHeight
      if (!visible && buttonRef.current && document.activeElement === buttonRef.current) {
        document.getElementById('main-content')?.focus({ preventScroll: true })
      }
      setShow(visible)
    }
    const bind = (): void => {
      const next = document.getElementById(targetId)
      if (el === next) return
      el?.removeEventListener('scroll', onScroll)
      el = next
      el?.addEventListener('scroll', onScroll, { passive: true })
      onScroll()
    }

    setShow(false)
    bind()
    const main = document.getElementById('main-content')
    const observer = new MutationObserver(bind)
    if (main) observer.observe(main, { childList: true, subtree: true, attributeFilter: ['id'] })
    return () => {
      observer.disconnect()
      el?.removeEventListener('scroll', onScroll)
    }
  }, [targetId, view])

  if (!show) return null

  const onWatch = view.kind === 'watch'

  return (
    <button
      ref={buttonRef}
      type="button"
      aria-label="回到顶部"
      title="回到顶部"
      onClick={() => {
        document.getElementById('main-content')?.focus({ preventScroll: true })
        document.getElementById(targetId)?.scrollTo({ top: 0, behavior: 'smooth' })
      }}
      className={[
        't press group fixed z-30 flex h-10 w-10 items-center overflow-hidden rounded-[8px] border border-[var(--line)] bg-[var(--panel)] text-[var(--text-2)] shadow-md transition-[width,color,border-color]! duration-200! hover:w-[96px] hover:border-[var(--accent)] hover:text-[var(--accent)] focus-visible:w-[96px] focus-visible:border-[var(--accent)] focus-visible:text-[var(--accent)] motion-reduce:transition-none! max-md:bottom-[140px] md:bottom-24',
        onWatch ? 'right-6 xl:right-[calc(var(--rail-w)+2.25rem)]' : 'right-6',
      ].join(' ')}
    >
      <span className="flex h-10 w-10 shrink-0 items-center justify-center">
        <Icon name="rocket" size={17} className="transition-transform duration-200 motion-safe:group-hover:-translate-y-0.5 motion-safe:group-focus-visible:-translate-y-0.5 motion-reduce:transition-none" />
      </span>
      <span className="shrink-0 whitespace-nowrap pr-3 text-[12px] opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-visible:opacity-100 motion-reduce:transition-none">回顶部</span>
    </button>
  )
}
