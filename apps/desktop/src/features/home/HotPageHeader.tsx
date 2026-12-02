import { PageTitle } from '../../shared/ui/PageTitle'
import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import { useAppStore } from '../../app/appStore'
import { Select } from '../../shared/ui/Select'
import { HOT_CHANNELS, type HotChannel } from '../../shared/lib/biliChannels'

/** 窄窗用选择器换页会让整页重挂，焦点先记在模块里，新页挂载时再交给它的选择器。 */
let focusChannelSelect = false

/**
 * 四个热门频道共用的页首：标题、右侧操作和可选的第二行（排行榜分区）。
 *
 * 左栏存在时频道切换只由左栏负责；只有窄窗左栏收起时才在标题旁放出选择器。
 */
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
  const navigate = useAppStore((state) => state.navigate)
  const selectRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (!focusChannelSelect) return
    focusChannelSelect = false
    // 桌面没有这个选择器，别把焦点塞给隐藏控件。
    if (window.matchMedia('(max-width: 767px)').matches) selectRef.current?.focus({ preventScroll: true })
  }, [])

  return (
    <header
      className={`mb-4 bg-[var(--panel)] px-4 pt-4 md:px-8 ${below ? '' : 'pb-3'}`}
      data-hot-page={active}
    >
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 md:grid-cols-[auto_minmax(0,1fr)_auto]">
        <PageTitle flush extra={extra}>{title}</PageTitle>
        {children ? (
          <div className="col-span-2 col-start-1 row-start-2 flex min-w-0 flex-wrap items-center gap-2 md:col-span-1 md:col-start-2 md:row-start-1">
            {children}
          </div>
        ) : null}
        <div className="col-start-2 row-start-1 flex items-center justify-end gap-3 md:col-start-3">
          {aside}
          <span className="md:hidden">
            <Select ref={selectRef} label="切换频道" data-hot-channel-select value={active}
              options={HOT_CHANNELS.map(channel => ({ value: channel.view, label: channel.label }))}
              onChange={next => {
                if (next === active) return
                focusChannelSelect = true
                navigate({ kind: next })
              }} />
          </span>
        </div>
      </div>
      {below}
    </header>
  )
}
