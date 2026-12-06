import { useEffect } from 'react'
import type { Track } from '../../shared/lib/contract'
import { toastDone, toastFailure } from '../../app/notice'
import { formatTime } from '../../shared/lib/format'
import { Icon } from '../../shared/ui/Icon'
import { TimeMark } from '../../shared/ui/TimeMark'
import { readPlayhead } from '../../shared/lib/playhead'
import * as ipc from '../../shared/lib/ipc'
import { noteMarkdown, parseBookmarks } from './bookmarkNotes'
import { useVideoNoteStore } from './videoNoteStore'

export function BookmarkList({
  track,
  currentPage,
  pageCount,
  onSeek,
  onCapture,
  bare = false,
  hideTitle = false,
}: {
  track: Track
  currentPage: number
  pageCount: number
  onCapture: () => void
  onSeek: (at: number) => void
  bare?: boolean
  hideTitle?: boolean
}) {
  const note = useVideoNoteStore((state) => state.notes[track.key] ?? '')
  const load = useVideoNoteStore((state) => state.load)
  const append = useVideoNoteStore((state) => state.append)
  const bookmarks = parseBookmarks(note, currentPage, pageCount)
  const hasNote = bookmarks.length > 0 || note.trim().length > 0

  useEffect(() => {
    load(track.key)
  }, [load, track.key])

  const add = (): void => {
    const at = Math.round(readPlayhead())
    if (append(track.key, at, currentPage, pageCount)) {
      toastDone('已记下当前时间', formatTime(at))
    } else {
      toastFailure('记下书签', new Error('本地存储不可用'))
    }
  }

  const exportMarkdown = (): void => {
    void ipc
      .saveNoteMarkdown(`${track.title} [${track.key}]`, noteMarkdown(track, currentPage, note))
      .then((path) => toastDone('笔记已导出', path))
      .catch((cause) => toastFailure('导出笔记', cause))
  }

  const action = 't press rounded-[4px] border border-[var(--line)] px-2 py-1 text-[11px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)]'

  return (
    <div data-bookmark-key={track.key} className={bare ? '' : 'px-2 py-2'}>
      <div className="flex flex-wrap items-center gap-2 px-2 py-2">
        {hideTitle ? null : <h3 className="min-w-0 truncate text-[13px] font-medium text-[var(--text-1)]">书签</h3>}
        <span className="num shrink-0 text-[11px] text-[var(--text-3)]">{bookmarks.length}</span>
        <button type="button" onClick={add} data-bookmark-add className={`${action} ml-auto`}>
          记下当前时间
        </button>
        <button type="button" onClick={onCapture} className={action}>收藏名场面</button>
        <button type="button" onClick={exportMarkdown} data-bookmark-export aria-label="导出 Markdown"
          title="导出 Markdown" className={hasNote ? action : `${action} shrink-0`}>
          {hasNote ? '导出 Markdown' : <Icon name="download" size={13} />}
        </button>
      </div>
      {bookmarks.length === 0 ? (
        <p className="px-2 pb-2 text-[12px] text-[var(--text-3)]">还没有书签</p>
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
    </div>
  )
}
