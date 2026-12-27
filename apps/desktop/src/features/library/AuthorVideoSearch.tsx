import { useEffect, useState } from 'react'
import { useAppStore, type AuthorRoute } from '../../app/appStore'
import { spaceVideos } from '../../shared/lib/ipc'
import type { Track } from '../../shared/lib/contract'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { classifySpaceFailure, SPACE_VIDEOS_PAGE_SIZE, type SpaceFailure } from './AuthorSpace'
import { useAuthStore } from '../auth/authStore'
import { Icon } from '../../shared/ui/Icon'
import { ContentGrid } from '../tracks/ContentGrid'
import { usePlayerStore } from '../player/playerStore'

export function AuthorVideoForm({ view }: { view: AuthorRoute }) {
  const [draft, setDraft] = useState(view.videoQuery ?? '')
  const replace = useAppStore(s => s.replace)
  const submit = (query: string) => replace({ ...view, videoQuery: query.trim(), videoPage: 1 })
  return <form role="search" aria-label="搜索这个 UP 主的投稿" className="flex min-w-0 max-w-full items-center gap-2"
    onSubmit={event => { event.preventDefault(); submit(draft) }}>
    <div className="flex h-8 w-[178px] min-w-0 items-center rounded-[6px] border border-[var(--line)] bg-[var(--panel)] pl-2.5 text-[var(--text-2)] focus-within:border-[var(--accent)]">
      <input type="search" value={draft} aria-label="搜索 TA 的投稿" placeholder="搜索 TA 的投稿"
        className="min-w-0 flex-1 bg-transparent text-[13px] text-[var(--text-1)] outline-none" onChange={e => setDraft(e.target.value)} />
      <button type="submit" aria-label="搜索" title="搜索" className="t press grid h-full w-8 shrink-0 place-items-center hover:text-[var(--accent)]">
        <Icon name="search" size={15} />
      </button>
    </div>
    {view.videoQuery && <button type="button" className="t press shrink-0 text-[13px] text-[var(--accent-strong)]" onClick={() => submit('')}>全部投稿</button>}
  </form>
}

export function AuthorVideoResults({ view, mid, query }: { view: AuthorRoute; mid: number; query: string }) {
  const page = view.videoPage ?? 1
  const replace = useAppStore(s => s.replace)
  const snapshot = usePlayerStore(s => s.snapshot)
  const [result, setResult] = useState<[Track[], number] | SpaceFailure | null>(null)
  const [attempt, retry] = useState(0)
  const setAuthOpen = useAppStore(s => s.setAuthOpen)
  useEffect(() => {
    let active = true
    setResult(null)
    void spaceVideos(mid, page, 'pubdate', query)
      .then(data => { if (active) setResult(data) })
      .catch(cause => {
        if (active) {
          setResult(classifySpaceFailure(cause, Boolean(useAuthStore.getState().auth?.logged_in), '投稿搜索'))
        }
      })
    return () => { active = false }
  }, [mid, page, query, attempt])
  if (!result) return <BiliLoader label="正在搜索 TA 的投稿…" />
  if (!Array.isArray(result)) return <div role="status" className="flex flex-wrap items-center gap-2 py-4 text-sm text-[var(--text-2)]">
    <span>{result.title}</span>
    {result.canLogin && <button type="button" className="t text-[var(--accent)] hover:underline"
      onClick={() => setAuthOpen(true)}>去登录</button>}
    <button type="button" className="t px-1 text-[var(--accent)] hover:underline"
      onClick={() => { setResult(null); retry(n => n + 1) }}>重试</button>
  </div>
  const [tracks, total] = result
  return <section aria-label="投稿搜索结果">
    <p className="mb-3 text-[13px] text-[var(--text-3)]">{total ? `共 ${total} 个相关投稿` : '没有找到相关投稿'}</p>
    {tracks.length > 0 && <ContentGrid tracks={tracks} activeKey={snapshot?.track?.key ?? null} playing={snapshot?.phase === 'playing'} />}
    {(page > 1 || total > SPACE_VIDEOS_PAGE_SIZE) && <nav aria-label="投稿搜索翻页" className="mt-5 flex justify-center gap-4 text-sm">
      <button type="button" className="disabled:opacity-40" disabled={page === 1} onClick={() => replace({ ...view, videoPage: page - 1 })}>上一页</button>
      <span>第 {page} 页</span>
      <button type="button" className="disabled:opacity-40" disabled={page * SPACE_VIDEOS_PAGE_SIZE >= total} onClick={() => replace({ ...view, videoPage: page + 1 })}>下一页</button>
    </nav>}
  </section>
}
