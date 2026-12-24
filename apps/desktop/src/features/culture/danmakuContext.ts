import { create } from 'zustand'
import type { PeakDanmakuLine } from './highEnergy'

type ActiveDanmakuState = {
  owner: symbol | null
  items: readonly PeakDanmakuLine[]
  onSeek: ((atMs: number) => void) | null
  setActive: (owner: symbol, items: readonly PeakDanmakuLine[], onSeek: ((atMs: number) => void) | null) => void
  clearActive: (owner: symbol) => void
}

const EMPTY_ITEMS: readonly PeakDanmakuLine[] = []

/**
 * 供未直接透传弹幕列表的设置浮层读取当前播放器的真实弹幕与空降回调。
 * 通过 owner 令牌隔离生命周期，旧播放器卸载不会清空新挂载的状态。
 */
export const useActiveDanmaku = create<ActiveDanmakuState>((set) => ({
  owner: null,
  items: EMPTY_ITEMS,
  onSeek: null,
  setActive: (owner, items, onSeek) => set({ owner, items, onSeek }),
  clearActive: (owner) =>
    set((state) => (state.owner === owner ? { owner: null, items: EMPTY_ITEMS, onSeek: null } : state)),
}))
