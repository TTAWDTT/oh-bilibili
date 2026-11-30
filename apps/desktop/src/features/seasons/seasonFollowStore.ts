import { create } from 'zustand'
import type { SeasonFollowSummary, WireError } from '../../shared/lib/contract'
import * as ipc from '../../shared/lib/ipc'
import { toWireError } from '../../shared/lib/errors'

type SeasonFollowStore = {
  items: SeasonFollowSummary[] | null
  refreshing: boolean
  error: WireError | null
  /** `refresh` 为真时顺便检查每个合集的新稿；失败就留着已有的目录。 */
  load: (refresh?: boolean, clearError?: boolean) => Promise<void>
  setItems: (items: SeasonFollowSummary[]) => void
}

export const useSeasonFollowStore = create<SeasonFollowStore>()((set) => ({
  items: null,
  refreshing: false,
  error: null,
  load: async (refresh = false, clearError = false) => {
    set({ refreshing: true })
    try {
      if (refresh) {
        const outcome = await ipc.seasonFollowRefreshAll()
        set({
          items: outcome.items,
          error: outcome.failed.length > 0 ? {
            class: 'retryable',
            message: `有 ${outcome.failed.length} 个合集刷新失败，先显示上次保存的目录`,
          } : null,
        })
      } else {
        set({ items: await ipc.seasonFollowList(), ...(clearError ? { error: null } : {}) })
      }
    } catch (cause) {
      set({ error: toWireError(cause) })
    } finally {
      set({ refreshing: false })
    }
  },
  setItems: (items) => set({ items, error: null }),
}))
