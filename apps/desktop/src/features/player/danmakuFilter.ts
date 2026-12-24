import type { DanmakuBlockType } from './danmakuSettings'

export type FilterDanmakuOptions = {
  /** 开启「防刷屏护体」，过滤纯标点、纯数字与无意义重复单字。 */
  spamShield?: boolean
}

const CLOCK_STAMP = /^(?:\d{1,2}:)?[0-5]?\d:[0-5]\d$/
const NON_WORD = /[\p{P}\p{S}\s]+/gu
const DIGITS_ONLY = /^\p{Nd}+$/u
const SINGLE_FILLER = /^[哈啊哦嗯呃额呵嘿嘻呜草61hw]$/i
const TWO_CHAR_FILLER_REPEAT = /^(ha|he|hh|ww)+h?$/i
const CJK_CHAR = /\p{Script=Han}/u

/**
 * 判断一条弹幕是否属于纯噪声/刷屏短句（用于「防刷屏护体」预设）。
 * 保留 `GG`、`NB`、`awsl`、`1:42`、`空降 1:42` 及有意义单字如 `燃`/`神`。
 */
export function isLowSignalDanmaku(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return true
  if (CLOCK_STAMP.test(trimmed)) return false
  const compact = trimmed.replace(NON_WORD, '')
  if (!compact) return true
  if (DIGITS_ONLY.test(compact)) return true
  const chars = [...compact.toLowerCase()]
  if (chars.length === 1) return SINGLE_FILLER.test(chars[0]!)
  if (TWO_CHAR_FILLER_REPEAT.test(compact)) return true
  if (new Set(chars).size === 1) {
    return CJK_CHAR.test(chars[0]!) ? chars.length >= 2 : chars.length >= 3
  }
  return false
}

/** 一条弹幕落在哪一类；顶部 5、底部 4，其余都算滚动。 */
function kindOf(mode: number): DanmakuBlockType {
  if (mode === 5) return 'top'
  if (mode === 4) return 'bottom'
  return 'roll'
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
  const words = blockWords.map((word) => word.trim().toLowerCase()).filter(Boolean)
  const types = new Set(blockTypes)
  const spamShield = options?.spamShield === true
  if (words.length === 0 && types.size === 0 && !spamShield) return items
  return items.filter((item) => {
    if (types.has(kindOf(item.mode))) return false
    if (spamShield && isLowSignalDanmaku(item.text)) return false
    if (words.length === 0) return true
    const text = item.text.toLowerCase()
    return !words.some((word) => text.includes(word))
  })
}
