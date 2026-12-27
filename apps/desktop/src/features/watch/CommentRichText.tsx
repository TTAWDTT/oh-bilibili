import { createContext, useContext } from 'react'
import type { ReactNode } from 'react'
import { useAppStore } from '../../app/appStore'
import * as ipc from '../../shared/lib/ipc'
import type { CommentMedal } from '../../shared/lib/contract'
import { findCommentTimes } from './commentTime'
import type { CommentAnchor, NotePage } from './commentTime'
import { CommentTimeLink } from './CommentTimeLink'

export const TimeSource = createContext<{ trackKey: string; pages: NotePage[] }>({ trackKey: '', pages: [] })
export type SeekTime = (ms: number, page?: number) => void

/** 把一段纯文字里的 @名字 换成可点链接；名字必须出现在接口给的 members 里。 */
function mentionNodes(
  text: string,
  mentions: [string, number][],
  open: (name: string, mid: number) => void,
  keyBase: number,
): ReactNode[] {
  // URL 整段保留，@ 只在非 URL 段落里找，避免把链接路径里的 @ 拆开。
  const parts = text.split(/(https?:\/\/[^\s]+)/g)
  const nodes: ReactNode[] = []
  parts.forEach((part, index) => {
    if (/^https?:\/\//.test(part)) {
      const url = part.replace(/[.,;:!?，。；、）…]+$/, '')
      const trailing = part.slice(url.length)
      nodes.push(
        <button
          key={`${keyBase}-url-${index}`}
          type="button"
          onClick={() => void ipc.openExternal(url).catch(() => {})}
          className="t break-all text-left text-[var(--accent)] hover:underline"
        >
          {url}
        </button>,
      )
      if (trailing) nodes.push(trailing)
      return
    }
    if (mentions.length === 0) {
      nodes.push(part)
      return
    }
    nodes.push(...mentionLinks(part, mentions, open, keyBase * 100 + index))
  })
  return nodes
}

/** 在纯文字里找已知用户名的 @；前后都留边界，避免 @foo 命中 @foobar。 */
function mentionLinks(
  text: string,
  mentions: [string, number][],
  open: (name: string, mid: number) => void,
  keyBase: number,
): ReactNode[] {
  const names = [...mentions]
    .sort((a, b) => b[0].length - a[0].length)
    .map(([name]) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const pattern = new RegExp(
    `(^|[^/@])@(${names.join('|')})(?![\\p{L}\\p{N}_])`,
    'gu',
  )
  const nodes: ReactNode[] = []
  let last = 0
  for (const match of text.matchAll(pattern)) {
    const prefix = match[1] ?? ''
    const at = (match.index ?? 0) + prefix.length
    if (at > last) nodes.push(text.slice(last, at))
    const name = match[2] ?? ''
    const mid = mentions.find(([value]) => value === name)?.[1] ?? 0
    nodes.push(
      <button
        key={`${keyBase}-${at}`}
        type="button"
        onClick={() => open(name, mid)}
        className="t text-[var(--accent)] hover:underline"
      >
        @{name}
      </button>,
    )
    last = (match.index ?? 0) + match[0].length
  }
  if (last < text.length) {
    nodes.push(text.slice(last))
  }
  return nodes
}

/** 把评论里的 [表情] 代号换成 B 站表情图，@用户 换成可点链接，其余文字原样保留。 */
export function CommentRichText({
  text,
  emotes,
  mentions,
}: {
  text: string
  emotes: [string, string][]
  mentions: [string, number][]
}) {
  if (emotes.length === 0 && mentions.length === 0) {
    return (
      <>
        {mentionNodes(
          text,
          mentions,
          (name, mid) => useAppStore.getState().navigate({ kind: 'author', name, mid }),
          0,
        )}
      </>
    )
  }
  const map = new Map(emotes)
  const nodes: ReactNode[] = []
  let buffer = ''
  let chunk = 0
  const flush = (): void => {
    if (!buffer) return
    nodes.push(
      ...mentionNodes(
        buffer,
        mentions,
        (name, mid) => useAppStore.getState().navigate({ kind: 'author', name, mid }),
        chunk,
      ),
    )
    buffer = ''
    chunk += 1
  }
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '[') {
      const end = text.indexOf(']', i)
      const code = end > i ? text.slice(i, end + 1) : ''
      const url = code ? map.get(code) : undefined
      if (url) {
        flush()
        nodes.push(
          <img
            key={`${i}-${code}`}
            src={url}
            alt={code}
            title={code}
            referrerPolicy="no-referrer"
            className="mx-[1px] inline-block h-[20px] w-auto align-[-4px]"
          />,
        )
        i = end
        continue
      }
    }
    buffer += text[i]
  }
  flush()
  return <>{nodes}</>
}

export function CommentText({
  text, emotes, mentions, onSeek, anchors,
}: {
  text: string
  emotes: [string, string][]
  mentions: [string, number][]
  onSeek?: SeekTime | undefined
  anchors?: CommentAnchor[]
}) {
  const { trackKey, pages } = useContext(TimeSource)
  const times = anchors ?? findCommentTimes(text, pages, trackKey)
  if (!onSeek || times.length === 0) {
    if (!emotes.length && !mentions.length && !/https?:\/\//.test(text)) return text
    return <CommentRichText text={text} emotes={emotes} mentions={mentions} />
  }
  const nodes: ReactNode[] = []
  let last = 0
  for (const anchor of times) {
    if (anchor.start > last) {
      nodes.push(<CommentRichText key={`text:${last}`} text={text.slice(last, anchor.start)} emotes={emotes} mentions={mentions} />)
    }
    nodes.push(
      <CommentTimeLink key={`time:${anchor.start}`} anchor={anchor} pages={pages} onSeek={onSeek}>
        {text.slice(anchor.start, anchor.end)}
      </CommentTimeLink>,
    )
    last = anchor.end
  }
  if (last < text.length) nodes.push(<CommentRichText key={`text:${last}`} text={text.slice(last)} emotes={emotes} mentions={mentions} />)
  return <>{nodes}</>
}

/** 接口给的是 0xAARRGGBB，取低 24 位当 CSS 颜色。 */
function medalColor(value: number): string {
  return `#${(value & 0xffffff).toString(16).padStart(6, '0')}`
}

/** B 站粉丝牌：名字一段渐变胶囊，右侧等级块。 */
export function CommentMedalBadge({ medal }: { medal: CommentMedal }) {
  return (
    <span
      className="flex h-[18px] shrink-0 items-center overflow-hidden whitespace-nowrap rounded-[2px] border text-[11px] leading-[15px]"
      style={{
        borderColor: medalColor(medal.color_border),
        background: `linear-gradient(90deg, ${medalColor(medal.color)}, ${medalColor(medal.color_end)})`,
      }}
      title={`${medal.name} ${medal.level}`}
    >
      <span className="px-1" style={{ color: medalColor(medal.color_name) }}>
        {medal.name}
      </span>
      <span
        className="flex h-full items-center px-1"
        style={{ background: medalColor(medal.level_bg), color: medalColor(medal.color_level) }}
      >
        {medal.level}
      </span>
    </span>
  )
}
