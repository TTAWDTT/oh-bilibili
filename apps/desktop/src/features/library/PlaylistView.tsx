import { useEffect, useRef, useState } from 'react'
import type { Track } from '../../shared/lib/contract'
import { toWireError } from '../../shared/lib/errors'
import { isImeComposing } from '../../shared/lib/ime'
import { formatSpan } from '../../shared/lib/format'
import * as ipc from '../../shared/lib/ipc'
import { useAppStore } from '../../app/appStore'
import { EmptyState } from '../../shared/ui/EmptyState'
import { Icon } from '../../shared/ui/Icon'
import { Modal } from '../../shared/ui/Modal'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { usePlayerStore } from '../player/playerStore'
import { useLibraryStore } from '../library/libraryStore'
import { TrackList } from '../tracks/TrackList'
import { PlaylistSleeve } from './PlaylistSleeve'

type PlaylistViewProps = {
  id: number
  name: string
}

export function PlaylistView({ id, name }: PlaylistViewProps) {
  const [tracks, setTracks] = useState<Track[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [nonce, setNonce] = useState(0)
  const [renaming, setRenaming] = useState(false)
  const [renameText, setRenameText] = useState(name)
  const [deleting, setDeleting] = useState(false)
  const [actionBusy, setActionBusy] = useState(false)
  const [filter, setFilter] = useState('')
  const playlists = useLibraryStore((state) => state.playlists)
  const live = playlists?.find((item) => item.id === id)
  const missing = playlists !== null && !live
  const displayName = live?.name ?? name
  const revision = useLibraryStore((state) => state.revision)
  const renamePlaylist = useLibraryStore((state) => state.rename)
  const deletePlaylist = useLibraryStore((state) => state.remove)
  const removeTrack = useLibraryStore((state) => state.removeTrack)
  const reorderTrack = useLibraryStore((state) => state.reorderTrack)
  const focusSearch = useAppStore((state) => state.focusSearch)
  const replace = useAppStore((state) => state.replace)
  const playContext = usePlayerStore((state) => state.playContext)
  const appendToQueue = usePlayerStore((state) => state.appendToQueue)
  const snapshot = usePlayerStore((state) => state.snapshot)

  const loadedId = useRef<number | null>(null)
  const mountedRef = useRef(true)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (missing) replace({ kind: 'library' })
  }, [missing, replace])

  useEffect(() => {
    setRenameText(displayName)
  }, [displayName])

  useEffect(() => {
    setFilter('')
  }, [id])

  useEffect(() => {
    if (missing) {
      loadedId.current = null
      return
    }
    let cancelled = false
    if (loadedId.current !== id) {
      loadedId.current = id
      setTracks(null)
    }
    setError(null)
    ipc
      .libraryTracks(id)
      .then((next) => {
        if (!cancelled) setTracks(next)
      })
      .catch((cause: unknown) => {
        if (cancelled) return
        setError(toWireError(cause).message)
      })
    return () => {
      cancelled = true
    }
  }, [id, revision, nonce, missing])

  if (missing) return null

  const actionBusyRef = useRef(false)

  const submitRename = async (): Promise<void> => {
    if (actionBusyRef.current || actionBusy) return
    actionBusyRef.current = true
    setActionBusy(true)
    try {
      const updated = await renamePlaylist(id, renameText)
      if (!updated || !mountedRef.current || loadedId.current !== id) return
      setRenaming(false)
      replace({ kind: 'playlist', id, name: updated.name })
    } finally {
      actionBusyRef.current = false
      if (mountedRef.current) setActionBusy(false)
    }
  }

  const confirmDelete = async (): Promise<void> => {
    if (actionBusyRef.current || actionBusy) return
    actionBusyRef.current = true
    setActionBusy(true)
    try {
      const ok = await deletePlaylist(id)
      if (!ok || !mountedRef.current || loadedId.current !== id) return
      setDeleting(false)
      replace({ kind: 'library' })
    } finally {
      actionBusyRef.current = false
      if (mountedRef.current) setActionBusy(false)
    }
  }

  const handleRemoveTrack = async (track: Track): Promise<void> => {
    const ok = await removeTrack(id, track.key)
    if (ok && loadedId.current === id) {
      setTracks((prev) => prev?.filter((item) => item.key !== track.key) ?? prev)
    }
  }

  const handleMoveTrack = async (fromKey: string, beforeKey: string | null): Promise<void> => {
    const updated = await reorderTrack(id, fromKey, beforeKey)
    if (updated && loadedId.current === id) setTracks(updated)
  }

  const needle = filter.trim().toLocaleLowerCase()
  const filtering = needle.length > 0
  const visibleTracks = tracks
    ? filtering
      ? tracks.filter(
          (track) =>
            track.title.toLocaleLowerCase().includes(needle) ||
            track.artist.toLocaleLowerCase().includes(needle),
        )
      : tracks
    : []
  const keys = visibleTracks.map((track) => track.key)
  const total = tracks?.reduce((sum, track) => sum + (track.duration_ms ?? 0), 0) ?? 0
  const activeKey = snapshot?.track?.key ?? null
  const playing = snapshot?.phase === 'playing'

  const virtualized = visibleTracks.length > 100

  return (
    <div className="flex h-full flex-col">
      <div
        id={virtualized ? undefined : 'scroll-main'}
        className={
          virtualized
            ? 'flex min-h-0 flex-1 flex-col overflow-hidden px-4 pb-4 pt-6 md:px-8'
            : 'min-h-0 flex-1 overflow-y-auto px-4 pb-8 pt-6 md:px-8'
        }
      >
        <div className="mb-5 flex shrink-0 items-start gap-4">
          <span className="w-20 shrink-0">
            <PlaylistSleeve name={displayName} tracks={tracks ?? undefined} />
          </span>
          <div className="min-w-0 flex-1 pt-0.5">
            <h2 className="break-words text-[22px] font-semibold leading-[1.3] text-[var(--text-1)]">
              {displayName}
            </h2>
            <p className="num mt-1 min-h-[18px] text-[12px] text-[var(--text-3)]">
              {tracks ? `${tracks.length} 首 · ${formatSpan(total)}` : null}
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={visibleTracks.length === 0}
                onClick={() => void playContext(keys, 0)}
                className="t press flex h-8 items-center gap-2 rounded-[4px] bg-[var(--accent-fill)] px-4 text-[14px] font-medium text-[var(--accent-on-fill)] hover:bg-[var(--accent-fill-hover)] disabled:cursor-default disabled:opacity-35"
              >
                <Icon name="play" size={13} />
                播放全部
              </button>
              <button
                type="button"
                disabled={visibleTracks.length === 0}
                onClick={() => void appendToQueue(visibleTracks)}
                className="t press flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--line)] px-3 text-[13px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:cursor-default disabled:opacity-35"
              >
                <Icon name="queue" size={13} />
                加入队列
              </button>
              <button
                type="button"
                onClick={() => focusSearch()}
                className="t press h-8 rounded-[4px] border border-[var(--line)] px-4 text-[14px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
              >
                去添加
              </button>
              <button
                type="button"
                onClick={() => {
                  setRenameText(displayName)
                  setRenaming(true)
                }}
                className="t press flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--line)] px-3 text-[13px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
              >
                <Icon name="pencil" size={13} />
                重命名
              </button>
              <button
                type="button"
                onClick={() => setDeleting(true)}
                className="t press flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--line)] px-3 text-[13px] text-[var(--text-2)] hover:border-[var(--danger)] hover:text-[var(--danger)]"
              >
                删除歌单
              </button>
            </div>
          </div>
        </div>
        <div className={virtualized ? 'flex min-h-0 flex-1 flex-col' : 'flex min-h-0 flex-col'}>
          {tracks === null && !error ? <BiliLoader label="正在取歌单…" /> : null}

          {error ? (
            <div className="pt-6">
              <EmptyState
                icon="alert"
                title={error}
                detail="歌单读取失败了，稍后再试一次。"
                action={{
                  label: '重试',
                  onClick: () => {
                    setTracks(null)
                    setNonce((current) => current + 1)
                  },
                }}
              />
            </div>
          ) : null}

          {tracks !== null && !error && tracks.length === 0 ? (
            <div className="pt-6">
              <EmptyState
                mascot="cheer"
                icon="music"
                title="这张歌单还是空的"
                detail="去搜索里找到喜欢的歌，点加号就能收进来。"
                action={{ label: '去搜索', onClick: () => focusSearch() }}
              />
            </div>
          ) : null}

          {tracks !== null && !error && tracks.length > 0 ? (
            <>
              <div className="mb-3 flex shrink-0 items-center gap-2">
                <div className="relative flex w-full max-w-[280px] items-center">
                  <Icon name="search" size={14} className="pointer-events-none absolute left-2.5 text-[var(--text-3)]" />
                  <input
                    value={filter}
                    onChange={(event) => setFilter(event.target.value)}
                    placeholder="筛选歌单曲目"
                    aria-label="筛选歌单曲目"
                    className="h-8 w-full rounded-[6px] border border-[var(--line)] bg-[var(--panel)] pl-8 pr-7 text-[13px] text-[var(--text-1)] outline-none placeholder:text-[var(--text-3)] focus:border-[var(--accent)]"
                  />
                  {filter ? (
                    <button
                      type="button"
                      aria-label="清除歌单筛选"
                      onClick={() => setFilter('')}
                      className="t absolute right-1.5 flex h-5 w-5 items-center justify-center rounded-full text-[var(--text-3)] hover:bg-[var(--hover)] hover:text-[var(--text-1)]"
                    >
                      <Icon name="close" size={11} />
                    </button>
                  ) : null}
                </div>
                {filtering ? (
                  <span className="num text-[12px] text-[var(--text-3)]">
                    匹配 {visibleTracks.length}/{tracks.length} 首
                  </span>
                ) : null}
              </div>
              {visibleTracks.length === 0 ? (
                <div className="flex items-center gap-3 rounded-[8px] border border-[var(--line)] bg-[var(--panel)] px-4 py-6 text-[13px] text-[var(--text-3)]">
                  歌单里没有匹配「{filter.trim()}」的曲目。
                  <button
                    type="button"
                    onClick={() => setFilter('')}
                    className="t text-[var(--accent)] hover:underline"
                  >
                    清除筛选
                  </button>
                </div>
              ) : (
                <TrackList
                  tracks={visibleTracks}
                  activeKey={activeKey}
                  playing={playing}
                  onPlay={(index) => void playContext(keys, index)}
                  onRemove={(track) => void handleRemoveTrack(track)}
                  onMove={filtering ? undefined : (fromKey, beforeKey) => void handleMoveTrack(fromKey, beforeKey)}
                  scrollId={virtualized ? 'scroll-main' : undefined}
                />
              )}
            </>
          ) : null}
        </div>
      </div>

      <Modal open={renaming} title="重命名歌单" description={null} onClose={() => { if (!actionBusy) setRenaming(false) }} width="max-w-sm">
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            void submitRename()
          }}
        >
          <input
            aria-label="新歌单名"
            autoFocus
            required
            maxLength={32}
            disabled={actionBusy}
            value={renameText}
            onChange={(event) => setRenameText(event.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter' && isImeComposing(event)) event.preventDefault() }}
            className="min-w-0 flex-1 rounded-[4px] border border-[var(--line)] bg-[var(--panel)] px-2.5 py-1.5 text-[13px] text-[var(--text-1)] outline-none focus:border-[var(--accent)]"
          />
          <button
            type="submit"
            disabled={!renameText.trim() || actionBusy}
            className="t press rounded-[4px] bg-[var(--accent-fill)] px-3 py-1.5 text-[13px] text-[var(--accent-on-fill)] hover:bg-[var(--accent-fill-hover)] disabled:opacity-40"
          >
            保存
          </button>
        </form>
      </Modal>

      <Modal open={deleting} title="删除歌单？" description={null} onClose={() => { if (!actionBusy) setDeleting(false) }} width="max-w-sm">
        <p className="text-[14px] leading-relaxed text-[var(--text-1)]">
          将删除本地歌单《{displayName}》，不会删除本地已下载的音频文件。
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            disabled={actionBusy}
            onClick={() => setDeleting(false)}
            className="t press rounded-[6px] border border-[var(--line)] px-3 py-1.5 text-[13px] text-[var(--text-2)] hover:text-[var(--text-1)] disabled:opacity-40"
          >
            取消
          </button>
          <button
            type="button"
            disabled={actionBusy}
            onClick={() => void confirmDelete()}
            className="t press rounded-[6px] bg-[var(--danger)] px-3 py-1.5 text-[13px] text-[var(--status-on-fill)] hover:opacity-90 disabled:opacity-40"
          >
            删除歌单
          </button>
        </div>
      </Modal>
    </div>
  )
}
