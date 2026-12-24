import { useEffect, useMemo, useState } from 'react'
import * as ipc from '../../shared/lib/ipc'
import { copyText } from '../../shared/lib/clipboard'
import { toastFailure } from '../../app/notice'
import { BiliTvMark } from '../../shared/ui/BiliTvMark'
import { Icon } from '../../shared/ui/Icon'
import { useLibraryStore } from '../library/libraryStore'
import { savedVideoNotes, useVideoNoteStore } from '../watch/videoNoteStore'
import { useBiliCulture } from './biliPreferences'
import {
  computeActivityScore,
  countNoteMoments,
  formatListeningCard,
  listenerRank,
  listeningHabitFromHistory,
  pickTopArtist,
} from './biliCulture'
import './culture.css'

const HISTORY_LIMIT = 100

/**
 * 我的小电视听歌名片。
 * 100% 读取本地真实历史、自建歌单与视频笔记/时间书签；未登录访客也可生成并复制。
 */
export function BiliListeningCard() {
  const cultureEnabled = useBiliCulture((state) => state.enabled)
  const storePlaylists = useLibraryStore((state) => state.playlists)
  const storeNotes = useVideoNoteStore((state) => state.notes)
  const [historyItems, setHistoryItems] = useState<Array<{ artist?: string | null; played_at?: number | null }>>([])
  const [historyCount, setHistoryCount] = useState(0)
  const [historyHasMore, setHistoryHasMore] = useState(false)
  const [fallbackPlaylists, setFallbackPlaylists] = useState<number>(0)
  const [copied, setCopied] = useState(false)
  const [loaded, setLoaded] = useState(false)

  useEffect(() => {
    if (!cultureEnabled) return
    let alive = true
    const loadHistory = ipc.libraryHistoryTimed(HISTORY_LIMIT).catch(() => null)
    const loadPlaylists = storePlaylists === null ? ipc.libraryPlaylists().catch(() => null) : Promise.resolve(null)
    void Promise.all([loadHistory, loadPlaylists]).then(([history, playlists]) => {
      if (!alive) return
      if (history) {
        setHistoryCount(history.length)
        setHistoryHasMore(history.length >= HISTORY_LIMIT)
        setHistoryItems(history.map((entry) => ({ artist: entry.track.artist, played_at: entry.played_at })))
      }
      if (playlists) {
        setFallbackPlaylists(playlists.length)
      }
      setLoaded(true)
    })
    return () => {
      alive = false
    }
  }, [cultureEnabled, storePlaylists === null])

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1800)
    return () => window.clearTimeout(timer)
  }, [copied])

  const playlistCount = storePlaylists !== null ? storePlaylists.length : fallbackPlaylists
  const { momentCount, noteCount } = useMemo(() => {
    const merged = { ...savedVideoNotes(), ...storeNotes }
    return countNoteMoments(merged)
  }, [storeNotes])
  const topArtist = useMemo(() => pickTopArtist(historyItems), [historyItems])
  const habit = useMemo(() => listeningHabitFromHistory(historyItems), [historyItems])
  const activityScore = computeActivityScore({ historyCount, playlistCount, momentCount, noteCount })
  const rank = listenerRank(activityScore)
  const cardStats = {
    historyCount,
    historyHasMore,
    playlistCount,
    momentCount,
    noteCount,
    topArtist,
    rank,
    habit,
  }

  if (!cultureEnabled) return null

  const momentLabel = momentCount > 0 ? '名场面书签' : noteCount > 0 ? '视频笔记' : '名场面书签'
  const momentValue = momentCount > 0 ? momentCount : noteCount
  const historyDisplay = historyHasMore ? `${historyCount}+` : String(historyCount)

  const handleCopy = async (): Promise<void> => {
    const ok = await copyText(formatListeningCard(cardStats))
    if (ok) setCopied(true)
    else toastFailure('复制名片', { class: 'internal', message: '无法写入剪贴板，请重试。' })
  }

  return (
    <section
      data-profile-listening-card
      aria-label="我的小电视听歌名片"
      className="bili-listening-card rounded-[8px] border border-[var(--line)] px-5 py-4 shadow-[var(--shadow-panel)]"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <BiliTvMark size={15} className="shrink-0 text-[var(--bili-pink)]" />
            <h2 className="text-[14px] font-medium text-[var(--text-1)]">我的小电视听歌名片</h2>
            <span className="bili-rank-pill inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11.5px] font-medium">
              <span className="num">Lv.{rank.level}</span>
              <span>{rank.title}</span>
            </span>
            {habit ? (
              <span
                data-listening-habit={habit.period}
                title={`最近 ${habit.total} 条记录中有 ${habit.count} 条落在此时段（${Math.round(habit.share * 100)}%）`}
                className="bili-habit-pill inline-flex items-center rounded-full px-2 py-0.5 text-[11.5px] font-medium"
              >
                {habit.label}
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-[12px] text-[var(--text-2)]">
            {activityScore === 0 && loaded
              ? '戴好耳机，第一首歌随时开始。'
              : topArtist
                ? `最近常听 UP 主：${topArtist}`
                : '仅基于本机记录统计，不会上传。'}
          </p>
        </div>

        <div className="flex shrink-0 items-center gap-2.5">
          <img
            src="/assets/2233-cheer.png"
            alt=""
            aria-hidden
            width={48}
            height={48}
            className="hidden h-12 w-12 select-none rounded-[10px] object-cover ring-1 ring-[var(--line)] sm:block"
          />
          <button
            type="button"
            data-copy-listening-card
            onClick={() => void handleCopy()}
            className="t press inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-[6px] border border-[var(--line)] bg-[var(--panel)]/85 px-3 text-[12.5px] text-[var(--text-1)] hover:border-[var(--accent)] hover:text-[var(--accent-strong)]"
          >
            <Icon name={copied ? 'check' : 'copy'} size={13} />
            {copied ? '已复制' : '复制名片'}
          </button>
        </div>
      </div>

      <dl className="mt-4 grid grid-cols-3 gap-3 border-t border-[var(--color-hairline)] pt-3.5">
        <div className="min-w-0">
          <dt className="text-[12px] text-[var(--text-3)]">已听/看投稿</dt>
          <dd className="num mt-0.5 text-[20px] font-semibold leading-7 text-[var(--text-1)]">
            {historyDisplay}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-[12px] text-[var(--text-3)]">已建歌单</dt>
          <dd className="num mt-0.5 text-[20px] font-semibold leading-7 text-[var(--text-1)]">
            {playlistCount}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-[12px] text-[var(--text-3)]">{momentLabel}</dt>
          <dd className="num mt-0.5 text-[20px] font-semibold leading-7 text-[var(--text-1)]">
            {momentValue}
          </dd>
        </div>
      </dl>

      <div className="mt-3.5 flex items-center gap-3">
        <div className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--panel-raised)]">
          <div
            className="bili-rank-progress h-full rounded-full transition-[width] duration-300 motion-reduce:transition-none"
            style={{ width: `${Math.round(rank.progress * 100)}%` }}
          />
        </div>
        <span className="num shrink-0 text-[11.5px] text-[var(--text-3)]">
          {rank.nextTitle && rank.nextAt !== null
            ? `距「${rank.nextTitle}」还差 ${Math.max(0, rank.nextAt - activityScore)} 分`
            : '已解锁最高称号 · 干杯'}
        </span>
      </div>
    </section>
  )
}
