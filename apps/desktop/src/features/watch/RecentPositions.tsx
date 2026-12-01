import type { Track } from '../../shared/lib/contract'
import { formatTime } from '../../shared/lib/format'
import { type RecentPosition } from './recentPositionStore'

export function RecentPositions({
  track,
  positions,
  pageCount,
  onSeek,
}: {
  track: Track
  positions: RecentPosition[]
  pageCount: number
  onSeek: (at: number, page: number) => void
}) {
  return (
    <div data-recent-positions className="px-2 py-2">
      {positions.length === 0 ? (
        <p className="px-2 pb-2 text-[12px] text-[var(--text-3)]">暂无离开记录</p>
      ) : (
        <ol className="flex flex-col gap-y-0.5 px-1 pb-1">
          {positions.map((position) => (
            <li key={`${position.page}-${position.at}-${position.leftAt}`}>
              <button
                type="button"
                data-recent-position
                data-position-page={position.page}
                data-position-at={position.at}
                onClick={() => onSeek(position.at, position.page)}
                className="t flex w-full items-baseline gap-2 rounded-[4px] px-2 py-1 text-left hover:bg-[var(--panel-alt)]"
              >
                <span className="num shrink-0 text-[11px] text-[var(--accent)]">{formatTime(position.at)}</span>
                <span className="line-clamp-1 min-w-0 text-[12px] text-[var(--text-1)]">
                  {pageCount > 1 ? `P${position.page}` : track.title}
                </span>
              </button>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}
