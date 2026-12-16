import { useCallback, useRef, useState } from 'react'
import { Slider } from '../../shared/ui/Slider'
import { AudioEffectsButton } from './AudioEffectsButton'
import { MediaButton } from './MediaButton'
import { usePlayerStore } from './playerStore'
import './volume-control.css'

export function VolumeControl({
  compact = false,
  effectsBelow = 'sm',
  onEffectsOpenChange,
}: {
  compact?: boolean
  effectsBelow?: 'sm' | 'lg'
  onEffectsOpenChange?: (open: boolean) => void
}) {
  const volume = usePlayerStore((state) => state.snapshot?.volume ?? 0.7)
  const setVolume = usePlayerStore((state) => state.setVolume)
  const toggleMute = usePlayerStore((state) => state.toggleMute)
  const dragStart = useRef<number | null>(null)
  const [draft, setDraft] = useState<number | null>(null)
  const [pointerOver, setPointerOver] = useState(false)
  const [effectsOpen, setEffectsOpen] = useState(false)
  const handleEffectsOpen = useCallback((open: boolean) => {
    setEffectsOpen(open)
    onEffectsOpenChange?.(open)
  }, [onEffectsOpenChange])
  const shown = draft ?? volume
  const percentage = `${Math.round(shown * 100)}%`

  return (
    <div
      className={`media-volume flex items-center text-[var(--text-2)] ${compact ? 'volume-compact relative' : 'gap-2'}`}
      data-open={compact && (pointerOver || draft !== null || effectsOpen) ? true : undefined}
      onPointerEnter={compact ? () => setPointerOver(true) : undefined}
      onPointerLeave={compact ? () => setPointerOver(false) : undefined}
      onPointerUp={compact ? (event) => {
        // WebKit 拖出滑杆再松手时，可能要等鼠标再次移动才更新 :hover。
        setPointerOver(event.currentTarget.contains(document.elementFromPoint(event.clientX, event.clientY)))
      } : undefined}
    >
      <MediaButton icon={shown === 0 ? 'mute' : shown < 0.5 ? 'volumeLow' : 'volume'}
        label={shown > 0 ? '静音' : '取消静音'} onClick={() => void toggleMute()} />
      <div data-volume-panel={compact ? '' : undefined} className={compact ? undefined : 'w-[84px]'}>
        <Slider
          value={shown}
          label="音量"
          step={0.05}
          size="sm"
          insetThumb
          onChange={(ratio) => {
            const value = Math.round(ratio * 100) / 100
            dragStart.current ??= volume
            setDraft(value)
            if (usePlayerStore.getState().snapshot?.volume !== value) void setVolume(value, false)
          }}
          onCancel={() => {
            if (dragStart.current !== null) void setVolume(dragStart.current, false)
            dragStart.current = null
            setDraft(null)
          }}
          onCommit={(value) => {
            dragStart.current = null
            setDraft(null)
            void setVolume(Math.round(value * 100) / 100)
          }}
          ariaValueText={percentage}
        />
        {compact && <span data-volume-value aria-hidden="true">{percentage}</span>}
        {compact && <span className={`col-span-2 border-t border-[var(--volume-edge,var(--line))] ${effectsBelow === 'lg' ? 'lg:hidden' : 'sm:hidden'}`}><AudioEffectsButton labeled onOpenChange={handleEffectsOpen} /></span>}
      </div>
    </div>
  )
}
