import { createContext, useContext, useLayoutEffect, useRef, useState } from 'react'
import type { KeyboardEvent, MouseEvent } from 'react'
import { useAppStore } from '../../app/appStore'
import type { DynamicReturn } from '../../app/appStore'
import { toastFailure } from '../../app/notice'
import * as ipc from '../../shared/lib/ipc'
import { Icon } from '../../shared/ui/Icon'

export type DynamicOpenEvent = MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>
export type OpenDynamic = (event: DynamicOpenEvent) => void
export type OpenDynamicItem = (item: ipc.DynamicItem, event: DynamicOpenEvent) => void
export type DynamicBody = { id: string; initiallyExpanded: boolean }

export const CardPosition = createContext<((event: DynamicOpenEvent) => DynamicReturn | undefined) | undefined>(undefined)

export function discussionUrl(id: string): string {
  return `https://t.bilibili.com/${id}`
}

export function openDiscussion(id: string): void {
  void ipc.openExternal(discussionUrl(id)).catch((cause) => toastFailure('打开动态讨论', cause))
}

export function DiscussionLink({ item }: { item: ipc.DynamicItem }) {
  return (
    <a
      href={discussionUrl(item.id)}
      onClick={(event) => { event.preventDefault(); openDiscussion(item.id) }}
      onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); openDiscussion(item.id) } }}
      aria-label={`在浏览器查看${item.author}的动态讨论`}
      className="t inline-flex items-center gap-1 text-[12px] text-[var(--text-2)] hover:text-[var(--accent-strong-hover)]"
    >
      查看讨论 <Icon name="external" size={11} />
    </a>
  )
}

/** 动态正文：超过六行折起来，B 站卡片也是先露出前几行再给「展开」。 */
export function DynamicRichText({ text, nodes, body, discuss }: {
  text: string; nodes: ipc.DynamicNode[] | undefined; body: DynamicBody; discuss?: string
}) {
  const position = useContext(CardPosition)
  const fromFocus = (event: DynamicOpenEvent) => position ? undefined : event.currentTarget.closest<HTMLElement>('[data-focus-id]')?.dataset.focusId
  const navigate = useAppStore((state) => state.navigate)
  const setHeroQuery = useAppStore((state) => state.setHeroQuery)
  const [expanded, setExpanded] = useState(body.initiallyExpanded)
  const [overflow, setOverflow] = useState(false)
  const textRef = useRef<HTMLParagraphElement | null>(null)
  const linkClass = 't break-words text-left text-[var(--accent)] hover:underline'
  const bodyNodes = nodes?.length ? nodes.map((node, index) => {
    switch (node.kind) {
      case 'text': return node.text
      case 'emoji': return <img key={index} src={node.image} alt={node.text} title={node.text}
        referrerPolicy="no-referrer" className="inline-block h-[1.35em] w-[1.35em] align-text-bottom object-contain" />
      case 'mention': return <button key={index} type="button" className={linkClass} data-dynamic-open={`mention-${body.id}-${index}`}
        onClick={event => navigate({ kind: 'author', mid: node.mid, name: node.text.trim().replace(/^@/, '') }, position?.(event), fromFocus(event))}>{node.text}</button>
      case 'video': return <button key={index} type="button" className={linkClass} data-dynamic-open={`video-${body.id}-${index}`}
        onClick={event => navigate({ kind: 'watch', track: { key: node.bvid, title: node.text, artist: '', cover: null, duration_ms: null } }, position?.(event), fromFocus(event))}>
        {node.text}
      </button>
      case 'topic': return <button key={index} type="button" className={linkClass}
        onClick={() => setHeroQuery(node.text.replace(/^#|#$/g, ''))}>{node.text}</button>
      case 'link': return <a key={index} className={linkClass} href={node.url}
        onClick={(event) => { event.preventDefault(); void ipc.openExternal(node.url).catch(cause => toastFailure('打开链接', cause)) }}
        onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); void ipc.openExternal(node.url).catch(cause => toastFailure('打开链接', cause)) } }}>
        {node.text}<Icon name="external" size={10} className="inline" />
      </a>
    }
  }) : text.split(/(https?:\/\/[^\s<>，。]+|#[^#\s]{1,40}#)/g).map((part, index) => {
    if (/^https?:\/\//.test(part)) {
      return (
        <a
          key={index}
          href={part}
          onClick={(event) => {
            event.preventDefault()
            void ipc.openExternal(part).catch((cause) => toastFailure('打开链接', cause))
          }}
          onAuxClick={(event) => {
            if (event.button === 1) {
              event.preventDefault()
              void ipc.openExternal(part).catch((cause) => toastFailure('打开链接', cause))
            }
          }}
          className="t break-all text-[var(--accent)] hover:underline"
        >
          {part}<Icon name="external" size={10} className="inline" />
        </a>
      )
    }
    if (!part.startsWith('#') || !part.endsWith('#') || part.length < 3) return part
    return (
      <button
        key={index}
        type="button"
        onClick={() => setHeroQuery(part.slice(1, -1))}
        className="t text-left text-[var(--accent)] hover:underline"
      >
        {part}
      </button>
    )
  })

  useLayoutEffect(() => {
    const element = textRef.current
    if (!element) return
    const measure = (): void => {
      if (expanded) return
      setOverflow(element.scrollHeight > element.clientHeight + 1)
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [text, expanded])

  return (
    <div className="mb-3">
      <p
        ref={textRef}
        role={discuss ? 'button' : undefined}
        tabIndex={discuss ? 0 : undefined}
        onClick={discuss ? (event) => {
          const interactive = event.target instanceof Element ? event.target.closest('button,a') : null
          if ((interactive && event.currentTarget.contains(interactive)) || window.getSelection()?.toString()) return
          openDiscussion(discuss)
        } : undefined}
        onKeyDown={discuss ? (event) => {
          if (event.target !== event.currentTarget) return
          if (event.key !== 'Enter' && event.key !== ' ') return
          event.preventDefault()
          openDiscussion(discuss)
        } : undefined}
        className={`select-text whitespace-pre-wrap break-words text-reading-body text-[var(--text-1)] ${discuss ? 'cursor-pointer rounded-[4px] focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--accent)]' : ''} ${expanded ? '' : 'line-clamp-6'}`}
      >
        {bodyNodes}
      </p>
      {overflow || expanded ? (
        <button
          type="button"
          name="dynamic-body"
          value={body.id}
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
          className="t mt-1 text-[13px] text-[var(--accent)] hover:underline"
        >
          {expanded ? '收起' : '展开'}
        </button>
      ) : null}
    </div>
  )
}
