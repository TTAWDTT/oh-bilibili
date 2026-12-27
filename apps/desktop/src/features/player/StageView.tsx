import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useAppStore } from '../../app/appStore'
import * as ipc from '../../shared/lib/ipc'
import { useSmoothIndex } from '../../shared/lib/useSmoothIndex'
import { readPlayhead } from '../../shared/lib/playhead'
import { useSwipe } from '../../shared/lib/useSwipe'
import type { Track } from '../../shared/lib/contract'
import type { LyricDoc } from '../../shared/lib/contract'
import { isMacOS, isTauri } from '../../shared/lib/runtime'
import { isImeComposing } from '../../shared/lib/ime'
import { isTopOverlay } from '../../shared/ui/dialogStack'
import { Cover } from '../../shared/ui/Cover'
import { Icon } from '../../shared/ui/Icon'
import { DanmakuComposer } from './DanmakuComposer'
import { DanmakuLayer, useStageDanmaku } from './DanmakuLayer'
import { DanmakuPanel } from './DanmakuPanel'
import { LevelBars } from './LevelBars'
import { VideoInfo } from './VideoInfo'
import { PlaybackProgress } from './PlaybackProgress'
import { playbackSubtitle, usePlayerStore } from './playerStore'
import { thumbWide } from '../../shared/lib/thumb'
import { StageLyrics } from './StageLyrics'
import { useStageCoverMorph } from './stageCoverMorph'
import { Transport } from './Transport'
import { VolumeControl } from './VolumeControl'
import { AudioEffectsButton } from './AudioEffectsButton'
import { SpeedButton } from './PlayerBar'
import { SleepTimerButton } from './sleepTimer'
import { formatTime } from '../../shared/lib/format'
import { useBiliCulture } from '../culture/biliPreferences'
import { detectHighEnergyPeaks } from '../culture/highEnergy'
import '../culture/culture.css'
import './stage.css'

/**
 * 整屏舞台。播放时点封面进入，退出后回到列表。
 *
 * 这一屏不做"信息"，只做"在场"：封面铺满、背景是同一张图重模糊、
 * 歌词只留当前一句和下一句。列表页负责找歌，这里负责听歌。
 */
const EMPTY_TIMES: number[] = []
const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

function queryFocusable(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(
    (element) => element.tabIndex >= 0 && element.getClientRects().length > 0,
  )
}

export function StageView() {
  const open = useAppStore((state) => state.stage)
  const navigate = useAppStore((state) => state.navigate)
  const setStage = useAppStore((state) => state.setStage)
  const snapshot = usePlayerStore((state) => state.snapshot)
  const progressDurationMs = usePlayerStore((state) => state.progress.duration_ms)
  const next = usePlayerStore((state) => state.next)
  const prev = usePlayerStore((state) => state.prev)
  const cultureEnabled = useBiliCulture((state) => state.enabled)
  const [doc, setDoc] = useState<LyricDoc | null>(null)
  const [related, setRelated] = useState<Track[]>([])
  const [lyricsLoading, setLyricsLoading] = useState(false)
  const [lyricsFailed, setLyricsFailed] = useState<string | null>(null)
  const [lyricsAttempt, setLyricsAttempt] = useState(0)
  const [relatedOpen, setRelatedOpen] = useState(false)
  const [quoteIndex, setQuoteIndex] = useState(0)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const vinylRef = useRef<HTMLDivElement | null>(null)
  const previousFocus = useRef<HTMLElement | null>(null)
  const navigatingAway = useRef(false)
  const track = snapshot?.track ?? null
  const cid = snapshot?.page?.cid
  const trackKey = track?.key
  const local = snapshot?.local ?? false
  const danmaku = useStageDanmaku(open && !local ? trackKey : undefined, snapshot?.page ?? null)
  const exitStage = useCallback(() => setStage(false), [setStage])
  const { requestClose, closeNow } = useStageCoverMorph({
    open,
    track,
    stageRef,
    vinylRef,
    onExit: exitStage,
  })

  useEffect(() => {
    if (!open || !trackKey) return
    let cancelled = false
    setDoc(null)
    setLyricsLoading(true)
    setLyricsFailed(null)
    let timeoutId = 0
    const timeout = new Promise<'timeout'>((resolve) => {
      timeoutId = window.setTimeout(() => resolve('timeout'), 12000)
    })
    void Promise.race([
      ipc.lyricsGet(trackKey).then((d) => ['ok', d] as const),
      timeout.then(() => ['timeout', null] as const),
    ])
      .then(([state, d]) => {
        window.clearTimeout(timeoutId)
        if (cancelled) return
        setLyricsLoading(false)
        if (state === 'timeout') {
          setDoc(null)
          setLyricsFailed('歌词加载超时')
          return
        }
        setDoc(d)
      })
      .catch(() => {
        window.clearTimeout(timeoutId)
        if (!cancelled) {
          setDoc(null)
          setLyricsLoading(false)
          setLyricsFailed('歌词读取失败')
        }
      })
    return () => {
      cancelled = true
      window.clearTimeout(timeoutId)
    }
  }, [open, trackKey, cid, lyricsAttempt])

  // 相关推荐只在舞台打开或切歌时拉，快照字段更新不重复请求。
  useEffect(() => {
    if (!open || !trackKey || local) {
      setRelated([])
      setRelatedOpen(false)
      return
    }
    let cancelled = false
    setRelated([])
    setRelatedOpen(false)
    void ipc
      .related(trackKey)
      .then((list) => {
        if (!cancelled) setRelated(list.slice(0, 8))
      })
      .catch(() => {
        if (!cancelled) setRelated([])
      })
    return () => {
      cancelled = true
    }
  }, [open, trackKey, local])

  // 舞台打开时若曲目被清空，及时同步关闭 stage 状态，避免挡住全局快捷键。
  useEffect(() => {
    if (open && !track) setStage(false)
  }, [open, track, setStage])

  useEffect(() => {
    if (!open) return
    navigatingAway.current = false
    previousFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const frame = requestAnimationFrame(() => {
      stageRef.current?.querySelector<HTMLButtonElement>('button[aria-label="退出舞台"]')?.focus()
    })
    const onKey = (event: KeyboardEvent): void => {
      if (event.defaultPrevented || isImeComposing(event) || (event.key !== 'Escape' && event.key !== 'Tab')) return
      const stage = stageRef.current
      if (!stage) return
      if (event.key === 'Escape') {
        if (!isTopOverlay(stage)) return
        event.preventDefault()
        requestClose()
        return
      }
      // 舞台内弹出的浮层（倍速、声音设置、睡眠定时、弹幕设置）挂在 document.body 上，
      // 焦点落在浮层里时先把它困在浮层内，防止 Tab 穿回舞台或背后的页面。
      const activeEl = document.activeElement
      const floatingPanel =
        activeEl instanceof HTMLElement ? activeEl.closest<HTMLElement>('.floating-panel[role="dialog"]') : null
      if (floatingPanel && !stage.contains(floatingPanel) && isTopOverlay(floatingPanel)) {
        const focusable = queryFocusable(floatingPanel)
        const first = focusable[0]
        const last = focusable.at(-1)
        if (!first || !last) {
          event.preventDefault()
          floatingPanel.focus()
          return
        }
        if (event.shiftKey && (activeEl === first || activeEl === floatingPanel)) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && activeEl === last) {
          event.preventDefault()
          first.focus()
        }
        return
      }
      if (!isTopOverlay(stage)) return
      const focusable = queryFocusable(stage)
      if (focusable.length === 0) {
        event.preventDefault()
        stage.focus()
        return
      }
      const first = focusable[0]!
      const last = focusable[focusable.length - 1]!
      const inside = activeEl instanceof Node && stage.contains(activeEl)
      if (!inside) {
        event.preventDefault()
        ;(event.shiftKey ? last : first).focus()
        return
      }
      if (event.shiftKey && (activeEl === first || activeEl === stage)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && activeEl === last) {
        event.preventDefault()
        first.focus()
      }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('keydown', onKey)
      if (navigatingAway.current) {
        navigatingAway.current = false
        return
      }
      // macOS WKWebView 鼠标点击不会把焦点移到「打开播放舞台」，
      // 退出舞台时优先还给舞台入口按钮，避免跳回背后卡片的「观看」。
      const stageButton = document.querySelector<HTMLButtonElement>('button[aria-label="打开播放舞台"]')
      const restore = [stageButton, previousFocus.current].find(
        (element): element is HTMLElement =>
          element instanceof HTMLElement &&
          element !== document.body &&
          element.isConnected &&
          element.getClientRects().length > 0 &&
          getComputedStyle(element).visibility !== 'hidden',
      )
      ;(restore ?? document.getElementById('main-content'))?.focus()
    }
  }, [open, requestClose])

  useEffect(() => {
    if (!open || !trackKey || local || related.length === 0) setRelatedOpen(false)
  }, [open, trackKey, local, related.length])

  // 必须在提前 return 之前调用：放在之后会让两次渲染的 hook 数量不一致，
  // React 会直接抛「Rendered more hooks than during the previous render」。
  const swipe = useSwipe({
    onLeft: () => void next(),
    onRight: () => void prev(),
  })

  const lineTimes = useMemo(() => open && doc?.synced ? doc.lines.map(line => line.at_ms) : EMPTY_TIMES, [doc, open])
  const activeLine = useSmoothIndex(lineTimes, snapshot?.phase === 'playing' ? null : snapshot?.position_ms ?? 0)
  const stageDurationMs = progressDurationMs || snapshot?.duration_ms || snapshot?.page?.duration_ms || 0
  const stagePeaks = useMemo(
    () => (open && !local && cultureEnabled && stageDurationMs > 0
      ? detectHighEnergyPeaks(danmaku, 0, stageDurationMs)
      : []),
    [open, local, cultureEnabled, danmaku, stageDurationMs],
  )

  useEffect(() => {
    setQuoteIndex(0)
  }, [trackKey, cid])

  if (!open || !track) return null

  const subtitle = playbackSubtitle(track, snapshot?.page)
  const lines = doc?.lines ?? []
  // 用平滑索引：只在「换行」时重渲染，而不是每秒 5 次
  const active = activeLine
  const safeQuoteIndex = stagePeaks.length > 0 ? quoteIndex % stagePeaks.length : 0
  const activePeak = stagePeaks[safeQuoteIndex] ?? null

  return (
    <div
      ref={stageRef}
      {...swipe}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      aria-label="听歌舞台"
      className="stage fixed inset-0 z-40 flex flex-col items-center justify-center overflow-hidden outline-none focus-visible:outline-none"
      style={{ background: 'var(--ga0)' }}
    >
      {/* 背景：同一张封面铺满并重度模糊，画面颜色全部来自这张图 */}
      {track.cover ? (
        <img
          src={thumbWide(track.cover, 640) ?? track.cover}
          alt=""
          aria-hidden
          referrerPolicy="no-referrer"
          className="pointer-events-none absolute inset-0 h-full w-full scale-125 object-cover opacity-45 blur-[80px] saturate-150"
        />
      ) : null}
      <div className="pointer-events-none absolute inset-0 bg-[linear-gradient(180deg,color-mix(in_srgb,var(--color-ink)_62%,transparent),color-mix(in_srgb,var(--panel)_82%,transparent)_58%,color-mix(in_srgb,var(--panel)_94%,transparent))]" />
      <div className={`absolute right-4 top-2 z-20 flex h-8 items-center gap-3 ${isMacOS && isTauri ? 'left-24' : 'left-4'}`}>
        <button
          type="button"
          onClick={requestClose}
          aria-label="退出舞台"
          className="t press flex h-8 shrink-0 items-center gap-1 rounded-full bg-[var(--panel)]/85 pl-2 pr-3.5 text-[13px] text-[var(--text-2)] shadow-[var(--shadow-panel)] backdrop-blur hover:text-[var(--text-1)]"
        >
          <Icon name="chevronLeft" size={16} />
          退出
        </button>
        {!local && (
          <>
            <div className="relative min-w-0 flex-1 overflow-hidden self-stretch">
              <DanmakuLayer items={danmaku} />
            </div>
            <DanmakuPanel
              items={danmaku}
              onSeek={(at) => void usePlayerStore.getState().seek(at)}
            />
          </>
        )}
      </div>

      <div className="stage-content relative z-10 flex min-h-0 w-full max-w-[1180px] flex-1 flex-col px-4 pb-4 pt-16 md:px-8">
        <div className="grid min-h-0 flex-1 content-start items-start gap-5 lg:content-center lg:grid-cols-[minmax(300px,0.9fr)_minmax(0,1.1fr)] lg:items-center lg:gap-10">
          <div className="flex min-h-0 flex-col items-center justify-center">
            <div className="stage-disc" data-playing={snapshot?.phase === 'playing'}>
              <div
                ref={vinylRef}
                data-stage-cover={track.key}
                className="stage-vinyl flex h-[116px] w-[116px] items-center justify-center rounded-full sm:h-[168px] sm:w-[168px] lg:h-[236px] lg:w-[236px]"
              >
                <Cover
                  cover={track.cover}
                  title={track.title}
                  className="h-[38%] w-[38%] rounded-full border border-white/20 shadow-[0_2px_12px_rgba(0,0,0,0.5)] ui-audit-ok"
                />
                <span aria-hidden className="stage-spindle" />
              </div>
              <span aria-hidden className="stage-tonearm" data-playing={snapshot?.phase === 'playing'} />
            </div>

            <h2
              className="mt-4 line-clamp-2 max-w-full text-center text-[19px] font-semibold leading-[1.35] text-[var(--text-1)] lg:text-[23px]"
              title={track.title}
            >
              {track.title}
            </h2>
            <p className="mt-1 max-w-full truncate text-[14px] text-[var(--text-2)]" title={subtitle}>
              {subtitle}
            </p>

            {local ? null : (
              <>
                <div className="mt-3 flex items-center justify-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      navigatingAway.current = true
                      closeNow()
                      navigate({
                        kind: 'watch',
                        track,
                        page: snapshot?.page?.no ?? 1,
                        atMs: snapshot?.phase === 'ended' ? 0 : Math.round(readPlayhead()),
                        audioPaused: snapshot?.phase === 'paused' || snapshot?.phase === 'stopped',
                      }, undefined, 'player-stage')
                    }}
                    className="t press inline-flex h-8 items-center gap-1.5 rounded-full border border-[var(--line)] bg-[var(--panel)]/85 px-3 text-[13px] text-[var(--text-1)] hover:text-[var(--accent-strong)]"
                  >
                    <Icon name="play" size={15} />
                    看视频
                  </button>
                  {related.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setRelatedOpen((current) => !current)}
                      aria-expanded={relatedOpen}
                      className="t press h-8 rounded-full border border-[var(--line)] bg-[var(--panel)]/70 px-3 text-[13px] text-[var(--text-2)] hover:text-[var(--accent-strong)]"
                    >
                      相关推荐
                    </button>
                  )}
                </div>
                {activePeak ? (
                  <div
                    data-stage-high-energy
                    className="stage-quote-chip stage-extra mt-2.5 flex max-w-full items-center gap-1 rounded-full py-0.5 pl-2.5 pr-1 text-[12px] backdrop-blur"
                  >
                    <button
                      type="button"
                      onClick={() => void usePlayerStore.getState().seek(activePeak.atMs)}
                      title={`空降 ${formatTime(activePeak.atMs)}：${activePeak.sample}`}
                      className="t flex min-w-0 items-center gap-1.5 rounded-full py-0.5 pr-1.5 text-left"
                    >
                      <span className="stage-quote-badge shrink-0 font-medium">{activePeak.label}</span>
                      {activePeak.sample !== activePeak.label ? (
                        <span className="max-w-[168px] truncate text-[var(--text-1)] sm:max-w-[216px]">
                          「{activePeak.sample}」
                        </span>
                      ) : null}
                      <span className="stage-quote-jump num shrink-0 whitespace-nowrap font-medium">
                        空降 {formatTime(activePeak.atMs)}
                      </span>
                    </button>
                    {stagePeaks.length > 1 ? (
                      <button
                        type="button"
                        aria-label="切换下一条高能弹幕"
                        title="切换下一条高能弹幕"
                        onClick={() => setQuoteIndex((current) => (current + 1) % stagePeaks.length)}
                        className="t press num inline-flex h-6 shrink-0 items-center gap-0.5 rounded-full border-l border-[var(--color-hairline)] pl-2 pr-1.5 text-[11.5px] text-[var(--text-2)] hover:bg-[var(--panel-hover)] hover:text-[var(--text-1)]"
                      >
                        <span>{safeQuoteIndex + 1}/{stagePeaks.length}</span>
                        <Icon name="chevronRight" size={11} />
                      </button>
                    ) : null}
                  </div>
                ) : null}
                <div className="stage-extra mt-3 hidden w-full max-w-[360px] justify-center lg:flex">
                  <DanmakuComposer trackKey={track.key} page={snapshot?.page ?? null} />
                </div>
                <div className="stage-extra hidden w-full lg:block">
                  <VideoInfo trackKey={track.key} />
                </div>
              </>
            )}
          </div>

          <div className="stage-lyrics-pane h-[min(30vh,320px)] min-h-[170px] w-full lg:h-[min(58vh,520px)]">
            <div className={relatedOpen ? 'hidden h-full' : 'h-full'}>
              <StageLyrics
                lines={lines}
                danmaku={danmaku}
                synced={Boolean(doc?.synced)}
                active={active}
                loading={lyricsLoading}
                failed={lyricsFailed}
                source={doc?.source ?? ''}
                trackKey={`${track.key}:${cid ?? 0}`}
                onSeek={(at) => void usePlayerStore.getState().seek(at)}
                onRetry={() => setLyricsAttempt((current) => current + 1)}
              />
            </div>
            {relatedOpen ? (
              <div data-stage-related className="flex h-full min-h-0 flex-col">
                <div className="mb-2 flex h-8 shrink-0 items-center px-2 text-[12px] text-[var(--text-3)]">相关推荐</div>
                <div className="no-scrollbar flex min-h-0 flex-1 gap-3 overflow-x-auto pb-1">
                  {related.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      data-focus-id={`stage:${item.key}`}
                      onClick={() => {
                        navigatingAway.current = true
                        closeNow()
                        navigate({ kind: 'watch', track: item }, undefined, `stage:${item.key}`)
                      }}
                      title={item.title}
                      className="group w-[128px] shrink-0 self-start text-left"
                    >
                      <span className="relative block overflow-hidden rounded-[4px]" style={{ aspectRatio: '16 / 10' }}>
                        <Cover cover={item.cover} title={item.title} className="h-full w-full" />
                      </span>
                      <span className="mt-1 line-clamp-2 text-[12px] leading-4 text-[var(--text-2)] group-hover:text-[var(--accent-strong)]">
                        {item.title}
                      </span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </div>

        <div className="mt-3 flex shrink-0 items-center justify-center gap-1 sm:gap-3">
          <Transport stage />
          <span className="inline-flex items-center gap-1">
            <SpeedButton />
            <span className="hidden items-center gap-1 sm:inline-flex">
              <AudioEffectsButton />
              <SleepTimerButton />
            </span>
          </span>
          <span className="stage-volume ml-0.5 sm:ml-3">
            <VolumeControl compact />
          </span>
        </div>

        <div className="mx-auto mt-2 w-full max-w-[640px] px-2">
          <PlaybackProgress />
        </div>
      </div>

      <div className="pointer-events-none absolute bottom-4 right-5 hidden text-[var(--accent)] lg:block">
        <LevelBars />
      </div>
    </div>
  )
}
