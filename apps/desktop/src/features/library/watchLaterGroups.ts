import { isFinished } from '../../shared/lib/playbackProgress.ts'
import type { WatchLaterEntry } from '../../shared/lib/ipc'
import type { WatchProgress } from '../../shared/lib/contract'
import { knownPageCount } from '../tracks/pageSpineLabel.ts'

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

export function saveLaterGroups(account: number | undefined, groups: LaterGroup[]): boolean {
  try {
    localStorage.setItem(`oh-bilibili:later-groups:${account ?? 'guest'}`, JSON.stringify(groups))
    return true
  } catch {
    return false
  }
}

export function hasFinishedLater(track: WatchLaterEntry, history = 0, progress?: WatchProgress): boolean {
  const pages = knownPageCount(track.key, track.pages)
  if (pages === null) return false
  if (pages === 1) {
    if (track.progress_seconds === -1) return true
    const at = Math.max(history, (track.progress_seconds ?? 0) * 1000)
    if (at > 0 && isFinished(at, track.duration_ms ?? 0)) return true
  }
  const finished = progress?.parts.filter((part) =>
    part.page <= pages && (part.finished || (part.position_ms > 0 &&
      isFinished(part.position_ms, part.duration_ms ?? (pages === 1 ? track.duration_ms ?? 0 : 0)))))
  return finished?.length === pages
}
