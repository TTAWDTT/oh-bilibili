import type { CSSProperties, ReactNode } from 'react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { DownloadButton } from '../downloads/DownloadButton'
import { useReactionStore } from '../reactions/reactionStore'
import { Icon } from '../../shared/ui/Icon'
import { BiliCoin, BiliStar, BiliThumb } from '../../shared/ui/BiliTri'
import type { Track } from '../../shared/lib/contract'
import { isImeComposing } from '../../shared/lib/ime'

export type CardMenuAction = { label: string; onSelect: () => void }

function MenuItem({
  icon,
  label,
  tone,
  disabled,
  onSelect,
}: {
  icon: ReactNode
  label: string
  tone?: string | undefined
  disabled?: boolean
  onSelect: () => void
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onSelect}
      className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-[12px] text-white/85 hover:bg-white/10 focus-visible:bg-white/10 disabled:cursor-default disabled:opacity-45"
    >
      <span className={tone ?? 'text-white/70'}>{icon}</span>
      <span className="truncate">{label}</span>
    </button>
  )
}

/**
 * 卡片封面上的动作排：听、稍后再看和更多。
 *
 * 点赞、投币、收藏、下载收进「更多」，免得常用入口被六个图标摊平。
 * 这一条压在封面图上的黑色渐变里，所以用白字；只在 hover 或键盘聚焦时出现。
 */
export function CardActions({
  track,
  onListen,
  onCoin,
  onFav,
  onLater,
  extraAction,
}: {
  track: Track
  onListen: () => void
  onCoin: () => void
  onFav: (faved: boolean) => void
  onLater: () => void
  extraAction?: CardMenuAction | undefined
}) {
  const liked = useReactionStore((st) => st.liked[track.key] ?? false)
  const faved = useReactionStore((st) => st.faved[track.key] ?? false)
  const coins = useReactionStore((st) => st.coins[track.key] ?? 0)
  const toggleLike = useReactionStore((st) => st.toggleLike)
  const hydrate = useReactionStore((st) => st.hydrate)
  const [moreOpen, setMoreOpen] = useState(false)
  const moreRef = useRef<HTMLDivElement | null>(null)
  const moreButton = useRef<HTMLButtonElement | null>(null)
  const menuRef = useRef<HTMLDivElement | null>(null)
  const openFocusEndRef = useRef(false)

  const closeAndRestore = (): void => {
    setMoreOpen(false)
    moreButton.current?.focus({ preventScroll: true })
  }

  useLayoutEffect(() => {
    if (!moreOpen) return
    const items = Array.from(
      menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? [],
    )
    const target = openFocusEndRef.current ? items.at(-1) : items[0]
    openFocusEndRef.current = false
    target?.focus({ preventScroll: true })
  }, [moreOpen])

  useEffect(() => {
    if (!moreOpen) return
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && moreRef.current?.contains(event.target)) return
      setMoreOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [moreOpen])

  return (
    <div
      data-card-actions
      className={[
        'pointer-events-none *:pointer-events-auto absolute inset-x-0 top-0 flex items-center justify-end gap-1 rounded-t-[8px] bg-gradient-to-b from-black/75 via-black/40 to-transparent px-1.5 pb-4 pt-1.5 transition-opacity duration-150',
        moreOpen
          ? 'opacity-100'
          : 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100',
      ].join(' ')}
      // 互动状态只在这排动作真正被用到时查。整页/预取时逐条查 relation，
      // 会把串行闸门占满，翻页反而被拖慢。
      onPointerEnter={() => void hydrate([track.key]).catch(() => {})}
      onFocus={() => void hydrate([track.key]).catch(() => {})}
    >
      <button
        type="button"
        aria-label={`听 ${track.title}`}
        title="只听声音"
        onClick={onListen}
        className="bili-icon-btn flex h-6 items-center gap-1 rounded-[4px] bg-[var(--accent-fill)] px-2 text-[11px] font-medium text-[var(--accent-on-fill)] shadow-[0_1px_4px_rgba(0,0,0,0.35)] hover:bg-[var(--accent-fill-hover)]"
      >
        <Icon name="headphones" size={12} />听
      </button>
      <button
        type="button"
        aria-label="稍后再看"
        title="稍后再看"
        onClick={onLater}
        className="bili-icon-btn flex h-6 items-center gap-1 rounded-[4px] bg-black/55 px-2 text-[11px] text-white/90 hover:bg-white/20 hover:text-white"
      >
        <Icon name="watchLater" size={12} /><span className="hidden sm:inline">稍后再看</span>
      </button>
      <div
        ref={moreRef}
        className="relative"
        onBlur={(event) => {
          const next = event.relatedTarget
          if (next instanceof Node && moreRef.current?.contains(next)) return
          setMoreOpen(false)
        }}
        onKeyDown={(event) => {
          if (event.key !== 'Escape' || !moreOpen || isImeComposing(event)) return
          event.preventDefault()
          event.stopPropagation()
          closeAndRestore()
        }}
      >
        <button
          ref={moreButton}
          type="button"
          aria-label="更多"
          aria-haspopup="menu"
          aria-expanded={moreOpen}
          onClick={() => {
            if (moreOpen) closeAndRestore()
            else setMoreOpen(true)
          }}
          onKeyDown={(event) => {
            // 原生按钮只在真实按键序列里合成 click；这里显式接管，Enter/空格都能开菜单。
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              if (moreOpen) closeAndRestore()
              else setMoreOpen(true)
              return
            }
            if (!moreOpen && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              event.preventDefault()
              openFocusEndRef.current = event.key === 'ArrowUp'
              setMoreOpen(true)
            }
          }}
          className="bili-icon-btn flex h-6 items-center rounded-[4px] bg-black/55 px-2 text-[11px] text-white/90 hover:bg-white/20 hover:text-white"
        >
          更多
        </button>
        {moreOpen ? (
          <div
            ref={menuRef}
            role="menu"
            aria-label="更多操作"
            onKeyDown={(event) => {
              if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
              event.preventDefault()
              event.stopPropagation()
              const items = Array.from(
                event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)'),
              )
              if (items.length === 0) return
              const active = document.activeElement
              const index = active instanceof HTMLButtonElement ? items.indexOf(active) : -1
              const next =
                event.key === 'Home'
                  ? 0
                  : event.key === 'End'
                    ? items.length - 1
                    : index < 0
                      ? event.key === 'ArrowDown'
                        ? 0
                        : items.length - 1
                      : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
              items[next]?.focus({ preventScroll: true })
            }}
            style={{
              '--accent': '#49c4f5',
              '--accent-strong': '#49c4f5',
              '--coin': '#efbe6d',
              '--ok': '#76d7a2',
              '--danger': '#ff91ac',
            } as CSSProperties}
            className="absolute right-0 top-7 z-30 w-[136px] overflow-hidden rounded-[6px] border border-white/15 bg-black/90 py-1 shadow-[0_10px_28px_rgba(0,0,0,0.5)] backdrop-blur"
          >
            <MenuItem
              icon={<BiliThumb size={13} filled={liked} />}
              tone={liked ? 'text-[var(--accent)]' : undefined}
              label={liked ? '取消点赞' : '点赞'}
              onSelect={() => {
                closeAndRestore()
                void toggleLike(track)
              }}
            />
            <MenuItem
              icon={<BiliCoin size={13} />}
              tone={coins > 0 ? 'text-[var(--coin)]' : undefined}
              label={coins >= 2 ? '已投满 2 枚' : coins > 0 ? `已投 ${coins} 枚币` : '投币'}
              disabled={coins >= 2}
              onSelect={() => {
                closeAndRestore()
                onCoin()
              }}
            />
            <MenuItem
              icon={<BiliStar size={13} filled={faved} />}
              tone={faved ? 'text-[var(--coin)]' : undefined}
              label={faved ? '取消收藏' : '收藏'}
              onSelect={() => {
                closeAndRestore()
                onFav(faved)
              }}
            />
            <DownloadButton
              trackKey={track.key}
              size={13}
              variant="menu"
              onInvoke={closeAndRestore}
            />
            {extraAction && <div className="border-t border-white/10">
              <MenuItem icon={<Icon name="close" size={13} />} label={extraAction.label}
                onSelect={() => { closeAndRestore(); extraAction.onSelect() }} />
            </div>}
          </div>
        ) : null}
      </div>
    </div>
  )
}
