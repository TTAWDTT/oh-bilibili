import { useState } from 'react'
import { isImeComposing } from '../../shared/lib/ime'
import { Modal } from '../../shared/ui/Modal'
import type { LaterGroup } from './watchLaterGroups'

export function WatchLaterGroupPicker({ groups, onMove, onClose }: {
  groups: LaterGroup[]
  onMove: (name: string | null) => void
  onClose: () => void
}) {
  const [name, setName] = useState('')
  return (
    <Modal open onClose={onClose} title="分到清单" description={null} width="max-w-sm">
      <div className="flex max-h-56 flex-col overflow-auto">
        {groups.map((group) => (
          <button type="button" key={group.name} onClick={() => onMove(group.name)}
            className="t rounded px-3 py-2 text-left text-[14px] hover:bg-[var(--panel-alt)]">{group.name}</button>
        ))}
        {groups.length > 0 && <button type="button" onClick={() => onMove(null)}
          className="t rounded px-3 py-2 text-left text-[13px] text-[var(--text-3)] hover:bg-[var(--panel-alt)]">移出分组</button>}
      </div>
      <form className="mt-2 flex gap-2" onSubmit={(event) => {
        event.preventDefault()
        if (name.trim()) onMove(name.trim())
      }}>
        <input autoFocus aria-label="新清单名称" placeholder="新清单名称" value={name} maxLength={32}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && isImeComposing(event)) event.preventDefault()
          }}
          className="min-w-0 flex-1 rounded border border-[var(--line)] bg-[var(--panel)] px-3 py-2 text-[14px]" />
        <button type="submit" disabled={!name.trim()}
          className="rounded bg-[var(--accent-fill)] px-3 py-1 text-[13px] text-[var(--accent-on-fill)] disabled:opacity-40">保存</button>
      </form>
    </Modal>
  )
}
