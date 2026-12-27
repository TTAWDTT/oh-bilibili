import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useAppStore } from '../../app/appStore'
import { toastDone } from '../../app/notice'
import { reportActionError } from '../../shared/lib/actionError'
import type { Track, WireError } from '../../shared/lib/contract'
import type { HotSearchItem } from '../../shared/lib/ipc'
import { toWireError } from '../../shared/lib/errors'
import * as ipc from '../../shared/lib/ipc'
import { formatCount } from '../../shared/lib/format'
import { EmptyState } from '../../shared/ui/EmptyState'
import { PageError } from '../../shared/ui/PageError'
import { Icon } from '../../shared/ui/Icon'
import { Avatar } from '../../shared/ui/Avatar'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { LevelBadge } from '../../shared/ui/LevelBadge'
import { usePlayerStore } from '../player/playerStore'
import { useAuthStore } from '../auth/authStore'
import { ContentGrid } from '../tracks/ContentGrid'
import { PARTITIONS, PartitionFilter } from './PartitionFilter'
import { DURATION_OPTIONS, DurationFilter } from './DurationFilter'
import { useSearchHistory } from '../../shared/lib/searchHistory'
import { LocalSearchResults } from './LocalSearchResults'
import './search.css'

const ORDERS = [
  ['totalrank', '综合排序'], ['click', '最多播放'], ['pubdate', '最新发布'], ['danmaku', '最多弹幕'],
] as const
const SUGGESTIONS = ['晴天', '周深', '纯音乐', '夜空中最亮的星', '起风了']
const ORDER_LABEL_MAP = new Map<string, string>(ORDERS)
const DURATION_LABEL_MAP = new Map<number, string>(DURATION_OPTIONS.map(({ key, label }) => [key, label]))
const PARTITION_MAP = new Map(PARTITIONS.map((p) => [p.label, p]))
const FALLBACK_TRENDING: HotSearchItem[] = SUGGESTIONS.map((s) => ({
  keyword: s,
  label: s,
  icon: '',
  heat: 0,
}))

const SearchUserCard = memo(function SearchUserCard({
  user,
  loggedIn,
  followed,
  pending,
  onOpen,
  onFollow,
}: {
  user: ipc.UserHit
  loggedIn: boolean
  followed: boolean
  pending: boolean
  onOpen: (user: ipc.UserHit) => void
  onFollow: (user: ipc.UserHit) => void
}) {
  return (
    <div
      data-user-mid={user.mid}
      className="bili-card flex w-full items-center gap-1 rounded-[8px] border border-[var(--line)] bg-[var(--panel)] px-3 py-2.5 hover:border-[var(--accent)]"
    >
      <button
        type="button"
        data-focus-id={`search-user:${user.mid}`}
        onClick={() => onOpen(user)}
        className="bili-press flex min-w-0 flex-1 items-center gap-2.5 text-left"
      >
        <Avatar src={user.face} alt={user.name} size={40} />
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1">
            <span className="truncate text-[13px] text-[var(--text-1)]">{user.name}</span>
            {user.level > 0 ? <LevelBadge level={user.level} /> : null}
            {user.official != null ? (
              <span
                title={user.verify || (user.official === 1 ? '机构认证' : '个人认证')}
                className="flex h-[14px] w-[14px] shrink-0 items-center justify-center rounded-full text-[var(--status-on-fill)]"
                style={{ background: user.official === 1 ? 'var(--accent-fill)' : 'var(--warn)' }}
              >
                <Icon name="check" size={9} />
              </span>
            ) : null}
          </span>
          <span className="num mt-0.5 flex min-w-0 items-center gap-1.5 text-[11.5px] text-[var(--text-3)]">
            {user.live ? (
              <span className="shrink-0 rounded-[2px] bg-[var(--accent-soft)] px-1 text-[11px] leading-[15px] text-[var(--accent-strong)]">
                直播中
              </span>
            ) : null}
            <span className="truncate">
              {formatCount(user.fans)} 粉丝 · {formatCount(user.videos)} 投稿
            </span>
          </span>
          {user.sign ? (
            <span
              className="mt-0.5 block truncate text-[11px] text-[var(--text-3)]"
              title={user.sign}
            >
              {user.sign}
            </span>
          ) : null}
        </span>
      </button>
      {loggedIn ? (
        <button
          type="button"
          disabled={followed || pending}
          aria-busy={pending || undefined}
          onClick={() => onFollow(user)}
          className={[
            't press ml-1 h-6 shrink-0 rounded-[4px] px-2 text-[12px] disabled:opacity-60',
            followed
              ? 'border border-[var(--line)] text-[var(--text-3)]'
              : 'bg-[var(--accent-fill)] text-[var(--accent-on-fill)] hover:bg-[var(--accent-fill-hover)]',
          ].join(' ')}
        >
          {followed ? '已关注' : pending ? '关注中…' : '关注'}
        </button>
      ) : null}
    </div>
  )
})

type Status = 'loading' | 'ready' | 'error'

type SearchTab = 'all' | 'video' | 'user'
type SearchMemory = {
  key: string
  tracks: Track[]
  users: ipc.UserHit[]
  page: number
  ended: boolean
  usersPage: number
  usersEnded: boolean
  tab: SearchTab
  filtersOpen: boolean
  scrollTop: number
  lastRenderedIndex: number
}

/** 搜索结果按查询条件缓存：从视频页返回时不该重新搜一遍，也不该跳回顶部。 */
let searchMemory: SearchMemory | null = null

function searchKey(query: string, tab: SearchTab, partition: string, order: string, duration: number): string {
  return [query, tab, partition, order, duration].join('\u0000')
}

export function SearchPanel({ query, local = false, initialTab }: { query: string; local?: boolean; initialTab?: SearchTab }) {
  const partition = useAppStore((state) => state.currentPartition)
  const order = useAppStore((state) => state.currentOrder)
  const duration = useAppStore((state) => state.currentDuration)

  const trimmed = query.trim()
  const bootTab = initialTab ?? searchMemory?.tab ?? 'all'
  const bootKey = searchKey(trimmed, bootTab, partition, order, duration)
  const restoreRef = useRef<SearchMemory | null | undefined>(undefined)
  if (restoreRef.current === undefined) {
    restoreRef.current =
      !local && searchMemory?.key === bootKey ? searchMemory : null
  }
  const restored = restoreRef.current
  const videosRestored = restored !== null && restored.page > 0
  const [paging, setPaging] = useState({
    key: videosRestored ? restored.key : '',
    page: videosRestored ? restored.page : 1,
  })
  const [tracks, setTracks] = useState<Track[]>(videosRestored ? restored.tracks : [])
  const [users, setUsers] = useState<ipc.UserHit[]>(restored?.users ?? [])
  const [usersScope, setUsersScope] = useState(
    restored?.users.length ? trimmed : '',
  )
  const [usersPage, setUsersPage] = useState(restored?.usersPage ?? 1)
  const [usersEnded, setUsersEnded] = useState(restored?.usersEnded ?? false)
  const [usersLoading, setUsersLoading] = useState(false)
  const [usersMoreError, setUsersMoreError] = useState(false)
  const [usersError, setUsersError] = useState<WireError | null>(null)
  const [requestStatus, setRequestStatus] = useState<Status>(videosRestored ? 'ready' : 'loading')
  const loadedPage = useRef(videosRestored ? restored.page : 0)
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState(false)
  /** 这一批 UP 主里已经点过关注的人。只单向关注，不提供取关，避免误触。 */
  const [followedMids, setFollowedMids] = useState<ReadonlySet<number>>(new Set())
  const accountKey = useAuthStore((state) => state.auth?.user?.mid ?? 0)
  const loggedIn = useAuthStore((state) => state.auth?.logged_in ?? false)
  /** 结果已经翻到头。ref 不能触发渲染，底部要据此换掉「继续下滑查看更多」。 */
  const [ended, setEnded] = useState(restored?.ended ?? false)
  const sentinel = useRef<HTMLDivElement | null>(null)
  const [nonce, setNonce] = useState(0)
  const [usersNonce, setUsersNonce] = useState(0)
  /** B 站搜索页的结果分类。默认综合，视频与 UP 主分开看。 */
  const [onlineTab, setTab] = useState<SearchTab>(initialTab ?? restored?.tab ?? 'all')
  const tab = local ? 'local' : onlineTab
  const key = searchKey(trimmed, onlineTab, partition, order, duration)
  const keyRef = useRef(key)
  keyRef.current = key
  const ownsResults = paging.key === key
  const page = ownsResults ? paging.page : 1
  const status = ownsResults ? requestStatus : 'loading'
  const needVideos = !local && trimmed.length > 0 && onlineTab !== 'user'
  const [filtersOpen, setFiltersOpen] = useState(restored?.filtersOpen ?? false)
  const filterToggle = useRef<HTMLButtonElement>(null)
  const activeFilters = useMemo(() => {
    const out: string[] = []
    if (partition !== '全部') out.push(partition)
    if (order !== 'totalrank') {
      const label = ORDER_LABEL_MAP.get(order)
      if (label) out.push(label)
    }
    if (duration !== 0) {
      const label = DURATION_LABEL_MAP.get(duration)
      if (label) out.push(label)
    }
    return out
  }, [partition, order, duration])
  const navigate = useAppStore((state) => state.navigate)
  const history = useSearchHistory((s) => s.items)
  /** 热搜榜。取不到就退回内置建议，给空结果提供可点的替代词。 */
  const [hotWords, setHotWords] = useState<HotSearchItem[]>([])
  useEffect(() => {
    if (local) return
    let cancelled = false
    void ipc
      .hotSearch()
      .then((list) => {
        if (!cancelled) setHotWords(list)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [local])
  const trending = hotWords.length > 0 ? hotWords : FALLBACK_TRENDING
  const selectedPartition = PARTITION_MAP.get(partition) ?? PARTITIONS[0]!
  const suggestedWords = useMemo(() => {
    // 历史和热搜会撞词，去重后再截：一排「试试」里出现两次同一个词很像 bug。
    const seen = new Set<string>()
    const out: HotSearchItem[] = []
    for (const w of history) {
      if (w === trimmed || seen.has(w)) continue
      seen.add(w)
      out.push({ keyword: w, label: w, icon: '', heat: 0 })
      if (out.length === 5) return out
    }
    for (const item of trending) {
      if (item.keyword === trimmed || seen.has(item.keyword)) continue
      seen.add(item.keyword)
      out.push(item)
      if (out.length === 5) return out
    }
    return out
  }, [history, trending, trimmed])
  const topUsers = useMemo(() => users.slice(0, 2), [users])
  const pushHistory = useSearchHistory((s) => s.push)
  const setHeroQuery = useAppStore((state) => state.setHeroQuery)
  const focusSearch = useAppStore((state) => state.focusSearch)
  const setSearchFilters = useAppStore((state) => state.setSearchFilters)
  const goBack = useAppStore((state) => state.goBack)
  const retryVideos = useCallback(() => setNonce((current) => current + 1), [])
  const retryUsers = useCallback(() => setUsersNonce((current) => current + 1), [])
  const [error, setError] = useState<WireError | null>(null)
  const seq = useRef(0)
  const usersSeq = useRef(0)
  const followedSeq = useRef(0)
  const followingPending = useRef(new Set<number>())
  const [pendingFollowMids, setPendingFollowMids] = useState<ReadonlySet<number>>(() => new Set())
  const activeKey = usePlayerStore((state) => state.snapshot?.track?.key ?? null)
  const playing = usePlayerStore((state) => state.snapshot?.phase === 'playing')
  const userScope = trimmed
  const usersReady = usersScope === userScope
  const loadFollowed = useCallback((list: ipc.UserHit[]): void => {
    if (list.length === 0) return
    const ticket = followedSeq.current
    void ipc
      .relationFollowedMany(list.map((u) => u.mid))
      .then((rows) => {
        if (followedSeq.current !== ticket) return
        setFollowedMids((prev) => {
          let next: Set<number> | null = null
          for (const [mid, on] of rows) {
            if (!on || prev.has(mid)) continue
            if (next === null) next = new Set(prev)
            next.add(mid)
          }
          return next ?? prev
        })
      })
      .catch(() => {})
  }, [])

  const usersRef = useRef(users)
  usersRef.current = users

  useEffect(() => {
    followedSeq.current += 1
    followingPending.current.clear()
    setPendingFollowMids((prev) => (prev.size === 0 ? prev : new Set()))
    setFollowedMids((prev) => (prev.size === 0 ? prev : new Set()))
    if (loggedIn && usersRef.current.length > 0) {
      loadFollowed(usersRef.current)
    }
    return () => {
      followedSeq.current += 1
    }
  }, [accountKey, loggedIn, loadFollowed])

  useLayoutEffect(() => {
    const el = scrollerRef.current
    if (!el || local) return
    if (restored) el.scrollTop = restored.scrollTop
    return () => {
      if (!searchMemory || searchMemory.key !== keyRef.current) return
      searchMemory.scrollTop = el.scrollTop
      searchMemory.lastRenderedIndex = Number(el.querySelector<HTMLElement>('[data-shown]')?.dataset.shown ?? 1) - 1
    }
  }, [restored, local])

  // 只把属于当前查询的结果写进缓存，避免新关键词挂上旧结果；UP 主标签下也保留已读 UP 主与当前页签。
  useEffect(() => {
    if (trimmed.length === 0) {
      searchMemory = null
      return
    }
    if (local) return
    const videosReady = status === 'ready'
    if (!videosReady && !(onlineTab === 'user' && usersReady)) return
    const currentTracks = videosReady ? tracks : []
    const currentPage = videosReady ? loadedPage.current : 0
    const currentEnded = videosReady ? ended : false
    const currentUsers = usersReady ? users : []
    const currentUsersPage = usersReady ? usersPage : 1
    const currentUsersEnded = usersReady ? usersEnded : false
    if (!searchMemory || searchMemory.key !== key) {
      searchMemory = {
        key,
        tracks: currentTracks,
        users: currentUsers,
        page: currentPage,
        ended: currentEnded,
        usersPage: currentUsersPage,
        usersEnded: currentUsersEnded,
        tab: onlineTab,
        filtersOpen,
        scrollTop: 0,
        lastRenderedIndex: 0,
      }
    } else {
      searchMemory.tracks = currentTracks
      searchMemory.users = currentUsers
      searchMemory.page = currentPage
      searchMemory.ended = currentEnded
      searchMemory.usersPage = currentUsersPage
      searchMemory.usersEnded = currentUsersEnded
      searchMemory.tab = onlineTab
      searchMemory.filtersOpen = filtersOpen
    }
  }, [trimmed, key, status, local, onlineTab, tracks, users, usersReady, usersPage, usersEnded, ended, filtersOpen])

  // UP 主结果只按关键词重置；分区、视频翻页、排序和时长筛选不动它。
  useEffect(() => {
    if (local) return
    if (usersScope === userScope && users.length > 0) return
    const ticket = ++usersSeq.current
    setUsersScope('')
    setUsers((prev) => (prev.length === 0 ? prev : []))
    setUsersPage(1)
    setUsersEnded(false)
    setUsersLoading(false)
    setUsersMoreError(false)
    setUsersError(null)
    if (trimmed.length === 0) return
    void ipc
      .searchUsers(trimmed, 1)
      .then((list) => {
        if (usersSeq.current !== ticket) return
        setUsers(list)
        setUsersScope(userScope)
        setUsersPage(1)
        setUsersEnded(list.length === 0)
        setUsersError(null)
        loadFollowed(list)
      })
      .catch((cause: unknown) => {
        if (usersSeq.current !== ticket) return
        setUsers([])
        setUsersScope(userScope)
        setUsersPage(1)
        setUsersEnded(false)
        setUsersError(toWireError(cause))
      })
    return () => {
      usersSeq.current += 1
      setUsersLoading(false)
    }
  }, [userScope, usersNonce, loadFollowed, local])

  useEffect(() => {
    if (!needVideos) {
      setLoadingMore(false)
      return
    }
    if (ownsResults && loadedPage.current === page) return
    const ticket = ++seq.current
    if (page === 1) {
      setPaging({ key, page })
      setRequestStatus('loading')
      setTracks((prev) => (prev.length === 0 ? prev : []))
      setError(null)
      loadedPage.current = 0
      setLoadingMore(false)
      setMoreError(false)
      setEnded(false)
      scrollerRef.current?.scrollTo({ top: 0 })
    } else {
      setLoadingMore(true)
      setMoreError(false)
    }
    const tid = (PARTITION_MAP.get(partition) ?? PARTITIONS[0]!).tid
    void ipc
      .searchPage(
        trimmed,
        page,
        order,
        tid ? [tid] : [],
        duration === 0 ? undefined : duration,
      )
      .then((next) => {
        if (seq.current !== ticket) return
        if (page === 1) pushHistory(trimmed)
        loadedPage.current = next.page
        setEnded(!next.has_more)
        setTracks((prev) => {
          if (page === 1) return next.tracks
          const seen = new Set(prev.map((track) => track.key))
          const added = next.tracks.filter((track) => !seen.has(track.key))
          return added.length === 0 ? prev : [...prev, ...added]
        })
        setRequestStatus('ready')
        setLoadingMore(false)
        setMoreError(false)
      })
      .catch((cause: unknown) => {
        if (seq.current !== ticket) return
        setLoadingMore(false)
        if (page === 1) {
          setError(toWireError(cause))
          setRequestStatus('error')
        } else {
          // 翻页失败就停在已取到的地方，别把整页结果换成错误页。
          // 但也不能当成「到底」：搜索碰上限流时只是这一分钟没取到，
          // 留个重试入口，用户点了再要同一页，别把整条结果链掐断。
          setMoreError(true)
        }
      })
    return () => {
      seq.current += 1
    }
  }, [trimmed, key, page, nonce, order, partition, duration, needVideos])

  useEffect(() => {
    const marker = sentinel.current
    if (!marker || tab === 'user' || status !== 'ready' || loadingMore || moreError || ended) return
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry?.isIntersecting) return
      observer.disconnect()
      setLoadingMore(true)
      setPaging({ key, page: page + 1 })
    }, { root: scrollerRef.current, rootMargin: '350px 0px' })
    observer.observe(marker)
    return () => observer.disconnect()
  }, [tab, key, page, status, loadingMore, moreError, ended, tracks])

  const loadMoreUsers = (): void => {
    if (!usersReady || usersLoading || usersEnded) return
    const ticket = ++usersSeq.current
    const nextPage = usersPage + 1
    setUsersLoading(true)
    setUsersMoreError(false)
    void ipc
      .searchUsers(trimmed, nextPage)
      .then((list) => {
        if (usersSeq.current !== ticket) return
        setUsers((prev) => {
          const seen = new Set(prev.map((user) => user.mid))
          const added: ipc.UserHit[] = []
          for (const user of list) {
            if (seen.has(user.mid)) continue
            seen.add(user.mid)
            added.push(user)
          }
          return added.length === 0 ? prev : [...prev, ...added]
        })
        setUsersPage(nextPage)
        setUsersEnded(list.length === 0)
        setUsersLoading(false)
        loadFollowed(list)
      })
      .catch(() => {
        if (usersSeq.current !== ticket) return
        setUsersLoading(false)
        setUsersMoreError(true)
      })
  }

  const selectTab = (value: SearchTab | 'local'): void => {
    if (value !== 'local') setTab(value)
    if (local !== (value === 'local')) {
      setHeroQuery(query, value === 'local', value === 'local' ? undefined : value)
    }
    scrollerRef.current?.scrollTo({ top: 0 })
  }

  const changeVideoFilters = (update: Parameters<typeof setSearchFilters>[0]): void => {
    setSearchFilters(update)
    scrollerRef.current?.scrollTo({ top: 0 })
  }

  const openUser = useCallback((user: ipc.UserHit): void => {
    navigate({ kind: 'author', name: user.name, mid: user.mid }, undefined, `search-user:${user.mid}`)
  }, [navigate])

  const followUser = useCallback((user: ipc.UserHit): void => {
    if (followingPending.current.has(user.mid)) return
    const ticket = followedSeq.current
    followingPending.current.add(user.mid)
    setPendingFollowMids(new Set(followingPending.current))
    void ipc
      .followSet(user.mid, true)
      .then(() => {
        if (followedSeq.current !== ticket) return
        setFollowedMids((prev) => (prev.has(user.mid) ? prev : new Set(prev).add(user.mid)))
        toastDone('已关注', user.name)
      })
      .catch((cause) => {
        if (followedSeq.current !== ticket) return
        reportActionError('关注', cause)
      })
      .finally(() => {
        if (followedSeq.current === ticket) {
          followingPending.current.delete(user.mid)
          setPendingFollowMids(new Set(followingPending.current))
        }
      })
  }, [])

  return (
    <div
      ref={scrollerRef}
      id="scroll-main"
      data-search-results
      className="search-results-page min-h-0 flex-1 overflow-y-auto"
    >
      <div className="search-results-bar">
        {(trimmed || local) && (
          <nav aria-label="搜索结果分类" className="search-results-tabs">
            {([
              ['all', '综合'],
              ['video', '视频'],
              ['user', 'UP 主'],
              ['local', '本地资料'],
            ] as const).map(([value, label]) => (
              <button
                key={value}
                type="button"
                aria-current={tab === value ? 'page' : undefined}
                onClick={() => selectTab(value)}
              >
                {label}
              </button>
            ))}
          </nav>
        )}
        {trimmed && <p className="search-committed-query truncate" title={trimmed}>「{trimmed}」的搜索结果</p>}
        {trimmed && !local && tab !== 'user' && (
          <button
            ref={filterToggle}
            className="search-filter-toggle"
            type="button"
            aria-controls="search-video-filters"
            aria-expanded={filtersOpen}
            onClick={() => {
              setFiltersOpen(!filtersOpen)
              scrollerRef.current?.scrollTo({ top: 0 })
            }}
          >
            <Icon name="audioSliders" size={16} />
            筛选
            <Icon name="chevronRight" size={13} className={filtersOpen ? '-rotate-90' : 'rotate-90'} />
          </button>
        )}
      </div>
      {trimmed.length === 0 ? (
        <div className="flex min-h-[320px] flex-col items-center justify-center gap-1">
          <EmptyState
            icon="search"
            mascot="peek"
            title={local ? '在顶部搜索栏输入关键词，搜索本地资料' : '在顶部搜索栏输入关键词'}
            detail={local ? '可搜索历史记录、下载、收藏、稍后再看和视频笔记。' : '支持搜视频、UP 主，或按 ⌘K / Ctrl+K 快速聚焦搜索栏。'}
            action={{ label: '去搜索', onClick: focusSearch }}
          />
          {!local && suggestedWords.length > 0 ? (
            <div className="-mt-8 flex flex-wrap items-center justify-center gap-1.5">
              <span className="text-[12px] text-[var(--text-3)]">试试：</span>
              {suggestedWords.map((item) => (
                <button
                  key={item.keyword}
                  type="button"
                  onClick={() => setHeroQuery(item.keyword)}
                  className="rounded-[3px] bg-[var(--panel-raised)] px-2 py-1 text-[12.5px] text-[var(--text-2)] hover:text-[var(--accent)]"
                >
                  {item.label}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : local ? (
        <LocalSearchResults key={accountKey} query={trimmed} />
      ) : (
          <section>
            {tab === 'user' && usersReady && users.length > 0 ? (
              <div className="mb-4 grid grid-cols-1 gap-2 md:grid-cols-2 xl:grid-cols-3">
                {users.map((user) => (
                  <SearchUserCard
                    key={user.mid}
                    user={user}
                    loggedIn={loggedIn}
                    followed={followedMids.has(user.mid)}
                    pending={pendingFollowMids.has(user.mid)}
                    onOpen={openUser}
                    onFollow={followUser}
                  />
                ))}
              </div>
            ) : null}
            {tab === 'user' && !usersReady ? (
              <BiliLoader label="正在找 UP 主…" />
            ) : null}
            {tab === 'user' && usersReady && usersError ? (
              <div className="flex min-h-[320px] items-center justify-center">
                <PageError
                  title="UP 主没取到"
                  error={usersError}
                  retry={retryUsers}
                />
              </div>
            ) : null}
            {tab === 'user' && usersReady && !usersError && users.length === 0 ? (
              <div className="flex min-h-[320px] flex-col items-center justify-center gap-1">
                <EmptyState
                  mascot="missYou"
                  icon="search"
                  title="没有找到相关 UP 主"
                  detail={`试试查看「${trimmed}」的相关视频，或换个关键词。`}
                  action={{ label: '查看相关视频', onClick: () => selectTab('video') }}
                />
                {suggestedWords.length > 0 ? (
                  <div className="-mt-8 flex flex-wrap items-center justify-center gap-1.5">
                    <span className="text-[12px] text-[var(--text-3)]">试试：</span>
                    {suggestedWords.map((item) => (
                      <button
                        key={item.keyword}
                        type="button"
                        onClick={() => setHeroQuery(item.keyword)}
                        className="rounded-[3px] bg-[var(--panel-raised)] px-2 py-1 text-[12.5px] text-[var(--text-2)] hover:text-[var(--accent)]"
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
            {tab === 'user' && usersReady && !usersError && users.length > 0 && !usersEnded ? (
              <div className="mt-4 flex flex-col items-center gap-2">
                {usersMoreError ? (
                  <button
                    type="button"
                    onClick={loadMoreUsers}
                    className="t press text-[13px] text-[var(--accent)] hover:underline"
                  >
                    没加载出来，重试这一页
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={usersLoading}
                      onClick={loadMoreUsers}
                      className="t press h-8 rounded-[4px] border border-[var(--line)] bg-[var(--panel)] px-4 text-[13px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50"
                    >
                      更多 UP 主
                    </button>
                    {usersLoading ? <BiliLoader compact label="正在加载更多…" /> : null}
                  </>
                )}
              </div>
            ) : null}
            {tab === 'user' ? null : (
            <div>
            <div className="search-tools">
              <div
                id="search-video-filters"
                className="search-video-filters"
                data-expanded={filtersOpen}
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && filtersOpen) {
                    event.stopPropagation()
                    setFiltersOpen(false)
                    filterToggle.current?.focus()
                  }
                }}
              >
                <div role="group" aria-label="视频排序" className="search-sort-row search-filter-row">
                  <div>
                    {ORDERS.map(([value, label]) => (
                      <button key={value} type="button" aria-pressed={order === value}
                        onClick={() => changeVideoFilters({ currentOrder: value })}>
                        {label}
                      </button>
                    ))}
                  </div>
                </div>
                {filtersOpen && (
                  <>
                    <DurationFilter active={duration} onChange={(key) => changeVideoFilters({ currentDuration: key })} />
                    <PartitionFilter active={partition} onChange={(label) => changeVideoFilters({ currentPartition: label })} />
                  </>
                )}
              </div>
              <div className="search-video-heading">
                {status === 'ready' && tracks.length > 0 ? (
                  <span className="num text-[12px] text-[var(--text-3)]">已加载 {formatCount(tracks.length)} 个</span>
                ) : null}
                {tab === 'all' && status === 'ready' && usersReady && users.length > 0 ? (
                  <div className="flex min-w-0 max-w-full items-center gap-2">
                    {topUsers.map((user) => (
                      <button
                        key={user.mid}
                        type="button"
                        data-user-mid={user.mid}
                        data-focus-id={`search-user:${user.mid}`}
                        aria-label={`查看 UP 主 ${user.name}`}
                        onClick={() => openUser(user)}
                        className="t press flex min-w-0 max-w-32 items-center gap-1.5 rounded-full bg-[var(--ga0)] py-1 pl-1 pr-2 text-[12px] text-[var(--text-2)] hover:text-[var(--accent-strong)]"
                      >
                        <Avatar src={user.face} alt="" size={22} />
                        <span className="truncate">{user.name}</span>
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={() => selectTab('user')}
                      className="t press flex shrink-0 items-center gap-0.5 rounded px-1 py-1 text-[12px] text-[var(--text-3)] hover:text-[var(--accent-strong)]"
                    >
                      相关 UP 主 <Icon name="chevronRight" size={14} />
                    </button>
                  </div>
                ) : null}
              </div>
              {activeFilters.length > 0 && (
                <div className="search-filter-summary">
                  <span>{activeFilters.join(' · ')}</span>
                  <button type="button" onClick={() => {
                    changeVideoFilters({ currentPartition: '全部', currentOrder: 'totalrank', currentDuration: 0 })
                    filterToggle.current?.focus()
                  }}>
                    清除筛选
                  </button>
                </div>
              )}
            </div>

            {status === 'loading' ? <BiliLoader label="正在 B 站里翻…" /> : null}

            {status === 'error' && error ? (
              <div className="flex min-h-[320px] items-center justify-center">
                <PageError
                  title="搜索结果没取到"
                  error={error}
                  retry={retryVideos}
                />
              </div>
            ) : null}

            {status === 'ready' && ended && tracks.length === 0 ? (
              <div className="flex min-h-[320px] flex-col items-center justify-center gap-1">
                <EmptyState
                  mascot="missYou"
                  icon="search"
                  title={
                    selectedPartition.tid && duration !== 0
                      ? `「${trimmed}」在当前筛选下没有结果`
                      : selectedPartition.tid
                        ? `「${trimmed}」在这个分区没有结果`
                        : duration !== 0
                          ? `「${trimmed}」在这个时长范围没有结果`
                          : `没有找到「${trimmed}」`
                  }
                  detail={
                    selectedPartition.tid && duration !== 0
                      ? '当前同时启用了分区与时长筛选，试试清除筛选查看更多结果。'
                      : selectedPartition.tid
                        ? `这个词在${selectedPartition.label}区搜不到，试试去掉分区限制。`
                        : duration !== 0
                          ? '当前按时长筛选，试试清除筛选查看更多视频。'
                          : '换一个关键词，或者换个说法试试。'
                  }
                  action={
                    selectedPartition.tid && duration !== 0
                      ? { label: '清除筛选', onClick: () => { changeVideoFilters({ currentPartition: '全部', currentDuration: 0 }) } }
                      : selectedPartition.tid
                        ? { label: '全站搜这个词', onClick: () => { changeVideoFilters({ currentPartition: '全部' }) } }
                        : duration !== 0
                          ? { label: '清除筛选', onClick: () => { changeVideoFilters({ currentDuration: 0 }) } }
                          : { label: '返回', onClick: goBack }
                  }
                />

                {/* 给几条可点的替代词：优先用搜过的历史，其次用内置建议 */}
                {suggestedWords.length > 0 ? (
                  <div className="-mt-8 flex flex-wrap items-center justify-center gap-1.5">
                    <span className="text-[12px] text-[var(--text-3)]">试试：</span>
                    {suggestedWords.map((item) => (
                      <button
                        key={item.keyword}
                        type="button"
                        onClick={() => setHeroQuery(item.keyword)}
                        className="rounded-[3px] bg-[var(--panel-raised)] px-2 py-1 text-[12.5px] text-[var(--text-2)] hover:text-[var(--accent)]"
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}

            {status === 'ready' && tracks.length > 0 ? (
              <ContentGrid
                tracks={tracks}
                activeKey={activeKey}
                playing={playing}
                highlight={trimmed}
                initialIndex={restored?.key === key ? restored.lastRenderedIndex : 0}
              />
            ) : null}

            {status === 'ready' && (!ended || tracks.length > 0) ? (
              <div ref={sentinel} className="mt-6 flex items-center justify-center gap-2 text-[13px] text-[var(--text-3)]">
                {loadingMore || (tracks.length === 0 && !moreError) ? (
                  <BiliLoader compact label="正在加载更多…" />
                ) : moreError ? (
                  <button
                    type="button"
                    onClick={() => {
                      setMoreError(false)
                      setLoadingMore(true)
                      setNonce((current) => current + 1)
                    }}
                    className="t press text-[var(--accent)] hover:underline"
                  >
                    没加载出来，重试这一页
                  </button>
                ) : ended ? (
                  <span className="text-[var(--text-3)]">到底了</span>
                ) : (
                  <span className="text-[var(--text-3)]">已加载 {tracks.length} 个 · 继续下滑查看更多</span>
                )}
              </div>
            ) : null}
            </div>
            )}
          </section>
        )}
    </div>
  )
}
