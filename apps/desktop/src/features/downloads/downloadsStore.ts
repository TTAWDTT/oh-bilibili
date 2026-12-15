import { toWireError } from '../../shared/lib/errors'
import { create } from 'zustand'
import type { DownloadView, WireError } from '../../shared/lib/contract'
import * as ipc from '../../shared/lib/ipc'
import { toastDone, toastFailure } from '../../app/notice'

type DownloadsStore = {
  items: DownloadView[] | null
  error: WireError | null
  pending: ReadonlySet<string>
  load: () => Promise<void>
  enqueue: (key: string) => Promise<void>
  retry: (key: string) => Promise<void>
  cancel: (key: string) => Promise<void>
  upsert: (view: DownloadView) => void
}

function merge(items: DownloadView[] | null, view: DownloadView): DownloadView[] {
  const list = items ?? []
  const index = list.findIndex((item) => item.key === view.key)
  if (index < 0) return [...list, view]
  return list.map((item, at) => (at === index ? view : item))
}

export const useDownloadsStore = create<DownloadsStore>()((set, get) => {
  const start = async (key: string, done: string): Promise<void> => {
    if (get().pending.has(key)) return
    set((state) => ({ pending: new Set(state.pending).add(key) }))
    try {
      const view = await ipc.downloadEnqueue(key)
      set((state) => ({ items: merge(state.items, view) }))
      toastDone(done, view.title)
    } catch (cause) {
      toastFailure('下载', cause)
    } finally {
      set((state) => {
        const pending = new Set(state.pending)
        pending.delete(key)
        return { pending }
      })
    }
  }

  return {
    items: null,
    error: null,
    pending: new Set(),
    load: async () => {
      try {
        set({ items: await ipc.downloadsList(), error: null })
      } catch (cause) {
        set({ error: toWireError(cause) })
      }
    },
    enqueue: (key) => start(key, '已加入下载队列'),
    retry: (key) => start(key, '已重新加入下载队列'),
    cancel: async (key) => {
      if (get().pending.has(key)) return
      const hadActive = get().items?.some((item) => item.key === key && (item.state === 'queued' || item.state === 'running')) ?? false
      set((state) => ({ pending: new Set(state.pending).add(key) }))
      try {
        const items = await ipc.downloadCancel(key)
        set({ items })
        const stillActive = items.some((item) => item.key === key && (item.state === 'queued' || item.state === 'running'))
        if (hadActive && !stillActive) toastDone('已取消下载')
      } catch (cause) {
        toastFailure('取消下载', cause)
      } finally {
        set((state) => {
          const pending = new Set(state.pending)
          pending.delete(key)
          return { pending }
        })
      }
    },
    upsert: (view) => {
      set((state) => ({ items: merge(state.items, view) }))
    },
  }
})
