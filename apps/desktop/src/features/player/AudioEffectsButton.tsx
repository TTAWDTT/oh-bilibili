import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Icon } from '../../shared/ui/Icon'
import { AnchoredPanel, buttonAnchor, type Anchor } from '../../shared/ui/AnchoredPanel'
import { usePlayerStore } from './playerStore'

export function AudioEffectsButton({
  labeled = false,
  onOpenChange,
}: {
  labeled?: boolean
  onOpenChange?: (open: boolean) => void
}) {
  const [anchor, setAnchor] = useState<Anchor | null>(null)
  const active = usePlayerStore((state) => Boolean(state.snapshot?.normalize || state.snapshot?.voice))
  useEffect(() => {
    onOpenChange?.(anchor !== null)
    return () => {
      if (anchor !== null) onOpenChange?.(false)
    }
  }, [anchor, onOpenChange])
  return (
    <>
      <button
        type="button"
        aria-label="声音设置"
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
        title="声音设置"
        onClick={(event) => setAnchor(anchor ? null : buttonAnchor(event.currentTarget, 176))}
        className={`t press flex h-8 shrink-0 items-center justify-center rounded-[4px] ${
          active || anchor ? 'text-[var(--accent)]' : 'text-[var(--volume-label,var(--text-2))] hover:text-[var(--accent)]'
        } ${labeled ? 'w-full gap-2' : 'w-8'}`}
      >
        <Icon name="audioSliders" size={16} />
        {labeled && <span>声音设置</span>}
      </button>
      {createPortal(<AnchoredPanel anchor={anchor} onClose={() => setAnchor(null)} label="声音设置" width={176}>
        <AudioEffectOptions />
      </AnchoredPanel>, document.body)}
    </>
  )
}

export function AudioEffectOptions() {
  const normalize = usePlayerStore((state) => state.snapshot?.normalize ?? false)
  const voice = usePlayerStore((state) => state.snapshot?.voice ?? false)
  const setEffect = usePlayerStore((state) => state.setAudioEffect)
  return ([['normalize', '音量一致', normalize], ['voice', '人声优先', voice]] as const).map(([effect, label, checked]) => (
    <label key={effect} className="flex cursor-pointer items-center justify-between gap-6 px-3 py-2 text-[13px]">
      {label}
      <input
        type="checkbox"
        checked={checked}
        onChange={(event) => void setEffect(effect, event.currentTarget.checked)}
        className="h-4 w-4 accent-[var(--accent)]"
      />
    </label>
  ))
}
