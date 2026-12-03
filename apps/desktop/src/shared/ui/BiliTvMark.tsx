type BiliTvMarkProps = { size?: number; alt?: string; className?: string | undefined }

export function BiliTvMark({ size = 24, alt = '', className }: BiliTvMarkProps) {
  return (
    <span
      role={alt ? 'img' : undefined}
      aria-label={alt || undefined}
      aria-hidden={alt ? undefined : true}
      className={className ? `inline-block ${className}` : 'inline-block'}
      style={{ width: size, height: size, backgroundColor: 'currentColor', mask: 'url(/assets/bili-tv-logo.svg) center / contain no-repeat' }}
    />
  )
}
