import { create } from 'zustand'
import { toWireError } from '../../shared/lib/errors'
import type { Playlist, Track, WireError } from '../../shared/lib/contract'
import * as ipc from '../../shared/lib/ipc'
import { toastDone, toastFailure } from '../../app/notice'

type LibraryStore = {
  playlists: Playlist[] | null
  error: WireError | null
  revision: number
  load: () => Promise<void>
  refresh: () => void
  create: (name: string) => Promise<Playlist | null>
  rename: (id: number, name: string) => Promise<Playlist | null>
  remove: (id: number) => Promise<boolean>
  add: (playlist: Playlist, key: string) => Promise<boolean>
  removeTrack: (playlistId: number, key: string) => Promise<boolean>
  reorderTrack: (playlistId: number, key: string, beforeKey: string | null) => Promise<Track[] | null>
}

let refreshTimer: number | null = null
let loadSeq = 0

export const useLibraryStore = create<LibraryStore>()((set, get) => ({
  playlists: null,
  error: null,
  revision: 0,
  load: async () => {
    const ticket = ++loadSeq
    try {
      const playlists = await ipc.libraryPlaylists()
      if (ticket !== loadSeq) return
      set({ playlists, error: null })
    } catch (cause) {
      if (ticket !== loadSeq) return
      set({ error: toWireError(cause) })
    }
  },
  refresh: () => {
    if (refreshTimer !== null) return
    refreshTimer = window.setTimeout(() => {
      refreshTimer = null
      set((state) => ({ revision: state.revision + 1 }))
      void get().load()
    }, 60)
  },
  create: async (name) => {
    const trimmed = name.trim()
    if (trimmed.length === 0) {
      toastFailure('新建歌单', { class: 'input', message: '歌单名不能为空' })
      return null
    }
    try {
      const playlist = await ipc.libraryCreate(trimmed)
      if (get().playlists !== null) {
        loadSeq += 1
        set((state) => {
          if (state.playlists === null) return state
          return {
            playlists: state.playlists.some((item) => item.id === playlist.id)
              ? state.playlists.map((item) => (item.id === playlist.id ? playlist : item))
              : [...state.playlists, playlist],
          }
        })
      }
      toastDone('歌单已创建', `《${playlist.name}》`)
      return playlist
    } catch (cause) {
      toastFailure('新建歌单', cause)
      return null
    }
  },
  rename: async (id, name) => {
    const trimmed = name.trim()
    if (trimmed.length === 0) {
      toastFailure('重命名歌单', { class: 'input', message: '歌单名不能为空' })
      return null
    }
    try {
      const updated = await ipc.libraryRename(id, trimmed)
      if (get().playlists !== null) {
        loadSeq += 1
        set((state) => ({
          playlists: state.playlists?.map((item) => (item.id === id ? updated : item)) ?? null,
        }))
      }
      toastDone('歌单已重命名', `《${updated.name}》`)
      return updated
    } catch (cause) {
      toastFailure('重命名歌单', cause)
      return null
    }
  },
  remove: async (id) => {
    try {
      await ipc.libraryDelete(id)
      if (get().playlists !== null) {
        loadSeq += 1
        set((state) => ({
          playlists: state.playlists?.filter((item) => item.id !== id) ?? null,
        }))
      }
      toastDone('歌单已删除')
      return true
    } catch (cause) {
      toastFailure('删除歌单', cause)
      return false
    }
  },
  add: async (playlist, key) => {
    try {
      await ipc.libraryAdd(playlist.id, key)
      set((state) => ({ revision: state.revision + 1 }))
      toastDone('已加入歌单', `《${playlist.name}》`)
      return true
    } catch (cause) {
      toastFailure('加入歌单', cause)
      return false
    }
  },
  removeTrack: async (playlistId, key) => {
    try {
      await ipc.libraryRemoveTrack(playlistId, key)
      set((state) => ({ revision: state.revision + 1 }))
      toastDone('已从歌单移除')
      return true
    } catch (cause) {
      toastFailure('移出歌单', cause)
      return false
    }
  },
  reorderTrack: async (playlistId, key, beforeKey) => {
    try {
      return await ipc.libraryReorder(playlistId, key, beforeKey)
    } catch (cause) {
      toastFailure('调整歌单顺序', cause)
      return null
    }
  },
}))
