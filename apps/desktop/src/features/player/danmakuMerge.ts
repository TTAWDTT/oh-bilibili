export type DanmakuItem = { at: number; text: string; color: string; mode: number; own?: boolean }

export type Flight = DanmakuItem & {
  id: number
  lane: number
  until: number
  repeats: number[]
}

const MERGE_WINDOW_MS = 2000
export const PINNED_MS = 4000

/** 先按源记录分组，再分配车道。某条未能上屏，不会改变后续同句的两秒窗口。 */
export function scheduleDanmaku(items: DanmakuItem[], merge: boolean, lanes: number, life: number): Flight[] {
  const entries: Flight[] = []
  const groups = new Map<string, Flight>()
  const occupants = Array<Flight | undefined>(lanes).fill(undefined)
  for (const [id, item] of [...items].sort((a, b) => a.at - b.at).entries()) {
    const key = merge && item.mode === 1 ? `${item.color}\u0000${item.text}` : null
    const group = key === null ? undefined : groups.get(key)
    if (group && !item.own && item.at < group.at + MERGE_WINDOW_MS) {
      group.repeats.push(item.at)
      continue
    }
    const pinned = item.mode === 4 || item.mode === 5
    const available = (flight: Flight | undefined) => !flight || flight.until <= item.at
    let lane = item.mode === 4 ? occupants.findLastIndex(available) : occupants.findIndex(available)
    if (lane < 0 && item.own) {
      const target = item.mode === 4
        ? occupants.findLastIndex((flight) => !flight?.own)
        : occupants.findIndex((flight) => !flight?.own)
      lane = target >= 0 ? target : item.mode === 4 ? lanes - 1 : 0
      occupants[lane]!.until = item.at
    }
    const flight: Flight = { ...item, id, lane, until: item.at + (pinned ? PINNED_MS : life), repeats: [] }
    if (key !== null) groups.set(key, flight)
    if (lane >= 0) {
      occupants[lane] = flight
      entries.push(flight)
    }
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
  const visible = []
  for (let i = lo; i < entries.length && entries[i]!.at <= now; i += 1) {
    const flight = entries[i]!
    if (flight.until <= now) continue
    let count = 1
    for (const at of flight.repeats) {
      if (at > now) break
      count += 1
    }
    visible.push({ flight, count })
  }
  return visible
}

/** 同一次本地发送和服务器回显只取一份，服务器中原有的相同记录各自保留。 */
export function withLocalEchoes(items: DanmakuItem[], sent: DanmakuItem[]): DanmakuItem[] {
  if (!sent.length) return items
  const key = (item: DanmakuItem) => JSON.stringify([item.at, item.mode, item.color, item.text])
  const pending = new Map<string, DanmakuItem[]>()
  for (const item of sent) {
    const k = key(item)
    const bucket = pending.get(k)
    if (bucket) bucket.push(item)
    else pending.set(k, [item])
  }
  const merged = items.map((item) => {
    const local = pending.get(key(item))?.shift()
    return local?.own ? { ...item, own: true } : item
  })
  const extra = [...pending.values()].flat()
  return extra.length === 0 ? merged : [...merged, ...extra]
}
