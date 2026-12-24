import { useEffect, useRef, useState } from 'react'
import { useAppStore } from '../../app/appStore'
import { toastDone } from '../../app/notice'
import { reportActionError } from '../../shared/lib/actionError'
import * as ipc from '../../shared/lib/ipc'
import type { SeasonView } from '../../shared/lib/contract'
import { formatCount, formatTime } from '../../shared/lib/format'
import { Cover } from '../../shared/ui/Cover'
import { Icon } from '../../shared/ui/Icon'
import { useSeasonFollowStore } from '../seasons/seasonFollowStore'
import { scrollIntoList } from './listScroll'

/**
 * 合集目录。观看页右栏、选集面板和追更详情页共用。
 *
 * B 站观看页把合集放在相关推荐上面：标题带集数，每集一行可点。
 * 观看页内换集不压栈。在追更详情打开分集时，要留住这一层。
 *
 * `followKey` 是当前稿的 key，有它才画追更按钮。`nextKey` 把「下一集未看完」
 * 滚进视野并高亮，进度文字照常保留；`newKeys` 给这次打开的新稿加「新」。
 */
export function SeasonList({
  season,
  owner = '',
  bare = false,
  embedded = false,
  followKey,
  nextKey = null,
  newKeys = [],
}: {
  season: SeasonView
  owner?: string
  bare?: boolean
  embedded?: boolean
  followKey?: string
  nextKey?: string | null
  newKeys?: readonly string[]
}) {
  const openEpisode = useAppStore((s) => embedded ? s.navigate : s.replace)
  const currentRef = useRef<HTMLLIElement | null>(null)
  const nextRef = useRef<HTMLLIElement | null>(null)
  const listRef = useRef<HTMLOListElement | null>(null)
  const currentKey = season.episodes.find((ep) => ep.current)?.key ?? null
  const currentIndex = season.episodes.findIndex((ep) => ep.current)
  const [seen, setSeen] = useState<Record<string, number>>({})

  useEffect(() => {
    scrollIntoList(currentRef.current, listRef.current)
  }, [currentKey])

  useEffect(() => {
    const row = nextRef.current
    if (!nextKey || !row) return
    if (!embedded) scrollIntoList(row, listRef.current)
    else row.scrollIntoView({ block: 'center' })
  }, [nextKey, embedded])

  useEffect(() => {
    const keys = season.episodes.map((episode) => episode.key)
    if (keys.length === 0) return
    let alive = true
    void ipc
      .historyPositions(keys)
      .then((rows) => {
        if (alive) setSeen(Object.fromEntries(rows))
      })
      .catch(() => {
        // 读不到历史就不画进度，目录本身照常能用
      })
    return () => {
      alive = false
    }
  }, [season])

  return (
    <div className={bare ? '' : 'watch-season px-2 pb-2'}>
      <div className={bare ? '' : 'overflow-hidden'}>
        {!embedded ? (
          <div className="flex items-baseline gap-2 px-2 py-2">
            <h3 className="min-w-0 truncate text-[13px] font-medium text-[var(--text-1)]" title={season.title}>
              {season.title}
            </h3>
            <span className="num shrink-0 text-[11px] text-[var(--text-3)]">
              {currentIndex >= 0 ? `${currentIndex + 1}/` : ''}
              {season.episodes.length}
            </span>
            {followKey ? <SeasonFollowButton season={season} followKey={followKey} /> : null}
          </div>
        ) : null}
        <ol
          ref={listRef}
          className={`relative flex flex-col gap-y-1.5 overflow-y-auto px-2 py-2 ${embedded ? '' : 'max-h-[320px]'}`}
        >
          {season.episodes.map((ep, index) => {
            const resume = resumeLabel(ep, seen[ep.key])
            const next = ep.key === nextKey
            const isNew = newKeys.includes(ep.key)
            return (
              <li
                key={ep.key}
                ref={ep.current ? currentRef : next ? nextRef : undefined}
                data-season-next={next ? '' : undefined}
                data-season-episode={ep.key}
                data-new={isNew ? 'true' : undefined}
              >
                <button
                  type="button"
                  disabled={ep.current}
                  aria-current={ep.current ? 'true' : undefined}
                  onClick={() =>
                    openEpisode({
                      kind: 'watch',
                      track: {
                        key: ep.key,
                        title: ep.title,
                        artist: owner,
                        duration_ms: ep.duration_ms || null,
                        cover: ep.cover,
                        views: ep.views,
                      },
                    })
                  }
                  title={ep.title}
                  className={`navigation-row group flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left ${
                    ep.current ? 'navigation-row-active' : next ? 'bg-[var(--ga0)] hover:bg-[var(--panel-hover)]' : ''
                  }`}
                >
                  {next ? <span className="sr-only">下一集未看完</span> : null}
                  <span className="num w-4 shrink-0 pt-0.5 text-right text-[11px] text-[var(--text-3)]">
                    {index + 1}
                  </span>
                  <span
                    className="relative aspect-video w-[88px] shrink-0 overflow-hidden rounded-[6px]"
                  >
                    <Cover cover={ep.cover} title={ep.title} width={88} className="h-full w-full" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span
                      className={`line-clamp-2 text-[13px] leading-[1.4] ${
                        ep.current ? 'font-semibold' : 'text-[var(--text-1)] group-hover:text-[var(--accent-strong)]'
                      }`}
                    >
                      {ep.title}
                    </span>
                    <span className="num mt-0.5 block truncate text-[11px] text-[var(--text-3)]">
                      {isNew ? (
                        <span
                          data-season-new-mark
                          className="mr-1 rounded-[3px] bg-[var(--accent-soft)] px-1 text-[10px] leading-[14px] text-[var(--accent)]"
                        >
                          新
                        </span>
                      ) : null}
                      {[
                        ep.duration_ms ? formatTime(ep.duration_ms) : '',
                        ep.views ? formatCount(ep.views) : '',
                        resume || '',
                      ].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                </button>
              </li>
            )
          })}
        </ol>
      </div>
    </div>
  )
}

/** 无障碍名称固定报「追更」，状态交给 aria-pressed。 */
function SeasonFollowButton({ season, followKey }: { season: SeasonView; followKey: string }) {
  const summary = useSeasonFollowStore((state) => state.items?.find((item) => item.id === season.id) ?? null)
  const [busy, setBusy] = useState(false)
  const following = summary !== null

  const toggle = async (): Promise<void> => {
    setBusy(true)
    try {
      if (summary) {
        useSeasonFollowStore.getState().setItems(await ipc.seasonFollowRemove(summary.id))
        return
      }
      await ipc.seasonFollow(followKey)
      await useSeasonFollowStore.getState().load(false)
      toastDone('已开始追更', season.title)
    } catch (cause) {
      reportActionError('追更合集', cause)
    } finally {
      setBusy(false)
    }
  }

  return (
    <button
      type="button"
      onClick={() => void toggle()}
      disabled={busy}
      aria-pressed={following}
      aria-label={`追更 ${season.title}`}
      title={following ? '取消追更' : '追更'}
      data-season-follow={following ? 'on' : 'off'}
      className={`t press ml-auto flex h-6 shrink-0 items-center gap-1 self-center rounded-[4px] border px-1.5 text-[11px] disabled:opacity-40 ${
        following
          ? 'border-[var(--accent-soft)] bg-[var(--accent-soft)] text-[var(--accent)]'
          : 'border-[var(--line)] text-[var(--text-3)] hover:border-[var(--accent)] hover:text-[var(--accent)]'
      }`}
    >
      <Icon name={following ? 'bookmarkFilled' : 'bookmark'} size={11} />
      {following ? '已追更' : '追更'}
      {summary && summary.new_count > 0 ? (
        <span className="num rounded-full bg-[var(--accent-fill)] px-1 text-[10px] leading-4 text-[var(--accent-on-fill)]">
          {summary.new_count}
        </span>
      ) : null}
    </button>
  )
}

/** 只有落在尾部 1 秒内才算看完；当前集由播放器自己显示实时进度。 */
function resumeLabel(
  episode: SeasonView['episodes'][number],
  seen: number | undefined,
): string | null {
  if (episode.current || !seen || seen <= 0) return null
  if (episode.duration_ms > 0 && seen >= episode.duration_ms - 1_000) return '已看完'
  return `播至 ${formatTime(seen)}`
}
