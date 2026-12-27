import { PageError } from '../../shared/ui/PageError'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import * as ipc from '../../shared/lib/ipc'
import type { PreciousView as PreciousData, WireError } from '../../shared/lib/contract'
import { toWireError } from '../../shared/lib/errors'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { EmptyState } from '../../shared/ui/EmptyState'
import { HotPageHeader } from './HotPageHeader'
import { PreciousExhibit } from './PreciousExhibit'

const memory: { data: PreciousData | null; top: number; openNotes: Set<string> } = {
  data: null,
  top: 0,
  openNotes: new Set(),
}

/**
 * 入站必刷。B 站给新用户的首屏片单：一次返回全部条目，每条配一句官方推荐语。
 * 展墙按服务端顺序：每组一件宽展位加最多四件紧凑展位，只调整阅读节奏。
 */
export function PreciousView() {
  const [data, setData] = useState(memory.data)
  const [error, setError] = useState<WireError | null>(null)
  const [nonce, setNonce] = useState(0)
  const [openNotes, setOpenNotes] = useState(memory.openNotes)
  const scrollRef = useRef<HTMLDivElement>(null)

  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = memory.top
  }, [])

  useEffect(() => {
    if (memory.data !== null) return
    let cancelled = false
    setError(null)
    void ipc
      .precious()
      .then((view) => {
        if (cancelled) return
        memory.data = view
        setData(view)
      })
      .catch((cause) => {
        if (!cancelled) setError(toWireError(cause))
      })
    return () => {
      cancelled = true
    }
  }, [nonce])

  const reload = (): void => {
    memory.data = null
    setData(null)
    setError(null)
    setNonce((n) => n + 1)
  }

  const toggleNote = (key: string): void => {
    const next = new Set(openNotes)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    memory.openNotes = next
    setOpenNotes(next)
  }

  // 每五件一组：第一件宽展位，其余四件紧凑。最后一组不足五件也按同一顺序排。
  const groups: PreciousData['items'][] = []
  for (const item of data?.items ?? []) {
    const last = groups.at(-1)
    if (!last || last.length >= 5) groups.push([item])
    else last.push(item)
  }

  return (
    <div
      ref={scrollRef}
      id="scroll-main"
      className="min-h-0 flex-1 overflow-y-auto pb-10"
      onScroll={(event) => { memory.top = event.currentTarget.scrollTop }}
    >
      <HotPageHeader
        active="precious"
        title={data?.title ?? '入站必刷'}
        extra={data ? String(data.items.length) : undefined}
        aside={<span aria-hidden="true" className="precious-editing-desk" />}
      />
      <div className="px-4 md:px-8">
        {data === null ? (
          error ? (
            <PageError error={error} title="入站必刷没取到" retry={() => setNonce((n) => n + 1)} />
          ) : (
            <BiliLoader label="正在取片单…" />
          )
        ) : data.items.length === 0 ? (
          <EmptyState mascot="missYou" icon="biliTv" title="这个片单暂时是空的" action={{ label: '重试', onClick: reload }} />
        ) : (
          <div className="flex flex-col gap-8">
            {groups.map((group, index) => (
              <section key={group[0]!.track.key} aria-label={`第 ${index + 1} 组`}>
                <PreciousExhibit
                  item={group[0]!}
                  hero
                  expanded={openNotes.has(group[0]!.track.key)}
                  onToggleNote={() => toggleNote(group[0]!.track.key)}
                />
                {group.length > 1 ? (
                  <div className="mt-5 grid grid-cols-2 gap-x-3 gap-y-6 md:grid-cols-4">
                    {group.slice(1).map((item) => (
                      <PreciousExhibit
                        key={item.track.key}
                        item={item}
                        hero={false}
                        expanded={openNotes.has(item.track.key)}
                        onToggleNote={() => toggleNote(item.track.key)}
                      />
                    ))}
                  </div>
                ) : null}
              </section>
            ))}
          </div>
        )}
      </div>
    </div>
  )
}
