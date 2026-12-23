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

const DEFAULT_BUCKETS = 120
const DEFAULT_MAX_PEAKS = 3
const DEFAULT_MIN_COUNT = 5
const DEFAULT_MULTIPLIER = 2.2
const LOW_SIGNAL_TEXT = /^(?:\p{Nd}|[\p{P}\s]+)$/u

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
