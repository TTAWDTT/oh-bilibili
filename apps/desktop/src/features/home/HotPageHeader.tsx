import type { ReactNode } from 'react'
import type { HotChannel } from '../../shared/lib/biliChannels'

export function HotPageHeader({
  active,
  title,
  extra,
  aside,
  children,
  below,
}: {
  active: HotChannel
  title: string
  extra?: string | undefined
  aside?: ReactNode
  /** 紧邻标题的控件（每周必看的换期组）。 */
  children?: ReactNode
  /** 标题行下面的一行分区（排行榜）。 */
  below?: ReactNode
}) {
  return (
    <header
      className={`mb-4 bg-[var(--panel)] px-4 pt-4 md:px-8 ${below ? '' : 'pb-3'}`}
      data-hot-page={active}
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 md:grid-cols-[auto_minmax(0,1fr)_auto]">
        <div className="flex min-w-0 items-baseline gap-2">
          <h2 className="text-page-title text-[var(--text-1)]">{title}</h2>
          {extra ? <span className="num text-page-meta text-[var(--text-3)]">{extra}</span> : null}
        </div>
        {children ? (
          <div className="col-span-2 col-start-1 row-start-2 flex min-w-0 flex-wrap items-center gap-2 md:col-span-1 md:col-start-2 md:row-start-1">
            {children}
          </div>
        ) : null}
        {aside && (
          <div className="col-start-2 row-start-1 flex items-center justify-end md:col-start-3">
            {aside}
          </div>
        )}
      </div>
      {below}
    </header>
  )
}
