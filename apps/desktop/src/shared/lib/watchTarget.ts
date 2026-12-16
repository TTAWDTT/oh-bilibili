import type { Track } from './contract'

export type WatchTarget = {
  bvid: string
  page?: number
  title: string
}

/**
 * 解析稿件或分 P 本地下载键（`BV...` 或 `BV..._p2`）为观看页目标。
 * 非 B 站 BV 键返回 null。
 */
export function watchTargetForKey(key: string, title: string): WatchTarget | null {
  const match = /^(BV[0-9A-Za-z]+)(?:_p([1-9][0-9]*))?$/.exec(key)
  if (!match) return null
  const bvid = match[1]!
  const page = match[2] ? Number(match[2]) : undefined
  const cleanTitle = page !== undefined ? title.replace(/\s*·\s*P\d+$/, '') : title
  return page !== undefined ? { bvid, page, title: cleanTitle } : { bvid, title: cleanTitle }
}

/** 把曲目规范化为观看页导航参数（处理 `BV..._p2` 多 P 下载键）。 */
export function watchViewForTrack(
  track: Track,
  options?: { page?: number | undefined; atMs?: number | undefined },
): { kind: 'watch'; track: Track; page?: number; atMs?: number } | null {
  const target = watchTargetForKey(track.key, track.title)
  if (!target) return null
  const page = options?.page ?? target.page
  const atMs = options?.atMs
  return {
    kind: 'watch',
    track:
      target.bvid === track.key && target.title === track.title
        ? track
        : { ...track, key: target.bvid, title: target.title },
    ...(page !== undefined ? { page } : {}),
    ...(atMs !== undefined ? { atMs } : {}),
  }
}
