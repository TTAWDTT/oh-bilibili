import { useEffect, useMemo, useRef, useState } from 'react'
import * as ipc from '../../shared/lib/ipc'
import type { HistoryEntry } from '../../shared/lib/ipc'
import { copyText } from '../../shared/lib/clipboard'
import { isTauri } from '../../shared/lib/runtime'
import { useAppStore } from '../../app/appStore'
import { toastDone, toastFailure } from '../../app/notice'
import { BiliTvMark } from '../../shared/ui/BiliTvMark'
import { Icon } from '../../shared/ui/Icon'
import { useLibraryStore } from '../library/libraryStore'
import { listHighlights } from '../watch/highlightStore'
import { savedVideoNotes, useVideoNoteStore } from '../watch/videoNoteStore'
import { useBiliCulture } from './biliPreferences'
import {
  computeActivityScore,
  countNoteMoments,
  formatListeningCard,
  formatListeningDuration,
  listenerRank,
  listeningHabitFromHistory,
  topArtists,
  totalListeningMs,
  type TopArtist,
} from './biliCulture'
import { renderListeningCardPng } from './listeningCardCanvas'
import './culture.css'

const HISTORY_LIMIT = 100
const EXPORT_NAME = 'oh-bilibili-listening-card'

function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/**
 * 我的小电视听歌名片。
 * 100% 读取本地真实历史、自建歌单、名场面收藏与视频笔记/时间书签；未登录访客也可生成、复制或导出图片。
 */
export function BiliListeningCard() {
  const cultureEnabled = useBiliCulture((state) => state.enabled)
  const storePlaylists = useLibraryStore((state) => state.playlists)
  const storeNotes = useVideoNoteStore((state) => state.notes)
  const navigate = useAppStore((state) => state.navigate)
  const setHeroQuery = useAppStore((state) => state.setHeroQuery)

  const [historyEntries, setHistoryEntries] = useState<HistoryEntry[]>([])
  const [historyCount, setHistoryCount] = useState(0)
  const [historyHasMore, setHistoryHasMore] = useState(false)
  const [fallbackPlaylists, setFallbackPlaylists] = useState<number>(0)
  const [highlightCount, setHighlightCount] = useState(0)
  const [copied, setCopied] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [loaded, setLoaded] = useState(false)

  const mountedRef = useRef(true)
  const exportingRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!cultureEnabled) return
    let alive = true
    const loadHistory = ipc.libraryHistoryTimed(HISTORY_LIMIT).catch(() => null)
    const loadPlaylists = storePlaylists === null ? ipc.libraryPlaylists().catch(() => null) : Promise.resolve(null)
    const loadHighlights = listHighlights().catch(() => null)
    void Promise.all([loadHistory, loadPlaylists, loadHighlights]).then(([history, playlists, highlights]) => {
      if (!alive) return
      if (history) {
        setHistoryCount(history.length)
        setHistoryHasMore(history.length >= HISTORY_LIMIT)
        setHistoryEntries(history)
      }
      if (playlists) {
        setFallbackPlaylists(playlists.length)
      }
      if (highlights) {
        setHighlightCount(highlights.length)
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
  const listeningMs = useMemo(() => totalListeningMs(historyEntries), [historyEntries])
  const listeningLabel = useMemo(() => formatListeningDuration(listeningMs), [listeningMs])
  const topUps = useMemo(() => topArtists(historyEntries, 3), [historyEntries])
  const topArtist = topUps[0]?.name ?? null
  const habit = useMemo(() => listeningHabitFromHistory(historyEntries), [historyEntries])
  const totalMoments = highlightCount + momentCount
  const activityScore = computeActivityScore({
    historyCount,
    playlistCount,
    momentCount: totalMoments,
    noteCount,
  })
  const rank = listenerRank(activityScore)
  const cardStats = {
    historyCount,
    historyHasMore,
    playlistCount,
    momentCount: totalMoments,
    noteCount,
    topArtist,
    rank,
    habit,
    listeningMs,
  }

  if (!cultureEnabled) return null

  const momentLabel = highlightCount > 0 ? '名场面' : momentCount > 0 ? '名场面书签' : noteCount > 0 ? '视频笔记' : '名场面'
  const momentValue = highlightCount > 0 ? highlightCount : momentCount > 0 ? momentCount : noteCount
  const historyDisplay = historyHasMore ? `${historyCount}+` : String(historyCount)

  const handleCopy = async (): Promise<void> => {
    const ok = await copyText(formatListeningCard(cardStats))
    if (ok) setCopied(true)
    else toastFailure('复制名片', { class: 'internal', message: '无法写入剪贴板，请重试。' })
  }

  const handleExportImage = async (): Promise<void> => {
    if (exportingRef.current) return
    exportingRef.current = true
    setExporting(true)
    try {
      const blob = await renderListeningCardPng({
        rank,
        activityScore,
        habit,
        listeningLabel,
        historyDisplay,
        playlistCount,
        momentLabel,
        momentValue,
        topArtists: topUps,
      })
      if (isTauri) {
        const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()))
        const path = await ipc.saveScreenshot(bytes, EXPORT_NAME)
        toastDone('听歌名片已保存', path)
      } else {
        downloadBlob(blob, `${EXPORT_NAME}.png`)
        toastDone('听歌名片已导出', `${EXPORT_NAME}.png`)
      }
    } catch (cause) {
      toastFailure('保存听歌名片', cause)
    } finally {
      exportingRef.current = false
      if (mountedRef.current) setExporting(false)
    }
  }

  const openArtist = (artist: TopArtist): void => {
    if (artist.mid !== null) {
      navigate({ kind: 'author', name: artist.name, mid: artist.mid })
    } else {
      setHeroQuery(artist.name, false)
    }
  }

  return (
    <section
      data-profile-listening-card
      aria-label="我的小电视听歌名片"
      className="bili-listening-card rounded-[8px] border border-[var(--line)] px-5 py-4 shadow-[var(--shadow-panel)]"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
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
            {listeningLabel ? (
              <span
                data-listening-duration
                className="bili-duration-pill num inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11.5px] font-medium"
              >
                <Icon name="clock" size={11} className="shrink-0" />
                {listeningLabel}
              </span>
            ) : null}
          </div>

          {topUps.length > 0 ? (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <span className="text-[12px] text-[var(--text-3)]">常听 UP 主</span>
              {topUps.map((artist) => (
                <button
                  key={artist.name}
                  type="button"
                  data-listening-up-chip
                  title={
                    artist.mid !== null
                      ? `前往 ${artist.name} 的空间（最近记录 ${artist.count} 条）`
                      : `搜索 ${artist.name}（最近记录 ${artist.count} 条）`
                  }
                  onClick={() => openArtist(artist)}
                  className="bili-up-chip t press inline-flex max-w-[180px] items-center gap-1 rounded-full px-2.5 py-0.5 text-[12px]"
                >
                  <span className="truncate">{artist.name}</span>
                  {artist.count > 1 ? (
                    <span className="num shrink-0 text-[11px] text-[var(--text-3)]">×{artist.count}</span>
                  ) : null}
                </button>
              ))}
            </div>
          ) : (
            <p className="mt-1 text-[12px] text-[var(--text-2)]">
              {activityScore === 0 && loaded
                ? '戴好耳机，第一首歌随时开始。'
                : '仅基于本机记录统计，不会上传。'}
            </p>
          )}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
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
          <button
            type="button"
            data-export-listening-card
            disabled={exporting}
            onClick={() => void handleExportImage()}
            className="t press inline-flex h-8 items-center gap-1.5 whitespace-nowrap rounded-[6px] border border-[var(--line)] bg-[var(--panel)]/85 px-3 text-[12.5px] text-[var(--text-1)] hover:border-[var(--accent)] hover:text-[var(--accent-strong)] disabled:cursor-default disabled:opacity-50"
          >
            <Icon name="download" size={13} />
            {exporting ? '导出中…' : '保存图片'}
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
            {highlightCount > 0 ? (
              <button
                type="button"
                data-listening-moments-link
                onClick={() => navigate({ kind: 'favs', moments: true })}
                title={
                  momentCount > 0
                    ? `查看 ${highlightCount} 个已收藏名场面（另有 ${momentCount} 条时间书签）`
                    : '前往名场面'
                }
                className="t press inline-flex items-center gap-0.5 rounded-[4px] text-[var(--text-1)] hover:text-[var(--accent-strong)]"
              >
                <span>{momentValue}</span>
                <Icon name="chevronRight" size={14} className="text-[var(--text-3)]" />
              </button>
            ) : (
              momentValue
            )}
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
