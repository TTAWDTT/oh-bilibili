import { useEffect, useRef, useState } from 'react'
import { useAppStore } from '../../app/appStore'
import { toastDone, toastWarn } from '../../app/notice'
import type { SeasonFollowOpen, WireError } from '../../shared/lib/contract'
import { reportActionError } from '../../shared/lib/actionError'
import { toWireError } from '../../shared/lib/errors'
import * as ipc from '../../shared/lib/ipc'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { EmptyState } from '../../shared/ui/EmptyState'
import { Icon } from '../../shared/ui/Icon'
import { PageTitle } from '../../shared/ui/PageTitle'
import { useDownloadsStore } from '../downloads/downloadsStore'
import { usePlayerStore } from '../player/playerStore'
import { SeasonList } from '../watch/SeasonList'
import { useSeasonFollowStore } from './seasonFollowStore'

/**
 * 打开时后端刷新目录并标为已见（失败则保留提醒），`new_keys` 只在这一次返回里带着，
 * 所以整个挂载期间只发一次 `seasonFollowOpen`，重试才重新发。
 */
export function SeasonFollowDetailView({ id }: { id: number }) {
  const goBack = useAppStore((state) => state.goBack)
  const playLocalContext = usePlayerStore((state) => state.playLocalContext)
  const downloads = useDownloadsStore((state) => state.items)
  const summary = useSeasonFollowStore((state) => state.items?.find((item) => item.id === id) ?? null)
  const [open, setOpen] = useState<SeasonFollowOpen | null>(null)
  const [error, setError] = useState<WireError | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [busy, setBusy] = useState(false)
  const [downloading, setDownloading] = useState(false)
  const opened = useRef<Promise<SeasonFollowOpen> | null>(null)
  const acknowledged = useRef(false)

  useEffect(() => {
    let cancelled = false
    // StrictMode 会把同一个 effect 跑两遍，第二遍再开一次目录会把新稿记没。
    opened.current ??= ipc.seasonFollowOpen(id)
    opened.current.then(
      async (result) => {
        if (cancelled) return
        setOpen(result)
        if (!result.refreshed) {
          toastWarn('目录刷新失败', '先显示本地保存的合集')
          return
        }
        if (acknowledged.current) return
        acknowledged.current = true
        window.requestAnimationFrame(() => {
          if (cancelled) return
          void (async () => {
            try {
              await ipc.seasonFollowAck(id, result.detail.season.episodes.map((episode) => episode.key))
              if (!cancelled) await useSeasonFollowStore.getState().load(false)
            } catch (cause) {
              if (!cancelled) reportActionError('确认合集目录', cause)
            }
          })()
        })
      },
      (cause) => {
        if (!cancelled) setError(toWireError(cause))
      },
    )
    return () => {
      cancelled = true
    }
  }, [id, attempt])

  useEffect(() => {
    let alive = true
    const check = async (): Promise<void> => {
      try {
        const active = await ipc.seasonFollowDownloadActive(id)
        if (!alive) return
        setDownloading(active)
        if (!active) {
          await Promise.all([useDownloadsStore.getState().load(), useSeasonFollowStore.getState().load(false)])
        }
      } catch {
        if (alive) setDownloading(false)
      }
    }
    void check()
    if (!downloading) return () => { alive = false }
    const timer = window.setInterval(() => void check(), 500)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [id, downloading])

  const localKeys = new Set(
    downloads?.filter((item) => item.state === 'done' && item.path !== null).map((item) => item.key) ?? [],
  )
  const offlineKeys = open?.detail.season.episodes.filter((episode) => localKeys.has(episode.key)).map((episode) => episode.key) ?? []

  const downloadRemaining = async (): Promise<void> => {
    setBusy(true)
    setDownloading(true)
    try {
      const count = await ipc.seasonFollowDownloadRemaining(id)
      await Promise.all([useDownloadsStore.getState().load(), useSeasonFollowStore.getState().load(false)])
      if (count > 0) toastDone('已创建下载任务', `${count} 个视频`)
      else {
        setDownloading(false)
        toastWarn('没有需要下载的视频', '未看的都已经在下载列表里，或者已经看完')
      }
    } catch (cause) {
      reportActionError('下载未看', cause)
    } finally {
      setBusy(false)
    }
  }

  const unfollow = async (): Promise<void> => {
    setBusy(true)
    try {
      useSeasonFollowStore.getState().setItems(await ipc.seasonFollowRemove(id))
      toastDone('已取消追更')
      goBack()
    } catch (cause) {
      reportActionError('取消追更', cause)
      setBusy(false)
    }
  }

  if (error) {
    return (
      <EmptyState
        icon="bookmark"
        title="这个合集没打开"
        detail={error.message}
        action={{
          label: '重试',
          onClick: () => {
            opened.current = null
            setError(null)
            setAttempt((n) => n + 1)
          },
        }}
      />
    )
  }

  if (!open) return <BiliLoader label="正在打开合集…" />

  const { detail } = open
  const watched = summary?.watched_count ?? null
  const secondary =
    't press flex h-8 items-center gap-2 rounded-[4px] border border-[var(--line)] px-4 text-[14px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:cursor-default disabled:opacity-35'

  return (
    <div id="scroll-main" className="bili-canvas min-h-0 flex-1 overflow-y-auto px-4 pb-10 pt-6 md:px-8">
      <PageTitle
        extra={watched === null ? `${detail.season.episodes.length} 集` : `已看 ${watched}/${detail.season.episodes.length}`}
        action={
          <button type="button" onClick={goBack} className={secondary}>
            <Icon name="chevronLeft" size={14} />
            返回追更
          </button>
        }
      >
        {detail.season.title}
      </PageTitle>
      <p className="mb-2 text-[13px] text-[var(--text-3)]">{detail.owner}</p>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void downloadRemaining()}
          disabled={downloading}
          className="t press flex h-8 items-center gap-2 rounded-[4px] bg-[var(--accent-fill)] px-4 text-[14px] font-medium text-[var(--accent-on-fill)] hover:bg-[var(--accent-fill-hover)] disabled:cursor-default disabled:opacity-35"
        >
          <Icon name="download" size={13} />
          {downloading ? '下载中…' : '下载未看'}
        </button>
        <button
          type="button"
          onClick={() => void playLocalContext(offlineKeys, 0)}
          disabled={offlineKeys.length === 0 || busy || downloading}
          className={secondary}
        >
          <Icon name="play" size={13} />
          离线连播
        </button>
        <button type="button" onClick={() => void unfollow()} disabled={busy || downloading} className={secondary}>
          取消追更
        </button>
      </div>
      <SeasonList
        season={detail.season}
        embedded
        nextKey={detail.next_key}
        newKeys={detail.new_keys}
      />
    </div>
  )
}
