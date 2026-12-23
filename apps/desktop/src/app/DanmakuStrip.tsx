import { useIsPlaying, usePlayerStore } from '../features/player/playerStore'
import { useDanmakuSettings } from '../features/player/danmakuSettings'
import { useStageDanmaku } from '../features/player/DanmakuLayer'
import { DanmakuField } from '../features/player/DanmakuField'
import { readPlayhead } from '../shared/lib/playhead'

export function DanmakuStrip() {
  const trackKey = usePlayerStore(({ snapshot }) =>
    snapshot && !snapshot.local && snapshot.phase !== 'idle' ? snapshot.track?.key : undefined,
  )
  const page = usePlayerStore((state) => state.snapshot?.page ?? null)
  const playbackRate = usePlayerStore((state) => state.snapshot?.speed ?? 1)
  const playing = useIsPlaying()
  const { enabled, opacity, size, speed, area, mergeSame } = useDanmakuSettings()
  const items = useStageDanmaku(trackKey, page)

  if (!trackKey || !enabled) return null

  return (
    <div
      className={`pointer-events-none absolute inset-0 z-30 overflow-hidden transition-opacity duration-200 ${playing ? 'opacity-100' : 'opacity-25'}`}
      aria-hidden
      data-danmaku-fullscreen
    >
      <DanmakuField
        key={`${trackKey}:${page?.cid}`}
        items={items}
        position={readPlayhead}
        playing={playing}
        enabled={enabled}
        opacity={opacity}
        size={size}
        speed={speed}
        area={area}
        mergeSame={mergeSame}
        playbackRate={playbackRate}
      />
    </div>
  )
}
