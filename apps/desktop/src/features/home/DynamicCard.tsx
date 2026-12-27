import { memo, useCallback, useMemo, useState } from 'react'
import type { CSSProperties, MouseEvent, ReactNode } from 'react'
import { useAppStore } from '../../app/appStore'
import type { DynamicReturn } from '../../app/appStore'
import { toastDone, toastFailure } from '../../app/notice'
import * as ipc from '../../shared/lib/ipc'
import { formatCount, formatDuration } from '../../shared/lib/format'
import { Avatar } from '../../shared/ui/Avatar'
import { Cover } from '../../shared/ui/Cover'
import { Icon } from '../../shared/ui/Icon'
import { openPhoto } from '../../shared/ui/ImageViewer'
import { trackFromPost } from './followingInboxModel'
import {
  CardPosition,
  DiscussionLink,
  DynamicRichText,
  type DynamicBody,
  type DynamicOpenEvent,
  type OpenDynamic,
  type OpenDynamicItem,
} from './DynamicRichText'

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
        className="relative w-[116px] shrink-0 overflow-hidden rounded-[4px] sm:w-[168px]"
        style={{ aspectRatio: '16 / 10' }}
      >
        <Cover cover={item.cover} title={item.title} width={168} className="h-full w-full" />
        <span className="absolute left-1 top-1 rounded-[2px] bg-[var(--accent-fill)] px-1 text-[11px] font-medium leading-[15px] text-[var(--accent-on-fill)]">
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
  const openAttachment = () => {
    void ipc.openExternal(card.url).catch(cause => toastFailure('打开附卡', cause))
  }
  return <a href={card.url}
    onClick={(event) => { event.preventDefault(); openAttachment() }}
    onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); openAttachment() } }}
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
      {text ? <DynamicRichText text={text} nodes={item.nodes} body={body} /> : null}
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

const EMPTY_EXPANDED: readonly string[] = []
const EMPTY_EXPANDED_SET: ReadonlySet<string> = new Set()
const DEFERRED_CARD_STYLE: CSSProperties = {
  contentVisibility: 'auto',
  containIntrinsicSize: 'auto 260px',
}

function isBodyExpanded(
  expandedBodies: readonly string[],
  expandedBodySet: ReadonlySet<string> | undefined,
  id: string,
): boolean {
  return expandedBodySet ? expandedBodySet.has(id) : expandedBodies.includes(id)
}

function ForwardContent({ item, expandedBodies, expandedBodySet, onOpen, onAuthor }: {
  item: ipc.DynamicItem
  expandedBodies: readonly string[]
  expandedBodySet?: ReadonlySet<string> | undefined
  onOpen: OpenDynamicItem
  onAuthor: OpenDynamicItem
}) {
  const pathId = `${item.id}/path`
  const [expanded, setExpanded] = useState(() => isBodyExpanded(expandedBodies, expandedBodySet, pathId))
  const body = (id: string): DynamicBody => ({ id, initiallyExpanded: isBodyExpanded(expandedBodies, expandedBodySet, id) })
  const path = []
  let original = item.orig
  while (original?.kind === 'forward') {
    path.push(original)
    original = original.orig
  }

  return (
    <>
      {item.text && item.text !== '转发动态' ? <DynamicRichText text={item.text} nodes={item.nodes} body={body(item.id)} discuss={item.id} /> : null}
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
                  {step.text ? <DynamicRichText text={step.text} nodes={step.nodes} body={body(`${item.id}/${step.id}`)} discuss={step.id} /> : null}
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
    {card.number && <span className="num absolute bottom-[20%] right-[31%] text-[11px] font-semibold leading-none"
      style={{ color: card.color ?? undefined }}>{card.number}</span>}
  </>
  const className = 'relative my-auto w-[78px] shrink-0 sm:w-[106px]'
  const url = card.url
  const openDecoration = () => {
    if (!url) return
    void ipc.openExternal(url).catch(cause => toastFailure('打开动态装扮', cause))
  }
  return url ? <a href={url} title={card.name} className={className}
    onClick={event => { event.preventDefault(); openDecoration() }}
    onAuxClick={event => { if (event.button === 1) { event.preventDefault(); openDecoration() } }}>
    {art}
  </a> : <span title={card.name} className={className}>{art}</span>
}

export const DynamicCard = memo(function DynamicCard({
  item,
  expandedBodies = EMPTY_EXPANDED,
  expandedBodySet,
  deferLayout = false,
  onOpen,
  onAuthor,
  onExternal,
}: {
  item: ipc.DynamicItem
  expandedBodies?: readonly string[]
  expandedBodySet?: ReadonlySet<string> | undefined
  deferLayout?: boolean
  onOpen: OpenDynamicItem
  onAuthor: OpenDynamicItem
  onExternal: () => void
}) {
  const initiallyExpanded = isBodyExpanded(expandedBodies, expandedBodySet, item.id)
  const body = useMemo(() => ({ id: item.id, initiallyExpanded }), [item.id, initiallyExpanded])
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
      style={deferLayout ? DEFERRED_CARD_STYLE : undefined}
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
              <span className="shrink-0 rounded-[2px] bg-[var(--accent-soft)] px-1 text-[11px] leading-[15px] text-[var(--accent)]">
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
          <ForwardContent
            item={item}
            expandedBodies={expandedBodies}
            expandedBodySet={expandedBodySet}
            onOpen={onOpen}
            onAuthor={onAuthor}
          />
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
})

function dynamicUrl(item: ipc.DynamicItem) {
  if (item.kind === 'video' && item.bvid) return `https://www.bilibili.com/video/${item.bvid}`
  if (item.kind === 'article' && item.article_id) return `https://www.bilibili.com/read/cv${item.article_id}`
  if (item.kind === 'live' && item.room_id) return `https://live.bilibili.com/${item.room_id}`
  return `https://www.bilibili.com/opus/${item.id}`
}

function openSite(opened: ipc.DynamicItem): void {
  void ipc.openExternal(dynamicUrl(opened)).catch(cause => toastFailure('打开链接', cause))
}

export const FeedCard = memo(function FeedCard({
  item,
  expandedBodies = EMPTY_EXPANDED,
  expandedBodySet = EMPTY_EXPANDED_SET,
  position,
  index,
  onCapturePosition,
  deferLayout = false,
}: {
  item: ipc.DynamicItem
  expandedBodies?: readonly string[]
  expandedBodySet?: ReadonlySet<string>
  position?: (event: DynamicOpenEvent) => DynamicReturn | undefined
  index?: number
  onCapturePosition?: (event: DynamicOpenEvent, index: number) => DynamicReturn | undefined
  deferLayout?: boolean
}) {
  const navigate = useAppStore((state) => state.navigate)
  const hasPosition = Boolean(position || (onCapturePosition && index !== undefined))
  const resolvedPosition = useCallback(
    (event: DynamicOpenEvent): DynamicReturn | undefined => {
      if (onCapturePosition && index !== undefined) return onCapturePosition(event, index)
      return position?.(event)
    },
    [onCapturePosition, index, position],
  )
  const cardPosition = hasPosition ? resolvedPosition : undefined
  const onOpen = useCallback(
    (opened: ipc.DynamicItem, event: DynamicOpenEvent) => {
      if (opened.kind !== 'video' || !opened.bvid) {
        openSite(opened)
        return
      }
      navigate(
        { kind: 'watch', track: trackFromPost(opened) },
        cardPosition?.(event),
        cardPosition ? undefined : `dynamic:${item.id}`,
      )
    },
    [navigate, cardPosition, item.id],
  )
  const onAuthor = useCallback(
    (opened: ipc.DynamicItem, event: DynamicOpenEvent) => {
      navigate(
        { kind: 'author', name: opened.author, mid: opened.mid },
        cardPosition?.(event),
        cardPosition ? undefined : `dynamic:${item.id}`,
      )
    },
    [navigate, cardPosition, item.id],
  )
  const onExternal = useCallback(() => openSite(item), [item])

  return (
    <CardPosition.Provider value={cardPosition}>
      <DynamicCard
        item={item}
        expandedBodies={expandedBodies}
        expandedBodySet={expandedBodySet}
        deferLayout={deferLayout}
        onOpen={onOpen}
        onAuthor={onAuthor}
        onExternal={onExternal}
      />
    </CardPosition.Provider>
  )
})
