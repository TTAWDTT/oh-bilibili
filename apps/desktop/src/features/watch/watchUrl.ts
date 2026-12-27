export const BILI_VIDEO_HOSTS: ReadonlySet<string> = new Set([
  'www.bilibili.com',
  'm.bilibili.com',
  'bilibili.com',
])

/** 当前分 P 的视频网址。P1 保持不带 p 的站内原形式。 */
export function watchUrl(key: string, page: number): string {
  return `https://www.bilibili.com/video/${key}${page > 1 ? `?p=${page}` : ''}`
}

/** 带秒级时间点的视频网址；seconds 非法或为 null 时回退到普通 watchUrl。 */
export function watchUrlAt(key: string, page: number, seconds: number | null): string {
  const base = watchUrl(key, page)
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return base
  const cleanSeconds = Math.floor(seconds)
  return `${base}${page > 1 ? '&' : '?'}t=${cleanSeconds}`
}

export function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw)
  } catch {
    return null
  }
}

export function parseWatchUrl(link: string): { bvid: string; page?: number; atMs?: number } | null {
  const url = parseUrl(link)
  if (!url) return null
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (!BILI_VIDEO_HOSTS.has(url.hostname)) return null
  const bvid = url.pathname.match(/^\/video\/(BV[0-9A-Za-z]{10})\/?$/)?.[1]
  if (!bvid) return null
  const page = Number(url.searchParams.get('p'))
  const seconds = Number(url.searchParams.get('t'))
  return {
    bvid,
    ...(Number.isSafeInteger(page) && page > 0 ? { page } : {}),
    ...(url.searchParams.has('t') && Number.isFinite(seconds) && seconds >= 0 ? { atMs: Math.round(seconds * 1000) } : {}),
  }
}
