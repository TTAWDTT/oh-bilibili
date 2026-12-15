import { PageError } from '../../shared/ui/PageError'
import { PageTitle } from '../../shared/ui/PageTitle'
import { createContext, useContext, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { FollowingInbox } from './FollowingInbox'
import { trackFromPost } from './followingInboxModel'
import { useAuthStore } from '../auth/authStore'
import { cachedFollowing } from '../library/followingIndex'
import type { KeyboardEvent, MouseEvent, ReactNode } from 'react'
import { useAppStore } from '../../app/appStore'
import type { DynamicReturn, DynamicTab } from '../../app/appStore'
import { toastDone, toastFailure } from '../../app/notice'
import * as ipc from '../../shared/lib/ipc'
import type { Followed, WireError } from '../../shared/lib/contract'
import { toWireError } from '../../shared/lib/errors'
import { formatCount, formatDuration } from '../../shared/lib/format'
import { Avatar } from '../../shared/ui/Avatar'
import { AuthorHoverCard, useAuthorHover } from '../../shared/ui/AuthorHoverCard'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { Cover } from '../../shared/ui/Cover'
import { EmptyState } from '../../shared/ui/EmptyState'
import { Icon } from '../../shared/ui/Icon'
import { openPhoto } from '../../shared/ui/ImageViewer'

/** 阅读列：信息流本身保持窄列，读起来不横跨整屏。 */
const FEED = 'mx-auto w-full max-w-[700px] px-4 md:px-0'
/** 页标题与分类沿用公共页边距，跟关注、周刊落在同一条左缘（#258）。 */
const HEADER = 'px-4 md:px-8'
/** 信息流在宽窗右侧让出作者筛选列，所以外层比 FEED 宽一点。 */
const FEED_WIDE = 'mx-auto w-full max-w-[980px] px-4 md:px-8'
const TABS: { key: DynamicTab; label: string }[] = [
  { key: 'all', label: '全部' },
  { key: 'video', label: '视频投稿' },
  { key: 'opus', label: '图文' },
  { key: 'inbox', label: '投稿收件箱' },
]

type DynamicOpenEvent = MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>
type OpenDynamic = (event: DynamicOpenEvent) => void
type OpenDynamicItem = (item: ipc.DynamicItem, event: DynamicOpenEvent) => void
type DynamicBody = { id: string; initiallyExpanded: boolean }

const CardPosition = createContext<((event: DynamicOpenEvent) => DynamicReturn | undefined) | undefined>(undefined)

function discussionUrl(id: string): string {
  return `https://t.bilibili.com/${id}`
}

function openDiscussion(id: string): void {
  void ipc.openExternal(discussionUrl(id)).catch((cause) => toastFailure('打开动态讨论', cause))
}

function DiscussionLink({ item }: { item: ipc.DynamicItem }) {
  return (
    <a
      href={discussionUrl(item.id)}
      onClick={(event) => { event.preventDefault(); openDiscussion(item.id) }}
      aria-label={`在浏览器查看${item.author}的动态讨论`}
      className="t inline-flex items-center gap-1 text-[12px] text-[var(--text-2)] hover:text-[var(--accent-strong-hover)]"
    >
      查看讨论 <Icon name="external" size={11} />
    </a>
  )
}

/** 动态正文：超过六行折起来，B 站卡片也是先露出前几行再给「展开」。 */
function RichText({ text, nodes, body, discuss }: {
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
        onClick={(event) => { event.preventDefault(); void ipc.openExternal(node.url).catch(cause => toastFailure('打开链接', cause)) }}>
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
        onClick={discuss ? (event) => {
          if ((event.target as HTMLElement).closest('button,a') || window.getSelection()?.toString()) return
          openDiscussion(discuss)
        } : undefined}
        className={`select-text whitespace-pre-wrap break-words text-reading-body text-[var(--text-1)] ${expanded ? '' : 'line-clamp-6'}`}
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

function DynamicVideo({
  item,
  onOpen,
  attribution,
}: {
  item: ipc.DynamicItem
  onOpen: OpenDynamic
  /** 引用视频时把被引作者的入口收进落款，标题下紧跟着「UP 乙」。 */
  attribution?: ReactNode
}) {
  const later = (event: MouseEvent): void => {
    event.stopPropagation()
    if (!item.bvid) return
    void ipc
      .watchLaterSet(item.bvid, true)
      .then(() => toastDone('已加入稍后再看'))
      .catch((cause) => toastFailure('稍后再看', cause))
  }

  return (
    <div className="group/video t relative flex w-full overflow-hidden rounded-[6px] bg-[var(--ga1)] text-left transition-colors duration-150 hover:bg-[var(--ga2)]">
      <button
        type="button"
        data-dynamic-open="video"
        aria-label={`观看 ${item.title}`}
        onClick={onOpen}
        className="absolute inset-0 rounded-[6px] focus-visible:outline-offset-[-2px]"
      />
      <span
        className="pointer-events-none relative w-[38%] max-w-[212px] min-w-[128px] shrink-0 overflow-hidden bg-[var(--ga2)]"
        style={{ aspectRatio: '16 / 9' }}
      >
        <Cover
          cover={item.cover}
          title={item.title}
          width={212}
          className="h-full w-full transition-transform duration-300 group-hover/video:scale-[1.03]"
        />
        <span
          aria-hidden
          className="absolute inset-0 flex items-center justify-center bg-black/0 opacity-0 transition duration-150 group-hover/video:bg-black/10 group-hover/video:opacity-100"
        >
          <span className="flex h-9 w-9 items-center justify-center rounded-full bg-black/45 text-white">
            <Icon name="play" size={16} />
          </span>
        </span>
        <span className="num absolute bottom-1.5 right-1.5 rounded-[2px] bg-black/65 px-1 text-[11px] leading-[15px] text-white transition-opacity group-hover/video:opacity-0">
          {formatDuration(item.duration_ms)}
        </span>
        {/* B 站动态里的视频卡：悬停时右下角的时长换成「稍后再看」。 */}
        <button
          type="button"
          onClick={later}
          aria-label="稍后再看"
          title="稍后再看"
          className="t pointer-events-auto absolute bottom-1.5 right-1.5 flex h-[18px] w-[18px] items-center justify-center rounded-[3px] bg-black/75 text-white opacity-0 transition-opacity duration-150 hover:bg-[var(--accent-fill)] hover:text-[var(--accent-on-fill)] focus-visible:opacity-100 group-hover/video:opacity-100"
        >
          <Icon name="watchLater" size={12} />
        </button>
      </span>
      <span className="pointer-events-none relative flex min-w-0 flex-1 flex-col px-4 py-3">
        <span className="line-clamp-2 break-words text-work-name text-[var(--text-1)] transition-colors group-hover/video:text-[var(--accent-strong-hover)]">
          {item.title}
        </span>
        {attribution ?? null}
        <span className="num mt-auto flex items-center gap-3.5 pt-2 text-page-meta text-[var(--text-2)]">
          <span className="flex items-center gap-1" aria-label={`播放 ${formatCount(item.views)}`}>
            <Icon name="play" size={12} />
            {formatCount(item.views)}
          </span>
          <span className="flex items-center gap-1" aria-label={`弹幕 ${formatCount(item.danmaku)}`}>
            <Icon name="danmaku" size={12} />
            {formatCount(item.danmaku)}
          </span>
        </span>
      </span>
    </div>
  )
}

/** 专栏投稿：B 站动态里是左边标题摘要、右边封面，底下挂「专栏」。 */
function DynamicArticle({ item, onOpen }: { item: ipc.DynamicItem; onOpen: OpenDynamic }) {
  const text = item.text.trim()
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group/read t flex w-full gap-3 rounded-[6px] bg-[var(--ga1)] p-3 text-left transition-colors duration-150 hover:bg-[var(--ga2)]"
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="line-clamp-2 break-words text-work-name text-[var(--text-1)] transition-colors group-hover/read:text-[var(--accent-strong-hover)]">
          {item.title}
        </span>
        {text ? (
          <span className="mt-1 line-clamp-2 text-[13px] leading-[19px] text-[var(--text-2)]">{text}</span>
        ) : null}
        <span className="mt-auto pt-2">
          <span className="rounded-[2px] bg-[var(--accent-soft)] px-1 text-[11px] leading-[16px] text-[var(--accent)]">
            专栏 <Icon name="external" size={10} className="inline" />
          </span>
        </span>
      </span>
      {item.cover ? (
        <span className="h-[100px] w-[100px] shrink-0 overflow-hidden rounded-[4px] bg-[var(--ga2)]">
          <Cover cover={item.cover} title={item.title} width={100} className="h-full w-full" />
        </span>
      ) : null}
    </button>
  )
}

/** 关注流里夹的直播推荐卡。B 站把它画成普通直播封面 + 主播 + 分区。 */
function DynamicLive({ item, onOpen }: { item: ipc.DynamicItem; onOpen: OpenDynamic }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group/live t flex w-full gap-3 rounded-[6px] bg-[var(--ga1)] p-3 text-left transition-colors duration-150 hover:bg-[var(--ga2)]"
    >
      <span
        className="relative w-[168px] shrink-0 overflow-hidden rounded-[4px]"
        style={{ aspectRatio: '16 / 10' }}
      >
        <Cover cover={item.cover} title={item.title} width={168} className="h-full w-full" />
        <span className="absolute left-1 top-1 rounded-[2px] bg-[var(--accent-fill)] px-1 text-[10px] font-medium leading-[15px] text-[var(--accent-on-fill)]">
          LIVE <Icon name="external" size={10} className="inline" />
        </span>
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="line-clamp-2 text-work-name text-[var(--text-1)] transition-colors group-hover/live:text-[var(--accent-strong-hover)]">
          {item.title}
        </span>
        <span className="mt-1 truncate text-[12px] text-[var(--text-2)]">{item.live_area}</span>
        <span className="num mt-auto text-[12px] text-[var(--text-2)]">
          {formatCount(item.views)} 人气
        </span>
      </span>
    </button>
  )
}

function Attachment({ card }: { card: ipc.DynamicAttachment }) {
  return <a href={card.url}
    onClick={(event) => { event.preventDefault(); void ipc.openExternal(card.url).catch(cause => toastFailure('打开附卡', cause)) }}
    className="t mt-3 flex items-center gap-3 rounded-[6px] border border-[var(--line)] p-3 hover:bg-[var(--ga1)]">
    {card.cover && <img src={card.cover} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-16 w-16 shrink-0 rounded object-cover" />}
    <span className="min-w-0 flex-1">
      <span className="block text-[12px] text-[var(--text-2)]">{card.label}</span>
      <strong className="block break-words text-[14px]">{card.title}</strong>
      {card.detail && <span className="block text-[12px] text-[var(--text-2)]">{card.detail}</span>}
      {card.ends_at && <span className="block text-[12px] text-[var(--text-2)]">
        截止 {new Date(card.ends_at * 1000).toLocaleDateString('zh-CN')}
      </span>}
    </span>
    <Icon name="external" size={13} className="shrink-0 text-[var(--text-3)]" />
  </a>
}

function DynamicContent({
  item,
  body,
  onOpen,
  attribution,
}: {
  item: ipc.DynamicItem
  body: DynamicBody
  onOpen: OpenDynamic
  /** 引用视频的署名落款，交给作品卡自己排在标题下面。 */
  attribution?: ReactNode
}) {
  const text =
    item.kind === 'video' && item.text.trim() === item.title.trim() ? '' : item.text.trim()
  if (item.kind === 'article') return <DynamicArticle item={item} onOpen={onOpen} />
  if (item.kind === 'live') return <DynamicLive item={item} onOpen={onOpen} />
  return (
    <>
      {item.kind === 'opus' && item.title ? (
        <button type="button" onClick={onOpen} className="t mb-2 block break-words text-left text-work-name hover:text-[var(--accent-strong-hover)]">
          {item.title} <Icon name="external" size={11} className="inline" />
        </button>
      ) : null}
      {text ? <RichText text={text} nodes={item.nodes} body={body} /> : null}
      {item.kind === 'video' ? (
        <DynamicVideo item={item} onOpen={onOpen} attribution={attribution} />
      ) : null}
      {item.kind === 'opus' && item.images.length > 0 ? (
        <div
          className={`grid gap-1.5 ${item.images.length === 1 ? 'grid-cols-1' : item.images.length === 2 ? 'grid-cols-2' : 'grid-cols-3'}`}
        >
          {item.images.slice(0, 9).map((url, index) => (
            <button
              key={`${url}-${index}`}
              type="button"
              onClick={() => openPhoto(item.images, index)}
              aria-label={`查看第 ${index + 1} 张图片`}
              className={`t relative flex items-center justify-center overflow-hidden rounded-[6px] bg-[var(--ga1)] ${item.images.length === 1 ? 'min-h-[180px]' : 'aspect-square'}`}
            >
              <Icon name="biliTv" size={22} className="absolute opacity-50" />
              <img
                src={url}
                alt=""
                loading="lazy"
                decoding="async"
                referrerPolicy="no-referrer"
                className={`relative w-full object-cover ${item.images.length === 1 ? 'max-h-[320px]' : 'h-full'}`}
                onError={(event) => {
                  event.currentTarget.style.display = 'none'
                }}
              />
              {index === 8 && item.images.length > 9 ? (
                <span className="absolute inset-0 flex items-center justify-center bg-black/50 text-[24px] font-medium text-white">
                  +{item.images.length - 9}
                </span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
    </>
  )
}

function ForwardByline({ item, onAuthor }: { item: ipc.DynamicItem; onAuthor: OpenDynamicItem }) {
  const byline = (
    <>
      <Avatar src={item.face} alt="" size={22} />
      <span className="truncate">{item.author}</span>
    </>
  )
  if (!item.author) return null
  return item.mid > 0 ? (
    <button
      type="button"
      data-dynamic-open={`forward-author-${item.id}`}
      aria-label={`进入 ${item.author} 的主页`}
      onClick={(event) => onAuthor(item, event)}
      className="t pointer-events-auto inline-flex min-w-0 items-center gap-1.5 text-[12px] text-[var(--text-2)] hover:text-[var(--accent-strong-hover)]"
    >
      {byline}
    </button>
  ) : <span className="pointer-events-auto inline-flex min-w-0 items-center gap-1.5 text-[12px]">{byline}</span>
}

function ForwardContent({ item, expandedBodies, onOpen, onAuthor }: {
  item: ipc.DynamicItem
  expandedBodies: readonly string[]
  onOpen: OpenDynamicItem
  onAuthor: OpenDynamicItem
}) {
  const pathId = `${item.id}/path`
  const [expanded, setExpanded] = useState(expandedBodies.includes(pathId))
  const body = (id: string): DynamicBody => ({ id, initiallyExpanded: expandedBodies.includes(id) })
  const path = []
  let original = item.orig
  while (original?.kind === 'forward') {
    path.push(original)
    original = original.orig
  }

  return (
    <>
      {item.text && item.text !== '转发动态' ? <RichText text={item.text} nodes={item.nodes} body={body(item.id)} discuss={item.id} /> : null}
      <DiscussionLink item={item} />
      {path.length ? (
        <div className="mt-2">
          <button
            type="button"
            name="dynamic-body"
            value={pathId}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
            className="t text-[12px] text-[var(--text-2)] hover:underline"
          >
            {expanded ? '收起转发经过' : '查看转发经过'}
          </button>
          {expanded ? (
            <ol className="mt-2 space-y-3 border-l border-[var(--line)] pl-3">
              {path.reverse().map((step) => (
                <li key={step.id}>
                  <div className="flex items-center gap-2">
                    <ForwardByline item={step} onAuthor={onAuthor} />
                    <span className="num text-page-meta text-[var(--text-3)]">{step.pub_time}</span>
                  </div>
                  {step.text ? <RichText text={step.text} nodes={step.nodes} body={body(`${item.id}/${step.id}`)} discuss={step.id} /> : null}
                  {step.attachment && <Attachment card={step.attachment} />}
                  <DiscussionLink item={step} />
                </li>
              ))}
            </ol>
          ) : null}
        </div>
      ) : null}
      {original ? (
        <div className="mt-2 min-w-0 rounded-[6px] bg-[var(--ga1)] p-3">
          {original.kind !== 'video' ? (
            <div className="mb-2 flex min-w-0 items-center gap-2">
              <ForwardByline item={original} onAuthor={onAuthor} />
              <span className="num text-page-meta text-[var(--text-3)]">{original.pub_time}</span>
            </div>
          ) : null}
          <DynamicContent
            item={original} body={body(`${item.id}/original`)} onOpen={(event) => onOpen(original, event)}
            attribution={
              <span className="mt-1 flex flex-wrap items-center gap-2">
                <ForwardByline item={original} onAuthor={onAuthor} />
                <span className="num text-page-meta text-[var(--text-3)]">{original.pub_time}</span>
              </span>
            }
          />
          {original.attachment && <Attachment card={original.attachment} />}
          {original.kind === 'opus' ? <DiscussionLink item={original} /> : null}
        </div>
      ) : null}
    </>
  )
}

function AuthorDecoration({ card }: { card: NonNullable<ipc.DynamicItem['decoration']> }) {
  const [broken, setBroken] = useState(false)
  if (broken) return null
  const art = <>
    <img src={card.image} srcSet={card.large ? `${card.large} 2x` : undefined} alt={card.name}
      loading="lazy" referrerPolicy="no-referrer" onError={() => setBroken(true)} className="w-full" />
    {card.number && <span className="num absolute bottom-[20%] right-[31%] text-[9px] font-semibold leading-none sm:text-[11px]"
      style={{ color: card.color ?? undefined }}>{card.number}</span>}
  </>
  const className = 'relative my-auto w-[78px] shrink-0 sm:w-[106px]'
  const url = card.url
  return url ? <a href={url} title={card.name} className={className}
    onClick={event => { event.preventDefault(); void ipc.openExternal(url).catch(cause => toastFailure('打开动态装扮', cause)) }}>
    {art}
  </a> : <span title={card.name} className={className}>{art}</span>
}

function DynamicCard({
  item,
  expandedBodies,
  onOpen,
  onAuthor,
  onExternal,
}: {
  item: ipc.DynamicItem
  expandedBodies: readonly string[]
  onOpen: OpenDynamicItem
  onAuthor: OpenDynamicItem
  onExternal: () => void
}) {
  const body = { id: item.id, initiallyExpanded: expandedBodies.includes(item.id) }
  const kindLabel =
    item.kind === 'video'
      ? '投稿了视频'
      : item.kind === 'forward'
        ? '转发了动态'
        : item.kind === 'article'
          ? '投稿了专栏'
          : item.kind === 'live'
            ? '正在直播'
          : '发布了动态'

  return (
    <article
      data-dynamic-id={item.id}
      data-focus-id={`dynamic:${item.id}`}
      tabIndex={-1}
      className="group rounded-[6px] bg-[var(--panel)] px-4 py-[18px] md:px-5"
    >
      <div className="flex items-start gap-3">
        <button
          type="button"
          data-dynamic-open="avatar"
          onClick={(event) => onAuthor(item, event)}
          aria-label={`进入 ${item.author} 的主页`}
          disabled={!item.mid}
          className="t press shrink-0 rounded-full"
        >
          <Avatar src={item.face} alt={item.author} size={48} />
        </button>
        <div className="min-w-0 flex-1 pt-px">
          <div className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              data-dynamic-open="author"
              disabled={!item.mid}
              onClick={(event) => onAuthor(item, event)}
              className="t line-clamp-2 min-w-0 break-words text-left text-work-name text-[var(--text-1)] hover:text-[var(--accent-strong-hover)]"
            >
              {item.author}
            </button>
            {item.pinned && <span className="shrink-0 rounded-[2px] bg-[var(--accent-soft)] px-1 text-[11px] text-[var(--accent)]">置顶</span>}
            {item.official != null ? (
              <span
                title={item.official === 1 ? '机构认证' : '个人认证'}
                className="flex h-[14px] w-[14px] shrink-0 items-center justify-center rounded-full text-[var(--status-on-fill)]"
                style={{ backgroundColor: item.official === 1 ? 'var(--accent-fill)' : 'var(--warn)' }}
              >
                <Icon name="check" size={9} />
              </span>
            ) : null}
            {item.vip ? (
              <span className="shrink-0 rounded-[2px] bg-[var(--accent-soft)] px-1 text-[10px] leading-[15px] text-[var(--accent)]">
                大会员
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-page-meta text-[var(--text-3)]">
            {kindLabel}
            {item.pub_time ? (
              <>
                <span className="px-1">·</span>
                {item.pub_time}
              </>
            ) : null}
          </p>
        </div>
        {item.decoration && <AuthorDecoration key={item.decoration.image} card={item.decoration} />}
        <button
          type="button"
          onClick={onExternal}
          aria-label="在浏览器打开"
          title="在浏览器打开"
          className="t press -mr-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[var(--text-3)] opacity-0 hover:bg-[var(--panel-raised)] hover:text-[var(--accent)] focus-visible:opacity-100 group-hover:opacity-100"
        >
          <Icon name="external" size={14} />
        </button>
      </div>

      <div className="mt-3 sm:ml-[60px]">
        {item.kind === 'forward' ? (
          <ForwardContent item={item} expandedBodies={expandedBodies} onOpen={onOpen} onAuthor={onAuthor} />
        ) : (
          <DynamicContent item={item} body={body} onOpen={(event) => onOpen(item, event)} />
        )}
        {item.attachment && <Attachment card={item.attachment} />}
      </div>
      <footer className="num mt-3 sm:ml-[60px] flex items-center gap-6 text-[12px] leading-[16px] text-[var(--text-3)]">
        <span className="flex items-center gap-1.5" title={`转发 ${formatCount(item.forwards)}`}>
          <Icon name="share" size={15} />
          {formatCount(item.forwards)}
        </span>
        <span className="flex items-center gap-1.5" title={`评论 ${formatCount(item.comments)}`}>
          <Icon name="message" size={15} />
          {formatCount(item.comments)}
        </span>
        <span className="flex items-center gap-1.5" title={`点赞 ${formatCount(item.likes)}`}>
          <Icon name="thumb" size={15} />
          {formatCount(item.likes)}
        </span>
      </footer>
    </article>
  )
}

function dynamicUrl(item: ipc.DynamicItem) {
  if (item.kind === 'video' && item.bvid) return `https://www.bilibili.com/video/${item.bvid}`
  if (item.kind === 'article' && item.article_id) return `https://www.bilibili.com/read/cv${item.article_id}`
  if (item.kind === 'live' && item.room_id) return `https://live.bilibili.com/${item.room_id}`
  return `https://www.bilibili.com/opus/${item.id}`
}

export function FeedCard({ item, expandedBodies = [], position }: {
  item: ipc.DynamicItem; expandedBodies?: readonly string[]; position?: (event: DynamicOpenEvent) => DynamicReturn | undefined
}) {
  const navigate = useAppStore((state) => state.navigate)
  const openSite = (opened: ipc.DynamicItem) =>
    void ipc.openExternal(dynamicUrl(opened)).catch(cause => toastFailure('打开链接', cause))
  return <CardPosition.Provider value={position}><DynamicCard item={item} expandedBodies={expandedBodies}
    onOpen={(opened, event) => {
      if (opened.kind !== 'video' || !opened.bvid) return openSite(opened)
      navigate({ kind: 'watch', track: trackFromPost(opened) }, position?.(event), position ? undefined : `dynamic:${item.id}`)
    }}
    onAuthor={(opened, event) => navigate({ kind: 'author', name: opened.author, mid: opened.mid }, position?.(event), position ? undefined : `dynamic:${item.id}`)}
    onExternal={() => openSite(item)} /></CardPosition.Provider>
}

function restoreDynamicPosition(scroller: HTMLElement, position: DynamicReturn): void {
  const cards = [...scroller.querySelectorAll<HTMLElement>('[data-dynamic-id]')]
  const byId = new Map(cards.map((card) => [card.dataset.dynamicId, card]))
  const original = byId.get(position.itemIds[position.index])
  let card = original
  for (let distance = 1; !card && distance < position.itemIds.length; distance += 1) {
    card = byId.get(position.itemIds[position.index + distance])
      ?? byId.get(position.itemIds[position.index - distance])
  }
  card ??= cards[Math.min(position.index, cards.length - 1)]
  if (!card) return

  const target = card.querySelector<HTMLElement>(`[data-dynamic-open="${position.trigger}"]`)
    ?? card.querySelector<HTMLElement>('[data-dynamic-open]') ?? card
  scroller.scrollTop += target.getBoundingClientRect().top
    - scroller.getBoundingClientRect().top
    - position.top
  if (!original || position.restoreFocus) target.focus({ preventScroll: true })
}

export function DynamicView() {
  const account = useAuthStore((state) => state.auth?.user?.mid ?? null)
  return <DynamicFeed key={account ?? 'guest'} account={account} />
}

function DynamicFeed({ account }: { account: number | null }) {
  const navigate = useAppStore((state) => state.navigate)
  const dynamicReturn = useAppStore((state) => state.dynamicReturn)
  const [returnPosition, setReturnPosition] = useState(dynamicReturn)
  const loadedPages = useRef(0)
  /** 已加载批数同时留一份 state：筛选态末尾的说明要跟着它更新。 */
  const [pageCount, setPageCount] = useState(0)
  const [following, setFollowing] = useState<Followed[] | null>(null)
  /** 关注列表本身没取到（限流或断网）。和「没关注任何人」要分开说。 */
  const [followingFailed, setFollowingFailed] = useState(false)
  /** 点头像在这一页筛该作者；null 表示全部关注。 */
  const [author, setAuthor] = useState<number | null>(returnPosition?.author ?? null)
  const authorHover = useAuthorHover()
  const [items, setItems] = useState<ipc.DynamicItem[]>([])
  const [tab, setTab] = useState<DynamicTab>(dynamicReturn?.tab ?? 'all')
  const [offset, setOffset] = useState('')
  const [hasMore, setHasMore] = useState(false)
  const [loaded, setLoaded] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<WireError | null>(null)
  const [errorAppend, setErrorAppend] = useState(false)
  const pending = useRef(false)
  const prefetchPages = useRef(0)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const allTop = useRef(dynamicReturn?.allTop ?? 0)
  const filterTop = useRef<number | null>(null)
  const expandedBodies = returnPosition?.expandedBodies ?? []

  const changeFilter = (nextAuthor: number | null, nextTab: DynamicTab): void => {
    if (author === nextAuthor && tab === nextTab) return
    if (author === null && tab === 'all') allTop.current = scrollerRef.current?.scrollTop ?? 0
    filterTop.current = nextAuthor === null && nextTab === 'all' ? allTop.current : 0
    setReturnPosition(undefined)
    setAuthor(nextAuthor)
    setTab(nextTab)
  }

  useLayoutEffect(() => {
    if (filterTop.current === null) return
    scrollerRef.current?.scrollTo({ top: filterTop.current })
    filterTop.current = null
  }, [author, tab])
  const byTab =
    tab === 'all'
      ? items
      : items.filter(
          (item) => item.kind === tab || (tab === 'opus' && item.kind === 'article') || (tab === 'inbox' && item.kind === 'video' && item.bvid),
        )
  const visible = author === null ? byTab : byTab.filter((item) => item.mid === author)
  const pickedName = author === null ? null : (following?.find((u) => u.mid === author)?.name ?? null)

  const load = useCallback(async (next: string | null, append: boolean): Promise<void> => {
    if (pending.current) return
    pending.current = true
    if (!append) prefetchPages.current = 0
    setLoading(true)
    setError(null)
    try {
      const page = await ipc.dynamicFeed(next)
      loadedPages.current = append ? loadedPages.current + 1 : 1
      setPageCount(loadedPages.current)
      setItems((prev) => {
        if (!append) return page.items
        const seen = new Set(prev.map((item) => item.id))
        return [...prev, ...page.items.filter((item) => !seen.has(item.id))]
      })
      if (!append) scrollerRef.current?.scrollTo({ top: 0 })
      setOffset(page.offset)
      setHasMore(page.has_more)
      setLoaded(true)
    } catch (cause) {
      setError(toWireError(cause))
      setErrorAppend(append)
    } finally {
      pending.current = false
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load(null, false)
  }, [load])

  /**
   * 关注列表：先用关注页已经建好的索引，没有再自己取第一页。
   * 两者都会限流，所以顺序是先白拿缓存、后发请求。
   */
  const loadFollowing = useCallback((): void => {
    const account = useAuthStore.getState().auth?.user?.mid ?? null
    const ready = cachedFollowing(account)
    if (ready) {
      setFollowing(ready)
      setFollowingFailed(false)
      return
    }
    setFollowingFailed(false)
    void ipc
      .following(1)
      .then(([users]) => setFollowing(users))
      .catch(() => {
        setFollowing([])
        setFollowingFailed(true)
      })
  }, [])

  useEffect(() => {
    loadFollowing()
  }, [loadFollowing])

  // 一页只有 20 条，滑两屏就断粮。首屏之后连补 4 页，把可视区之外垫到 100 条。
  useEffect(() => {
    if (!loaded || !hasMore || loading || error) return
    if (loadedPages.current >= (returnPosition?.pages ?? 0)) {
      if (items.length === 0 || items.length >= 100 || prefetchPages.current >= 4) return
      prefetchPages.current += 1
    }
    void load(offset, true)
  }, [loaded, hasMore, loading, error, items.length, offset, load, returnPosition])

  useLayoutEffect(() => {
    const scroller = scrollerRef.current
    if (!returnPosition || !scroller || !loaded || following === null) return
    if (!error && hasMore && loadedPages.current < returnPosition.pages) return
    const frame = requestAnimationFrame(() => {
      restoreDynamicPosition(scroller, returnPosition)
      setReturnPosition(undefined)
    })
    return () => cancelAnimationFrame(frame)
  }, [loaded, items, following, hasMore, error, returnPosition])

  /**
   * 关注头像。窄窗排在标题下横向滚动，宽窗在阅读列右侧竖排常驻：
   * 筛选是这一页的稳定工具，不该随正文一起滚走（#241）。
   */
  const authorButton = (user: Followed, vertical: boolean): ReactNode => (
    <button
      key={user.mid}
      type="button"
      aria-pressed={author === user.mid}
      title={author === user.mid ? `取消只看 ${user.name}` : `只看 ${user.name} 的动态`}
      onClick={() => {
        authorHover.hide()
        changeFilter(author === user.mid ? null : user.mid, tab)
      }}
      onPointerEnter={(event) => authorHover.show(user, event.currentTarget)}
      onPointerLeave={authorHover.hide}
      onFocus={(event) => authorHover.show(user, event.currentTarget)}
      onBlur={authorHover.hide}
      className={`t press shrink-0 rounded-[6px] ${
        vertical ? 'flex w-full items-center gap-2 px-2 py-1 text-left' : 'w-[64px] text-center'
      } ${author === user.mid ? 'text-[var(--accent)]' : ''}`}
    >
      <span
        className={`relative inline-flex rounded-full ${
          author === user.mid ? 'ring-2 ring-[var(--accent)] ring-offset-2 ring-offset-[var(--panel)]' : ''
        }`}
      >
        <Avatar src={user.face} alt={user.name} size={vertical ? 32 : 48} />
        {user.special ? (
          <span
            title="特别关注"
            className="absolute -right-0.5 -top-0.5 flex h-[15px] w-[15px] items-center justify-center rounded-full bg-[var(--panel)] text-[var(--warn)]"
          >
            <Icon name="star" size={11} />
          </span>
        ) : null}
      </span>
      <span
        className={`block truncate ${
          vertical ? 'min-w-0 flex-1 text-[13px]' : 'mt-1.5 text-[12px] leading-[16px]'
        } ${author === user.mid ? 'font-medium text-[var(--accent)]' : 'text-[var(--text-2)]'}`}
      >
        {user.name}
      </span>
    </button>
  )

  const capturePosition = (event: DynamicOpenEvent, index: number): DynamicReturn | undefined => {
    const scroller = scrollerRef.current
    const target = event.currentTarget
    return scroller
      ? {
          tab,
          author,
          itemIds: visible.map((entry) => entry.id),
          index,
          expandedBodies: Array.from(
            scroller.querySelectorAll<HTMLButtonElement>('button[name="dynamic-body"][aria-expanded="true"]'),
            (button) => button.value,
          ),
          top: target.getBoundingClientRect().top - scroller.getBoundingClientRect().top,
          trigger: target.dataset.dynamicOpen ?? 'video',
          allTop: allTop.current,
          restoreFocus: event.type === 'keydown' || event.detail === 0,
          pages: loadedPages.current,
        }
      : undefined
  }

  if (!loaded && loading) return <BiliLoader label="正在取动态…" />
  if (error && items.length === 0) {
    return (
      <PageError error={error} title="动态没取到" retry={() => void load(null, false)} />
    )
  }

  return (
    <div
      ref={scrollerRef}
      id="scroll-main"
      onScroll={(event) => {
        authorHover.hide()
        if (!hasMore || loading || error || pending.current) return
        const box = event.currentTarget
        if (box.scrollHeight - box.scrollTop - box.clientHeight < 1800) {
          void load(offset, true)
        }
      }}
      className="min-h-0 flex-1 overflow-y-auto bg-[var(--ga0)] pb-10"
    >
      <header className="sticky top-0 z-10 border-b border-[var(--line)] bg-[var(--panel)]">
        <div className={`${HEADER} flex h-[56px] items-center`}>
          <PageTitle flush>动态</PageTitle>
          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              onClick={() =>
                void ipc
                  .openExternal('https://t.bilibili.com/')
                  .catch((cause) => toastFailure('打开发布页', cause))
              }
              className="t press flex h-8 items-center gap-1.5 rounded-full border border-[var(--line)] px-3 text-[12.5px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
            >
              去 B 站发布
              <Icon name="external" size={12} />
            </button>
            <button
              type="button"
              onClick={() => {
                setReturnPosition(undefined)
                void load(null, false)
              }}
              disabled={loading}
              aria-label="刷新动态"
              title="刷新动态"
              className="t press flex h-8 w-8 items-center justify-center rounded-full border border-[var(--line)] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:cursor-default disabled:opacity-50"
            >
              <Icon name="refresh" size={15} />
            </button>
          </div>
        </div>
        <div className={HEADER}>
          <nav aria-label="动态分类" className="flex gap-6">
            {TABS.map((entry) => (
              <button
                key={entry.key}
                type="button"
                aria-pressed={tab === entry.key}
                onClick={() => {
                  changeFilter(author, entry.key)
                }}
                className={`t border-b-2 py-2 text-[14px] ${
                  tab === entry.key
                    ? 'border-[var(--accent)] font-medium text-[var(--accent)]'
                    : 'border-transparent text-[var(--text-2)] hover:text-[var(--accent)]'
                }`}
              >
                {entry.label}
              </button>
            ))}
          </nav>
        </div>
      </header>
      {followingFailed && !following?.length ? (
        <div className={`${FEED_WIDE} pt-3`}>
          <p className="flex items-center gap-2 text-[12px] text-[var(--text-3)]">
            关注列表没取到，暂时不能按作者筛选。
            <button
              type="button"
              onClick={loadFollowing}
              className="t text-[var(--accent)] hover:underline"
            >
              重试
            </button>
          </p>
        </div>
      ) : null}
      {following?.length ? (
        <div className={`${FEED_WIDE} pt-4 xl:hidden`}>
          <div className="mb-2 flex items-center justify-between gap-2">
            <h3 className="flex min-w-0 items-center gap-2 text-[12.5px] text-[var(--text-3)]">
              <span className="shrink-0">关注的人</span>
              {pickedName ? (
                <span data-dynamic-author-filter className="min-w-0 truncate text-[var(--accent)]">
                  只看 {pickedName}
                </span>
              ) : null}
            </h3>
            <div className="flex shrink-0 items-center gap-3">
              {pickedName ? (
                <button
                  type="button"
                  onClick={() => {
                    changeFilter(null, tab)
                  }}
                  className="t text-[12.5px] text-[var(--accent)] hover:underline"
                >
                  显示全部
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => navigate({ kind: 'following' })}
                className="t flex items-center gap-1 text-[12.5px] text-[var(--text-3)] hover:text-[var(--accent)]"
              >
                全部关注
                <Icon name="chevronRight" size={12} />
              </button>
            </div>
          </div>
          <div
            onScroll={authorHover.hide}
            className="no-scrollbar flex gap-3.5 overflow-x-auto rounded-[6px] bg-[var(--panel)] px-4 py-3"
          >
            {following.map((user) => authorButton(user, false))}
          </div>
        </div>
      ) : null}
      <AuthorHoverCard
        hover={authorHover.hover}
        card={authorHover.card}
        onHide={authorHover.hide}
        onKeep={authorHover.keep}
        onOpen={(user) => {
          authorHover.hide()
          navigate({ kind: 'author', name: user.name, mid: user.mid })
        }}
      />
      <div className={`${FEED} pt-4 xl:grid xl:max-w-[980px] xl:grid-cols-[minmax(0,1fr)_200px] xl:items-start xl:gap-6 xl:px-8`}>
        <div className="flex min-w-0 flex-col gap-3">
        {tab !== 'inbox' && loaded && items.length === 0 ? (
          <EmptyState icon="biliTv" mascot="peek" title="关注的人还没有新动态" action={{ label: '去发现', onClick: () => navigate({ kind: 'home' }) }} />
        ) : null}
        {tab === 'inbox' ? <FollowingInbox
          account={account} items={visible} restored={returnPosition?.inboxFilters}
          onOpen={(item, event, ordered, filters) => {
            const index = ordered.findIndex((entry) => entry.id === item.id)
            const position = capturePosition(event, index)
            navigate({ kind: 'watch', track: trackFromPost(item) }, position && {
              ...position, itemIds: ordered.map((entry) => entry.id), inboxFilters: filters,
            })
          }}
        /> : visible.map((item, index) => (
          <FeedCard key={item.id} item={item} expandedBodies={expandedBodies}
            position={(event) => capturePosition(event, index)} />
        ))}
        {tab !== 'inbox' && visible.length === 0 && items.length > 0 && !loading && !hasMore && !error && pickedName === null ? (
          <p className="rounded-[6px] bg-[var(--panel)] py-10 text-center text-[13px] text-[var(--text-3)]">
            这个分类还没有动态
          </p>
        ) : null}
        {error && items.length > 0 ? (
          <div className="flex justify-center py-5">
            <button
              type="button"
              onClick={() => void load(errorAppend ? offset : null, errorAppend)}
              className="t press text-[13px] text-[var(--accent)] hover:underline"
            >
              没取到，重试
            </button>
          </div>
        ) : loading ? (
          <BiliLoader compact label="正在加载动态…" />
        ) : pickedName !== null || (tab === 'inbox' && hasMore) ? (
          <p className="py-6 text-center text-[12px] text-[var(--text-3)]">
            {pickedName !== null && <span>已加载 {pageCount} 批，找到 {visible.length} 条{pickedName}的更新</span>}
            {hasMore ? (
              <button type="button" onClick={() => void load(offset, true)} className="t ml-2 text-[var(--accent)] hover:underline">继续加载</button>
            ) : null}
            {pickedName !== null && <button type="button" onClick={() => changeFilter(null, tab)}
              className="t ml-2 text-[var(--accent)] hover:underline">看全部关注</button>}
          </p>
        ) : hasMore || items.length === 0 ? null : (
          <p className="py-6 text-center text-[12px] text-[var(--text-3)]">没有更多了</p>
        )}
        </div>
        {following?.length ? (
          <aside
            data-dynamic-author-rail
            role="complementary"
            aria-labelledby="dynamic-author-rail-title"
            className="sticky top-[72px] hidden max-h-[calc(100vh-160px)] flex-col gap-0.5 overflow-y-auto rounded-[6px] bg-[var(--panel)] p-2 xl:flex"
          >
            <div className="flex items-center justify-between gap-2 px-1 pb-1">
              <h3 id="dynamic-author-rail-title" className="text-[12.5px] text-[var(--text-3)]">
                关注的人
              </h3>
              <button
                type="button"
                onClick={() => navigate({ kind: 'following' })}
                className="t flex shrink-0 items-center text-[12px] text-[var(--text-3)] hover:text-[var(--accent)]"
                title="查看全部关注"
              >
                全部
                <Icon name="chevronRight" size={11} />
              </button>
            </div>
            {pickedName ? (
              <button
                type="button"
                onClick={() => {
                  changeFilter(null, tab)
                }}
                className="t mx-1 mb-1 rounded-[4px] bg-[var(--accent-soft)] px-2 py-1 text-left text-[11.5px] text-[var(--accent)] hover:underline"
              >
                只看 {pickedName} · 显示全部
              </button>
            ) : null}
            {following.map((user) => authorButton(user, true))}
          </aside>
        ) : null}
      </div>
    </div>
  )
}
