import { isImeComposing } from '../../shared/lib/ime'
import { PageError } from '../../shared/ui/PageError'
import { useEffect, useMemo, useRef, useState } from 'react'
import { reportActionError } from '../../shared/lib/actionError'
import type { DownloadState, DownloadView } from '../../shared/lib/contract'
import { copyText } from '../../shared/lib/clipboard'
import { watchTargetForKey } from '../../shared/lib/watchTarget'
import { useAppStore } from '../../app/appStore'
import { usePlayerStore } from '../player/playerStore'
import * as ipc from '../../shared/lib/ipc'
import { toastDone, toastFailure } from '../../app/notice'
import { Cover } from '../../shared/ui/Cover'
import { EmptyState } from '../../shared/ui/EmptyState'
import { Modal } from '../../shared/ui/Modal'
import { PageTitle } from '../../shared/ui/PageTitle'
import { Icon } from '../../shared/ui/Icon'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { DownloadSpaceTools, fileSize } from './DownloadSpaceTools'
import { useDownloadsStore } from './downloadsStore'

const STATE: Record<DownloadState, { label: string; tone: string }> = {
  queued: { label: '排队中', tone: 'text-[var(--text-2)]' },
  running: { label: '下载中', tone: 'text-[var(--accent)]' },
  // 浅色底上的绿与红：原来那对 #7bf0a0 / #ff6b8a 是深色主题的霓虹色，ui-audit-ok
  // 白底上几乎看不见。用 ToastHost 同一套语义色，成功与失败全应用一致。
  done: { label: '已完成', tone: 'text-[var(--ok)]' },
  failed: { label: '失败', tone: 'text-[var(--danger)]' },
  missing: { label: '文件已移走', tone: 'text-[var(--danger)]' },
}

async function copyPath(path: string): Promise<void> {
  const copied = await copyText(path)
  if (copied) toastDone('路径已复制', path)
  else toastFailure('复制路径', { class: 'internal', message: '剪贴板不可用' })
}

type DownloadFilter = 'all' | 'done' | 'active' | 'failed'

const FILTER_TABS: readonly { id: DownloadFilter; label: string }[] = [
  { id: 'all', label: '全部' },
  { id: 'done', label: '已完成' },
  { id: 'active', label: '进行中' },
  { id: 'failed', label: '异常' },
]

function matchesDownloadFilter(item: DownloadView, filter: DownloadFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'done') return item.state === 'done'
  if (filter === 'active') return item.state === 'queued' || item.state === 'running'
  return item.state === 'failed' || item.state === 'missing'
}

export function DownloadsView() {
  const items = useDownloadsStore((state) => state.items)
  const error = useDownloadsStore((state) => state.error)
  const load = useDownloadsStore((state) => state.load)
  const retry = useDownloadsStore((state) => state.retry)
  const cancel = useDownloadsStore((state) => state.cancel)
  const focusSearch = useAppStore((state) => state.focusSearch)
  const navigate = useAppStore((state) => state.navigate)
  const [deleting, setDeleting] = useState<DownloadView | null>(null)
  const [filter, setFilter] = useState<DownloadFilter>('all')
  const [retryingAll, setRetryingAll] = useState(false)

  const [space, setSpace] = useState<ipc.DownloadSpace | null>(null)
  const [spaceNonce, setSpaceNonce] = useState(0)
  const [sort, setSort] = useState('added')
  const [renaming, setRenaming] = useState<DownloadView | null>(null)
  const [filename, setFilename] = useState('')
  const spaceKey = useMemo(
    () => items === null ? null : items.map((item) => `${item.key}:${item.state}:${item.path ?? ''}`).join('|'),
    [items],
  )
  useEffect(() => {
    let closed = false
    if (spaceKey !== null) {
      void ipc.downloadSpace().then((data) => { if (!closed) setSpace(data) })
        .catch((cause) => { if (!closed) reportActionError('读取下载空间', cause) })
    }
    return () => { closed = true }
  }, [spaceKey, spaceNonce])
  const ordered = items && space && sort !== 'added' ? [...items].sort((a, b) =>
    ((space.sizes[b.key] ?? 0) - (space.sizes[a.key] ?? 0)) * (sort === 'large' ? 1 : -1)) : items
  const counts: Record<DownloadFilter, number> = {
    all: items?.length ?? 0,
    done: items?.filter((item) => item.state === 'done').length ?? 0,
    active: items?.filter((item) => item.state === 'queued' || item.state === 'running').length ?? 0,
    failed: items?.filter((item) => item.state === 'failed' || item.state === 'missing').length ?? 0,
  }
  const visible = ordered ? ordered.filter((item) => matchesDownloadFilter(item, filter)) : null
  const playable = (ordered ?? []).filter((item) => item.state === 'done' && item.path)
  const failedItems = (items ?? []).filter((item) => item.state === 'failed' || item.state === 'missing')

  const retryAllFailed = async (): Promise<void> => {
    if (retryingAll || failedItems.length === 0) return
    setRetryingAll(true)
    try {
      await useDownloadsStore.getState().retryMany(failedItems.map((item) => item.key))
    } finally {
      setRetryingAll(false)
    }
  }
  const [renameBusy, setRenameBusy] = useState(false)
  const renameBusyRef = useRef(false)
  const rename = async (): Promise<void> => {
    if (!renaming || renameBusyRef.current || renameBusy) return
    renameBusyRef.current = true
    setRenameBusy(true)
    try {
      await ipc.downloadRename(renaming.key, filename)
      setRenaming(null)
      await useDownloadsStore.getState().load()
      toastDone('文件已改名')
    } catch (cause) { reportActionError('文件改名', cause) }
    finally {
      renameBusyRef.current = false
      setRenameBusy(false)
    }
  }

  useEffect(() => {
    void useDownloadsStore.getState().load()
  }, [])

  const playLocal = async (key: string): Promise<void> => {
    const playable = (ordered ?? items ?? []).filter((item) => item.state === 'done' && item.path)
    const index = playable.findIndex((item) => item.key === key)
    if (index < 0) return
    const ok = await usePlayerStore.getState().playLocalContext(
      playable.map((item) => item.key),
      index,
    )
    if (!ok) await useDownloadsStore.getState().load()
  }

  const reveal = async (key: string): Promise<void> => {
    try {
      await ipc.downloadReveal(key)
    } catch (e) {
      reportActionError('打开位置', e)
    }
  }

  const removeRecord = async (key: string): Promise<void> => {
    try {
      await ipc.downloadRemoveRecord(key)
      await useDownloadsStore.getState().load()
      toastDone('已移除下载记录')
    } catch (e) {
      reportActionError('移除下载记录', e)
    }
  }

  const deleteAudio = async (key: string): Promise<void> => {
    try {
      await ipc.downloadDeleteAudio(key)
      await useDownloadsStore.getState().load()
      toastDone('已删除本地音频')
    } catch (e) {
      reportActionError('删除本地音频', e)
    }
  }

  /** 会删磁盘文件的条目先确认；文件和记录都要走的操作不能一键发生。 */
  const askRemove = (item: DownloadView): void => {
    if (item.state === 'done' && item.path) {
      setDeleting(item)
      return
    }
    void removeRecord(item.key)
  }

  const confirmRemove = async (): Promise<void> => {
    const item = deleting
    if (!item) return
    setDeleting(null)
    await deleteAudio(item.key)
  }

  return (
    <div className="flex h-full flex-col">
      {error && !!items?.length && <PageError inline error={error} title="下载列表没取到" retry={load} />}
      <div
        id="scroll-main"
        className="min-h-0 flex-1 overflow-y-auto px-4 pb-10 pt-6 md:px-8"
      >
        <PageTitle
          action={
            <div className="flex flex-wrap items-center gap-2">
              {playable.length > 0 ? (
                <button
                  type="button"
                  onClick={() => void playLocal(playable[0]!.key)}
                  className="t press flex h-8 items-center gap-1.5 rounded-[4px] bg-[var(--accent-fill)] px-3 text-[13px] font-medium text-[var(--accent-on-fill)] hover:bg-[var(--accent-fill-hover)]"
                >
                  <Icon name="play" size={13} />
                  播放全部
                </button>
              ) : null}
              {failedItems.length > 0 ? (
                <button
                  type="button"
                  disabled={retryingAll}
                  onClick={() => void retryAllFailed()}
                  className="t press flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--line)] px-3 text-[13px] text-[var(--text-1)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:opacity-40"
                >
                  <Icon name="refresh" size={13} />
                  {retryingAll ? '重试中…' : '全部重试'}
                </button>
              ) : null}
              <button
                type="button"
                onClick={() =>
                  void ipc
                    .downloadOpenDir()
                    .catch((cause) => toastFailure('打开下载目录', cause))
                }
                className="t press flex h-8 items-center gap-2 rounded-[4px] border border-[var(--line)] px-3 text-[13px] text-[var(--text-1)] hover:border-[var(--accent)] hover:text-[var(--accent)] sm:px-4 sm:text-[14px]"
              >
                <Icon name="folder" size={14} />
                打开目录
              </button>
            </div>
          }
        >
          已下载
        </PageTitle>
        {space && (
          <DownloadSpaceTools
            space={space}
            sort={sort}
            onSort={setSort}
            onRefresh={async () => {
              await useDownloadsStore.getState().load()
              setSpaceNonce((n) => n + 1)
            }}
          />
        )}
        {error && !items?.length ? (
          <PageError error={error} title="下载列表没取到" retry={load} />
        ) : items === null ? (
          <BiliLoader compact label="正在取下载…" />
        ) : items.length === 0 ? (
          <div className="pt-6">
            <EmptyState
              mascot="coin"
              icon="download"
              title="还没有下载"
              action={{ label: '去搜索', onClick: () => focusSearch() }}
            />
          </div>
        ) : (
          <>
            <div role="group" aria-label="下载状态筛选" className="mb-3 flex flex-wrap items-center gap-1.5">
              {FILTER_TABS.map((tab) => {
                const on = filter === tab.id
                return (
                  <button
                    key={tab.id}
                    type="button"
                    aria-pressed={on}
                    onClick={() => setFilter(tab.id)}
                    className={[
                      't press flex h-7 items-center gap-1.5 rounded-full px-3 text-[12.5px]',
                      on
                        ? 'bg-[var(--accent-soft)] font-medium text-[var(--accent)]'
                        : 'text-[var(--text-2)] hover:bg-[var(--panel-hover)] hover:text-[var(--text-1)]',
                    ].join(' ')}
                  >
                    {tab.label}
                    <span className="num text-[11.5px] opacity-70">{counts[tab.id]}</span>
                  </button>
                )
              })}
            </div>
            {visible && visible.length === 0 ? (
              <div className="flex items-center gap-3 rounded-[8px] border border-[var(--line)] bg-[var(--panel)] px-4 py-6 text-[13px] text-[var(--text-3)]">
                这个分类下没有下载记录。
                <button
                  type="button"
                  onClick={() => setFilter('all')}
                  className="t text-[var(--accent)] hover:underline"
                >
                  查看全部
                </button>
              </div>
            ) : (
            <>
            <div className="flex items-center gap-2 border-b border-hairline px-3 pb-2 text-[12px] uppercase tracking-[0.2em] text-[var(--text-2)] sm:px-4">
              <span className="flex-1">曲目</span>
              <span className="w-10 text-right sm:w-16">进度</span>
            </div>
            {visible?.map((item) => {
              const meta = STATE[item.state]
              const watchTarget = watchTargetForKey(item.key, item.title)
              const active = item.state === 'queued' || item.state === 'running'
              return (
                <div key={item.key} className="group flex flex-col gap-2 border-b border-hairline px-3 py-3 sm:flex-row sm:items-center sm:px-4">
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                  <Cover
                    cover={item.cover}
                    title={item.title}
                    className="h-10 w-10 shrink-0 rounded-[4px] border border-[var(--line)]"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-[14px] text-[var(--text-2)] group-hover:text-[var(--text-1)]" title={item.title}>
                        {item.title}
                      </span>
                      <span className={`shrink-0 text-[12px] ${meta.tone}`}>{meta.label}</span>
                    </div>
                    {item.state === 'running' ? (
                      <div role="progressbar" aria-label="下载进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(item.progress * 100)}
                        className="mt-2 h-1 w-full overflow-hidden rounded-full bg-[var(--ga2)]">
                        {/* 进度用 scaleX 而不是 width，跑进度时不触发布局 */}
                        <div
                          className="t h-full origin-left"
                          style={{
                            transform: `scaleX(${item.progress})`,
                            background: 'var(--accent)',
                          }}
                        />
                      </div>
                    ) : item.path ? (
                      <button
                        type="button"
                        onClick={() => void copyPath(item.path ?? '')}
                        title="复制文件路径"
                        className="t mt-1.5 flex max-w-full items-center gap-1 text-left text-[12px] text-[var(--text-2)] hover:text-[var(--text-1)]"
                      >
                        <Icon name="copy" size={11} className="shrink-0" />
                        <span className="shrink-0">{space?.sizes[item.key] !== undefined ? fileSize(space.sizes[item.key]!) : null}</span>
                        <span className="truncate">{item.path}</span>
                      </button>
                    ) : null}
                    {item.error ? (
                      <div
                        className="mt-1.5 line-clamp-2 max-w-full text-[12px] text-[var(--danger)]"
                        title={item.error}
                      >
                        {item.error}
                      </div>
                    ) : null}
                  </div>
                  </div>
                  <div className="flex shrink-0 items-center justify-between gap-2 pl-12 sm:justify-end sm:pl-0">
                  <span className="flex shrink-0 items-center gap-1">
                    {item.state === 'failed' || item.state === 'missing' ? (
                      <button
                        type="button"
                        aria-label={`重试下载 ${item.title}`}
                        title="重试"
                        onClick={() => void retry(item.key)}
                        className="flex h-7 w-7 items-center justify-center rounded-[3px] text-[var(--text-3)] hover:bg-[var(--hover)] hover:text-[var(--accent)]"
                      >
                        <Icon name="refresh" size={13} />
                      </button>
                    ) : null}
                    {item.state === 'done' && item.path ? (
                      <button
                        type="button"
                        aria-label={`播放本地音频 ${item.title}`}
                        title="播放本地音频"
                        onClick={() => void playLocal(item.key)}
                        className="flex h-7 min-w-7 items-center justify-center gap-1 rounded-[4px] bg-[var(--accent-soft)] text-[var(--accent-strong)] hover:bg-[var(--hover)] sm:px-2"
                      >
                        <Icon name="play" size={13} />
                        <span className="hidden text-[12px] sm:inline">本地播放</span>
                      </button>
                    ) : null}
                    {watchTarget ? (
                      <button
                        type="button"
                        aria-label={`看视频 ${item.title}`}
                        title="看视频"
                        onClick={() =>
                          navigate({
                            kind: 'watch',
                            track: {
                              key: watchTarget.bvid,
                              title: watchTarget.title,
                              artist: '',
                              cover: item.cover,
                              duration_ms: null,
                            },
                            ...(watchTarget.page !== undefined ? { page: watchTarget.page } : {}),
                          })
                        }
                        className="flex h-7 w-7 items-center justify-center rounded-[3px] text-[var(--text-3)] hover:bg-[var(--hover)] hover:text-[var(--accent)]"
                      >
                        <Icon name="biliTv" size={14} />
                      </button>
                    ) : null}
                    {item.state === 'done' && item.path && <button type="button" aria-label={`文件改名 ${item.title}`} title="文件改名"
                      onClick={() => { setRenaming(item); setFilename(item.path!.split(/[\\/]/).pop()!.replace(/\.[^.]+$/, '')) }}
                      className="flex h-7 w-7 items-center justify-center rounded-[3px] text-[var(--text-3)] hover:bg-[var(--hover)] hover:text-[var(--text-1)]">
                      <Icon name="pencil" size={13} /></button>}
                    {item.state === 'done' ? (
                      <button
                        type="button"
                        aria-label={`在文件夹中显示 ${item.title}`}
                        title="在文件夹中显示"
                        onClick={() => void reveal(item.key)}
                        className="flex h-7 w-7 items-center justify-center rounded-[3px] text-[var(--text-3)] hover:bg-[var(--hover)] hover:text-[var(--text-1)]"
                      >
                        <Icon name="folder" size={13} />
                      </button>
                    ) : null}
                    {active ? (
                      <button
                        type="button"
                        aria-label={`取消下载 ${item.title}`}
                        title="取消下载"
                        onClick={() => void cancel(item.key)}
                        className="flex h-7 items-center gap-1 rounded-[4px] border border-[var(--line)] px-2 text-[12px] text-[var(--text-2)] hover:border-[var(--danger)] hover:text-[var(--danger)]"
                      >
                        <Icon name="close" size={12} />
                        取消
                      </button>
                    ) : (
                      <button
                        type="button"
                        aria-label={
                          item.state === 'done' && item.path
                            ? `删除本地音频 ${item.title}`
                            : `移除下载记录 ${item.title}`
                        }
                        title={item.state === 'done' && item.path ? '删除本地音频' : '移除下载记录'}
                        onClick={() => askRemove(item)}
                        className="flex h-7 w-7 items-center justify-center rounded-[3px] text-[var(--text-3)] hover:bg-[var(--hover)] hover:text-[var(--accent)]"
                      >
                        <Icon name="close" size={12} />
                      </button>
                    )}
                  </span>
                  <span className="flex w-10 shrink-0 justify-end sm:w-16">
                    {item.state === 'done' ? (
                      <span className="text-[var(--ok)]">
                        <Icon name="check" size={16} />
                      </span>
                    ) : item.state === 'failed' || item.state === 'missing' ? (
                      <span className="text-[var(--danger)]">
                        <Icon name="alert" size={16} />
                      </span>
                    ) : (
                      <span className="num font-mono text-[12px] text-[var(--text-2)]">{Math.round(item.progress * 100)}%</span>
                    )}
                  </span>
                  </div>
                </div>
              )
            })}
            </>
            )}
          </>
        )}
      </div>
      <Modal open={renaming !== null} title="文件改名" description={null} onClose={() => { if (!renameBusy) setRenaming(null) }} width="max-w-sm">
        <form className="flex gap-2" onSubmit={event => { event.preventDefault(); void rename() }}>
          <input aria-label="文件名（保留扩展名）" autoFocus required disabled={renameBusy} value={filename} onChange={e => setFilename(e.target.value)}
            onKeyDown={(event) => { if (event.key === 'Enter' && isImeComposing(event)) event.preventDefault() }}
            className="min-w-0 flex-1 rounded border border-[var(--line)] bg-[var(--panel)] px-2 py-1 disabled:opacity-50" />
          <button type="submit" disabled={!filename.trim() || renameBusy} className="rounded border border-[var(--line)] px-3 text-[13px] disabled:opacity-50">{renameBusy ? '保存中…' : '保存'}</button>
        </form>
      </Modal>
      <Modal
        open={deleting !== null}
        title="删除本地音频？"
        description={null}
        onClose={() => setDeleting(null)}
      >
        <p className="text-[14px] leading-relaxed text-[var(--text-1)]">
          将从磁盘删除《{deleting?.title}》的音频文件，并把这条记录从列表移除。
        </p>
        {deleting?.path ? (
          <p className="mt-2 break-all font-mono text-[12px] text-[var(--text-3)]">
            {deleting.path}
          </p>
        ) : null}
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={() => setDeleting(null)}
            className="bili-press rounded-[6px] border border-[var(--line)] px-3 py-1.5 text-[13px] text-[var(--text-2)] hover:text-[var(--text-1)]"
          >
            取消
          </button>
          <button
            type="button"
            onClick={() => void confirmRemove()}
            className="bili-press rounded-[6px] bg-[var(--danger)] px-3 py-1.5 text-[13px] text-[var(--status-on-fill)] hover:opacity-90"
          >
            删除音频
          </button>
        </div>
      </Modal>
    </div>
  )
}
