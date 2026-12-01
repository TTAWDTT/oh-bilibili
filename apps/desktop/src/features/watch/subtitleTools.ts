import type { SubtitleCue } from '../../shared/lib/ipc'

export type MatchPart = { text: string; hit: boolean }

/** 关键词不分大小写；空关键词就是全部台词。 */
export function filterCues(cues: SubtitleCue[], query: string): SubtitleCue[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') return cues
  return cues.filter((cue) => cue.text.toLowerCase().includes(needle))
}

/** 把一句台词按命中切成片段，命中处由调用方标出来。 */
export function splitMatches(text: string, query: string): MatchPart[] {
  const needle = query.trim().toLowerCase()
  const haystack = text.toLowerCase()
  const parts: MatchPart[] = []
  let cursor = 0
  let hit = needle === '' ? -1 : haystack.indexOf(needle)
  while (hit !== -1) {
    if (hit > cursor) parts.push({ text: text.slice(cursor, hit), hit: false })
    parts.push({ text: text.slice(hit, hit + needle.length), hit: true })
    cursor = hit + needle.length
    hit = haystack.indexOf(needle, cursor)
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), hit: false })
  return parts
}

/** SRT 时间码：`00:01:02,345`。 */
function srtTime(ms: number): string {
  const total = Math.max(0, ms)
  const hours = Math.floor(total / 3_600_000)
  const minutes = Math.floor((total % 3_600_000) / 60_000)
  const seconds = Math.floor((total % 60_000) / 1000)
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(total % 1000).padStart(3, '0')}`
}

/** SRT 里空行是块分隔符，台词内部的换行要折掉。 */
const oneLine = (text: string): string => text.replace(/\s*\r?\n\s*/g, ' ')

/** SRT：序号从 1 起，块之间空一行，行尾一律 CRLF。 */
export function toSrt(cues: SubtitleCue[]): string {
  return cues
    .map((cue, index) =>
      `${index + 1}\r\n${srtTime(cue.at_ms)} --> ${srtTime(cue.end_ms ?? cue.at_ms)}\r\n${oneLine(cue.text)}\r\n`)
    .join('\r\n')
}

/** 纯文本：每行「[mm:ss] 台词」。 */
export function toPlainText(cues: SubtitleCue[]): string {
  return cues
    .map((cue) => {
      const total = Math.max(0, Math.floor(cue.at_ms / 1000))
      const time = `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`
      return `[${time}] ${oneLine(cue.text)}`
    })
    .join('\n')
}
