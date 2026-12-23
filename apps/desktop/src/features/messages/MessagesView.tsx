import type { WireError } from '../../shared/lib/contract'
import { PageError } from '../../shared/ui/PageError'
import { PageTitle } from '../../shared/ui/PageTitle'
import { quoteNodes } from './quoteNodes'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useAppStore, type View } from '../../app/appStore'
import { DirectInbox } from './DirectInbox'
import { toastFailure } from '../../app/notice'
import { useAuthStore } from '../auth/authStore'
import * as ipc from '../../shared/lib/ipc'
import { toWireError } from '../../shared/lib/errors'
import { formatCount, formatRelative } from '../../shared/lib/format'
import { Avatar } from '../../shared/ui/Avatar'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { Cover } from '../../shared/ui/Cover'
import { EmptyState } from '../../shared/ui/EmptyState'
import { Icon } from '../../shared/ui/Icon'

const CONTENT = 'mx-auto w-full max-w-[760px] px-4 md:px-6'
const TABS: { kind: ipc.MessageKind | 'direct'; label: string }[] = [
  { kind: 'direct', label: '私信' },
  { kind: 'reply', label: '回复我的' },
  { kind: 'at', label: '@我的' },
  { kind: 'like', label: '收到的赞' },
]

type MessageListMemory = {
  items: ipc.MessageItem[]
  page: number
  cursor: string | null
  hasMore: boolean
  top: number
}
const MAX_MESSAGE_CACHE = 64
const messageListMemory = new Map<string, MessageListMemory>()

function getMessageMemory(key: string): MessageListMemory | undefined {
  const entry = messageListMemory.get(key)
  if (!entry) return undefined
  messageListMemory.delete(key)
  messageListMemory.set(key, entry)
  return entry
}

function setMessageMemory(key: string, entry: MessageListMemory): void {
  if (messageListMemory.has(key)) messageListMemory.delete(key)
  messageListMemory.set(key, entry)
  while (messageListMemory.size > MAX_MESSAGE_CACHE) {
    const oldest = messageListMemory.keys().next().value
    if (oldest === undefined) break
    messageListMemory.delete(oldest)
  }
}

useAuthStore.subscribe((next, prev) => {
  if (next.auth?.logged_in === false || (prev.auth?.user?.mid ?? null) !== (next.auth?.user?.mid ?? null)) {
    messageListMemory.clear()
  }
})

function MessageCard({ item, emotes }: { item: ipc.MessageItem; emotes: Map<string, string> }) {
  const navigate = useAppStore((state) => state.navigate)
  const first = item.users[0]
  const author = (user: { name: string; mid: number }, focusId?: string) =>
    navigate({ kind: 'author', name: user.name, mid: user.mid }, undefined, focusId)

  const open = () => {
    if (item.bvid) {
      navigate({
        kind: 'watch',
        track: {
          key: item.bvid,
          title: item.title,
          artist: first?.name ?? '',
          cover: item.cover,
          duration_ms: null,
          up_avatar: first?.avatar ?? null,
          up_mid: first?.mid ?? null,
        },
      }, undefined, `msg-open:${item.id}`)
    } else {
      void ipc.openExternal(item.url).catch((cause) => toastFailure('打开链接', cause))
    }
  }

  return (
    <article className="rounded-[8px] border border-[var(--line)] bg-[var(--panel)] p-4 md:p-5">
      <div className="flex items-start gap-3">
        <div className="flex shrink-0 -space-x-4">
          {item.users.slice(0, item.kind === 'like' ? 3 : 1).map((user) => (
            <button
              key={user.mid}
              type="button"
              data-focus-id={`msg-user:${item.id}:${user.mid}`}
              onClick={() => author(user, `msg-user:${item.id}:${user.mid}`)}
              aria-label={`进入 ${user.name} 的主页`}
              className="t press rounded-full ring-2 ring-[var(--panel)]"
            >
              <Avatar src={user.avatar} alt={user.name} size={40} />
            </button>
          ))}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-baseline gap-x-2 text-[14px] leading-6">
            {first ? (
              <button
                type="button"
                data-focus-id={`msg-author:${item.id}`}
                onClick={() => author(first, `msg-author:${item.id}`)}
                className="max-w-full truncate font-medium text-[var(--text-1)] hover:text-[var(--accent)]"
              >
                {first.name}
              </button>
            ) : null}
            <span className="text-[var(--text-2)]">
              {item.kind === 'like'
                ? (item.count > 1 ? `等 ${formatCount(item.count)} 人赞了你` : '赞了你')
                : item.kind === 'reply' ? '回复了你' : '在评论中提到了你'}
            </span>
          </div>
          <time dateTime={new Date(item.at * 1000).toISOString()} className="text-[12px] text-[var(--text-3)]">
            {formatRelative(item.at)}
          </time>
          {item.quote && item.kind !== 'like' ? (
            <blockquote className="mt-3 whitespace-pre-wrap break-words border-l-2 border-[var(--line)] pl-3 text-[14px] leading-[22px] text-[var(--text-2)]">
              {quoteNodes(item.quote, item.mentions, emotes, (u) => author(u))}
            </blockquote>
          ) : null}
          <button type="button" data-focus-id={`msg-open:${item.id}`} onClick={open} className="group mt-3 flex w-full items-center gap-3 rounded-[6px] bg-[var(--ga0)] p-2 text-left">
            <span className="relative block aspect-video w-28 shrink-0 overflow-hidden rounded-[4px] sm:w-36">
              <Cover cover={item.cover} title={item.title} width={144} className="h-full w-full" />
              {item.bvid ? (
                <span className="absolute inset-0 flex items-center justify-center">
                  <span className="flex h-7 w-7 items-center justify-center rounded-full bg-black/40 text-white">
                    <Icon name="play" size={14} />
                  </span>
                </span>
              ) : null}
            </span>
            <span className="line-clamp-2 min-w-0 text-[14px] leading-[22px] text-[var(--text-1)] group-hover:text-[var(--accent)]">
              {item.title}
            </span>
          </button>
        </div>
      </div>
    </article>
  )
}



function MessageList({ kind, accountMid, emotes }: { kind: ipc.MessageKind; accountMid: number | undefined; emotes: Map<string, string> }) {
  const cacheKey = `${accountMid ?? 'guest'}:${kind}`
  const initialCached = useRef(getMessageMemory(cacheKey)).current
  const [items, setItems] = useState<ipc.MessageItem[]>(initialCached?.items ?? [])
  const [page, setPage] = useState(initialCached?.page ?? 0)
  const [cursor, setCursor] = useState<string | null>(initialCached?.cursor ?? null)
  const [hasMore, setHasMore] = useState(initialCached?.hasMore ?? false)
  const [loading, setLoading] = useState(!initialCached)
  const [failed, setFailed] = useState<{ error: WireError; cursor: string | null; page: number } | null>(null)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const restoredScroll = useRef(false)
  const pending = useRef(false)
  const request = useRef(0)

  const load = useCallback(async (nextCursor: string | null, next: number): Promise<void> => {
    if (pending.current) return
    pending.current = true
    const sequence = ++request.current
    setLoading(true)
    setFailed(null)
    try {
      const result = await ipc.messages(kind, nextCursor, next)
      if (sequence !== request.current) return
      setItems((prev) => {
        if (next === 1) return result.items
        const seen = new Set(prev.map((entry) => entry.id))
        return [...prev, ...result.items.filter((entry) => !seen.has(entry.id))]
      })
      setPage(result.page)
      setCursor(result.next_cursor)
      setHasMore(result.has_more)
      if (next === 1 && accountMid) {
        void ipc.messageUnread().then((unread) => {
          if (useAuthStore.getState().auth?.user?.mid === accountMid) {
            useAppStore.getState().setMessageUnread(unread)
          }
        }).catch(() => {})
      }
    } catch (cause) {
      if (sequence !== request.current) return
      setFailed({ error: toWireError(cause), cursor: nextCursor, page: next })
    } finally {
      if (sequence === request.current) {
        pending.current = false
        setLoading(false)
      }
    }
  }, [kind, accountMid])

  useEffect(() => {
    const unreadCount = accountMid ? (useAppStore.getState().messageUnread?.[kind] ?? 0) : 0
    if (!initialCached || initialCached.page === 0 || unreadCount > 0) {
      void load(null, 1)
    }
    return () => {
      request.current += 1
      pending.current = false
    }
  }, [load, initialCached, accountMid, kind])

  useEffect(() => {
    if (page === 0) return
    const current = messageListMemory.get(cacheKey)
    setMessageMemory(cacheKey, {
      items,
      page,
      cursor,
      hasMore,
      top: current?.top ?? 0,
    })
  }, [cacheKey, items, page, cursor, hasMore])

  useLayoutEffect(() => {
    if (restoredScroll.current || !scrollerRef.current || !initialCached) return
    restoredScroll.current = true
    scrollerRef.current.scrollTop = initialCached.top
  }, [initialCached, items.length])

  return (
    <div
      ref={scrollerRef}
      id="scroll-main"
      onScroll={(event) => {
        const box = event.currentTarget
        const current = messageListMemory.get(cacheKey)
        if (current) current.top = box.scrollTop
        if (hasMore && !loading && !failed && box.scrollHeight - box.scrollTop - box.clientHeight < 600) {
          void load(cursor, page + 1)
        }
      }}
      className="min-h-0 flex-1 overflow-y-auto pb-10"
    >
      <div className={`${CONTENT} flex flex-col gap-3 py-5`}>
        {items.length > 0 ? (
          <div className="flex justify-end">
            <button
              type="button"
              disabled={loading}
              aria-label="刷新消息"
              onClick={() => void load(null, 1)}
              className="t press rounded-[4px] border border-[var(--line)] bg-[var(--panel)] px-2.5 py-1 text-[12px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50"
            >
              {loading ? '刷新中…' : '刷新'}
            </button>
          </div>
        ) : null}
        {page === 0 && loading ? <BiliLoader label="正在取消息…" /> : null}
        {failed && items.length === 0 ? (
          <PageError error={failed.error} title="消息没取到" retry={() => void load(failed.cursor, failed.page)} />
        ) : null}
        {failed && items.length > 0 && failed.page === 1 ? (
          <PageError inline error={failed.error} title="消息刷新失败" retry={() => void load(failed.cursor, failed.page)} />
        ) : null}
        {page > 0 && !loading && !failed && items.length === 0 ? (
          <EmptyState icon="message" mascot="peek" title="还没有消息" action={{ label: '刷新', onClick: () => void load(null, 1) }} />
        ) : null}
        {items.map((item) => <MessageCard key={item.id} item={item} emotes={emotes} />)}
        {items.length > 0 && (hasMore || (failed !== null && failed.page > 1)) ? (
          <div className="flex justify-center py-4">
            <button
              type="button"
              disabled={loading}
              onClick={() => void (failed && failed.page > 1 ? load(failed.cursor, failed.page) : load(cursor, page + 1))}
              className="t press h-8 rounded-[4px] border border-[var(--line)] bg-[var(--panel)] px-4 text-[13px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50"
            >
              {loading ? '加载中' : failed && failed.page > 1 ? '没取到，重试' : '加载更多'}
            </button>
          </div>
        ) : null}
      </div>
    </div>
  )
}

export function MessagesView({ view }: { view: Extract<View, { kind: 'messages' }> }) {
  const kind = view.tab ?? 'reply'
  const replace = useAppStore((state) => state.replace)
  const goBack = useAppStore((state) => state.goBack)
  const fromAuthor = useAppStore((state) => state.history.at(-1)?.view.kind === 'author')
  const [emotePairs, setEmotePairs] = useState<[string, string][]>([])
  const emotes = useMemo(() => new Map(emotePairs), [emotePairs])
  const auth = useAuthStore((state) => state.auth)
  const accountMid = auth?.user?.mid
  const sameOwner = view.accountMid === undefined || view.accountMid === accountMid
  const unread = useAppStore((state) => state.messageUnread)
  const setAuthOpen = useAppStore((state) => state.setAuthOpen)

  useEffect(() => {
    let active = true
    setEmotePairs([])
    void ipc.commentEmotes().then((pairs) => { if (active) setEmotePairs(pairs) }).catch(() => {})
    return () => { active = false }
  }, [accountMid])

  useEffect(() => {
    if (auth && !auth.logged_in) {
      messageListMemory.clear()
      setAuthOpen(true)
    }
  }, [auth?.logged_in, setAuthOpen])

  useEffect(() => {
    if (!view.peer || !auth) return
    if (!sameOwner) replace({ kind: 'messages', tab: 'direct' })
    else if (view.accountMid === undefined && accountMid) replace({ ...view, accountMid })
  }, [view, auth, accountMid, sameOwner, replace])

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[var(--ga0)]">
      <header className="shrink-0 border-b border-[var(--line)] bg-[var(--panel)] pt-5">
        <div className="messages-header-content mx-auto w-full max-w-[1120px] px-4 md:px-6">
          <div className="flex items-center gap-2">
            {fromAuthor && <button type="button" onClick={goBack} aria-label="返回个人空间" title="返回个人空间"
              className="press rounded p-1 hover:bg-[var(--ga0)]"><Icon name="chevronLeft" size={18} /></button>}
            <PageTitle flush>消息中心</PageTitle>
          </div>
          <nav aria-label="消息分类" className="mt-3 flex flex-wrap gap-x-4 sm:gap-x-6">
            {TABS.map((tab) => {
              const count = unread?.[tab.kind] ?? 0
              return (
              <button
                key={tab.kind}
                type="button"
                aria-label={count > 0 ? `${tab.label}，${formatCount(count)} 条未读` : tab.label}
                aria-current={kind === tab.kind ? 'page' : undefined}
                onClick={() => replace({ kind: 'messages', tab: tab.kind })}
                className={`t relative flex items-center gap-1.5 border-b-2 pb-3 text-[14px] ${kind === tab.kind ? 'border-[var(--accent)] font-medium text-[var(--accent)]' : 'border-transparent text-[var(--text-2)] hover:text-[var(--accent)]'}`}
              >
                {tab.label}
                {count > 0 ? (
                  <span aria-hidden="true" className="num rounded-full bg-[var(--accent-soft)] px-1.5 text-[11px] leading-[18px] text-[var(--accent)]">
                    {formatCount(count)}
                  </span>
                ) : null}
              </button>
              )
            })}
          </nav>
        </div>
      </header>
      {!auth ? <BiliLoader label="正在确认登录…" /> : auth.logged_in ? (
        kind === 'direct' && accountMid
          ? <DirectInbox key={accountMid} me={accountMid} emotes={emotes} selected={sameOwner ? view.peer : undefined}
              onSelect={(peer) => replace(peer ? { kind: 'messages', tab: 'direct', peer, accountMid } : { kind: 'messages', tab: 'direct' })} />
          : kind !== 'direct' && <MessageList key={`${kind}:${auth.user?.mid}`} kind={kind} accountMid={auth.user?.mid} emotes={emotes} />
      ) : (
        <EmptyState icon="message" mascot="peek" title="登录后查看消息" action={{ label: '登录', onClick: () => setAuthOpen(true) }} />
      )}
    </div>
  )
}
