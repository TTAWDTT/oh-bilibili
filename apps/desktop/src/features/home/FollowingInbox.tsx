import { Select } from '../../shared/ui/Select'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent } from 'react'
import type { InboxFilters } from '../../app/appStore'
import { toastDone, toastFailure } from '../../app/notice'
import { useAuthStore } from '../auth/authStore'
import { inboxGroups, trackFromPost } from './followingInboxModel'
import { toWireError } from '../../shared/lib/errors'
import { formatDuration } from '../../shared/lib/format'
import * as ipc from '../../shared/lib/ipc'
import { readMigratedStorage } from '../../shared/lib/storage'
import { Avatar } from '../../shared/ui/Avatar'
import { Icon } from '../../shared/ui/Icon'
import { Cover } from '../../shared/ui/Cover'
import { usePlayerStore } from '../player/playerStore'

const initialFilters: InboxFilters = { unread: false, duration: '', category: '', season: '' }
const button = 't min-h-8 rounded-[6px] border border-[var(--line)] bg-[var(--panel)] px-2.5 text-[12.5px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50'
const active = 'border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent)]'
const POST_ROW_STYLE: CSSProperties = {
  contentVisibility: 'auto',
  containIntrinsicSize: 'auto 72px',
}
const MAX_TAG_CACHE = 200
const MAX_READ_POSTS = 2000
const TAG_FLUSH_MS = 60
const tagsByKey = new Map<string, ipc.InboxTags>()

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  if (map.has(key)) map.delete(key)
  map.set(key, value)
  while (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function loadReadPosts(storageKey: string, legacyStorageKey: string): Set<string> {
  const raw = readMigratedStorage(storageKey, legacyStorageKey)
  if (raw === null) return new Set()
  try {
    const saved: unknown = JSON.parse(raw)
    const ids = Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : []
    return new Set(ids.length > MAX_READ_POSTS ? ids.slice(-MAX_READ_POSTS) : ids)
  } catch {
    return new Set()
  }
}

type InboxPostRowProps = {
  item: ipc.DynamicItem
  isRead: boolean
  isSelected: boolean
  selecting: boolean
  busy: boolean
  onToggleSelect: (bvid: string) => void
  onOpen: (item: ipc.DynamicItem, event: MouseEvent<HTMLButtonElement>) => void
  onMarkRead: (item: ipc.DynamicItem) => void
  onAddLater: (item: ipc.DynamicItem) => void
  onAddQueue: (item: ipc.DynamicItem) => void
}

const InboxPostRow = memo(function InboxPostRow({
  item,
  isRead,
  isSelected,
  selecting,
  busy,
  onToggleSelect,
  onOpen,
  onMarkRead,
  onAddLater,
  onAddQueue,
}: InboxPostRowProps) {
  return (
    <div data-dynamic-id={item.id} style={POST_ROW_STYLE} className="group/post flex items-center gap-2 py-2">
      {selecting && (
        <input
          type="checkbox"
          aria-label={'选择 ' + item.title}
          checked={isSelected}
          disabled={busy}
          onChange={() => onToggleSelect(item.bvid)}
        />
      )}
      <button
        type="button"
        data-dynamic-open="video"
        className="group flex min-w-0 flex-1 items-center gap-3 text-left"
        onClick={(event) => onOpen(item, event)}
      >
        <Cover cover={item.cover} title={item.title} width={96} className="aspect-video w-[84px] shrink-0 rounded-[4px] sm:w-[108px]" />
        <span className="min-w-0">
          <span className="line-clamp-2 text-[14px] leading-5 text-[var(--text-1)] group-hover:text-[var(--accent)]">
            {!isRead && <span aria-label="未看" className="mr-1.5 inline-block size-1.5 align-middle rounded-full bg-[var(--accent)]" />}
            {item.title}
          </span>
          <span className="mt-1 block truncate text-[12px] text-[var(--text-3)]">{item.pub_time} · {formatDuration(item.duration_ms)}</span>
        </span>
      </button>
      {!selecting && (
        <div className="flex gap-0.5 opacity-100 sm:opacity-0 sm:group-hover/post:opacity-100 sm:group-focus-within/post:opacity-100">
          {!isRead && (
            <button
              type="button"
              aria-label="标为已看"
              title="标为已看"
              className="t rounded-[4px] p-1.5 text-[var(--text-3)] hover:bg-[var(--ga1)] hover:text-[var(--accent)]"
              onClick={() => onMarkRead(item)}
            >
              <Icon name="check" size={16} />
            </button>
          )}
          <button
            type="button"
            aria-label="稍后再看"
            title="稍后再看"
            className="t rounded-[4px] p-1.5 text-[var(--text-3)] hover:bg-[var(--ga1)] hover:text-[var(--accent)]"
            disabled={busy}
            onClick={() => onAddLater(item)}
          >
            <Icon name="clock" size={16} />
          </button>
          <button
            type="button"
            aria-label="加入听视频队列"
            title="加入听视频队列"
            className="t rounded-[4px] p-1.5 text-[var(--text-3)] hover:bg-[var(--ga1)] hover:text-[var(--accent)]"
            disabled={busy}
            onClick={() => onAddQueue(item)}
          >
            <Icon name="queue" size={16} />
          </button>
        </div>
      )}
    </div>
  )
})

export function FollowingInbox({ account, items, restored, onOpen }: {
  account: number | null
  items: ipc.DynamicItem[]
  restored: InboxFilters | undefined
  onOpen: (item: ipc.DynamicItem, event: MouseEvent<HTMLButtonElement>, visible: ipc.DynamicItem[], filters: InboxFilters) => void
}) {
  const storageKey = 'oh-bilibili:following-inbox-read:' + (account ?? 'guest')
  const legacyStorageKey = 'bilimusic.followingInbox.read.' + (account ?? 'guest')
  const [read, setRead] = useState(() => loadReadPosts(storageKey, legacyStorageKey))
  const [filters, setFilters] = useState(restored ?? initialFilters)
  const [expanded, setExpanded] = useState(Boolean(restored?.category || restored?.season))
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const [busy, setBusy] = useState(false)
  const busyRef = useRef(false)
  const [tags, setTags] = useState(() => new Map(tagsByKey))
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const activeRef = useRef(true)
  useEffect(() => {
    activeRef.current = true
    return () => { activeRef.current = false }
  }, [])
  const keys = useMemo(() => items.map((item) => item.bvid).join(','), [items])

  useEffect(() => {
    if (!expanded || !keys) return
    let closed = false
    setFailed(false)
    const missing = [...new Set(keys.split(','))].filter((key) => key && !tagsByKey.has(key))
    if (missing.length === 0) return
    const pendingBatch = new Map<string, ipc.InboxTags>()
    let flushTimer: number | null = null
    let cursor = 0
    let activeWorkers = 0
    let limited = false
    function flushTags() {
      if (flushTimer !== null) {
        window.clearTimeout(flushTimer)
        flushTimer = null
      }
      if (closed || pendingBatch.size === 0) return
      const entries = [...pendingBatch]
      pendingBatch.clear()
      setTags((prev) => {
        let changed = false
        for (const [k, v] of entries) {
          if (prev.get(k) !== v) {
            changed = true
            break
          }
        }
        if (!changed) return prev
        const next = new Map(prev)
        for (const [k, v] of entries) setBounded(next, k, v, MAX_TAG_CACHE)
        return next
      })
    }
    async function loadTags() {
      activeWorkers += 1
      try {
        while (cursor < missing.length && !closed && !limited) {
          const key = missing[cursor++]!
          try {
            const detail = await ipc.inboxTags(key)
            if (closed) return
            setBounded(tagsByKey, key, detail, MAX_TAG_CACHE)
            pendingBatch.set(key, detail)
            flushTimer ??= window.setTimeout(flushTags, TAG_FLUSH_MS)
          } catch (cause) {
            if (closed) return
            setFailed(true)
            if (toWireError(cause).class === 'rate_limited') limited = true
          }
        }
      } finally {
        activeWorkers -= 1
        if (activeWorkers === 0) flushTags()
      }
    }
    const workers = Math.min(3, missing.length)
    for (let i = 0; i < workers; i++) void loadTags()
    return () => {
      closed = true
      if (flushTimer !== null) window.clearTimeout(flushTimer)
    }
  }, [expanded, keys, attempt])

  const { groups, categories, seasons } = useMemo(
    () => inboxGroups(items, read, filters, tags),
    [items, read, filters, tags],
  )
  const groupEntries = useMemo(() => [...groups], [groups])
  const unreadCounts = useMemo(() => {
    const counts = new Map<number, number>()
    for (const [mid, posts] of groupEntries) {
      let unread = 0
      for (const post of posts) {
        if (!read.has(post.bvid)) unread += 1
      }
      counts.set(mid, unread)
    }
    return counts
  }, [groupEntries, read])
  const visible = useMemo(() => {
    const all: ipc.DynamicItem[] = []
    for (const [, posts] of groupEntries) {
      for (const post of posts) all.push(post)
    }
    return all
  }, [groupEntries])
  const picked = useMemo(
    () => visible.filter((item) => selected.has(item.bvid)),
    [visible, selected],
  )
  const allPicked = visible.length > 0 && picked.length === visible.length
  const tagsMissing = useMemo(
    () => items.some((item) => !tags.has(item.bvid)),
    [items, tags],
  )
  const categoryOptions = useMemo(
    () => [{ value: '', label: '全部分区' }, ...[...categories].sort().map((label) => ({ value: label, label }))],
    [categories],
  )
  const seasonOptions = useMemo(
    () => [{ value: '', label: '全部合集' }, { value: 'none', label: '无合集' }, ...[...seasons].map(([id, label]) => ({ value: String(id), label }))],
    [seasons],
  )

  const readRef = useRef(read)
  const storageKeyRef = useRef(storageKey)
  const visibleRef = useRef(visible)
  const filtersRef = useRef(filters)
  const pickedRef = useRef(picked)
  const onOpenRef = useRef(onOpen)
  useLayoutEffect(() => {
    readRef.current = read
    storageKeyRef.current = storageKey
    visibleRef.current = visible
    filtersRef.current = filters
    pickedRef.current = picked
    onOpenRef.current = onOpen
  }, [read, storageKey, visible, filters, picked, onOpen])

  const hasFilters = filters.unread || Boolean(filters.duration || filters.category || filters.season)

  function changeFilter(field: keyof InboxFilters, value: string | boolean) {
    setFilters((prev) => ({ ...prev, [field]: value }))
    setSelected((prev) => (prev.size === 0 ? prev : new Set()))
  }

  function resetFilters() {
    setFilters(initialFilters)
    setSelected((prev) => (prev.size === 0 ? prev : new Set()))
  }

  const markRead = useCallback((posts: ipc.DynamicItem[]) => {
    const next = new Set(readRef.current)
    for (const post of posts) {
      next.delete(post.bvid)
      next.add(post.bvid)
    }
    const entries = [...next]
    const bounded = entries.length > MAX_READ_POSTS ? entries.slice(-MAX_READ_POSTS) : entries
    const nextSet = bounded.length === entries.length ? next : new Set(bounded)
    readRef.current = nextSet
    setRead(nextSet)
    try {
      localStorage.setItem(storageKeyRef.current, JSON.stringify(bounded))
    } catch (cause) {
      toastFailure('保存已看记录', cause)
    }
  }, [])

  const addPicked = useCallback(async (destination: 'queue' | 'later', posts = pickedRef.current) => {
    if (busyRef.current || posts.length === 0) return
    busyRef.current = true
    const actor = useAuthStore.getState().auth?.user?.mid
    const stillActive = () => activeRef.current && useAuthStore.getState().auth?.user?.mid === actor
    setBusy(true)
    try {
      if (destination === 'queue') {
        await usePlayerStore.getState().appendToQueue(posts.map(trackFromPost))
        if (!stillActive()) return
        setSelected((prev) => (prev.size === 0 ? prev : new Set()))
        setSelecting(false)
      } else {
        for (const post of posts) {
          if (!stillActive()) return
          await ipc.watchLaterSet(post.bvid, true)
          if (!stillActive()) return
          setSelected((prev) => {
            const next = new Set(prev)
            next.delete(post.bvid)
            return next
          })
        }
        if (!stillActive()) return
        setSelected((prev) => (prev.size === 0 ? prev : new Set()))
        setSelecting(false)
        toastDone('已加入稍后再看')
      }
    } catch (cause) {
      if (!stillActive()) return
      toastFailure(destination === 'queue' ? '加入听视频队列' : '加入稍后再看', cause)
    } finally {
      busyRef.current = false
      if (activeRef.current) setBusy(false)
    }
  }, [])

  const handleToggleSelect = useCallback((bvid: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(bvid)) next.delete(bvid)
      else next.add(bvid)
      return next
    })
  }, [])

  const handleOpenPost = useCallback((item: ipc.DynamicItem, event: MouseEvent<HTMLButtonElement>) => {
    markRead([item])
    onOpenRef.current(item, event, visibleRef.current, filtersRef.current)
  }, [markRead])

  const handleMarkReadPost = useCallback((item: ipc.DynamicItem) => {
    markRead([item])
  }, [markRead])

  const handleAddLater = useCallback((item: ipc.DynamicItem) => {
    void addPicked('later', [item])
  }, [addPicked])

  const handleAddQueue = useCallback((item: ipc.DynamicItem) => {
    void addPicked('queue', [item])
  }, [addPicked])

  return <section aria-label="投稿收件箱" className="min-w-0 space-y-3">
    <div className="rounded-[6px] bg-[var(--panel)] p-3">
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={button + (filters.unread ? ' ' + active : '')}
          disabled={busy} aria-pressed={filters.unread} onClick={() => changeFilter('unread', !filters.unread)}>只看未看</button>
        <Select label="投稿时长" value={filters.duration} disabled={busy} onChange={value => changeFilter('duration', value)}
          options={[{ value: '', label: '全部时长' }, { value: 'short', label: '10 分钟以下' },
            { value: 'medium', label: '10 至 30 分钟' }, { value: 'long', label: '30 分钟及以上' }]} />
        <button type="button" className={button} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>分区与合集</button>
        <button type="button" className={button + ' ml-auto'} aria-pressed={selecting} disabled={busy}
          onClick={() => { setSelecting(!selecting); setSelected((prev) => (prev.size === 0 ? prev : new Set())) }}>{selecting ? '取消多选' : '多选'}</button>
      </div>
      {expanded && <div className="mt-2 flex flex-wrap items-center gap-2">
        <Select label="投稿分区" value={filters.category} disabled={busy} onChange={value => changeFilter('category', value)}
          options={categoryOptions} />
        <Select label="所属合集" value={filters.season} disabled={busy} onChange={value => changeFilter('season', value)}
          options={seasonOptions} />
        {failed ? <button type="button" className={button} onClick={() => setAttempt(attempt + 1)}>重试未取到的资料</button>
          : tagsMissing && <span role="status" className="text-[12px] text-[var(--text-3)]">正在读取投稿资料…</span>}
      </div>}
      {selecting && <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[var(--line)] pt-2">
        <label className="flex items-center gap-1.5 text-[12.5px]">
          <input type="checkbox" aria-label="全选当前投稿" checked={allPicked} disabled={busy || !visible.length}
            onChange={() => setSelected(allPicked ? new Set() : new Set(visible.map((item) => item.bvid)))} />
          {picked.length ? '已选 ' + picked.length : '全选'}
        </label>
        <button type="button" className={button} disabled={!picked.length || busy}
          onClick={() => { markRead(picked); setSelected((prev) => (prev.size === 0 ? prev : new Set())); setSelecting(false) }}>标为已看</button>
        <button type="button" className={button} disabled={!picked.length || busy} onClick={() => void addPicked('later')}>稍后再看</button>
        <button type="button" className={button} disabled={!picked.length || busy} onClick={() => void addPicked('queue')}>加入听视频队列</button>
      </div>}
    </div>
    {groupEntries.map(([mid, posts]) => (
      <section key={mid} aria-label={posts[0]!.author + '的投稿'} className="rounded-[6px] bg-[var(--panel)] px-3">
        <header className="flex items-center gap-2 border-b border-[var(--line)] py-2.5">
          <Avatar src={posts[0]!.face} alt="" size={28} />
          <h3 className="min-w-0 truncate text-[14px] font-medium">{posts[0]!.author}</h3>
          <span className="ml-auto shrink-0 text-[12px] text-[var(--text-3)]">{unreadCounts.get(mid) ?? 0} 条未看</span>
        </header>
        {posts.map((item) => (
          <InboxPostRow
            key={item.id}
            item={item}
            isRead={read.has(item.bvid)}
            isSelected={selected.has(item.bvid)}
            selecting={selecting}
            busy={busy}
            onToggleSelect={handleToggleSelect}
            onOpen={handleOpenPost}
            onMarkRead={handleMarkReadPost}
            onAddLater={handleAddLater}
            onAddQueue={handleAddQueue}
          />
        ))}
      </section>
    ))}
    {!visible.length && (
      <div className="flex flex-col items-center gap-2.5 rounded-[6px] bg-[var(--panel)] px-4 py-8 text-center">
        {expanded && tagsMissing && !failed && (filters.season || filters.category) ? (
          <p role="status" className="text-[13px] text-[var(--text-3)]">正在筛选投稿…</p>
        ) : (
          <>
            <p className="text-[13px] text-[var(--text-3)]">没有符合条件的投稿</p>
            {hasFilters && (
              <button type="button" className={button} disabled={busy} onClick={resetFilters}>
                重置筛选
              </button>
            )}
          </>
        )}
      </div>
    )}
  </section>
}
