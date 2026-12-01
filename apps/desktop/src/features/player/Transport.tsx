import { useShortcutLabel } from '../settings/shortcutSettings'
import type { ReactNode } from 'react'
import { usePlayerStore } from './playerStore'
import { Icon } from '../../shared/ui/Icon'

function TransportButton({
  label,
  active = false,
  disabled = false,
  onClick,
  className = '',
  children,
}: {
  label: string
  active?: boolean
  disabled?: boolean
  onClick: () => void
  className?: string
  children: ReactNode
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={active || undefined}
      disabled={disabled}
      onClick={onClick}
      className={[
        't press flex h-8 w-8 items-center justify-center rounded-[4px]',
        active ? 'text-[var(--accent)]' : 'text-[var(--text-2)] hover:text-[var(--text-1)]',
        disabled ? 'cursor-default opacity-30' : '',
        className,
      ].join(' ')}
    >
      {children}
    </button>
  )
}

export function Transport() {
  const playKey = useShortcutLabel('playPause')
  const snapshot = usePlayerStore((state) => state.snapshot)
  const toggle = usePlayerStore((state) => state.toggle)
  const next = usePlayerStore((state) => state.next)
  const prev = usePlayerStore((state) => state.prev)
  const cycleRepeat = usePlayerStore((state) => state.cycleRepeat)
  const setShuffle = usePlayerStore((state) => state.setShuffle)

  const hasTrack = snapshot?.track != null
  const playing = snapshot?.phase === 'playing'
  const loading = snapshot?.phase === 'loading'
  const repeat = snapshot?.repeat ?? 'off'
  const shuffle = snapshot?.shuffle ?? false

  return (
    <div className="flex items-center gap-2">
      <TransportButton
        label={shuffle ? '关闭随机播放' : '随机播放'}
        active={shuffle}
        onClick={() => setShuffle(!shuffle)}
        className="hidden md:flex"
      >
        <Icon name="shuffle" size={16} />
      </TransportButton>
      <TransportButton label="上一首" disabled={!hasTrack} onClick={() => void prev()} className="hidden md:flex">
        <Icon name="prev" size={18} />
      </TransportButton>
      <button
        type="button"
        aria-label={playing ? '暂停' : '播放'}
        title={`${playing ? '暂停' : '播放'}（${playKey}）`}
        disabled={!hasTrack}
        onClick={() => void toggle()}
        className={[
          't press mx-1 flex h-10 w-10 items-center justify-center rounded-full',
          hasTrack
            ? 'bg-[var(--accent)] text-white active:scale-[0.96]'
            : 'cursor-default border border-[var(--line)] bg-[var(--panel-raised)] text-[var(--text-2)]',
        ].join(' ')}
      >
        {loading ? (
          <span className="h-4 w-4 animate-spin rounded-full border-2 border-transparent border-t-white" />
        ) : (
          <Icon name={playing ? 'pause' : 'play'} size={18} />
        )}
      </button>
      <TransportButton label="下一首" disabled={!hasTrack} onClick={() => void next()} className="hidden md:flex">
        <Icon name="next" size={18} />
      </TransportButton>
      <TransportButton
        label={repeat === 'off' ? '循环：关' : repeat === 'all' ? '循环：列表' : '循环：单曲'}
        active={repeat !== 'off'}
        onClick={() => void cycleRepeat()}
        className="hidden md:flex"
      >
        <Icon name={repeat === 'one' ? 'repeatOne' : 'repeat'} size={16} />
      </TransportButton>
    </div>
  )
}
