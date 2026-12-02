import { useAppStore } from '../../app/appStore'
import { useRetryAfterLogin } from '../../features/library/useRetryAfterLogin'
import type { WireError } from '../lib/contract'
import { describeWireError } from '../lib/errors'
import { EmptyState } from './EmptyState'

export function PageError({ error, title, retry, loginDetail, compact = false }: {
  error: WireError
  title: string
  retry: () => void
  loginDetail?: string
  compact?: boolean
}) {
  useRetryAfterLogin(error, retry)
  const login = error.class === 'needs_login'
  const action = login ? { label: '去登录', onClick: () => useAppStore.getState().setAuthOpen(true) }
    : error.class === 'input' ? null : { label: '重试', onClick: retry }
  return <EmptyState icon="alert" mascot="hug" compact={compact} title={title}
    detail={login && loginDetail ? loginDetail : describeWireError(error).detail} action={action} />
}
