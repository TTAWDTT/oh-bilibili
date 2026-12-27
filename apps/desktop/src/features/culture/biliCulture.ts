export type GreetingPeriod = 'morning' | 'afternoon' | 'evening' | 'night'

export type BiliGreeting = {
  period: GreetingPeriod
  text: string
  tag: string
}

export type ListenerRank = {
  level: 1 | 2 | 3 | 4 | 5
  title: string
  nextTitle: string | null
  nextAt: number | null
  /** 当前等级区间内的进度，范围 0..1。 */
  progress: number
}

export type ListeningHabit = {
  period: GreetingPeriod
  label: string
  count: number
  total: number
  /** 占比，保留两位小数（0..1）。 */
  share: number
}

export type TopArtist = {
  name: string
  mid: number | null
  count: number
}

export type ListeningDurationEntry = {
  position_ms?: number | null
  page_duration_ms?: number | null
  track?: { duration_ms?: number | null } | null
}

export type ArtistEntry = {
  artist?: string | null
  up_mid?: number | null
  track?: { artist?: string | null; up_mid?: number | null } | null
}

export type ListeningCardStats = {
  historyCount: number
  historyHasMore?: boolean
  playlistCount: number
  momentCount: number
  noteCount: number
  topArtist: string | null
  rank: ListenerRank
  habit?: ListeningHabit | null
  listeningMs?: number
}

const MAX_SINGLE_ENTRY_MS = 24 * 60 * 60 * 1000

const HABIT_LABELS: Record<GreetingPeriod, string> = {
  morning: '早八搭子',
  afternoon: '午后摸鱼人',
  evening: '黄金档玩家',
  night: '深夜党',
}

const HABIT_TIE_ORDER: readonly GreetingPeriod[] = ['evening', 'night', 'afternoon', 'morning']

const RANK_TIERS: ReadonlyArray<{
  level: 1 | 2 | 3 | 4 | 5
  min: number
  title: string
}> = [
  { level: 1, min: 0, title: '初来乍到 · 干杯' },
  { level: 2, min: 5, title: '弹幕新星' },
  { level: 3, min: 20, title: '耳机常驻' },
  { level: 4, min: 50, title: '深夜电台搭子' },
  { level: 5, min: 100, title: '小电视守夜人' },
]

const BOOKMARK_PATTERN = /(?:\bP\d+[ \t]*)?\[(?:\d{1,2}:)?[0-5]?\d:[0-5]\d\]/g

/** 按小时返回克制的 B 站风味问候语（覆盖 0..23 四个时段）。 */
export function greetingForHour(hour: number): BiliGreeting {
  if (!Number.isFinite(hour)) {
    return { period: 'afternoon', text: '午后摸鱼，刷点好玩的', tag: '午后' }
  }
  const normalized = ((Math.floor(hour) % 24) + 24) % 24
  if (normalized >= 5 && normalized < 12) {
    return { period: 'morning', text: '早安，今天的耳机先给谁', tag: '早安' }
  }
  if (normalized >= 12 && normalized < 18) {
    return { period: 'afternoon', text: '午后摸鱼，刷点好玩的', tag: '午后' }
  }
  if (normalized >= 18 && normalized < 23) {
    return { period: 'evening', text: '下班路上，干杯', tag: '傍晚' }
  }
  return { period: 'night', text: '深夜戴好耳机，弹幕护体', tag: '深夜' }
}

/** 根据本地真实活跃分计算听歌称号。 */
export function listenerRank(score: number): ListenerRank {
  const safeScore = Number.isFinite(score) ? Math.max(0, Math.floor(score)) : 0
  let tierIndex = 0
  for (let i = 0; i < RANK_TIERS.length; i += 1) {
    if (safeScore >= RANK_TIERS[i]!.min) tierIndex = i
  }
  const current = RANK_TIERS[tierIndex]!
  const next = RANK_TIERS[tierIndex + 1]
  if (!next) {
    return {
      level: current.level,
      title: current.title,
      nextTitle: null,
      nextAt: null,
      progress: 1,
    }
  }
  const span = next.min - current.min
  const progress = Math.min(1, Math.max(0, (safeScore - current.min) / span))
  return {
    level: current.level,
    title: current.title,
    nextTitle: next.title,
    nextAt: next.min,
    progress,
  }
}

export function computeActivityScore(counts: {
  historyCount: number
  playlistCount: number
  momentCount: number
  noteCount: number
}): number {
  const clean = (value: number) => (Number.isFinite(value) && value > 0 ? Math.floor(value) : 0)
  return (
    clean(counts.historyCount) +
    clean(counts.playlistCount) * 3 +
    clean(counts.momentCount) * 2 +
    clean(counts.noteCount)
  )
}

/** 从本地视频笔记中统计真实时间书签数与非空笔记条数。 */
export function countNoteMoments(notes: Record<string, string>): {
  momentCount: number
  noteCount: number
} {
  let momentCount = 0
  let noteCount = 0
  for (const raw of Object.values(notes)) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    noteCount += 1
    const matches = trimmed.match(BOOKMARK_PATTERN)
    if (matches) momentCount += matches.length
  }
  return { momentCount, noteCount }
}

/** 从历史投稿中挑选出现次数最多的真实 UP 主名。 */
export function pickTopArtist(
  items: ReadonlyArray<{ artist?: string | null }>,
): string | null {
  const counts = new Map<string, number>()
  let winner: string | null = null
  let best = 0
  for (const item of items) {
    const name = item.artist?.trim() ?? ''
    if (!name || name === '未知' || name === '未知 UP 主') continue
    const next = (counts.get(name) ?? 0) + 1
    counts.set(name, next)
    if (next > best) {
      best = next
      winner = name
    }
  }
  return winner
}

/**
 * 统计历史记录中实际累计播放时长（毫秒）。
 * 每条记录按分 P 时长或稿件时长夹紧，防止异常/损坏的 position_ms 虚高。
 */
export function totalListeningMs(entries: ReadonlyArray<ListeningDurationEntry>): number {
  let total = 0
  for (const entry of entries) {
    const pos = entry.position_ms
    if (typeof pos !== 'number' || !Number.isFinite(pos) || pos <= 0) continue
    const pageDur = entry.page_duration_ms
    const trackDur = entry.track?.duration_ms
    const cap =
      typeof pageDur === 'number' && Number.isFinite(pageDur) && pageDur > 0
        ? pageDur
        : typeof trackDur === 'number' && Number.isFinite(trackDur) && trackDur > 0
          ? trackDur
          : Math.min(pos, MAX_SINGLE_ENTRY_MS)
    total += Math.max(0, Math.min(pos, cap))
  }
  return Math.floor(total)
}

/** 不足 1 分钟返回 null，否则输出「已陪伴 X 小时 Y 分」或「已陪伴 Y 分钟」。 */
export function formatListeningDuration(ms: number): string | null {
  if (!Number.isFinite(ms) || ms < 60_000) return null
  const totalMinutes = Math.floor(ms / 60_000)
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours > 0 && minutes > 0) return `已陪伴 ${hours} 小时 ${minutes} 分`
  if (hours > 0) return `已陪伴 ${hours} 小时`
  return `已陪伴 ${minutes} 分钟`
}

/**
 * 统计历史记录中最常听的前 N 位真实 UP 主，保留首个合法 up_mid。
 * 过滤空名与「未知」占位；同频次按首次出现顺序（最近播放优先）稳定排序。
 */
export function topArtists(
  entries: ReadonlyArray<ArtistEntry>,
  limit = 3,
): TopArtist[] {
  const max = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0
  if (max === 0) return []
  const byName = new Map<string, { name: string; mid: number | null; count: number; order: number }>()
  let order = 0
  for (const entry of entries) {
    const rawName = entry.track?.artist ?? entry.artist
    const name = rawName?.trim() ?? ''
    if (!name || name === '未知' || name === '未知 UP 主') continue
    const rawMid = entry.track?.up_mid ?? entry.up_mid
    const validMid = typeof rawMid === 'number' && Number.isSafeInteger(rawMid) && rawMid > 0 ? rawMid : null
    const existing = byName.get(name)
    if (existing) {
      existing.count += 1
      if (existing.mid === null && validMid !== null) existing.mid = validMid
    } else {
      byName.set(name, { name, mid: validMid, count: 1, order })
      order += 1
    }
  }
  return Array.from(byName.values())
    .sort((a, b) => (b.count !== a.count ? b.count - a.count : a.order - b.order))
    .slice(0, max)
    .map(({ name, mid, count }) => ({ name, mid, count }))
}

/**
 * 从真实本地播放历史时间戳（毫秒）推导常听时段称号。
 * 有效记录不足 3 条时返回 null，避免捏造画像。
 */
export function listeningHabitFromHistory(
  entries: ReadonlyArray<{ played_at?: number | null }>,
): ListeningHabit | null {
  const counts: Record<GreetingPeriod, number> = {
    morning: 0,
    afternoon: 0,
    evening: 0,
    night: 0,
  }
  let total = 0
  for (const entry of entries) {
    const ts = entry.played_at
    if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) continue
    const hour = new Date(ts).getHours()
    if (!Number.isFinite(hour)) continue
    const period = greetingForHour(hour).period
    counts[period] += 1
    total += 1
  }
  if (total < 3) return null
  let winner: GreetingPeriod = HABIT_TIE_ORDER[0]!
  let best = -1
  for (const period of HABIT_TIE_ORDER) {
    const count = counts[period]
    if (count > best) {
      best = count
      winner = period
    }
  }
  return {
    period: winner,
    label: HABIT_LABELS[winner],
    count: best,
    total,
    share: Number((best / total).toFixed(2)),
  }
}

/** 生成可复制的纯文本听歌名片，只包含真实本地统计。 */
export function formatListeningCard(stats: ListeningCardStats): string {
  const historyLabel = stats.historyHasMore ? `${stats.historyCount}+` : String(stats.historyCount)
  const lines = [
    'oh-bilibili · 我的小电视听歌名片',
    `称号：${stats.rank.title}（Lv.${stats.rank.level}）`,
    `已听/看投稿：${historyLabel}`,
    `已建歌单：${stats.playlistCount}`,
  ]
  if (stats.momentCount > 0) {
    lines.push(`名场面书签：${stats.momentCount}`)
  } else if (stats.noteCount > 0) {
    lines.push(`视频笔记：${stats.noteCount}`)
  } else {
    lines.push('名场面书签：0')
  }
  if (stats.listeningMs !== undefined) {
    const durationText = formatListeningDuration(stats.listeningMs)
    if (durationText) lines.push(durationText)
  }
  if (stats.habit) {
    lines.push(`常听时段：${stats.habit.label}（${Math.round(stats.habit.share * 100)}%）`)
  }
  if (stats.topArtist) {
    lines.push(`常听 UP 主：${stats.topArtist}`)
  }
  lines.push('哔哩哔哩 (゜-゜)つロ 干杯~')
  return lines.join('\n')
}
