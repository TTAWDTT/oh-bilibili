import type { ReactNode } from 'react'
import { formatTime } from '../lib/format'

export function timeMarkLabel(at: number, page?: number) {
  return page ? `P${page} ${formatTime(at)}` : formatTime(at)
}

export function TimeMark({ at, page, current, children }: {
  at: number
  page?: number | undefined
  current?: boolean
  children?: ReactNode
}) {
  return <span className="time-mark num" data-at-ms={at} data-page={page}
    aria-current={current ? 'time' : undefined}>{children ?? formatTime(at)}</span>
}
