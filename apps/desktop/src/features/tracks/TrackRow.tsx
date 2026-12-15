import { useState } from 'react'
import type { Track } from '../../shared/lib/contract'
import { formatDuration } from '../../shared/lib/format'
import { Cover } from '../../shared/ui/Cover'
import { Equalizer } from '../../shared/ui/Equalizer'
import { Icon } from '../../shared/ui/Icon'
import { showContextMenu } from '../../shared/ui/ContextMenu'
import { ReactionButtons } from '../../shared/ui/ReactionButtons'
import { useAppStore } from '../../app/appStore'
import { DownloadButton } from '../downloads/DownloadButton'
import { AddToPlaylistModal } from '../library/AddToPlaylist'

/** 行高固定，既给窗口化一个准确的分页单位，也让 hover 不可能改变行高。 */
export const TRACK_ROW_HEIGHT = 40

type TrackRowProps = {
  track: Track
  index: number
  active: boolean
  playing: boolean
  onPlay: () => void
  onRemove?: (() => void) | undefined
  onMove?: ((fromKey: string, beforeKey: string | null) => void) | undefined
  prevKey?: string | null | undefined
  afterKey?: string | null | undefined
  afterNextKey?: string | null | undefined
}

export function TrackRow({
  track,
  index,
  active,
  playing,
  onPlay,
  onRemove,
  onMove,
  prevKey = null,
  afterKey = null,
  afterNextKey,
}: TrackRowProps) {
  const navigate = useAppStore((state) => state.navigate)
  const [adding, setAdding] = useState(false)
  const [edge, setEdge] = useState<'above' | 'below' | null>(null)
  const reorderable = Boolean(onMove)

  const menuItems = [
    { label: '播放', run: onPlay },
    { label: '观看视频', run: () => navigate({ kind: 'watch', track }, undefined, `row:${track.key}`) },
    { label: '加入歌单', run: () => setAdding(true) },
    ...(onMove && prevKey !== null ? [{ label: '上移', run: () => onMove(track.key, prevKey) }] : []),
    ...(onMove && afterNextKey !== undefined ? [{ label: '下移', run: () => onMove(track.key, afterNextKey) }] : []),
    ...(onRemove ? [{ label: '从歌单移除', run: onRemove }] : []),
  ]

  return (
    <div
      aria-current={active ? 'true' : undefined}
      draggable={reorderable}
      onDragStart={reorderable ? (event) => {
        event.dataTransfer.setData('text/plain', track.key)
        event.dataTransfer.effectAllowed = 'move'
      } : undefined}
      onDragOver={reorderable ? (event) => {
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        const rect = event.currentTarget.getBoundingClientRect()
        setEdge(event.clientY < rect.top + rect.height / 2 ? 'above' : 'below')
      } : undefined}
      onDragLeave={reorderable ? () => setEdge(null) : undefined}
      onDragEnd={reorderable ? () => setEdge(null) : undefined}
      onDrop={reorderable && onMove ? (event) => {
        event.preventDefault()
        const from = event.dataTransfer.getData('text/plain')
        const rect = event.currentTarget.getBoundingClientRect()
        const before = event.clientY < rect.top + rect.height / 2 ? track.key : afterKey
        setEdge(null)
        if (from && from !== track.key && from !== before) onMove(from, before)
      } : undefined}
      style={{
        height: TRACK_ROW_HEIGHT,
        borderTopColor: edge === 'above' ? 'var(--accent)' : undefined,
        borderBottomColor: edge === 'below' ? 'var(--accent)' : undefined,
      }}
      className={`group flex items-center gap-2 border-b border-hairline px-4 ${
        edge === 'above' ? 'border-t-2' : ''
      } ${edge === 'below' ? 'border-b-2' : ''}`}
      data-row="track"
      data-track-key={track.key}
      onContextMenu={event => showContextMenu(event, menuItems)}
    >
      <span className="num flex w-4 shrink-0 items-center justify-center font-mono text-[12px] text-[var(--text-2)]">
        {active && playing ? <Equalizer size="sm" /> : <span className={active ? 'text-[var(--accent)]' : ''}>{index + 1}</span>}
      </span>

      <button
        type="button"
        onClick={onPlay}
        aria-label={`播放 ${track.title}`}
        title={`播放 ${track.title}`}
        data-row="cover"
          className="relative h-9 w-9 shrink-0 overflow-hidden rounded-[4px] border border-[var(--line)] bg-[var(--ga1)]"
      >
        <Cover
          cover={track.cover}
          title={track.title}
          className="h-full w-full"
        />
      </button>

      <button type="button" onClick={onPlay} className="min-w-0 flex-1 text-left">
        <span
          className={[
            't block truncate text-[14px]',
            active ? 'text-[var(--accent)]' : 'text-[var(--text-2)] group-hover:text-[var(--text-1)]',
          ].join(' ')}
          title={track.title}
        >
          {track.title}
        </span>
        <span className="mt-0 block truncate text-[12px] text-[var(--text-2)]" title={track.artist}>
          {track.artist}
        </span>
      </button>

      <span className="num hidden w-10 shrink-0 text-right font-mono text-[12px] text-[var(--text-2)] sm:block">
        {formatDuration(track.duration_ms)}
      </span>

      <div className="flex shrink-0 items-center gap-1">
        <ReactionButtons track={track} size={14} />
        <button
          type="button"
          aria-label="加入歌单"
          title="加入歌单"
          onClick={() => setAdding(true)}
          className="t press flex items-center justify-center rounded-[4px] h-6 w-6 text-[var(--text-2)] hover:text-[var(--text-1)]"
        >
          <Icon name="plus" size={14} />
        </button>

        <button
          type="button"
          aria-label={`看视频 ${track.title}`}
          title="看视频"
          onClick={() => navigate({ kind: 'watch', track }, undefined, `row:${track.key}`)}
          data-focus-id={`row:${track.key}`}
          className="t press flex h-6 w-6 items-center justify-center rounded-[4px] text-[var(--text-3)] hover:text-[var(--text-1)]"
        >
          <Icon name="play" size={13} />
        </button>
        <DownloadButton trackKey={track.key} size={14} />
        {onRemove ? (
          <button
            type="button"
            aria-label={`从歌单移除 ${track.title}`}
            title="从歌单移除"
            onClick={onRemove}
            className="t press flex h-6 w-6 items-center justify-center rounded-[4px] text-[var(--text-3)] hover:text-[var(--danger)]"
          >
            <Icon name="close" size={13} />
          </button>
        ) : null}
      </div>

      <AddToPlaylistModal track={track} open={adding} onClose={() => setAdding(false)} />
    </div>
  )
}
