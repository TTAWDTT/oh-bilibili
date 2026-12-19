import { useEffect, useEffectEvent, type RefObject } from 'react'
import { clamp } from '../../shared/lib/format'
import { doubleClickIntervalMs } from '../../shared/lib/ipc'
import { usePlayerStore } from '../player/playerStore'
import { setWatchSeekKeyHandler } from './watchActions'

export function useWatchGestures(
  videoRef: RefObject<HTMLVideoElement | null>, pageKey: string,
  onPlay: () => void, onCinema: () => void, onSeek: (delta: number) => void,
  shouldSuppressPointer?: (event: PointerEvent) => boolean,
) {
  const play = useEffectEvent(onPlay)
  const cinema = useEffectEvent(onCinema)
  const seek = useEffectEvent(onSeek)
  const suppressPointer = useEffectEvent((event: PointerEvent) => shouldSuppressPointer?.(event) ?? false)

  useEffect(() => {
    const video = videoRef.current
    if (!video) return
    let clickTimer: number | undefined
    let clickInterval = 500
    void doubleClickIntervalMs().then(interval => { clickInterval = interval }).catch(() => {})
    let holdTimer: number | undefined
    let source: 'pointer' | 'key' | null = null
    let held = false
    let skipClick = false

    const start = (input: 'pointer' | 'key') => {
      if (source) return
      source = input
      holdTimer = window.setTimeout(() => {
        held = true
        if (input === 'pointer') skipClick = true
        void usePlayerStore.getState().holdSpeed(true)
      }, 350)
    }
    const release = () => {
      clearTimeout(holdTimer)
      if (held) void usePlayerStore.getState().holdSpeed(false)
      source = null
      held = false
    }
    const cancel = () => {
      clearTimeout(clickTimer)
      release()
    }
    const down = (event: PointerEvent) => {
      if (!event.isPrimary || event.button !== 0) return
      clearTimeout(clickTimer)
      if (suppressPointer(event)) {
        skipClick = true
        return
      }
      skipClick = false
      start('pointer')
    }
    const up = () => { if (source === 'pointer') release() }
    const click = (event: MouseEvent) => {
      if (skipClick || event.detail > 1) return
      if (event.detail === 0) play()
      else clickTimer = window.setTimeout(play, clickInterval)
    }
    const doubleClick = () => {
      clearTimeout(clickTimer)
      if (!skipClick) cinema()
    }
    const keyUp = (event: KeyboardEvent) => {
      if (event.code !== 'ArrowRight' || source !== 'key') return
      if (!held) seek(5000)
      release()
    }
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return
      const player = usePlayerStore.getState()
      if (!player.snapshot?.track) return
      event.preventDefault()
      const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 100 : 1)
      const volume = clamp(player.snapshot.volume - clamp(pixels / 100, -1, 1) * 0.05, 0, 1)
      void player.setVolume(volume)
    }
    setWatchSeekKeyHandler((delta, hold) => {
      if (hold) start('key')
      else seek(delta)
    })
    video.addEventListener('pointerdown', down)
    video.addEventListener('pointerup', up)
    video.addEventListener('pointerleave', up)
    video.addEventListener('pointercancel', up)
    video.addEventListener('click', click)
    video.addEventListener('dblclick', doubleClick)
    video.addEventListener('wheel', wheel, { passive: false })
    window.addEventListener('keyup', keyUp)
    window.addEventListener('blur', cancel)
    return () => {
      cancel()
      setWatchSeekKeyHandler(null)
      video.removeEventListener('pointerdown', down)
      video.removeEventListener('pointerup', up)
      video.removeEventListener('pointerleave', up)
      video.removeEventListener('pointercancel', up)
      video.removeEventListener('click', click)
      video.removeEventListener('dblclick', doubleClick)
      video.removeEventListener('wheel', wheel)
      window.removeEventListener('keyup', keyUp)
      window.removeEventListener('blur', cancel)
    }
  }, [videoRef, pageKey])
}
