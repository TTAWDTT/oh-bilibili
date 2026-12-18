import type { WatchPart, WatchProgress } from './contract'

const pageKey = 'oh-bilibili:watch-page:'
const partKey = /^oh-bilibili:watch-(pos|len|finished):(.+):(\d+)$/
export const recentPositionKey = 'oh-bilibili:recent-positions:'
export const pageCountKey = 'oh-bilibili:page-count:'
const CACHE_LIMIT = 200

function storageKeys(): string[] {
  try {
    return Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index) ?? '')
  } catch {
    return []
  }
}

export function readLegacyWatchProgress(): { records: Record<string, WatchProgress>; keys: string[] } {
  const records = new Map<string, { lastPage: number | null; parts: Map<number, WatchPart> }>()
  const keys: string[] = []
  for (const name of storageKeys()) {
    const part = partKey.exec(name)
    if (!part && !name.startsWith(pageKey)) continue
    keys.push(name)
    const key = part?.[2] ?? name.slice(pageKey.length)
    const value = Number(localStorage.getItem(name))
    const page = part ? Number(part[3]) : value
    if (!key || !Number.isInteger(page) || page < 1 || page > 0xffff_ffff) continue
    const record = records.get(key) ?? { lastPage: null, parts: new Map<number, WatchPart>() }
    const progress = record.parts.get(page) ?? { page, position_ms: 0, duration_ms: null, finished: false }
    if (!part) {
      record.lastPage = page
    } else if (Number.isSafeInteger(value) && value >= 0) {
      switch (part[1]) {
        case 'pos': progress.position_ms = value; break
        case 'len': progress.duration_ms = value > 0 ? value : null; break
        case 'finished': progress.finished = value === 1; break
      }
    }
    record.parts.set(page, progress)
    records.set(key, record)
  }
  return {
    keys,
    records: Object.fromEntries([...records].map(([key, record]) => [key, {
      last_page: record.lastPage ?? record.parts.keys().next().value ?? null,
      parts: [...record.parts.values()],
    }])),
  }
}

export function clearLegacyHistory(key?: string): void {
  try {
    for (const name of storageKeys()) {
      const owner = [pageKey, recentPositionKey, pageCountKey].find((prefix) => name.startsWith(prefix))
      const found = owner ? name.slice(owner.length) : partKey.exec(name)?.[2]
      if (found !== undefined && (key === undefined || found === key)) localStorage.removeItem(name)
    }
  } catch {}
}

function entryTimestamp(raw: string | null): number {
  if (!raw) return 0
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return 0
    return parsed.reduce((max, item) => {
      const at = typeof item?.leftAt === 'number' && Number.isFinite(item.leftAt) ? item.leftAt : 0
      return Math.max(max, at)
    }, 0)
  } catch {
    return 0
  }
}

export function setCappedCache(prefix: string, key: string, value: string): void {
  const name = prefix + key
  localStorage.setItem(name, value)
  const keys = storageKeys().filter((entry) => entry.startsWith(prefix) && entry !== name)
  if (keys.length < CACHE_LIMIT) return
  const removeCount = keys.length - CACHE_LIMIT + 1
  const ordered = prefix === recentPositionKey
    ? keys
        .map((entry) => ({ entry, at: entryTimestamp(localStorage.getItem(entry)) }))
        .sort((left, right) => left.at - right.at)
        .map(({ entry }) => entry)
    : keys
  for (const entry of ordered.slice(0, removeCount)) {
    localStorage.removeItem(entry)
  }
}
