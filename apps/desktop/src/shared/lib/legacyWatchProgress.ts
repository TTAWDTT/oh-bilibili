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

function safeGetItem(name: string): string | null {
  try {
    return localStorage.getItem(name)
  } catch {
    return null
  }
}

export function readLegacyWatchProgress(): { records: Record<string, WatchProgress>; keys: string[] } {
  const records = new Map<string, { lastPage: number | null; parts: Map<number, WatchPart> }>()
  const keys: string[] = []
  for (const name of storageKeys()) {
    const part = partKey.exec(name)
    if (!part && !name.startsWith(pageKey)) continue
    let raw: string | null
    try {
      raw = localStorage.getItem(name)
    } catch {
      continue
    }
    keys.push(name)
    const key = part?.[2] ?? name.slice(pageKey.length)
    const value = Number(raw)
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

function isQuotaError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const err = error as { name?: unknown; code?: unknown }
  return err.name === 'QuotaExceededError' || err.name === 'NS_ERROR_DOM_QUOTA_REACHED' || err.code === 22
}

function orderEvictionCandidates(prefix: string, keys: string[]): string[] {
  if (prefix !== recentPositionKey) return keys
  return keys
    .map((entry) => ({ entry, at: entryTimestamp(safeGetItem(entry)) }))
    .sort((left, right) => left.at - right.at)
    .map(({ entry }) => entry)
}

function writeWithQuotaRecovery(
  name: string,
  value: string,
  orderedState: { list: string[]; sorted: boolean },
  prefix: string,
): void {
  let lastError: unknown
  try {
    localStorage.setItem(name, value)
    return
  } catch (error) {
    if (!isQuotaError(error)) throw error
    lastError = error
  }
  if (!orderedState.sorted) {
    orderedState.list = orderEvictionCandidates(prefix, orderedState.list)
    orderedState.sorted = true
  }
  while (orderedState.list.length > 0) {
    const oldest = orderedState.list.shift()!
    try {
      localStorage.removeItem(oldest)
      localStorage.setItem(name, value)
      return
    } catch (error) {
      if (!isQuotaError(error)) throw error
      lastError = error
    }
  }
  throw lastError
}

export function setCappedCacheMany(prefix: string, entries: ReadonlyArray<{ key: string; value: string }>): void {
  if (entries.length === 0) return
  const deduped = new Map<string, string>()
  for (const entry of entries) {
    if (!entry.key) continue
    deduped.delete(entry.key)
    deduped.set(entry.key, entry.value)
  }
  const kept = [...deduped.entries()].slice(-CACHE_LIMIT)
  if (kept.length === 0) return
  const keepNames = new Set(kept.map(([key]) => prefix + key))
  const others = storageKeys().filter((entry) => entry.startsWith(prefix) && !keepNames.has(entry))
  const removeCount = Math.max(0, others.length + kept.length - CACHE_LIMIT)
  const orderedState = {
    list: removeCount > 0 ? orderEvictionCandidates(prefix, others) : others,
    sorted: removeCount > 0,
  }
  for (const entry of orderedState.list.splice(0, removeCount)) {
    try {
      localStorage.removeItem(entry)
    } catch {}
  }
  for (const [key, value] of kept) {
    writeWithQuotaRecovery(prefix + key, value, orderedState, prefix)
  }
}

export function setCappedCache(prefix: string, key: string, value: string): void {
  setCappedCacheMany(prefix, [{ key, value }])
}
