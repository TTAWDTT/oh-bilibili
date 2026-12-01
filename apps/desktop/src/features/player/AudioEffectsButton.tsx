import { useState } from 'react'
import { Icon } from '../../shared/ui/Icon'
import { Modal } from '../../shared/ui/Modal'
import { usePlayerStore } from './playerStore'

export function AudioEffectsButton({ labeled = false }: { labeled?: boolean }) {
  const [open, setOpen] = useState(false)
  const normalize = usePlayerStore((state) => state.snapshot?.normalize ?? false)
  const voice = usePlayerStore((state) => state.snapshot?.voice ?? false)
  const setEffect = usePlayerStore((state) => state.setAudioEffect)
  return (
    <>
      <button
        type="button"
        aria-label="声音设置"
        aria-haspopup="dialog"
        aria-expanded={open}
        title="声音设置"
        onClick={() => setOpen(true)}
        className={`t press flex h-7 shrink-0 items-center justify-center rounded-[4px] hover:text-[var(--accent)] ${labeled ? 'w-full gap-2' : 'w-7'}`}
      >
        <Icon name="audioSliders" size={16} />
        {labeled && <span>声音设置</span>}
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title="声音设置" description={null} width="max-w-xs">
        {([['normalize', '音量一致', normalize], ['voice', '人声优先', voice]] as const).map(([effect, label, checked]) => (
          <label key={effect} className="flex cursor-pointer items-center justify-between gap-6 py-2 text-[14px] text-[var(--text-1)]">
            {label}
            <input
              type="checkbox"
              checked={checked}
              onChange={(event) => void setEffect(effect, event.currentTarget.checked)}
              className="h-4 w-4 accent-[var(--accent)]"
            />
          </label>
        ))}
      </Modal>
    </>
  )
}
