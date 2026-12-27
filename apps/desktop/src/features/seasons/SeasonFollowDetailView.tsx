import { useEffect, useRef, useState } from 'react'
import { useAppStore } from '../../app/appStore'
import { toastDone, toastWarn } from '../../app/notice'
import type { SeasonFollowOpen, Track, WireError } from '../../shared/lib/contract'
import { reportActionError } from '../../shared/lib/actionError'
import { toWireError } from '../../shared/lib/errors'
import * as ipc from '../../shared/lib/ipc'
import { BiliLoader } from '../../shared/ui/BiliLoader'
import { PageError } from '../../shared/ui/PageError'
import { Icon } from '../../shared/ui/Icon'
import { PageTitle } from '../../shared/ui/PageTitle'
import { useDownloadsStore } from '../downloads/downloadsStore'
import { usePlayerStore } from '../player/playerStore'
import { SeasonList } from '../watch/SeasonList'
import { startWatchSession } from '../watch/watchSession'
import { useSeasonFollowStore } from './seasonFollowStore'

/**
 * 打开时后端刷新目录并标为已见（失败则保留提醒），`new_keys` 只在这一次返回里带着，
 * 所以整个挂载期间只发一次 `seasonFollowOpen`，重试才重新发。
 */
export function SeasonFollowDetailView({ id }: { id: number }) {
  const navigate = useAppStore((state) => state.navigate)
  const goBack = useAppStore((state) => state.goBack)
  const playContext = usePlayerStore((state) => state.playContext)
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
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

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

  const startingRef = useRef(false)
  useEffect(() => {
    let alive = true
    let inFlight = false
    const check = async (): Promise<void> => {
      if (inFlight) return
      inFlight = true
      try {
        const active = await ipc.seasonFollowDownloadActive(id)
        if (!alive || startingRef.current) return
        setDownloading(active)
        if (!active) {
          await Promise.all([useDownloadsStore.getState().load(), useSeasonFollowStore.getState().load(false)])
        }
      } catch {
        if (alive && !startingRef.current) setDownloading(false)
      } finally {
        inFlight = false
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

  const unfollowingRef = useRef(false)
  const downloadRemaining = async (): Promise<void> => {
    if (startingRef.current || unfollowingRef.current || busy || downloading) return
    startingRef.current = true
    setBusy(true)
    try {
      const count = await ipc.seasonFollowDownloadRemaining(id)
      await Promise.all([useDownloadsStore.getState().load(), useSeasonFollowStore.getState().load(false)])
      if (!mountedRef.current) return
      if (count > 0) {
        setDownloading(true)
        toastDone('已创建下载任务', `${count} 个视频`)
      } else {
        const stillActive = await ipc.seasonFollowDownloadActive(id).catch(() => false)
        if (!mountedRef.current) return
        if (stillActive) {
          setDownloading(true)
        } else {
          setDownloading(false)
          toastWarn('没有需要下载的视频', '未看的都已经在下载列表里，或者已经看完')
        }
      }
    } catch (cause) {
      if (mountedRef.current) {
        setDownloading(false)
        reportActionError('下载未看', cause)
      }
    } finally {
      startingRef.current = false
      if (mountedRef.current && !unfollowingRef.current) setBusy(false)
    }
  }

  const unfollow = async (): Promise<void> => {
    if (startingRef.current || unfollowingRef.current || busy || downloading) return
    unfollowingRef.current = true
    setBusy(true)
    try {
      useSeasonFollowStore.getState().setItems(await ipc.seasonFollowRemove(id))
      if (!mountedRef.current) return
      toastDone('已取消追更')
      goBack()
    } catch (cause) {
      if (mountedRef.current) {
        reportActionError('取消追更', cause)
        if (!startingRef.current) setBusy(false)
      }
    } finally {
      unfollowingRef.current = false
    }
  }

  if (error) {
    return (
      <PageError
        title="这个合集没打开"
        error={error}
        retry={() => {
          opened.current = null
          setError(null)
          setAttempt((n) => n + 1)
        }}
      />
    )
  }

  if (!open) return <BiliLoader label="正在打开合集…" />

  const { detail } = open
  const watched = summary?.watched_count ?? null
  const episodeTracks: Track[] = detail.season.episodes.map((ep) => ({
    key: ep.key,
    title: ep.title,
    artist: detail.owner,
    duration_ms: ep.duration_ms || null,
    cover: ep.cover,
    views: ep.views,
  }))
  const nextIndex = detail.next_key ? Math.max(0, episodeTracks.findIndex((track) => track.key === detail.next_key)) : 0
  const secondary =
    't press flex h-8 items-center gap-1.5 rounded-[4px] border border-[var(--line)] px-3 text-[13px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)] disabled:cursor-default disabled:opacity-35'

  return (
    <div id="scroll-main" className="min-h-0 flex-1 overflow-y-auto px-4 pb-10 pt-6 md:px-8">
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
          disabled={downloading || busy}
          aria-busy={busy || undefined}
          className="t press flex h-8 items-center gap-1.5 rounded-[4px] bg-[var(--accent-fill)] px-3.5 text-[13px] font-medium text-[var(--accent-on-fill)] hover:bg-[var(--accent-fill-hover)] disabled:cursor-default disabled:opacity-35"
        >
          <Icon name="download" size={13} />
          {downloading ? '下载中…' : busy ? '准备中…' : '下载未看'}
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
        <button
          type="button"
          onClick={() => {
            const target = episodeTracks[nextIndex]
            if (!target) return
            startWatchSession(episodeTracks, nextIndex)
            navigate({ kind: 'watch', track: target })
          }}
          disabled={episodeTracks.length === 0 || busy}
          className={secondary}
        >
          <Icon name="play" size={13} />
          连续观看
        </button>
        <button
          type="button"
          onClick={() => void playContext(episodeTracks.map((track) => track.key), nextIndex)}
          disabled={episodeTracks.length === 0 || busy}
          className={secondary}
        >
          <Icon name="volume" size={13} />
          听全部
        </button>
        <button
          type="button"
          onClick={() => void usePlayerStore.getState().appendToQueue(episodeTracks)}
          disabled={episodeTracks.length === 0 || busy}
          className={secondary}
        >
          <Icon name="queue" size={13} />
          加入队列
        </button>
        <button type="button" onClick={() => void unfollow()} disabled={busy || downloading} className={secondary}>
          取消追更
        </button>
      </div>
      <SeasonList
        season={detail.season}
        owner={detail.owner}
        embedded
        nextKey={detail.next_key}
        newKeys={detail.new_keys}
      />
    </div>
  )
}
