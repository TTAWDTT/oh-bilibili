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

/** 本地打包，不走 CDN：符合 CSP script-src 'self'，桌面端可离线播放。 */
const SHAKA_SCRIPT_SRC = '/vendor/shaka-player.compiled.js'

let shakaLoadPromise: Promise<ShakaGlobal> | null = null

function getShakaGlobal(): ShakaGlobal | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as { shaka?: ShakaGlobal }).shaka
}

/** 按需加载 shaka-player：并发调用共享同一个 script 请求，失败后清缓存以便重试。 */
export function ensureShakaLoaded(): Promise<ShakaGlobal> {
  const existing = getShakaGlobal()
  if (existing?.Player) return Promise.resolve(existing)
  if (shakaLoadPromise) return shakaLoadPromise
  if (typeof document === 'undefined') {
    return Promise.reject(new Error('无法加载播放器（缺少 document）'))
  }

  const promise = new Promise<ShakaGlobal>((resolve, reject) => {
    try {
      const script = document.createElement('script')
      script.src = SHAKA_SCRIPT_SRC
      script.async = true

      const cleanup = (): void => {
        script.removeEventListener('load', onLoad)
        script.removeEventListener('error', onError)
      }
      const fail = (message: string): void => {
        cleanup()
        if (shakaLoadPromise === promise) shakaLoadPromise = null
        script.remove()
        reject(new Error(message))
      }
      const onLoad = (): void => {
        const loaded = getShakaGlobal()
        if (!loaded?.Player) {
          fail('播放器没加载（缺少 shaka-player）')
          return
        }
        cleanup()
        if (shakaLoadPromise === promise) shakaLoadPromise = null
        resolve(loaded)
      }
      const onError = (): void => {
        fail('播放器脚本加载失败（shaka-player）')
      }

      script.addEventListener('load', onLoad)
      script.addEventListener('error', onError)
      ;(document.head ?? document.documentElement).appendChild(script)
    } catch (error) {
      if (shakaLoadPromise === promise) shakaLoadPromise = null
      reject(error)
    }
  })

  shakaLoadPromise = promise
  return promise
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
