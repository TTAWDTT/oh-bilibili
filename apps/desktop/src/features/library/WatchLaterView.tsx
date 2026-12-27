import { Select } from '../../shared/ui/Select'
import { PageError } from '../../shared/ui/PageError'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useAppStore } from '../../app/appStore'
import * as ipc from '../../shared/lib/ipc'
import type { Track, WatchProgress, WireError } from '../../shared/lib/contract'
import { toWireError } from '../../shared/lib/errors'
import { formatTime } from '../../shared/lib/format'
import { isImeComposing } from '../../shared/lib/ime'
import { EmptyState } from '../../shared/ui/EmptyState'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { Cover } from '../../shared/ui/Cover'
import { TrackDirectory } from '../tracks/TrackDirectory'
import { watchResume } from '../tracks/watchResume'
import { PageTitle } from '../../shared/ui/PageTitle'
import { Icon } from '../../shared/ui/Icon'
import { reportActionError } from '../../shared/lib/actionError'
import { toastDone, toastWarn } from '../../app/notice'
import { usePlayerStore } from '../player/playerStore'
import { useLoopOne } from '../watch/autoplay'
import { startWatchSession } from '../watch/watchSession'
import { useAuthStore } from '../auth/authStore'
import { Modal } from '../../shared/ui/Modal'
import { WatchLaterGroupPicker } from './WatchLaterGroupPicker'
import { hasFinishedLater, loadLaterGroups, saveLaterGroups } from './watchLaterGroups'
import { useVirtualWindow } from '../../shared/ui/useVirtualWindow'

type Bucket = 'all' | 'short' | 'mid' | 'long' | 'unknown'

/** 超过此行数切窗口化；100 行以内一次性渲染以减少包装层。 */
const VIRTUAL_THRESHOLD = 100
const WATCH_LATER_ROW_HEIGHT = 120

const BUCKETS: { id: Bucket; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'short', label: '10 分钟以内' },
  { id: 'mid', label: '10–30 分钟' },
  { id: 'long', label: '30 分钟以上' },
  { id: 'unknown', label: '时长未知' },
]

const toolbarControl = 't rounded border border-[var(--line)] bg-[var(--panel)] px-2.5 py-1.5 text-[12px] text-[var(--text-2)] hover:bg-[var(--panel-alt)] disabled:opacity-40'
type LaterMemory = { bucket: Bucket; group: string; sort: string; query: string; top: number }
const laterMemory = new Map<number | undefined, LaterMemory>()

useAuthStore.subscribe((next) => {
  if (next.auth?.logged_in === false) laterMemory.clear()
})

function bucketOf(track: Track): Exclude<Bucket, 'all'> {
  const ms = track.duration_ms
  if (ms === null || ms <= 0) return 'unknown'
  if (ms <= 10 * 60_000) return 'short'
  return ms <= 30 * 60_000 ? 'mid' : 'long'
}

/**
 * 稍后再看。
 *
 * 一页就是一张待看片单：按行读片名、作者和断点，行内可以单条打开，
 * 也可以按当前筛选顺序从这里连续看下去。清单本身不受观看影响。
 */
export function WatchLaterView() {
  const account = useAuthStore((state) => state.auth?.user?.mid)
  return <WatchLaterList key={account ?? 'guest'} account={account} />
}

function WatchLaterList({ account }: { account: number | undefined }) {
  const [memory] = useState<LaterMemory>(() => laterMemory.get(account) ?? { bucket: 'all', group: '', sort: 'added', query: '', top: 0 })
  const navigate = useAppStore((s) => s.navigate)
  const activeKey = usePlayerStore((s) => s.snapshot?.track?.key ?? null)
  const [tracks, setTracks] = useState<ipc.WatchLaterEntry[] | null>(null)
  const [groups, setGroups] = useState(() => loadLaterGroups(account))
  const [group, setGroup] = useState(groups.some((entry) => entry.name === memory.group) ? memory.group : '')
  const [sort, setSort] = useState(memory.sort)
  const [managing, setManaging] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [picking, setPicking] = useState(false)
  const [renamingGroup, setRenamingGroup] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [confirm, setConfirm] = useState<string[] | null>(null)
  const [busy, setBusy] = useState(false)
  const [history, setHistory] = useState(new Map<string, number>())
  const [progress, setProgress] = useState<Record<string, WatchProgress>>({})
  const completed = useMemo(() => new Set(tracks?.filter((track) =>
    hasFinishedLater(track, history.get(track.key), progress[track.key])).map((track) => track.key)), [tracks, history, progress])
  const [error, setError] = useState<WireError | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [bucket, setBucket] = useState<Bucket>(memory.bucket)
  const [query, setQuery] = useState(memory.query)
  const retry = () => setAttempt((n) => n + 1)
  const restored = useRef(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const mountedRef = useRef(true)
  const groupsRef = useRef(groups)
  groupsRef.current = groups
  const groupRef = useRef(group)
  groupRef.current = group

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useLayoutEffect(() => {
    memory.group = group
    memory.sort = sort
    memory.bucket = bucket
    memory.query = query
    laterMemory.set(account, memory)
  }, [account, bucket, group, memory, query, sort])


  const removeBusyRef = useRef(false)
  const remove = async (keys: string[]): Promise<void> => {
    if (removeBusyRef.current) return
    removeBusyRef.current = true
    setBusy(true)
    setConfirm(null)
    const removed = new Set<string>()
    const failed: string[] = []
    let message = ''
    for (const key of keys) {
      if (!mountedRef.current || useAuthStore.getState().auth?.user?.mid !== account) break
      try {
        await ipc.watchLaterSet(key, false)
        removed.add(key)
      } catch (cause) {
        failed.push(key)
        message ||= toWireError(cause).message
      }
    }
    if (!mountedRef.current || useAuthStore.getState().auth?.user?.mid !== account) {
      if (removed.size > 0) {
        const persisted = loadLaterGroups(account)
        if (persisted.some((entry) => entry.keys.some((key) => removed.has(key)))) {
          const remaining = persisted
            .map((entry) => ({ ...entry, keys: entry.keys.filter((key) => !removed.has(key)) }))
            .filter((entry) => entry.keys.length > 0)
          saveLaterGroups(account, remaining)
        }
      }
      removeBusyRef.current = false
      return
    }
    setTracks((prev) => (prev ?? []).filter((track) => !removed.has(track.key)))
    setSelected(failed)
    removeBusyRef.current = false
    setBusy(false)
    if (failed.length) {
      setManaging(true)
      toastWarn(`已移除 ${removed.size} 个，${failed.length} 个未移除`, message)
    } else {
      toastDone(`已从稍后再看移除 ${removed.size} 个`)
    }
    const latestGroups = groupsRef.current
    const activeGroup = groupRef.current
    if (latestGroups.some((entry) => entry.keys.some((key) => removed.has(key)))) {
      const remaining = latestGroups
        .map((entry) => ({ ...entry, keys: entry.keys.filter((key) => !removed.has(key)) }))
        .filter((entry) => entry.keys.length > 0)
      if (saveGroups(remaining) && activeGroup && !remaining.some((entry) => entry.name === activeGroup)) {
        setGroup('')
      }
    }
  }

  const saveGroups = (next: typeof groups): boolean => {
    if (!saveLaterGroups(account, next)) {
      reportActionError('保存本机清单', new Error('浏览器存储写入失败，可能已满或被禁用'))
      return false
    }
    setGroups(next)
    return true
  }

  const moveSelected = (name: string | null): void => {
    const selectedSet = new Set(selected)
    const stripped = groups.map((entry) => ({ ...entry, keys: entry.keys.filter((key) => !selectedSet.has(key)) }))
    if (name !== null) {
      const target = stripped.find((entry) => entry.name === name)
      if (target) target.keys.push(...selected)
      else stripped.push({ name, keys: [...selected] })
    }
    const next = stripped.filter((entry) => entry.keys.length > 0)
    if (saveGroups(next)) {
      if (group && !next.some((entry) => entry.name === group)) setGroup('')
      setPicking(false)
      setSelected([])
      toastDone(name === null ? '已移出分组' : `已分到「${name}」`)
    }
  }

  const renameActiveGroup = (): void => {
    const trimmed = renameDraft.trim()
    if (!renamingGroup || !trimmed) return
    if (trimmed !== renamingGroup && groups.some((entry) => entry.name === trimmed)) {
      toastWarn('清单名已存在', `「${trimmed}」已经用过了`)
      return
    }
    const next = groups.map((entry) => (entry.name === renamingGroup ? { ...entry, name: trimmed } : entry))
    if (saveGroups(next)) {
      if (group === renamingGroup) setGroup(trimmed)
      setRenamingGroup(null)
      toastDone(`已改名为「${trimmed}」`)
    }
  }

  const deleteActiveGroup = (name: string): void => {
    const next = groups.filter((entry) => entry.name !== name)
    if (saveGroups(next)) {
      if (group === name) setGroup('')
      setSelected([])
      toastDone(`已删除本机清单「${name}」`)
    }
  }

  useEffect(() => {
    let cancelled = false
    setTracks(null)
    setError(null)
    void ipc
      .watchLaterList()
      .then((list) => {
        if (cancelled) return
        setTracks(list)
        const keys = list.map((track) => track.key)
        if (keys.length > 0) {
          void ipc.historyPositions(keys)
            .then((entries) => { if (!cancelled) setHistory(new Map(entries)) })
            .catch((cause) => { console.warn('[WatchLater] 读取观看历史进度失败:', cause) })
          void ipc.watchProgress(keys)
            .then((entries) => { if (!cancelled) setProgress(entries) })
            .catch((cause) => { console.warn('[WatchLater] 读取分 P 观看进度失败:', cause) })
        }
      })
      .catch((e) => {
        if (!cancelled) setError(toWireError(e))
      })
    return () => {
      cancelled = true
    }
  }, [attempt])

  const needle = query.trim().toLowerCase()
  const { counts, visible } = useMemo(() => {
    const emptyCounts: Record<Bucket, number> = { all: 0, short: 0, mid: 0, long: 0, unknown: 0 }
    if (!tracks || tracks.length === 0) {
      return { counts: emptyCounts, visible: [] as ipc.WatchLaterEntry[] }
    }
    const members = group ? new Set(groups.find((entry) => entry.name === group)?.keys) : null
    const inGroup = members ? tracks.filter((track) => members.has(track.key)) : tracks
    const matched = needle
      ? inGroup.filter(
          (track) =>
            track.title.toLowerCase().includes(needle) || track.artist.toLowerCase().includes(needle),
        )
      : inGroup
    const nextCounts: Record<Bucket, number> = { all: matched.length, short: 0, mid: 0, long: 0, unknown: 0 }
    for (const track of matched) nextCounts[bucketOf(track)] += 1
    const nextVisible = bucket === 'all'
      ? [...matched]
      : matched.filter((track) => bucketOf(track) === bucket)
    if (sort === 'up') nextVisible.sort((a, b) => a.artist.localeCompare(b.artist, 'zh-CN'))
    if (sort === 'short' || sort === 'long') nextVisible.sort((a, b) => {
      if (!a.duration_ms) return b.duration_ms ? 1 : 0
      if (!b.duration_ms) return -1
      return sort === 'short' ? a.duration_ms - b.duration_ms : b.duration_ms - a.duration_ms
    })
    return { counts: nextCounts, visible: nextVisible }
  }, [bucket, group, groups, needle, sort, tracks])

  const finished = useMemo(
    () => visible.filter((track) => completed.has(track.key)).map((track) => track.key),
    [completed, visible],
  )
  const selectedSet = useMemo(() => new Set(selected), [selected])
  const allSelected = visible.length > 0 && selected.length === visible.length

  const visibleRef = useRef(visible)
  visibleRef.current = visible
  const removeRef = useRef(remove)
  removeRef.current = remove

  const virtualized = visible.length > VIRTUAL_THRESHOLD
  const getItemKey = useCallback((index: number) => visible[index]?.key ?? index, [visible])
  const virtual = useVirtualWindow({
    count: visible.length,
    enabled: virtualized,
    scrollRef,
    itemHeight: WATCH_LATER_ROW_HEIGHT,
    getItemKey,
    overscan: 6,
    offsetKey: `${managing}:${group}:${groups.length}:${bucket}:${needle}:${counts.unknown > 0}`,
  })

  const startAt = useCallback((index: number, focusId: string): void => {
    const list = visibleRef.current
    const track = list[index]
    if (!track) return
    if (useLoopOne.getState().enabled) {
      toastWarn('单曲循环开着', '连续观看不会自动跳到下一条')
    }
    startWatchSession(list, index)
    navigate({ kind: 'watch', track }, undefined, focusId)
  }, [navigate])

  const handleToggle = useCallback((key: string): void => {
    setSelected((current) => current.includes(key) ? current.filter((item) => item !== key) : [...current, key])
  }, [])

  const handleOpen = useCallback((track: Track): void => {
    navigate({ kind: 'watch', track }, undefined, `card:${track.key}`)
  }, [navigate])

  const handleAuthor = useCallback((track: Track): void => {
    navigate(
      { kind: 'author', name: track.artist, mid: track.up_mid ?? null },
      undefined,
      `later-author:${track.key}`,
    )
  }, [navigate])

  const handleRemoveOne = useCallback((key: string): void => {
    void removeRef.current([key])
  }, [])

  const handleStartRow = useCallback((index: number, key: string): void => {
    startAt(index, `later-start:${key}`)
  }, [startAt])

  useLayoutEffect(() => {
    if (restored.current || !scrollRef.current) return
    restored.current = true
    scrollRef.current.scrollTop = memory.top
    virtual.syncFromDom()
  }, [memory, tracks, virtual.syncFromDom])

  if (error) {
    return <PageError title="稍后再看没取到" error={error} retry={retry} />
  }

  if (tracks === null) return <BiliLoader label="正在取稍后再看…" />

  if (tracks.length === 0) {
    return (
      <EmptyState
        icon="watchLater" mascot="peek"
        title="还没有稍后再看"
        detail="在观看页点「稍后再看」，视频会出现在这里。"
        action={{ label: '去发现', onClick: () => navigate({ kind: 'home' }) }}
      />
    )
  }

  const renderedIndices: number[] = []
  if (virtualized) {
    if (virtual.pinnedBefore !== null) renderedIndices.push(virtual.pinnedBefore)
    for (let i = virtual.startIndex; i < virtual.endIndex; i += 1) renderedIndices.push(i)
    if (virtual.pinnedAfter !== null) renderedIndices.push(virtual.pinnedAfter)
  }

  return (
    <div
      ref={scrollRef}
      id="scroll-main"
      className="min-h-0 flex-1 overflow-y-auto px-4 pb-10 pt-6 md:px-8"
      onScroll={(event) => {
        const top = event.currentTarget.scrollTop
        memory.top = top
        virtual.onScroll(top)
      }}
    >
      <PageTitle
        extra={needle ? `${visible.length}/${tracks.length} 个` : `${tracks.length} 个`}
        action={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={visible.length === 0}
              data-focus-id="later-start"
              onClick={() => startAt(0, 'later-start')}
              className="t press flex h-8 items-center gap-2 rounded-[4px] bg-[var(--accent-fill)] px-4 text-[14px] font-medium text-[var(--accent-on-fill)] hover:bg-[var(--accent-fill-hover)] disabled:opacity-40"
            >
              <Icon name="play" size={13} />
              连续观看
            </button>
            <button
              type="button"
              disabled={visible.length === 0}
              aria-label={`把这 ${visible.length} 个视频加入播放队列`}
              onClick={() => void usePlayerStore.getState().appendToQueue(visible)}
              className="t press flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--line)] px-3 text-[13px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:cursor-default disabled:opacity-40"
            >
              <Icon name="queue" size={13} />
              加入队列
            </button>
          </div>
        }
      >
        稍后再看
      </PageTitle>

      <div className="mb-3 flex flex-wrap items-center gap-1.5">
        {BUCKETS.filter((entry) => entry.id !== 'unknown' || counts.unknown > 0).map((entry) => {
          const on = bucket === entry.id
          return (
            <button
              key={entry.id}
              type="button"
              aria-pressed={on}
              disabled={busy}
              onClick={() => {
                setSelected([])
                setBucket(entry.id)
              }}
              className={[
                't press flex h-7 items-center gap-1.5 rounded-full px-3 text-[12.5px]',
                on
                  ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent-strong-hover)]'
                  : 'text-[var(--text-2)] hover:bg-[var(--panel-hover)] hover:text-[var(--text-1)]',
              ].join(' ')}
            >
              {entry.label}
              <span className={`num text-[11.5px] ${on ? 'text-[var(--accent-strong-hover)]' : 'text-[var(--text-2)]'}`}>{counts[entry.id]}</span>
            </button>
          )
        })}
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative flex w-full max-w-[240px] items-center">
          <Icon name="search" size={13} className="pointer-events-none absolute left-2.5 text-[var(--text-3)]" />
          <input
            value={query}
            disabled={busy}
            onChange={(event) => {
              setSelected([])
              setQuery(event.target.value)
            }}
            placeholder="筛选标题或 UP 主"
            aria-label="筛选稍后再看"
            className="h-7 w-full rounded border border-[var(--line)] bg-[var(--panel)] pl-7 pr-6 text-[12px] text-[var(--text-1)] outline-none placeholder:text-[var(--text-3)] focus:border-[var(--accent)] disabled:opacity-40"
          />
          {query ? (
            <button
              type="button"
              disabled={busy}
              aria-label="清除稍后再看筛选"
              title="清除稍后再看筛选"
              onClick={() => {
                setSelected([])
                setQuery('')
              }}
              className="t absolute right-1 flex h-5 w-5 items-center justify-center rounded-full text-[var(--text-3)] hover:bg-[var(--hover)] hover:text-[var(--text-1)] disabled:opacity-40"
            >
              <Icon name="close" size={11} />
            </button>
          ) : null}
        </div>
        {groups.length > 0 && (
          <Select label="待看清单" value={group} disabled={busy} onChange={value => { setGroup(value); setSelected([]) }}
            options={[{ value: '', label: '全部清单' }, ...groups.map(({ name }) => ({ value: name, label: name }))]} />
        )}
        {group && (
          <>
            <button
              type="button"
              disabled={busy}
              className={toolbarControl}
              onClick={() => {
                setRenamingGroup(group)
                setRenameDraft(group)
              }}
            >
              改名
            </button>
            <button
              type="button"
              disabled={busy}
              className={toolbarControl}
              onClick={() => deleteActiveGroup(group)}
            >
              删除清单
            </button>
          </>
        )}
        <Select label="稍后再看排序" value={sort} disabled={busy} onChange={setSort}
          options={[{ value: 'added', label: '添加顺序' }, { value: 'up', label: '按 UP 主' },
            { value: 'short', label: '时长从短到长' }, { value: 'long', label: '时长从长到短' }]} />
        <button type="button" aria-pressed={managing} disabled={busy} className={toolbarControl}
          onClick={() => { setManaging(!managing); setSelected([]) }}>{managing ? '完成' : '批量整理'}</button>
        {managing && <>
          <label className="flex items-center gap-1 text-[12px]">
            <input type="checkbox" checked={allSelected} disabled={busy || visible.length === 0}
              onChange={() => setSelected(allSelected ? [] : visible.map((track) => track.key))} />全选
          </label>
          <button type="button" className={toolbarControl} disabled={busy || !selected.length} onClick={() => setPicking(true)}>分到清单</button>
          <button type="button" className={toolbarControl} disabled={busy || !selected.length}
            onClick={() => setConfirm(selected)}>移除选中{selected.length ? `（${selected.length}）` : ''}</button>
          <button type="button" className={toolbarControl} disabled={busy || !finished.length}
            onClick={() => setConfirm(finished)}>清理已看完{finished.length ? `（${finished.length}）` : ''}</button>
        </>}
      </div>
      {picking && <WatchLaterGroupPicker groups={groups} onMove={moveSelected} onClose={() => setPicking(false)} />}
      <Modal
        open={renamingGroup !== null}
        onClose={() => setRenamingGroup(null)}
        title="修改清单名称"
        description={null}
        width="max-w-sm"
      >
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            renameActiveGroup()
          }}
        >
          <input
            autoFocus
            aria-label="清单名称"
            value={renameDraft}
            maxLength={32}
            onChange={(event) => setRenameDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && isImeComposing(event)) event.preventDefault()
            }}
            className="min-w-0 flex-1 rounded border border-[var(--line)] bg-[var(--panel)] px-3 py-2 text-[14px]"
          />
          <button
            type="submit"
            disabled={!renameDraft.trim()}
            className="rounded bg-[var(--accent-fill)] px-3 py-1 text-[13px] text-[var(--accent-on-fill)] disabled:opacity-40"
          >
            保存
          </button>
        </form>
      </Modal>
      <Modal open={confirm !== null} onClose={() => setConfirm(null)} title={`从稍后再看移除 ${confirm?.length ?? 0} 个视频？`}
        description="此操作会同步到 B 站账号。" width="max-w-sm">
        <div className="flex justify-end gap-2">
          <button type="button" className={toolbarControl} onClick={() => setConfirm(null)}>取消</button>
          <button type="button" className={toolbarControl} onClick={() => confirm && void remove(confirm)}>确认移除</button>
        </div>
      </Modal>
      {visible.length === 0 ? (
        <div className="flex items-center gap-3 rounded-[8px] border border-[var(--line)] bg-[var(--panel)] px-4 py-6 text-[13px] text-[var(--text-3)]">
          {needle ? `没有匹配「${query.trim()}」的待看视频。` : group ? `「${group}」中没有符合条件的视频。` : '这个时长没有待看。'}
          <button
            type="button"
            onClick={() => {
              setGroup('')
              setQuery('')
              setSelected([])
              setBucket('all')
            }}
            className="t text-[var(--accent)]"
          >
            查看全部
          </button>
        </div>
      ) : (
        <div className="overflow-hidden rounded-[8px] border border-[var(--line)] bg-[var(--panel)]">
          {virtualized ? (
            <div
              ref={virtual.listRef}
              onFocusCapture={virtual.onFocusCapture}
              onBlurCapture={virtual.onBlurCapture}
              className="relative"
              style={{ paddingTop: virtual.offsetTop, paddingBottom: virtual.offsetBottom }}
            >
              {renderedIndices.map((index) => {
                const track = visible[index]
                if (!track) return null
                const pinned = index === virtual.pinnedBefore || index === virtual.pinnedAfter
                return (
                  <WatchLaterVirtualItem
                    key={track.key}
                    index={index}
                    pinned={pinned}
                    top={pinned ? virtual.getItemOffset(index) : 0}
                    bordered={index < visible.length - 1}
                    measureElement={virtual.measureElement}
                  >
                    <WatchLaterRow
                      track={track}
                      index={index}
                      active={track.key === activeKey}
                      completed={completed.has(track.key)}
                      progress={progress[track.key]}
                      checked={managing ? selectedSet.has(track.key) : null}
                      disabled={busy}
                      onToggle={handleToggle}
                      onOpen={handleOpen}
                      onAuthor={handleAuthor}
                      onStart={handleStartRow}
                      onRemove={handleRemoveOne}
                    />
                  </WatchLaterVirtualItem>
                )
              })}
            </div>
          ) : (
            <div className="divide-y divide-[var(--line)]">
              {visible.map((track, index) => (
                <WatchLaterRow
                  key={track.key}
                  track={track}
                  index={index}
                  active={track.key === activeKey}
                  completed={completed.has(track.key)}
                  progress={progress[track.key]}
                  checked={managing ? selectedSet.has(track.key) : null}
                  disabled={busy}
                  onToggle={handleToggle}
                  onOpen={handleOpen}
                  onAuthor={handleAuthor}
                  onStart={handleStartRow}
                  onRemove={handleRemoveOne}
                />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

function WatchLaterVirtualItem({
  index,
  pinned,
  top,
  bordered,
  measureElement,
  children,
}: {
  index: number
  pinned: boolean
  top: number
  bordered: boolean
  measureElement: (index: number, node: HTMLElement | null) => void
  children: ReactNode
}) {
  const ref = useCallback((node: HTMLDivElement | null) => {
    measureElement(index, pinned ? null : node)
  }, [index, measureElement, pinned])
  return (
    <div
      ref={ref}
      data-virtual-index={index}
      className={bordered ? 'border-b border-[var(--line)]' : undefined}
      style={pinned ? { position: 'absolute', top, left: 0, right: 0 } : undefined}
    >
      {children}
    </div>
  )
}

const WatchLaterRow = memo(function WatchLaterRow({
  track,
  index,
  active,
  onOpen,
  onAuthor,
  onStart,
  onRemove, completed, progress, checked, disabled, onToggle,
}: {
  completed: boolean
  progress: WatchProgress | undefined
  checked: boolean | null
  disabled: boolean
  onToggle: (key: string) => void
  track: Track
  index: number
  active: boolean
  onOpen: (track: Track) => void
  onAuthor: (track: Track) => void
  onStart: (index: number, key: string) => void
  onRemove: (key: string) => void
}) {
  const resume = watchResume(progress)
  return (
    <div
      data-watchlater-row={track.key}
      className="group flex flex-wrap items-start gap-2.5 px-3 py-3 hover:bg-[var(--panel-alt)] sm:flex-nowrap sm:gap-3"
    >
      {checked !== null && <input type="checkbox" aria-label={`选择 ${track.title}`} checked={checked}
        disabled={disabled} onChange={() => onToggle(track.key)} className="self-center" />}
      <button
        type="button"
        onClick={() => onOpen(track)}
        data-focus-id={`card:${track.key}`}
        aria-label={`观看 ${track.title}`}
        className="relative aspect-video w-[116px] shrink-0 overflow-hidden rounded-[6px] bg-[var(--panel-alt)] sm:w-[168px]"
      >
        <Cover cover={track.cover} title={track.title} width={220} className="h-full w-full" />
        {track.duration_ms ? (
          <span className="num absolute bottom-1 right-1 rounded-[2px] bg-black/70 px-1 text-[11px] leading-4 text-white">
            {formatTime(track.duration_ms)}
          </span>
        ) : null}
      </button>

      <div className="min-w-0 flex-1 py-0.5">
        <button
          type="button"
          onClick={() => onOpen(track)}
          className={[
            'line-clamp-2 text-left text-[15px] font-medium leading-[22px]',
            active ? 'text-[var(--accent)]' : 'text-[var(--text-1)]',
          ].join(' ')}
        >
          {track.title}
        </button>
        <div className="mt-1 flex min-w-0 items-center gap-1.5 text-[13px] text-[var(--text-3)]">
          <span className="shrink-0 rounded-[3px] border border-[var(--line)] px-1 text-[11px] leading-[15px]">
            UP
          </span>
          <button
            type="button"
            onClick={() => onAuthor(track)}
            data-focus-id={`later-author:${track.key}`}
            className="min-w-0 truncate text-left hover:text-[var(--accent-strong-hover)]"
          >
            {track.artist}
          </button>
        </div>
        <TrackDirectory track={track} />
        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-[var(--text-3)]">
          {track.duration_ms ? null : <span>时长未知</span>}
          {completed ? <span>已看完</span> : resume ? (
            // 分 P 号已经在封面书脊上，这里只留时间，避免同一行说两遍。
            <span className="num">从 {formatTime(resume.position_ms)} 继续</span>
          ) : null}
        </div>
      </div>

      <div className="flex w-full shrink-0 items-center justify-end gap-2 sm:w-auto sm:self-center">
        <button
          type="button"
          onClick={() => onStart(index, track.key)}
          data-focus-id={`later-start:${track.key}`}
          className="t press rounded-[4px] px-2 py-1 text-[12.5px] text-[var(--text-3)] opacity-0 hover:bg-[var(--panel)] hover:text-[var(--accent)] focus-visible:opacity-100 group-hover:opacity-100 max-md:opacity-100"
        >
          从这里连续观看
        </button>
        <button
          type="button"
          aria-label={`移除 ${track.title}`}
          title="从稍后再看移除"
          onClick={() => onRemove(track.key)}
          disabled={disabled}
          className="t press flex h-8 w-8 items-center justify-center rounded-[4px] text-[var(--text-2)] hover:bg-[var(--panel)] hover:text-[var(--danger)]"
        >
          <Icon name="close" size={12} />
        </button>
      </div>
    </div>
  )
})
