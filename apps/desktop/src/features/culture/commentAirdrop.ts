import { findCommentTimes } from '../watch/commentTime.ts'
import type { CommentAnchor, NotePage } from '../watch/commentTime.ts'
import { noteSentence } from '../watch/noteSentence.ts'

/** 只有 1 个有效时间点时，需要配合作者留下的空降/指路提示词才进入空降坐标条。 */
export const AIRDROP_CUE_PATTERN = /空降|指路|正片|高能|副歌|开始|跳过/

/** 摘要条最多展示 4 枚时间筹码，避免挤占评论正文首屏。 */
export const MAX_AIRDROP_CHIPS = 4

export type AirdropCommentInput = {
  id: string
  author: string
  text: string
  likes: number
}

export type CommentAirdropChip = {
  ms: number
  page: number | null
  token: string
  label: string
  start: number
}

type CommentAirdropBase = {
  commentId: string
  author: string
  text: string
  likes: number
  anchors: CommentAnchor[]
  chips: [CommentAirdropChip, ...CommentAirdropChip[]]
  totalAnchors: number
}

export type CommentAirdrop =
  | (CommentAirdropBase & { kind: 'rep' })
  | (CommentAirdropBase & { kind: 'airdrop' })

function isAnchorReachable(anchor: CommentAnchor, pages: readonly NotePage[]): boolean {
  if (anchor.invalid) return false
  if (anchor.page === null && pages.length > 1) {
    return pages.some((page) => page.duration_ms <= 0 || anchor.ms <= page.duration_ms)
  }
  return true
}

function buildChip(text: string, anchor: CommentAnchor): CommentAirdropChip {
  return {
    ms: anchor.ms,
    page: anchor.page,
    token: anchor.token,
    label: noteSentence(text, anchor).replace(/\s+/g, ' ').trim(),
    start: anchor.start,
  }
}

/**
 * 从当前已加载的一级评论里提炼「课代表 / 空降坐标」摘要：
 * - 优先取点赞最高的含 >= 2 个有效去重时间点的评论作为 `rep`（课代表）；
 * - 否则退回点赞最高的含 1 个有效时间点且命中空降提示词的评论作为 `airdrop`（空降坐标）；
 * - 均不满足时返回 `null`。
 */
export function extractCommentAirdrop(
  items: readonly AirdropCommentInput[],
  pages: readonly NotePage[],
  trackKey?: string,
): CommentAirdrop | null {
  if (items.length === 0 || pages.length === 0) return null

  let bestRep: (CommentAirdropBase & { kind: 'rep' }) | null = null
  let bestAirdrop: (CommentAirdropBase & { kind: 'airdrop' }) | null = null

  for (const item of items) {
    const anchors = findCommentTimes(item.text, pages, trackKey)
    if (anchors.length === 0) continue

    const seen = new Set<string>()
    const valid: CommentAnchor[] = []
    for (const anchor of anchors) {
      if (!isAnchorReachable(anchor, pages)) continue
      const key = `${anchor.page ?? ''}:${anchor.ms}`
      if (seen.has(key)) continue
      seen.add(key)
      valid.push(anchor)
    }
    if (valid.length === 0) continue

    const likes = Number.isFinite(item.likes) ? item.likes : 0
    if (valid.length >= 2) {
      if (bestRep && likes <= bestRep.likes) continue
      const mapped = valid.slice(0, MAX_AIRDROP_CHIPS).map((anchor) => buildChip(item.text, anchor))
      const [first, ...rest] = mapped
      if (!first) continue
      bestRep = {
        kind: 'rep',
        commentId: item.id,
        author: item.author,
        text: item.text,
        likes,
        anchors,
        chips: [first, ...rest],
        totalAnchors: valid.length,
      }
      continue
    }

    if (bestRep) continue
    if (!AIRDROP_CUE_PATTERN.test(item.text)) continue
    if (bestAirdrop && likes <= bestAirdrop.likes) continue
    const only = valid[0]
    if (!only) continue
    bestAirdrop = {
      kind: 'airdrop',
      commentId: item.id,
      author: item.author,
      text: item.text,
      likes,
      anchors,
      chips: [buildChip(item.text, only)],
      totalAnchors: 1,
    }
  }

  return bestRep ?? bestAirdrop
}
