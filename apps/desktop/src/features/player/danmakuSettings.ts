import { create } from 'zustand'
import { readMigratedStorage } from '../../shared/lib/storage.ts'

export type DanmakuBlockType = 'roll' | 'top' | 'bottom'

/**
 * 弹幕设置。B 站播放器的设置面板也有这几项：开关、透明度、字号、速度、
 * 显示区域，以及屏蔽词/屏蔽类型。存 localStorage，重开还记着上次的选择。
 */
type DanmakuSettings = {
  enabled: boolean
  opacity: number
  size: number
  speed: number
  /** 弹幕可出现的画面高度比例：1/4、1/2、全屏。 */
  area: number
  /** 正文包含任一词就丢掉这条弹幕。存小写，比较时统一 lower-case。 */
  blockWords: string[]
  /** 整个类型都不放：滚动 / 顶部 / 底部。 */
  blockTypes: DanmakuBlockType[]
  /** 发弹幕时上次选的颜色；跨视频沿用。 */
  sendColor: number
  /** 同一时段完全相同的滚动弹幕合成一条并计数；关掉恢复逐条。 */
  mergeSame: boolean
  preferDanmaku: boolean
  setEnabled: (v: boolean) => void
  patch: (part: Partial<Pick<DanmakuSettings, 'opacity' | 'size' | 'speed' | 'area' | 'preferDanmaku'>>) => void
  setBlockWords: (words: string[]) => void
  toggleBlockType: (type: DanmakuBlockType) => void
  setSendColor: (color: number) => void
  setMergeSame: (on: boolean) => void
}

type Stored = Pick<
  DanmakuSettings,
  | 'enabled'
  | 'opacity'
  | 'size'
  | 'speed'
  | 'area'
  | 'blockWords'
  | 'blockTypes'
  | 'sendColor'
  | 'mergeSame'
  | 'preferDanmaku'
>

const DEFAULT_AREA = 0.25
const KEY = 'oh-bilibili:danmaku'
const LEGACY_KEY = 'bilimusic.danmaku'

function finiteInRange(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

function load(): Stored {
  try {
    const raw = readMigratedStorage(KEY, LEGACY_KEY)
    if (raw) {
      const parsed: unknown = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        const v = parsed as Partial<DanmakuSettings>
        return {
          enabled: typeof v.enabled === 'boolean' ? v.enabled : true,
          opacity: finiteInRange(v.opacity, 0.2, 1, 0.9),
          size: finiteInRange(v.size, 11, 22, 13),
          speed: finiteInRange(v.speed, 0.5, 2.5, 1),
          area: v.area === 0.5 || v.area === 1 ? v.area : DEFAULT_AREA,
          blockWords: Array.isArray(v.blockWords)
            ? v.blockWords.filter((w): w is string => typeof w === 'string' && w.trim().length > 0)
            : [],
          blockTypes: Array.isArray(v.blockTypes)
            ? v.blockTypes.filter(
                (t): t is DanmakuBlockType => t === 'roll' || t === 'top' || t === 'bottom',
              )
            : [],
          sendColor:
            typeof v.sendColor === 'number' && v.sendColor >= 0 && v.sendColor <= 0xffffff
              ? v.sendColor
              : 0xffffff,
          mergeSame: v.mergeSame === true,
          preferDanmaku: v.preferDanmaku === true,
        }
      }
    }
  } catch {
    // 读不到就用默认值，不值得为它中断播放
  }
  return {
    enabled: true,
    opacity: 0.9,
    size: 13,
    speed: 1,
    area: DEFAULT_AREA,
    blockWords: [],
    blockTypes: [],
    sendColor: 0xffffff,
    mergeSame: false,
    preferDanmaku: false,
  }
}

function save(state: Stored): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(state))
  } catch {
    // 隐私模式下写不进去，忽略
  }
}

function snapshot(state: DanmakuSettings): Stored {
  return {
    enabled: state.enabled,
    opacity: state.opacity,
    size: state.size,
    speed: state.speed,
    area: state.area,
    blockWords: state.blockWords,
    blockTypes: state.blockTypes,
    sendColor: state.sendColor,
    mergeSame: state.mergeSame,
    preferDanmaku: state.preferDanmaku,
  }
}

const initial = load()

export const useDanmakuSettings = create<DanmakuSettings>((set, get) => ({
  ...initial,
  setEnabled: (enabled) => {
    set({ enabled })
    save({ ...snapshot(get()), enabled })
  },
  patch: (part) => {
    set(part)
    save({ ...snapshot(get()), ...part })
  },
  setBlockWords: (blockWords) => {
    set({ blockWords })
    save({ ...snapshot(get()), blockWords })
  },
  toggleBlockType: (type) => {
    const blockTypes = get().blockTypes.includes(type)
      ? get().blockTypes.filter((t) => t !== type)
      : [...get().blockTypes, type]
    set({ blockTypes })
    save({ ...snapshot(get()), blockTypes })
  },
  setSendColor: (sendColor) => {
    set({ sendColor })
    save({ ...snapshot(get()), sendColor })
  },
  setMergeSame: (mergeSame) => {
    set({ mergeSame })
    save({ ...snapshot(get()), mergeSame })
  },
}))
