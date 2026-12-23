import * as ipc from '../../shared/lib/ipc'
import { Icon } from '../../shared/ui/Icon'
import { useEffect, useRef, useState } from 'react'
import { useAppStore } from '../../app/appStore'
import { isImeComposing } from '../../shared/lib/ime'
import { watchViewForTrack } from '../../shared/lib/watchTarget'
import type { Track } from '../../shared/lib/contract'
import { Cover } from '../../shared/ui/Cover'
import { EmptyState } from '../../shared/ui/EmptyState'
import { Equalizer } from '../../shared/ui/Equalizer'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { VirtualList } from '../../shared/ui/VirtualList'
import { showContextMenu } from '../../shared/ui/ContextMenu'
import { Modal } from '../../shared/ui/Modal'
import { toastDone, toastFailure, toastWarn } from '../../app/notice'
import { AddToPlaylistModal } from '../library/AddToPlaylist'
import { useLibraryStore } from '../library/libraryStore'
import { multiPartDurationMeta, playbackSubtitle, usePlayerStore } from './playerStore'

// 虚拟列表要求固定行高，所以这个值就是行的实际高度。
// 40px 装两行字（14px 标题 + 12px 副行）只剩 2px 留白，读起来很挤；
// 60px 给每边约 9px，接近 B 站列表的节奏。
const QUEUE_ROW_HEIGHT = 60
const VIRTUAL_THRESHOLD = 100

function QueueRow({
  track,
  index,
  active,
  playing,
  afterKey,
  onPlay,
  onWatch,
  onAddPlaylist,
  onMove,
  onRemove,
}: {
  track: Track
  index: number
  active: boolean
  playing: boolean
  afterKey: string | null
  onPlay: () => void
  onWatch?: (() => void) | undefined
  onAddPlaylist: () => void
  onMove: (from: string, before: string | null) => void
  onRemove: (viaKeyboard: boolean) => void
}) {
  const [dragging, setDragging] = useState(false)
  const [edge, setEdge] = useState<'before' | 'after' | null>(null)
  const activePage = usePlayerStore((state) => (active ? state.snapshot?.page ?? null : null))
  const activeDurationMs = usePlayerStore((state) => (active ? state.snapshot?.duration_ms ?? null : null))
  const durationMeta = multiPartDurationMeta(track, activePage, activeDurationMs)
  const subtitle = active ? playbackSubtitle(track, activePage) : track.artist
  return (
    // 外层 div 负责拖拽（WebKit 对 <button draggable> 起拖不可靠），播放和移除作为兄弟 <button> 避免嵌套交互控件。
    <div
      onContextMenu={event => showContextMenu(event, [
        { label: '播放', run: onPlay },
        ...(onWatch ? [{ label: '观看视频', run: onWatch }] : []),
        { label: '加入歌单', run: onAddPlaylist },
        { label: '从队列移除', run: () => onRemove(true) },
      ])}
      aria-current={active ? 'true' : undefined}
      title="拖动可以调整顺序"
      style={{ height: QUEUE_ROW_HEIGHT }}
      draggable
      data-queue-dragging={dragging || undefined}
      data-drop-edge={edge ?? undefined}
      onDragStart={(event) => {
        event.dataTransfer.setData('application/x-bilimusic-queue', track.key)
        event.dataTransfer.effectAllowed = 'move'
        setDragging(true)
      }}
      onDragEnd={() => { setDragging(false); setEdge(null) }}
      onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setEdge(null)
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes('application/x-bilimusic-queue') || dragging) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        const rect = event.currentTarget.getBoundingClientRect()
        setEdge(event.clientY < rect.top + rect.height / 2 ? 'before' : 'after')
      }}
      onDrop={(event) => {
        event.preventDefault()
        const from = event.dataTransfer.getData('application/x-bilimusic-queue')
        const rect = event.currentTarget.getBoundingClientRect()
        if (from && from !== track.key) onMove(from, event.clientY < rect.top + rect.height / 2 ? track.key : afterKey)
        setEdge(null)
      }}
      className="t group flex w-full cursor-grab items-center gap-2.5 border-b border-hairline px-4 py-2.5 text-left active:cursor-grabbing"
    >
      <div
        role="button"
        tabIndex={0}
        title="拖动可以调整顺序"
        aria-current={active ? 'true' : undefined}
        onClick={onPlay}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onPlay()
          }
        }}
        className="flex min-w-0 flex-1 cursor-grab items-center gap-2.5 text-left active:cursor-grabbing"
      >
        <span className="flex w-4 shrink-0 items-center justify-center">
          {active ? (
            <Equalizer size="sm" playing={playing} />
          ) : (
            <>
              <span className="num font-mono text-[12px] text-[var(--text-2)] group-hover:hidden">{index + 1}</span>
              <span className="hidden cursor-grab text-[var(--text-3)] group-hover:block" aria-hidden>
                <Icon name="grip" size={12} />
              </span>
            </>
          )}
        </span>
        <Cover
          cover={track.cover}
          title={track.title}
          className="h-[30px] w-[48px] shrink-0 rounded-[3px] border border-hairline"
        />
        <span className="min-w-0 flex-1">
          <span
            className={['block truncate text-[14px] leading-[1.5]', active ? 'text-[var(--accent)]' : 'text-[var(--text-2)] group-hover:text-[var(--text-1)]'].join(' ')}
            title={track.title}
          >
            {track.title}
          </span>
          <span className="mt-[3px] block truncate text-[12px] leading-[1.45] text-[var(--text-2)] group-hover:text-[var(--text-2)]" title={subtitle}>
            {subtitle}
          </span>
        </span>
        <span className="num flex shrink-0 flex-col items-end font-mono leading-[1.3]" title={durationMeta.title}>
          <span className="text-[12px] text-[var(--text-2)]">{durationMeta.primary}</span>
          {durationMeta.secondary ? (
            <span className="whitespace-nowrap text-[11px] text-[var(--text-3)]">{durationMeta.secondary}</span>
          ) : null}
        </span>
      </div>
      <button
        type="button"
        data-queue-remove={track.key}
        aria-label={`从队列移除 ${track.title}`}
        title="从队列移除"
        onClick={(event) => {
          event.stopPropagation()
          // 键盘触发的 click detail 为 0，鼠标为 1；只有键盘移除后搬焦点。
          onRemove(event.detail === 0)
        }}
        className="flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[3px] border-0 bg-transparent p-0 text-[var(--text-3)] opacity-0 transition-opacity hover:bg-[var(--hover)] hover:text-[var(--text-1)] focus:opacity-100 focus-visible:opacity-100 group-hover:opacity-100"
      >
        <Icon name="close" size={11} />
      </button>
    </div>
  )
}

export function QueueList() {
  const queue = usePlayerStore((state) => state.queue)
  const playing = usePlayerStore((state) => state.snapshot?.phase === 'playing')
  const playQueueIndex = usePlayerStore((state) => state.playQueueIndex)
  const moveInQueue = usePlayerStore((state) => state.moveInQueue)
  const removeFromQueue = usePlayerStore((state) => state.removeFromQueue)
  const clearQueue = usePlayerStore((state) => state.clearQueue)
  const undoClearQueue = usePlayerStore((state) => state.undoClearQueue)
  const clearUndo = usePlayerStore((state) => state.clearUndo)
  const [restore, setRestore] = useState<[number, number] | null>(null)
  const [addingTrack, setAddingTrack] = useState<Track | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveName, setSaveName] = useState('')
  const [saveBusy, setSaveBusy] = useState(false)
  const navigate = useAppStore((state) => state.navigate)
  const listRef = useRef<HTMLDivElement | null>(null)
  const emptyRef = useRef<HTMLDivElement | null>(null)
  const focusTimer = useRef(0)
  useEffect(() => () => window.clearTimeout(focusTimer.current), [])
  const removeAndFocus = async (key: string, index: number, focusNext: boolean): Promise<void> => {
    const items = usePlayerStore.getState().queue?.items ?? []
    const nextKey = items[index + 1]?.key ?? items[index - 1]?.key
    await removeFromQueue(key)
    if (!focusNext) return
    // 不能挂在 requestAnimationFrame 上：窗口被遮住时它会被节流到不触发，
    // 键盘删除后焦点就丢了。这里只是等 React 提交，宏任务足够。
    window.clearTimeout(focusTimer.current)
    focusTimer.current = window.setTimeout(() => {
      if (!nextKey) {
        emptyRef.current?.querySelector<HTMLButtonElement>('button')?.focus()
        return
      }
      const buttons = [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-queue-remove]') ?? [])]
      const target = buttons.find((button) => button.dataset.queueRemove === nextKey)
      const fallback = buttons[Math.min(index, buttons.length - 1)]
      const focusTarget = target ?? fallback
      focusTarget?.focus()
    }, 0)
  }

  // 队列在后台补齐时每两秒问一次进度，补完就停，并在进度推进或完成时刷新队列。
  useEffect(() => {
    let alive = true
    let timer = 0
    let lastDone: number | null = null
    const tick = async (): Promise<void> => {
      try {
        const p = await ipc.queueRestoreProgress()
        if (!alive) return
        setRestore(p)
        if (p) {
          if (lastDone !== null && p[0] !== lastDone) void usePlayerStore.getState().refreshQueue()
          lastDone = p[0]
          timer = window.setTimeout(() => void tick(), 2000)
        } else if (lastDone !== null) {
          lastDone = null
          void usePlayerStore.getState().refreshQueue()
        }
      } catch {
        // 拿不到就不显示，不值得打断
      }
    }
    void tick()
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [])
  const focusSearch = useAppStore((state) => state.focusSearch)
  const queueLen = queue?.items.length ?? 0
  useEffect(() => {
    if (queueLen === 0) {
      setAddingTrack(null)
      if (!saveBusy) setSaving(false)
    }
  }, [queueLen, saveBusy])

  const openSaveModal = (): void => {
    setSaveName(`队列歌单 ${new Date().toLocaleDateString('zh-CN')}`)
    setSaving(true)
  }

  const saveAsPlaylist = async (): Promise<void> => {
    const trimmed = saveName.trim()
    const snapshotItems = queue?.items ? [...queue.items] : []
    if (!trimmed || saveBusy || snapshotItems.length === 0) return
    setSaveBusy(true)
    try {
      const created = await ipc.libraryCreate(trimmed)
      let added = 0
      let failed = 0
      for (const item of snapshotItems) {
        try {
          await ipc.libraryAdd(created.id, item.key)
          added += 1
        } catch {
          failed += 1
        }
      }
      if (added === 0 && failed > 0) {
        await ipc.libraryDelete(created.id).catch(() => {})
        await useLibraryStore.getState().load()
        toastFailure('存为歌单', { class: 'internal', message: '所有曲目均未能加入新歌单' })
        return
      }
      await useLibraryStore.getState().load()
      useLibraryStore.setState((state) => ({ revision: state.revision + 1 }))
      setSaving(false)
      if (failed > 0) {
        toastWarn(`已存入《${created.name}》`, `${added} 首成功，${failed} 首未加入`)
      } else {
        toastDone(`已存为歌单《${created.name}》`, `${added} 首`)
      }
    } catch (cause) {
      toastFailure('存为歌单', cause)
    } finally {
      setSaveBusy(false)
    }
  }

  const modals = (
    <>
      <AddToPlaylistModal track={addingTrack} open={addingTrack !== null} onClose={() => setAddingTrack(null)} />
      <Modal
        open={saving}
        title="存为歌单"
        description={`将当前队列中的 ${queueLen} 首曲目保存为本地歌单。`}
        onClose={() => {
          if (!saveBusy) setSaving(false)
        }}
        width="max-w-sm"
      >
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            void saveAsPlaylist()
          }}
        >
          <input
            aria-label="歌单名"
            autoFocus
            required
            maxLength={32}
            value={saveName}
            onChange={(event) => setSaveName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && isImeComposing(event)) event.preventDefault()
            }}
            className="min-w-0 flex-1 rounded-[4px] border border-[var(--line)] bg-[var(--panel)] px-2.5 py-1.5 text-[13px] text-[var(--text-1)] outline-none focus:border-[var(--accent)]"
          />
          <button
            type="submit"
            disabled={saveBusy || !saveName.trim()}
            className="t press rounded-[4px] bg-[var(--accent-fill)] px-3 py-1.5 text-[13px] text-[var(--accent-on-fill)] hover:bg-[var(--accent-fill-hover)] disabled:opacity-40"
          >
            {saveBusy ? '保存中…' : '保存'}
          </button>
        </form>
      </Modal>
    </>
  )

  if (!queue) return <BiliLoader compact label="正在取队列…" />

  if (queue.items.length === 0) {
    return (
      <div ref={emptyRef} className="flex h-full min-h-0 flex-col">
        {clearUndo ? (
          <div
            data-queue-undo
            role="status"
            className="flex items-center justify-between border-b border-hairline px-5 py-2.5 text-[12px] text-[var(--text-2)]"
          >
            <span>已清空 {clearUndo.count} 首</span>
            <button
              type="button"
              onClick={() => void undoClearQueue()}
              className="t press font-medium text-[var(--accent)] hover:opacity-80"
            >
              撤销
            </button>
          </div>
        ) : null}
        <EmptyState
          icon="biliTv"
          title="前方高能，队列还是空的"
          detail="挑一首歌开始播放，接下来的顺序会出现在这里。"
          action={{ label: '去搜索', onClick: () => focusSearch() }}
          compact
        />
        {modals}
      </div>
    )
  }

  const rows = (track: Track, index: number) => {
    const watchView = watchViewForTrack(track)
    return (
      <QueueRow
        track={track}
        index={index}
        active={queue.index === index}
        playing={playing}
        afterKey={queue.items[index + 1]?.key ?? null}
        onPlay={() => void playQueueIndex(index)}
        onWatch={watchView ? () => navigate(watchView) : undefined}
        onAddPlaylist={() => setAddingTrack(track)}
        onMove={(from, to) => void moveInQueue(from, to)}
        onRemove={(viaKeyboard) => void removeAndFocus(track.key, index, viaKeyboard)}
      />
    )
  }

  return (
    <div ref={listRef} className="flex h-full min-h-0 flex-col">
      <div className="flex items-center justify-between px-5 pb-2 pt-4 text-[12px] tracking-[0.14em] text-[var(--text-2)]">
        <span className="flex items-center gap-2">
          接下来 · {queue.items.length} 首
          <button
            type="button"
            onClick={openSaveModal}
            title="将当前队列保存为歌单"
            className="text-[11px] text-[var(--text-3)] hover:text-[var(--accent)]"
          >
            存为歌单
          </button>
          <button
            type="button"
            onClick={() => void clearQueue()}
            title="清空队列"
            className="text-[11px] text-[var(--text-3)] hover:text-[var(--accent)]"
          >
            清空
          </button>
        </span>
        {restore ? (
          <span className="num text-[var(--accent)]">
            恢复中 {restore[0]}/{restore[1]}
          </span>
        ) : null}
      </div>
      {queue.items.length > VIRTUAL_THRESHOLD ? (
        <div className="flex min-h-0 flex-1 flex-col">
          <VirtualList items={queue.items} rowHeight={QUEUE_ROW_HEIGHT} renderRow={rows} />
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto">
          {queue.items.map((track, index) => (
            <div key={`${track.key}-${index}`} style={{ height: QUEUE_ROW_HEIGHT }}>
              {rows(track, index)}
            </div>
          ))}
        </div>
      )}
      {modals}
    </div>
  )
}
