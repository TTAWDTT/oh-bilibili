import { useAppStore } from '../../app/appStore'
import { useRetryAfterLogin } from '../../features/library/useRetryAfterLogin'
import type { WireError } from '../lib/contract'
import { describeWireError } from '../lib/errors'
import { EmptyState } from './EmptyState'

export function PageError({ error, title, retry, loginDetail, compact = false, inline = false }: {
  error: WireError
  title: string
  retry: () => void
  loginDetail?: string
  compact?: boolean
  inline?: boolean
}) {
  useRetryAfterLogin(error, retry)
  const login = error.class === 'needs_login'
  const action = login ? { label: '去登录', onClick: () => useAppStore.getState().setAuthOpen(true) }
    : error.class === 'input' ? null : { label: '重试', onClick: retry }
  const detail = login && loginDetail ? loginDetail : describeWireError(error).detail
  if (inline) return (
    <div className="flex shrink-0 flex-wrap items-baseline gap-x-3 gap-y-1 border-b border-hairline bg-[var(--panel)] px-4 py-2 text-[13px] md:px-8">
      <p role="status"><span className="font-medium text-[var(--danger)]">{title}</span>{detail && <span className="ml-2 text-[var(--text-2)]">{detail}</span>}</p>
      {action && <button type="button" onClick={action.onClick} className="press text-[var(--accent-strong)] hover:underline">{action.label}</button>}
    </div>
  )
  return <EmptyState icon="alert" mascot="hug" compact={compact} title={title} detail={detail} action={action} />
}
