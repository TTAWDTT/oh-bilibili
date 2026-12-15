export function Equalizer({ size = 'md', playing = true }: { size?: 'sm' | 'md'; playing?: boolean }) {
  const bar = size === 'sm' ? 'h-2 w-[2px]' : 'h-3 w-[2.5px]'
  const playState = playing ? 'running' : 'paused'
  return (
    <span className="eq flex items-end gap-[2px]" aria-hidden>
      <span className={`bili-eq ${bar} rounded-full bg-[var(--accent)]`} style={{ animationDelay: '0ms', animationPlayState: playState }} />
      <span className={`bili-eq ${bar} rounded-full bg-[var(--accent)]`} style={{ animationDelay: '180ms', animationPlayState: playState }} />
      <span className={`bili-eq ${bar} rounded-full bg-[var(--accent)]`} style={{ animationDelay: '360ms', animationPlayState: playState }} />
    </span>
  )
}
