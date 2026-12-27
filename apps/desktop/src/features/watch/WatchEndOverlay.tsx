import { useEffect, useRef } from 'react'
import { formatCount, formatTime } from '../../shared/lib/format'
import { BiliCoin, BiliStar, BiliThumb } from '../../shared/ui/BiliTri'
import { Icon } from '../../shared/ui/Icon'
import { useBiliCulture } from '../culture/biliPreferences'
import { formatPeakBadge, type HighEnergyPeak } from '../culture/highEnergy'
import type { NextUp } from './WatchPlayer'
import './watch-details.css'

export interface WatchEndOverlayProps {
  nextUp: NextUp | null
  nextTitle: string | null
  autoplay: boolean
  onAutoplayChange: (enabled: boolean) => void
  countdown: number | null
  onHoverChange: (hovered: boolean) => void
  onCancelCountdown: () => void
  onAdvance: () => void
  onReplay: () => void
  topPeak?: HighEnergyPeak | null
  onReplayPeak?: (atMs: number) => void
  liked: boolean
  coins: number
  faved: boolean
  onLike: () => void
  onCoin: () => void
  onFav: () => void
}

/** 播完的结束卡：先展示「即将播放」与倒计时，下方给三连、重播与下一个。 */
export function WatchEndOverlay({
  nextUp,
  nextTitle,
  autoplay,
  onAutoplayChange,
  countdown,
  onHoverChange,
  onCancelCountdown,
  onAdvance,
  onReplay,
  topPeak,
  onReplayPeak,
  liked,
  coins,
  faved,
  onLike,
  onCoin,
  onFav,
}: WatchEndOverlayProps) {
  const cultureEnabled = useBiliCulture((s) => s.enabled)
  const hoveredRef = useRef(false)
  const focusedRef = useRef(false)
  const onHoverChangeRef = useRef(onHoverChange)
  onHoverChangeRef.current = onHoverChange
  const syncHold = (): void => onHoverChangeRef.current(hoveredRef.current || focusedRef.current)
  useEffect(() => () => {
    hoveredRef.current = false
    focusedRef.current = false
    onHoverChangeRef.current(false)
  }, [])
  return (
    <div className="absolute inset-0 z-20 flex flex-col items-center overflow-y-auto bg-black/80 px-6 py-5 text-white backdrop-blur-[2px]">
      <div className="my-auto flex w-full flex-col items-center gap-4">
      {nextUp ? (
        <div
          className="w-full max-w-[520px] text-left"
          onPointerEnter={() => {
            hoveredRef.current = true
            syncHold()
          }}
          onPointerLeave={() => {
            hoveredRef.current = false
            syncHold()
          }}
          onFocus={() => {
            focusedRef.current = true
            syncHold()
          }}
          onBlur={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
              focusedRef.current = false
              syncHold()
            }
          }}
        >
          <div className="mb-2 flex items-center justify-between text-[12px] text-white/55">
            <span>即将播放</span>
            {autoplay && countdown !== null ? (
              <span className="flex items-center gap-1.5">
                <span className="relative flex h-6 w-6 items-center justify-center">
                  <svg viewBox="0 0 24 24" className="absolute inset-0 -rotate-90" aria-hidden>
                    <circle
                      cx="12"
                      cy="12"
                      r="9"
                      fill="none"
                      stroke="rgba(255,255,255,0.16)"
                      strokeWidth="2"
                    />
                    <circle
                      cx="12"
                      cy="12"
                      r="9"
                      fill="none"
                      stroke="var(--accent)"
                      strokeWidth="2"
                      pathLength={100}
                      strokeDasharray={100}
                      strokeDashoffset={100 - (countdown / 5) * 100}
                    />
                  </svg>
                  <span className="num text-[11px] text-white/80">{countdown}</span>
                </span>
              </span>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onAdvance}
            className="t group flex w-full gap-3 rounded-[6px] border border-white/10 bg-white/[0.04] p-2 text-left hover:border-white/25 hover:bg-white/[0.08]"
          >
            <span className="relative aspect-video w-[112px] shrink-0 overflow-hidden rounded-[4px] bg-black sm:w-[168px]">
              {nextUp.cover ? (
                <img
                  src={nextUp.cover}
                  alt=""
                  referrerPolicy="no-referrer"
                  className="h-full w-full object-cover"
                />
              ) : null}
              <span className="absolute inset-0 flex items-center justify-center bg-black/20 opacity-0 transition-opacity group-hover:opacity-100">
                <span className="flex h-9 w-9 items-center justify-center rounded-full bg-black/55 text-white">
                  <Icon name="play" size={18} />
                </span>
              </span>
              {nextUp.durationMs ? (
                <span className="num absolute bottom-1 right-1 rounded-[2px] bg-black/70 px-1 text-[11px] leading-4 text-white/85">
                  {formatTime(nextUp.durationMs)}
                </span>
              ) : null}
              {nextUp.page ? (
                <span className="num absolute left-1 top-1 rounded-[2px] bg-black/70 px-1 text-[11px] leading-4 text-white/85">
                  P{nextUp.page}
                </span>
              ) : null}
            </span>
            <span className="min-w-0 flex-1 py-0.5">
              <span className="line-clamp-2 text-[14px] leading-5 text-white/90 group-hover:text-white">
                {nextUp.title}
              </span>
              <span className="mt-1 block truncate text-[12px] text-white/50">
                {nextUp.owner}
                {nextUp.views !== null ? ` · ${formatCount(nextUp.views)} 播放` : ''}
              </span>
            </span>
          </button>
          <div className="mt-2 flex items-center justify-between text-[12px]">
            <button
              type="button"
              role="switch"
              aria-checked={autoplay}
              aria-label="自动连播"
              onClick={() => onAutoplayChange(!autoplay)}
              className="t press flex items-center gap-1.5 text-white/55 hover:text-white"
            >
              自动连播
              <span
                className={`relative flex h-4 w-7 items-center rounded-full p-0.5 transition-colors ${
                  autoplay ? 'bg-[var(--accent-fill)]' : 'bg-white/20'
                }`}
              >
                <span
                  className={`h-3 w-3 rounded-full shadow-sm transition-transform ${
                    autoplay ? 'translate-x-3 bg-[var(--accent-on-fill)]' : 'translate-x-0 bg-white'
                  }`}
                />
              </span>
            </button>
            {autoplay && countdown !== null ? (
              <button
                type="button"
                onClick={onCancelCountdown}
                className="t press rounded-[4px] px-1.5 py-0.5 text-white/55 hover:bg-white/10 hover:text-white"
              >
                取消
              </button>
            ) : null}
          </div>
        </div>
      ) : (
        <div className="text-[13px] text-white/65">播完了</div>
      )}
      {cultureEnabled && liked && coins > 0 && faved ? (
        <div
          data-watch-end-tripled
          className="watch-end-tripled inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[12px]"
        >
          <img
            src="/assets/2233-heart.png"
            alt=""
            width={24}
            height={24}
            draggable={false}
            className="watch-culture-sticker h-6 w-6 shrink-0 rounded-full object-contain"
          />
          <span>已三连，干杯~</span>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-center gap-2">
        {[
          {
            on: liked,
            label: liked ? '已点赞' : '点赞',
            run: onLike,
            icon: <BiliThumb size={16} />,
          },
          {
            on: coins > 0,
            label: coins >= 2 ? '已投满' : '投币',
            run: onCoin,
            icon: <BiliCoin size={16} />,
            disabled: coins >= 2,
          },
          {
            on: faved,
            label: faved ? '已收藏' : '收藏',
            run: onFav,
            icon: <BiliStar size={16} />,
          },
        ].map((action) => (
          <button
            key={action.label}
            type="button"
            onClick={action.run}
            disabled={action.disabled}
            className={`t press flex h-9 items-center gap-1.5 rounded-full border px-4 text-[13px] ${
              action.on
                ? 'border-[var(--accent)] text-[var(--accent)]'
                : 'border-white/30 text-white hover:border-white/70'
            } disabled:cursor-default disabled:opacity-50`}
          >
            {action.icon}
            {action.label}
          </button>
        ))}
        <button
          type="button"
          onClick={onReplay}
          className="t press flex h-9 items-center gap-1.5 rounded-full bg-[var(--accent-fill)] px-4 text-[13px] text-[var(--accent-on-fill)] hover:bg-[var(--accent-fill-hover)]"
        >
          <Icon name="refresh" size={15} />
          重播
        </button>
        {topPeak && onReplayPeak ? (
          <button
            type="button"
            data-watch-end-peak
            onClick={() => onReplayPeak(topPeak.atMs)}
            title={formatPeakBadge(topPeak)}
            aria-label={`回味高能：空降 ${formatTime(topPeak.atMs)}`}
            className="t press flex h-9 items-center gap-1.5 rounded-full border border-[color-mix(in_srgb,var(--accent)_45%,transparent)] bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] px-3.5 text-[13px] text-[var(--accent)] hover:border-[var(--accent)] hover:bg-[color-mix(in_srgb,var(--accent)_22%,transparent)]"
          >
            <Icon name="flame" size={14} />
            <span>回味高能</span>
            <span className="num text-[11px] opacity-85">{formatTime(topPeak.atMs)}</span>
          </button>
        ) : null}
        {nextTitle ? (
          <button
            type="button"
            onClick={onAdvance}
            className="t press flex h-9 items-center gap-1.5 rounded-full border border-white/30 px-4 text-[13px] text-white hover:border-white/70"
          >
            <Icon name="play" size={14} />
            下一个
          </button>
        ) : null}
      </div>
      </div>
    </div>
  )
}
