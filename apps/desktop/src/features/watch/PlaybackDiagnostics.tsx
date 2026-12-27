import { useEffect, useRef, useState, type RefObject } from 'react'
import { toastDone, toastFailure } from '../../app/notice'
import { copyText } from '../../shared/lib/clipboard'
import { isImeComposing } from '../../shared/lib/ime'
import { isTopOverlay } from '../../shared/ui/dialogStack'
import { Icon } from '../../shared/ui/Icon'

function sample(video: HTMLVideoElement) {
  const quality = video.getVideoPlaybackQuality?.()
  const webkit = video as HTMLVideoElement & { webkitDroppedFrameCount?: number; webkitDecodedFrameCount?: number }
  let buffered = 0
  for (let i = 0; i < video.buffered.length; i++) {
    if (video.buffered.start(i) <= video.currentTime && video.currentTime <= video.buffered.end(i)) {
      buffered = video.buffered.end(i) - video.currentTime
      break
    }
  }
  return {
    width: video.videoWidth, height: video.videoHeight, buffered, rate: video.playbackRate,
    dropped: quality?.droppedVideoFrames ?? webkit.webkitDroppedFrameCount ?? 0,
    frames: quality?.totalVideoFrames ?? webkit.webkitDecodedFrameCount ?? 0,
    offline: !navigator.onLine, decodeError: video.error?.code === MediaError.MEDIA_ERR_DECODE,
  }
}

export function PlaybackDiagnostics({ videoRef, source, quality, open, playing, onOpen, buffering, waitingForAudio, localAudio, loading,
  firstFrameMs, seekMs, recovering, error, canSwitch, lowerQuality, onSwitch, onLower, onReload, onClose }: {
  videoRef: RefObject<HTMLVideoElement | null>
  source: string
  quality: string
  open: boolean
  playing: boolean
  onOpen: () => void
  buffering: boolean
  waitingForAudio: boolean
  localAudio: boolean
  loading: boolean
  firstFrameMs: number | null
  seekMs: number | null
  recovering: string | null
  error: string | null
  canSwitch: boolean
  lowerQuality: string | undefined
  onSwitch: () => void
  onLower: () => void
  onReload: () => void
  onClose: () => void
}) {
  const [stats, setStats] = useState<ReturnType<typeof sample> | null>(null)
  const [dropping, setDropping] = useState(false)
  const panelRef = useRef<HTMLElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    if (!open) return
    const restoreTarget = document.activeElement instanceof HTMLElement ? document.activeElement : null
    let closedByEsc = false
    const frame = requestAnimationFrame(() => {
      panelRef.current?.focus({ preventScroll: true })
    })
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented || isImeComposing(event)) return
      if (!isTopOverlay(panelRef.current)) return
      event.preventDefault()
      event.stopPropagation()
      closedByEsc = true
      onCloseRef.current()
    }
    document.addEventListener('keydown', onKeyDown, true)
    return () => {
      cancelAnimationFrame(frame)
      document.removeEventListener('keydown', onKeyDown, true)
      const panel = panelRef.current
      const active = document.activeElement
      const lostOrInside = !active || active === document.body || (panel !== null && panel.contains(active))
      if ((closedByEsc || lostOrInside) && restoreTarget?.isConnected) {
        restoreTarget.focus({ preventScroll: true })
      }
    }
  }, [open])
  useEffect(() => {
    const video = videoRef.current
    if (!video || !(open || playing || buffering || loading || waitingForAudio)) return
    let previous = sample(video)
    setStats(previous)
    setDropping(false)
    const timer = window.setInterval(() => {
      const next = sample(video)
      const dropped = next.dropped - previous.dropped
      const frames = next.frames - previous.frames
      setDropping(dropped >= 3 && dropped >= frames * 0.1 && next.buffered >= 1)
      if (open || buffering || loading || waitingForAudio) setStats(next)
      previous = next
    }, 1000)
    return () => window.clearInterval(timer)
  }, [videoRef, source, open, playing, buffering, loading, waitingForAudio])

  let reason = '播放就绪'
  if (recovering) reason = recovering
  else if (stats?.decodeError) reason = '当前视频无法解码'
  else if (waitingForAudio && localAudio) reason = '正在读取本地音频'
  else if (stats?.offline && (buffering || loading || waitingForAudio || error)) reason = '网络已断开'
  else if (error) reason = error
  else if (dropping) reason = '画面已缓冲，解码时持续丢帧'
  else if (buffering && stats && stats.buffered < 1) reason = '正在等网络送来画面'
  else if (waitingForAudio) reason = '正在准备网络音轨'
  else if (loading || buffering) reason = '正在准备画面'

  if (!open) {
    if (error || !(buffering || loading || recovering || waitingForAudio || (playing && dropping))) return null
    return (
      <div className={dropping ? 'watch-diag-corner' : 'watch-diag-center'}>
        <button type="button" onClick={onOpen} className="watch-diag-pill">
          {!dropping && <span aria-hidden className="bili-buffer-spin h-4 w-4 shrink-0 rounded-full border-2 border-white/25 border-t-white" />}
          <span>{reason} · 播放诊断</span>
        </button>
      </div>
    )
  }

  const picture = stats ? `${stats.width ? `${stats.width}×${stats.height} · ` : ''}${quality} · ${stats.rate}×` : quality
  const frames = stats ? `已缓冲 ${stats.buffered.toFixed(1)} 秒 · 已丢 ${stats.dropped} 帧` : null
  const timings = [
    firstFrameMs === null ? null : `画面首帧 ${firstFrameMs} ms`,
    seekMs === null ? null : `定位画面 ${seekMs} ms`,
  ].filter(Boolean).join(' · ')
  const copy = (): void => {
    void copyText([reason, picture, frames, timings].filter(Boolean).join('\n')).then((ok) => {
      if (ok) toastDone('已复制播放诊断')
      else toastFailure('复制播放诊断', { class: 'internal', message: '剪贴板不可用' })
    })
  }
  const button = 't rounded border border-white/25 px-2 py-1 text-[11px] hover:bg-white/15 disabled:opacity-40'
  return (
    <section
      ref={panelRef}
      role="dialog"
      tabIndex={-1}
      aria-label="播放诊断"
      data-playback-diagnostics
      className="absolute left-3 top-3 z-30 max-h-[calc(100%-24px)] max-w-[calc(100%-24px)] overflow-auto rounded-md bg-black/85 px-3 py-2 text-[12px] text-white shadow-md"
    >
      <header className="flex items-center justify-between gap-4">
        <strong>播放诊断</strong>
        <button type="button" onClick={onClose} aria-label="关闭播放诊断" title="关闭播放诊断" className="rounded p-1 hover:bg-white/15"><Icon name="close" size={14} /></button>
      </header>
      <p role="status" className="my-1">{reason}</p>
      <div className="num text-[11px] leading-5 text-white/70">
        <div>{picture}</div>
        {frames && <div>{frames}</div>}
        {timings && <div>{timings}</div>}
      </div>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {canSwitch && <button type="button" disabled={!!recovering} className={button} onClick={onSwitch}>换线路</button>}
        {lowerQuality && <button type="button" disabled={!!recovering} className={button} onClick={onLower}>降至 {lowerQuality}</button>}
        <button type="button" disabled={!!recovering} className={button} onClick={onReload}>重新加载</button>
        <button type="button" className={button} onClick={copy}>复制诊断</button>
      </div>
    </section>
  )
}
