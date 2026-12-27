import { useMemo } from 'react'
import type { SubtitleCue } from '../../shared/lib/ipc'
import { formatTime } from '../../shared/lib/format'
import { Modal } from '../../shared/ui/Modal'
import { filterCues, splitMatches } from './subtitleTools'

/**
 * 字幕搜索：输入即过滤当前 P 的台词，点一行跳过去，面板留着继续找。
 * 关掉面板后搜索词不丢，字幕菜单里的导出只导匹配行。
 */
export function SubtitleSearchModal({
  open,
  cues,
  failed = false,
  onRetry,
  query,
  now,
  onQuery,
  onSeek,
  onClose,
}: {
  open: boolean
  /** 当前 P 的台词；null 表示还在取。 */
  cues: SubtitleCue[] | null
  failed?: boolean
  onRetry?: () => void
  query: string
  /** 当前播放位置，用来标出正在播的那一行。 */
  now: number
  onQuery: (query: string) => void
  onSeek: (atMs: number) => void
  onClose: () => void
}) {
  const results = useMemo(
    () => open && cues !== null
      ? filterCues(cues, query).map((cue) => ({ ...cue, parts: splitMatches(cue.text, query) }))
      : [],
    [open, cues, query],
  )

  // 台词按开始时间升序，正在播的就是最后一句已经开始的。
  const activeAt = results.findLast((cue) => cue.at_ms <= now)?.at_ms ?? null

  return (
    <Modal open={open} title="搜索字幕" description={null} onClose={onClose} width="max-w-lg">
      <input
        autoFocus
        type="text"
        inputMode="search"
        value={query}
        onChange={(event) => onQuery(event.target.value)}
        placeholder="搜台词"
        aria-label="搜台词"
        className="t w-full rounded-[4px] border border-[var(--line)] bg-[var(--ga1)] px-3 py-2 text-[13px] text-[var(--text-1)] outline-none placeholder:text-[var(--text-2)] focus:border-[var(--accent)]"
      />
      {cues === null ? (
        failed ? (
          <div role="status" className="mt-3 flex items-center gap-2 text-[12px] text-[var(--text-3)]">
            <span>字幕加载失败</span>
            {onRetry ? (
              <button type="button" onClick={onRetry} className="t text-[var(--accent)] hover:underline">
                重试
              </button>
            ) : null}
          </div>
        ) : (
          <p role="status" className="mt-3 text-[12px] text-[var(--text-3)]">正在取字幕</p>
        )
      ) : cues.length === 0 ? (
        <p role="status" className="mt-3 text-[12px] text-[var(--text-3)]">这条视频没有字幕</p>
      ) : (
        <>
          <div role="status" data-subtitle-count className="num mt-3 px-2 text-[11px] text-[var(--text-3)]">
            {results.length} 条结果
          </div>
          <ol className="mt-1 max-h-[50vh] overflow-y-auto pb-1">
            {results.map((cue, index) => {
              const on = cue.at_ms === activeAt
              return (
                <li key={`${cue.at_ms}-${index}`}>
                  <button
                    type="button"
                    data-subtitle-row
                    data-subtitle-at={cue.at_ms}
                    aria-current={on ? 'true' : undefined}
                    onClick={() => onSeek(cue.at_ms)}
                    className={`t flex w-full items-baseline gap-2 rounded-[4px] px-2 py-1 text-left ${
                      on ? 'bg-[var(--accent-soft)]' : 'hover:bg-[var(--panel-alt)]'
                    }`}
                  >
                    <span className={`num shrink-0 text-[11px] ${on ? 'text-[var(--accent)]' : 'text-[var(--text-3)]'}`}>
                      {formatTime(cue.at_ms)}
                    </span>
                    <span className={`min-w-0 text-[12px] ${on ? 'text-[var(--accent)]' : 'text-[var(--text-1)]'}`}>
                      {cue.parts.map((part, index) =>
                        part.hit ? (
                          <mark key={index} className="bg-transparent font-medium text-[var(--accent-strong)]">
                            {part.text}
                          </mark>
                        ) : (
                          part.text
                        ),
                      )}
                    </span>
                  </button>
                </li>
              )
            })}
          </ol>
        </>
      )}
    </Modal>
  )
}
