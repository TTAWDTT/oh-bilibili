import { PageError } from '../../shared/ui/PageError'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import * as ipc from '../../shared/lib/ipc'
import type { Track, WireError } from '../../shared/lib/contract'
import { toWireError } from '../../shared/lib/errors'
import { useAppStore } from '../../app/appStore'
import { toastFailure } from '../../app/notice'
import { Icon } from '../../shared/ui/Icon'
import { EmptyState } from '../../shared/ui/EmptyState'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { WideCard } from '../tracks/WideCard'
import { HotPageHeader } from './HotPageHeader'

type PopularList = {
  tracks: Track[]
  notes: Record<string, string>
  nextPage: number
  noMore: boolean
}

const memory: { list: PopularList | null; top: number } = { list: null, top: 0 }

export function PopularView() {
  const [list, setList] = useState(memory.list)
  const listRef = useRef(list)
  listRef.current = list
  const [error, setError] = useState<WireError | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const request = useRef(0)
  const pending = useRef(false)
  const navigate = useAppStore((state) => state.navigate)
  const scrollRef = useRef<HTMLDivElement>(null)
  const sentinelRef = useRef<HTMLDivElement>(null)
  const tracks = list?.tracks ?? null
  const nextPage = list?.nextPage ?? 0
  const noMore = list?.noMore ?? false

  const load = useCallback(async () => {
    const current = listRef.current
    if (pending.current || current?.noMore) return
    const page = current?.nextPage ?? 1
    const id = ++request.current
    pending.current = true
    setLoadingMore(page > 1)
    setError(null)
    try {
      const next = await ipc.popular(page)
      if (request.current !== id) return
      const notes = Object.fromEntries(
        next.items.filter((item) => item.note).map((item) => [item.track.key, item.note]),
      )
      const latest = listRef.current
      const previous = latest?.tracks ?? []
      const seen = new Set(previous.map((track) => track.key))
      const fresh = next.items
        .map((item) => item.track)
        .filter((track) => {
          if (seen.has(track.key)) return false
          seen.add(track.key)
          return true
        })
      const merged: PopularList = {
        tracks: [...previous, ...fresh],
        notes: { ...latest?.notes, ...notes },
        nextPage: page + 1,
        // 接口有时到末页返回空列表或全是已展示项，却还给 no_more: false。
        noMore: next.no_more || next.items.length === 0 || fresh.length === 0,
      }
      memory.list = merged
      listRef.current = merged
      setList(merged)
    } catch (cause) {
      if (request.current === id) setError(toWireError(cause))
    } finally {
      if (request.current === id) {
        pending.current = false
        setLoadingMore(false)
      }
    }
  }, [])

  const reload = useCallback(() => {
    if (pending.current) return
    memory.list = null
    listRef.current = null
    setError(null)
    setList(null)
  }, [])

  useEffect(() => () => {
    request.current += 1
    pending.current = false
  }, [])

  useEffect(() => {
    if (list === null) void load()
  }, [list, load])

  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = memory.top
  }, [])

  useEffect(() => {
    const el = sentinelRef.current
    if (!el || noMore) return
    const io = new IntersectionObserver(
      (entries) => {
        if (!error && entries.some((entry) => entry.isIntersecting)) void load()
      },
      { root: scrollRef.current, rootMargin: '900px' },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [error, nextPage, noMore, load])

  return (
    <div
      ref={scrollRef}
      id="scroll-main"
      className="min-h-0 flex-1 overflow-y-auto pb-10"
      onScroll={(event) => { memory.top = event.currentTarget.scrollTop }}
    >
      <HotPageHeader
        active="popular"
        title="综合热门"
        extra={tracks ? String(tracks.length) : undefined}
        aside={
          <button
            type="button"
            onClick={() => void ipc.openExternal('https://www.bilibili.com/v/popular/all').catch((cause) => toastFailure('打开热门规则', cause))}
            className="t press flex shrink-0 items-center gap-1 text-[12px] text-[var(--text-3)] hover:text-[var(--accent)]"
          >
            <Icon name="info" size={12} />
            热门规则
          </button>
        }
      />
      <div className="px-4 md:px-8">
        {tracks === null ? (
          error ? (
            <PageError error={error} title="热门没取到" retry={load} />
          ) : (
            <BiliLoader label="正在取热门…" />
          )
        ) : tracks.length === 0 ? (
          <EmptyState mascot="missYou" icon="biliTv" title="热门榜暂时是空的" action={{ label: '重试', onClick: reload }} />
        ) : (
          <>
            <div className="grid grid-cols-1 gap-x-8 gap-y-6 @card/hot-feed:grid-cols-2">
              {tracks.map((track) => (
                <WideCard
                  key={track.key}
                  track={track}
                  note={list?.notes[track.key] ?? null}
                  variant="popular"
                  onOpen={() => navigate({ kind: 'watch', track }, undefined, `wide:${track.key}`)}
                />
              ))}
            </div>
            <div ref={sentinelRef} className="h-1" aria-hidden />
            {error ? (
              <div className="flex items-center justify-center gap-3 py-4 text-[12px] text-[var(--text-3)]">
                <span role="status">{error.message}</span>
                <button type="button" onClick={load} className="t press text-[var(--accent)] hover:underline">
                  重试
                </button>
              </div>
            ) : loadingMore ? (
              <BiliLoader compact label="正在加载更多…" />
            ) : null}
          </>
        )}
      </div>
    </div>
  )
}
