import { PageError } from '../../shared/ui/PageError'
import type { WireError } from '../../shared/lib/contract'
import { isFinished } from '../../shared/lib/playbackProgress'
import { Icon } from '../../shared/ui/Icon'
import { reportActionError } from '../../shared/lib/actionError'
import { toastDone } from '../../app/notice'
import { PERSONAL_NAV } from '../../app/personalNavigation'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { toWireError } from '../../shared/lib/errors'
import * as ipc from '../../shared/lib/ipc'
import { EmptyState } from '../../shared/ui/EmptyState'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { Cover } from '../../shared/ui/Cover'
import { useAppStore } from '../../app/appStore'
import { usePlayerStore } from '../player/playerStore'
import { PageTitle } from '../../shared/ui/PageTitle'
import { AnchoredPanel, type Anchor } from '../../shared/ui/AnchoredPanel'
import { historyProgress, type HistoryProgress as SavedProgress } from '../tracks/historyProgress'
import { knownPageCount } from '../tracks/pageSpineLabel'
import { formatTime } from '../../shared/lib/format'
import { watchViewForTrack } from '../../shared/lib/watchTarget'
import { useVirtualWindow } from '../../shared/ui/useVirtualWindow'

const HISTORY_PAGE = 60
/** 超过此行数切窗口化；100 行以内保留完整分组 DOM，兼顾既有测试与轻量滚动。 */
const VIRTUAL_THRESHOLD = 100
const HISTORY_ROW_HEIGHT = 79
const HISTORY_FIRST_HEADER_HEIGHT = 34
const HISTORY_HEADER_HEIGHT = 58

type Entry = import('../../shared/lib/ipc').HistoryEntry
type HistoryGroup = { key: string; label: string; items: Entry[] }
type HistoryListItem =
  | { kind: 'header'; key: string; label: string; first: boolean }
  | { kind: 'row'; key: string; entry: Entry; groupKey: string; indexInGroup: number }

/** 按会话记住这一屏：从别处回到历史时，页数、位置和焦点都要原样回来。 */
const historyMemory: {
  entries: Entry[]
  cursor: { played_at: number; id: number } | null
  hasMore: boolean
  scrollTop: number
  focusKey: string | null
} = { entries: [], cursor: null, hasMore: true, scrollTop: 0, focusKey: null }

/**
 * 播放历史。数据来自 SQLite 的 history 表，是真正播过的记录。
 *
 * 伪造一份「最近播放」很容易，但那不是历史——历史必须由播放动作写入。
 */
export function HistoryView() {
  const restored = historyMemory.entries.length > 0
  const [entries, setEntries] = useState<Entry[] | null>(restored ? historyMemory.entries : null)
  const [error, setError] = useState<WireError | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [confirmingClear, setConfirmingClear] = useState(false)
  const [filter, setFilter] = useState('')
  const [hasMore, setHasMore] = useState(restored ? historyMemory.hasMore : true)
  const navigate = useAppStore((state) => state.navigate)
  const [loadingMore, setLoadingMore] = useState(false)
  /** 下一页从这一条之后取：播放过的条目会跳到最前，offset 会重复或漏项。 */
  const [cursor, setCursor] = useState<{ played_at: number; id: number } | null>(
    restored ? historyMemory.cursor : null,
  )
  const activeKey = usePlayerStore((state) => state.snapshot?.track?.key ?? null)
  const isPlaying = usePlayerStore((state) => state.snapshot?.phase === 'playing')
  const scrollerRef = useRef<HTMLDivElement | null>(null)
  const focusPending = useRef(restored)
  /** 回来时要落到的位置。刷新第一页会重排列表，不能让它把这次恢复冲掉。 */
  const restoreScrollTop = useRef(restored ? historyMemory.scrollTop : 0)
  const restoreScrollPending = useRef(restored)
  const emptyFocusPending = useRef(true)
  const emptyRef = useRef<HTMLDivElement | null>(null)
  const entriesRef = useRef<Entry[]>(historyMemory.entries)
  const hasMoreRef = useRef(historyMemory.hasMore)
  /** 本地删改/翻页的次数：异步合并在返回时据此判断列表是否已经被改过。 */
  const revision = useRef(0)
  const loadGen = useRef(0)
  const loadingMoreToken = useRef(0)
  const mountedRef = useRef(true)
  const refreshTimer = useRef<number | null>(null)
  /** 删掉当前焦点所在的一行之后，把焦点交给下一行；null 表示没有相邻行。 */
  const focusRequest = useRef<{ key: string | null } | null>(null)
  /** 窗口化模式下目标行尚未挂载时，等下一次提交后再把焦点落过去。 */
  const pendingFocusKey = useRef<string | null>(null)

  const applyFirstPage = useCallback(async (list: Entry[], gen: number): Promise<void> => {
    // 回来时先刷新第一页：这段时间播过的新歌、改过的进度都要反映出来。
    // 旧尾巴只有在和第一页接得上时才拼回去，中间隔着新记录就宁可重来。
    const remembered = entriesRef.current
    const startRevision = revision.current
    const merged = await mergeFirstPage(remembered, list)
    if (gen !== loadGen.current || revision.current !== startRevision) return
    setError(null)
    if (merged === null) {
      entriesRef.current = list
      setEntries(list)
      const last = list[list.length - 1]
      setCursor(last ? { played_at: last.played_at, id: last.id } : null)
      setHasMore(list.length === HISTORY_PAGE)
      return
    }
    entriesRef.current = merged
    setEntries(merged)
    const last = merged[merged.length - 1]
    setCursor(last ? { played_at: last.played_at, id: last.id } : null)
    setHasMore(merged.length > list.length ? hasMoreRef.current : list.length === HISTORY_PAGE)
  }, [])

  useEffect(() => {
    const gen = ++loadGen.current
    loadingMoreToken.current += 1
    setLoadingMore(false)
    setError(null)
    void ipc
      .libraryHistoryTimed(HISTORY_PAGE)
      .then((list) => {
        if (gen !== loadGen.current) return
        return applyFirstPage(list, gen)
      })
      .catch((e) => {
        if (gen === loadGen.current) setError(toWireError(e))
      })
    return () => {
      loadGen.current += 1
    }
  }, [applyFirstPage, attempt])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      loadGen.current += 1
      if (refreshTimer.current !== null) {
        window.clearTimeout(refreshTimer.current)
        refreshTimer.current = null
      }
    }
  }, [])

  useEffect(() => {
    historyMemory.entries = entries ?? []
    historyMemory.cursor = cursor
    historyMemory.hasMore = hasMore
    entriesRef.current = entries ?? []
    hasMoreRef.current = hasMore
  }, [entries, cursor, hasMore])

  const needle = filter.trim().toLocaleLowerCase()
  const filtering = needle.length > 0
  const filteringRef = useRef(filtering)
  filteringRef.current = filtering
  const needleRef = useRef(needle)
  needleRef.current = needle

  const filteredEntries = useMemo(() => {
    if (entries === null) return null
    if (!filtering) return entries
    return entries.filter(
      (entry) =>
        entry.track.title.toLocaleLowerCase().includes(needle) ||
        entry.track.artist.toLocaleLowerCase().includes(needle),
    )
  }, [entries, filtering, needle])

  // 按自然日分组：今天 / 昨天 / 更早。B 站的历史就是这么分的。
  const { groups, flatItems, rowIndexByKey, groupKeysMap } = useMemo(() => {
    if (filteredEntries === null) {
      return {
        groups: [] as HistoryGroup[],
        flatItems: [] as HistoryListItem[],
        rowIndexByKey: new Map<string, number>(),
        groupKeysMap: new Map<string, string[]>(),
      }
    }
    const startOfDay = (ms: number): number => {
      const d = new Date(ms)
      d.setHours(0, 0, 0, 0)
      return d.getTime()
    }
    const today = startOfDay(Date.now())
    const year = new Date(today).getFullYear()
    const buckets = new Map<string, HistoryGroup>()
    for (const entry of filteredEntries) {
      const day = startOfDay(entry.played_at)
      const date = new Date(day)
      const key = `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
      const label =
        day === today
          ? '今天'
          : day === today - 86_400_000
            ? '昨天'
            : date.getFullYear() === year
              ? `${date.getMonth() + 1} 月 ${date.getDate()} 日`
              : `${date.getFullYear()} 年 ${date.getMonth() + 1} 月 ${date.getDate()} 日`
      const bucket = buckets.get(key)
      if (bucket) bucket.items.push(entry)
      else buckets.set(key, { key, label, items: [entry] })
    }
    const nextGroups = [...buckets.values()]
    const nextFlat: HistoryListItem[] = []
    const nextRowIndex = new Map<string, number>()
    const nextGroupKeys = new Map<string, string[]>()
    for (let gi = 0; gi < nextGroups.length; gi += 1) {
      const group = nextGroups[gi]!
      nextFlat.push({ kind: 'header', key: `h:${group.key}`, label: group.label, first: gi === 0 })
      const keys = new Array<string>(group.items.length)
      for (let i = 0; i < group.items.length; i += 1) {
        const entry = group.items[i]!
        keys[i] = entry.track.key
        nextRowIndex.set(entry.track.key, nextFlat.length)
        nextFlat.push({
          kind: 'row',
          key: `r:${entry.id}`,
          entry,
          groupKey: group.key,
          indexInGroup: i,
        })
      }
      nextGroupKeys.set(group.key, keys)
    }
    return {
      groups: nextGroups,
      flatItems: nextFlat,
      rowIndexByKey: nextRowIndex,
      groupKeysMap: nextGroupKeys,
    }
  }, [filteredEntries])

  const groupKeysRef = useRef(groupKeysMap)
  groupKeysRef.current = groupKeysMap

  const virtualized = filteredEntries !== null && filteredEntries.length > VIRTUAL_THRESHOLD
  const getItemHeight = useCallback(
    (index: number) => {
      const item = flatItems[index]
      if (!item) return HISTORY_ROW_HEIGHT
      return item.kind === 'header'
        ? item.first ? HISTORY_FIRST_HEADER_HEIGHT : HISTORY_HEADER_HEIGHT
        : HISTORY_ROW_HEIGHT
    },
    [flatItems],
  )
  const getItemKey = useCallback((index: number) => flatItems[index]?.key ?? index, [flatItems])

  const virtual = useVirtualWindow({
    count: flatItems.length,
    enabled: virtualized,
    scrollRef: scrollerRef,
    itemHeight: HISTORY_ROW_HEIGHT,
    getItemHeight,
    getItemKey,
    overscan: 6,
    offsetKey: `${confirmingClear}:${filtering}:${error !== null}`,
  })

  const focusVirtualRow = useCallback(
    (box: HTMLElement, key: string | null, mode: 'anchor' | 'reveal'): void => {
      const fallbackIndex = flatItems.findIndex((item) => item.kind === 'row')
      const targetIndex = (key !== null ? rowIndexByKey.get(key) : undefined) ?? (fallbackIndex >= 0 ? fallbackIndex : undefined)
      if (targetIndex === undefined) {
        box.focus({ preventScroll: true })
        return
      }
      const targetItem = flatItems[targetIndex]
      const targetKey = targetItem?.kind === 'row' ? targetItem.entry.track.key : null
      if (!targetKey) {
        box.focus({ preventScroll: true })
        return
      }
      historyMemory.focusKey = targetKey
      virtual.scrollToIndex(targetIndex, mode === 'anchor' ? 'start' : 'nearest', 8)
      historyMemory.scrollTop = box.scrollTop
      const mounted = [...box.querySelectorAll<HTMLElement>('[data-history-row]')]
        .find((element) => element.dataset.key === targetKey)
        ?.querySelector<HTMLElement>('button[data-history-play]')
      if (mounted) {
        pendingFocusKey.current = null
        mounted.focus({ preventScroll: true })
      } else {
        pendingFocusKey.current = targetKey
      }
    },
    [flatItems, rowIndexByKey, virtual.scrollToIndex],
  )

  /** 回到历史时把上次看的那一行放回视口顶部，不依赖滚动事件有没有送达。 */
  const restoreScroll = useCallback((box: HTMLElement): void => {
    const key = historyMemory.focusKey
    if (key) {
      if (virtualized) focusVirtualRow(box, key, 'anchor')
      else focusRow(box, key, 'anchor')
    } else {
      box.scrollTop = restoreScrollTop.current
      if (virtualized) virtual.syncFromDom()
    }
    historyMemory.scrollTop = box.scrollTop
  }, [focusVirtualRow, virtual.syncFromDom, virtualized])

  useLayoutEffect(() => {
    const box = scrollerRef.current
    if (!box) return
    if (focusPending.current) {
      focusPending.current = false
      restoreScroll(box)
      return
    }
    // 刷新第一页会换掉一批行，列表高度变化可能把 scrollTop 夹回 0；提交后再落一次。
    if (!restoreScrollPending.current) return
    restoreScrollPending.current = false
    restoreScroll(box)
  }, [entries, restoreScroll])

  useLayoutEffect(() => {
    const request = focusRequest.current
    const box = scrollerRef.current
    if (!request || !box) return
    focusRequest.current = null
    if (virtualized) focusVirtualRow(box, request.key, 'reveal')
    else focusRow(box, request.key, 'reveal')
  }, [entries, focusVirtualRow, virtualized])

  // 窗口化滚动跳转后，目标行挂载完成时把焦点交上去。
  useLayoutEffect(() => {
    const targetKey = pendingFocusKey.current
    const box = scrollerRef.current
    if (!targetKey || !box) return
    const target = [...box.querySelectorAll<HTMLElement>('[data-history-row]')]
      .find((element) => element.dataset.key === targetKey)
      ?.querySelector<HTMLElement>('button[data-history-play]')
    if (!target) return
    pendingFocusKey.current = null
    target.focus({ preventScroll: true })
  }, [flatItems, virtual.startIndex, virtual.endIndex])

  // 空态没有行可聚焦：删到一条不剩、清空、或重新进入空历史时把焦点收在它身上。
  // 等一帧再落焦点：点击导航按钮的默认聚焦发生在本轮渲染之后，抢在它前面会被覆盖。
  useEffect(() => {
    if (entries === null || entries.length > 0) return
    if (!emptyFocusPending.current && !focusRequest.current) return
    focusRequest.current = null
    pendingFocusKey.current = null
    emptyFocusPending.current = false
    const timer = window.setTimeout(() => emptyRef.current?.focus(), 0)
    return () => window.clearTimeout(timer)
  }, [entries])

  /** 再取一页更早的记录。用上一页最旧一条的 (played_at, id) 作边界。 */
  const loadOlder = async (): Promise<void> => {
    if (!cursor || loadingMore) return
    const gen = ++loadGen.current
    const token = ++loadingMoreToken.current
    setLoadingMore(true)
    try {
      const older = await ipc.libraryHistoryTimed(HISTORY_PAGE, cursor)
      if (!mountedRef.current || gen !== loadGen.current) return
      revision.current += 1
      setEntries((prev) => {
        const seen = new Set((prev ?? []).map((entry) => entry.track.key))
        const next = [...(prev ?? []), ...older.filter((entry) => !seen.has(entry.track.key))]
        entriesRef.current = next
        return next
      })
      const last = older[older.length - 1]
      if (last) setCursor({ played_at: last.played_at, id: last.id })
      setHasMore(older.length === HISTORY_PAGE)
    } catch (e) {
      if (mountedRef.current && gen === loadGen.current) reportActionError('加载更早记录', e)
    } finally {
      if (mountedRef.current && token === loadingMoreToken.current) setLoadingMore(false)
    }
  }

  /** 删掉一首歌的全部历史。 */
  const removeOne = useCallback(async (key: string): Promise<boolean> => {
    try {
      await ipc.historyDelete(key)
      historyMemory.entries = historyMemory.entries.filter((entry) => entry.track.key !== key)
      if (!mountedRef.current) return true
      revision.current += 1
      loadGen.current += 1
      if (refreshTimer.current !== null) {
        window.clearTimeout(refreshTimer.current)
        refreshTimer.current = null
      }
      const list = entriesRef.current
      const isFiltering = filteringRef.current
      const query = needleRef.current
      const visibleList = isFiltering
        ? list.filter(
            (entry) =>
              entry.track.title.toLocaleLowerCase().includes(query) ||
              entry.track.artist.toLocaleLowerCase().includes(query),
          )
        : list
      const index = visibleList.findIndex((entry) => entry.track.key === key)
      const nextVisible = visibleList.filter((e) => e.track.key !== key)
      const next = list.filter((e) => e.track.key !== key)
      entriesRef.current = next
      focusRequest.current = { key: nextVisible[index]?.track.key ?? nextVisible[index - 1]?.track.key ?? null }
      if (next.length === 0 && hasMoreRef.current) {
        // 已加载的删光了，但数据源还有更早的记录：先清掉已删条目再重读一页，
        // 即使补页失败也不让已删记录留在屏幕上。
        const token = ++loadingMoreToken.current
        const gen = ++loadGen.current
        setEntries(null)
        setLoadingMore(true)
        try {
          const refilled = await ipc.libraryHistoryTimed(HISTORY_PAGE)
          if (!mountedRef.current || gen !== loadGen.current) return true
          entriesRef.current = refilled
          setEntries(refilled)
          const last = refilled[refilled.length - 1]
          setCursor(last ? { played_at: last.played_at, id: last.id } : null)
          setHasMore(refilled.length === HISTORY_PAGE)
        } catch (loadError) {
          if (mountedRef.current && gen === loadGen.current) {
            setError(toWireError(loadError))
            reportActionError('加载更早记录', loadError)
          }
        } finally {
          if (mountedRef.current && token === loadingMoreToken.current) setLoadingMore(false)
        }
      } else {
        setEntries((prev) => {
          const updated = (prev ?? []).filter((entry) => entry.track.key !== key)
          entriesRef.current = updated
          return updated
        })
      }
      return true
    } catch (e) {
      focusRequest.current = null
      if (mountedRef.current) reportActionError('删除记录', e)
      return false
    }
  }, [])

  const handlePlay = useCallback(
    (entry: Entry, groupKey: string, indexInGroup: number, resume: ipc.PlaybackResume): void => {
      const keys = groupKeysRef.current.get(groupKey) ?? [entry.track.key]
      const playGen = loadGen.current
      void usePlayerStore
        .getState()
        .playContext(keys, indexInGroup, resume)
        .then(() => {
          if (!mountedRef.current || loadGen.current !== playGen) return
          // 这一条刚被播过，played_at 和进度都变了；把第一页拉回来，
          // 它会按真实记录挪到「今天」。
          // 历史由引擎的 watchdog 写入，等它落库再拉一次，并盯住这一行。
          if (refreshTimer.current !== null) window.clearTimeout(refreshTimer.current)
          refreshTimer.current = window.setTimeout(() => {
            refreshTimer.current = null
            if (!mountedRef.current || loadGen.current !== playGen) return
            // 用户可能已经换了目标（点别的行、点封面、去侧栏）；
            // 只有播放器还停在这一条、焦点也没离开这一行时才交回来。
            const active = document.activeElement as HTMLElement | null
            const scope = active?.closest<HTMLElement>('[data-history-row]')
            const mine =
              usePlayerStore.getState().snapshot?.track?.key === entry.track.key &&
              historyMemory.focusKey === entry.track.key &&
              (active === null ||
                active === document.body ||
                scope?.dataset.key === entry.track.key)
            if (mine) {
              focusRequest.current = { key: entry.track.key }
            }
            const gen = ++loadGen.current
            void ipc
              .libraryHistoryTimed(HISTORY_PAGE)
              .then((list) => {
                if (mountedRef.current && gen === loadGen.current) return applyFirstPage(list, gen)
              })
              .catch((cause) => {
                if (mountedRef.current && gen === loadGen.current) setError(toWireError(cause))
              })
          }, 900)
        })
    },
    [applyFirstPage],
  )

  const handleWatch = useCallback(
    (track: Entry['track'], page: number, atMs?: number): void => {
      const target = watchViewForTrack(track, { page, atMs })
      if (target) navigate(target)
    },
    [navigate],
  )

  const [clearing, setClearing] = useState(false)
  const clearingRef = useRef(false)
  /** 清空全部历史。 */
  const clearAll = async (): Promise<void> => {
    if (clearingRef.current) return
    clearingRef.current = true
    setClearing(true)
    try {
      await ipc.historyClear()
      historyMemory.entries = []
      historyMemory.cursor = null
      historyMemory.hasMore = false
      historyMemory.focusKey = null
      if (!mountedRef.current) return
      entriesRef.current = []
      hasMoreRef.current = false
      revision.current += 1
      loadGen.current += 1
      loadingMoreToken.current += 1
      setLoadingMore(false)
      if (refreshTimer.current !== null) {
        window.clearTimeout(refreshTimer.current)
        refreshTimer.current = null
      }
      focusRequest.current = { key: null }
      pendingFocusKey.current = null
      setEntries([])
      setCursor(null)
      setHasMore(false)
      setError(null)
      setConfirmingClear(false)
      toastDone('历史已清空')
    } catch (e) {
      if (mountedRef.current) reportActionError('清空历史', e)
    } finally {
      clearingRef.current = false
      if (mountedRef.current) setClearing(false)
    }
  }

  if (error && !entries?.length) {
    return <PageError title="读取历史失败" error={error} retry={() => setAttempt(n => n + 1)} />
  }
  if (entries === null) return <BiliLoader label="正在取历史…" />
  if (entries.length === 0) {
    return (
      <div
        ref={emptyRef}
        tabIndex={-1}
        data-history-empty
        className="rounded-[8px] outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
      >
        <EmptyState
          mascot="heart"
          icon="clock"
          title="还没有播放记录"
          detail="播过的视频和歌曲会自动记在这里。"
          action={{ label: '去发现', onClick: () => navigate({ kind: 'home' }) }}
        />
      </div>
    )
  }

  const renderedIndices: number[] = []
  if (virtualized) {
    if (virtual.pinnedBefore !== null) renderedIndices.push(virtual.pinnedBefore)
    for (let i = virtual.startIndex; i < virtual.endIndex; i += 1) renderedIndices.push(i)
    if (virtual.pinnedAfter !== null) renderedIndices.push(virtual.pinnedAfter)
  }

  return (<>
    {error && <PageError inline title="读取历史失败" error={error} retry={() => setAttempt(n => n + 1)} />}
    <div
      ref={scrollerRef}
      id="scroll-main"
      tabIndex={-1}
      onScroll={(event) => {
        const top = event.currentTarget.scrollTop
        historyMemory.scrollTop = top
        virtual.onScroll(top)
      }}
      onFocusCapture={(event) => {
        const key = (event.target as HTMLElement).closest<HTMLElement>('[data-history-row]')?.dataset.key
        // 焦点停在「加载更早记录」这类控件上时，保留上一行的锚点。
        if (key) historyMemory.focusKey = key
      }}
      className="min-h-0 flex-1 overflow-y-auto px-4 pb-10 pt-6 md:px-8"
    >
      <PageTitle
        action={
          confirmingClear ? (
            <div className="flex items-center gap-2">
              <span className="text-[12px] text-[var(--text-3)]">清空后无法恢复</span>
              <button
                type="button"
                disabled={clearing}
                aria-busy={clearing || undefined}
                onClick={() => void clearAll()}
                className="bili-press rounded-[6px] bg-[var(--danger)] px-3 py-1 text-[13px] text-[var(--status-on-fill)] hover:opacity-90 disabled:opacity-50"
              >
                {clearing ? '清空中…' : '清空'}
              </button>
              <button
                type="button"
                disabled={clearing}
                onClick={() => setConfirmingClear(false)}
                className="bili-press rounded-[6px] border border-[var(--line)] px-3 py-1 text-[13px] text-[var(--text-2)] hover:text-[var(--text-1)] disabled:opacity-50"
              >
                取消
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmingClear(true)}
              className="bili-press rounded-[6px] border border-[var(--line)] px-3 py-1 text-[13px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
            >
              清空历史
            </button>
          )
        }
      >
        {PERSONAL_NAV.history.label}
      </PageTitle>

      <div className="mb-3 flex items-center gap-2">
        <div className="relative flex w-full max-w-[280px] items-center">
          <Icon name="search" size={14} className="pointer-events-none absolute left-2.5 text-[var(--text-3)]" />
          <input
            value={filter}
            onChange={(event) => setFilter(event.target.value)}
            placeholder="筛选播放历史"
            aria-label="筛选播放历史"
            className="h-8 w-full rounded-[6px] border border-[var(--line)] bg-[var(--panel)] pl-8 pr-7 text-[13px] text-[var(--text-1)] outline-none placeholder:text-[var(--text-3)] focus:border-[var(--accent)]"
          />
          {filter ? (
            <button
              type="button"
              aria-label="清除历史筛选"
              title="清除历史筛选"
              onClick={() => setFilter('')}
              className="t absolute right-1.5 flex h-5 w-5 items-center justify-center rounded-full text-[var(--text-3)] hover:bg-[var(--hover)] hover:text-[var(--text-1)]"
            >
              <Icon name="close" size={11} />
            </button>
          ) : null}
        </div>
        {filtering ? (
          <span className="num text-[12px] text-[var(--text-3)]">
            匹配 {filteredEntries?.length ?? 0}/{entries.length} 条
          </span>
        ) : null}
      </div>

      {filtering && groups.length === 0 ? (
        <div className="flex items-center gap-3 rounded-[8px] border border-[var(--line)] bg-[var(--panel)] px-4 py-6 text-[13px] text-[var(--text-3)]">
          {hasMore
            ? `已加载的 ${entries.length} 条记录中没有匹配「${filter.trim()}」的历史记录。`
            : `没有匹配「${filter.trim()}」的历史记录。`}
          <button
            type="button"
            onClick={() => setFilter('')}
            className="t text-[var(--accent)] hover:underline"
          >
            清除筛选
          </button>
        </div>
      ) : null}

      {virtualized ? (
        <div
          ref={virtual.listRef}
          onFocusCapture={virtual.onFocusCapture}
          onBlurCapture={virtual.onBlurCapture}
          className="relative mb-6"
          style={{ paddingTop: virtual.offsetTop, paddingBottom: virtual.offsetBottom }}
        >
          {renderedIndices.map((itemIndex) => {
            const item = flatItems[itemIndex]
            if (!item) return null
            const pinned = itemIndex === virtual.pinnedBefore || itemIndex === virtual.pinnedAfter
            return (
              <VirtualItem
                key={item.key}
                index={itemIndex}
                pinned={pinned}
                top={pinned ? virtual.getItemOffset(itemIndex) : 0}
                measureElement={virtual.measureElement}
              >
                {item.kind === 'header' ? (
                  <div className={item.first ? 'border-b border-hairline pb-3' : 'border-b border-hairline pb-3 pt-6'}>
                    <h2 className="text-[15px] font-medium text-[var(--text-1)]">{item.label}</h2>
                  </div>
                ) : (
                  <HistoryRow
                    entry={item.entry}
                    groupKey={item.groupKey}
                    indexInGroup={item.indexInGroup}
                    active={item.entry.track.key === activeKey}
                    playing={item.entry.track.key === activeKey && isPlaying}
                    onPlay={handlePlay}
                    onWatch={handleWatch}
                    onDelete={removeOne}
                  />
                )}
              </VirtualItem>
            )
          })}
        </div>
      ) : (
        groups.map((group) => (
          <section key={group.key} className="mb-6">
            <div className="mb-3">
              <h2 className="text-[15px] font-medium text-[var(--text-1)]">{group.label}</h2>
            </div>
            <div className="border-t border-hairline">
              {group.items.map((entry, index) => (
                <HistoryRow
                  key={entry.id}
                  entry={entry}
                  groupKey={group.key}
                  indexInGroup={index}
                  active={entry.track.key === activeKey}
                  playing={entry.track.key === activeKey && isPlaying}
                  onPlay={handlePlay}
                  onWatch={handleWatch}
                  onDelete={removeOne}
                />
              ))}
            </div>
          </section>
        ))
      )}
      {hasMore ? (
        <div className="flex justify-center pb-6 pt-1">
          <button
            type="button"
            onClick={() => void loadOlder()}
            disabled={loadingMore}
            className="bili-press rounded-[6px] border border-[var(--line)] px-4 py-2 text-[14px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-50"
          >
            {loadingMore ? '加载中…' : '加载更早记录'}
          </button>
        </div>
      ) : null}
    </div>
  </>)
}

function VirtualItem({
  index,
  pinned,
  top,
  measureElement,
  children,
}: {
  index: number
  pinned: boolean
  top: number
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
      style={pinned ? { position: 'absolute', top, left: 0, right: 0 } : undefined}
    >
      {children}
    </div>
  )
}

const HistoryRow = memo(function HistoryRow({
  entry,
  groupKey,
  indexInGroup,
  active,
  playing,
  onPlay,
  onWatch,
  onDelete,
}: {
  entry: Entry
  groupKey: string
  indexInGroup: number
  active: boolean
  playing: boolean
  onPlay: (entry: Entry, groupKey: string, indexInGroup: number, resume: ipc.PlaybackResume) => void
  onWatch: (track: Entry['track'], page: number, atMs?: number) => void
  onDelete: (key: string) => Promise<boolean>
}) {
  const [anchor, setAnchor] = useState<Anchor | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  const title = entry.track.title
  const saved = useMemo(() => historyProgress(entry), [entry])
  const canWatch = useMemo(() => watchViewForTrack(entry.track) !== null, [entry.track])
  const finished = isFinished(saved.position, saved.duration)
  const action = finished ? '从头播放' : '继续播放'
  const showPage = saved.page > 1 || (knownPageCount(entry.track.key, entry.track.pages) ?? 0) > 1
  const start = () => onPlay(entry, groupKey, indexInGroup, { page: saved.page, position_ms: finished ? 0 : saved.position })

  return (
    <article
      data-history-row
      data-key={entry.track.key}
      data-played-at={entry.played_at}
      data-position-ms={saved.position}
      aria-current={active ? 'true' : undefined}
      className={[
        'group flex items-center gap-3 border-b border-hairline px-2 py-3 transition-colors hover:bg-[var(--ga0)]',
        active ? 'bg-[var(--accent-soft)]' : '',
      ].join(' ')}
    >
      <time className="num hidden w-12 shrink-0 font-mono text-[12px] text-[var(--text-2)] sm:block">
        {playedClock(entry.played_at)}
      </time>
      <div
        aria-hidden="true"
        onClick={start}
        title={`${action} ${title}`}
        className="relative h-12 w-20 shrink-0 cursor-pointer overflow-hidden rounded-[4px] border border-[var(--line)] sm:h-[54px] sm:w-24"
      >
        <Cover cover={entry.track.cover} title={title} width={192} className="h-full w-full" />
      </div>
      <div className="min-w-0 flex-1">
        <time className="num mb-0.5 block font-mono text-[11px] text-[var(--text-3)] sm:hidden">
          {playedClock(entry.played_at)}
        </time>
        <button
          type="button"
          data-history-play
          onClick={start}
          aria-label={`${action} ${title}`}
          className={[
            'block w-full truncate text-left text-[14px]',
            active ? 'text-[var(--accent)]' : 'text-[var(--text-1)] group-hover:text-[var(--accent-strong)]',
          ].join(' ')}
          title={title}
        >
          {title}
        </button>
        <div className="mt-0.5 flex min-w-0 items-center gap-2 text-[12px] text-[var(--text-2)]">
          {showPage && <span className="num shrink-0">P{saved.page}</span>}
          <span className="truncate">{entry.track.artist}</span>
          {active && playing ? <span className="shrink-0 text-[var(--accent)]">正在播放</span> : null}
        </div>
        <div className="sm:hidden">
          <HistoryProgress saved={saved} live={active} playing={playing} />
        </div>
      </div>
      <div className="hidden w-[140px] shrink-0 sm:block">
        <HistoryProgress saved={saved} live={active} playing={playing} />
      </div>
      {canWatch ? (
        <button
          type="button"
          aria-label={`观看视频 ${title}`}
          title="观看视频"
          onClick={() => onWatch(entry.track, saved.page, finished ? 0 : saved.position > 0 ? saved.position : undefined)}
          className="t press flex h-8 w-8 shrink-0 items-center justify-center rounded-[4px] text-[var(--text-3)] hover:bg-[var(--panel-raised)] hover:text-[var(--accent)]"
        >
          <Icon name="biliTv" size={14} />
        </button>
      ) : null}
      <button
        ref={triggerRef}
        type="button"
        aria-label={`更多操作 ${title}`}
        aria-haspopup="dialog"
        aria-expanded={anchor !== null}
        title="更多操作"
        onClick={(event) => {
          if (anchor) {
            setAnchor(null)
            return
          }
          const rect = event.currentTarget.getBoundingClientRect()
          setAnchor({
            trigger: event.currentTarget,
            left: Math.max(8, Math.min(rect.right - 160, window.innerWidth - 168)),
            top: rect.bottom + 4,
            anchorTop: rect.top,
          })
        }}
        className="t press -mr-1.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-[4px] text-[var(--text-3)] hover:bg-[var(--panel-raised)] hover:text-[var(--text-1)]"
      >
        <span aria-hidden className="text-[16px] leading-none">⋯</span>
      </button>
      <AnchoredPanel anchor={anchor} onClose={() => setAnchor(null)} label="历史记录操作" width={160}>
        <button
          type="button"
          onClick={() => {
            setAnchor(null)
            void onDelete(entry.track.key).then((ok) => {
              if (!ok) triggerRef.current?.focus({ preventScroll: true })
            })
          }}
          className="flex w-full items-center gap-2 rounded-[6px] px-2 py-2 text-left text-[13px] text-[var(--danger)] hover:bg-[var(--panel-raised)]"
        >
          <Icon name="close" size={13} />
          删除这条记录
        </button>
      </AnchoredPanel>
    </article>
  )
})

function HistoryProgress({ saved, live, playing }: { saved: SavedProgress; live: boolean; playing: boolean }) {
  if (live) return <LiveHistoryProgress playing={playing} />
  return <ProgressLine position={saved.position} duration={saved.duration} finished={isFinished(saved.position, saved.duration)} />
}

function LiveHistoryProgress({ playing }: { playing: boolean }) {
  const { position_ms, duration_ms } = usePlayerStore((state) => state.progress)
  return <ProgressLine position={position_ms} duration={duration_ms} finished={!playing && isFinished(position_ms, duration_ms)} />
}

function ProgressLine({ position, duration, finished }: { position: number; duration: number; finished: boolean }) {
  if (!(position > 0)) return null
  const ratio = duration > 0 ? Math.min(1, position / duration) : null
  return (
    <div data-history-progress className="mt-1.5 min-w-0">
      <div className="num text-[12px] text-[var(--text-2)]">
        {finished ? '已播完' : `播至 ${formatTime(position)}`}
      </div>
      {ratio !== null ? (
        <div className="mt-1 h-[3px] overflow-hidden rounded-full bg-[var(--line)]">
          <div className="h-full rounded-full bg-[var(--accent)]" style={{ width: `${ratio * 100}%` }} />
        </div>
      ) : null}
    </div>
  )
}

/** 进度落在尾部 1 秒内才算播完；没有总时长就没有完成依据。 */


function playedClock(ms: number): string {
  return new Date(ms).toLocaleTimeString('zh-CN', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

/** 焦点优先回到原来那一行；行没了就落到第一行，别让键盘用户掉出列表。 */
function focusRow(box: HTMLElement, key: string | null, mode: 'anchor' | 'reveal'): void {
  const rows = [...box.querySelectorAll<HTMLElement>('[data-history-row]')]
  const row = key ? rows.find((element) => element.dataset.key === key) : undefined
  const scope = row ?? rows[0]
  const target = scope?.querySelector<HTMLElement>('button[data-history-play]')
  if (!scope || !target) {
    box.focus({ preventScroll: true })
    return
  }
  historyMemory.focusKey = scope.dataset.key ?? null
  target.focus({ preventScroll: true })
  const offset = scope.getBoundingClientRect().top - box.getBoundingClientRect().top
  if (mode === 'anchor') {
    box.scrollTop += offset - 8
  } else if (offset < 0 || offset + scope.offsetHeight > box.clientHeight) {
    box.scrollTop += offset - Math.max(8, Math.round(box.clientHeight / 3))
  }
  historyMemory.scrollTop = box.scrollTop
}

/**
 * 重进历史时用新取的第一页替换顶部，已经翻出来的更早记录接在后面。
 * 第一页都取不满说明库里没有更多了，旧尾巴一并丢掉。
 */
async function mergeFirstPage(older: Entry[], fresh: Entry[]): Promise<Entry[] | null> {
  if (older.length === 0 || fresh.length < HISTORY_PAGE) return fresh
  const last = fresh[fresh.length - 1]
  if (!last) return fresh
  const seen = new Set(fresh.map((entry) => entry.track.key))
  const tail = older.filter(
    (entry) =>
      !seen.has(entry.track.key) &&
      (entry.played_at < last.played_at || (entry.played_at === last.played_at && entry.id < last.id)),
  )
  const head = tail[0]
  if (!head) return fresh
  // 只看新旧顺序不够：离开期间可能又播了超过一页，旧尾巴跟第一页之间会断层。
  // 用第一页最后一条取下一页，旧尾巴的头必须是这页第一条，中间才没有漏项。
  const next = await ipc.libraryHistoryTimed(HISTORY_PAGE, { played_at: last.played_at, id: last.id })
  // id 按曲目稳定，重播只会更新 played_at；两样都对上才算同一个历史版本。
  if (next[0]?.id !== head.id || next[0].played_at !== head.played_at) return null
  return [...fresh, ...tail]
}
