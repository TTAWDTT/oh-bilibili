import type { Track } from '../../shared/lib/contract'
import { VirtualList } from '../../shared/ui/VirtualList'
import { TRACK_ROW_HEIGHT, TrackRow } from './TrackRow'

/** 超过这个行数切窗口化；少于此值一次性渲染更简单，也少一层包装。 */
const VIRTUAL_THRESHOLD = 100

type TrackListProps = {
  tracks: readonly Track[]
  activeKey: string | null
  playing: boolean
  onPlay: (index: number) => void
  onRemove?: ((track: Track) => void) | undefined
  onMove?: ((fromKey: string, beforeKey: string | null) => void) | undefined
  scrollId?: string | undefined
}

export function TrackList({ tracks, activeKey, playing, onPlay, onRemove, onMove, scrollId }: TrackListProps) {
  const row = (track: Track, index: number) => (
    <TrackRow
      key={track.key}
      track={track}
      index={index}
      active={track.key === activeKey}
      playing={playing}
      onPlay={() => onPlay(index)}
      onRemove={onRemove ? () => onRemove(track) : undefined}
      onMove={onMove}
      prevKey={index > 0 ? tracks[index - 1]?.key ?? null : null}
      afterKey={tracks[index + 1]?.key ?? null}
      afterNextKey={index < tracks.length - 1 ? tracks[index + 2]?.key ?? null : undefined}
    />
  )

  if (tracks.length > VIRTUAL_THRESHOLD) {
    return <VirtualList id={scrollId} items={tracks} rowHeight={TRACK_ROW_HEIGHT} renderRow={row} />
  }

  return <div className="flex flex-col">{tracks.map((track, index) => row(track, index))}</div>
}
