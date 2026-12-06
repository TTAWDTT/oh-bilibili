import { useEffect } from 'react'
import type { MouseEvent } from 'react'
import { createPortal } from 'react-dom'
import { create } from 'zustand'
import { AnchoredPanel, type Anchor } from './AnchoredPanel'

type Action = { label: string; run: () => void }
const useContextMenu = create<{ menu: { anchor: Anchor; actions: Action[] } | null }>(() => ({ menu: null }))
const width = 176
const editable = 'input, textarea, [contenteditable="true"]'

export function showContextMenu(event: MouseEvent<HTMLElement>, actions: Action[]) {
  const target = event.target as HTMLElement
  const row = event.currentTarget
  if (!row.contains(target) || target.closest(editable)) return
  event.preventDefault()
  event.stopPropagation()
  const nearest = target.closest<HTMLElement>('button, a, [tabindex]')
  const trigger = nearest && row.contains(nearest) ? nearest : row.querySelector<HTMLElement>('button') ?? row
  const rect = trigger.getBoundingClientRect()
  const x = event.clientX || rect.left
  const y = event.clientY || rect.bottom
  useContextMenu.setState({ menu: { actions, anchor: { trigger, left: Math.max(8, Math.min(x, innerWidth - width - 8)), top: y, anchorTop: y } } })
}

function closeMenu() { useContextMenu.setState({ menu: null }) }

export function ContextMenu() {
  const menu = useContextMenu(state => state.menu)
  useEffect(() => {
    const suppress = (event: globalThis.MouseEvent) => {
      if (event.target instanceof Element && !event.target.closest(editable)) event.preventDefault()
    }
    document.addEventListener('contextmenu', suppress)
    window.addEventListener('blur', closeMenu)
    return () => {
      document.removeEventListener('contextmenu', suppress)
      window.removeEventListener('blur', closeMenu)
    }
  }, [])
  if (!menu) return null
  return createPortal(<AnchoredPanel anchor={menu.anchor} onClose={closeMenu} label="快捷操作" width={width}>
    <div role="menu" className="p-1" onKeyDown={event => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        closeMenu()
        menu.anchor.trigger?.focus({ preventScroll: true })
        return
      }
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
      event.preventDefault()
      event.stopPropagation()
      const buttons = Array.from(event.currentTarget.querySelectorAll('button'))
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
      buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
    }}>
      {menu.actions.map(action => <button type="button" role="menuitem" key={action.label}
        className="block w-full rounded px-3 py-2 text-left text-[13px] text-[var(--text-1)] hover:bg-[var(--hover)] focus-visible:bg-[var(--hover)]"
        onClick={() => { closeMenu(); menu.anchor.trigger?.focus({ preventScroll: true }); action.run() }}>
        {action.label}
      </button>)}
    </div>
  </AnchoredPanel>, document.body)
}
