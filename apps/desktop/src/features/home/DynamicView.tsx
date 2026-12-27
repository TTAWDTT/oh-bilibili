import { PageError } from '../../shared/ui/PageError'
import { PageTitle } from '../../shared/ui/PageTitle'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { FollowingInbox } from './FollowingInbox'
import { trackFromPost } from './followingInboxModel'
import { useAuthStore } from '../auth/authStore'
import { cachedFollowing } from '../library/followingIndex'
import type { CSSProperties } from 'react'
import { useAppStore } from '../../app/appStore'
import type { DynamicReturn, DynamicTab } from '../../app/appStore'
import { toastFailure } from '../../app/notice'
import * as ipc from '../../shared/lib/ipc'
import type { Followed, WireError } from '../../shared/lib/contract'
import { toWireError } from '../../shared/lib/errors'
import { Avatar } from '../../shared/ui/Avatar'
import { AuthorHoverCard, useAuthorHover } from '../../shared/ui/AuthorHoverCard'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { EmptyState } from '../../shared/ui/EmptyState'
import { Icon } from '../../shared/ui/Icon'
import { FeedCard } from './DynamicCard'
import type { DynamicOpenEvent } from './DynamicRichText'

export { FeedCard } from './DynamicCard'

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

const EMPTY_EXPANDED: readonly string[] = []
const EMPTY_EXPANDED_SET: ReadonlySet<string> = new Set()
const DEFERRED_RAIL_ROW_STYLE: CSSProperties = {
  contentVisibility: 'auto',
  containIntrinsicSize: 'auto 40px',
}

/**
 * 关注头像。窄窗排在标题下横向滚动，宽窗在阅读列右侧竖排常驻：
 * 筛选是这一页的稳定工具，不该随正文一起滚走（#241）。
 */
const AuthorFilterButton = memo(function AuthorFilterButton({
  user,
  vertical,
  active,
  onToggle,
  onHoverShow,
  onHoverHide,
}: {
  user: Followed
  vertical: boolean
  active: boolean
  onToggle: (mid: number) => void
  onHoverShow: (user: Followed, el: HTMLElement) => void
  onHoverHide: () => void
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      title={active ? `取消只看 ${user.name}` : `只看 ${user.name} 的动态`}
      style={vertical ? DEFERRED_RAIL_ROW_STYLE : undefined}
      onClick={() => {
        onHoverHide()
        onToggle(user.mid)
      }}
      onPointerEnter={(event) => onHoverShow(user, event.currentTarget)}
      onPointerLeave={onHoverHide}
      onFocus={(event) => onHoverShow(user, event.currentTarget)}
      onBlur={onHoverHide}
      className={`t press shrink-0 rounded-[6px] ${
        vertical ? 'flex w-full items-center gap-2 px-2 py-1 text-left' : 'w-[64px] text-center'
      } ${active ? 'text-[var(--accent)]' : ''}`}
    >
      <span
        className={`relative inline-flex rounded-full ${
          active ? 'ring-2 ring-[var(--accent)] ring-offset-2 ring-offset-[var(--panel)]' : ''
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
        } ${active ? 'font-medium text-[var(--accent)]' : 'text-[var(--text-2)]'}`}
      >
        {user.name}
      </span>
    </button>
  )
})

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
  const mountedRef = useRef(true)
  const feedSeq = useRef(0)
  const followingSeq = useRef(0)
  const followingStarted = useRef(false)
  const prefetchPages = useRef(0)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const allTop = useRef(dynamicReturn?.allTop ?? 0)
  const filterTop = useRef<number | null>(null)
  const expandedBodies = returnPosition?.expandedBodies ?? EMPTY_EXPANDED
  const expandedBodySet = useMemo(
    () => (expandedBodies.length > 0 ? new Set(expandedBodies) : EMPTY_EXPANDED_SET),
    [expandedBodies],
  )
  const filterRef = useRef({ author, tab })
  filterRef.current = { author, tab }

  const changeFilter = useCallback((nextAuthor: number | null, nextTab: DynamicTab): void => {
    const current = filterRef.current
    if (current.author === nextAuthor && current.tab === nextTab) return
    if (current.author === null && current.tab === 'all') {
      allTop.current = scrollerRef.current?.scrollTop ?? 0
    }
    filterTop.current = nextAuthor === null && nextTab === 'all' ? allTop.current : 0
    setReturnPosition(undefined)
    setAuthor(nextAuthor)
    setTab(nextTab)
  }, [])

  const toggleAuthor = useCallback((mid: number): void => {
    const current = filterRef.current
    changeFilter(current.author === mid ? null : mid, current.tab)
  }, [changeFilter])

  useLayoutEffect(() => {
    if (filterTop.current === null) return
    scrollerRef.current?.scrollTo({ top: filterTop.current })
    filterTop.current = null
  }, [author, tab])

  const byTab = useMemo(
    () =>
      tab === 'all'
        ? items
        : items.filter(
            (item) =>
              item.kind === tab ||
              (tab === 'opus' && item.kind === 'article') ||
              (tab === 'inbox' && item.kind === 'video' && item.bvid),
          ),
    [items, tab],
  )
  const visible = useMemo(
    () => (author === null ? byTab : byTab.filter((item) => item.mid === author)),
    [byTab, author],
  )
  const followingByMid = useMemo(() => {
    if (!following?.length) return null
    const map = new Map<number, Followed>()
    for (const user of following) map.set(user.mid, user)
    return map
  }, [following])
  const pickedName = useMemo(() => {
    if (author === null) return null
    return (
      followingByMid?.get(author)?.name ??
      items.find((item) => item.mid === author)?.author ??
      `UID ${author}`
    )
  }, [author, followingByMid, items])
  const captureRef = useRef({ tab, author, visible })
  captureRef.current = { tab, author, visible }

  const load = useCallback(async (next: string | null, append: boolean): Promise<void> => {
    if (pending.current && append) return
    const ticket = ++feedSeq.current
    pending.current = true
    if (!append) prefetchPages.current = 0
    setLoading(true)
    setError(null)
    try {
      const page = await ipc.dynamicFeed(next)
      if (!mountedRef.current || feedSeq.current !== ticket) return
      loadedPages.current = append ? loadedPages.current + 1 : 1
      setPageCount(loadedPages.current)
      setItems((prev) => {
        if (!append) return page.items
        const seen = new Set<string>()
        for (const entry of prev) seen.add(entry.id)
        const appended = page.items.filter((item) => !seen.has(item.id))
        return appended.length > 0 ? [...prev, ...appended] : prev
      })
      if (!append) {
        allTop.current = 0
        scrollerRef.current?.scrollTo({ top: 0 })
      }
      setOffset(page.offset)
      setHasMore(page.has_more)
      setLoaded(true)
    } catch (cause) {
      if (!mountedRef.current || feedSeq.current !== ticket) return
      setError(toWireError(cause))
      setErrorAppend(append)
    } finally {
      if (feedSeq.current === ticket) {
        pending.current = false
        if (mountedRef.current) setLoading(false)
      }
    }
  }, [])

  useEffect(() => {
    mountedRef.current = true
    if (!pending.current && loadedPages.current === 0) void load(null, false)
    return () => {
      mountedRef.current = false
    }
  }, [load])

  /**
   * 关注列表：先用关注页已经建好的索引，没有再自己取第一页。
   * 两者都会限流，所以顺序是先白拿缓存、后发请求。
   */
  const loadFollowing = useCallback((): void => {
    const ticket = ++followingSeq.current
    const currentAccount = useAuthStore.getState().auth?.user?.mid ?? null
    const ready = cachedFollowing(currentAccount)
    if (ready) {
      setFollowing(ready)
      setFollowingFailed(false)
      return
    }
    setFollowingFailed(false)
    void ipc
      .following(1)
      .then(([users]) => {
        if (!mountedRef.current || followingSeq.current !== ticket) return
        setFollowing(users)
      })
      .catch(() => {
        if (!mountedRef.current || followingSeq.current !== ticket) return
        setFollowing([])
        setFollowingFailed(true)
      })
  }, [])

  useEffect(() => {
    if (!followingStarted.current) {
      followingStarted.current = true
      loadFollowing()
    }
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

  const capturePosition = useCallback((event: DynamicOpenEvent, index: number): DynamicReturn | undefined => {
    const scroller = scrollerRef.current
    const target = event.currentTarget
    const current = captureRef.current
    return scroller
      ? {
          tab: current.tab,
          author: current.author,
          itemIds: current.visible.map((entry) => entry.id),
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
  }, [])

  if (!loaded && loading) return <BiliLoader label="正在取动态…" />
  if (error && items.length === 0) {
    return (
      <PageError
        error={error}
        title={error.class === 'needs_login' ? '登录后查看动态' : '动态没取到'}
        loginDetail="关注的人的投稿、图文与转发需要登录后同步。"
        retry={() => void load(null, false)}
      />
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
            {following.map((user) => (
              <AuthorFilterButton
                key={user.mid}
                user={user}
                vertical={false}
                active={author === user.mid}
                onToggle={toggleAuthor}
                onHoverShow={authorHover.show}
                onHoverHide={authorHover.hide}
              />
            ))}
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
          <FeedCard
            key={item.id}
            item={item}
            expandedBodySet={expandedBodySet}
            index={index}
            onCapturePosition={capturePosition}
            deferLayout={index >= 4}
          />
        ))}
        {tab !== 'inbox' && visible.length === 0 && items.length > 0 && !loading && !hasMore && !error && pickedName === null ? (
          <div className="flex flex-col items-center gap-2.5 rounded-[6px] bg-[var(--panel)] px-4 py-10 text-center">
            <p className="text-[13px] text-[var(--text-3)]">这个分类还没有动态</p>
            <button
              type="button"
              onClick={() => changeFilter(null, 'all')}
              className="t press rounded-[6px] border border-[var(--line)] bg-[var(--panel)] px-3 py-1.5 text-[12.5px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
            >
              查看全部动态
            </button>
          </div>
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
            {following.map((user) => (
              <AuthorFilterButton
                key={user.mid}
                user={user}
                vertical={true}
                active={author === user.mid}
                onToggle={toggleAuthor}
                onHoverShow={authorHover.show}
                onHoverHide={authorHover.hide}
              />
            ))}
          </aside>
        ) : null}
      </div>
    </div>
  )
}
