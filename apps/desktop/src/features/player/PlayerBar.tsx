import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { AnchoredPanel, buttonAnchor, type Anchor } from '../../shared/ui/AnchoredPanel'
import { useAppStore } from '../../app/appStore'
import { AddToPlaylistModal } from '../library/AddToPlaylist'
import type { RailTab } from '../../app/appStore'
import { Cover } from '../../shared/ui/Cover'
import { Icon } from '../../shared/ui/Icon'
import { ReactionButtons } from '../../shared/ui/ReactionButtons'
import type { Track } from '../../shared/lib/contract'
import { PlaybackProgress } from './PlaybackProgress'
import { PLAYBACK_SPEEDS, playbackSubtitle, useIsListening, useHasSession, usePlayerStore } from './playerStore'
import { rememberStageOrigin } from './stageCoverMorph'
import { readPlayhead } from '../../shared/lib/playhead'
import { Transport } from './Transport'
import { VolumeControl } from './VolumeControl'
import { AudioEffectsButton } from './AudioEffectsButton'
import { SleepTimerButton } from './sleepTimer'

function RailToggle({
  tab,
  active,
  count = 0,
  enabled,
}: {
  tab: RailTab
  active: boolean
  count?: number
  enabled: boolean
}) {
  const toggleRail = useAppStore((state) => state.toggleRail)
  const label = tab === 'lyrics' ? '歌词栏' : '播放队列'
  return (
    <button
      type="button"
      aria-label={label}
      title={enabled ? label : '播放一首歌后可查看'}
      aria-pressed={active}
      disabled={!enabled}
      onClick={() => toggleRail(tab)}
      className={[
        't press relative flex h-8 items-center gap-1 rounded-[4px] px-2',
        enabled
          ? active
            ? 'text-[var(--accent)]'
            : 'text-[var(--text-2)] hover:text-[var(--text-1)]'
          : 'cursor-default text-[var(--text-2)]',
      ].join(' ')}
    >
      <Icon name={tab === 'lyrics' ? 'lyrics' : 'queue'} size={16} />
      {tab === 'queue' && count > 0 ? <span className="num text-[12px]">{count}</span> : null}
    </button>
  )
}

function TrackInfo({ track, quality }: { track: Track | null; quality: number | null }) {
  const titleBox = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const box = titleBox.current
    const text = box?.firstElementChild
    if (!box || !text) return
    const measure = () => {
      const distance = Math.max(0, text.scrollWidth - box.clientWidth)
      box.toggleAttribute('data-overflow', distance > 1)
      box.style.setProperty('--title-travel', `-${distance}px`)
      box.style.setProperty('--title-duration', `${Math.max(2, distance / 42)}s`)
    }
    const resize = new ResizeObserver(measure)
    resize.observe(box)
    resize.observe(text)
    return () => resize.disconnect()
  }, [track?.title])
  const page = usePlayerStore((state) => state.snapshot?.page)
  const setStage = useAppStore((state) => state.setStage)
  const focusSearch = useAppStore((state) => state.focusSearch)
  const playing = usePlayerStore((state) => state.snapshot?.phase === 'playing')

  if (!track) {
    return (
      <button
        type="button"
        onClick={() => focusSearch()}
        className="t group flex h-10 items-center gap-2 px-1 text-left"
      >
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[4px] border border-hairline text-[var(--text-2)]">
          <Icon name="music" size={20} />
        </span>
        <span className="min-w-0 truncate text-[13px] text-[var(--text-2)] group-hover:text-[var(--text-1)]">
          去搜索里挑一首 →
        </span>
      </button>
    )
  }

  const subtitle = playbackSubtitle(track, page)
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2">
      <button
        type="button"
        data-stage-origin={track.key}
        data-focus-id="player-stage"
        onClick={(event) => {
          event.currentTarget.focus({ preventScroll: true })
          rememberStageOrigin(event.currentTarget, track)
          setStage(true)
        }}
        aria-label="打开播放舞台"
        className="bili-press relative shrink-0 overflow-hidden rounded-[4px] border border-[var(--line)]"
      >
        <Cover
          cover={track.cover}
          title={track.title}
          className="h-10 w-10"
        />
        {playing ? (
          <span className="bili-playing-bars absolute bottom-0 left-0 right-0 flex items-end justify-center gap-[2px] bg-black/35 pb-[3px] pt-[6px]">
            <i /><i /><i />
          </span>
        ) : null}
      </button>
      <div className="min-w-0 flex-1">
        <div ref={titleBox} className="bili-marquee truncate text-[14px] font-medium leading-tight text-[var(--text-1)]" title={track.title}>
          <span>{track.title}</span>
        </div>
        <div className="mt-1 hidden items-center gap-2 md:flex">
          <span className="truncate text-[14px] text-[var(--text-2)]" title={subtitle}>
            {subtitle}
          </span>
          {quality ? (
            <span className="num shrink-0 rounded-[3px] border border-[var(--line)] px-2 py-0 font-mono text-[12px] text-[var(--text-2)]">
              {quality}K
            </span>
          ) : null}
        </div>
      </div>
    </div>
  )
}

export function SpeedButton() {
  const [anchor, setAnchor] = useState<Anchor | null>(null)
  const speed = usePlayerStore((state) => state.snapshot?.speed ?? 1)
  const setSpeed = usePlayerStore((state) => state.setSpeed)
  const playable = usePlayerStore((state) => state.snapshot?.track != null)
  return (
    <>
      <button
        type="button"
        onClick={(event) => setAnchor(anchor ? null : buttonAnchor(event.currentTarget, 116))}
        aria-expanded={!!anchor}
        aria-haspopup="dialog"
        disabled={!playable}
        aria-label={`播放倍速 ${speed}x`}
        title="播放倍速"
        className={[
          'num t press flex h-8 shrink-0 items-center rounded-[4px] px-1.5 font-mono text-[12px]',
          playable ? 'text-[var(--text-2)] hover:text-[var(--accent)]' : 'cursor-default text-[var(--text-3)]',
          speed !== 1 ? 'text-[var(--accent)]' : '',
        ].join(' ')}
      >
        {speed}x
      </button>
      {createPortal(
        <AnchoredPanel anchor={anchor} onClose={() => setAnchor(null)} label="播放倍速" width={116}>
          {PLAYBACK_SPEEDS.map((rate) => (
            <button key={rate} type="button" aria-pressed={rate === speed}
              className="num flex w-full items-center justify-between px-3 py-1.5 text-[13px] hover:bg-[var(--hover)] aria-pressed:text-[var(--accent)]"
              onClick={() => {
                void setSpeed(rate)
                setAnchor(null)
                anchor?.trigger?.focus({ preventScroll: true })
              }}>
              {rate}x {rate === speed && <Icon name="check" size={14} />}
            </button>
          ))}
        </AnchoredPanel>,
        document.body,
      )}
    </>
  )
}

export function PlayerBar() {
  const snapshot = usePlayerStore((state) => state.snapshot)
  // 播放条只在「真的在听」时出现：听模式，且这次会话活着。
  // 之前判据是「快照里有曲目」，而队列会在启动时恢复，于是刷视频时
  // 底部一直挂着一条无声的音频，看着像坏了。
  const listening = useIsListening()
  const hasSession = useHasSession()
  const rail = useAppStore((state) => state.rail)
  const navigate = useAppStore((state) => state.navigate)
  const [adding, setAdding] = useState(false)
  const queued = usePlayerStore((state) => state.queue?.items.length ?? 0)
  const clearUndo = usePlayerStore((state) => state.clearUndo)
  const track = snapshot?.track ?? null
  const canWatch = Boolean(track && !snapshot?.local && /^BV[0-9A-Za-z]+$/.test(track.key))
  // 提前 return 必须放在所有 hook 之后：从「隐藏」切到「显示」时，
  // 少调用的 hook 会让 React 抛 #310，整页白屏。看视频起播正好会触发这个切换。
  if (!listening || (!hasSession && clearUndo === null)) return null

  return (
    // 三等分列宽让控制区真正落在窗口中线，两侧对称才不会显得偏。
    /* 只裁横向：进度条的悬停时间标签要能露到播放条上方，不能被整条裁掉。 */
    <section className="listening-bar relative z-20 flex h-[64px] shrink-0 items-center gap-1.5 overflow-x-clip border-t border-hairline bg-[var(--panel)] px-3 md:grid md:grid-cols-[minmax(0,1fr)_minmax(220px,1fr)_minmax(0,1fr)] md:gap-3">
      <AddToPlaylistModal track={track} open={adding} onClose={() => setAdding(false)} />
      <TrackInfo track={track} quality={snapshot?.quality_kbps ?? null} />

      <div className="listening-transport flex min-w-0 flex-col items-center gap-0">
        <Transport />
        <div className="hidden w-full md:block">
          <PlaybackProgress />
        </div>
      </div>

      <div className="listening-tools flex min-w-0 shrink-0 items-center justify-end gap-0.5 md:gap-1.5">
        {track ? <ReactionButtons track={track} size={15} className="hidden 2xl:flex" /> : null}
        {canWatch && track ? (
          <button
            type="button"
            aria-label="看视频"
            title="看视频"
            onClick={() => navigate({
              kind: 'watch',
              track,
              page: snapshot?.page?.no ?? 1,
              atMs: snapshot?.phase === 'ended' ? 0 : Math.round(readPlayhead()),
              audioPaused: snapshot?.phase === 'paused' || snapshot?.phase === 'stopped',
            })}
            className="t press hidden h-8 w-8 shrink-0 items-center justify-center gap-1 rounded-[4px] border border-[var(--line)] text-[12px] text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)] lg:inline-flex xl:w-auto xl:px-2"
          >
            <Icon name="play" size={12} />
            <span className="hidden xl:inline">看视频</span>
          </button>
        ) : null}
        <span className="hidden items-center gap-2 md:flex">
          <SpeedButton />
        </span>
        <span className="media-bar-volume"><VolumeControl compact effectsBelow="lg" /></span>
        <span className="hidden h-5 w-px bg-[var(--line)] lg:block" />
        <button
          type="button"
          aria-label="加入歌单"
          title={track ? '加入歌单' : '播放一首歌后可加入歌单'}
          disabled={!track}
          onClick={() => setAdding(true)}
          className={[
            't press hidden h-8 w-8 items-center justify-center rounded-[4px] lg:flex',
            track ? 'text-[var(--text-2)] hover:text-[var(--accent)]' : 'cursor-default text-[var(--text-2)]',
          ].join(' ')}
        >
          <Icon name="plus" size={16} />
        </button>
        <span className="hidden md:block">
          <RailToggle tab="lyrics" active={rail === 'lyrics'} enabled={track !== null} />
        </span>
        <span className="hidden lg:inline-flex"><AudioEffectsButton /></span>
        <SleepTimerButton />
        <RailToggle tab="queue" active={rail === 'queue'} count={queued} enabled={queued > 0 || clearUndo !== null} />
      </div>
    </section>
  )
}

