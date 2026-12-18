import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type Ref } from 'react'
import { Icon } from './Icon'
import { shouldDismissOnScroll } from './popoverDismiss'

type Choice<T> = { value: T; label: string; disabled?: boolean; group?: string }

export function Select<T extends string | number>({
  label, value, options, onChange, disabled, ref, ...attributes
}: {
  label: string
  value: T | null
  options: readonly Choice<T>[]
  onChange: (value: T) => void
  disabled?: boolean
  ref?: Ref<HTMLButtonElement>
}) {
  const id = useId()
  const list = useRef<HTMLDivElement>(null)
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null)
  const open = anchor !== null
  const typed = useRef({ text: '', at: 0 })
  const [active, setActive] = useState(-1)
  const selected = options.findIndex(option => option.value === value)

  function show(button: HTMLButtonElement) {
    button.focus({ preventScroll: true })
    list.current!.showPopover()
    setAnchor(button)
    setActive(selected !== -1 && !options[selected]!.disabled ? selected : options.findIndex(option => !option.disabled))
  }

  useLayoutEffect(() => {
    if (!anchor) return
    const menu = list.current!
    const rect = anchor.getBoundingClientRect()
    menu.style.minWidth = rect.width + 'px'
    const below = window.innerHeight - rect.bottom
    const above = rect.top
    const flip = below < menu.scrollHeight + 8 && above > below
    menu.style.maxHeight = Math.min(320, Math.max(0, (flip ? above : below) - 12)) + 'px'
    menu.style.top = (flip ? rect.top - menu.offsetHeight - 4 : rect.bottom + 4) + 'px'
    menu.style.left = Math.max(4, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 4)) + 'px'
  }, [anchor])

  function choose(index: number) {
    const option = options[index]
    if (!option || option.disabled) return
    list.current!.hidePopover()
    onChange(option.value)
  }

  const clearTyped = () => {
    typed.current = { text: '', at: 0 }
  }

  function keyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return
    const { key } = event
    if (event.metaKey || event.ctrlKey || event.altKey) return
    const now = performance.now()
    const typingActive = now - typed.current.at < 600 && typed.current.text.length > 0
    if (key === 'Tab') {
      clearTyped()
      if (open) list.current!.hidePopover()
      return
    }
    if (key === 'Escape') {
      clearTyped()
      if (!open) return
      list.current!.hidePopover()
    } else if (key === 'Enter' || (key === ' ' && !typingActive)) {
      clearTyped()
      if (open) choose(active)
      else show(event.currentTarget)
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(key)) {
      clearTyped()
      if (!open) show(event.currentTarget)
      const indices = options.flatMap((option, i) => option.disabled ? [] : [i])
      const position = indices.indexOf(open ? active : selected)
      const next = key === 'Home' ? 0 : key === 'End' ? indices.length - 1
        : Math.min(indices.length - 1, Math.max(0, position + (key === 'ArrowDown' ? 1 : -1)))
      setActive(indices[next] ?? -1)
    } else if (key.length === 1) {
      const lower = key.toLocaleLowerCase()
      const repeated = typingActive && typed.current.text === lower
      const prefix = typingActive && !repeated ? typed.current.text + lower : lower
      const matches = (index: number) => {
        const option = options[index]
        return Boolean(option && !option.disabled && option.label.toLocaleLowerCase().startsWith(prefix))
      }
      let found = -1
      const start = repeated ? active + 1 : 0
      for (let offset = 0; offset < options.length; offset += 1) {
        const idx = (start + offset) % options.length
        if (matches(idx)) {
          found = idx
          break
        }
      }
      if (found >= 0 || open) typed.current = { text: prefix, at: now }
      if (found >= 0) {
        if (!open) show(event.currentTarget)
        setActive(found)
      } else if (!open) {
        return
      }
    } else {
      return
    }
    event.preventDefault()
    event.stopPropagation()
  }

  useEffect(() => {
    if (disabled && anchor && list.current?.matches(':popover-open')) list.current.hidePopover()
  }, [disabled, anchor])

  useEffect(() => {
    if (!anchor) return
    const menu = list.current!
    const close = () => menu.hidePopover()
    const scroll = (event: Event) => {
      if (shouldDismissOnScroll(event.target, menu, anchor)) close()
    }
    window.addEventListener('resize', close)
    window.addEventListener('scroll', scroll, true)
    return () => {
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', scroll, true)
    }
  }, [anchor])

  useEffect(() => {
    if (open) document.getElementById(id + '-' + active)?.scrollIntoView({ block: 'nearest' })
  }, [active, open, id])

  function menuOptions() {
    const groups: { label: string | undefined; start: number; options: Choice<T>[] }[] = []
    options.forEach((option, index) => {
      const last = groups.at(-1)
      if (last && last.label === option.group) last.options.push(option)
      else groups.push({ label: option.group, start: index, options: [option] })
    })
    return groups.map(group => {
      const items = group.options.map((option, offset) => {
        const index = group.start + offset
        return <div key={option.value} id={id + '-' + index} role="option" aria-selected={index === selected}
          aria-disabled={option.disabled} data-active={index === active} data-value={option.value} onClick={() => choose(index)}>
          {option.label}{index === selected && <Icon name="check" size={13} />}
        </div>
      })
      return group.label ? <div key={group.start} role="group" aria-label={group.label}>
        <div aria-hidden="true" className="choice-group">{group.label}</div>{items}
      </div> : <Fragment key={group.start}>{items}</Fragment>
    })
  }

  return <>
    <button {...attributes} type="button" popoverTarget={id} role="combobox" aria-label={label} aria-controls={id} ref={ref}
      value={value ?? ''} disabled={disabled} aria-expanded={open} aria-activedescendant={open && active >= 0 ? id + '-' + active : undefined}
      className="choice-trigger" onKeyDown={keyDown}
      onBlur={() => { if (open) list.current!.hidePopover() }}
      onClick={event => { event.preventDefault(); if (open) list.current!.hidePopover(); else show(event.currentTarget) }}>
      <span className="truncate">{options[selected]?.label ?? label}</span><Icon name="chevronRight" size={12} className="rotate-90 shrink-0" />
    </button>
    <div id={id} ref={list} popover="auto" role={open ? 'listbox' : undefined} aria-label={label} className="choice-menu"
      onToggle={event => { if (event.newState === 'closed') { clearTyped(); setAnchor(null) } }}
      onMouseDown={event => event.preventDefault()} onClick={event => event.preventDefault()}>
      {open && menuOptions()}
    </div>
  </>
}
