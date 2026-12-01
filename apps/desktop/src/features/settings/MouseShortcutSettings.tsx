import { isMouseAction, mouseActions, useMouseShortcuts } from '../watch/watchMouseShortcuts'

export function MouseShortcutSettings() {
  const settings = useMouseShortcuts()
  return (
    <div className="mt-4 border-t border-hairline pt-2">
      {(['back', 'forward'] as const).map((side) => (
        <label key={side} className="flex items-center justify-between gap-3 py-1.5 text-[14px] text-[var(--text-1)]">
          {side === 'back' ? '鼠标后退键' : '鼠标前进键'}
          <select
            data-watch-mouse={side}
            className="rounded-[6px] border border-[var(--line)] bg-[var(--panel)] px-2 py-1 text-[13px]"
            value={settings[side]}
            onChange={(event) => {
              const value = event.currentTarget.value
              if (isMouseAction(value)) settings.setAction(side, value)
            }}
          >
            {Object.entries(mouseActions).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </label>
      ))}
    </div>
  )
}
