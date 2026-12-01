import { create } from 'zustand'

export const preloadOptions = { wifi: '仅 Wi-Fi', always: '所有网络', off: '关闭' } as const
export type PreloadPolicy = keyof typeof preloadOptions
const key = 'bilimusic.nextPagePreload'

export function isPreloadPolicy(value: string | null): value is PreloadPolicy {
  return value !== null && Object.hasOwn(preloadOptions, value)
}

function readPolicy(): PreloadPolicy {
  try {
    const saved = localStorage.getItem(key)
    if (isPreloadPolicy(saved)) return saved
  } catch {}
  return 'wifi'
}

export const usePreloadSettings = create<{ policy: PreloadPolicy; setPolicy: (p: PreloadPolicy) => void }>((set) => ({
  policy: readPolicy(),
  setPolicy: (policy) => {
    set({ policy })
    try { localStorage.setItem(key, policy) } catch {}
  },
}))

export function atPageEnd(position: number, duration: number): boolean {
  return duration > 0 && duration - position <= Math.min(30_000, duration / 3)
}
