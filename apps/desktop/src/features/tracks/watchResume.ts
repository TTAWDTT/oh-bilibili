import { useEffect, useState } from 'react'
import type { WatchProgress } from '../../shared/lib/contract'
import * as ipc from '../../shared/lib/ipc'

export function watchResume(progress: WatchProgress | undefined) {
  const part = progress?.parts.find((part) => part.page === progress.last_page)
  return part && part.position_ms >= 5000 ? part : null
}

const pending = new Map<string, ((progress: WatchProgress | undefined) => void)[]>()

export function useResumePage(key: string | undefined) {
  const [resume, setResume] = useState<{ key: string; page: number | null } | null>(null)
  useEffect(() => {
    if (!key) return
    let cancelled = false
    if (pending.size === 0) queueMicrotask(() => {
      const batch = new Map(pending)
      pending.clear()
      void ipc.watchProgress([...batch.keys()]).then((progress) => {
        for (const [key, callbacks] of batch) {
          for (const receive of callbacks) receive(progress[key])
        }
      }).catch(() => {})
    })
    const callbacks = pending.get(key) ?? []
    callbacks.push((progress) => {
      if (!cancelled) setResume({ key, page: watchResume(progress)?.page ?? null })
    })
    pending.set(key, callbacks)
    return () => { cancelled = true }
  }, [key])
  return resume?.key === key ? resume?.page ?? null : null
}
