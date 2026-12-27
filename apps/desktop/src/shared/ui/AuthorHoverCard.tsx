import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { AuthSnapshot, Followed } from '../lib/contract'
import { formatCount } from '../lib/format'
import * as ipc from '../lib/ipc'
import type { AuthorCard } from '../lib/ipc'
import { useAuthStore } from '../../features/auth/authStore'
import { Avatar } from './Avatar'
import { Icon } from './Icon'
import { LevelBadge } from './LevelBadge'
import { shouldDismissOnScroll } from './popoverDismiss'

const MAX_HOVER_CARDS = 100
const HOVER_CARD_TTL_MS = 5 * 60 * 1000

type CachedCard = {
  promise: Promise<AuthorCard>
  value?: AuthorCard
  expiresAt: number
}

const cards = new Map<number, CachedCard>()
let cardsGeneration = 0

function authAccountKey(auth: AuthSnapshot | null): number | null {
  return auth?.logged_in ? (auth.user?.mid ?? -1) : null
}

useAuthStore.subscribe((next, previous) => {
  if (authAccountKey(next.auth) !== authAccountKey(previous.auth)) {
    cardsGeneration += 1
    cards.clear()
  }
})

function peekAuthorCard(mid: number): AuthorCard | undefined {
  const existing = cards.get(mid)
  if (!existing) return undefined
  if (existing.expiresAt <= Date.now()) {
    cards.delete(mid)
    return undefined
  }
  return existing.value
}

function evictExpiredCards(now: number): void {
  for (const [mid, entry] of cards) {
    if (entry.expiresAt <= now) cards.delete(mid)
  }
}

function authorCardOf(mid: number): Promise<AuthorCard> {
  const now = Date.now()
  const existing = cards.get(mid)
  if (existing && existing.expiresAt > now) {
    cards.delete(mid)
    cards.set(mid, existing)
    return existing.promise
  }
  if (existing) cards.delete(mid)
  evictExpiredCards(now)

  const generation = cardsGeneration
  let entry!: CachedCard
  const promise = ipc.authorCard(mid).then(
    (value) => {
      if (cardsGeneration === generation && cards.get(mid) === entry) {
        entry.value = value
      }
      return value
    },
    (cause) => {
      if (cardsGeneration === generation && cards.get(mid) === entry) {
        cards.delete(mid)
      }
      throw cause
    },
  )
  entry = { promise, expiresAt: now + HOVER_CARD_TTL_MS }
  cards.set(mid, entry)
  while (cards.size > MAX_HOVER_CARDS) {
    const oldest = cards.keys().next().value
    if (oldest === undefined) break
    cards.delete(oldest)
  }
  return promise
}

export type AuthorHover = {
  user: Followed
  trigger: HTMLElement
  dismiss?: () => void
}

/** 名片贴在被悬停的头像右侧；右边放不下就翻到左侧，再夹进窗口。 */
function popoverStyle(
  anchor: DOMRect,
  height: number,
): { left: number; top: number; width: number } {
  const width = Math.min(320, window.innerWidth - 16)
  const gap = 10
  let left = anchor.right + gap
  if (left + width > window.innerWidth - 8) left = anchor.left - width - gap
  if (left < 8) left = 8
  // 用渲染后的真实高度夹进窗口：资料晚到、签名多一行时高度会变，
  // 按固定估值算会让底部的「查看主页」掉出屏幕（#247）。
  const top = Math.min(Math.max(anchor.top, 8), Math.max(8, window.innerHeight - height - 8))
  return { left, top, width }
}

export function useAuthorHover(): {
  hover: AuthorHover | null
  card: AuthorCard | undefined
  show: (user: Followed, el: HTMLElement) => void
  hide: () => void
  keep: () => void
} {
  const [hover, setHover] = useState<AuthorHover | null>(null)
  const [, setCardVersion] = useState(0)
  const timerRef = useRef<number | null>(null)
  const accountKey = useAuthStore((state) => authAccountKey(state.auth))

  const mid = hover?.user.mid

  useEffect(() => {
    if (!mid) return
    let alive = true
    void authorCardOf(mid)
      .then(() => {
        if (alive) setCardVersion((v) => v + 1)
      })
      .catch(() => {
        // 名片取不到就只显示列表里已有的头像、昵称与签名
      })
    return () => {
      alive = false
    }
  }, [mid, accountKey])

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    }
  }, [])

  const hideNow = useCallback((): void => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = null
    setHover(null)
  }, [])

  const show = useCallback((user: Followed, el: HTMLElement): void => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    // 鼠标扫过整列时会一路触发，留一帧的延迟避免名片疯狂闪
    timerRef.current = window.setTimeout(() => {
      setHover({ user, trigger: el, dismiss: hideNow })
    }, document.activeElement === el ? 0 : 40)
  }, [hideNow])

  const hide = useCallback((): void => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    // 指针从头像移进名片要经过一小段空隙，立刻卸载会让名片永远点不到。
    timerRef.current = window.setTimeout(() => {
      timerRef.current = null
      setHover(null)
    }, 120)
  }, [])

  const keep = (): void => {
    if (timerRef.current !== null) window.clearTimeout(timerRef.current)
    timerRef.current = null
  }

  return { hover, card: mid ? peekAuthorCard(mid) : undefined, show, hide, keep }
}

export function AuthorHoverCard({
  hover,
  card,
  onHide,
  onKeep,
  onOpen,
}: {
  hover: AuthorHover | null
  card: AuthorCard | undefined
  onHide: () => void
  onKeep: () => void
  onOpen: (user: Followed) => void
}) {
  const panelRef = useRef<HTMLDivElement | null>(null)
  /** 真实高度；资料晚到时重新量，位置跟着重算。 */
  const [height, setHeight] = useState(0)

  useLayoutEffect(() => {
    const el = panelRef.current
    if (!el) return
    const measure = (): void => setHeight(el.offsetHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [hover?.user.mid, card])

  useEffect(() => {
    if (!hover) return
    const dismiss = hover.dismiss ?? onHide
    const handleKey = (event: KeyboardEvent): void => {
      const inCard = panelRef.current?.contains(event.target as Node)
      if (!inCard && event.target !== hover.trigger) return
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        hover.trigger.focus({ preventScroll: true })
        dismiss()
      } else if (!inCard && (event.key === 'ArrowRight' || (event.key === 'Tab' && !event.shiftKey))) {
        event.preventDefault()
        panelRef.current?.querySelector('button')?.focus({ preventScroll: true })
      } else if (inCard && event.key === 'Tab') {
        hover.trigger.focus({ preventScroll: true })
        if (event.shiftKey) event.preventDefault()
        dismiss()
      }
    }
    const onScroll = (event: Event): void => {
      if (!shouldDismissOnScroll(event.target, panelRef.current, hover.trigger)) return
      dismiss()
    }
    const onResize = (): void => dismiss()
    document.addEventListener('keydown', handleKey, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('keydown', handleKey, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [hover, onHide])

  if (!hover) return null
  return createPortal(
    <div
      ref={panelRef}
      role="dialog"
      data-hover-card
      aria-label={`${hover.user.name}的名片`}
      /* 名片本身可点：指针从卡片移进名片时不能收起来，否则里面的入口永远按不到 */
      onPointerEnter={onKeep}
      onPointerLeave={() => { if (!panelRef.current?.contains(document.activeElement)) onHide() }}
      onFocus={onKeep}
      onBlur={onHide}
      className="floating-panel fixed z-[60] rounded-[8px] border border-[var(--line)] bg-[var(--panel)] p-3 shadow-[var(--shadow-popover)]"
      style={popoverStyle(hover.trigger.getBoundingClientRect(), height)}
    >
      <div className="flex items-start gap-2.5">
        <Avatar src={hover.user.face} alt={hover.user.name} size={48} />
        <div className="min-w-0 flex-1">
          {/* 首行只放昵称与认证：长中文名允许两行，不能被等级和会员先挤掉。
              等级、会员这些身份留到粉丝那一组旁边，空间不足时才换行。 */}
          <div className="flex min-w-0 items-start gap-1.5">
            <span
              className="line-clamp-2 min-w-0 break-words text-[15px] font-medium leading-[21px] text-[var(--text-1)]"
              title={hover.user.name}
            >
              {hover.user.name}
            </span>
            {hover.user.official != null ? (
              <span
                title={hover.user.official === 1 ? '机构认证' : '个人认证'}
                className="mt-[3px] flex h-[14px] w-[14px] shrink-0 items-center justify-center rounded-full text-[var(--status-on-fill)]"
                style={{ background: hover.user.official === 1 ? 'var(--accent-fill)' : 'var(--warn)' }}
              >
                <Icon name="check" size={9} />
              </span>
            ) : null}
          </div>
          <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-1.5">
            {card ? <LevelBadge level={card.level} /> : null}
            {hover.user.vip ? (
              <span className="shrink-0 rounded-[2px] bg-[var(--accent-soft)] px-1 text-[11px] leading-[15px] text-[var(--accent-strong)]">
                大会员
              </span>
            ) : null}
            {hover.user.mutual ? (
              <span className="shrink-0 rounded-[2px] bg-[var(--panel-raised)] px-1 text-[11px] leading-[15px] text-[var(--text-3)]">
                互关
              </span>
            ) : null}
          </div>
          {card && (card.fans !== null || card.videos !== null) ? (
            <div className="num mt-1 flex items-center gap-3 whitespace-nowrap text-[12px] text-[var(--text-3)]">
              {card.fans !== null ? <span>{formatCount(card.fans)} 粉丝</span> : null}
              {card.videos !== null ? <span>{formatCount(card.videos)} 投稿</span> : null}
            </div>
          ) : null}
          {card?.official ? (
            <span className="mt-1 inline-block max-w-full truncate rounded-[2px] bg-[var(--accent-soft)] px-1 align-top text-[11px] leading-[16px] text-[var(--accent)]">
              {card.official}
            </span>
          ) : null}
        </div>
      </div>
      {card?.sign || hover.user.sign ? (
        <p className="mt-2 line-clamp-2 text-[12px] leading-[18px] text-[var(--text-2)]">
          {card?.sign || hover.user.sign}
        </p>
      ) : null}
      <button
        type="button"
        onClick={() => onOpen(hover.user)}
        className="t mt-2.5 ml-auto flex items-center gap-1 rounded-sm py-1 text-[12px] text-[var(--accent-strong)] hover:underline"
      >
        查看主页
        <Icon name="chevronRight" size={12} />
      </button>
    </div>,
    document.body,
  )
}
