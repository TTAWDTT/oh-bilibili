import type { FocusEvent, MouseEvent } from 'react'
import { useAppStore } from '../../app/appStore'
import { useAuthStore } from '../auth/authStore'
import { toastFailure } from '../../app/notice'
import * as ipc from '../../shared/lib/ipc'
import type { Followed, WatchView as WatchData } from '../../shared/lib/contract'
import { formatCount } from '../../shared/lib/format'
import { AuthorHoverCard, useAuthorHover } from '../../shared/ui/AuthorHoverCard'
import { Avatar } from '../../shared/ui/Avatar'
import { Icon } from '../../shared/ui/Icon'
import { LevelBadge } from '../../shared/ui/LevelBadge'
import { Collaborators } from './Collaborators'

/**
 * UP 主名片。B 站网页版把它放在右栏最上面：头像、名字、签名，下面一颗关注。
 * 窄屏没有右栏，这张卡会以同样的样子排在标签下面。
 */
export function OwnerCard({
  data,
  card,
  followed,
  fansDelta,
  onFollow,
  inline = false,
}: {
  data: WatchData
  card: ipc.AuthorCard | null
  followed: boolean | null
  fansDelta?: number
  onFollow: () => void
  /** 主栏那一行：头像、名字、粉丝数、关注按钮横排一行，不带竖排布局与大段签名。 */
  inline?: boolean
}) {
  const navigate = useAppStore((state) => state.navigate)
  const selfMid = useAuthStore((state) => (state.auth?.logged_in ? (state.auth.user?.mid ?? null) : null))
  const isSelf = selfMid !== null && data.owner_mid === selfMid
  const hover = useAuthorHover()
  const goAuthor = (): void => {
    navigate({ kind: 'author', name: data.owner, mid: data.owner_mid ?? null, avatar: data.owner_avatar })
  }
  const ownerUser: Followed | null = data.owner_mid
    ? {
        mid: data.owner_mid,
        name: data.owner,
        face: data.owner_avatar,
        sign: card?.sign ?? '',
        official: card?.official_type ?? null,
        vip: card?.vip ?? false,
      }
    : null
  const hoverProps = ownerUser
    ? {
        onMouseEnter: (event: MouseEvent<HTMLButtonElement>) =>
          hover.show(ownerUser, event.currentTarget),
        onMouseLeave: hover.hide,
        onFocus: (event: FocusEvent<HTMLButtonElement>) => hover.show(ownerUser, event.currentTarget),
        onBlur: hover.hide,
      }
    : {}
  const hoverCard = (
    <AuthorHoverCard
      hover={hover.hover}
      card={hover.card}
      onHide={hover.hide}
      onKeep={hover.keep}
      onOpen={(user) => navigate({ kind: 'author', name: user.name, mid: user.mid, avatar: user.face })}
    />
  )

  if (inline) {
    return (
      <div className="watch-owner-inline">
      <div className="flex w-full items-center gap-2">
        <button
          type="button"
          onClick={goAuthor}
          aria-label={`看 ${data.owner} 的更多视频`}
          className="t shrink-0"
          {...hoverProps}
        >
          <Avatar src={data.owner_avatar} alt={data.owner} size={38} />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              onClick={goAuthor}
              title={`看 ${data.owner} 的更多视频`}
              className="t min-w-0 truncate text-[15px] font-semibold text-[var(--text-1)] hover:text-[var(--accent)]"
              {...hoverProps}
            >
              {data.owner}
            </button>
            {card ? <LevelBadge level={card.level} /> : null}
            {card?.official_type != null ? (
              <span
                title={card.official ?? (card.official_type === 1 ? '机构认证' : '个人认证')}
                className="flex h-[16px] w-[16px] shrink-0 items-center justify-center rounded-full text-[var(--status-on-fill)]"
                style={{ background: card.official_type === 1 ? 'var(--accent-fill)' : 'var(--warn)' }}
              >
                <Icon name="check" size={10} />
              </span>
            ) : null}
          </div>
          {/* 粉丝数是这一行里最有用的一格信息：B 站在名字右侧挂「N 粉丝」。 */}
          {card?.fans != null ? (
            <p className="num mt-0.5 text-[12px] text-[var(--text-3)]">
              {formatCount(Math.max(0, card.fans + (fansDelta ?? 0)))} 粉丝
            </p>
          ) : null}
        </div>
        {!isSelf && data.owner_mid ? (
          <button
            type="button"
            title="去 B 站给 UP 主充电"
            onClick={() =>
              void ipc
                .openExternal(`https://space.bilibili.com/${data.owner_mid}`)
                .catch((cause) => toastFailure('打开充电页', cause))
            }
            className="t press flex h-7 shrink-0 items-center gap-1 rounded-[4px] border border-[var(--line)] px-2.5 text-[12.5px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
          >
            <Icon name="battery" size={12} />
            充电
          </button>
        ) : null}
        {!isSelf ? (
          <button
            type="button"
            aria-pressed={followed === true}
            onClick={onFollow}
            className={`t press flex h-7 shrink-0 items-center rounded-[4px] px-3 text-[12.5px] ${
              followed === true
                ? 'border border-transparent bg-[var(--accent-soft)] text-[var(--accent-strong)] hover:bg-[var(--panel-raised)]'
                : 'border border-[var(--line)] font-medium text-[var(--text-1)] hover:bg-[var(--ga0)]'
            }`}
          >
            {followed === true ? '已关注' : '关注'}
          </button>
        ) : null}
        {hoverCard}
      </div>
      <Collaborators trackKey={data.key} staff={data.staff} />
      </div>
    )
  }

  return (
    <div className="watch-owner-rail flex flex-col gap-2.5">
      <div className="flex items-start gap-3">
        <button
          type="button"
          onClick={goAuthor}
          aria-label={`看 ${data.owner} 的更多视频`}
          className="t shrink-0"
          {...hoverProps}
        >
          <Avatar src={data.owner_avatar} alt={data.owner} size={48} />
        </button>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={goAuthor}
              title={`看 ${data.owner} 的更多视频`}
              className="t max-w-full truncate text-[16px] font-semibold text-[var(--text-1)] hover:text-[var(--accent)]"
              {...hoverProps}
            >
              {data.owner}
            </button>
            {card ? <LevelBadge level={card.level} /> : null}
            {card?.vip ? (
              <span className="shrink-0 rounded-[2px] bg-[var(--accent-soft)] px-1 text-[10px] leading-[15px] text-[var(--accent-strong)]">
                大会员
              </span>
            ) : null}
            {card?.official_type != null ? (
              <span
                title={card.official ?? (card.official_type === 1 ? '机构认证' : '个人认证')}
                className="flex h-[16px] w-[16px] shrink-0 items-center justify-center rounded-full text-[var(--status-on-fill)]"
                style={{ background: card.official_type === 1 ? 'var(--accent-fill)' : 'var(--warn)' }}
              >
                <Icon name="check" size={10} />
              </span>
            ) : null}
          </div>
          {card?.sign ? (
            <p className="mt-1 line-clamp-2 text-[12px] leading-[1.5] text-[var(--text-3)]">{card.sign}</p>
          ) : null}
        </div>
      </div>
      {/* 粉丝数跟关注按钮分开：关注后按钮换成「已关注」，粉丝数不该跟着消失。 */}
      <div className="flex items-center gap-2">
        {card?.fans != null ? (
          <span className="num text-[12px] text-[var(--text-3)]">
            {formatCount(Math.max(0, card.fans + (fansDelta ?? 0)))} 粉丝
          </span>
        ) : null}
        {!isSelf ? (
          <div className={`flex items-center gap-1.5 ${card?.fans != null ? 'ml-auto' : ''}`}>
            {data.owner_mid ? (
              <button
                type="button"
                title="去 B 站给 UP 主充电"
                onClick={() =>
                  void ipc
                    .openExternal(`https://space.bilibili.com/${data.owner_mid}`)
                    .catch((cause) => toastFailure('打开充电页', cause))
                }
                className="t press flex h-8 items-center gap-1 rounded-[4px] border border-[var(--line)] px-2.5 text-[12.5px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
              >
                <Icon name="battery" size={13} />
                充电
              </button>
            ) : null}
            <button
              type="button"
              aria-pressed={followed === true}
              onClick={onFollow}
              className={`t press flex h-8 items-center rounded-[4px] px-4 text-[13px] ${
                followed === true
                  ? 'border border-transparent bg-[var(--accent-soft)] text-[var(--accent-strong)] hover:bg-[var(--panel-raised)]'
                  : 'border border-[var(--line)] font-medium text-[var(--text-1)] hover:bg-[var(--ga0)]'
              }`}
            >
              {followed === true ? '已关注' : '+ 关注'}
            </button>
          </div>
        ) : null}
      </div>
      <Collaborators trackKey={data.key} staff={data.staff} />
      {hoverCard}
    </div>
  )
}
