import { useEffect, useState } from 'react'
import { useAppStore, type AuthorRoute } from '../../app/appStore'
import { toastFailure } from '../../app/notice'
import { openExternal, spaceDynamics, type DynamicItem } from '../../shared/lib/ipc'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { EmptyState } from '../../shared/ui/EmptyState'
import { Icon } from '../../shared/ui/Icon'
import { useAuthStore } from '../auth/authStore'
import { FeedCard } from '../home/DynamicView'
import { classifySpaceFailure, type SpaceFailure } from './AuthorSpace'

export function AuthorDynamics({ mid, view }: { mid: number; view: AuthorRoute }) {
  const { dynamicQuery: query = '', dynamicPages: wanted = 1 } = view
  const replace = useAppStore(state => state.replace)
  const setAuthOpen = useAppStore(state => state.setAuthOpen)
  const [items, setItems] = useState<DynamicItem[]>([])
  const [next, setNext] = useState<string | null>(null)
  const [pages, setPages] = useState(0)
  const [failure, setFailure] = useState<SpaceFailure | null>(null)
  const [attempt, retry] = useState(0)
  const busy = !failure && pages < wanted && (pages === 0 || !!next)
  const site = `https://space.bilibili.com/${mid}/dynamic`

  useEffect(() => {
    if (pages >= wanted || (pages > 0 && !next)) return
    let active = true
    setFailure(null)
    const subject = pages > 0 ? '后续动态' : '作者动态'
    void spaceDynamics(mid, next).then(page => {
      if (!active) return
      setItems((old) => {
        if (!next) return page.items
        const seen = new Set(old.map(item => item.id))
        return [...old, ...page.items.filter(item => !seen.has(item.id))]
      })
      setNext(page.has_more ? page.offset : null)
      setPages(pages + 1)
    }).catch(cause => {
      if (active) setFailure(classifySpaceFailure(cause, Boolean(useAuthStore.getState().auth?.logged_in), subject))
    })
    return () => { active = false }
  }, [mid, wanted, pages, next, attempt])

  useEffect(() => useAuthStore.subscribe((state, previous) => {
    if (!state.auth?.logged_in || state.auth === previous.auth || previous.auth?.logged_in) return
    if (failure?.canLogin) {
      setFailure(null)
      retry(n => n + 1)
    }
  }), [failure])

  const onRetry = () => { setFailure(null); retry(n => n + 1) }

  const keyword = query.trim().toLocaleLowerCase()
  const shown = keyword ? items.filter(item => {
    for (let entry: DynamicItem | null | undefined = item; entry; entry = entry.orig) {
      if ([entry.text, entry.title, entry.attachment?.title].some(text => text?.toLocaleLowerCase().includes(keyword))) return true
    }
    return false
  }) : items

  return <section aria-label="作者动态" className="mx-auto grid w-full max-w-[700px] gap-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-1.5 rounded-[6px] border border-[var(--line)] bg-[var(--panel)] px-2.5 focus-within:border-[var(--accent)]">
        <Icon name="search" size={14} className="shrink-0 text-[var(--text-3)]" />
        <input
          type="search"
          aria-label="搜索已加载的动态"
          placeholder="搜索已加载的动态"
          className="h-8 w-36 min-w-0 bg-transparent text-[13px] outline-none [&::-webkit-search-cancel-button]:appearance-none"
          value={query}
          onChange={event => replace({ ...view, dynamicQuery: event.target.value })}
        />
        {query ? (
          <button
            type="button"
            aria-label="清除搜索"
            title="清除搜索"
            onClick={() => replace({ ...view, dynamicQuery: '' })}
            className="t press grid h-5 w-5 shrink-0 place-items-center rounded text-[var(--text-3)] hover:text-[var(--text-1)]"
          >
            <Icon name="close" size={12} />
          </button>
        ) : null}
      </div>
      <a
        href={site}
        rel="noopener noreferrer"
        onClick={(event) => {
          event.preventDefault()
          void openExternal(site).catch(cause => toastFailure('打开作者动态', cause))
        }}
        onAuxClick={(event) => {
          if (event.button !== 1) return
          event.preventDefault()
          void openExternal(site).catch(cause => toastFailure('打开作者动态', cause))
        }}
        className="t ml-auto inline-flex items-center gap-1 text-[13px] text-[var(--accent)] hover:underline"
      >
        在 B 站查看作者动态 <Icon name="external" size={12} />
      </a>
    </div>
    {keyword && items.length > 0 && !shown.length && (
      <EmptyState
        compact
        icon="search"
        title={`已加载的动态里没有找到「${query.trim()}」`}
        detail={next ? '可以清除搜索条件，或继续加载更多动态。' : '试试换一个关键词，或清除搜索条件。'}
        action={{ label: '清除搜索', onClick: () => replace({ ...view, dynamicQuery: '' }) }}
      />
    )}
    {shown.map(item => <FeedCard key={item.id} item={item} />)}
    {busy ? <BiliLoader compact label="正在取作者动态…" /> : failure ? (
      <div role="status" className="flex flex-col items-center">
        <EmptyState compact icon="alert" title={failure.title}
          {...(failure.detail && failure.detail !== failure.title ? { detail: failure.detail } : {})}
          action={failure.canLogin
            ? { label: '去登录', onClick: () => setAuthOpen(true) }
            : failure.retryable
              ? { label: '重试', onClick: onRetry }
              : null} />
        {failure.canLogin && failure.retryable && (
          <button type="button" onClick={onRetry}
            className="t press -mt-6 mb-4 text-[13px] text-[var(--text-2)] hover:text-[var(--accent)] hover:underline">重试</button>
        )}
      </div>
    ) : next ? (
      <button type="button" onClick={() => replace({ ...view, dynamicPages: pages + 1 })}
        className="t mx-auto py-3 text-[14px] text-[var(--accent)] hover:underline">更多动态</button>
    ) : !items.length && (
      <EmptyState
        compact
        icon="biliTv"
        title="还没有公开动态"
        detail="可以去看看 TA 的投稿，或在 B 站查看空间动态。"
        action={{
          label: '查看投稿',
          onClick: () => replace({ kind: 'author', name: view.name, mid, section: 'videos' }),
        }}
      />
    )}
  </section>
}
