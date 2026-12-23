import { useMemo } from 'react'
import { useAppStore, type AuthorRoute } from '../../app/appStore'
import { toastFailure } from '../../app/notice'
import type { Track } from '../../shared/lib/contract'
import { openExternal } from '../../shared/lib/ipc'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { EmptyState } from '../../shared/ui/EmptyState'
import { usePlayerStore } from '../player/playerStore'
import { ContentGrid } from '../tracks/ContentGrid'
import type { SpaceFailure } from './AuthorSpace'
import { AuthorVideoForm, AuthorVideoResults } from './AuthorVideoSearch'

const orders = [['pubdate', '最新发布'], ['click', '最多播放'], ['stow', '最多收藏']] as const
type Order = (typeof orders)[number][0]

type Props = {
  view: AuthorRoute
  tracks: Track[] | null
  listVersion: number
  pinned: Track | null
  order: Order
  onOrder: (order: Order) => void
  isFallback: boolean
  spaceError?: SpaceFailure | null
  canSort?: boolean
  switchingOrder?: boolean
  loadingMore: boolean
  loadMoreError?: SpaceFailure | null
  onNeedMore: () => void
  onRetry?: () => void
  onLogin?: () => void
}

export function AuthorSubmissions({
  view,
  tracks,
  pinned,
  listVersion,
  order,
  onOrder,
  isFallback,
  spaceError = null,
  canSort = Boolean(tracks?.length),
  switchingOrder = false,
  loadingMore,
  loadMoreError = null,
  onNeedMore,
  onRetry,
  onLogin,
}: Props) {
  const activeKey = usePlayerStore(state => state.snapshot?.track?.key ?? null)
  const playing = usePlayerStore(state => state.snapshot?.phase === 'playing')
  const focusSearch = useAppStore(state => state.focusSearch)
  const searchFor = useAppStore(state => state.setHeroQuery)
  const { mid, videoQuery } = view
  const gallery = useMemo(() => {
    const list = tracks ?? []
    return pinned ? [pinned, ...list.filter(track => track.key !== pinned.key)] : list
  }, [tracks, pinned])

  const openSpace = () => {
    if (!mid) return
    void openExternal(`https://space.bilibili.com/${mid}`).catch(cause => toastFailure('打开空间', cause))
  }

  const emptyDetail = !mid ? '缺少 UP 主 UID，无法读取空间投稿。' : isFallback ? spaceError?.detail : undefined

  const primaryAction = !mid
    ? { label: '回到搜索', onClick: focusSearch }
    : isFallback && spaceError?.canLogin && onLogin
      ? { label: '去登录', onClick: onLogin }
      : isFallback && onRetry
        ? { label: '重试', onClick: onRetry }
        : { label: '在 B 站打开空间', onClick: openSpace }

  const showSecondaryRetry = Boolean(mid && isFallback && spaceError?.canLogin && onLogin && spaceError.retryable && onRetry)

  return <section aria-label="作者投稿" className="min-w-0">
    {mid && (
      <div className="mb-4 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        {!videoQuery && !isFallback && canSort && (
          <div role="group" aria-label="投稿排序" className="flex max-w-full flex-wrap items-center gap-0.5">
            {orders.map(([value, label]) => (
              <button key={value} type="button" aria-pressed={order === value} onClick={() => onOrder(value)}
                className={`t press rounded-[5px] px-2 py-1.5 text-[13px] ${order === value
                  ? 'bg-[var(--accent-soft)] font-semibold text-[var(--accent-strong)]'
                  : 'text-[var(--text-2)] hover:bg-[var(--panel-raised)]'}`}>
                {label}
              </button>
            ))}
            {switchingOrder && (
              <span role="status" className="ml-2 text-[12px] text-[var(--text-3)]">正在切换…</span>
            )}
          </div>
        )}
        <AuthorVideoForm key={videoQuery ?? ''} view={view} />
      </div>
    )}

    {mid && videoQuery ? (
      <AuthorVideoResults key={JSON.stringify([videoQuery, view.videoPage])} view={view} mid={mid} query={videoQuery} />
    ) : <>
      {isFallback && tracks && gallery.length > 0 && (
        <div role="status" className="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-[var(--text-2)]">
          <span>
            {spaceError ? `来自搜索结果，共 ${tracks.length} 个（${spaceError.title}）` : `来自搜索结果，共 ${tracks.length} 个`}
          </span>
          {spaceError?.canLogin && onLogin && (
            <button type="button" onClick={onLogin} className="t text-[var(--accent)] hover:underline">去登录</button>
          )}
          {onRetry && (
            <button type="button" onClick={onRetry} className="t text-[var(--accent)] hover:underline">重试</button>
          )}
        </div>
      )}
      {/* 新排序的第一页也可能刚好是 30 条；替换列表时要重新启动网格预取。 */}
      {gallery.length > 0 && (
        <div
          aria-busy={switchingOrder || undefined}
          inert={switchingOrder}
          className={`transition-opacity motion-reduce:transition-none ${switchingOrder ? 'pointer-events-none opacity-60' : ''}`}
        >
          <ContentGrid key={listVersion} tracks={gallery} pinnedKey={pinned?.key}
            activeKey={activeKey} playing={playing} onNeedMore={onNeedMore} />
        </div>
      )}
      {tracks === null ? <BiliLoader label="正在取投稿…" /> : gallery.length === 0 ? (
        <div className="flex flex-col items-center">
          <EmptyState icon="biliTv" compact
            title={!mid ? '没找到这个 UP 主' : isFallback ? (spaceError?.title ?? '空间投稿暂时没取到') : '这个 UP 主还没有公开投稿'}
            {...(emptyDetail ? { detail: emptyDetail } : {})}
            action={primaryAction}
          />
          {showSecondaryRetry && onRetry && (
            <div className="-mt-6 mb-6 flex items-center gap-4 text-[13px]">
              <button type="button" onClick={onRetry} className="t text-[var(--text-2)] hover:text-[var(--accent)] hover:underline">重试</button>
              <button type="button" onClick={openSpace} className="t text-[var(--text-2)] hover:text-[var(--accent)] hover:underline">在 B 站打开空间</button>
            </div>
          )}
        </div>
      ) : loadingMore ? <BiliLoader compact label="正在取更多投稿…" /> : loadMoreError ? (
        <div role="status" className="mt-4 flex flex-wrap items-center justify-center gap-2 text-[13px] text-[var(--text-3)]">
          <span>{loadMoreError.title}</span>
          {loadMoreError.canLogin && onLogin && (
            <button type="button" onClick={onLogin} className="t text-[var(--accent)] hover:underline">去登录</button>
          )}
          <button type="button" onClick={onNeedMore} className="t text-[var(--accent)] hover:underline">重试</button>
        </div>
      ) : null}
      {isFallback && gallery.length > 0 && (
        <div className="mt-4 flex justify-center">
          <button type="button" onClick={() => searchFor(view.name)}
            className="bili-press rounded-[6px] border border-[var(--line)] px-4 py-2 text-sm text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)]">
            在搜索里找他更多的投稿 →
          </button>
        </div>
      )}
    </>}
  </section>
}
