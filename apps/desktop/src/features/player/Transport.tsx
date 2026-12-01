import { useShortcutLabel } from '../settings/shortcutSettings'
import { usePlayerStore } from './playerStore'
import { MediaButton } from './MediaButton'

export function Transport({ stage = false }: { stage?: boolean }) {
  const playKey = useShortcutLabel('playPause')
  const snapshot = usePlayerStore((state) => state.snapshot)
  const toggle = usePlayerStore((state) => state.toggle)
  const next = usePlayerStore((state) => state.next)
  const prev = usePlayerStore((state) => state.prev)
  const cycleRepeat = usePlayerStore((state) => state.cycleRepeat)
  const setShuffle = usePlayerStore((state) => state.setShuffle)
  const hasTrack = snapshot?.track != null
  const playing = snapshot?.phase === 'playing'
  const playLabel = playing ? '暂停' : '播放'
  const repeat = snapshot?.repeat ?? 'off'
  const shuffle = snapshot?.shuffle ?? false

  return (
    <div role="group" aria-label="播放控制" className={`media-transport ${stage ? 'media-stage' : 'media-bar'}`}>
      <MediaButton icon="shuffle" label={shuffle ? '关闭随机播放' : '随机播放'} aria-pressed={shuffle}
        onClick={() => setShuffle(!shuffle)} className="media-mode" />
      <div className="media-transport-core">
        <MediaButton icon="prev" label="上一首" disabled={!hasTrack} onClick={() => void prev()} />
        <MediaButton primary icon={playing ? 'pause' : 'play'} label={playLabel} title={`${playLabel}（${playKey}）`}
          disabled={!hasTrack} busy={snapshot?.phase === 'loading'} onClick={() => void toggle()} />
        <MediaButton icon="next" label="下一首" disabled={!hasTrack} onClick={() => void next()} />
      </div>
      <MediaButton icon={repeat === 'one' ? 'repeatOne' : 'repeat'}
        label={repeat === 'off' ? '循环：关' : repeat === 'all' ? '循环：列表' : '循环：单曲'}
        aria-pressed={repeat !== 'off'} onClick={() => void cycleRepeat()} className="media-mode" />
    </div>
  )
}
