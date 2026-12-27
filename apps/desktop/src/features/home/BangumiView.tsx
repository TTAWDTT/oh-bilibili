import { CoverSkeleton } from '../../shared/ui/CoverSkeleton'
import type { WireError } from '../../shared/lib/contract'
import { PageError } from '../../shared/ui/PageError'
import { PageTitle } from '../../shared/ui/PageTitle'
import { Cover } from '../../shared/ui/Cover'
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { useAppStore } from '../../app/appStore'
import { toastFailure } from '../../app/notice'
import { useAuthStore } from '../auth/authStore'
import * as ipc from '../../shared/lib/ipc'
import { toWireError } from '../../shared/lib/errors'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { EmptyState } from '../../shared/ui/EmptyState'
import { Icon } from '../../shared/ui/Icon'
import { BangumiTimeline } from './BangumiTimeline'
import '../tracks/cover-shimmer.css'
import './browse-layout.css'

const TABS = [
  { type: 1, label: '番剧', url: 'https://www.bilibili.com/anime/' },
  { type: 2, label: '电影', url: 'https://www.bilibili.com/movie/' },
  { type: 3, label: '纪录片', url: 'https://www.bilibili.com/documentary/' },
  { type: 4, label: '国创', url: 'https://www.bilibili.com/guochuang/' },
  { type: 5, label: '电视剧', url: 'https://www.bilibili.com/tv/' },
] as const

type BangumiMode = 'public' | 'mine'

export function BangumiView() {
  const [mode, setMode] = useState<BangumiMode>('public')
  const [openedMine, setOpenedMine] = useState(false)
  const pageRef = useRef<HTMLDivElement>(null)
  const publicTab = useRef<HTMLButtonElement>(null)
  const mineTab = useRef<HTMLButtonElement>(null)
  const publicTop = useRef(0)
  const mineTop = useRef(0)

  const selectMode = (next: BangumiMode): void => {
    if (next !== mode) {
      const position = mode === 'mine' ? mineTop : publicTop
      position.current = pageRef.current?.querySelector('#scroll-main')?.scrollTop ?? 0
      if (next === 'mine') setOpenedMine(true)
      setMode(next)
    }
    const tab = next === 'mine' ? mineTab : publicTab
    tab.current?.focus({ preventScroll: true })
  }

  return (
    <div ref={pageRef} className="browse-page flex min-h-0 flex-1 flex-col">
      <nav aria-label="番剧浏览" className="browse-bar browse-tabs">
        <button ref={publicTab} type="button" aria-pressed={mode === 'public'} onClick={() => selectMode('public')}>公共番剧</button>
        <button ref={mineTab} type="button" aria-pressed={mode === 'mine'} onClick={() => selectMode('mine')}>我的追番</button>
      </nav>
      <BangumiPane mode="public" active={mode === 'public'} scrollTop={publicTop} onSelectMode={selectMode} />
      {openedMine && <BangumiPane mode="mine" active={mode === 'mine'} scrollTop={mineTop} onSelectMode={selectMode} />}
    </div>
  )
}

function BangumiPane({ mode, active, scrollTop, onSelectMode }: {
  mode: BangumiMode
  active: boolean
  scrollTop: RefObject<number>
  onSelectMode: (mode: BangumiMode) => void
}) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const [seasonType, setSeasonType] = useState(1)
  const [nonce, setNonce] = useState(0)
  const [items, setItems] = useState<ipc.Bangumi[] | null>(null)
  const [error, setError] = useState<WireError | null>(null)
  const [total, setTotal] = useState<number | null>(null)
  const [page, setPage] = useState(0)
  const [exhausted, setExhausted] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const loadMoreRef = useRef<() => void>(() => {})
  const auth = useAuthStore((state) => mode === 'mine' ? state.auth : null)
  const account = auth?.logged_in ? auth.user?.mid ?? 0 : null
  const setAuthOpen = useAppStore((state) => state.setAuthOpen)
  const activeTab = TABS.find((tab) => tab.type === seasonType) ?? TABS[0]

  useEffect(() => {
    let cancelled = false
    setItems(null)
    setError(null)
    setTotal(null)
    setPage(0)
    setExhausted(false)
    setLoadingMore(false)
    loadMoreRef.current = () => {}
    scrollTop.current = 0
    scrollRef.current?.scrollTo({ top: 0 })

    if (mode === 'mine') {
      if (account === null) return
      let pending = false
      let done = false
      let nextPage = 1
      let followed: ipc.Bangumi[] = []
      let count = 0
      const load = async () => {
        if (pending || cancelled || done || (nextPage > 1 && followed.length >= count)) return
        pending = true
        setError(null)
        setLoadingMore(nextPage > 1)
        try {
          const [list, total] = await ipc.followedBangumi(nextPage)
          if (cancelled) return
          const before = followed.length
          const seen = new Set(followed.map((item) => item.season_id))
          followed = [...followed, ...list.filter((item) => {
            if (seen.has(item.season_id)) return false
            seen.add(item.season_id)
            return true
          })]
          count = total
          if (list.length === 0 || followed.length === before || followed.length >= total) {
            done = true
            setExhausted(true)
          }
          setItems(followed)
          setTotal(total)
          setPage(nextPage)
          nextPage += 1
        } catch (cause) {
          if (!cancelled) setError(toWireError(cause))
        } finally {
          if (!cancelled) {
            pending = false
            setLoadingMore(false)
          }
        }
      }
      loadMoreRef.current = () => void load()
      void load()
    } else {
      void ipc
        .bangumiRank(42, seasonType)
        .then((list) => {
          if (!cancelled) setItems(list)
        })
        .catch((cause) => {
          if (!cancelled) setError(toWireError(cause))
        })
    }
    return () => {
      cancelled = true
    }
  }, [mode, seasonType, nonce, account, scrollTop])

  const hasMore = mode === 'mine' && !exhausted && page > 0 && items !== null && total !== null && items.length < total

  const ready = items !== null
  useLayoutEffect(() => {
    if (active && ready && scrollRef.current) scrollRef.current.scrollTop = scrollTop.current
  }, [active, ready, scrollTop])

  const onScroll = () => {
    const box = scrollRef.current
    if (active && hasMore && !error && box && box.scrollHeight - box.scrollTop - box.clientHeight < 600) {
      loadMoreRef.current()
    }
  }

  return (
    <div ref={scrollRef} id={active ? 'scroll-main' : undefined} hidden={!active} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto pb-10">
      {mode === 'public' ? (
        <div className="mb-4 bg-[var(--panel)] pt-4">
          <div className="browse-inner">
            <div className="mb-3 flex items-center justify-between gap-3">
              <PageTitle flush>番剧</PageTitle>
              <button
                type="button"
                onClick={() => void ipc.openExternal(activeTab.url).catch((cause: unknown) => toastFailure('打开浏览器', cause))}
                className="t press flex shrink-0 items-center gap-1 text-[12px] text-[var(--text-3)] hover:text-[var(--accent)]"
              >
                <Icon name="info" size={12} />
                在浏览器里看
              </button>
            </div>
            <nav aria-label="番剧分类" className="no-scrollbar flex items-center gap-5 overflow-x-auto">
              {TABS.map((tab) => (
                <button
                  key={tab.type}
                  type="button"
                  aria-pressed={seasonType === tab.type}
                  onClick={() => setSeasonType(tab.type)}
                  className={`t shrink-0 whitespace-nowrap border-b-2 pb-2 text-[14px] ${
                    seasonType === tab.type
                      ? 'border-[var(--accent)] text-[var(--accent)]'
                      : 'border-transparent text-[var(--text-2)] hover:text-[var(--accent)]'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </nav>
          </div>
        </div>
      ) : (
        <div className="browse-inner pt-4 pb-2">
          <PageTitle extra={total !== null ? `共 ${total} 部` : undefined}>我的追番</PageTitle>
        </div>
      )}
      {mode === 'mine' && !auth ? (
        <BiliLoader label="正在确认登录状态…" />
      ) : mode === 'mine' && auth?.logged_in !== true ? (
        <EmptyState icon="biliTv" mascot="peek" title="登录后查看追番" action={{ label: '登录', onClick: () => setAuthOpen(true) }} />
      ) : items === null ? (
        error ? (
          <PageError title={mode === 'mine' ? '追番没取到' : '榜单没取到'} error={error} retry={() => setNonce((n) => n + 1)} />
        ) : (
          <div role="status" aria-label={mode === 'mine' ? '正在取追番' : '正在取榜单'}
            className="browse-inner cover-skeleton-shimmer grid grid-cols-3 gap-x-3 gap-y-6 sm:grid-cols-4 lg:grid-cols-6 xl:grid-cols-7">
            {Array.from({ length: 7 }, (_, i) => <CoverSkeleton key={i} aspect="poster" />)}
          </div>
        )
      ) : items.length === 0 ? (
        mode === 'mine' ? (
          <EmptyState icon="biliTv" mascot="peek" title="还没有追番" action={{ label: '去番剧', onClick: () => onSelectMode('public') }} />
        ) : (
          <EmptyState icon="biliTv" mascot="peek" title="榜单暂时是空的" action={{ label: '重试', onClick: () => setNonce((n) => n + 1) }} />
        )
      ) : (
        <>
          {mode === 'public' && seasonType === 1 ? (
            <div className="browse-inner">
              <BangumiTimeline />
            </div>
          ) : null}
          <div className="browse-inner grid grid-cols-3 gap-x-3 gap-y-6 sm:grid-cols-4 lg:grid-cols-6 xl:grid-cols-7">
            {items.map((item) => (
              <button
                key={item.season_id}
                type="button"
                onClick={() => void ipc.openExternal(item.url).catch((cause: unknown) => toastFailure('打开浏览器', cause))}
                title={item.title}
                className="group min-w-0 text-left"
              >
                <span className="cover-shimmer relative block overflow-hidden rounded-[6px]" style={{ aspectRatio: '3 / 4' }}>
                  <Cover cover={item.cover} title={item.title} className="h-full w-full transition-transform duration-[220ms] group-hover:scale-[1.03]" />
                  {item.rank > 0 ? (
                    <span
                      className={`num absolute left-0 top-0 px-1.5 text-[12px] font-medium leading-[18px] ${
                        item.rank === 1
                          ? 'bg-[var(--accent-fill)] text-[var(--accent-on-fill)]'
                          : item.rank === 2
                            ? 'bg-[#ff8f3f] text-[#18191c]'
                            : item.rank === 3
                              ? 'bg-[#f6c34a] text-[#18191c]'
                              : 'bg-black/75 text-white'
                      }`}
                    >
                      {item.rank}
                    </span>
                  ) : null}
                  {item.rating ? (
                    <span className="num absolute bottom-1 right-1 rounded-[2px] bg-black/75 px-1 text-[11px] leading-[15px] text-[#ffe0a3]">
                      {item.rating}
                    </span>
                  ) : null}
                </span>
                <span className="mt-1.5 line-clamp-2 min-h-[38px] text-[13.5px] leading-[19px] text-[var(--text-1)] group-hover:text-[var(--accent)]">
                  {item.title}
                </span>
                <span className="mt-0.5 line-clamp-1 text-[12px] text-[var(--text-3)]">
                  {item.index_show || item.play_text}
                </span>
              </button>
            ))}
          </div>
          {hasMore ? (
            <div className="mt-6 flex flex-col items-center gap-2 px-4">
              {error ? <p role="status" className="text-[12px] text-[var(--text-3)]">{error.message}</p> : null}
              <button
                type="button"
                disabled={loadingMore}
                onClick={() => loadMoreRef.current()}
                className="t press rounded-[6px] border border-[var(--line)] px-5 py-2 text-[13px] text-[var(--text-2)] hover:text-[var(--accent)] disabled:opacity-50"
              >
                {loadingMore ? '加载中…' : error ? '重试' : '加载更多'}
              </button>
            </div>
          ) : null}
        </>
      )}
    </div>
  )
}
