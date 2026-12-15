export function Equalizer({ size = 'md', playing = true }: { size?: 'sm' | 'md'; playing?: boolean }) {
  const widths = size === 'sm' ? 'w-[2px]' : 'w-[2.5px]'
  const heights = size === 'sm' ? ['h-2', 'h-[11px]', 'h-1.5'] : ['h-2.5', 'h-3.5', 'h-2']
  const playState = playing ? 'running' : 'paused'
  return (
    <span className="eq flex items-end gap-[2px]" aria-hidden>
      <span className={`bili-eq ${widths} ${heights[0]} rounded-full bg-[var(--accent)]`} style={{ animationDelay: '0ms', animationPlayState: playState }} />
      <span className={`bili-eq ${widths} ${heights[1]} rounded-full bg-[var(--accent)]`} style={{ animationDelay: '180ms', animationPlayState: playState }} />
      <span className={`bili-eq ${widths} ${heights[2]} rounded-full bg-[var(--accent)]`} style={{ animationDelay: '360ms', animationPlayState: playState }} />
    </span>
  )
}
