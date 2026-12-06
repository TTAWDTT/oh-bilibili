/** shaka-player 的全局对象。只声明用到的那几个方法，避免引入完整类型包。 */
export type ShakaVariant = { height: number; bandwidth: number | null; active?: boolean }

export type ShakaPlayer = {
  load: (url: string, startTime?: number) => Promise<void>
  destroy: () => Promise<void>
  getVariantTracks: () => ShakaVariant[]
  selectVariantTrack: (track: ShakaVariant, clearBuffer: boolean) => void
  addEventListener: (type: string, handler: (event: { detail?: unknown; buffering?: boolean }) => void) => void
  configure?: (config: Record<string, unknown>) => void
}

export type ShakaGlobal = {
  Player: new (video: HTMLVideoElement) => ShakaPlayer
  polyfill?: { installAll?: () => void }
}

export type PlaybackError = { data?: unknown[]; code?: number; handled?: boolean }

export function isExpiredMedia(detail: PlaybackError | null): boolean {
  const status = detail?.code === 1001 ? detail.data?.[1] : null
  return status === 403 || status === 404
}

export function describePlaybackError(detail: PlaybackError | null): string {
  if (isExpiredMedia(detail)) return '画面地址已失效。'
  if (detail?.code === 1001 || detail?.code === 1002) return '连不上 B 站的视频服务器，检查一下网络。'
  if (detail?.code === 1006) return '视频请求处理失败（1006），请重试。'
  if (detail?.code === 4032) return '这条视频的编码本机不支持。'
  return typeof detail?.code === 'number'
    ? `这条视频没播起来（${detail.code}），换一条或稍后再试。`
    : '这条视频没播起来，换一条或稍后再试。'
}
