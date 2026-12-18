import type { SubtitleCue, SubtitleTrack } from '../../shared/lib/ipc'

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
  const total = Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0
  const hours = Math.floor(total / 3_600_000)
  const minutes = Math.floor((total % 3_600_000) / 60_000)
  const seconds = Math.floor((total % 60_000) / 1000)
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')},${String(total % 1000).padStart(3, '0')}`
}

/** SRT 里空行是块分隔符，台词内部的换行要折掉。 */
const oneLine = (text: string): string => text.replace(/\s*\r?\n\s*/g, ' ')

function srtBlock(index: number, start: number, end: number, text: string): string {
  return `${index + 1}\r\n${srtTime(start)} --> ${srtTime(end)}\r\n${text}\r\n`
}

export function toSrt(cues: SubtitleCue[]): string {
  return cues
    .map((cue, index) => srtBlock(index, cue.at_ms, cue.end_ms ?? cue.at_ms, oneLine(cue.text)))
    .join('\r\n')
}

export function subtitleLanguage(track: SubtitleTrack): string {
  return track.lan.toLowerCase().replace(/^ai-/, '').split('-')[0]!
}

export function toBilingualSrt(primary: SubtitleCue[], secondary: SubtitleCue[], query: string): string {
  const filtered = query.trim() !== ''
  const tracks = [filterCues(primary, query), secondary]
  // 两轨断句常常不同。按每次字幕出现或消失的时间切段，保留两边原有的时间。
  const changes = tracks.flatMap((track, index) => track.flatMap((cue) =>
    cue.end_ms > cue.at_ms ? [
      { time: cue.at_ms, index, cue, start: true },
      { time: cue.end_ms, index, cue, start: false },
    ] : [],
  )).sort((a, b) => a.time - b.time)
  const active = [new Set<SubtitleCue>(), new Set<SubtitleCue>()]
  const blocks: string[] = []
  let previous = 0
  for (const change of changes) {
    if (change.time > previous && (!filtered || active[0]!.size > 0)) {
      const lines = active.flatMap((track) => [...track].map((cue) => oneLine(cue.text)))
      if (lines.length) blocks.push(srtBlock(blocks.length, previous, change.time, lines.join('\r\n')))
    }
    const track = active[change.index]!
    if (change.start) track.add(change.cue)
    else track.delete(change.cue)
    previous = change.time
  }
  return blocks.join('\r\n')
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
