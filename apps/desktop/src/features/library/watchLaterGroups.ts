import { isFinished } from '../../shared/lib/playbackProgress'
import type { WatchLaterEntry } from '../../shared/lib/ipc'
import { knownPageCount } from '../tracks/pageSpineLabel'

export type LaterGroup = { name: string; keys: string[] }

export function loadLaterGroups(account: number | undefined): LaterGroup[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(`oh-bilibili:later-groups:${account ?? 'guest'}`) ?? '[]')
    return Array.isArray(saved) ? saved.filter((group): group is LaterGroup =>
      group !== null && typeof group === 'object' && typeof group.name === 'string' &&
      Array.isArray(group.keys) && group.keys.every((key: unknown) => typeof key === 'string')) : []
  } catch {
    return []
  }
}

export function saveLaterGroups(account: number | undefined, groups: LaterGroup[]): void {
  localStorage.setItem(`oh-bilibili:later-groups:${account ?? 'guest'}`, JSON.stringify(groups))
}

export function hasFinishedLater(track: WatchLaterEntry, history: number = 0): boolean {
  const pages = knownPageCount(track.key, track.pages)
  if (pages === null) return false
  if (pages === 1) {
    if (track.progress_seconds === -1) return true
    const at = Math.max(history, (track.progress_seconds ?? 0) * 1000)
    if (at > 0 && isFinished(at, track.duration_ms ?? 0)) return true
  }
  try {
    for (let page = 1; page <= pages; page++) {
      if (localStorage.getItem(`oh-bilibili:watch-finished:${track.key}:${page}`) === '1') continue
      const at = Number(localStorage.getItem(`oh-bilibili:watch-pos:${track.key}:${page}`))
      const length = Number(localStorage.getItem(`oh-bilibili:watch-len:${track.key}:${page}`)) ||
        (pages === 1 ? track.duration_ms ?? 0 : 0)
      if (at <= 0 || !isFinished(at, length)) return false
    }
    return true
  } catch {
    return false
  }
}
