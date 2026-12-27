/** B 站弹幕常见的高能 / 空降 / 情绪词，按语义具体程度排序（长词优先）。 */
export const HIGH_ENERGY_KEYWORDS = [
  '前方高能',
  '高能',
  '空降',
  '名场面',
  '副歌',
  '燃起来',
  '开口跪',
  '泪目',
  '爷青回',
  '鸡皮疙瘩',
] as const

export type HighEnergyKeyword = (typeof HIGH_ENERGY_KEYWORDS)[number]

export type PeakDanmakuLine = {
  at: number
  text: string
  color?: string
}

export type HighEnergyPeak = {
  bucketIndex: number
  atMs: number
  count: number
  /** 相对中位桶密度的倍数；基准为 0 时记为 count。 */
  ratio: number
  keyword: HighEnergyKeyword | null
  reason: 'density' | 'keyword' | 'both'
  sample: string
  label: string
}

export type PeakOptions = {
  bucketCount?: number
  maxPeaks?: number
  minCount?: number
  densityMultiplier?: number
  minSpacingBuckets?: number
}

export type DanmakuHotWord = {
  word: string
  count: number
  peakAtMs: number
}

export const HIGH_ENERGY_DEFAULT_BUCKETS = 120
const DEFAULT_BUCKETS = HIGH_ENERGY_DEFAULT_BUCKETS
const DEFAULT_MAX_PEAKS = 3
const DEFAULT_MIN_COUNT = 5
const DEFAULT_MULTIPLIER = 2.2
const LOW_SIGNAL_TEXT = /^(?:\p{Nd}|[\p{P}\s]+)$/u
const OUTER_PUNCT_PATTERN = /^[\p{P}\p{S}\s]+|[\p{P}\p{S}\s]+$/gu
const FILLER_PATTERN = /^(?:[哈呵嘿嘻呜啊哦嗯呃额草]+|(?:ha|he|hh|ww)+h?)$/i
const HOT_WORD_WINDOW_MS = 5000
const MAX_HOT_WORD_LEN = 16
const AIRDROP_MIN_DELTA_MS = 3000

const AIRDROP_PREFIX_RE =
  /(?:空降(?!成功)|指路|跳[到至]|跳转|传送门?|坐标|正片|高能|副歌|高潮|跳过)(?:[\s:：,，@→>~～\-]|到|至|在|处|坐标|时间|开始|预警){0,6}(?<!\d)(?<!\d[.:：/\-])(\d{1,2})[:：]([0-5]\d)(?:[:：]([0-5]\d))?(?![\d.:：/%xX×])/
const AIRDROP_SUFFIX_RE =
  /(?<!\d)(?<!\d[.:：/\-])(\d{1,2})[:：]([0-5]\d)(?:[:：]([0-5]\d))?(?![\d.:：/%xX×])[\s,，~～\-]{0,4}(?:处|秒)?[\s]*(?:空降(?!成功)|指路|正片|高能|副歌|高潮|开始)/

export const QUICK_DANMAKU_PHRASES = [
  '前方高能',
  'awsl',
  '泪目',
  '下次一定',
  '弹幕护体',
  '干杯~',
] as const

export function formatAirdropArrival(atMs: number): string {
  const seconds = Number.isFinite(atMs) ? Math.max(0, Math.floor(atMs / 1000)) : 0
  return `空降成功 ${formatClock(seconds * 1000)}`
}

/**
 * 从单条弹幕中提取显式空降坐标（例如 `空降 1:42`、`指路 02:30`、`跳到 1:02:03`）。
 * 仅接受带明确提示词的合法时钟格式，过滤年份、画幅比例、超出 `(0, durationMs)` 的越界值，
 * 以及距离本条弹幕时刻不足 3 秒的原地坐标。
 */
export function parseDanmakuAirdrop(
  text: string,
  durationMs: number,
  fromAtMs?: number,
): number | null {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return null
  const trimmed = text.trim()
  if (!trimmed) return null
  const match = AIRDROP_PREFIX_RE.exec(trimmed) ?? AIRDROP_SUFFIX_RE.exec(trimmed)
  if (!match) return null
  const first = Number(match[1])
  const second = Number(match[2])
  const third = match[3] === undefined ? null : Number(match[3])
  const totalSeconds =
    third === null ? first * 60 + second : first * 3600 + second * 60 + third
  if (!Number.isFinite(totalSeconds)) return null
  const targetMs = totalSeconds * 1000
  if (targetMs <= 0 || targetMs >= durationMs) return null
  if (typeof fromAtMs === 'number' && Number.isFinite(fromAtMs)) {
    if (Math.abs(targetMs - fromAtMs) < AIRDROP_MIN_DELTA_MS) return null
  }
  return targetMs
}

export function findHighEnergyKeyword(text: string): HighEnergyKeyword | null {
  const trimmed = text.trim()
  if (!trimmed) return null
  for (const keyword of HIGH_ENERGY_KEYWORDS) {
    if (trimmed.includes(keyword)) return keyword
  }
  return null
}

function median(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid]!
  return (sorted[mid - 1]! + sorted[mid]!) / 2
}

function pickRepresentativeLine(
  lines: PeakDanmakuLine[],
  keyword: HighEnergyKeyword | null,
): PeakDanmakuLine | undefined {
  if (lines.length === 0) return undefined
  if (keyword) {
    const withKeyword = lines.find((line) => line.text.trim().includes(keyword))
    if (withKeyword) return withKeyword
  }
  const readable = lines.find((line) => {
    const trimmed = line.text.trim()
    return trimmed.length > 0 && !LOW_SIGNAL_TEXT.test(trimmed)
  })
  return readable ?? lines.find((line) => line.text.trim().length > 0) ?? lines[0]
}

function formatClock(ms: number): string {
  if (!Number.isFinite(ms)) return '0:00'
  const total = Math.max(0, Math.round(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = String(total % 60).padStart(2, '0')
  if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${seconds}`
  return `${minutes}:${seconds}`
}

export function formatPeakBadge(peak: Pick<HighEnergyPeak, 'label' | 'atMs'>): string {
  return `${peak.label} · 空降 ${formatClock(peak.atMs)}`
}

/**
 * 从真实弹幕中识别高能与空降片段：
 * - 密度峰：桶内弹幕数 >= minCount 且 >= densityMultiplier * 非空桶中位数
 *   （非空桶 <= 2 时仅要求 >= minCount，避免极稀疏片段里唯一的高峰被自己抵消）；
 * - 关键词命中：命中 B 站常见高能/空降/情绪词。
 * 结果按评分挑出间距足够的 Top N，并按时间顺序返回。
 */
export function detectHighEnergyPeaks(
  items: readonly PeakDanmakuLine[],
  startMs: number,
  durationMs: number,
  options: PeakOptions = {},
): HighEnergyPeak[] {
  const bucketCount = Math.floor(options.bucketCount ?? DEFAULT_BUCKETS)
  const maxPeaks = Math.max(0, Math.floor(options.maxPeaks ?? DEFAULT_MAX_PEAKS))
  const minCount = Math.max(1, Math.floor(options.minCount ?? DEFAULT_MIN_COUNT))
  const densityMultiplier = options.densityMultiplier ?? DEFAULT_MULTIPLIER
  const minSpacingBuckets = Math.max(
    1,
    Math.floor(options.minSpacingBuckets ?? Math.max(4, Math.floor(bucketCount * 0.08))),
  )

  if (
    !Number.isFinite(startMs) ||
    !Number.isFinite(durationMs) ||
    durationMs <= 0 ||
    bucketCount <= 0 ||
    maxPeaks === 0 ||
    items.length === 0
  ) {
    return []
  }

  const bucketMs = durationMs / bucketCount
  const endMs = startMs + durationMs
  const buckets: PeakDanmakuLine[][] = Array.from({ length: bucketCount }, () => [])
  for (const item of items) {
    if (!Number.isFinite(item.at) || item.at < startMs || item.at > endMs) continue
    const index = Math.min(bucketCount - 1, Math.floor((item.at - startMs) / bucketMs))
    buckets[index]!.push(item)
  }

  const nonEmptyCounts = buckets.map((lines) => lines.length).filter((count) => count > 0)
  if (nonEmptyCounts.length === 0) return []
  const baseline = nonEmptyCounts.length <= 2 ? 0 : median(nonEmptyCounts)
  const densityThreshold = Math.max(minCount, baseline * densityMultiplier)

  type Candidate = HighEnergyPeak & { score: number }
  const candidates: Candidate[] = []

  for (let i = 0; i < bucketCount; i += 1) {
    const lines = buckets[i]!
    if (lines.length === 0) continue
    const sorted = [...lines].sort((a, b) => a.at - b.at)
    const keywordCounts = new Map<HighEnergyKeyword, number>()
    for (const line of sorted) {
      const hit = findHighEnergyKeyword(line.text)
      if (hit) keywordCounts.set(hit, (keywordCounts.get(hit) ?? 0) + 1)
    }

    let bestKeyword: HighEnergyKeyword | null = null
    let bestKeywordCount = 0
    for (const keyword of HIGH_ENERGY_KEYWORDS) {
      const hitCount = keywordCounts.get(keyword) ?? 0
      if (hitCount > bestKeywordCount) {
        bestKeyword = keyword
        bestKeywordCount = hitCount
      }
    }

    const totalKeywordHits = [...keywordCounts.values()].reduce((sum, n) => sum + n, 0)
    const isDensity = sorted.length >= densityThreshold
    if (!isDensity && bestKeyword === null) continue

    const reason: HighEnergyPeak['reason'] =
      isDensity && bestKeyword !== null ? 'both' : isDensity ? 'density' : 'keyword'
    const representative = pickRepresentativeLine(sorted, bestKeyword)
    const sample = representative?.text.trim() ?? ''
    if (!sample) continue

    const atMs = representative?.at ?? startMs + (i + 0.5) * bucketMs
    const ratio = baseline > 0 ? Number((sorted.length / baseline).toFixed(2)) : sorted.length
    const score =
      (reason === 'both' ? 1000 : reason === 'density' ? 600 : 200) +
      sorted.length * 10 +
      totalKeywordHits * 15

    candidates.push({
      bucketIndex: i,
      atMs,
      count: sorted.length,
      ratio,
      keyword: bestKeyword,
      reason,
      sample,
      label: bestKeyword ?? '前方高能',
      score,
    })
  }

  candidates.sort((a, b) => b.score - a.score || a.bucketIndex - b.bucketIndex)

  const picked: Candidate[] = []
  for (const candidate of candidates) {
    if (picked.some((existing) => Math.abs(existing.bucketIndex - candidate.bucketIndex) < minSpacingBuckets)) {
      continue
    }
    picked.push(candidate)
    if (picked.length === maxPeaks) break
  }

  return picked
    .sort((a, b) => a.atMs - b.atMs)
    .map(({ score: _score, ...peak }) => peak)
}

function normalizeHotWord(raw: string): string {
  return raw.trim().replace(OUTER_PUNCT_PATTERN, '').replace(/\s+/g, ' ')
}

function isTrivialHotWord(normalized: string): boolean {
  const compact = normalized.replace(/[\p{P}\p{S}\s]+/gu, '')
  if (compact.length < 2) return true
  if (/^\p{Nd}+$/u.test(compact)) return true
  if (FILLER_PATTERN.test(compact)) return true
  const chars = [...compact.toLowerCase()]
  if (new Set(chars).size === 1) return true
  return false
}

function findDensestTimestamp(timestamps: readonly number[]): number {
  const sorted = [...timestamps].sort((a, b) => a - b)
  if (sorted.length === 0) return 0
  let bestStart = sorted[0]!
  let bestCount = 0
  let left = 0
  for (let right = 0; right < sorted.length; right += 1) {
    while (sorted[right]! - sorted[left]! > HOT_WORD_WINDOW_MS) {
      left += 1
    }
    const count = right - left + 1
    if (count > bestCount) {
      bestCount = count
      bestStart = sorted[left]!
    }
  }
  return bestStart
}

/**
 * 从当前真实弹幕中提取高频复现的 B 站热词/短句及其最密集爆发时刻。
 * 忽略单字、纯数字、纯标点与重复笑声等无意义填充词；无复现词时返回空数组。
 */
export function extractDanmakuHotWords(
  items: readonly PeakDanmakuLine[],
  limit = 5,
): DanmakuHotWord[] {
  const maxItems = Math.max(0, Math.floor(limit))
  if (maxItems === 0 || items.length === 0) return []

  type BucketEntry = {
    labelCounts: Map<string, number>
    timestamps: number[]
    isKeyword: boolean
  }
  const byKey = new Map<string, BucketEntry>()
  const record = (word: string, at: number, isKeyword: boolean): void => {
    const key = word.toLowerCase()
    let entry = byKey.get(key)
    if (!entry) {
      entry = { labelCounts: new Map(), timestamps: [], isKeyword }
      byKey.set(key, entry)
    } else if (isKeyword) {
      entry.isKeyword = true
    }
    entry.labelCounts.set(word, (entry.labelCounts.get(word) ?? 0) + 1)
    entry.timestamps.push(at)
  }

  for (const item of items) {
    if (!Number.isFinite(item.at) || item.at < 0) continue
    const normalized = normalizeHotWord(item.text)
    if (!normalized || isTrivialHotWord(normalized)) continue
    const keyword = findHighEnergyKeyword(normalized)
    if (normalized.length <= MAX_HOT_WORD_LEN) {
      record(normalized, item.at, keyword !== null && keyword === normalized)
    }
    if (keyword && keyword !== normalized) {
      record(keyword, item.at, true)
    }
  }

  type Candidate = DanmakuHotWord & { key: string; isKeyword: boolean; firstAtMs: number }
  const candidates: Candidate[] = []
  for (const [key, entry] of byKey.entries()) {
    const count = entry.timestamps.length
    if (count < 2) continue
    let word = key
    let bestLabelCount = -1
    for (const [label, labelCount] of entry.labelCounts.entries()) {
      if (labelCount > bestLabelCount) {
        bestLabelCount = labelCount
        word = label
      }
    }
    const peakAtMs = findDensestTimestamp(entry.timestamps)
    const firstAtMs = Math.min(...entry.timestamps)
    candidates.push({
      key,
      word,
      count,
      peakAtMs,
      isKeyword: entry.isKeyword,
      firstAtMs,
    })
  }

  candidates.sort(
    (a, b) =>
      b.count - a.count ||
      Number(b.isKeyword) - Number(a.isKeyword) ||
      b.key.length - a.key.length ||
      a.firstAtMs - b.firstAtMs,
  )

  const picked: Candidate[] = []
  for (const candidate of candidates) {
    const overlaps = picked.some(
      (existing) => existing.key.includes(candidate.key) || candidate.key.includes(existing.key),
    )
    if (overlaps) continue
    picked.push(candidate)
    if (picked.length === maxItems) break
  }

  return picked.map(({ word, count, peakAtMs }) => ({ word, count, peakAtMs }))
}
