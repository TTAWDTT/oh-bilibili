import { pageCountKey, setCappedCache } from '../../shared/lib/legacyWatchProgress.ts'

/** 书脊要写的内容：只有多 P 才写；有可靠断点就带上 P 号。 */
export function spineLabel(
  pages: number | null | undefined,
  resumePage: number | null | undefined,
): string | null {
  if (pages === null || pages === undefined || pages < 2) return null
  if (resumePage !== null && resumePage !== undefined && resumePage >= 1 && resumePage <= pages) {
    return `P${resumePage} / ${pages}`
  }
  return `${pages} P`
}

export function rememberPageCount(key: string, count: number): void {
  try {
    if (count >= 1) setCappedCache(pageCountKey, key, String(count))
    else localStorage.removeItem(pageCountKey + key)
  } catch {
    // 私密窗口可能禁用本地存储。
  }
}

export function knownPageCount(key: string, pages: number | null | undefined): number | null {
  if (pages && pages > 0) return pages
  try {
    const count = Number(localStorage.getItem(pageCountKey + key))
    return Number.isSafeInteger(count) && count >= 1 ? count : null
  } catch {
    return null
  }
}
