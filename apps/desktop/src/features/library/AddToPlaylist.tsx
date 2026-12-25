import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Playlist, Track } from '../../shared/lib/contract'
import { isImeComposing } from '../../shared/lib/ime'
import * as ipc from '../../shared/lib/ipc'
import { useLibraryStore } from './libraryStore'
import { Modal } from '../../shared/ui/Modal'
import { Icon } from '../../shared/ui/Icon'
import { PageError } from '../../shared/ui/PageError'
import { BiliLoader } from '../../shared/ui/BiliLoader'

type AddToPlaylistModalProps = {
  track: Track | null
  open: boolean
  onClose: () => void
}

function hasTrackKey(tracks: readonly Track[], key: string): boolean {
  for (const item of tracks) {
    if (item.key === key) return true
  }
  return false
}

type PlaylistOptionRowProps = {
  playlist: Playlist
  alreadyIn: boolean
  disabled: boolean
  onChoose: (playlistId: number) => void
}

const PlaylistOptionRow = memo(function PlaylistOptionRow({
  playlist,
  alreadyIn,
  disabled,
  onChoose,
}: PlaylistOptionRowProps) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={() => onChoose(playlist.id)}
      className="t group flex items-center gap-2 border-b border-hairline px-1 py-1 text-left text-[14px] text-[var(--text-2)] hover:text-[var(--text-1)] disabled:opacity-55"
    >
      <Icon name="library" size={15} className="text-[var(--text-2)] group-hover:text-[var(--text-2)]" />
      <span className="min-w-0 flex-1 truncate">{playlist.name}</span>
      {alreadyIn ? (
        <span className="flex shrink-0 items-center gap-1 text-[12px] text-[var(--ok)]">
          <Icon name="check" size={13} />
          已收录
        </span>
      ) : (
        <Icon name="plus" size={13} className="text-[var(--text-2)] group-hover:text-[var(--text-2)]" />
      )}
    </button>
  )
})

export function AddToPlaylistModal({ track, open, onClose }: AddToPlaylistModalProps) {
  const playlists = useLibraryStore((state) => state.playlists)
  const revision = useLibraryStore((state) => state.revision)
  const error = useLibraryStore((state) => state.error)
  const load = useLibraryStore((state) => state.load)
  const add = useLibraryStore((state) => state.add)
  const create = useLibraryStore((state) => state.create)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [checking, setChecking] = useState(false)
  const busyRef = useRef(false)
  const checkingRef = useRef(false)
  const reqRef = useRef(0)

  const playlistById = useMemo(
    () => new Map((playlists ?? []).map((item) => [item.id, item])),
    [playlists],
  )
  const playlistByIdRef = useRef(playlistById)
  const trackRef = useRef(track)
  const onCloseRef = useRef(onClose)
  useLayoutEffect(() => {
    playlistByIdRef.current = playlistById
    trackRef.current = track
    onCloseRef.current = onClose
    checkingRef.current = checking
  }, [playlistById, track, onClose, checking])

  useEffect(() => {
    reqRef.current += 1
    busyRef.current = false
    setBusy(false)
    return () => {
      reqRef.current += 1
      busyRef.current = false
    }
  }, [open, track?.key])
  const [contained, setContained] = useState<ReadonlySet<number>>(() => new Set())

  useEffect(() => {
    if (open) {
      setName('')
    } else {
      setContained((prev) => (prev.size === 0 ? prev : new Set()))
      setChecking(false)
    }
  }, [open])

  useEffect(() => {
    if (!open || !track || !playlists?.length) {
      setContained((prev) => (prev.size === 0 ? prev : new Set()))
      setChecking(false)
      return
    }
    let cancelled = false
    setContained((prev) => (prev.size === 0 ? prev : new Set()))
    setChecking(true)
    const nextContained = new Set<number>()
    void Promise.all(
      playlists.map(async (playlist) => {
        try {
          const tracks = await ipc.libraryTracks(playlist.id)
          if (hasTrackKey(tracks, track.key)) nextContained.add(playlist.id)
        } catch {
          // 单个歌单读取失败时不阻塞其余歌单的收录状态检查。
        }
      }),
    ).then(() => {
      if (cancelled) return
      setContained(nextContained)
      setChecking(false)
    })
    return () => {
      cancelled = true
    }
  }, [open, track?.key, playlists, revision])

  const choose = useCallback(async (playlistId: number): Promise<void> => {
    const playlist = playlistByIdRef.current.get(playlistId)
    const currentTrack = trackRef.current
    if (!playlist || !currentTrack || busyRef.current || checkingRef.current) return
    const req = ++reqRef.current
    busyRef.current = true
    setBusy(true)
    try {
      const ok = await add(playlist, currentTrack.key)
      if (reqRef.current !== req) return
      if (ok) onCloseRef.current()
    } finally {
      if (reqRef.current === req) {
        busyRef.current = false
        setBusy(false)
      }
    }
  }, [add])

  const handleChoose = useCallback((playlistId: number) => {
    void choose(playlistId)
  }, [choose])

  if (!track) return null

  const createAndAdd = async (): Promise<void> => {
    if (name.trim().length === 0 || busyRef.current) return
    const req = ++reqRef.current
    busyRef.current = true
    setBusy(true)
    try {
      const playlist = await create(name)
      if (reqRef.current !== req) return
      if (playlist) {
        const ok = await add(playlist, track.key)
        if (reqRef.current !== req) return
        if (ok) onClose()
      }
    } finally {
      if (reqRef.current === req) {
        busyRef.current = false
        setBusy(false)
      }
    }
  }

  return (
    <Modal open={open} title="加入歌单" description={`${track.title} · ${track.artist}`} onClose={() => { if (!busyRef.current) onClose() }}>
      <div className="flex flex-col">
        {error && <PageError compact inline={!!playlists?.length} error={error} title="歌单列表没取到" retry={load} />}
        {error && !playlists?.length ? null : playlists === null ? (
          <BiliLoader compact label="正在取歌单…" />
        ) : playlists.length === 0 ? (
          <p className="border-b border-hairline py-4 text-center text-[14px] text-[var(--text-2)]">还没有歌单，在下面直接建一个。</p>
        ) : (
          playlists.map((playlist) => {
            const alreadyIn = contained.has(playlist.id)
            return (
              <PlaylistOptionRow
                key={playlist.id}
                playlist={playlist}
                alreadyIn={alreadyIn}
                disabled={busy || checking || alreadyIn}
                onChoose={handleChoose}
              />
            )
          })
        )}
      </div>

      <form
        onSubmit={(event) => {
          event.preventDefault()
          void createAndAdd()
        }}
        className="mt-4 flex items-center gap-2"
      >
        <input
          value={name}
          maxLength={32}
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && isImeComposing(event)) event.preventDefault()
          }}
          placeholder="新建歌单并加入"
          aria-label="新歌单名"
          className="t min-w-0 flex-1 rounded-[4px] border border-[var(--line)] bg-[var(--ga1)] px-3 py-1 text-[14px] text-[var(--text-1)] placeholder:text-[var(--text-2)] focus:border-[var(--accent)]"
        />
        <button
          type="submit"
          disabled={busy || name.trim().length === 0}
          className="t press h-8 shrink-0 rounded-[4px] bg-[var(--accent-fill)] px-4 text-[14px] font-medium text-[var(--accent-on-fill)] hover:bg-[var(--accent-fill-hover)] disabled:cursor-default disabled:opacity-30"
        >
          新建
        </button>
      </form>
    </Modal>
  )
}
