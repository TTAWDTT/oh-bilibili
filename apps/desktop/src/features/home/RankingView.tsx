import { PageError } from '../../shared/ui/PageError'
import { TrackByline } from '../tracks/TrackByline'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import * as ipc from '../../shared/lib/ipc'
import type { Track, WireError } from '../../shared/lib/contract'
import { toWireError } from '../../shared/lib/errors'
import { EmptyState } from '../../shared/ui/EmptyState'
import { Cover } from '../../shared/ui/Cover'
import { Icon } from '../../shared/ui/Icon'
import { formatCount, formatDuration } from '../../shared/lib/format'
import { usePlayerStore } from '../player/playerStore'
import { PARTS } from '../../shared/lib/biliParts'
import { useAppStore } from '../../app/appStore'
import { HotPageHeader } from './HotPageHeader'
import { PageSpine } from '../tracks/PageSpine'
import '../tracks/cover-shimmer.css'

/** 按分区记住读到哪：从视频返回同一分区时回到原位置，换分区从第一名开始。 */
const rankMemory: { rid: number; top: number } = { rid: -1, top: 0 }

/** 名次颜色：前三名留一点颜色，其余交给正文灰，数字本身先要清楚。 */
function rankColor(rank: number): string {
  if (rank === 1) return 'var(--accent-strong)'
  if (rank === 2) return 'var(--warn)'
  if (rank === 3) return 'var(--coin)'
  return 'var(--text-2)'
}

/**
 * 榜单的一行：名次独立成列，竖向对齐成一整条；封面、标题、统计依次向右。
 * 第一名把封面与标题放大一档，但名次仍与下面同一条线。
 */
function RankRow({ track, rank, active, onOpen }: {
  track: Track
  rank: number
  active: boolean
  onOpen: () => void
}) {
  const top = rank <= 3
  const first = rank === 1
  return (
    <div
      data-rank-row
      data-rank={rank}
      className="group grid grid-cols-[2rem_auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5 @card/hot-feed:grid-cols-[2.75rem_auto_minmax(0,1fr)_auto] @card/hot-feed:gap-x-4"
    >
      <span className="pt-1 text-right">
        <span className="sr-only">第 {rank} 名</span>
        <span
          aria-hidden
          className={`num block font-mono font-semibold tabular-nums ${
            first ? 'text-[26px] leading-[30px]' : top ? 'text-[21px] leading-[26px]' : 'text-[16px] leading-[22px]'
          }`}
          style={{ color: rankColor(rank) }}
        >
          {rank}
        </span>
      </span>
      <button
        type="button"
        onClick={onOpen}
        data-focus-id={`rank:${track.key}`}
        aria-label={track.title}
        className={`relative w-[7rem] shrink-0 ${first ? '@card/hot-feed:w-[13.5rem]' : '@card/hot-feed:w-[10.5rem]'}`}
        title={track.title}
      >
        <span className="cover-shimmer relative block aspect-video overflow-hidden rounded-[6px]">
          <Cover cover={track.cover} title={track.title} width={216} className="h-full w-full" />
          <PageSpine pages={track.pages} trackKey={track.key} />
          <span aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-7 bg-[linear-gradient(to_top,rgba(0,0,0,0.5)_0%,transparent_100%)]" />
          <span
            aria-hidden
            className="num absolute bottom-1 right-1 rounded-[2px] bg-black/75 px-1 text-[11px] leading-[16px] text-white [text-shadow:none]"
          >
            {formatDuration(track.duration_ms)}
          </span>
        </span>
      </button>
      <div className="min-w-0 py-0.5">
        <button
          type="button"
          onClick={onOpen}
          title={track.title}
          className={`w-full text-left font-medium hover:text-[var(--accent)] ${
            first ? 'text-[17px] leading-[24px] @card/hot-feed:text-[18px] @card/hot-feed:leading-[26px]' : 'text-[15px] leading-[22px]'
          } ${
            active ? 'text-[var(--accent)]' : 'text-[var(--text-1)]'
          }`}
        >
          {/* 最多两行：按行高钉死高度，不依赖 -webkit-box（按钮/span 的 display 会被浏览器重算） */}
          <span
            data-rank-title
            className={`block overflow-hidden ${first ? 'max-h-12 @card/hot-feed:max-h-[52px]' : 'max-h-11'}`}
          >
            {track.title}
          </span>
        </button>
        <div className="mt-1.5 text-[12px] text-[var(--text-3)]">
          <TrackByline track={track} focusId={`rank-author:${track.key}`} />
        </div>
        {/* 窄窗把统计挪到标题下面，先保住名次、标题和封面的宽度。 */}
        <span className="num mt-1 flex items-center gap-3 text-[12px] text-[var(--text-3)] @card/hot-feed:hidden">
          {track.views ? (
            <span className="flex items-center gap-0.5">
              <Icon name="play" size={11} />
              {formatCount(track.views)}
            </span>
          ) : null}
          {(track.danmaku ?? 0) > 0 ? (
            <span className="flex items-center gap-0.5">
              <Icon name="danmaku" size={11} />
              {formatCount(track.danmaku!)}
            </span>
          ) : null}
        </span>
      </div>
      <span className="num hidden shrink-0 items-center gap-4 pt-1 text-[12px] text-[var(--text-3)] @card/hot-feed:flex">
        {track.views ? (
          <span className="flex w-16 items-center justify-end gap-1">
            <Icon name="play" size={11} />
            {formatCount(track.views)}
          </span>
        ) : (
          <span className="w-16" />
        )}
        {(track.danmaku ?? 0) > 0 ? (
          <span className="flex w-14 items-center justify-end gap-1">
            <Icon name="danmaku" size={11} />
            {formatCount(track.danmaku!)}
          </span>
        ) : (
          <span className="w-14" />
        )}
      </span>
    </div>
  )
}

/** 首屏骨架沿用真实行的列宽和封面比例，数据到达时首行起点不跳。 */
function RankSkeletonRow({ rank }: { rank: number }) {
  const first = rank === 1
  return (
    <div
      data-rank-skeleton-row
      aria-hidden
      className="grid grid-cols-[2rem_auto_minmax(0,1fr)] items-start gap-x-3 gap-y-1.5 @card/hot-feed:grid-cols-[2.75rem_auto_minmax(0,1fr)_auto] @card/hot-feed:gap-x-4"
    >
      <span className="pt-1">
        <span
          className={`ml-auto block rounded-[3px] bg-[var(--ga1)] ${
            first ? 'h-[30px] w-6' : 'h-[22px] w-5'
          }`}
        />
      </span>
      <span
        data-skeleton-bar
        className={`block w-[7rem] shrink-0 aspect-video rounded-[6px] bg-[var(--ga1)] ${
          first ? '@card/hot-feed:w-[13.5rem]' : '@card/hot-feed:w-[10.5rem]'
        }`}
      />
      <div className="min-w-0 py-0.5">
        <span
          className={`block rounded-[3px] bg-[var(--ga1)] ${
            first ? 'h-[24px] w-[70%]' : 'h-[22px] w-[60%]'
          }`}
        />
        <span className="mt-1.5 block h-[14px] w-24 rounded-[3px] bg-[var(--ga0)]" />
        <span className="mt-1 block h-[12px] w-32 rounded-[3px] bg-[var(--ga1)] @card/hot-feed:hidden" />
      </div>
      <span className="hidden shrink-0 items-center gap-4 pt-1 @card/hot-feed:flex">
        <span className="block h-3 w-16 rounded-[3px] bg-[var(--ga1)]" />
        <span className="block h-3 w-14 rounded-[3px] bg-[var(--ga1)]" />
      </span>
    </div>
  )
}

/**
 * 排行榜。读的是 B 站公开榜单，一次 100 条；名次就是接口返回的顺序。
 * 名次单独成列、自上而下排成一张榜，前三名用一点颜色。
 */
export function RankingView({ initialRid: rid = 0 }: { initialRid?: number }) {
  const replace = useAppStore((s) => s.replace)
  const navigate = useAppStore((s) => s.navigate)
  const [nonce, setNonce] = useState(0)
  const [tracks, setTracks] = useState<Track[] | null>(null)
  const [error, setError] = useState<WireError | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const restoreTop = useRef(0)
  const activeKey = usePlayerStore((state) => state.snapshot?.track?.key ?? null)

  useEffect(() => {
    let cancelled = false
    // 换分区就是换一份榜；同一分区从视频返回则回到原来的名次附近。
    if (rankMemory.rid !== rid) {
      rankMemory.rid = rid
      rankMemory.top = 0
      if (scrollRef.current) scrollRef.current.scrollTop = 0
    }
    restoreTop.current = rankMemory.top
    setTracks(null)
    setError(null)
    void ipc
      .ranking(rid)
      .then((list) => {
        if (!cancelled) setTracks(list)
      })
      .catch((cause) => {
        if (!cancelled) setError(toWireError(cause))
      })
    return () => {
      cancelled = true
    }
  }, [rid, nonce])

  useLayoutEffect(() => {
    if (tracks !== null && scrollRef.current) {
      scrollRef.current.scrollTop = restoreTop.current
    }
  }, [tracks])

  return (
    <div
      ref={scrollRef}
      id="scroll-main"
      onScroll={(event) => {
        if (tracks !== null) rankMemory.top = event.currentTarget.scrollTop
      }}
      className="min-h-0 flex-1 overflow-y-auto pb-10"
    >
      <HotPageHeader
        active="ranking"
        title="排行榜"
        extra={tracks ? String(tracks.length) : undefined}
        below={
          <div
            role="group"
            aria-label="榜单分区"
            className="no-scrollbar mt-3 flex items-center gap-5 overflow-x-auto border-b border-[var(--line)]"
          >
            {PARTS.map((part) => (
              <button
                key={part.rid}
                type="button"
                aria-pressed={part.rid === rid}
                onClick={() => {
                  // 记进当前视图：从视频页返回时还落在同一个分区
                  replace({ kind: 'ranking', rid: part.rid })
                }}
                className={`t shrink-0 whitespace-nowrap border-b-2 pb-2 text-[14px] ${
                  part.rid === rid
                    ? 'border-[var(--accent)] text-[var(--accent)]'
                    : 'border-transparent text-[var(--text-2)] hover:text-[var(--accent)]'
                }`}
              >
                {part.name}
              </button>
            ))}
          </div>
        }
      />
      <div className="px-4 md:px-8">
      {error ? (
        <PageError error={error} title="榜单没取到" retry={() => setNonce((n) => n + 1)} />
      ) : tracks === null ? (
        <div data-rank-skeleton aria-busy="true" className="cover-skeleton-shimmer flex flex-col gap-5 pb-6">
          <span role="status" className="sr-only">正在取榜单…</span>
          {[1, 2, 3, 4, 5, 6].map((rank) => (
            <RankSkeletonRow key={rank} rank={rank} />
          ))}
        </div>
      ) : tracks.length === 0 ? (
        <EmptyState
          mascot="missYou"
          icon="biliTv"
          title="这个分区今天没有榜单"
          action={
            rid !== 0
              ? { label: '切回全站', onClick: () => replace({ kind: 'ranking', rid: 0 }) }
              : { label: '重试', onClick: () => setNonce((n) => n + 1) }
          }
        />
      ) : (
        /* 单列纵排：名次是独立一列，纵向扫读第 37 名时不用在两列之间找。 */
        <div className="flex flex-col gap-5 pb-6">
          {tracks.map((track, index) => (
            <RankRow
              key={track.key}
              track={track}
              rank={index + 1}
              active={track.key === activeKey}
              onOpen={() => navigate({ kind: 'watch', track }, undefined, `rank:${track.key}`)}
            />
          ))}
        </div>
      )}
      </div>
    </div>
  )
}
