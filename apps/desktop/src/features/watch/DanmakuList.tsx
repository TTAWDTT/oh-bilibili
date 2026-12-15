import { useMemo, useState } from 'react'
import { VirtualList } from '../../shared/ui/VirtualList'
import { formatTime } from '../../shared/lib/format'
import { Icon } from '../../shared/ui/Icon'
import { isReadableDanmakuColor, type DanmakuItem } from '../player/DanmakuField'
import { useThemePreference } from '../../shared/lib/theme'

const ROW_HEIGHT = 30

export function DanmakuList({ items, onSeek }: { items: DanmakuItem[]; onSeek: (ms: number) => void }) {
  const [open, setOpen] = useState(false)
  const darkSurface = useThemePreference((s) => s.resolved === 'dark')
  const sorted = useMemo(() => open ? [...items].sort((a, b) => a.at - b.at) : [], [items, open])
  if (items.length === 0) return null

  return (
    <section className="watch-dm-directory">
      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="watch-dm-heading"
      >
        <span className="flex-1 text-left">弹幕列表</span>
        <span className="num text-xs font-normal text-[var(--text-3)]">{items.length} 条</span>
        <Icon name="chevronRight" size={14} className={open ? '-rotate-90' : 'rotate-90'} />
      </button>
      {open && (
        <div
          role="region"
          aria-label="按时间排列的弹幕"
          className="flex flex-col"
          style={{ height: Math.min(8, sorted.length) * ROW_HEIGHT }}
        >
          <VirtualList
            items={sorted}
            rowHeight={ROW_HEIGHT}
            renderRow={(item) => (
              <button type="button" onClick={() => onSeek(item.at)} title={item.text} className="watch-dm-row">
                <span className="num text-[var(--text-3)]">{formatTime(item.at)}</span>
                <span className="truncate" style={isReadableDanmakuColor(item.color, darkSurface) ? { color: item.color } : undefined}>
                  {item.text}
                </span>
              </button>
            )}
          />
        </div>
      )}
    </section>
  )
}
