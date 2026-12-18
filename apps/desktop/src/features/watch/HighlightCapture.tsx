import { Select } from '../../shared/ui/Select'
import { useRef, useState } from 'react'
import { Modal } from '../../shared/ui/Modal'
import { formatTime } from '../../shared/lib/format'
import type { Track } from '../../shared/lib/contract'
import { toastDone, toastFailure } from '../../app/notice'
import { highlightPicture } from './highlightFrame'
import { saveHighlight } from './highlightStore'

export type HighlightDraft = {
  frame: HTMLCanvasElement
  thumbnail: string
  track: Track
  page: number
  atMs: number
  quotes: string[]
}

export function HighlightCapture({ draft, onClose }: { draft: HighlightDraft; onClose: () => void }) {
  const [title, setTitle] = useState(draft.track.title)
  const [quote, setQuote] = useState(draft.quotes[0] ?? '')
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)

  async function save() {
    if (savingRef.current || !title.trim()) return
    savingRef.current = true
    setSaving(true)
    const { frame, track, page, atMs, thumbnail } = draft
    try {
      const picture = await highlightPicture(frame, title.trim(), quote, track.key, page, atMs)
      await saveHighlight({
        id: `${track.key}-${page}-${atMs}`, savedAt: Date.now(), track, page, atMs, thumbnail, title: title.trim(), quote,
      }, picture)
      toastDone('已存入收藏夹的名场面')
      onClose()
    } catch (error) {
      toastFailure('收藏名场面', error)
      savingRef.current = false
      setSaving(false)
    }
  }

  const field = 'w-full rounded border border-[var(--line)] bg-[var(--panel)] px-2 py-1.5 text-[var(--text-1)]'
  return (
    <Modal open title="收藏名场面" description={null} onClose={() => { if (!saving) onClose() }}>
      <form className="grid gap-3 text-[13px]" onSubmit={(event) => { event.preventDefault(); void save() }}>
        <figure className="relative overflow-hidden rounded-[6px] bg-black">
          <img src={draft.thumbnail} alt="当前画面" className="mx-auto max-h-48 object-contain" />
          <figcaption className="num absolute bottom-2 right-2 rounded bg-black/75 px-1.5 text-white">P{draft.page} · {formatTime(draft.atMs)}</figcaption>
        </figure>
        <label className="grid gap-1">标题<input className={field} value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} /></label>
        {draft.quotes.length > 0 && <label className="grid gap-1">弹幕<Select label="弹幕" value={quote} onChange={setQuote}
          options={[{ value: '', label: '不附弹幕' }, ...draft.quotes.map(line => ({ value: line, label: line }))]} /></label>}
        <button type="submit" disabled={saving || !title.trim()} className="t press justify-self-end rounded bg-[var(--accent-fill)] px-4 py-1.5 text-[var(--accent-on-fill)] disabled:opacity-50">{saving ? '保存中…' : '保存'}</button>
      </form>
    </Modal>
  )
}
