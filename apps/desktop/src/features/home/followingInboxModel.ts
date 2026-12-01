import type { InboxFilters } from '../../app/appStore'
import type { Track } from '../../shared/lib/contract'
import type { DynamicItem, InboxTags } from '../../shared/lib/ipc'

export function trackFromPost(post: DynamicItem): Track {
  return {
    key: post.bvid, title: post.title, artist: post.author, cover: post.cover,
    duration_ms: post.duration_ms, views: post.views, danmaku: post.danmaku,
    up_avatar: post.face, up_mid: post.mid,
  }
}

export function readPosts(storageKey: string): Set<string> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
    return new Set(Array.isArray(saved) ? saved.filter((id): id is string => typeof id === 'string') : [])
  } catch {
    return new Set()
  }
}

function matchesDuration(ms: number | null, range: string): boolean {
  if (!range) return true
  if (ms === null) return false
  if (range === 'short') return ms < 600_000
  if (range === 'medium') return ms >= 600_000 && ms < 1_800_000
  return ms >= 1_800_000
}

export function inboxGroups(items: DynamicItem[], read: Set<string>, filters: InboxFilters, tags: Map<string, InboxTags>) {
  const categories = new Set<string>()
  const seasons = new Map<number, string>()
  const groups = new Map<number, DynamicItem[]>()
  const seen = new Set<string>()
  for (const item of items) {
    if (seen.has(item.bvid)) continue
    seen.add(item.bvid)
    const detail = tags.get(item.bvid)
    if (detail?.category) categories.add(detail.category)
    if (detail?.season) seasons.set(detail.season.id, detail.season.title)
    if (filters.unread && read.has(item.bvid)) continue
    if (!matchesDuration(item.duration_ms, filters.duration)) continue
    if (filters.category && detail?.category !== filters.category) continue
    if (filters.season === 'none' && (!detail || detail.season)) continue
    if (filters.season && filters.season !== 'none' && String(detail?.season?.id) !== filters.season) continue
    const group = groups.get(item.mid)
    if (group) group.push(item)
    else groups.set(item.mid, [item])
  }
  return { groups, categories, seasons }
}
