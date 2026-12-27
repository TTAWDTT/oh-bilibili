import { useEffect } from 'react'
import { atPageEnd, usePreloadSettings } from '../features/watch/nextPagePreload'
import { health, invalidateReads, prepareWatchProgress, watchPreloadNext } from '../shared/lib/ipc'
import { subscribeEvents } from '../shared/lib/events'
import { usePlayerStore } from '../features/player/playerStore'
import { useLibraryStore } from '../features/library/libraryStore'
import { useDownloadsStore } from '../features/downloads/downloadsStore'
import { useAuthStore } from '../features/auth/authStore'
import { useSeasonFollowStore } from '../features/seasons/seasonFollowStore'
import { toastWarn, toastWire } from './notice'

/** 一次性把启动时的快照拉齐，并把 bilimusic://event 分流到各个 store。 */
export function useBootstrap(): void {
  useEffect(() => {
    void prepareWatchProgress().catch(() => {})
    void health().then(({ database_backup }) => {
      if (database_backup) toastWarn('本地曲库已重建', `损坏的数据库已保留在 ${database_backup}`)
    }).catch(() => {})
    void usePlayerStore.getState().init()
    void useLibraryStore.getState().load()
    void useDownloadsStore.getState().load()
    void useAuthStore.getState().load()
    void useSeasonFollowStore.getState().load(true)

    let dispose: (() => void) | null = null
    let cancelled = false
    let lastAudioPreload = ''

    void subscribeEvents((event) => {
      const player = usePlayerStore.getState()
      switch (event.type) {
        case 'state':
          if (event.snapshot.mode !== 'listen' || event.snapshot.track?.key !== player.snapshot?.track?.key
            || event.snapshot.page?.no !== player.snapshot?.page?.no) lastAudioPreload = ''
          player.applySnapshot(event.snapshot)
          break
        case 'progress': {
          player.applyProgress(event.position_ms, event.duration_ms, event.level, event.sent_at_ms)
          const snapshot = player.snapshot
          const policy = usePreloadSettings.getState().policy
          if (policy === 'off' || snapshot?.mode !== 'listen' || snapshot.phase !== 'playing'
            || snapshot.local || snapshot.repeat === 'one' || snapshot.sleep?.kind === 'end_of_track'
            || !snapshot.track || !snapshot.page || !atPageEnd(event.position_ms, event.duration_ms)) break
          const { track, page } = snapshot
          if (track.pages && page.no >= track.pages) break
          const attempt = `${track.key}/${page.no}/${policy}`
          if (attempt !== lastAudioPreload) {
            lastAudioPreload = attempt
            void watchPreloadNext(track.key, page.no, null, policy).catch(() => {})
          }
          break
        }
        case 'now_playing':
          player.applyTrack(event.track)
          break
        case 'buffering':
          player.applyBuffering(event.track, event.position_ms)
          break
        case 'stopped':
          player.applyStopped()
          break
        case 'auth_changed':
          invalidateReads()
          useAuthStore.getState().apply(event.auth)
          break
        case 'notice':
          toastWire(event.error, event.op)
          break
        case 'download':
          useDownloadsStore.getState().upsert(event.view)
          break
        case 'downloads_changed':
          invalidateReads('downloads_list', 'download_space', 'local_search_catalog')
          void useDownloadsStore.getState().load()
          break
        case 'library_changed':
          invalidateReads('library_playlists', 'library_tracks', 'local_search_catalog')
          useLibraryStore.getState().refresh()
          break
      }
    }).then((stop) => {
      if (cancelled) stop()
      else dispose = stop
    }).catch(() => {})

    return () => {
      cancelled = true
      dispose?.()
    }
  }, [])
}
