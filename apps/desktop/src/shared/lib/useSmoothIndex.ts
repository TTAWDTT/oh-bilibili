import { useEffect, useMemo, useState } from 'react'
import { readPlayhead } from './playhead'

function isNonDecreasing(times: readonly number[]): boolean {
  let prev = times[0]
  if (prev === undefined) return false
  for (let i = 1; i < times.length; i += 1) {
    const next = times[i]
    if (next === undefined || !(next >= prev)) return false
    prev = next
  }
  return true
}

function findIndex(times: readonly number[], ms: number, hint: number, sorted: boolean): number {
  const len = times.length
  if (len === 0) return -1
  if (!sorted) {
    let idx = -1
    for (let i = 0; i < len; i += 1) {
      const at = times[i]
      if (at !== undefined && at <= ms) idx = i
      else break
    }
    return idx
  }
  if (hint >= 0 && hint < len) {
    const cur = times[hint]
    const next = times[hint + 1]
    if (cur !== undefined && cur <= ms && (next === undefined || next > ms)) {
      return hint
    }
  }
  const first = times[0]
  if (first === undefined || ms < first) return -1
  let lo = 0
  let hi = len
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const at = times[mid]
    if (at !== undefined && at <= ms) lo = mid + 1
    else hi = mid
  }
  return lo - 1
}

/**
 * 按平滑播放位置算出「当前是第几行」，只在换行时触发重渲染。
 *
 * 原来直接订阅 snapshot.position_ms：后端每 200ms 推一次，整个歌词列表
 * 每秒重渲染 5 次，而真正变化的只有「当前行」这一个整数。
 * 播放中用游标提示命中 O(1)，跨行或跳转时退回 O(log N) 二分查找；
 * 暂停或页面隐藏时停止请求动画帧。
 */
export function useSmoothIndex(times: readonly number[], pausedAt: number | null): number {
  const [index, setIndex] = useState(-1)
  const sorted = useMemo(() => (times.length > 0 ? isNonDecreasing(times) : true), [times])

  useEffect(() => {
    if (times.length === 0) {
      setIndex(-1)
      return
    }
    let raf = 0
    let last = -2
    const tick = (): void => {
      raf = 0
      const ms = pausedAt ?? readPlayhead()
      const idx = findIndex(times, ms, last, sorted)
      if (idx !== last) {
        last = idx
        setIndex(idx)
      }
      if (pausedAt === null && !document.hidden) {
        raf = requestAnimationFrame(tick)
      }
    }
    const onVisibility = (): void => {
      if (document.hidden) {
        if (raf) {
          cancelAnimationFrame(raf)
          raf = 0
        }
      } else if (!raf) {
        tick()
      }
    }
    tick()
    if (pausedAt === null) {
      document.addEventListener('visibilitychange', onVisibility)
    }
    return () => {
      if (raf) {
        cancelAnimationFrame(raf)
        raf = 0
      }
      if (pausedAt === null) {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  }, [times, sorted, pausedAt])

  return index
}
