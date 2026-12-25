export type DanmakuItem = { at: number; text: string; color: string; mode: number; own?: boolean }

export type Flight = DanmakuItem & {
  id: number
  lane: number
  until: number
  repeats: number[]
}

const MERGE_WINDOW_MS = 2000
export const PINNED_MS = 4000

function isSortedByAt(items: readonly DanmakuItem[]): boolean {
  for (let i = 1; i < items.length; i += 1) {
    if (items[i - 1]!.at > items[i]!.at) return false
  }
  return true
}

function echoKey(item: DanmakuItem): string {
  return `${item.at}\u0000${item.mode}\u0000${item.color.length}:${item.color}\u0000${item.text}`
}

/** 先按源记录分组，再分配车道。某条未能上屏，不会改变后续同句的两秒窗口。 */
export function scheduleDanmaku(items: DanmakuItem[], merge: boolean, lanes: number, life: number): Flight[] {
  const entries: Flight[] = []
  const sorted = isSortedByAt(items) ? items : items.slice().sort((a, b) => a.at - b.at)
  // 未上屏的滚动弹幕仅需记录时间戳以维持两秒合并窗口，存 number 可避免分配 Flight 对象与 repeats 数组。
  const groupsByColor = merge ? new Map<string, Map<string, Flight | number>>() : null
  const laneCount = Math.max(0, lanes)
  const occupants = Array<Flight | undefined>(laneCount).fill(undefined)
  const occupantUntil = new Float64Array(laneCount)
  occupantUntil.fill(-Infinity)

  for (let id = 0; id < sorted.length; id += 1) {
    const item = sorted[id]!
    const at = item.at
    const mode = item.mode
    let colorGroups: Map<string, Flight | number> | undefined
    let group: Flight | number | undefined
    const trackGroup = groupsByColor !== null && mode === 1
    if (trackGroup) {
      colorGroups = groupsByColor.get(item.color)
      if (colorGroups) group = colorGroups.get(item.text)
      if (group !== undefined && !item.own) {
        if (typeof group === 'number') {
          if (at < group + MERGE_WINDOW_MS) continue
        } else if (at < group.at + MERGE_WINDOW_MS) {
          group.repeats.push(at)
          continue
        }
      }
    }
    const pinned = mode === 4 || mode === 5
    let lane = -1
    if (mode === 4) {
      for (let i = laneCount - 1; i >= 0; i -= 1) {
        if (occupantUntil[i]! <= at) {
          lane = i
          break
        }
      }
    } else {
      for (let i = 0; i < laneCount; i += 1) {
        if (occupantUntil[i]! <= at) {
          lane = i
          break
        }
      }
    }
    if (lane < 0 && item.own) {
      let target = -1
      if (mode === 4) {
        for (let i = laneCount - 1; i >= 0; i -= 1) {
          if (!occupants[i]?.own) {
            target = i
            break
          }
        }
        lane = target >= 0 ? target : laneCount - 1
      } else {
        for (let i = 0; i < laneCount; i += 1) {
          if (!occupants[i]?.own) {
            target = i
            break
          }
        }
        lane = target >= 0 ? target : 0
      }
      occupants[lane]!.until = at
      occupantUntil[lane] = at
    }
    if (lane < 0) {
      if (trackGroup) {
        if (!colorGroups) {
          colorGroups = new Map()
          groupsByColor.set(item.color, colorGroups)
        }
        colorGroups.set(item.text, at)
      }
      continue
    }
    const until = at + (pinned ? PINNED_MS : life)
    const flight: Flight = { ...item, id, lane, until, repeats: [] }
    if (trackGroup) {
      if (!colorGroups) {
        colorGroups = new Map()
        groupsByColor.set(item.color, colorGroups)
      }
      colorGroups.set(item.text, flight)
    }
    occupants[lane] = flight
    occupantUntil[lane] = until
    entries.push(flight)
  }
  return entries
}

export function visibleDanmaku(entries: Flight[], now: number, life: number): { flight: Flight; count: number }[] {
  const earliest = now - Math.max(life, PINNED_MS)
  let lo = 0, hi = entries.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (entries[mid]!.at <= earliest) lo = mid + 1
    else hi = mid
  }
  const visible: { flight: Flight; count: number }[] = []
  for (let i = lo; i < entries.length && entries[i]!.at <= now; i += 1) {
    const flight = entries[i]!
    if (flight.until <= now) continue
    const repeats = flight.repeats
    const repeatLen = repeats.length
    let count = 1
    if (repeatLen > 16) {
      let rLo = 0
      let rHi = repeatLen
      while (rLo < rHi) {
        const rMid = (rLo + rHi) >>> 1
        if (repeats[rMid]! <= now) rLo = rMid + 1
        else rHi = rMid
      }
      count += rLo
    } else {
      for (let r = 0; r < repeatLen; r += 1) {
        if (repeats[r]! > now) break
        count += 1
      }
    }
    visible.push({ flight, count })
  }
  return visible
}

/** 同一次本地发送和服务器回显只取一份，服务器中原有的相同记录各自保留。 */
export function withLocalEchoes(items: DanmakuItem[], sent: DanmakuItem[]): DanmakuItem[] {
  if (!sent.length) return items
  const singleAt = sent.length === 1 ? sent[0]!.at : null
  const sentTimes = singleAt === null ? new Set<number>() : null
  const pending = new Map<string, { list: DanmakuItem[]; head: number }>()
  for (let i = 0; i < sent.length; i += 1) {
    const item = sent[i]!
    if (sentTimes !== null) sentTimes.add(item.at)
    const k = echoKey(item)
    const bucket = pending.get(k)
    if (bucket) bucket.list.push(item)
    else pending.set(k, { list: [item], head: 0 })
  }
  const merged = new Array<DanmakuItem>(items.length)
  let remaining = sent.length
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!
    if (
      remaining > 0 &&
      (singleAt !== null ? item.at === singleAt : sentTimes!.has(item.at))
    ) {
      const bucket = pending.get(echoKey(item))
      if (bucket && bucket.head < bucket.list.length) {
        const local = bucket.list[bucket.head]!
        bucket.head += 1
        remaining -= 1
        merged[i] = local.own ? { ...item, own: true } : item
        continue
      }
    }
    merged[i] = item
  }
  if (remaining === 0) return merged
  for (const bucket of pending.values()) {
    for (let i = bucket.head; i < bucket.list.length; i += 1) {
      merged.push(bucket.list[i]!)
    }
  }
  return merged
}
