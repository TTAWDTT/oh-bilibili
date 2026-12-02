export function CoverSkeleton({ aspect }: { aspect: 'video' | 'poster' }) {
  return <div aria-hidden className="min-w-0">
    <div className={`rounded-[6px] bg-[var(--ga1)] ${aspect === 'video' ? 'aspect-video' : 'aspect-[3/4]'}`} />
    <div className="mt-2 h-3 w-2/3 rounded-[3px] bg-[var(--ga1)]" />
  </div>
}
