import { memo, useCallback, useMemo, useContext, useEffect, useEffectEvent, useRef, useState } from 'react'
import { openPhoto } from '../../shared/ui/ImageViewer'
import { showContextMenu } from '../../shared/ui/ContextMenu'
import { copyText } from '../../shared/lib/clipboard'
import { reportActionError } from '../../shared/lib/actionError'
import { toastDone, toastFailure } from '../../app/notice'
import type { ReactNode } from 'react'
import { useAppStore } from '../../app/appStore'
import * as ipc from '../../shared/lib/ipc'
import { usePlayerStore } from '../player/playerStore'
import type { Comment, CommentPage } from '../../shared/lib/contract'
import { toWireError } from '../../shared/lib/errors'
import { findCommentTimes } from './commentTime'
import type { CommentAnchor } from './commentTime'
import { NoteReader } from './NoteReader'
import type { CommentNote } from './NoteReader'
import { formatCount, formatRelative } from '../../shared/lib/format'
import { COMMENT_PREFETCH_PX } from '../../shared/lib/prefetch'
import { Avatar } from '../../shared/ui/Avatar'
import { AnchoredPanel, buttonAnchor, type Anchor } from '../../shared/ui/AnchoredPanel'
import { AuthorHoverCard, useAuthorHover } from '../../shared/ui/AuthorHoverCard'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { Icon } from '../../shared/ui/Icon'
import { LevelBadge } from '../../shared/ui/LevelBadge'
import { TimeMark } from '../../shared/ui/TimeMark'
import { isImeComposing } from '../../shared/lib/ime'
import { useAuthStore } from '../auth/authStore'
import { useBiliCulture } from '../culture/biliPreferences'
import { extractCommentAirdrop } from '../culture/commentAirdrop'
import '../culture/culture.css'
import '../culture/comment-airdrop.css'

function mergeUniqueComments(prev: Comment[], next: Comment[]): Comment[] {
  const seen = new Set(prev.map((item) => item.id))
  const added = next.filter((item) => {
    if (seen.has(item.id)) return false
    seen.add(item.id)
    return true
  })
  return [...prev, ...added]
}
import { clearRecentEmote, readRecentEmote, type RecentEmote, writeRecentEmote } from './recentEmote'
import { CommentMedalBadge, CommentText, TimeSource, type SeekTime } from './CommentRichText'
import { CommentDialogModal } from './CommentDialogModal'

/** 评论排序是用户偏好，切视频、重启后都应该沿用。 */
const COMMENT_SORT_KEY = 'oh-bilibili:comments:hot'
const EMOJI_PANEL_WIDTH = 304
const SORT_OPTIONS = [
  { on: true, label: '最热' },
  { on: false, label: '最新' },
] as const
const TOP_LEVEL_COMMENT_STYLE = {
  contentVisibility: 'auto',
  containIntrinsicSize: 'auto 120px',
} as const

/**
 * 长评论是否需要「展开」要量一次真实行高。量法会克隆正文并强制布局，
 * 一千条评论同时量会把主线程打出几千次布局。共享一个观察器，只在
 * 评论进入视口附近时量，离屏的评论保持未测量。
 */
const expandMeasure = new WeakMap<Element, () => void>()
const expandObserver =
  typeof IntersectionObserver === 'undefined'
    ? null
    : new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue
            if (entry.target.clientWidth === 0) continue
            const run = expandMeasure.get(entry.target)
            if (!run) continue
            expandMeasure.delete(entry.target)
            expandObserver?.unobserve(entry.target)
            run()
          }
        },
        { rootMargin: '300px' },
      )

function loadCommentHot(): boolean {
  try {
    return localStorage.getItem(COMMENT_SORT_KEY) !== '0'
  } catch {
    return true
  }
}

function saveCommentHot(hot: boolean): void {
  try {
    localStorage.setItem(COMMENT_SORT_KEY, hot ? '1' : '0')
  } catch {
    // 隐私模式写不进去，只影响这次会话
  }
}

type ReplyChanges = ReadonlyMap<string, Comment | null>

const CommentPictures = memo(function CommentPictures({
  pictures,
  onPhoto,
}: {
  pictures: string[]
  onPhoto?: ((pictures: string[], index: number) => void) | undefined
}) {
  const shown = useMemo(() => pictures.slice(0, 9), [pictures])
  return (
    <div className="mt-1.5 flex flex-wrap gap-1.5">
      {shown.map((src, index) => (
        <button
          key={`${src}-${index}`}
          type="button"
          aria-label={`查看第 ${index + 1} 张评论图片`}
          onClick={() => onPhoto?.(pictures, index)}
          className="h-[88px] w-[88px] overflow-hidden rounded-[4px] bg-[var(--panel-alt)]"
        >
          <img
            src={src}
            alt=""
            loading="lazy"
            decoding="async"
            referrerPolicy="no-referrer"
            className="h-full w-full object-cover"
          />
        </button>
      ))}
    </div>
  )
})

const CommentEmoteGrid = memo(function CommentEmoteGrid({
  emotes,
  onPick,
  onBroken,
}: {
  emotes: readonly [string, string][]
  onPick: (code: string, url: string) => void
  onBroken: (code: string) => void
}) {
  return (
    <div className="grid max-h-[220px] grid-cols-6 gap-1 overflow-y-auto sm:grid-cols-8">
      {emotes.map(([code, url]) => (
        <button
          key={code}
          type="button"
          title={code}
          aria-label={code}
          onClick={() => onPick(code, url)}
          className="flex h-8 items-center justify-center rounded-[4px] hover:bg-[var(--panel-alt)]"
        >
          <img
            src={url}
            alt={code}
            referrerPolicy="no-referrer"
            loading="lazy"
            decoding="async"
            onError={() => onBroken(code)}
            className="h-6 w-6 object-contain"
          />
        </button>
      ))}
    </div>
  )
})

const RetryCountdown = memo(function RetryCountdown({
  retryAt,
  shown,
  onRetry,
}: {
  retryAt: number
  shown: boolean
  onRetry: () => void
}) {
  const [seconds, setSeconds] = useState(() => Math.max(0, Math.ceil((retryAt - Date.now()) / 1000)))
  const onRetryRef = useRef(onRetry)
  onRetryRef.current = onRetry

  useEffect(() => {
    const sync = (): number => {
      const next = Math.max(0, Math.ceil((retryAt - Date.now()) / 1000))
      setSeconds(next)
      return next
    }
    sync()
    if (!shown) return
    const timer = window.setInterval(() => {
      if (Date.now() < retryAt) {
        sync()
        return
      }
      setSeconds(0)
      window.clearInterval(timer)
      onRetryRef.current()
    }, 1000)
    return () => window.clearInterval(timer)
  }, [retryAt, shown])

  return (
    <div className="py-6 text-center text-[12px] text-[var(--text-3)]">
      <p>B 站限流了，{seconds} 秒后自动重试</p>
      <button
        type="button"
        onClick={onRetry}
        className="t press mt-2 rounded-[6px] border border-[var(--line)] px-3 py-1 hover:bg-[var(--panel-alt)]"
      >
        立即重试
      </button>
    </div>
  )
})

/** 一条评论，含楼中楼预览。一级评论可以回复。 */
const CommentRow = memo(function CommentRow({
  c,
  rootId = c.id,
  replyChanges,
  depth = 0,
  trackKey,
  accountMid,
  shown = true,
  ownerMid,
  onReply,
  onDelete,
  deleteFor,
  replyComposer,
  replyComposerFor,
  onDialog,
  onPhoto,
  onSeek,
  onAuthorHover,
  onAuthorHide,
  onReadNote,
}: {
  c: Comment
  rootId?: string
  replyChanges?: ReplyChanges | undefined
  depth?: number
  trackKey: string
  accountMid: number
  shown?: boolean
  ownerMid?: number | null | undefined
  onReply?: ((c: Comment, root: string) => void) | undefined
  onDelete?: ((c: Comment, root: string) => void) | undefined
  /** 楼中楼里某一条能删时给按钮；根节点把同一个回调继续传下去。 */
  deleteFor?: ((c: Comment) => ((c: Comment, root: string) => void) | undefined) | undefined
  replyComposer?: ReactNode
  /** 楼中楼里某一条要展开回复框时用；根节点把同一个回调继续传下去。 */
  replyComposerFor?: ((c: Comment) => ReactNode) | undefined
  onDialog?: ((c: Comment) => void) | undefined
  onPhoto?: ((pictures: string[], index: number) => void) | undefined
  onSeek?: SeekTime | undefined
  onAuthorHover?: ((c: Comment, el: HTMLElement) => void) | undefined
  onAuthorHide?: (() => void) | undefined
  /** 评论里有不止一个有效时间点时给出「边看边读」。 */
  onReadNote?: ((note: { id: string; author: string; text: string; anchors: CommentAnchor[] }) => void) | undefined
}) {
  const { pages } = useContext(TimeSource)
  const { anchors, validTimes } = useMemo(() => {
    const nextAnchors = findCommentTimes(c.text, pages, trackKey)
    let valid = 0
    for (const anchor of nextAnchors) {
      if (!anchor.invalid) valid += 1
    }
    return { anchors: nextAnchors, validTimes: valid }
  }, [c.text, pages, trackKey])
  const bodyContent = useMemo(
    () => (
      <CommentText
        anchors={anchors}
        text={c.text}
        emotes={c.emotes}
        mentions={c.mentions}
        onSeek={onSeek}
      />
    ),
    [anchors, c.text, c.emotes, c.mentions, onSeek],
  )
  const [repliesOpen, setRepliesOpen] = useState(false)
  const [loadedReplies, setLoadedReplies] = useState<Comment[]>([])
  const [repliesCursor, setRepliesCursor] = useState<string | null>(null)
  const [repliesLoaded, setRepliesLoaded] = useState(false)
  const [repliesHasMore, setRepliesHasMore] = useState(false)
  const [repliesLoading, setRepliesLoading] = useState(false)
  const [repliesError, setRepliesError] = useState(false)
  const [liked, setLiked] = useState(c.liked)
  const [likes, setLikes] = useState(c.likes)
  const [disliked, setDisliked] = useState(c.disliked)
  const [expanded, setExpanded] = useState(false)
  const [canExpand, setCanExpand] = useState(false)
  const textRef = useRef<HTMLParagraphElement | null>(null)
  const mountedRef = useRef(true)
  const accountMidRef = useRef(accountMid)
  accountMidRef.current = accountMid
  const trackKeyRef = useRef(trackKey)
  trackKeyRef.current = trackKey
  const votingRef = useRef(false)
  const repliesSeq = useRef(0)
  const repliesBusy = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    return () => {
      repliesSeq.current += 1
      repliesBusy.current = false
    }
  }, [trackKey, c.id, accountMid])

  useEffect(() => {
    if (expanded || !shown) return
    const el = textRef.current
    if (!el) return
    if (c.text.length < 120) {
      setCanExpand(false)
      return
    }
    let cancelled = false
    const measure = (): void => {
      if (el.clientWidth === 0) return
      // line-clamp 会把 scrollHeight 也裁到可见高度，只能拿同宽克隆量完整高度。
      const clone = el.cloneNode(true) as HTMLElement
      clone.classList.remove('line-clamp-6')
      clone.style.position = 'absolute'
      clone.style.visibility = 'hidden'
      clone.style.left = '-9999px'
      clone.style.top = '0'
      clone.style.width = `${el.clientWidth}px`
      clone.style.display = 'block'
      clone.style.webkitLineClamp = 'unset'
      document.body.appendChild(clone)
      const full = clone.scrollHeight
      clone.remove()
      if (!cancelled) setCanExpand(full > el.clientHeight + 1)
    }
    expandMeasure.set(el, measure)
    expandObserver?.observe(el)
    return () => {
      cancelled = true
      expandMeasure.delete(el)
      expandObserver?.unobserve(el)
    }
  }, [c.text, expanded, shown])

  const isVoteCurrent = (voteTrack: string, voteAccount: number): boolean =>
    mountedRef.current &&
    trackKeyRef.current === voteTrack &&
    accountMidRef.current === voteAccount &&
    (useAuthStore.getState().auth?.user?.mid ?? 0) === voteAccount

  const toggleLike = async (): Promise<void> => {
    if (votingRef.current) return
    votingRef.current = true
    const voteTrack = trackKey
    const voteAccount = accountMid
    const prevLiked = liked
    const prevDisliked = disliked
    const prevLikes = likes
    const next = !prevLiked
    setLiked(next)
    if (next) setDisliked(false)
    setLikes(Math.max(0, prevLikes + (next ? 1 : -1)))
    try {
      await ipc.commentLike(voteTrack, c.id, next)
    } catch (cause) {
      if (!isVoteCurrent(voteTrack, voteAccount)) return
      setLiked(prevLiked)
      setDisliked(prevDisliked)
      setLikes(prevLikes)
      reportActionError(next ? '点赞评论' : '取消点赞评论', cause)
    } finally {
      if (isVoteCurrent(voteTrack, voteAccount)) {
        votingRef.current = false
      }
    }
  }

  const toggleDislike = async (): Promise<void> => {
    if (votingRef.current) return
    votingRef.current = true
    const voteTrack = trackKey
    const voteAccount = accountMid
    const prevLiked = liked
    const prevDisliked = disliked
    const prevLikes = likes
    const next = !prevDisliked
    setDisliked(next)
    if (next && prevLiked) {
      setLiked(false)
      setLikes(Math.max(0, prevLikes - 1))
    }
    try {
      await ipc.commentHate(voteTrack, c.id, next)
    } catch (cause) {
      if (!isVoteCurrent(voteTrack, voteAccount)) return
      setLiked(prevLiked)
      setDisliked(prevDisliked)
      setLikes(prevLikes)
      reportActionError(next ? '点踩评论' : '取消点踩评论', cause)
    } finally {
      if (isVoteCurrent(voteTrack, voteAccount)) {
        votingRef.current = false
      }
    }
  }

  const loadReplies = async (cursor: string | null): Promise<void> => {
    if (repliesBusy.current) return
    repliesBusy.current = true
    const seq = ++repliesSeq.current
    setRepliesLoading(true)
    setRepliesError(false)
    try {
      const res = await ipc.watchReplies(trackKey, c.id, cursor)
      if (seq !== repliesSeq.current) return
      setLoadedReplies((prev) =>
        cursor === null ? mergeUniqueComments([], res.items) : mergeUniqueComments(prev, res.items),
      )
      setRepliesCursor(res.next)
      setRepliesHasMore(res.has_more)
      setRepliesLoaded(true)
      // 只有首次展开才顺带开楼；收起期间返回的下一页不该把它掰回来。
      if (cursor === null) setRepliesOpen(true)
    } catch {
      if (seq !== repliesSeq.current) return
      setRepliesError(true)
    } finally {
      if (seq === repliesSeq.current) {
        repliesBusy.current = false
        setRepliesLoading(false)
      }
    }
  }

  const toggleReplies = (): void => {
    if (repliesOpen) {
      setRepliesOpen(false)
      setRepliesError(false)
      return
    }
    // 收起只隐藏；已经翻到的页和游标留着，再展开接着往下翻。
    if (repliesLoaded) {
      setRepliesOpen(true)
      return
    }
    void loadReplies(null)
  }

  const replies = repliesOpen ? loadedReplies : c.replies
  const shownReplies = useMemo(() => {
    if (!replyChanges) return replies
    const existingIds = depth === 0 ? new Set(replies.map((reply) => reply.id)) : null
    const next = replies.filter((reply) => replyChanges.get(reply.id) !== null)
    if (existingIds) {
      for (const reply of replyChanges.values()) {
        if (reply !== null && !existingIds.has(reply.id)) {
          next.push(reply)
        }
      }
    }
    return next
  }, [replies, replyChanges, depth])

  return (
    <li
      data-comment-id={c.id}
      style={depth === 0 && !replyComposer && !replyComposerFor ? TOP_LEVEL_COMMENT_STYLE : undefined}
      onContextMenu={event => showContextMenu(event, [
        {
          label: '复制评论',
          run: () => {
            void copyText(c.text).then((ok) => {
              if (ok) toastDone('已复制评论')
              else toastFailure('复制评论', { class: 'internal', message: '剪贴板不可用' })
            })
          },
        },
        ...(onReply ? [{ label: '回复', run: () => onReply(c, rootId) }] : []),
      ])}
      data-comment-mid={c.mid}
      data-comment-depth={depth}
      /* 「回到原评论」会把焦点交给这一楼；-1 只让脚本聚焦，不进 Tab 顺序。 */
      tabIndex={-1}
      className={depth > 0 ? 'mt-2 border-l border-[var(--line)] pl-3' : ''}
    >
      <div className="flex items-start gap-2">
        <span className="mt-0.5 shrink-0">
          <Avatar src={c.avatar} alt={c.author} size={24} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            {c.mid > 0 ? (
              <button
                type="button"
                onClick={() => useAppStore.getState().navigate({ kind: 'author', name: c.author, mid: c.mid })}
                onMouseEnter={(event) => onAuthorHover?.(c, event.currentTarget)}
                onMouseLeave={onAuthorHide}
                onFocus={(event) => onAuthorHover?.(c, event.currentTarget)}
                onBlur={onAuthorHide}
                title={`看 ${c.author} 的空间`}
                className="t max-w-full truncate text-left text-[12px] text-[var(--text-2)] hover:text-[var(--accent)]"
              >
                {c.author}
              </button>
            ) : (
              <span className="max-w-full truncate text-[12px] text-[var(--text-2)]">{c.author}</span>
            )}
            {c.medal ? <CommentMedalBadge medal={c.medal} /> : null}
            {c.level > 0 ? <LevelBadge level={c.level} /> : null}
            {c.vip ? (
              <span className="shrink-0 rounded-[2px] bg-[var(--accent-soft)] px-1 text-[11px] leading-[15px] text-[var(--accent-strong)]">
                大会员
              </span>
            ) : null}
            {c.pinned ? (
              <span className="flex shrink-0 items-center gap-0.5 rounded-[2px] bg-[var(--accent-soft)] px-1 text-[11px] leading-[15px] text-[var(--accent)]">
                置顶
              </span>
            ) : null}
            {!c.pinned && ownerMid && c.mid === ownerMid ? (
              <span className="shrink-0 rounded-[2px] bg-[var(--accent-soft)] px-1 text-[11px] leading-[15px] text-[var(--accent)]">
                UP主
              </span>
            ) : null}
          </div>
          <p
            ref={textRef}
            className={`selectable mt-0.5 whitespace-pre-wrap break-words text-[13px] leading-[1.5] text-[var(--text-1)] ${
              expanded ? '' : 'line-clamp-6'
            }`}
          >
            {bodyContent}
          </p>
          {canExpand ? (
            <button
              type="button"
              onClick={() => setExpanded((value) => !value)}
              className="t mt-1 text-[11px] text-[var(--accent)] hover:underline"
            >
              {expanded ? '收起' : '展开'}
            </button>
          ) : null}
          {depth === 0 && onReadNote && validTimes >= 2 ? (
            <button
              type="button"
              onClick={() => onReadNote({ id: c.id, author: c.author, text: c.text, anchors })}
              className="t mt-1 ml-2 text-[11px] text-[var(--text-3)] hover:text-[var(--accent)]"
            >
              边看边读 · {validTimes} 个时间点
            </button>
          ) : null}
          {c.pictures?.length ? (
            <CommentPictures pictures={c.pictures} onPhoto={onPhoto} />
          ) : null}
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[var(--text-3)]">
            <span className="num shrink-0">{formatRelative(c.at)}</span>
            {c.location ? (
              <span className="num shrink-0">{c.location}</span>
            ) : null}
            <span className="flex items-center gap-0.5">
              <button
                type="button"
                aria-pressed={liked}
                aria-label={liked ? '取消点赞' : '点赞'}
                title={liked ? '取消点赞' : '点赞'}
                onClick={() => void toggleLike()}
                className={`t press flex items-center gap-0.5 rounded-[3px] ${
                  liked ? 'text-[var(--accent)]' : 'hover:text-[var(--accent)]'
                }`}
              >
                <Icon name={liked ? 'thumbFilled' : 'thumb'} size={12} />
                {likes > 0 ? formatCount(likes) : null}
              </button>
              {c.up_liked ? (
                <span title="UP主觉得很赞" className="ml-0.5 text-[var(--accent)]">
                  <Icon name="thumb" size={12} />
                </span>
              ) : null}
            </span>
            <button
              type="button"
              aria-pressed={disliked}
              aria-label={disliked ? '取消点踩' : '点踩'}
              title={disliked ? '取消点踩' : '点踩'}
              onClick={() => void toggleDislike()}
              className={`t press rounded-[3px] ${
                disliked ? 'text-[var(--accent)]' : 'hover:text-[var(--accent)]'
              }`}
            >
              <Icon name="thumbDown" size={12} />
            </button>
            {depth > 0 && onDialog && (c.parent ?? 0) !== (c.root ?? 0) && (c.dialog ?? 0) > 0 ? (
              <button
                type="button"
                onClick={() => onDialog(c)}
                className="t press shrink-0 text-[11px] text-[var(--accent)] hover:underline"
              >
                查看对话
              </button>
            ) : null}
            {onReply ? (
              <button
                type="button"
                onClick={() => onReply(c, rootId)}
                className="t press shrink-0 text-[11px] text-[var(--text-3)] hover:text-[var(--accent)]"
              >
                回复
              </button>
            ) : null}
            {onDelete ? (
              <button
                type="button"
                onClick={() => onDelete(c, rootId)}
                className="t press shrink-0 text-[11px] text-[var(--text-3)] hover:text-[var(--accent)]"
              >
                删除
              </button>
            ) : null}
          </div>
        </div>
      </div>
      {replyComposer ? <div className="mt-2 pl-8">{replyComposer}</div> : null}
      {shownReplies.length > 0 || (depth === 0 && c.reply_count > 0) ? (
        <ul className="mt-1 pl-8">
          {shownReplies.map((r) => (
            <CommentRow
              key={`${r.id || `${c.id}-${r.author}-${r.text.slice(0, 8)}`}:${accountMid}`}
              c={r}
              rootId={rootId}
              replyChanges={replyChanges}
              depth={depth + 1}
              trackKey={trackKey}
              accountMid={accountMid}
              shown={shown}
              ownerMid={ownerMid}
              onReply={onReply}
              onDelete={deleteFor?.(r)}
              deleteFor={deleteFor}
              replyComposerFor={replyComposerFor}
              replyComposer={replyComposerFor?.(r)}
              onDialog={onDialog}
              onPhoto={onPhoto}
              onSeek={onSeek}
              onAuthorHover={onAuthorHover}
              onAuthorHide={onAuthorHide}
            />
          ))}
          {depth === 0 && (c.reply_count > shownReplies.length || repliesOpen) ? (
            <li className="mt-1 flex flex-wrap items-center gap-3 text-[11px]">
              {repliesOpen ? (
                <>
                  {repliesHasMore ? (
                    repliesLoading ? (
                      <BiliLoader compact label="正在取回复…" />
                    ) : repliesError ? (
                      <button
                        type="button"
                        onClick={() => void loadReplies(repliesCursor)}
                        className="t press text-[var(--accent-strong)] hover:text-[var(--accent-strong-hover)]"
                      >
                        回复没取到，重试
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void loadReplies(repliesCursor)}
                        className="t press inline-flex items-center gap-1 text-[var(--accent-strong)] hover:text-[var(--accent-strong-hover)]"
                      >
                        展开更多回复
                        <Icon name="chevronLeft" size={11} className="rotate-90" />
                      </button>
                    )
                  ) : repliesLoading ? (
                    <BiliLoader compact label="正在取回复…" />
                  ) : null}
                  <button
                    type="button"
                    aria-expanded
                    onClick={toggleReplies}
                    className="t press inline-flex items-center gap-1 text-[var(--accent-strong)] hover:text-[var(--accent-strong-hover)]"
                  >
                    收起
                    <Icon name="chevronLeft" size={11} className="-rotate-90" />
                  </button>
                </>
              ) : repliesLoading ? (
                <BiliLoader compact label="正在取回复…" />
              ) : repliesError ? (
                <button
                  type="button"
                  onClick={toggleReplies}
                  className="t press text-[var(--accent-strong)] hover:text-[var(--accent-strong-hover)]"
                >
                  回复没取到，重试
                </button>
              ) : (
                <button
                  type="button"
                  aria-expanded={false}
                  onClick={toggleReplies}
                  className="t press inline-flex items-center gap-1 text-[var(--accent-strong)] hover:text-[var(--accent-strong-hover)]"
                >
                  共 {formatCount(c.reply_count)} 条回复
                  <Icon name="chevronLeft" size={11} className="rotate-90" />
                </button>
              )}
            </li>
          ) : null}
        </ul>
      ) : null}
    </li>
  )
})

/**
 * 评论区。
 *
 * 分页按需加载，滚动到底部自动取下一页。取不到内容时给明确文案，
 * 不白屏，也不影响看视频。
 */
export function CommentsPanel({
  trackKey,
  ownerMid = null,
  flow = false,
  shown = true,
  pages = [],
  onSeek,
  note = null,
  onNote,
  onBackToComment,
}: {
  trackKey: string
  ownerMid?: number | null
  flow?: boolean
  shown?: boolean
  /** 本稿分 P 目录；多 P 评论里没写分 P 时用它给用户选一页。 */
  pages?: { no: number; duration_ms: number }[]
  /** 播放器给的就地定位；带分 P 时会先切 P。 */
  onSeek?: SeekTime
  /** 当前正在读的笔记。宽窗由播放器右栏渲染，这里只负责产生与回原楼。 */
  note?: CommentNote | null
  onNote: (note: CommentNote) => void
  onBackToComment: () => void
}) {
  /** B 站那一对按钮：热度优先，还是时间优先。 */
  const [hot, setHot] = useState(loadCommentHot)
  /** 只看 UP 主本人发的评论；开发页用 `?onlyUp=1` 直接打开来验筛选。 */
  const [onlyUp, setOnlyUp] = useState(
    import.meta.env.DEV && new URLSearchParams(window.location.search).has('onlyUp'),
  )
  const [items, setItems] = useState<Comment[]>([])
  const [replyChanges, setReplyChanges] = useState<ReadonlyMap<string, ReplyChanges>>(() => new Map())
  const [total, setTotal] = useState(0)
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** 被 B 站限流时记下重试时刻，到点自己再试一次。 */
  const [retry, setRetry] = useState<{ at: number } | null>(null)
  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [replyTo, setReplyTo] = useState<{ id: string; root: string; author: string } | null>(null)
  /** 「边看边读」当前整理的是哪条评论。宽窗由右栏接管，这里只在行内用。 */
  /** 当前打开的对话分支：一级评论 + 分支里的二级评论。 */
  const [dialog, setDialog] = useState<{ root: string; anchor: string } | null>(null)
  /** 自己刚发的评论 rpid。只有这些能删，界面不会给别人的评论删按钮。 */
  const [mine, setMine] = useState<Set<string>>(new Set())
  /** 表情面板：代号 → 图片。第一次点开才取。 */
  const [emotes, setEmotes] = useState<[string, string][] | null>(null)
  const [emotesFailed, setEmotesFailed] = useState(false)
  /** 图挂了的代号。表情图来自远端，个别 404 时不该在面板里留一个碎图。 */
  const [brokenEmotes, setBrokenEmotes] = useState<ReadonlySet<string>>(new Set())
  const [emojiAnchor, setEmojiAnchor] = useState<Anchor | null>(null)
  const emojiOpen = emojiAnchor !== null
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  const boxRef = useRef<HTMLDivElement | null>(null)
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const requestState = useRef<'idle' | 'loading' | 'failed'>('idle')
  /** 下一批的游标；null 表示还没开始或已经到底。 */
  const cursorRef = useRef<string | null>(null)
  const seqRef = useRef(0)
  const contextSeqRef = useRef(0)
  /** 「只看 UP 主」已经自动补翻了几页；到上限就交回手动按钮。 */
  const scannedRef = useRef(0)
  const me = useAuthStore((s) => s.auth?.user ?? null)
  const accountMid = me?.mid ?? 0
  const cultureEnabled = useBiliCulture((s) => s.enabled)
  const [recent, setRecent] = useState<RecentEmote | null>(() => readRecentEmote(me?.mid ?? null))
  const [recentBroken, setRecentBroken] = useState(false)
  const authorHover = useAuthorHover()
  const visible = useMemo(
    () => (onlyUp && ownerMid !== null ? items.filter((c) => c.mid === ownerMid) : items),
    [items, onlyUp, ownerMid],
  )
  const airdrop = useMemo(
    () => (cultureEnabled && !onlyUp ? extractCommentAirdrop(items, pages, trackKey) : null),
    [cultureEnabled, onlyUp, items, pages, trackKey],
  )
  const availableEmotes = useMemo(
    () => (emotes ? emotes.filter(([code]) => !brokenEmotes.has(code)) : []),
    [emotes, brokenEmotes],
  )
  const recentShown =
    recent && recent.mid === accountMid && !recentBroken ? recent : null
  const { show: showAuthor, hide: hideAuthor } = authorHover
  const showAuthorCard = useCallback((c: Comment, el: HTMLElement): void => {
    if (c.mid <= 0) return
    showAuthor(
      { mid: c.mid, name: c.author, face: c.avatar, sign: '', official: null, vip: false },
      el,
    )
  }, [showAuthor])

  useEffect(() => {
    setEmojiAnchor(null)
    if (replyTo) inputRef.current?.focus()
  }, [replyTo])

  useEffect(() => {
    if (!shown) setEmojiAnchor(null)
  }, [shown])

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 32), 112)}px`
  }, [draft])

  useEffect(() => {
    if (!emojiOpen) {
      setEmotesFailed(false)
      return
    }
    if (emotes !== null || emotesFailed) return
    const mid = me?.mid ?? 0
    let alive = true
    void ipc
      .commentEmotes()
      .then((list) => {
        if (!alive) return
        setEmotesFailed(false)
        setEmotes(list)
        // 只有拿到了有效列表才校对：请求失败时的空列表不能当成「表情下架」。
        if (list.length === 0 || mid <= 0) return
        const saved = readRecentEmote(mid)
        if (!saved) return
        const emoteMap = new Map(list)
        const hitUrl = emoteMap.get(saved.code)
        if (!hitUrl) {
          clearRecentEmote(mid)
          if ((useAuthStore.getState().auth?.user?.mid ?? 0) === mid) setRecent(null)
          return
        }
        if (hitUrl !== saved.url) {
          writeRecentEmote(mid, saved.code, hitUrl)
          if ((useAuthStore.getState().auth?.user?.mid ?? 0) === mid) {
            setRecent({ mid, code: saved.code, url: hitUrl })
          }
        }
      })
      .catch(() => {
        if (alive) setEmotesFailed(true)
      })
    return () => {
      alive = false
    }
  }, [emojiOpen, emotes, emotesFailed, me?.mid])

  // 换号、登出先清掉上一位账号的面板、入口图与自有评论记录；各自账号的表情记录留在本地，回来还能取到。
  useEffect(() => {
    contextSeqRef.current += 1
    setMine(new Set())
    setRecent(readRecentEmote(me?.mid ?? null))
    setRecentBroken(false)
    setEmotes(null)
    setEmotesFailed(false)
    setBrokenEmotes(new Set())
  }, [me?.mid])

  useEffect(() => {
    setMine(new Set())
  }, [trackKey])

  const load = async (): Promise<void> => {
    if (requestState.current === 'loading') return
    const seq = ++seqRef.current
    requestState.current = 'loading'
    setLoading(true)
    setError(null)
    setRetry(null)
    try {
      const res: CommentPage = await ipc.watchComments(trackKey, cursorRef.current, hot)
      if (seq !== seqRef.current) return
      setItems((prev) => mergeUniqueComments(prev, res.items))
      setTotal(res.total)
      cursorRef.current = res.next
      setHasMore(res.next !== null)
      requestState.current = 'idle'
    } catch (e) {
      if (seq !== seqRef.current) return
      requestState.current = 'failed'
      const wire = toWireError(e)
      if (wire.class === 'rate_limited') {
        setRetry({ at: Date.now() + (wire.retry_after_ms ?? 60_000) })
      } else {
        setError(wire.message)
      }
    } finally {
      if (seq === seqRef.current) setLoading(false)
    }
  }

  const loadPage = useEffectEvent(load)
  const loadRef = useRef(load)
  loadRef.current = load
  const retryLoad = useCallback(() => {
    void loadRef.current()
  }, [])

  useEffect(() => {
    contextSeqRef.current += 1
    requestState.current = 'idle'
    scannedRef.current = 0
    setSending(false)
    setItems([])
    setReplyChanges(new Map())
    setReplyTo(null)
    setEmojiAnchor(null)
    setDialog(null)
    setTotal(0)
    cursorRef.current = null
    setHasMore(false)
    void loadPage()
    return () => {
      seqRef.current += 1
      contextSeqRef.current += 1
    }
  }, [trackKey, hot, me?.mid])

  const autoLoad = useEffectEvent(() => {
    if (!shown || requestState.current !== 'idle' || cursorRef.current === null) return
    if (onlyUp) {
      if (visible.length > 0 || scannedRef.current >= 2) return
      scannedRef.current += 1
    }
    void load()
  })

  useEffect(() => {
    if (!shown || !hasMore || loading || error || retry) return
    if (onlyUp) {
      autoLoad()
      return
    }
    const sentinel = sentinelRef.current
    if (!sentinel) return
    const root = flow ? sentinel.closest('[data-scroll-root]') : boxRef.current
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) autoLoad()
      },
      { root, rootMargin: `0px 0px ${COMMENT_PREFETCH_PX}px` },
    )
    observer.observe(sentinel)
    return () => observer.disconnect()
  }, [shown, hasMore, loading, error, retry, onlyUp, flow, items])

  const changeReply = useCallback((root: string, id: string, reply: Comment | null): void => {
    setReplyChanges((previous) => {
      const thread = new Map(previous.get(root))
      thread.set(id, reply)
      return new Map(previous).set(root, thread)
    })
    setItems((previous) => previous.map((comment) => comment.id === root
      ? { ...comment, reply_count: Math.max(0, comment.reply_count + (reply ? 1 : -1)) }
      : comment))
  }, [])

  const submit = async (): Promise<void> => {
    const text = draft.trim()
    if (!text || sending) return
    const contextSeq = contextSeqRef.current
    setSending(true)
    try {
      // 回复一级评论时 root 就是它自己；回楼中楼时要挂在原来的根下面。
      const target = replyTo
      // B 站会把「回复 @某人 :」写进正文，服务端不会替客户端补这一段。
      const body = target ? `回复 @${target.author} :${text}` : text
      const rpid = await ipc.commentAdd(trackKey, body, target?.root, target?.id)
      if (contextSeq !== contextSeqRef.current) return
      setDraft('')
      setReplyTo(null)
      setEmojiAnchor(null)
      if (rpid) {
        setMine((prev) => new Set(prev).add(rpid))
        const numeric = (value: string): number => {
          const parsed = Number(value)
          return Number.isFinite(parsed) ? parsed : 0
        }
        const fresh: Comment = {
          id: rpid,
          root: numeric(target?.root ?? rpid),
          parent: numeric(target?.id ?? rpid),
          mid: me?.mid ?? 0,
          author: me?.uname ?? '我',
          avatar: me?.avatar ?? null,
          text: body,
          emotes: [],
          mentions: [],
          pictures: [],
          level: me?.level ?? 0,
          vip: false,
          likes: 0,
          at: Math.floor(Date.now() / 1000),
          replies: [],
          reply_count: 0,
          pinned: false,
          up_liked: false,
          liked: false,
          disliked: false,
          medal: null,
          location: null,
        }
        if (target) {
          changeReply(target.root, fresh.id, fresh)
        } else {
          // 列表按热度排，刚发的没有热度，刷新也翻不到。直接插到顶部，
          // 用户才看得到自己刚发的东西，也才有地方删。
          setItems((prev) => [fresh, ...prev])
        }
        setTotal((prev) => prev + 1)
      }
    } catch (e) {
      if (contextSeq === contextSeqRef.current) reportActionError('发表评论', e)
    } finally {
      if (contextSeq === contextSeqRef.current) setSending(false)
    }
  }

  const deletingRef = useRef(new Set<string>())
  const remove = useCallback(async (c: Comment, root: string): Promise<void> => {
    const contextSeq = contextSeqRef.current
    const deleteKey = `${contextSeq}:${c.id}`
    if (deletingRef.current.has(deleteKey)) return
    deletingRef.current.add(deleteKey)
    try {
      await ipc.commentDel(trackKey, c.id)
      if (contextSeq !== contextSeqRef.current) return
      setMine((prev) => {
        if (!prev.has(c.id)) return prev
        const next = new Set(prev)
        next.delete(c.id)
        return next
      })
      if (root !== c.id) {
        changeReply(root, c.id, null)
      } else {
        setItems((previous) => previous.filter((comment) => comment.id !== c.id))
      }
      setTotal((previous) => Math.max(0, previous - 1))
    } catch (e) {
      if (contextSeq === contextSeqRef.current) reportActionError('删除评论', e)
    } finally {
      deletingRef.current.delete(deleteKey)
    }
  }, [changeReply, trackKey])

  const deleteFor = useMemo(
    () => (mine.size ? (target: Comment) => (mine.has(target.id) ? remove : undefined) : undefined),
    [mine, remove],
  )

  const seekToTime = useCallback((ms: number, page?: number): void => {
    if (onSeek) {
      onSeek(ms, page)
      return
    }
    void usePlayerStore.getState().seek(ms)
  }, [onSeek])

  const timeSource = useMemo(() => ({ trackKey, pages }), [trackKey, pages])
  const openReply = useCallback((target: Comment, root: string) => {
    setReplyTo({ id: target.id, root, author: target.author })
  }, [])
  const openDialog = useCallback((target: Comment) => {
    if ((target.root ?? 0) > 0 && (target.dialog ?? 0) > 0) {
      setDialog({ root: String(target.root), anchor: String(target.dialog) })
    }
  }, [])
  const closeDialog = useCallback(() => setDialog(null), [])
  const closeEmoji = useCallback(() => setEmojiAnchor(null), [])
  const scrollToComment = useCallback((id: string): void => {
    const row =
      boxRef.current?.querySelector<HTMLElement>(`[data-comment-id="${CSS.escape(id)}"]`) ??
      document.querySelector<HTMLElement>(`[data-comment-id="${CSS.escape(id)}"]`)
    if (!row) return
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    row.scrollIntoView({ block: 'center', behavior: reducedMotion ? 'auto' : 'smooth' })
    row.focus({ preventScroll: true })
  }, [])
  const pickEmote = useCallback((code: string, url: string) => {
    setDraft((prev) => prev + code)
    const mid = useAuthStore.getState().auth?.user?.mid ?? 0
    writeRecentEmote(mid, code, url)
    if (mid > 0) {
      setRecent({ mid, code, url })
      setRecentBroken(false)
    }
    inputRef.current?.focus()
    setEmojiAnchor(null)
  }, [])
  const markEmoteBroken = useCallback((code: string) => {
    setBrokenEmotes((prev) => (prev.has(code) ? prev : new Set(prev).add(code)))
  }, [])

  const composer = (reply: { id: string; author: string } | null): ReactNode => (
    <div>
      {reply ? (
        <div className="mb-1 flex items-center gap-1 text-[11px] text-[var(--text-3)]">
          <span className="min-w-0 truncate">回复 @{reply.author}</span>
          <button
            type="button"
            aria-label="取消回复"
            title="取消回复"
            onClick={() => setReplyTo(null)}
            className="t press flex h-5 w-5 items-center justify-center rounded-[3px] hover:bg-[var(--panel-alt)] hover:text-[var(--text-1)]"
          >
            <Icon name="close" size={12} />
          </button>
        </div>
      ) : null}
      <div className="flex items-end gap-2">
        <textarea
          ref={inputRef}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && reply && !isImeComposing(event)) {
              setReplyTo(null)
              return
            }
            if (event.key === 'Enter' && !event.shiftKey && !isImeComposing(event)) {
              event.preventDefault()
              void submit()
            }
          }}
          rows={1}
          maxLength={1000}
          placeholder={reply ? `回复 @${reply.author}` : '发一条评论'}
          aria-label={reply ? `回复 @${reply.author}` : '发评论'}
          className="max-h-28 min-h-8 min-w-0 flex-1 resize-none rounded-[6px] border border-[var(--line)] bg-[var(--panel)] px-2 py-1.5 text-[12px] leading-5 outline-none focus:border-[var(--accent)]"
        />
        <button
          type="button"
          aria-label="表情"
          title="表情"
          aria-haspopup="dialog"
          aria-expanded={emojiOpen}
          onClick={(event) => {
            const trigger = event.currentTarget
            setEmojiAnchor((current) => (current ? null : buttonAnchor(trigger, EMOJI_PANEL_WIDTH)))
          }}
          className={`t press flex h-8 w-8 shrink-0 items-center justify-center rounded-[6px] ${
            emojiOpen
              ? 'text-[var(--accent)]'
              : 'text-[var(--text-2)] hover:bg-[var(--panel-alt)] hover:text-[var(--accent)]'
          }`}
        >
          {recentShown ? (
            <img
              src={recentShown.url}
              alt=""
              aria-hidden
              referrerPolicy="no-referrer"
              onError={() => {
                setRecentBroken(true)
                clearRecentEmote(accountMid)
              }}
              className="h-[18px] w-[18px] object-contain"
            />
          ) : (
            <Icon name="emoji" size={15} />
          )}
        </button>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={!draft.trim() || sending}
          aria-label="发送"
          title="发送"
          className="t press flex h-8 w-8 shrink-0 items-center justify-center rounded-[6px] bg-[var(--accent-fill)] text-[var(--accent-on-fill)] disabled:opacity-40"
        >
          <Icon name="send" size={15} />
        </button>
      </div>
    </div>
  )

  return (
    <TimeSource.Provider value={timeSource}>
    <div id="watch-comments" className={flow ? 'flex flex-col' : 'flex min-h-0 flex-col'}>
      <div className={`flex items-baseline gap-2 py-3 ${flow ? '' : 'px-3'}`}>
        <h3 className="text-[14px] font-medium">评论</h3>
        <span className="num text-[12px] text-[var(--text-3)]">
          {total > 0 ? formatCount(total) : '—'}
        </span>
        <div className="ml-auto flex items-center gap-1 text-[12px]">
          {ownerMid !== null ? (
            <button
              type="button"
              aria-pressed={onlyUp}
              onClick={() => setOnlyUp((value) => !value)}
              className={`t press mr-1 rounded-[4px] px-2 py-0.5 ${
                onlyUp
                  ? 'text-[var(--accent)]'
                  : 'text-[var(--text-3)] hover:text-[var(--text-1)]'
              }`}
            >
              UP主
            </button>
          ) : null}
          {SORT_OPTIONS.map((option) => (
            <button
              key={option.label}
              type="button"
              aria-pressed={hot === option.on}
              onClick={() => {
                setHot(option.on)
                saveCommentHot(option.on)
              }}
              className={`t press rounded-[4px] px-2 py-0.5 ${
                hot === option.on
                  ? 'text-[var(--accent)]'
                  : 'text-[var(--text-3)] hover:text-[var(--text-1)]'
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>
      </div>
      {replyTo ? null : (
        <div className={`border-b border-hairline pb-3 ${flow ? '' : 'px-3'}`}>
          {composer(null)}
        </div>
      )}
      <div
        ref={boxRef}
        className={flow ? 'pb-6' : 'min-h-0 flex-1 overflow-y-auto px-3 pb-4'}
      >
        {items.length === 0 && !loading && !error && !retry ? (
          <p className="py-6 text-center text-[12px] text-[var(--text-3)]">
            这条视频还没有评论。
          </p>
        ) : null}
        {retry ? (
          <RetryCountdown retryAt={retry.at} shown={shown} onRetry={retryLoad} />
        ) : null}
        {error ? (
          <div className="py-6 text-center text-[12px] text-[var(--text-3)]">
            <p>评论没取到：{error}</p>
            <button
              type="button"
              onClick={() => void load()}
              className="t press mt-2 rounded-[6px] border border-[var(--line)] px-3 py-1 hover:bg-[var(--panel-alt)]"
            >
              重试
            </button>
          </div>
        ) : null}
        {/* 宽窗由播放器右栏渲染同一份笔记，这里只留窄窗的行内副本。 */}
        {note ? (
          <div className="mb-3 max-w-[880px] rounded-[6px] bg-[var(--panel-alt)] xl:hidden">
            <NoteReader key={note.id} note={note} pages={pages} onSeek={seekToTime} onBack={onBackToComment} />
          </div>
        ) : null}
        {cultureEnabled && airdrop && !onlyUp ? (
          <section
            data-comment-airdrop={airdrop.kind}
            aria-label={airdrop.kind === 'rep' ? '课代表摘要' : '空降坐标'}
            className="comment-airdrop-bar mb-3 max-w-[880px] rounded-[6px] px-3 py-2"
          >
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span className="comment-airdrop-pill shrink-0 rounded-[4px] px-1.5 py-0.5 text-[11px] font-medium leading-[15px]">
                {airdrop.kind === 'rep' ? '课代表' : '空降坐标'}
              </span>
              <button
                type="button"
                onClick={() => scrollToComment(airdrop.commentId)}
                title={`定位到 ${airdrop.author} 的原评论`}
                className="t max-w-[180px] truncate text-[12px] text-[var(--text-2)] hover:text-[var(--accent)] hover:underline"
              >
                {airdrop.author}
              </button>
              {airdrop.kind === 'rep' ? (
                <button
                  type="button"
                  onClick={() =>
                    onNote({
                      id: airdrop.commentId,
                      author: airdrop.author,
                      text: airdrop.text,
                      anchors: airdrop.anchors,
                    })
                  }
                  className="t press ml-auto shrink-0 text-[12px] text-[var(--accent-strong)] hover:text-[var(--accent-strong-hover)] hover:underline"
                >
                  边看边读
                </button>
              ) : null}
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              {airdrop.chips.map((chip) => {
                const chipTime =
                  pages.length > 1 && chip.page !== null ? `P${chip.page} ${chip.token}` : chip.token
                return (
                  <button
                    key={`${chip.page ?? 'any'}:${chip.ms}`}
                    type="button"
                    onClick={() => seekToTime(chip.ms, chip.page ?? undefined)}
                    title={chip.label ? `${chipTime} ${chip.label}` : chipTime}
                    className="comment-airdrop-chip t press inline-flex max-w-full items-center gap-1.5 rounded-[4px] px-2 py-0.5 text-[12px] leading-[18px]"
                  >
                    <TimeMark
                      at={chip.ms}
                      page={pages.length > 1 ? (chip.page ?? undefined) : undefined}
                    >
                      {chipTime}
                    </TimeMark>
                    {chip.label ? (
                      <span className="max-w-[160px] truncate text-[var(--text-2)]">{chip.label}</span>
                    ) : null}
                  </button>
                )
              })}
            </div>
          </section>
        ) : null}
        <ul className="max-w-[880px] space-y-4" data-comment-list="root">
          {visible.map((c) => (
            <CommentRow
              key={`${c.id}:${accountMid}`}
              c={c}
              replyChanges={replyChanges.get(c.id)}
              trackKey={trackKey}
              accountMid={accountMid}
              shown={shown}
              ownerMid={ownerMid}
              onReply={openReply}
              onDelete={mine.has(c.id) ? remove : undefined}
              deleteFor={deleteFor}
              onPhoto={openPhoto}
              onSeek={seekToTime}
              onReadNote={onNote}
              onAuthorHover={showAuthorCard}
              onAuthorHide={hideAuthor}
              replyComposer={replyTo?.id === c.id ? composer(replyTo) : undefined}
              replyComposerFor={replyTo && replyTo.root === c.id && replyTo.id !== c.id
                ? (target) => (replyTo.id === target.id ? composer(replyTo) : undefined)
                : undefined}
              onDialog={openDialog}
            />
          ))}
          {onlyUp && !loading && !error && items.length > 0 && visible.length === 0 ? (
            <li className="py-6 text-center text-[12px] text-[var(--text-3)]">
              前几页还没有 UP 主本人的评论。
            </li>
          ) : null}
        </ul>
        {loading ? (
          <BiliLoader compact label="正在取评论…" />
        ) : null}
        {onlyUp && hasMore && !loading && !error && !retry ? (
          <button
            type="button"
            onClick={() => void load()}
            className="t press block mx-auto my-4 rounded-[6px] border border-[var(--line)] px-3 py-1 text-[12px] text-[var(--text-2)] hover:bg-[var(--panel-alt)]"
          >
            加载更多评论
          </button>
        ) : null}
        {!loading && !hasMore && visible.length > 0 ? (
          <p className="py-3 text-center text-[11px] text-[var(--text-3)]">到底了</p>
        ) : null}
        <div ref={sentinelRef} className="h-1" />
      </div>
      <AnchoredPanel
        anchor={shown ? emojiAnchor : null}
        onClose={closeEmoji}
        label="表情"
        width={EMOJI_PANEL_WIDTH}
      >
        <div className="p-2">
          {emotesFailed ? (
            <div className="flex items-center justify-between gap-2 px-2 py-3 text-[12px] text-[var(--text-3)]">
              <span>表情没取到</span>
              <button
                type="button"
                onClick={() => setEmotesFailed(false)}
                className="text-[var(--accent)] hover:underline"
              >
                重试
              </button>
            </div>
          ) : emotes === null ? (
            <BiliLoader compact label="正在读表情…" />
          ) : emotes.length === 0 ? (
            <div className="flex items-center justify-between gap-2 px-2 py-3 text-[12px] text-[var(--text-3)]">
              <span>表情没取到</span>
              <button
                type="button"
                onClick={() => {
                  setEmotes(null)
                  setEmotesFailed(false)
                }}
                className="text-[var(--accent)] hover:underline"
              >
                重试
              </button>
            </div>
          ) : (
            <CommentEmoteGrid
              emotes={availableEmotes}
              onPick={pickEmote}
              onBroken={markEmoteBroken}
            />
          )}
        </div>
      </AnchoredPanel>
      <CommentDialogModal
        open={shown && dialog !== null}
        trackKey={trackKey}
        ownerMid={ownerMid}
        root={dialog?.root ?? ''}
        anchor={dialog?.anchor ?? ''}
        onClose={closeDialog}
        onPhoto={openPhoto}
        onSeek={seekToTime}
        onAuthorHover={showAuthorCard}
        onAuthorHide={hideAuthor}
      />
      <AuthorHoverCard
        hover={shown ? authorHover.hover : null}
        card={authorHover.card}
        onHide={authorHover.hide}
        onKeep={authorHover.keep}
        onOpen={(user) =>
          useAppStore.getState().navigate({ kind: 'author', name: user.name, mid: user.mid })
        }
      />
    </div>
    </TimeSource.Provider>
  )
}
