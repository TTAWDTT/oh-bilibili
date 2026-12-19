import { isImeComposing } from '../../shared/lib/ime'
import { useCardGrid } from '../../shared/ui/useCardGrid'
import { useEffect, useRef, useState } from 'react'
import { useAppStore } from '../../app/appStore'
import { toastDone, toastFailure } from '../../app/notice'
import type { Playlist, Track } from '../../shared/lib/contract'
import * as ipc from '../../shared/lib/ipc'
import { showContextMenu } from '../../shared/ui/ContextMenu'
import { EmptyState } from '../../shared/ui/EmptyState'
import { Icon } from '../../shared/ui/Icon'
import { Modal } from '../../shared/ui/Modal'
import { PageError } from '../../shared/ui/PageError'
import { PageTitle } from '../../shared/ui/PageTitle'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { CreatePlaylistModal } from './CreatePlaylistModal'
import { useLibraryStore } from './libraryStore'
import { usePlayerStore } from '../player/playerStore'
import { PlaylistSleeve } from './PlaylistSleeve'

export function LibraryView() {
  const gridRef = useCardGrid(152)
  const playlists = useLibraryStore((state) => state.playlists)
  const error = useLibraryStore((state) => state.error)
  const load = useLibraryStore((state) => state.load)
  const renamePlaylist = useLibraryStore((state) => state.rename)
  const deletePlaylist = useLibraryStore((state) => state.remove)
  const revision = useLibraryStore((state) => state.revision)
  const [creating, setCreating] = useState(false)
  const [renaming, setRenaming] = useState<Playlist | null>(null)
  const [renameText, setRenameText] = useState('')
  const [deleting, setDeleting] = useState<Playlist | null>(null)
  const [actionBusy, setActionBusy] = useState(false)
  const actionBusyRef = useRef(false)

  const submitRename = async (): Promise<void> => {
    if (!renaming || actionBusyRef.current || actionBusy) return
    actionBusyRef.current = true
    setActionBusy(true)
    try {
      const updated = await renamePlaylist(renaming.id, renameText)
      if (updated) setRenaming(null)
    } finally {
      actionBusyRef.current = false
      setActionBusy(false)
    }
  }

  const confirmDelete = async (): Promise<void> => {
    if (!deleting || actionBusyRef.current || actionBusy) return
    actionBusyRef.current = true
    setActionBusy(true)
    try {
      const ok = await deletePlaylist(deleting.id)
      if (ok) setDeleting(null)
    } finally {
      actionBusyRef.current = false
      setActionBusy(false)
    }
  }

  return (
    <div className="flex h-full flex-col">
      {error && !!playlists?.length && <PageError inline error={error} title="歌单列表没取到" retry={load} />}
      <div
        id="scroll-main"
        className="min-h-0 flex-1 overflow-y-auto px-4 pb-10 pt-6 md:px-8"
      >
        <PageTitle
          action={
            playlists && playlists.length > 0 ? (
              <button
                type="button"
                onClick={() => setCreating(true)}
                className="t press flex h-8 items-center gap-2 rounded-[4px] border border-[var(--line)] px-4 text-[14px] text-[var(--text-1)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
              >
                <Icon name="plus" size={14} />
                新建歌单
              </button>
            ) : null
          }
        >
          曲库
        </PageTitle>
        {error && !playlists?.length ? (
          <PageError error={error} title="歌单列表没取到" retry={load} />
        ) : playlists === null ? (
          <div className="mt-8">
            <BiliLoader compact label="正在取歌单…" />
          </div>
        ) : playlists.length === 0 ? (
          <div className="pt-6">
            <EmptyState
              mascot="cheer"
              icon="library"
              title="还没有歌单"
              action={{ label: '新建歌单', onClick: () => setCreating(true) }}
            />
          </div>
        ) : (
          <section ref={gridRef} className="mt-6 grid max-w-[1120px] grid-cols-(--card-tracks) gap-x-4 gap-y-7">
            {playlists.map((playlist) => (
              <PlaylistCard
                key={playlist.id}
                playlist={playlist}
                revision={revision}
                onRename={() => {
                  setRenaming(playlist)
                  setRenameText(playlist.name)
                }}
                onDelete={() => setDeleting(playlist)}
              />
            ))}
          </section>
        )}

        <CreatePlaylistModal open={creating} onClose={() => setCreating(false)} />
        <Modal open={renaming !== null} title="重命名歌单" description={null} onClose={() => { if (!actionBusy) setRenaming(null) }} width="max-w-sm">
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
        <Modal open={deleting !== null} title="删除歌单？" description={null} onClose={() => { if (!actionBusy) setDeleting(null) }} width="max-w-sm">
          <p className="text-[14px] leading-relaxed text-[var(--text-1)]">
            将删除本地歌单《{deleting?.name}》，不会删除本地已下载的音频文件。
          </p>
          <div className="mt-5 flex justify-end gap-2">
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => setDeleting(null)}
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
    </div>
  )
}

function PlaylistCard({
  playlist,
  revision,
  onRename,
  onDelete,
}: {
  playlist: Playlist
  revision: number
  onRename: () => void
  onDelete: () => void
}) {
  const { id, name } = playlist
  const navigate = useAppStore((state) => state.navigate)
  const playContext = usePlayerStore((state) => state.playContext)
  const appendToQueue = usePlayerStore((state) => state.appendToQueue)
  const [trackRead, setTrackRead] = useState<readonly Track[] | 'failed'>()
  const [retryCount, setRetryCount] = useState(0)
  const failed = trackRead === 'failed'
  const tracks = failed ? undefined : trackRead

  useEffect(() => {
    let alive = true
    void ipc.libraryTracks(id).then(
      (next) => {
        if (alive) setTrackRead(next)
      },
      () => {
        if (alive) setTrackRead('failed')
      },
    )
    return () => {
      alive = false
    }
  }, [id, revision, retryCount])

  const playPlaylist = async (): Promise<void> => {
    let list: Track[]
    if (tracks) {
      list = [...tracks]
    } else {
      try {
        list = await ipc.libraryTracks(id)
      } catch (cause) {
        toastFailure('播放歌单', cause)
        return
      }
    }
    if (list.length === 0) return
    await playContext(
      list.map((t) => t.key),
      0,
    )
  }

  const appendPlaylist = async (): Promise<void> => {
    let list: Track[]
    if (tracks) {
      list = [...tracks]
    } else {
      try {
        list = await ipc.libraryTracks(id)
      } catch (cause) {
        toastFailure('加入播放队列', cause)
        return
      }
    }
    if (list.length === 0) {
      toastDone('歌单为空', '没有可加入队列的曲目')
      return
    }
    await appendToQueue(list)
  }

  return (
    <article
      data-playlist-name={name}
      onContextMenu={(event) => showContextMenu(event, [
        ...(tracks && tracks.length === 0
          ? []
          : [
              { label: '播放全部', run: () => void playPlaylist() },
              { label: '加入播放队列', run: () => void appendPlaylist() },
            ]),
        { label: '重命名歌单', run: onRename },
        { label: '删除歌单', run: onDelete },
      ])}
      className="bili-playlist-card bili-card-enter group relative min-w-0"
    >
      <button
        type="button"
        data-focus-id={`playlist:${id}`}
        onClick={() => navigate({ kind: 'playlist', id, name }, undefined, `playlist:${id}`)}
        className="block w-full text-left"
      >
        <PlaylistSleeve name={name} tracks={tracks} />
        <span className="mt-2 block">
          <span className="line-clamp-2 min-h-[40px] text-[14px] font-medium leading-5 text-[var(--text-1)]" title={name}>
            {name}
          </span>
          <span data-track-count className="num mt-0.5 block min-h-[1.5em] text-[12px] text-[var(--text-3)]">
            {failed ? '曲目数未取到' : tracks && (tracks.length > 0 ? `${tracks.length} 首` : '空歌单')}
          </span>
        </span>
      </button>
      {failed ? (
        <button
          type="button"
          aria-label={`重试读取 ${name} 的曲目数`}
          onClick={() => {
            setTrackRead(undefined)
            setRetryCount((current) => current + 1)
          }}
          className="t mt-1 rounded-[4px] text-[12px] text-[var(--accent-strong)] hover:underline"
        >
          重试
        </button>
      ) : null}
      <button
        type="button"
        aria-label={`播放歌单 ${name}`}
        title={tracks && tracks.length > 0 ? '播放全部' : '歌单里还没有可播放的曲目'}
        disabled={!tracks || tracks.length === 0}
        onClick={() => void playPlaylist()}
        className="bili-playlist-play bili-press absolute right-2 top-2 flex h-8 w-8 items-center justify-center rounded-full bg-[var(--accent-fill)] text-[var(--accent-on-fill)] shadow-[0_2px_10px_rgba(0,0,0,0.25)] disabled:cursor-default disabled:opacity-35"
      >
        <Icon name="play" size={16} />
      </button>
    </article>
  )
}
