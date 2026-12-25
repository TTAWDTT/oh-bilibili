import type { DanmakuBlockType } from './danmakuSettings'

export type FilterDanmakuOptions = {
  /** 开启「防刷屏护体」，过滤纯标点、纯数字与无意义重复单字。 */
  spamShield?: boolean
}

const CLOCK_STAMP = /^(?:\d{1,2}:)?[0-5]?\d:[0-5]\d$/
const HAS_NON_WORD = /[\p{P}\p{S}\s]/u
const NON_WORD = /[\p{P}\p{S}\s]+/gu
const DIGITS_ONLY = /^\p{Nd}+$/u
const SINGLE_FILLER = /^[哈啊哦嗯呃额呵嘿嘻呜草61hw]$/i
const TWO_CHAR_FILLER_REPEAT = /^(ha|he|hh|ww)+h?$/i
const CJK_CHAR = /\p{Script=Han}/u
const REGEXP_SPECIAL = /[.*+?^${}()|[\]\\]/g
const SAFE_REGEX_WORD = /^[\x00-\x7f\p{Script=Han}]+$/u
const WORD_REGEX_CACHE_LIMIT = 64
const wordRegexCache = new Map<string, RegExp>()

function hasOnlyDigits(text: string): boolean {
  let hasNonAscii = false
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code >= 48 && code <= 57) continue
    if (code < 128) return false
    hasNonAscii = true
  }
  return hasNonAscii ? DIGITS_ONLY.test(text) : text.length > 0
}

/**
 * 零分配检测是否由单一字符重复组成（仅针对 ASCII 与基本区汉字）。
 * 遇到其他 Unicode 字符时返回 null，交由完整小写化路径兜底。
 */
function checkRepeatedSimpleChar(compact: string): boolean | null {
  const firstCode = compact.charCodeAt(0)
  const firstIsCjk = firstCode >= 0x4e00 && firstCode <= 0x9fff
  const firstIsAscii = firstCode <= 0x7f
  if (!firstIsAscii && !firstIsCjk) return null
  const firstFolded = firstCode >= 65 && firstCode <= 90 ? firstCode + 32 : firstCode
  for (let i = 1; i < compact.length; i += 1) {
    const code = compact.charCodeAt(i)
    if (code > 0x7f && (code < 0x4e00 || code > 0x9fff)) return null
    const folded = code >= 65 && code <= 90 ? code + 32 : code
    if (folded !== firstFolded) return false
  }
  return firstIsCjk ? compact.length >= 2 : compact.length >= 3
}

function isSingleSimpleFiller(code: number): boolean {
  switch (code) {
    case 0x68: // h
    case 0x77: // w
    case 0x54c8: // 哈
    case 0x554a: // 啊
    case 0x54e6: // 哦
    case 0x55ef: // 嗯
    case 0x5443: // 呃
    case 0x989d: // 额
    case 0x5475: // 呵
    case 0x563f: // 嘿
    case 0x563b: // 嘻
    case 0x545c: // 呜
    case 0x8349: // 草
      return true
    default:
      return false
  }
}

/**
 * 零正则、零分配快速路径，覆盖常见 ASCII、基本区汉字及高频标点/空格。
 * 遇时钟分隔符、英文笑声夹杂标点或其他 Unicode 字符时返回 null，交由完整路径处理。
 */
function classifySimpleDanmaku(text: string): boolean | null {
  let keptLen = 0
  let skippedAny = false
  let allDigits = true
  let allSame = true
  let firstFolded = 0
  let firstIsCjk = false
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (
      code === 32 || // space
      code === 33 || // !
      code === 63 || // ?
      code === 0x3002 || // 。
      code === 0xff01 || // ！
      code === 0xff1f // ？
    ) {
      skippedAny = true
      continue
    }
    let folded: number
    let isDigit = false
    let isCjk = false
    if (code >= 48 && code <= 57) {
      folded = code
      isDigit = true
    } else if (code >= 65 && code <= 90) {
      folded = code + 32
    } else if (code >= 97 && code <= 122) {
      folded = code
    } else if (code >= 0x4e00 && code <= 0x9fff) {
      folded = code
      isCjk = true
    } else {
      return null
    }
    if (!isDigit) allDigits = false
    if (keptLen === 0) {
      firstFolded = folded
      firstIsCjk = isCjk
    } else if (folded !== firstFolded) {
      allSame = false
    }
    keptLen += 1
  }
  if (keptLen === 0 || allDigits) return true
  if (keptLen === 1) return isSingleSimpleFiller(firstFolded)
  if (firstFolded === 104 || firstFolded === 119) {
    if (skippedAny) return null
    if (TWO_CHAR_FILLER_REPEAT.test(text)) return true
  }
  if (allSame) return firstIsCjk ? keptLen >= 2 : keptLen >= 3
  return false
}

/**
 * 判断一条弹幕是否属于纯噪声/刷屏短句（用于「防刷屏护体」预设）。
 * 保留 `GG`、`NB`、`awsl`、`1:42`、`空降 1:42` 及有意义单字如 `燃`/`神`。
 */
export function isLowSignalDanmaku(text: string): boolean {
  const simple = classifySimpleDanmaku(text)
  if (simple !== null) return simple
  const trimmed = text.trim()
  const trimmedLen = trimmed.length
  if (trimmedLen === 0) return true
  const firstTrimmed = trimmed.charCodeAt(0)
  if (
    trimmedLen >= 4 &&
    trimmedLen <= 8 &&
    firstTrimmed >= 48 &&
    firstTrimmed <= 57 &&
    CLOCK_STAMP.test(trimmed)
  ) {
    return false
  }
  const compact = HAS_NON_WORD.test(trimmed) ? trimmed.replace(NON_WORD, '') : trimmed
  const len = compact.length
  if (len === 0) return true
  if (hasOnlyDigits(compact)) return true
  if (len === 1) return SINGLE_FILLER.test(compact)
  const c0 = compact.charCodeAt(0)
  if (len === 2 && c0 >= 0xd800 && c0 <= 0xdbff) {
    // 单个代理对字符（如 emoji）不属于 SINGLE_FILLER，直接保留。
    return false
  }
  if ((c0 === 72 || c0 === 104 || c0 === 87 || c0 === 119) && TWO_CHAR_FILLER_REPEAT.test(compact)) {
    return true
  }
  const repeated = checkRepeatedSimpleChar(compact)
  if (repeated !== null) return repeated
  const chars = [...compact.toLowerCase()]
  if (chars.length === 1) return SINGLE_FILLER.test(chars[0]!)
  if (new Set(chars).size === 1) {
    return CJK_CHAR.test(chars[0]!) ? chars.length >= 2 : chars.length >= 3
  }
  return false
}

function getCompiledWordRegex(words: readonly string[]): RegExp | null {
  for (let i = 0; i < words.length; i += 1) {
    if (!SAFE_REGEX_WORD.test(words[i]!)) return null
  }
  const cacheKey = words.join('\u0000')
  const cached = wordRegexCache.get(cacheKey)
  if (cached) return cached
  const pattern = words.map((word) => word.replace(REGEXP_SPECIAL, '\\$&')).join('|')
  const regex = new RegExp(pattern, 'iu')
  if (wordRegexCache.size >= WORD_REGEX_CACHE_LIMIT) wordRegexCache.clear()
  wordRegexCache.set(cacheKey, regex)
  return regex
}

/**
 * 画面上的弹幕只保留没被屏蔽的；右栏列表与热度仍用原记录。
 *
 * 屏蔽词按去掉首尾空格的子串匹配，大小写不敏感；空词忽略。
 * 未传入 `options.spamShield` 时保持原有行为 100% 不变。
 */
export function filterDanmaku<T extends { mode: number; text: string }>(
  items: T[],
  blockWords: readonly string[],
  blockTypes: readonly DanmakuBlockType[],
  options?: FilterDanmakuOptions,
): T[] {
  const words: string[] = []
  for (let i = 0; i < blockWords.length; i += 1) {
    const word = blockWords[i]!.trim().toLowerCase()
    if (word) words.push(word)
  }
  let blockRoll = false
  let blockTop = false
  let blockBottom = false
  for (let i = 0; i < blockTypes.length; i += 1) {
    const type = blockTypes[i]
    if (type === 'top') blockTop = true
    else if (type === 'bottom') blockBottom = true
    else if (type === 'roll') blockRoll = true
  }
  const hasTypeFilter = blockRoll || blockTop || blockBottom
  const spamShield = options?.spamShield === true
  if (words.length === 0 && !hasTypeFilter && !spamShield) return items

  const wordRegex = words.length > 0 ? getCompiledWordRegex(words) : null
  const out: T[] = []
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i]!
    if (hasTypeFilter) {
      const mode = item.mode
      if (mode === 5 ? blockTop : mode === 4 ? blockBottom : blockRoll) continue
    }
    if (spamShield && isLowSignalDanmaku(item.text)) continue
    if (words.length > 0) {
      if (wordRegex) {
        if (wordRegex.test(item.text)) continue
      } else {
        const text = item.text.toLowerCase()
        let blocked = false
        for (let w = 0; w < words.length; w += 1) {
          if (text.includes(words[w]!)) {
            blocked = true
            break
          }
        }
        if (blocked) continue
      }
    }
    out.push(item)
  }
  return out
}
