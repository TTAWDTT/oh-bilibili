/**
 * 读取 localStorage 中的新键；若新键不存在而旧键存在，则读取旧值并迁移到新键后删除旧键。
 * 写入失败（如配额满或禁用存储）时保留旧键并照常返回旧值，避免丢数据或中断启动。
 */
export function readMigratedStorage(nextKey: string, legacyKey: string): string | null {
  let storage: Storage
  try {
    storage = globalThis.localStorage
  } catch {
    return null
  }
  if (!storage) return null

  let next: string | null
  try {
    next = storage.getItem(nextKey)
  } catch {
    return null
  }
  if (next !== null) return next
  if (legacyKey === nextKey) return null

  let legacy: string | null
  try {
    legacy = storage.getItem(legacyKey)
  } catch {
    return null
  }
  if (legacy === null) return null

  try {
    storage.setItem(nextKey, legacy)
  } catch {
    return legacy
  }
  try {
    storage.removeItem(legacyKey)
  } catch {
    // 新键已写入成功，删除失败时仍返回旧值
  }
  return legacy
}
