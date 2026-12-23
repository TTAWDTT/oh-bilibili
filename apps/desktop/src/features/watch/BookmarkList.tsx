import { useEffect } from 'react'
import type { Track } from '../../shared/lib/contract'
import { toastDone, toastFailure } from '../../app/notice'
import { Icon } from '../../shared/ui/Icon'
import { TimeMark } from '../../shared/ui/TimeMark'
import * as ipc from '../../shared/lib/ipc'
import { bookmarkSummary, noteMarkdown } from './bookmarkNotes'
import { useVideoNoteStore } from './videoNoteStore'

export function BookmarkList({
  track,
  currentPage,
  pageCount,
  onAdd,
  addDisabled,
  onSeek,
  onCapture,
  bare = false,
  hideTitle = false,
}: {
  track: Track
  currentPage: number
  pageCount: number
  onAdd: () => void
  addDisabled: boolean
  onCapture: () => void
  onSeek: (at: number) => void
  bare?: boolean
  hideTitle?: boolean
}) {
  const note = useVideoNoteStore((state) => state.notes[track.key] ?? '')
  const load = useVideoNoteStore((state) => state.load)
  const { current: bookmarks, totalCount, otherCount, hasNote, exportLabel, emptyText, footerText } =
    bookmarkSummary(note, currentPage, pageCount)

  useEffect(() => {
    load(track.key)
  }, [load, track.key])

  const exportMarkdown = (): void => {
    void ipc
      .saveNoteMarkdown(`${track.title} [${track.key}]`, noteMarkdown(track, currentPage, note))
      .then((path) => toastDone('笔记已导出', path))
      .catch((cause) => toastFailure('导出笔记', cause))
  }

  const action = 't press whitespace-nowrap rounded-[4px] border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)]'

  return (
    <div data-bookmark-key={track.key} className={bare ? '' : 'px-2 py-2'}>
      <div className="flex items-center gap-1.5 px-2 py-2">
        <div className="flex min-w-0 items-baseline gap-1.5">
          {hideTitle ? null : <h3 className="shrink-0 text-[13px] font-medium text-[var(--text-1)]">书签</h3>}
          <span className="num shrink-0 whitespace-nowrap text-[11px] text-[var(--text-3)]">
            {otherCount > 0 ? `本P ${bookmarks.length}` : bookmarks.length}
          </span>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <button type="button" onClick={onAdd} disabled={addDisabled} data-bookmark-add className={action}>
            记下当前时间
          </button>
          <button type="button" onClick={onCapture} className={action}>收藏名场面</button>
          {hasNote ? null : (
            <button
              type="button"
              onClick={exportMarkdown}
              data-bookmark-export
              aria-label="导出 Markdown"
              title="导出 Markdown"
              className={`${action} shrink-0 px-1.5`}
            >
              <Icon name="download" size={13} />
            </button>
          )}
        </div>
      </div>
      {bookmarks.length === 0 ? (
        <p className="px-2 pb-2 text-[12px] text-[var(--text-3)]">{emptyText}</p>
      ) : (
        <ol className="flex flex-col gap-y-0.5 px-1 pb-1">
          {bookmarks.map((bookmark, index) => (
            <li key={`${index}-${bookmark.page}-${bookmark.at}-${bookmark.remark}`}>
              <button
                type="button"
                data-bookmark-row
                data-bookmark-at={bookmark.at}
                onClick={() => onSeek(bookmark.at)}
                className="t flex w-full items-baseline gap-2 rounded-[4px] px-2 py-1 text-left hover:bg-[var(--panel-alt)]"
              >
                <TimeMark at={bookmark.at} page={bookmark.page} />
                <span className="line-clamp-1 min-w-0 text-[12px] text-[var(--text-1)]">
                  {bookmark.remark || (pageCount > 1 ? `P${bookmark.page}` : '')}
                </span>
              </button>
            </li>
          ))}
        </ol>
      )}
      {hasNote ? (
        <div className="flex items-center justify-between gap-2 border-t border-hairline px-2 pb-1.5 pt-2">
          <span className="num min-w-0 truncate text-[11px] text-[var(--text-3)]">{footerText}</span>
          <button
            type="button"
            onClick={exportMarkdown}
            data-bookmark-export
            title={totalCount > 0 ? `导出全部 ${totalCount} 条书签到 Markdown` : '导出视频笔记到 Markdown'}
            className={`${action} inline-flex shrink-0 items-center gap-1`}
          >
            <Icon name="download" size={12} />
            {exportLabel}
          </button>
        </div>
      ) : null}
    </div>
  )
}
