import { useEffect, useEffectEvent } from 'react'
import { useAuthStore } from '../auth/authStore'
import type { WireError } from '../../shared/lib/contract'

export function useRetryAfterLogin(error: WireError, retry: () => void): void {
  const retryIfRequired = useEffectEvent(() => {
    if (error.class === 'needs_login') retry()
  })

  useEffect(() => useAuthStore.subscribe((state, previous) => {
    if (state.auth !== previous.auth && state.auth?.logged_in) retryIfRequired()
  }), [])
}
