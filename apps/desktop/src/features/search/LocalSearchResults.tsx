import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAppStore } from '../../app/appStore'
import { toastFailure } from '../../app/notice'
import { formatTime } from '../../shared/lib/format'
import * as ipc from '../../shared/lib/ipc'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { Cover } from '../../shared/ui/Cover'
import { EmptyState } from '../../shared/ui/EmptyState'
import { useAuthStore } from '../auth/authStore'
import { collectFavTracks } from '../library/favPages'
import { usePlayerStore } from '../player/playerStore'
import { savedVideoNotes } from '../watch/videoNoteStore'
import { searchLocal, type LocalHit } from './localSearch'
import '../tracks/cover-shimmer.css'

const actionButton = 'text-[12px] text-[var(--accent-strong)] hover:underline'

type LocalSearchRowProps = {
  hit: LocalHit
  meta: string
  onOpen: (track: LocalHit['track'], page?: number, atMs?: number) => void
  onPlayLocal: (key: string) => void
}

const LocalSearchRow = memo(function LocalSearchRow({ hit, meta, onOpen, onPlayLocal }: LocalSearchRowProps) {
  const focusId = `local-search:${hit.track.key}`
  return (
    <article className="flex min-w-0 gap-3 border-b border-[var(--line)] py-3">
      <button
        type="button"
        className="cover-shimmer self-start overflow-hidden rounded"
        aria-label={`观看 ${hit.track.title}`}
        onClick={() => onOpen(hit.track, hit.page ?? undefined, hit.progress ?? undefined)}
      >
        <Cover cover={hit.track.cover} title={hit.track.title} width={96} className="aspect-video w-24 object-cover" />
      </button>
      <div className="flex min-w-0 flex-1 flex-col items-start gap-1">
        <button
          type="button"
          data-focus-id={focusId}
          className="line-clamp-2 text-left text-[15px] font-medium hover:text-[var(--accent)]"
          onClick={() => onOpen(hit.track, hit.page ?? undefined, hit.progress ?? undefined)}
        >
          {hit.track.title}
        </button>
        <div className="text-[12px] text-[var(--text-3)]">{meta}</div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {hit.progress !== null && (
            <button
              type="button"
              className={actionButton}
              onClick={() => onOpen(hit.track, hit.page ?? undefined, hit.progress ?? undefined)}
            >
              看到 {hit.page && hit.page > 1 ? `P${hit.page} ` : ''}{formatTime(hit.progress)}
            </button>
          )}
          {hit.downloaded && (
            <button type="button" className={actionButton} onClick={() => onPlayLocal(hit.track.key)}>
              播放下载音频
            </button>
          )}
        </div>
        {hit.excerpt && <p className="line-clamp-2 break-all text-[13px] text-[var(--text-2)]">{hit.excerpt}</p>}
        {hit.bookmarks.map((bookmark, i) => (
          <button
            key={i}
            type="button"
            className={`${actionButton} max-w-full truncate`}
            onClick={() => onOpen(hit.track, bookmark.page, bookmark.at)}
          >
            {bookmark.label}
          </button>
        ))}
      </div>
    </article>
  )
})

async function syncAccount(mid: number): Promise<ipc.SearchGroup[]> {
  const [later, folders] = await Promise.all([ipc.watchLaterList(), ipc.favFolders(true)])
  if (useAuthStore.getState().auth?.user?.mid !== mid) throw new Error('账号已切换')
  const groups = [{ label: '稍后再看', tracks: later }]
  for (const folder of folders) {
    const { tracks, complete } = await collectFavTracks((page) => ipc.favTracks(folder.id, page))
    if (useAuthStore.getState().auth?.user?.mid !== mid) throw new Error('账号已切换')
    if (!complete) throw new Error(`未能读完整个收藏夹「${folder.title}」`)
    groups.push({ label: `收藏 · ${folder.title}`, tracks })
  }
  await ipc.saveLocalSearchCloud(mid, groups)
  return groups
}

const syncing = new Map<number, Promise<ipc.SearchGroup[]>>()

function accountCatalog(mid: number) {
  const pending = syncing.get(mid)
  if (pending) return pending
  const refresh = syncAccount(mid).finally(() => syncing.delete(mid))
  syncing.set(mid, refresh)
  return refresh
}

export function LocalSearchResults({ query }: { query: string }) {
  const mid = useAuthStore((state) => state.auth?.user?.mid)
  const navigate = useAppStore((state) => state.navigate)
  const setHeroQuery = useAppStore((state) => state.setHeroQuery)
  const focusSearch = useAppStore((state) => state.focusSearch)
  const playSeqRef = useRef(0)
  const [data, setData] = useState<{ catalog: ipc.LocalSearchCatalog; notes: Record<string, string> } | null>(null)
  const [loadingCloud, setLoadingCloud] = useState(false)
  const [failure, setFailure] = useState('')
  const [refresh, setRefresh] = useState(0)
  const [limit, setLimit] = useState(() => useAppStore.getState().returnFocus?.localSearchLimit ?? 30)
  useEffect(() => {
    let active = true
    setFailure('')
    setLoadingCloud(false)
    void (async () => {
      const notes = savedVideoNotes()
      const catalog = await ipc.localSearchCatalog(Object.keys(notes))
      if (!active) return
      setData({ catalog, notes })
      if (mid && (refresh || catalog.cloud_changed || catalog.cloud === null)) {
        setLoadingCloud(true)
        try {
          const cloud = await accountCatalog(mid)
          if (active) setData({ catalog: { ...catalog, cloud }, notes })
        } catch {
          if (active) setFailure(catalog.cloud === null ? '收藏与稍后再看尚未同步' : '同步失败，正在显示上次同步的内容')
        } finally {
          if (active) setLoadingCloud(false)
        }
      }
    })().catch(() => { if (active) setFailure('本地资料读取失败') })
    return () => { active = false }
  }, [mid, refresh])
  const hits = useMemo(() => data ? searchLocal(data.catalog, data.notes, query) : [], [data, query])
  const metaByKey = useMemo(() => {
    const map = new Map<string, string>()
    for (const hit of hits) {
      map.set(hit.track.key, [hit.track.artist, ...hit.sources].filter(Boolean).join('　·　'))
    }
    return map
  }, [hits])
  const visibleHits = useMemo(() => hits.slice(0, limit), [hits, limit])
  const openHit = useCallback((track: LocalHit['track'], page?: number, atMs?: number) => {
    navigate(
      { kind: 'watch', track, ...(page ? { page } : {}), ...(atMs !== undefined ? { atMs } : {}) },
      undefined,
      `local-search:${track.key}`,
    )
  }, [navigate])
  const playLocal = useCallback(async (key: string): Promise<void> => {
    const seq = ++playSeqRef.current
    try {
      const snapshot = await ipc.playerPlayLocal(key)
      if (playSeqRef.current !== seq) return
      usePlayerStore.getState().applySnapshot(snapshot)
      await usePlayerStore.getState().refreshQueue()
    } catch (cause) {
      if (playSeqRef.current === seq) toastFailure('播放下载音频', cause)
    }
  }, [])
  const handlePlayLocal = useCallback((key: string) => {
    void playLocal(key)
  }, [playLocal])
  return (
    <section data-local-search={limit} aria-label="本地搜索">
      <div className="mb-3 flex flex-wrap items-center gap-3 text-[12px] text-[var(--text-3)]">
        <span>{data ? `${hits.length} 个结果` : ''}</span>
        {failure && <span role="status">{failure}</span>}
        {(mid || failure) && <button type="button" className={actionButton} disabled={loadingCloud} onClick={() => setRefresh((n) => n + 1)}>
          {loadingCloud ? '正在同步…' : mid ? '同步收藏与稍后再看' : '重试'}
        </button>}
      </div>
      {!data && !failure && <BiliLoader label="正在读取本地资料…" />}
      {data && !hits.length && (
        <div className="flex flex-col items-center">
          <EmptyState
            compact
            icon="search"
            mascot="missYou"
            title={`本地没有找到「${query}」`}
            detail="换个关键词再搜，或者去全站搜索这个词。"
            action={{
              label: '清空搜索',
              onClick: () => {
                setHeroQuery('', true)
                focusSearch()
              },
            }}
          />
          <button
            type="button"
            onClick={() => setHeroQuery(query, false, 'all')}
            className="t press -mt-6 mb-4 text-[13px] text-[var(--accent-strong)] hover:underline"
          >
            全站搜索「{query}」
          </button>
        </div>
      )}
      {visibleHits.map((hit) => (
        <LocalSearchRow
          key={hit.track.key}
          hit={hit}
          meta={metaByKey.get(hit.track.key) ?? ''}
          onOpen={openHit}
          onPlayLocal={handlePlayLocal}
        />
      ))}
      {hits.length > limit && <button type="button" className={`${actionButton} my-3`} onClick={() => setLimit((n) => n + 30)}>显示更多</button>}
    </section>
  )
}
