import { PageError } from '../../shared/ui/PageError'
import { AuthorHoverCard, useAuthorHover } from '../../shared/ui/AuthorHoverCard'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, KeyboardEvent } from 'react'
import { useAppStore } from '../../app/appStore'
import type { Followed, Track } from '../../shared/lib/contract'
import { toWireError } from '../../shared/lib/errors'
import { formatCount, formatDuration } from '../../shared/lib/format'
import { isImeComposing } from '../../shared/lib/ime'
import * as ipc from '../../shared/lib/ipc'
import { Avatar } from '../../shared/ui/Avatar'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { Cover } from '../../shared/ui/Cover'
import { EmptyState } from '../../shared/ui/EmptyState'
import { Icon } from '../../shared/ui/Icon'
import { PageTitle } from '../../shared/ui/PageTitle'
import { useAuthStore } from '../auth/authStore'
import { useFollowingIndex } from './followingIndex'

type Relation = 'all' | 'special' | 'mutual'

const RELATIONS: { key: Relation; label: string }[] = [
  { key: 'all', label: '全部关注' },
  { key: 'special', label: '特别关注' },
  { key: 'mutual', label: '互相关注' },
]

/** 从作品或空间页回来时，把这一屏原样交还给用户。 */
const followingMemory: {
  accountMid: number | null
  query: string
  relation: Relation
  selectedMid: number | null
  listTop: number
  detailTop: number
} = {
  accountMid: null,
  query: '',
  relation: 'all',
  selectedMid: null,
  listTop: 0,
  detailTop: 0,
}

function resetFollowingMemory(accountMid: number | null): void {
  followingMemory.accountMid = accountMid
  followingMemory.query = ''
  followingMemory.relation = 'all'
  followingMemory.selectedMid = null
  followingMemory.listTop = 0
  followingMemory.detailTop = 0
}

const worksCache = new Map<number, { tracks: Track[]; at: number }>()
const WORKS_TTL = 60_000
const WORKS_CACHE_MAX = 100

function cacheWorks(mid: number, tracks: Track[]): void {
  if (worksCache.has(mid)) worksCache.delete(mid)
  worksCache.set(mid, { tracks, at: Date.now() })
  while (worksCache.size > WORKS_CACHE_MAX) {
    const oldest = worksCache.keys().next().value
    if (oldest === undefined) break
    worksCache.delete(oldest)
  }
}

function currentAccountMid(auth: ReturnType<typeof useAuthStore.getState>['auth']): number | null {
  return auth?.logged_in ? (auth.user?.mid ?? null) : null
}

useAuthStore.subscribe((next, previous) => {
  const prevMid = currentAccountMid(previous.auth)
  const nextMid = currentAccountMid(next.auth)
  if (next.auth?.logged_in === false || prevMid !== nextMid) {
    resetFollowingMemory(null)
    worksCache.clear()
  }
})

const DEFERRED_COMPACT_ROW_STYLE: CSSProperties = {
  contentVisibility: 'auto',
  containIntrinsicSize: 'auto 54px',
}
const DEFERRED_REGULAR_ROW_STYLE: CSSProperties = {
  contentVisibility: 'auto',
  containIntrinsicSize: 'auto 64px',
}

const AuthorMarks = memo(function AuthorMarks({ user }: { user: Followed }) {
  return (
    <>
      {user.special ? (
        <span
          title="特别关注"
          className="flex h-[15px] w-[15px] shrink-0 items-center justify-center rounded-full text-[var(--warn)]"
        >
          <Icon name="star" size={12} />
        </span>
      ) : null}
      {user.official != null ? (
        <span
          title={user.official === 1 ? '机构认证' : '个人认证'}
          className="flex h-[14px] w-[14px] shrink-0 items-center justify-center rounded-full text-[var(--status-on-fill)]"
          style={{ background: user.official === 1 ? 'var(--accent-fill)' : 'var(--warn)' }}
        >
          <Icon name="check" size={9} />
        </span>
      ) : null}
      {user.mutual ? (
        <span
          title="互相关注"
          className="shrink-0 rounded-[2px] bg-[var(--accent-soft)] px-1 text-[11px] leading-[15px] text-[var(--accent-strong-hover)]"
        >
          互关
        </span>
      ) : null}
    </>
  )
})

const FollowingRow = memo(function FollowingRow({
  user,
  at,
  active,
  roving,
  ambiguous,
  onPick,
  onKeyDown,
  onAvatarEnter,
  onAvatarLeave,
}: {
  user: Followed
  at: number
  active: boolean
  roving: boolean
  ambiguous: boolean
  onPick: (mid: number) => void
  onKeyDown: (event: KeyboardEvent<HTMLButtonElement>, at: number) => void
  onAvatarEnter: (user: Followed, el: HTMLElement) => void
  onAvatarLeave: () => void
}) {
  const compact = !user.sign && !ambiguous
  return (
    <li
      className="min-w-0"
      style={compact ? DEFERRED_COMPACT_ROW_STYLE : DEFERRED_REGULAR_ROW_STYLE}
    >
      <button
        type="button"
        tabIndex={roving ? 0 : -1}
        data-following-author={user.mid}
        data-focus-id={`following:${user.mid}`}
        aria-current={active ? 'true' : undefined}
        onClick={() => {
          onAvatarLeave()
          onPick(user.mid)
        }}
        onKeyDown={(event) => onKeyDown(event, at)}
        className={[
          // 名单是连续的行，不是一张张卡片：整行只改底色，选中行加左侧标记。
          'group flex w-full min-w-0 items-center gap-3 rounded-[6px] px-3 text-left',
          compact ? 'py-2' : 'py-2.5',
          active
            ? 'bg-[var(--accent-soft)] shadow-[inset_2px_0_0_var(--accent)]'
            : 'hover:bg-[var(--panel)]',
        ].join(' ')}
      >
        <span
          onPointerEnter={(event) => onAvatarEnter(user, event.currentTarget.parentElement!)}
          onPointerLeave={onAvatarLeave}
        >
          <Avatar src={user.face} alt={user.name} size={compact ? 38 : 44} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="line-clamp-2 break-words text-work-name text-[var(--text-1)]" title={user.name}>
              {user.name}
            </span>
            <AuthorMarks user={user} />
          </span>
          {user.sign || ambiguous ? (
            <span className="mt-0.5 flex min-w-0 items-center gap-2 text-[12px] text-[var(--text-3)]">
              {user.sign ? <span className="truncate">{user.sign}</span> : null}
              {ambiguous ? <span className="num shrink-0">UID {user.mid}</span> : null}
            </span>
          ) : null}
        </span>
        <Icon
          name="chevronRight"
          size={16}
          className="shrink-0 text-[var(--text-3)] transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-[var(--accent)]"
        />
      </button>
    </li>
  )
})

/**
 * 我关注的人。
 *
 * 只读：不做关注/取关，因为那会给真实 UP 主发通知。
 * 页首是跨全量关注的昵称/签名搜索，下面是关系筛选；宽窗左边名单、右边预览，
 * 窄窗先名单、点人再进预览。作品只取当前选中作者，打开后返回沿用 #212 的焦点约定。
 */
export function FollowingView() {
  const hover = useAuthorHover()
  const navigate = useAppStore((state) => state.navigate)
  const auth = useAuthStore((state) => state.auth)
  const accountMid = currentAccountMid(auth)
  const authReady = auth !== null
  const index = useFollowingIndex(accountMid, authReady)
  const [query, setQuery] = useState('')
  const [relation, setRelation] = useState<Relation>('all')
  const [selectedMid, setSelectedMid] = useState<number | null>(null)
  const [wide, setWide] = useState(() => window.matchMedia('(min-width: 1024px)').matches)
  const [booted, setBooted] = useState(false)
  const [worksView, setWorksView] = useState<{
    mid: number
    tracks: Track[] | null
    error: string | null
  }>({ mid: 0, tracks: null, error: null })
  const [worksAttempt, setWorksAttempt] = useState(0)
  const boxRef = useRef<HTMLDivElement | null>(null)
  const listRef = useRef<HTMLUListElement | null>(null)
  const pendingScroll = useRef<number | null>(null)


  useEffect(() => {
    const media = window.matchMedia('(min-width: 1024px)')
    const sync = (): void => setWide(media.matches)
    media.addEventListener('change', sync)
    return () => media.removeEventListener('change', sync)
  }, [])

  const lastAccountRef = useRef<number | null | undefined>(undefined)

  useEffect(() => {
    if (!authReady) return
    if (!booted) {
      setBooted(true)
      lastAccountRef.current = accountMid
      if (followingMemory.accountMid === accountMid) {
        setQuery(followingMemory.query)
        setRelation(followingMemory.relation)
        setSelectedMid(followingMemory.selectedMid)
      } else {
        resetFollowingMemory(accountMid)
      }
      pendingScroll.current =
        followingMemory.selectedMid != null && !wide
          ? followingMemory.detailTop
          : followingMemory.listTop
      return
    }
    if (lastAccountRef.current !== accountMid) {
      lastAccountRef.current = accountMid
      resetFollowingMemory(accountMid)
      setQuery('')
      setRelation('all')
      setSelectedMid(null)
      pendingScroll.current = 0
    }
  }, [authReady, accountMid, booted, wide])

  const needle = query.trim().toLowerCase()
  const { entries, userByMid, ambiguousNames } = useMemo(() => {
    const byMid = new Map<number, Followed>()
    const nameCounts = new Map<string, number>()
    const prepared = index.items.map((user) => {
      byMid.set(user.mid, user)
      nameCounts.set(user.name, (nameCounts.get(user.name) ?? 0) + 1)
      return {
        user,
        name: user.name.toLowerCase(),
        sign: user.sign.toLowerCase(),
      }
    })
    const ambiguous = new Set<string>()
    for (const [name, count] of nameCounts) {
      if (count > 1) ambiguous.add(name)
    }
    return { entries: prepared, userByMid: byMid, ambiguousNames: ambiguous }
  }, [index.items])
  const matches = useMemo(() => {
    if (needle.length === 0) return index.items
    const result: Followed[] = []
    for (const entry of entries) {
      if (entry.name.includes(needle) || entry.sign.includes(needle)) result.push(entry.user)
    }
    return result
  }, [index.items, entries, needle])
  const relationCounts = useMemo(() => {
    let special = 0
    let mutual = 0
    for (const user of matches) {
      if (user.special) special += 1
      if (user.mutual) mutual += 1
    }
    return { special, mutual }
  }, [matches])
  const { filtered, filteredMids } = useMemo(() => {
    const list =
      relation === 'all'
        ? matches
        : relation === 'special'
          ? matches.filter((user) => user.special)
          : matches.filter((user) => user.mutual)
    const mids = new Set<number>()
    for (const user of list) mids.add(user.mid)
    return { filtered: list, filteredMids: mids }
  }, [matches, relation])
  const selected = selectedMid == null ? null : userByMid.get(selectedMid) ?? null
  const selectedVisible = selectedMid == null || filteredMids.has(selectedMid)
  const firstMatch = filtered[0] ?? null
  const rovingMid = selectedMid != null && selectedVisible ? selectedMid : firstMatch?.mid ?? null

  const pickRef = useRef({ selectedMid, wide })
  pickRef.current = { selectedMid, wide }
  const pick = useCallback((mid: number): void => {
    const current = pickRef.current
    if (mid === current.selectedMid) return
    if (!current.wide) {
      followingMemory.listTop = boxRef.current?.scrollTop ?? followingMemory.listTop
      followingMemory.detailTop = 0
      pendingScroll.current = 0
    }
    setSelectedMid(mid)
    followingMemory.selectedMid = mid
  }, [])

  const onRowKeyDown = useCallback((event: KeyboardEvent<HTMLButtonElement>, at: number): void => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
    const key = event.key
    if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return
    event.preventDefault()
    const rows = listRef.current?.querySelectorAll<HTMLButtonElement>('[data-following-author]')
    if (!rows || rows.length === 0) return
    const next =
      key === 'Home'
        ? 0
        : key === 'End'
          ? rows.length - 1
          : at + (key === 'ArrowDown' ? 1 : -1)
    rows[Math.max(0, Math.min(rows.length - 1, next))]?.focus()
  }, [])

  useEffect(() => {
    if (selectedMid != null && !selectedVisible) {
      setSelectedMid(null)
      followingMemory.selectedMid = null
    }
  }, [selectedMid, selectedVisible])

  // 宽窗没有选中项时，等筛选稳定后落到第一位；在键入过程中不反复取作品。
  useEffect(() => {
    if (!booted || !wide || selectedMid != null || firstMatch == null) return
    const timer = window.setTimeout(() => {
      setSelectedMid(firstMatch.mid)
      followingMemory.selectedMid = firstMatch.mid
    }, 250)
    return () => window.clearTimeout(timer)
  }, [booted, wide, selectedMid, firstMatch])

  const selectedId = selected?.mid ?? null
  useEffect(() => {
    if (selectedId == null) {
      setWorksView({ mid: 0, tracks: null, error: null })
      return
    }
    const cached = worksCache.get(selectedId)
    setWorksView({ mid: selectedId, tracks: cached?.tracks ?? null, error: null })
    if (cached && Date.now() - cached.at < WORKS_TTL) {
      worksCache.delete(selectedId)
      worksCache.set(selectedId, cached)
      return
    }
    let cancelled = false
    const ownerMid = accountMid
    void ipc
      .spaceVideos(selectedId, 1, 'pubdate')
      .then(([list]) => {
        if (cancelled || currentAccountMid(useAuthStore.getState().auth) !== ownerMid) return
        const owned = list.filter((track) => track.up_mid === selectedId).slice(0, 6)
        cacheWorks(selectedId, owned)
        setWorksView({ mid: selectedId, tracks: owned, error: null })
      })
      .catch((cause) => {
        if (cancelled || currentAccountMid(useAuthStore.getState().auth) !== ownerMid) return
        setWorksView((current) => ({
          mid: selectedId,
          tracks: current.mid === selectedId ? current.tracks : [],
          error: toWireError(cause).message,
        }))
      })
    return () => {
      cancelled = true
    }
  }, [accountMid, selectedId, worksAttempt])

  useLayoutEffect(() => {
    if (!booted || index.loading || pendingScroll.current === null) return
    const box = boxRef.current
    if (!box) return
    box.scrollTop = pendingScroll.current
    pendingScroll.current = null
  }, [booted, index.loading, index.items.length, selectedMid, wide])

  if (!authReady) return <BiliLoader label="正在取关注…" />

  if (index.error && index.items.length === 0) {
    return <PageError title="关注列表没取到" error={index.error} retry={index.retry} />
  }

  if (index.items.length === 0 && index.loading) {
    return <BiliLoader label="正在取关注…" />
  }

  if (index.complete && index.total === 0 && index.items.length === 0) {
    return (
      <EmptyState
        icon="user" mascot="peek"
        title="还没有关注任何人"
        detail="进入任意 UP 主主页即可关注。"
        action={{ label: '去发现', onClick: () => navigate({ kind: 'home' }) }}
      />
    )
  }

  const changeQuery = (value: string): void => {
    setQuery(value)
    followingMemory.query = value
  }
  const changeRelation = (value: Relation): void => {
    setRelation(value)
    followingMemory.relation = value
  }
  const clearFilters = (): void => {
    changeQuery('')
    changeRelation('all')
  }
  const backToList = (): void => {
    followingMemory.detailTop = boxRef.current?.scrollTop ?? followingMemory.detailTop
    pendingScroll.current = followingMemory.listTop
    setSelectedMid(null)
    followingMemory.selectedMid = null
  }
  const openSpace = (user: Followed, focusId = `following-space:${user.mid}`): void => {
    followingMemory.listTop = boxRef.current?.scrollTop ?? followingMemory.listTop
    if (!wide) followingMemory.detailTop = boxRef.current?.scrollTop ?? 0
    navigate(
      { kind: 'author', name: user.name, mid: user.mid },
      undefined,
      focusId,
    )
  }
  const openWork = (track: Track): void => {
    followingMemory.listTop = boxRef.current?.scrollTop ?? followingMemory.listTop
    if (!wide) followingMemory.detailTop = boxRef.current?.scrollTop ?? 0
    navigate({ kind: 'watch', track }, undefined, `following-work:${track.key}`)
  }

  const allCount = needle.length > 0 ? matches.length : Math.max(index.total, index.items.length)
  const counts: Record<Relation, number> = {
    all: allCount,
    special: relationCounts.special,
    mutual: relationCounts.mutual,
  }
  const works = selected != null && worksView.mid === selected.mid ? worksView.tracks : null
  const worksError = selected != null && worksView.mid === selected.mid ? worksView.error : null
  const progressText = index.loading
    ? index.total > 0
      ? `正在检索，已读 ${index.items.length} / ${index.total}`
      : '正在检索…'
    : `已读 ${index.items.length} / ${index.total}${index.failedPage ? `，第 ${index.failedPage} 页没取到` : ''}`
  const emptyText = !index.complete
    ? '已读范围内暂无匹配'
    : needle.length > 0
      ? '没有匹配的作者'
      : relation === 'special'
        ? '没有特别关注的作者'
        : relation === 'mutual'
          ? '没有互相关注的作者'
          : '没有可显示的作者'

  return (
    <div
      ref={boxRef}
      id="scroll-main"
      data-following-directory
      data-following-account={accountMid ?? ''}
      data-following-loaded={index.items.length}
      data-following-total={index.total}
      onScroll={() => {
        const box = boxRef.current
        if (!box) return
        if (selectedMid != null && !wide) followingMemory.detailTop = box.scrollTop
        else followingMemory.listTop = box.scrollTop
      }}
      className="min-h-0 flex-1 overflow-y-auto px-4 pb-10 pt-6 md:px-8"
    >
      <PageTitle
        extra={index.total > 0 ? formatCount(index.total) : undefined}
        action={
          <button
            type="button"
            aria-label="刷新关注列表"
            title="刷新关注列表"
            disabled={accountMid == null || index.loading}
            onClick={index.refresh}
            className="t press flex h-7 w-7 items-center justify-center rounded-[4px] text-[var(--text-3)] hover:bg-[var(--panel-hover)] hover:text-[var(--text-1)] disabled:opacity-40"
          >
            <Icon name="refresh" size={14} />
          </button>
        }
      >
        我关注的人
      </PageTitle>

      <div className="mb-4">
        <label className="relative flex h-9 w-full max-w-[480px] items-center rounded-[6px] border border-[var(--line)] bg-[var(--panel)] focus-within:border-[var(--accent)]">
          <Icon name="search" size={15} className="ml-3 shrink-0 text-[var(--text-3)]" />
          <input
            data-following-search
            type="search"
            value={query}
            onChange={(event) => changeQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape' && query && !isImeComposing(event)) {
                event.preventDefault()
                event.stopPropagation()
                changeQuery('')
              }
            }}
            placeholder="在我的关注中搜索"
            aria-label="在我的关注中搜索"
            className="h-full min-w-0 flex-1 bg-transparent px-2 text-[13px] text-[var(--text-1)] outline-none placeholder:text-[var(--text-3)] [&::-webkit-search-cancel-button]:appearance-none"
          />
          {query.length > 0 ? (
            <button
              type="button"
              aria-label="清除搜索"
              title="清除搜索"
              onClick={() => changeQuery('')}
              className="t press mr-2 flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--text-3)] hover:bg-[var(--panel-alt)] hover:text-[var(--text-1)]"
            >
              <Icon name="close" size={12} />
            </button>
          ) : null}
        </label>

        <div className="mt-2 flex flex-wrap items-center gap-1" role="group" aria-label="关注关系">
          {RELATIONS.map((item) => {
            const active = relation === item.key
            const partial = !index.complete && (item.key !== 'all' || needle.length > 0)
            return (
              <button
                key={item.key}
                type="button"
                data-following-filter={item.key}
                aria-pressed={active}
                onClick={() => changeRelation(item.key)}
                className={`t press rounded-[4px] px-3 py-1 text-[13px] ${
                  active
                    ? 'bg-[var(--accent-fill)] text-[var(--accent-on-fill)]'
                    : 'text-[var(--text-3)] hover:bg-[var(--panel-hover)] hover:text-[var(--text-1)]'
                }`}
              >
                {item.label}
                <span className={`num ml-1 text-[11px] ${active ? '' : 'text-[var(--text-3)]'}`}>
                  {formatCount(counts[item.key])}
                  {partial ? '+' : ''}
                </span>
              </button>
            )
          })}
        </div>

        {!index.complete ? (
          <div
            data-following-progress
            className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[var(--text-3)]"
          >
            <span className="num">{progressText}</span>
            {index.failedPage ? (
              <button
                type="button"
                onClick={index.retry}
                className="t press text-[var(--accent)] hover:underline"
              >
                继续检索
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div
        className={
          selected ? 'lg:grid lg:grid-cols-[minmax(0,1fr)_360px] lg:items-start lg:gap-6' : ''
        }
      >
        {/* 长签名会把 grid item 的最小宽度撑开，压到右侧预览下面；显式允许它收窄。 */}
        <div className={`min-w-0 ${selected && !wide ? 'hidden' : ''}`}>
          {filtered.length > 0 ? (
            <ul ref={listRef} className="grid min-w-0 gap-1.5">
              {filtered.map((user, at) => (
                <FollowingRow
                  key={user.mid}
                  user={user}
                  at={at}
                  active={user.mid === selectedMid}
                  roving={user.mid === rovingMid}
                  ambiguous={ambiguousNames.has(user.name)}
                  onPick={pick}
                  onKeyDown={onRowKeyDown}
                  onAvatarEnter={hover.show}
                  onAvatarLeave={hover.hide}
                />
              ))}
            </ul>
          ) : (
            <div className="flex flex-col items-center px-4 py-12 text-center">
              <p className="text-[14px] text-[var(--text-2)]">{emptyText}</p>
              {query.length > 0 || relation !== 'all' ? (
                <button
                  type="button"
                  onClick={clearFilters}
                  className="t press mt-3 text-[13px] text-[var(--accent)] hover:underline"
                >
                  清除筛选
                </button>
              ) : null}
            </div>
          )}
        </div>

        {selected ? (
          <aside
            data-following-preview
            data-author-mid={selected.mid}
            className="min-w-0 rounded-[10px] border border-[var(--line)] bg-[var(--panel)] p-4 lg:sticky lg:top-4"
          >
            {!wide ? (
              <button
                type="button"
                data-following-back
                onClick={backToList}
                className="t mb-3 flex items-center gap-1 text-[13px] text-[var(--text-3)] hover:text-[var(--text-1)]"
              >
                <Icon name="chevronLeft" size={14} />
                返回列表
              </button>
            ) : null}
            <div className="flex min-w-0 items-start gap-3">
              <Avatar src={selected.face} alt={selected.name} size={64} />
              <div className="min-w-0 flex-1 pt-0.5">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <h2 className="line-clamp-2 break-words text-[19px] font-semibold text-[var(--text-1)]" title={selected.name}>
                    {selected.name}
                  </h2>
                  <AuthorMarks user={selected} />
                </div>
                <p className="num mt-1 text-page-meta text-[var(--text-3)]">UID {selected.mid}</p>
                {selected.sign ? (
                  <p className="mt-2 line-clamp-3 break-words text-reading-body text-[var(--text-2)]">
                    {selected.sign}
                  </p>
                ) : null}
              </div>
            </div>

            <button
              type="button"
              data-following-space
              data-focus-id={`following-space:${selected.mid}`}
              onClick={() => openSpace(selected)}
              className="t press mt-3 flex h-8 w-full items-center justify-center gap-1 rounded-[6px] border border-[var(--line)] text-[13px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
            >
              进入空间
              <Icon name="chevronRight" size={13} />
            </button>

            <div className="mt-4 border-t border-hairline pt-3">
              <h3 className="text-[13px] font-medium text-[var(--text-1)]">近期投稿</h3>
              {works === null ? (
                <BiliLoader compact label="正在取投稿…" />
              ) : works.length === 0 ? (
                <div className="flex flex-col items-center py-5 text-center">
                  <p className="text-[12px] text-[var(--text-3)]">
                    {worksError ? '近期投稿没取到' : '暂无近期投稿'}
                  </p>
                  {worksError ? (
                    <button
                      type="button"
                      onClick={() => setWorksAttempt((value) => value + 1)}
                      className="t press mt-2 text-[12px] text-[var(--accent)] hover:underline"
                    >
                      重试
                    </button>
                  ) : null}
                </div>
              ) : (
                <ul className="mt-2 grid grid-cols-2 gap-3">
                  {works.map((track) => (
                    <li key={track.key}>
                      <button
                        type="button"
                        data-following-work={track.key}
                        data-following-work-mid={track.up_mid ?? ''}
                        data-focus-id={`following-work:${track.key}`}
                        aria-label={`观看 ${track.title}`}
                        onClick={() => openWork(track)}
                        className="group block w-full text-left"
                      >
                        <span className="relative block aspect-video overflow-hidden rounded-[6px] border border-[var(--line)]">
                          <Cover cover={track.cover} title={track.title} width={220} className="h-full w-full" />
                          <span className="num absolute bottom-1 right-1 rounded-[2px] bg-black/60 px-1 text-[11px] leading-[15px] text-white">
                            {formatDuration(track.duration_ms)}
                          </span>
                        </span>
                        <span className="mt-1.5 line-clamp-2 break-words text-work-name text-[var(--text-1)] group-hover:text-[var(--accent)]">
                          {track.title}
                        </span>
                        <span className="num mt-0.5 block text-page-meta text-[var(--text-3)]">
                          {formatCount(track.views ?? 0)} 播放
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {(works?.length ?? 0) > 0 && worksError ? (
                <button
                  type="button"
                  onClick={() => setWorksAttempt((value) => value + 1)}
                  className="t press mt-2 text-[12px] text-[var(--accent)] hover:underline"
                >
                  重新取投稿
                </button>
              ) : null}
            </div>
          </aside>
        ) : null}
      </div>
      <AuthorHoverCard
        hover={hover.hover}
        card={hover.card}
        onHide={hover.hide}
        onKeep={hover.keep}
        onOpen={(user) => openSpace(user, `following:${user.mid}`)}
      />
    </div>
  )
}
