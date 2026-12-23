import type { Track } from '../../shared/lib/contract'
import { formatTime } from '../../shared/lib/format.ts'
import { timestampMs } from './commentTime.ts'

export type VideoBookmark = { page: number; at: number; label: string; remark: string; source: string }

const BOOKMARK = /(?:\bP(\d+)[ \t]*)?\[((?:\d{1,2}:)?[0-5]?\d:[0-5]\d)\]/g

export function parseBookmarks(
  note: string,
  currentPage: number | null,
  pageCount: number,
  maxPage?: number,
): VideoBookmark[] {
  const bookmarks: VideoBookmark[] = []
  for (const line of note.split('\n')) {
    const matches = [...line.matchAll(BOOKMARK)]
    for (const [index, match] of matches.entries()) {
      let page: number | null = 1
      if (match[1]) page = Number(match[1])
      else if (pageCount > 1) page = null
      const at = timestampMs(match[2] ?? '')
      if (
        page === null ||
        page < 1 ||
        (maxPage !== undefined && page > maxPage) ||
        (currentPage !== null && page !== currentPage) ||
        at === null
      ) continue
      const remarkStart = (match.index ?? 0) + match[0].length
      const remarkEnd = matches[index + 1]?.index ?? line.length
      const remark = line.slice(remarkStart, remarkEnd).trim()
      bookmarks.push({
        page,
        at,
        source: line.slice(match.index, remarkEnd).trim(),
        label: `${pageCount > 1 ? `P${page} ` : ''}${formatTime(at)}${remark ? ` ${remark}` : ''}`,
        remark,
      })
    }
  }
  return bookmarks.sort((left, right) => left.page - right.page || left.at - right.at)
}

export function appendBookmark(
  note: string,
  at: number,
  page: number,
  pageCount: number,
): string {
  const prefix = pageCount > 1 ? `P${page} ` : ''
  const line = `${prefix}[${formatTime(at)}] `
  if (!note) return line
  if (note.endsWith('\n\n')) return `${note}${line}`
  return `${note}${note.endsWith('\n') ? '\n' : '\n\n'}${line}`
}

export function noteMarkdown(track: Track, page: number, note: string): string {
  const title = track.title
    .replace(/[\\`*_[\]]/g, '\\$&')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
  return `# ${title}\n\n- BV：${track.key}\n- 分 P：${page}\n\n${note}\n`
}

export type BookmarkSummary = {
  current: VideoBookmark[]
  totalCount: number
  otherCount: number
  hasNote: boolean
  exportLabel: string
  emptyText: string
  footerText: string
}

/** 汇总当前分 P 与全部有效书签，保证空分 P 与导出按钮文案语义一致。 */
export function bookmarkSummary(note: string, currentPage: number, pageCount: number): BookmarkSummary {
  const current = parseBookmarks(note, currentPage, pageCount)
  const all = parseBookmarks(note, null, pageCount, pageCount)
  const totalCount = all.length
  const otherCount = Math.max(0, totalCount - current.length)
  const hasNote = note.trim().length > 0
  const exportLabel = totalCount > 0 ? `导出全部 ${totalCount}` : '导出笔记'
  const emptyText = otherCount > 0
    ? `本 P 还没有书签，其他分 P 共 ${otherCount} 条`
    : hasNote
      ? '本 P 还没有时间书签（已有笔记）'
      : '还没有书签'
  const footerText = otherCount > 0
    ? `共 ${totalCount} 条（含其他分 P）`
    : totalCount > 0
      ? `共 ${totalCount} 条书签`
      : '已有视频笔记'
  return { current, totalCount, otherCount, hasNote, exportLabel, emptyText, footerText }
}
