import { PageError } from '../../shared/ui/PageError'
import { toWireError } from '../../shared/lib/errors'
import type { WireError } from '../../shared/lib/contract'
import { EmptyState } from '../../shared/ui/EmptyState'
import { PageTitle } from '../../shared/ui/PageTitle'
import { useEffect, useState } from 'react'
import { useAppStore } from '../../app/appStore'
import { toastDone, toastFailure } from '../../app/notice'
import { formatTime } from '../../shared/lib/format'
import { TimeMark, timeMarkLabel } from '../../shared/ui/TimeMark'
import { usePlayerStore } from '../player/playerStore'
import { saveScreenshot } from '../../shared/lib/ipc'
import { Icon } from '../../shared/ui/Icon'
import { Modal } from '../../shared/ui/Modal'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { listHighlights, readHighlightPicture, removeHighlight } from '../watch/highlightStore'
import type { Highlight } from '../watch/highlightStore'
import { FavFoldersView } from './FavFoldersView'

export function FavoritesPage({ moments }: { moments: boolean }) {
  const replace = useAppStore((state) => state.replace)
  return <>
    <nav aria-label="收藏分类" className="flex gap-4 border-b border-[var(--line)] px-4">
      {(['B 站收藏夹', '名场面'] as const).map((label, i) => {
        const active = moments === (i === 1)
        return <button type="button" key={label} aria-current={active ? 'page' : undefined}
          onClick={() => replace(i === 1 ? { kind: 'favs', moments: true } : { kind: 'favs' })}
          className={`border-b-2 py-2 text-[13px] ${active ? 'border-[var(--accent)] text-[var(--accent-strong)]' : 'border-transparent text-[var(--text-2)]'}`}>{label}</button>
      })}
    </nav>
    {moments ? <HighlightsView /> : <FavFoldersView />}
  </>
}

function HighlightsView() {
  const [items, setItems] = useState<Highlight[] | null>(null)
  const [error, setError] = useState<WireError | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [removing, setRemoving] = useState<Highlight | null>(null)
  const navigate = useAppStore((state) => state.navigate)
  useEffect(() => {
    setError(null)
    void listHighlights().then(setItems).catch(cause => setError(toWireError(cause)))
  }, [attempt])

  async function exportImage(card: Highlight) {
    try {
      const png = await readHighlightPicture(card.id)
      const bytes = Array.from(new Uint8Array(await png.arrayBuffer()))
      const path = await saveScreenshot(bytes, `${card.id}-${card.title}`)
      toastDone('图片已导出', path)
    } catch (e) { toastFailure('导出名场面', e) }
  }

  async function remove(card: Highlight) {
    try {
      await removeHighlight(card.id)
      setItems((before) => before?.filter((item) => item.id !== card.id) ?? [])
      setRemoving(null)
    } catch (e) { toastFailure('移除名场面', e) }
  }

  if (error) return <PageError error={error} title="读取名场面失败" retry={() => setAttempt(n => n + 1)} />
  if (!items) return <BiliLoader compact label="正在读名场面…" />
  return <section aria-label="名场面" id="scroll-main" className="min-h-0 flex-1 overflow-y-auto p-4">
    <PageTitle>名场面</PageTitle>
    {items.length === 0 && <EmptyState mascot="peek" icon="bookmark" title="还没有名场面"
      detail="观看视频时，在书签旁点「收藏名场面」。" action={{ label: '去发现', onClick: () => navigate({ kind: 'home' }) }} />}
    <div className="grid grid-cols-[repeat(auto-fill,minmax(min(216px,100%),1fr))] gap-x-4 gap-y-6">
      {items.map((card) => <article key={card.id} className="min-w-0">
        <button type="button" data-focus-id={card.id} className="group block w-full text-left" onClick={() => {
          navigate({ kind: 'watch', track: card.track, page: card.page, atMs: card.atMs,
            startPaused: usePlayerStore.getState().snapshot?.phase === 'paused' }, undefined, card.id)
          toastDone(`前往 ${timeMarkLabel(card.atMs, card.page)}`)
        }}>
          <span className="highlight-preview relative block overflow-hidden rounded-[6px] bg-[var(--panel-alt)]">
            <img src={card.thumbnail} alt="" loading="lazy" className="aspect-video w-full object-contain" />
            <span className="absolute bottom-1.5 right-1.5"><TimeMark at={card.atMs} page={card.page}>P{card.page} · {formatTime(card.atMs)}</TimeMark></span>
          </span>
          <span className="mt-1.5 line-clamp-2 text-[14px] text-[var(--text-1)] group-hover:text-[var(--accent)]">{card.title}</span>
        </button>
        {card.quote && <p className="mt-1 line-clamp-2 text-[12px] text-[var(--text-2)]">{card.quote}</p>}
        <div className="mt-1 flex items-center gap-2 text-[var(--text-3)]">
          <span className="mr-auto truncate text-[12px]">{card.track.artist}</span>
          <button type="button" aria-label={`导出图片：${card.title}`} title="导出图片" className="p-1 hover:text-[var(--accent)]" onClick={() => void exportImage(card)}><Icon name="download" size={16} /></button>
          <button type="button" aria-label={`移除：${card.title}`} title="移除" className="p-1 hover:text-[var(--accent)]" onClick={() => setRemoving(card)}><Icon name="close" size={16} /></button>
        </div>
      </article>)}
    </div>
    <Modal open={!!removing} onClose={() => setRemoving(null)} title="移除名场面？" description={removing?.title ?? null}>
      <div className="flex justify-end gap-3 text-[13px]">
        <button type="button" onClick={() => setRemoving(null)}>取消</button>
        <button type="button" className="rounded bg-[var(--accent)] px-3 py-1.5 text-white" onClick={() => removing && void remove(removing)}>移除</button>
      </div>
    </Modal>
  </section>
}
