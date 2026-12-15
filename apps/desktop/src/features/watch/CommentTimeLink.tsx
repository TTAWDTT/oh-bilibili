import { Select } from '../../shared/ui/Select'
import { useState } from 'react'
import type { ReactNode } from 'react'
import type { CommentAnchor, NotePage } from './commentTime'
import { TimeMark } from '../../shared/ui/TimeMark'

export function CommentTimeLink({
  anchor, pages, onSeek, children,
}: {
  anchor: CommentAnchor
  pages: readonly NotePage[]
  onSeek: (ms: number, page?: number) => void
  children: ReactNode
}) {
  const [choosing, setChoosing] = useState(false)
  if (anchor.invalid) return <>{children}</>
  const ambiguous = anchor.page === null && pages.length > 1
  const disabledPart = (page: NotePage): boolean => page.duration_ms > 0 && anchor.ms > page.duration_ms
  return (
    <span>
      <button
        type="button"
        className="t text-[var(--accent)] hover:underline"
        aria-expanded={ambiguous ? choosing : undefined}
        onClick={() => ambiguous ? setChoosing(!choosing) : onSeek(anchor.ms, anchor.page ?? undefined)}
      >
        <TimeMark at={anchor.ms} page={anchor.page ?? undefined}>{children}</TimeMark>{ambiguous ? '（分 P 未注明）' : ''}
      </button>
      {choosing ? (
        <span className="ml-1 inline-flex flex-wrap items-baseline gap-1">
          {pages.length <= 8 ? (
            pages.map((page) => {
              const disabled = disabledPart(page)
              return (
                <button
                  key={page.no}
                  type="button"
                  disabled={disabled}
                  onClick={() => {
                    onSeek(anchor.ms, page.no)
                    setChoosing(false)
                  }}
                  className="t rounded-[3px] border border-[var(--line)] px-1.5 py-0.5 text-[11px] text-[var(--accent)] hover:border-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  P{page.no}
                </button>
              )
            })
          ) : (
            <Select
              label="选择分 P"
              value={null}
              onChange={(no) => {
                onSeek(anchor.ms, no)
                setChoosing(false)
              }}
              options={pages.map((page) => ({
                value: page.no,
                label: 'P' + page.no,
                disabled: disabledPart(page),
              }))}
            />
          )}
        </span>
      ) : null}
    </span>
  )
}
