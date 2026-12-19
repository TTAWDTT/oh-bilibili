import { PageError } from '../../shared/ui/PageError'
import { toWireError } from '../../shared/lib/errors'
import type { WireError } from '../../shared/lib/contract'
import { EmptyState } from '../../shared/ui/EmptyState'
import { PageTitle } from '../../shared/ui/PageTitle'
import { useEffect, useRef, useState } from 'react'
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
import '../home/browse-layout.css'

export function FavoritesPage({ moments }: { moments: boolean }) {
  const replace = useAppStore((state) => state.replace)
  return <div className="browse-page flex min-h-0 flex-1 flex-col">
    <nav aria-label="收藏分类" className="browse-bar browse-tabs">
      {(['B 站收藏夹', '名场面'] as const).map((label, i) => {
        const active = moments === (i === 1)
        return <button type="button" key={label} aria-current={active ? 'page' : undefined}
          onClick={() => replace(i === 1 ? { kind: 'favs', moments: true } : { kind: 'favs' })}>{label}</button>
      })}
    </nav>
    {moments ? <HighlightsView /> : <FavFoldersView />}
  </div>
}

function HighlightsView() {
  const [items, setItems] = useState<Highlight[] | null>(null)
  const [error, setError] = useState<WireError | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [removing, setRemoving] = useState<Highlight | null>(null)
  const [removingBusy, setRemovingBusy] = useState(false)
  const navigate = useAppStore((state) => state.navigate)
  useEffect(() => {
    let alive = true
    setError(null)
    void listHighlights()
      .then((list) => { if (alive) setItems(list) })
      .catch((cause) => { if (alive) setError(toWireError(cause)) })
    return () => { alive = false }
  }, [attempt])

  const exportingRef = useRef(false)
  const removingRef = useRef(false)

  async function exportImage(card: Highlight) {
    if (exportingRef.current) return
    exportingRef.current = true
    try {
      const png = await readHighlightPicture(card.id)
      const bytes = Array.from(new Uint8Array(await png.arrayBuffer()))
      const path = await saveScreenshot(bytes, `${card.id}-${card.title}`)
      toastDone('图片已导出', path)
    } catch (e) { toastFailure('导出名场面', e) }
    finally { exportingRef.current = false }
  }

  async function remove(card: Highlight) {
    if (removingRef.current || removingBusy) return
    removingRef.current = true
    setRemovingBusy(true)
    try {
      await removeHighlight(card.id)
      setItems((before) => before?.filter((item) => item.id !== card.id) ?? [])
      setRemoving(null)
    } catch (e) { toastFailure('移除名场面', e) }
    finally {
      removingRef.current = false
      setRemovingBusy(false)
    }
  }

  if (error) return <PageError error={error} title="读取名场面失败" retry={() => setAttempt(n => n + 1)} />
  if (!items) return <BiliLoader compact label="正在读名场面…" />
  return <section aria-label="名场面" id="scroll-main" className="min-h-0 flex-1 overflow-y-auto">
    <div className="browse-inner favorite-page-inner">
      <PageTitle extra={items.length ? `${items.length} 个` : undefined}>名场面</PageTitle>
      {items.length === 0 && <EmptyState mascot="peek" icon="bookmark" title="还没有名场面"
        detail="观看视频时，在书签旁点「收藏名场面」。" action={{ label: '去发现', onClick: () => navigate({ kind: 'home' }) }} />}
      <div className="highlight-grid">
        {items.map((card) => <article key={card.id} className="min-w-0">
          <button type="button" data-focus-id={card.id} className="group block w-full text-left" onClick={() => {
            const phase = usePlayerStore.getState().snapshot?.phase
            const startPaused = phase === 'idle' || phase === 'ended' || phase === 'stopped'
              ? useAppStore.getState().lastWatchPaused
              : phase === 'paused'
            navigate({ kind: 'watch', track: card.track, page: card.page, atMs: card.atMs, startPaused }, undefined, card.id)
            toastDone(`前往 ${timeMarkLabel(card.atMs, card.page)}`)
          }}>
            <span className="highlight-preview relative block overflow-hidden rounded-[6px] bg-[var(--ga1)]">
              <img src={card.thumbnail} alt="" loading="lazy" className="aspect-video w-full object-contain" />
              <span className="absolute bottom-1.5 right-1.5"><TimeMark at={card.atMs} page={card.page}>P{card.page} · {formatTime(card.atMs)}</TimeMark></span>
            </span>
            <span className="mt-1.5 line-clamp-2 text-[14px] text-[var(--text-1)] group-hover:text-[var(--accent)]">{card.title}</span>
          </button>
          {card.quote && <p className="mt-1 line-clamp-2 text-[12px] text-[var(--text-2)]">{card.quote}</p>}
          <div className="highlight-actions mt-1 flex items-center gap-1 text-[var(--text-3)]">
            <span className="mr-auto truncate text-[12px]">{card.track.artist}</span>
            <button type="button" aria-label={`导出图片：${card.title}`} title="导出图片" onClick={() => void exportImage(card)}><Icon name="download" size={16} /></button>
            <button type="button" aria-label={`移除：${card.title}`} title="移除" onClick={() => setRemoving(card)}><Icon name="close" size={16} /></button>
          </div>
        </article>)}
      </div>
    </div>
    <Modal open={!!removing} onClose={() => { if (!removingBusy) setRemoving(null) }} title="移除名场面？" description={removing?.title ?? null}>
      <div className="flex justify-end gap-2 text-[13px]">
        <button type="button" disabled={removingBusy} onClick={() => setRemoving(null)}
          className="t press rounded-[6px] border border-[var(--line)] px-3 py-1.5 text-[var(--text-2)] hover:text-[var(--text-1)] disabled:opacity-40">取消</button>
        <button type="button" disabled={removingBusy}
          className="t press rounded-[6px] bg-[var(--accent-fill)] px-3 py-1.5 text-[var(--accent-on-fill)] hover:bg-[var(--accent-fill-hover)] disabled:opacity-40"
          onClick={() => removing && void remove(removing)}>{removingBusy ? '移除中…' : '移除'}</button>
      </div>
    </Modal>
  </section>
}
