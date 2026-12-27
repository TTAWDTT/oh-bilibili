import { BILI_VIDEO_HOSTS, parseUrl } from '../watch/watchUrl.ts'

export const XOR_CODE = 23442827791579n
export const MASK_CODE = 2251799813685247n
export const MAX_AID = 1n << 51n

const BASE = 58n
const ALPHABET = 'FcwAPNKTMug3GV5Lj7EJnHpWsx4tb8haYeviqBz6rkCy12mUSDQX9RdoZf'
const ALPHABET_MAP: ReadonlyMap<string, bigint> = new Map(
  Array.from(ALPHABET, (char, index) => [char, BigInt(index)]),
)

const UNSAFE_SCHEME_RE = /(?:^|[\s"'<>([【《（])(?:javascript|data|vbscript|file):/i
const URL_TOKEN_RE = /https?:\/\/[^\s<>"'】》）」”’，。！？、]+/gi
const BARE_HOST_VIDEO_RE = /^(?:www\.|m\.)?bilibili\.com\/video\//i
const BARE_BV_RE = /^(BV[0-9A-Za-z]{10})(?:$|\s|\?)/
const BARE_AV_RE = /^av(\d+)(?:$|\s|\?)/i
const VIDEO_PATH_BV_RE = /^\/video\/(BV[0-9A-Za-z]{10})\/?$/
const VIDEO_PATH_AV_RE = /^\/video\/av(\d+)\/?$/i
const PART_TOKEN_RE = /^p(\d+)$/i
const SECONDS_TOKEN_RE = /^t=(\d+(?:\.\d+)?)$/i
const CLOCK_TOKEN_RE = /^(?:(\d{1,2})[:：])?(\d{1,2})[:：](\d{2})$/

export type BiliJumpTarget = {
  bvid: string
  aid?: number
  fromAv?: boolean
  page?: number
  atMs?: number
}

/** 纯离线 BigInt 算法：将正整数 av 号（1 <= aid < 2^51）转换为 BV 号。 */
export function avToBv(aid: number | bigint): string | null {
  let value: bigint
  if (typeof aid === 'bigint') {
    value = aid
  } else if (typeof aid === 'number' && Number.isSafeInteger(aid)) {
    value = BigInt(aid)
  } else {
    return null
  }
  if (value <= 0n || value >= MAX_AID) return null

  const filler = ALPHABET[0]!
  const chars = ['B', 'V', '1', filler, filler, filler, filler, filler, filler, filler, filler, filler]
  let index = chars.length - 1
  let tmp = (MAX_AID | value) ^ XOR_CODE
  while (tmp > 0n && index >= 3) {
    chars[index] = ALPHABET[Number(tmp % BASE)]!
    tmp /= BASE
    index -= 1
  }
  if (tmp !== 0n) return null

  ;[chars[3], chars[9]] = [chars[9]!, chars[3]!]
  ;[chars[4], chars[7]] = [chars[7]!, chars[4]!]
  return chars.join('')
}

/** 纯离线 BigInt 算法：将合法 12 位 BV1... 还原为正整数 av 号。 */
export function bvToAv(bvid: string): number | null {
  if (bvid.length !== 12 || !bvid.startsWith('BV1')) return null
  const chars = Array.from(bvid)
  if (chars.length !== 12) return null

  ;[chars[3], chars[9]] = [chars[9]!, chars[3]!]
  ;[chars[4], chars[7]] = [chars[7]!, chars[4]!]

  let tmp = 0n
  for (let i = 3; i < 12; i += 1) {
    const digit = ALPHABET_MAP.get(chars[i]!)
    if (digit === undefined) return null
    tmp = tmp * BASE + digit
  }

  const decoded = tmp ^ XOR_CODE
  if (decoded < MAX_AID || decoded >= MAX_AID * 2n) return null
  const aid = decoded & MASK_CODE
  if (aid <= 0n || aid >= MAX_AID) return null
  return Number(aid)
}

/** 格式化空降时钟（不足 1 小时输出 `01:23`，满 1 小时输出 `1:02:03`）。 */
export function formatJumpClock(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '00:00'
  const total = Math.floor(ms / 1000)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const mm = String(minutes).padStart(2, '0')
  const ss = String(seconds).padStart(2, '0')
  return hours > 0 ? `${hours}:${mm}:${ss}` : `${mm}:${ss}`
}

function parsePositiveAidString(digits: string): number | null {
  if (!/^\d+$/.test(digits) || digits.length > 16) return null
  const parsed = BigInt(digits)
  if (parsed <= 0n || parsed >= MAX_AID) return null
  return Number(parsed)
}

function parseClockTokenMs(token: string): number | null {
  const match = CLOCK_TOKEN_RE.exec(token)
  if (!match) return null
  const hours = match[1] !== undefined ? Number(match[1]) : 0
  const minutes = Number(match[2])
  const seconds = Number(match[3])
  if (!Number.isSafeInteger(hours) || !Number.isSafeInteger(minutes) || !Number.isSafeInteger(seconds)) {
    return null
  }
  if (seconds >= 60) return null
  if (match[1] !== undefined && minutes >= 60) return null
  return (hours * 3600 + minutes * 60 + seconds) * 1000
}

function parseQueryModifiers(params: URLSearchParams): { page?: number; atMs?: number } {
  const rawPage = params.get('p')
  const page = rawPage !== null && /^\d+$/.test(rawPage) ? Number(rawPage) : Number.NaN
  const rawSeconds = params.get('t')
  const seconds = rawSeconds !== null && rawSeconds.trim() !== '' ? Number(rawSeconds) : Number.NaN
  return {
    ...(Number.isSafeInteger(page) && page > 0 ? { page } : {}),
    ...(Number.isFinite(seconds) && seconds >= 0 ? { atMs: Math.round(seconds * 1000) } : {}),
  }
}

function parseTrailingModifiers(rawTail: string): { page?: number; atMs?: number } | null {
  const tail = rawTail.trim()
  if (!tail) return {}

  if (tail.startsWith('?')) {
    const queryPart = tail.slice(1)
    if (!queryPart || /\s/.test(queryPart)) return null
    const params = new URLSearchParams(queryPart)
    const parsed = parseQueryModifiers(params)
    if (parsed.page === undefined && parsed.atMs === undefined) return null
    return parsed
  }

  const tokens = tail.split(/\s+/)
  if (tokens.length > 2) return null

  let page: number | undefined
  let atMs: number | undefined

  for (const token of tokens) {
    const partMatch = PART_TOKEN_RE.exec(token)
    if (partMatch) {
      if (page !== undefined) return null
      const num = Number(partMatch[1])
      if (!Number.isSafeInteger(num) || num <= 0) return null
      page = num
      continue
    }

    const secMatch = SECONDS_TOKEN_RE.exec(token)
    if (secMatch) {
      if (atMs !== undefined) return null
      const secs = Number(secMatch[1])
      if (!Number.isFinite(secs) || secs < 0) return null
      atMs = Math.round(secs * 1000)
      continue
    }

    const clockMs = parseClockTokenMs(token)
    if (clockMs !== null) {
      if (atMs !== undefined) return null
      atMs = clockMs
      continue
    }

    return null
  }

  return {
    ...(page !== undefined ? { page } : {}),
    ...(atMs !== undefined ? { atMs } : {}),
  }
}

function parseBiliVideoUrl(rawUrl: string): BiliJumpTarget | null {
  const url = parseUrl(rawUrl)
  if (!url) return null
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (url.username || url.password) return null
  if (!BILI_VIDEO_HOSTS.has(url.hostname.toLowerCase())) return null

  const query = parseQueryModifiers(url.searchParams)

  const bvMatch = VIDEO_PATH_BV_RE.exec(url.pathname)
  if (bvMatch) {
    const bvid = bvMatch[1]!
    const aid = bvToAv(bvid)
    return {
      bvid,
      ...(aid !== null ? { aid } : {}),
      ...(query.page !== undefined ? { page: query.page } : {}),
      ...(query.atMs !== undefined ? { atMs: query.atMs } : {}),
    }
  }

  const avMatch = VIDEO_PATH_AV_RE.exec(url.pathname)
  if (avMatch) {
    const aid = parsePositiveAidString(avMatch[1]!)
    if (aid === null) return null
    const bvid = avToBv(aid)
    if (!bvid) return null
    return {
      bvid,
      aid,
      fromAv: true,
      ...(query.page !== undefined ? { page: query.page } : {}),
      ...(query.atMs !== undefined ? { atMs: query.atMs } : {}),
    }
  }

  return null
}

/**
 * 解析顶栏与分享口令中的 B 站空降目标：
 * - `bilibili.com/video/(BV|av)` 完整链接或省略协议的链接
 * - 包裹合法 B 站链接的分享文案（如 `【标题】 https://www.bilibili.com/video/BV...?p=2&t=83`）
 * - 裸 `BV...` / `av...` 号及可选尾随 `P2 1:23` 或 `?p=2&t=83`
 * 严格拒绝非官方域名、带认证信息链接以及危险协议。
 */
export function parseBiliJumpTarget(raw: string): BiliJumpTarget | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (UNSAFE_SCHEME_RE.test(trimmed)) return null

  if (trimmed.includes('://')) {
    const matches = Array.from(trimmed.matchAll(URL_TOKEN_RE))
    if (matches.length !== 1) return null
    const hit = matches[0]!
    const token = hit[0]
    const parsed = parseBiliVideoUrl(token)
    if (!parsed) return null

    const afterUrl = trimmed.slice((hit.index ?? 0) + token.length).trim()
    if (afterUrl) {
      const tail = parseTrailingModifiers(afterUrl)
      if (tail) {
        return {
          ...parsed,
          ...(parsed.page === undefined && tail.page !== undefined ? { page: tail.page } : {}),
          ...(parsed.atMs === undefined && tail.atMs !== undefined ? { atMs: tail.atMs } : {}),
        }
      }
    }
    return parsed
  }

  if (BARE_HOST_VIDEO_RE.test(trimmed)) {
    const firstSpace = trimmed.search(/\s/)
    const urlToken = firstSpace < 0 ? trimmed : trimmed.slice(0, firstSpace)
    const rest = firstSpace < 0 ? '' : trimmed.slice(firstSpace)
    const parsed = parseBiliVideoUrl(`https://${urlToken}`)
    if (!parsed) return null
    if (!rest.trim()) return parsed
    const tail = parseTrailingModifiers(rest)
    if (!tail) return null
    return {
      ...parsed,
      ...(parsed.page === undefined && tail.page !== undefined ? { page: tail.page } : {}),
      ...(parsed.atMs === undefined && tail.atMs !== undefined ? { atMs: tail.atMs } : {}),
    }
  }

  const bvMatch = BARE_BV_RE.exec(trimmed)
  if (bvMatch) {
    const bvid = bvMatch[1]!
    const tail = parseTrailingModifiers(trimmed.slice(bvid.length))
    if (!tail) return null
    const aid = bvToAv(bvid)
    return {
      bvid,
      ...(aid !== null ? { aid } : {}),
      ...(tail.page !== undefined ? { page: tail.page } : {}),
      ...(tail.atMs !== undefined ? { atMs: tail.atMs } : {}),
    }
  }

  const avMatch = BARE_AV_RE.exec(trimmed)
  if (avMatch) {
    const fullPrefixLength = 2 + avMatch[1]!.length
    const aid = parsePositiveAidString(avMatch[1]!)
    if (aid === null) return null
    const bvid = avToBv(aid)
    if (!bvid) return null
    const tail = parseTrailingModifiers(trimmed.slice(fullPrefixLength))
    if (!tail) return null
    return {
      bvid,
      aid,
      fromAv: true,
      ...(tail.page !== undefined ? { page: tail.page } : {}),
      ...(tail.atMs !== undefined ? { atMs: tail.atMs } : {}),
    }
  }

  return null
}
