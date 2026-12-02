import { Select } from '../../shared/ui/Select'
import { isMouseAction, mouseActions, useMouseShortcuts } from '../watch/watchMouseShortcuts'

export function MouseShortcutSettings() {
  const settings = useMouseShortcuts()
  return (
    <div className="mt-4 border-t border-hairline pt-2">
      {(['back', 'forward'] as const).map((side) => (
        <label key={side} className="flex items-center justify-between gap-3 py-1.5 text-[14px] text-[var(--text-1)]">
          {side === 'back' ? '鼠标后退键' : '鼠标前进键'}
          <Select label={side === 'back' ? '鼠标后退键' : '鼠标前进键'} data-watch-mouse={side} value={settings[side]}
            options={Object.entries(mouseActions).map(([value, label]) => ({ value, label }))}
            onChange={value => { if (isMouseAction(value)) settings.setAction(side, value) }} />
        </label>
      ))}
    </div>
  )
}
