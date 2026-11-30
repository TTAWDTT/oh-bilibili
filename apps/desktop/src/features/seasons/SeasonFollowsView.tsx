import { useEffect, useRef } from 'react'
import { useAppStore } from '../../app/appStore'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { Cover } from '../../shared/ui/Cover'
import { EmptyState } from '../../shared/ui/EmptyState'
import { Icon } from '../../shared/ui/Icon'
import { PageTitle } from '../../shared/ui/PageTitle'
import { useSeasonFollowStore } from './seasonFollowStore'

const scrollTop = { top: 0 }

export function SeasonFollowsView() {
  const navigate = useAppStore((state) => state.navigate)
  const items = useSeasonFollowStore((state) => state.items)
  const refreshing = useSeasonFollowStore((state) => state.refreshing)
  const error = useSeasonFollowStore((state) => state.error)
  const load = useSeasonFollowStore((state) => state.load)
  const restored = useRef(false)

  useEffect(() => {
    if (restored.current || items === null) return
    restored.current = true
    const box = document.getElementById('scroll-main')
    if (box) box.scrollTop = scrollTop.top
  }, [items])

  if (items === null) {
    return error ? (
      <EmptyState
        icon="bookmark"
        title="合集追更没取到"
        detail={error.message}
        action={{ label: '重试', onClick: () => void load(false, true) }}
      />
    ) : (
      <BiliLoader label="正在取合集追更…" />
    )
  }

  if (items.length === 0) {
    return (
      <EmptyState
        icon="bookmark"
        title="还没有追更的合集"
        detail="在观看页的合集里点「追更」，新稿会出现在这里。"
        action={{ label: '去发现', onClick: () => navigate({ kind: 'home' }) }}
      />
    )
  }

  return (
    <div
      id="scroll-main"
      className="bili-canvas min-h-0 flex-1 overflow-y-auto px-4 pb-10 pt-6 md:px-8"
      onScroll={(event) => {
        scrollTop.top = event.currentTarget.scrollTop
      }}
    >
      <PageTitle
        extra={`${items.length} 个`}
        action={
          <button
            type="button"
            onClick={() => void load(true)}
            disabled={refreshing}
            aria-label="刷新合集追更"
            className="t press flex h-8 items-center gap-2 rounded-[4px] border border-[var(--line)] px-3 text-[13px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-40"
          >
            <Icon name="refresh" size={13} />
            {refreshing ? '刷新中…' : '刷新'}
          </button>
        }
      >
        合集追更
      </PageTitle>

      {error ? (
        <div className="mb-3 flex items-center gap-2 text-[13px] text-[var(--text-3)]">
          这次没刷新成功，先显示上次的目录。
          <button type="button" onClick={() => void load(true)} className="t text-[var(--accent)]">
            重试
          </button>
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-x-4 gap-y-5 md:grid-cols-3 xl:grid-cols-4">
        {items.map((item) => {
          const focus = `season-follow:${item.id}`
          return (
            <button
              type="button"
              key={item.id}
              data-season-follow-card
              data-focus-id={focus}
              onClick={() => navigate({ kind: 'seasonFollow', id: item.id }, undefined, focus)}
              className="group min-w-0 text-left"
            >
              <span className="relative block aspect-video overflow-hidden rounded-[6px]">
                <Cover cover={item.cover} title={item.title} width={320} className="h-full w-full" />
                {item.new_count > 0 ? (
                  <span
                    data-season-new
                    className="num absolute right-1.5 top-1.5 rounded-full bg-[var(--accent)] px-1.5 text-[11px] leading-[18px] text-white"
                  >
                    新 {item.new_count}
                  </span>
                ) : null}
              </span>
              <span className="mt-2 block line-clamp-2 break-words text-[14px] font-medium text-[var(--text-1)] group-hover:text-[var(--accent)]">
                {item.title}
              </span>
              <span className="mt-1 flex min-w-0 items-center gap-1.5 text-[12px] text-[var(--text-3)]">
                <span className="shrink-0 rounded-[3px] border border-[var(--line)] px-1 text-[10px] leading-[14px]">
                  UP
                </span>
                <span className="min-w-0 truncate">{item.owner}</span>
              </span>
              <span className="num mt-1 block truncate text-[12px] text-[var(--text-3)]">
                已看 {item.watched_count}/{item.episode_count}
                {item.next ? ` · 下一集 ${item.next.title}` : ' · 全部看完'}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}
