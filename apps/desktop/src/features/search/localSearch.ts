import type { Track } from '../../shared/lib/contract'
import type { LocalSearchCatalog, SearchGroup } from '../../shared/lib/ipc'
import { parseBookmarks, type VideoBookmark } from '../watch/bookmarkNotes.ts'

export type LocalHit = {
  track: Track
  sources: string[]
  page: number | null
  progress: number | null
  downloaded: boolean
  bookmarks: VideoBookmark[]
  excerpt: string
}

export function searchLocal(catalog: LocalSearchCatalog, notes: Record<string, string>, query: string): LocalHit[] {
  const term = query.trim().toLocaleLowerCase()
  if (!term) return []
  const entries = new Map<string, LocalHit>()
  const entry = (track: Track): LocalHit => {
    let hit = entries.get(track.key)
    if (!hit) {
      hit = { track, sources: [], page: null, progress: null, downloaded: false, bookmarks: [], excerpt: '' }
      entries.set(track.key, hit)
    }
    return hit
  }
  const addGroup = (group: SearchGroup, label: string): void => {
    for (const track of group.tracks) {
      const hit = entry(track)
      if (!hit.sources.includes(label)) hit.sources.push(label)
    }
  }
  for (const row of catalog.library) {
    const hit = entry(row.track)
    if (row.in_history) {
      hit.sources.push('历史')
      hit.page = row.page
      hit.progress = row.position_ms
    }
    if (row.downloaded) {
      hit.sources.push('下载')
      hit.downloaded = true
    }
  }
  for (const group of catalog.seasons) addGroup(group, `合集 · ${group.label}`)
  for (const group of catalog.cloud ?? []) addGroup(group, group.label)
  for (const track of catalog.note_tracks) entry(track)
  for (const [key, note] of Object.entries(notes)) {
    if (!note.trim()) continue
    const hit = entries.get(key) ?? entry({ key, title: key, artist: '', duration_ms: null, cover: null })
    const pages = hit.track.pages ?? (/\bP\d+\s*\[/.test(note) ? 2 : 1)
    hit.bookmarks = parseBookmarks(note, null, pages)
    if (hit.bookmarks.length) hit.sources.push('书签')
    hit.sources.push('笔记')
  }
  const matches = (s: string): boolean => s.toLocaleLowerCase().includes(term)
  return [...entries.values()].filter((hit) => {
    const note = notes[hit.track.key] ?? ''
    const whole = [hit.track.title, hit.track.artist, hit.track.key, ...hit.sources].some(matches)
    if (!whole && !matches(note) && !hit.bookmarks.some((bookmark) => matches(bookmark.label))) return false
    if (!whole) hit.bookmarks = hit.bookmarks.filter((bookmark) => matches(bookmark.label))
    const lines = note.split('\n').filter((line) => line.trim() && (whole || matches(line)))
    const plain = lines.find((line) => parseBookmarks(line, null, 1).length === 0)
    hit.excerpt = (plain ?? (hit.bookmarks.length === 0 ? lines[0] : ''))?.trim() ?? ''
    return true
  })
}
