import { recentPositionKey, setCappedCache } from '../../shared/lib/legacyWatchProgress.ts'

export type RecentPosition = { page: number; at: number; leftAt: number }

export function readRecentPositions(key: string): RecentPosition[] {
  try {
    const raw = JSON.parse(localStorage.getItem(recentPositionKey + key) ?? '[]')
    if (!Array.isArray(raw)) return []
    return raw
      .filter((item): item is RecentPosition =>
        typeof item?.page === 'number' && Number.isInteger(item.page) && item.page > 0 &&
        typeof item?.at === 'number' && Number.isFinite(item.at) && item.at >= 5000 &&
        typeof item?.leftAt === 'number' && Number.isFinite(item.leftAt))
      .sort((left: RecentPosition, right: RecentPosition) => right.leftAt - left.leftAt)
      .slice(0, 3)
  } catch {
    return []
  }
}

export function isValidRecentPosition(
  page: number,
  at: number,
  duration: number,
  pageCount: number,
): boolean {
  return Number.isInteger(page) && page > 0 && page <= pageCount &&
    Number.isFinite(at) && at >= 5000 &&
    (duration <= 0 || at <= duration - 10_000)
}

export function rememberRecentPosition(
  key: string,
  page: number,
  at: number,
  leftAt: number,
  duration = 0,
  pageCount = Number.POSITIVE_INFINITY,
): RecentPosition[] {
  if (!isValidRecentPosition(page, at, duration, pageCount)) return readRecentPositions(key)
  const current = readRecentPositions(key)
  const existing = current.findIndex((item) => item.page === page && Math.abs(item.at - at) < 1000)
  const next = [
    { page, at, leftAt },
    ...current.filter((_, index) => index !== existing),
  ]
    .sort((left: RecentPosition, right: RecentPosition) => right.leftAt - left.leftAt)
    .slice(0, 3)
  try {
    setCappedCache(recentPositionKey, key, JSON.stringify(next))
  } catch {
    return current
  }
  return next
}
