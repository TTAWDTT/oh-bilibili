import { toWireError } from '../../shared/lib/errors'
import { create } from 'zustand'
import type { DownloadView, WireError } from '../../shared/lib/contract'
import * as ipc from '../../shared/lib/ipc'
import { toastDone, toastFailure, toastWarn } from '../../app/notice'

type DownloadsStore = {
  items: DownloadView[] | null
  error: WireError | null
  pending: ReadonlySet<string>
  load: () => Promise<void>
  enqueue: (key: string) => Promise<void>
  retry: (key: string) => Promise<void>
  retryMany: (keys: string[]) => Promise<void>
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
  let loadSeq = 0
  let structuralRev = 0

  const start = async (key: string, done: string): Promise<void> => {
    if (get().pending.has(key)) return
    set((state) => ({ pending: new Set(state.pending).add(key) }))
    try {
      const view = await ipc.downloadEnqueue(key)
      structuralRev += 1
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
      const ticket = ++loadSeq
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const revBefore = structuralRev
        try {
          const items = await ipc.downloadsList()
          if (ticket !== loadSeq) return
          if (revBefore !== structuralRev) continue
          set({ items, error: null })
          return
        } catch (cause) {
          if (ticket !== loadSeq) return
          set({ error: toWireError(cause) })
          return
        }
      }
      const revBefore = structuralRev
      try {
        const items = await ipc.downloadsList()
        if (ticket !== loadSeq) return
        if (revBefore !== structuralRev) {
          window.setTimeout(() => {
            if (ticket === loadSeq) void get().load()
          }, 120)
          return
        }
        set({ items, error: null })
      } catch (cause) {
        if (ticket !== loadSeq) return
        set({ error: toWireError(cause) })
      }
    },
    enqueue: (key) => start(key, '已加入下载队列'),
    retry: (key) => start(key, '已重新加入下载队列'),
    retryMany: async (keys) => {
      const targets = [...new Set(keys)].filter((key) => !get().pending.has(key))
      if (targets.length === 0) return
      set((state) => {
        const next = new Set(state.pending)
        for (const key of targets) next.add(key)
        return { pending: next }
      })
      let succeeded = 0
      let failed = 0
      let lastTitle = ''
      let firstError: unknown = null
      try {
        for (const key of targets) {
          try {
            const view = await ipc.downloadEnqueue(key)
            structuralRev += 1
            set((state) => ({ items: merge(state.items, view) }))
            succeeded += 1
            lastTitle = view.title
          } catch (cause) {
            failed += 1
            if (firstError === null) firstError = cause
          }
        }
      } finally {
        set((state) => {
          const next = new Set(state.pending)
          for (const key of targets) next.delete(key)
          return { pending: next }
        })
      }
      if (succeeded > 0 && failed === 0) {
        toastDone('已重新加入下载队列', succeeded === 1 ? lastTitle : `${succeeded} 项`)
      } else if (succeeded > 0) {
        toastWarn('部分重试成功', `${succeeded} 项已重新加入，${failed} 项失败`)
      } else if (firstError !== null) {
        toastFailure('全部重试', firstError)
      }
    },
    cancel: async (key) => {
      if (get().pending.has(key)) return
      const hadActive = get().items?.some((item) => item.key === key && (item.state === 'queued' || item.state === 'running')) ?? false
      set((state) => ({ pending: new Set(state.pending).add(key) }))
      try {
        const items = await ipc.downloadCancel(key)
        structuralRev += 1
        set({ items, error: null })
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
      const prev = get().items?.find((item) => item.key === view.key)
      if (!prev || prev.state !== view.state || prev.path !== view.path) {
        structuralRev += 1
      }
      set((state) => ({ items: merge(state.items, view) }))
    },
  }
})
