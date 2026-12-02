import type { HistoryEntry } from '../../shared/lib/ipc'
import { knownPageCount } from './pageSpineLabel'

export type HistoryProgress = { page: number; position: number; duration: number }

export function historyProgress(entry: HistoryEntry): HistoryProgress {
  const page = entry.page_no ?? 1
  const multi = page > 1 || (knownPageCount(entry.track.key, entry.track.pages) ?? 0) > 1
  return {
    page,
    position: entry.position_ms,
    duration: entry.page_duration_ms ?? (entry.page_no != null && multi ? 0 : entry.track.duration_ms ?? 0),
  }
}
