import { create } from 'zustand'
import type { AuthSnapshot } from '../../shared/lib/contract'
import * as ipc from '../../shared/lib/ipc'
import { toastDone, toastFailure } from '../../app/notice'

type AuthStore = {
  auth: AuthSnapshot | null
  load: () => Promise<void>
  apply: (auth: AuthSnapshot) => void
  logout: () => Promise<void>
}

let authEpoch = 0

export const useAuthStore = create<AuthStore>()((set, get) => ({
  auth: null,
  load: async () => {
    const epoch = ++authEpoch
    try {
      const next = await ipc.authStatus()
      if (epoch !== authEpoch) return
      set({ auth: next })
    } catch (cause) {
      if (epoch !== authEpoch) return
      toastFailure('读取登录状态', cause)
    }
  },
  apply: (auth) => {
    authEpoch += 1
    set({ auth })
  },
  logout: async () => {
    const epoch = ++authEpoch
    try {
      const next = await ipc.authLogout()
      if (epoch === authEpoch) set({ auth: next })
      if (!get().auth?.logged_in) toastDone('已退出登录')
    } catch (cause) {
      if (epoch !== authEpoch) return
      toastFailure('退出登录', cause)
    }
  },
}))
