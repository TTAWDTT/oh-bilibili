import { useRef, useState } from 'react'
import * as ipc from '../../shared/lib/ipc'
import { reportActionError } from '../../shared/lib/actionError'
import { toastDone } from '../../app/notice'
import { Modal } from '../../shared/ui/Modal'

const control = 't rounded-[4px] border border-[var(--line)] bg-[var(--panel)] px-2.5 py-1.5 text-[13px] hover:border-[var(--accent)] disabled:opacity-45'

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1_048_576) return `${(bytes / 1024).toFixed(1)} KiB`
  if (bytes < 1_073_741_824) return `${(bytes / 1_048_576).toFixed(1)} MiB`
  return `${(bytes / 1_073_741_824).toFixed(1)} GiB`
}

export function DownloadSpaceTools({ space, sort, onSort, onRefresh }: {
  space: ipc.DownloadSpace; sort: string; onSort: (value: string) => void; onRefresh: () => Promise<void>
}) {
  const [dialog, setDialog] = useState<'policy' | 'heard' | null>(null)
  const [selection, setSelection] = useState<string[]>([])
  const [draft, setDraft] = useState({
    limit_mib: String(space.policy.limit_mib),
    keep_recent: String(space.policy.keep_recent),
  })
  const [busy, setBusy] = useState(false)
  const used = Object.values(space.sizes).reduce((sum, n) => sum + n, 0)

  const parseUint = (raw: string): number | null => {
    const trimmed = raw.trim()
    if (!/^\d+$/.test(trimmed)) return null
    const value = Number(trimmed)
    return Number.isInteger(value) && value >= 0 && value <= 4_294_967_295 ? value : null
  }
  const limitValue = parseUint(draft.limit_mib)
  const keepValue = parseUint(draft.keep_recent)
  const policyValid = limitValue !== null && keepValue !== null

  const submitRef = useRef(false)
  const submit = async () => {
    if (submitRef.current) return
    if (dialog === 'policy' && !policyValid) return
    submitRef.current = true
    setBusy(true)
    try {
      if (dialog === 'policy') {
        await ipc.downloadSetPolicy({ limit_mib: limitValue!, keep_recent: keepValue! })
        toastDone('下载设置已保存')
      } else {
        const { heard } = await ipc.downloadSpace()
        const current = selection.filter(key => heard.includes(key))
        setSelection(current)
        for (const key of current) {
          await ipc.downloadDeleteAudio(key)
          setSelection(pending => pending.filter(item => item !== key))
        }
        toastDone(`已删除 ${current.length} 个听过的文件`)
      }
      setDialog(null)
    } catch (cause) {
      reportActionError(dialog === 'policy' ? '保存下载设置' : '清理听过的文件', cause)
    } finally {
      try {
        await onRefresh()
      } finally {
        submitRef.current = false
        setBusy(false)
      }
    }
  }

  return <>
    <div className="mb-3 flex flex-wrap items-center gap-2 text-[13px]">
      <span className="mr-auto text-[var(--text-2)]">已用 {fileSize(used)}{space.policy.limit_mib > 0 && ` / ${fileSize(space.policy.limit_mib * 1_048_576)}`}</span>
      <div role="group" aria-label="下载排序" className="inline-flex rounded-[4px] border border-[var(--line)]">
        {([['added', '下载顺序'], ['large', '大文件优先'], ['small', '小文件优先']] as const).map(([value, label]) =>
          <button key={value} type="button" aria-pressed={sort === value} onClick={() => onSort(value)}
            className="t px-2 py-1.5 text-[12px] text-[var(--text-2)] aria-pressed:bg-[var(--accent-soft)] aria-pressed:text-[var(--accent)]">{label}</button>)}
      </div>
      <button type="button" className={control} onClick={() => {
        setDraft({ limit_mib: String(space.policy.limit_mib), keep_recent: String(space.policy.keep_recent) })
        setDialog('policy')
      }}>空间设置</button>
      <button type="button" className={control} disabled={space.heard.length === 0}
        onClick={() => { setSelection(space.heard); setDialog('heard') }}>清理听过的文件</button>
    </div>
    <Modal open={dialog !== null} onClose={() => { if (!busy) setDialog(null) }}
      title={dialog === 'policy' ? '下载空间设置' : '删除听过的文件？'} description={null} width="max-w-sm">
      <form className="space-y-3" onSubmit={event => { event.preventDefault(); void submit() }}>
        {dialog === 'policy' ? <>
          <label className="flex items-center justify-between gap-2 text-[14px]">占用上限（MiB）
            <input className={control + ' w-24'} type="number" min="0" max="4294967295" step="1" required
              value={draft.limit_mib} onChange={e => setDraft({ ...draft, limit_mib: e.target.value })} /></label>
          <label className="flex items-center justify-between gap-2 text-[14px]">追更合集保留最近几期
            <input className={control + ' w-24'} type="number" min="0" max="4294967295" step="1" required
              value={draft.keep_recent} onChange={e => setDraft({ ...draft, keep_recent: e.target.value })} /></label>
          <p className="text-[12px] text-[var(--text-3)]">填 0 表示不限。设置保留期数后，会删除较早期的本地音频。</p>
        </> : <p className="text-[14px]">将从磁盘移除 {selection.length} 个有播放进度的文件，共 {fileSize(selection.reduce((sum, key) => sum + (space.sizes[key] ?? 0), 0))}。</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className={control} disabled={busy} onClick={() => setDialog(null)}>取消</button>
          <button type="submit" disabled={busy || (dialog === 'policy' && !policyValid)} className={control}>{dialog === 'policy' ? keepValue ? '保存并清理较早期' : '保存设置' : '删除文件'}</button>
        </div>
      </form>
    </Modal>
  </>
}
