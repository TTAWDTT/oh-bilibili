import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'

type VirtualListProps<T> = {
  items: readonly T[]
  rowHeight: number
  renderRow: (item: T, index: number) => ReactNode
  getKey?: ((item: T, index: number) => string | number) | undefined
  id?: string | undefined
}

const OVERSCAN = 4

/**
 * 窗口化列表：只渲染可视区加两侧缓冲，上千行也不会把 DOM 撑爆。
 * 行高固定，滚动时只读事件上的 scrollTop，不在滚动路径里做任何布局读取。
 */
export function VirtualList<T>({ items, rowHeight, renderRow, getKey, id }: VirtualListProps<T>) {
  const safeRowHeight = Number.isFinite(rowHeight) && rowHeight > 0 ? rowHeight : 1
  const boxRef = useRef<HTMLDivElement | null>(null)
  const [height, setHeight] = useState(0)
  const [offset, setOffset] = useState(0)

  useEffect(() => {
    const box = boxRef.current
    if (!box) return
    const observer = new ResizeObserver(() => setHeight(box.clientHeight))
    observer.observe(box)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const box = boxRef.current
    if (!box) return
    setOffset(Math.max(0, Math.floor(box.scrollTop / safeRowHeight) - OVERSCAN))
  }, [safeRowHeight])

  const visible = Math.max(1, Math.ceil((height || safeRowHeight * 8) / safeRowHeight) + OVERSCAN * 2)
  const first = Math.min(offset, Math.max(0, items.length - visible))
  const slice = items.slice(first, first + visible)

  return (
    <div
      id={id}
      ref={boxRef}
      className="min-h-0 flex-1 overflow-y-auto"
      onScroll={(event) => {
        // 只有跨过整行才写状态，滚动期间绝大多数事件直接丢弃。
        const next = Math.max(0, Math.floor(event.currentTarget.scrollTop / safeRowHeight) - OVERSCAN)
        setOffset((current) => (next === current ? current : next))
      }}
    >
      <div style={{ height: items.length * safeRowHeight, position: 'relative' }}>
        <div style={{ transform: `translateY(${first * safeRowHeight}px)` }}>
          {slice.map((item, index) => {
            const actualIndex = first + index
            return (
              <div key={getKey ? getKey(item, actualIndex) : actualIndex} style={{ height: safeRowHeight }}>
                {renderRow(item, actualIndex)}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}
