import type { Track } from '../../shared/lib/contract'
import { toWireError } from '../../shared/lib/errors'

/** 与后端 `crates/bili/src/sync/discovery.rs::SPACE_VIDEOS_PAGE_SIZE` 保持一致。 */
export const SPACE_VIDEOS_PAGE_SIZE = 30

export type SpaceFailureKind =
  | 'needs_login'
  | 'risk_control'
  | 'rate_limited'
  | 'forbidden'
  | 'network'
  | 'other'

export type SpaceFailure = {
  kind: SpaceFailureKind
  title: string
  detail: string
  canLogin: boolean
  retryable: boolean
}

function rawErrorMessage(cause: unknown): string {
  if (typeof cause === 'string') return cause
  if (cause instanceof Error) return cause.message
  if (typeof cause === 'object' && cause !== null && 'message' in cause && typeof cause.message === 'string') {
    return cause.message
  }
  return ''
}

export function classifySpaceFailure(
  cause: unknown,
  loggedIn: boolean,
  subject = '空间投稿',
): SpaceFailure {
  const wire = toWireError(cause)
  // `toWireError` 会把包含 `request was banned` 的原文改写成通用限流文案，
  // 分类时读取原始消息以保留 -352 / -412 等风控信号，展示文本仍使用脱敏后的 wire.message。
  const raw = rawErrorMessage(cause)
  const msg = wire.message
  const wait = wire.retry_after_ms !== undefined && wire.retry_after_ms > 0
    ? `（约 ${Math.ceil(wire.retry_after_ms / 1000)} 秒后可重试）`
    : ''

  if (wire.class === 'needs_login' || /-101\b/.test(raw) || /-101\b/.test(msg)) {
    return {
      kind: 'needs_login',
      title: `登录后可查看${subject}`,
      detail: `B 站要求登录后读取${subject}。`,
      canLogin: true,
      retryable: true,
    }
  }
  if (/-352\b|-412\b/.test(raw) || /风控|拦截|request was banned|冷却中/i.test(raw) || /风控|拦截|冷却中/.test(msg)) {
    return {
      kind: 'risk_control',
      title: `触发 B 站风控，${subject}暂时被拦截`,
      detail: `${loggedIn ? '请稍后再试' : '登录 B 站账号可降低匿名风控，也可稍后再试'}${wait}`,
      canLogin: !loggedIn,
      retryable: true,
    }
  }
  if (wire.class === 'rate_limited' || /-799\b/.test(raw) || /频繁|限流/.test(msg)) {
    return {
      kind: 'rate_limited',
      title: '请求过于频繁，暂时被限流',
      detail: `B 站限制了请求频率，请稍后重试${wait}`,
      canLogin: !loggedIn,
      retryable: true,
    }
  }
  if (/-403\b/.test(raw) || /访问权限不足/.test(raw) || /访问权限不足/.test(msg)) {
    return {
      kind: 'forbidden',
      title: `暂时没有权限读取${subject}（-403）`,
      detail: loggedIn
        ? '签名或接口权限被拒绝，可稍后重试或在 B 站打开空间查看。'
        : '未登录时可能被 B 站拒绝访问，可以登录后重试。',
      canLogin: !loggedIn,
      retryable: true,
    }
  }
  if (wire.class === 'retryable' || /连不上|超时|网络|network|timed out/i.test(msg)) {
    return {
      kind: 'network',
      title: `网络异常，${subject}没取到`,
      detail: msg || '连不上 B 站，检查网络后重试。',
      canLogin: false,
      retryable: true,
    }
  }
  return {
    kind: 'other',
    title: `${subject}暂时没取到`,
    detail: msg || '发生了未预期的错误，可重试或在 B 站打开空间。',
    canLogin: false,
    retryable: true,
  }
}

export function resolveAuthorAvatar(sources: {
  mid: number | null | undefined
  cardFace?: string | null
  sessionAvatar?: string | null
  routeAvatar?: string | null
  tracks?: readonly Track[] | null
  pinned?: Track | null
  masterpieces?: readonly Track[] | null
  playingTrack?: Track | null
}): string | null {
  const fromTrack = (track: Track | null | undefined): string | null => {
    if (!track?.up_avatar) return null
    if (sources.mid != null && track.up_mid != null && track.up_mid !== sources.mid) return null
    return track.up_avatar
  }
  return (
    sources.cardFace?.trim() ||
    sources.sessionAvatar?.trim() ||
    sources.routeAvatar?.trim() ||
    sources.tracks?.map(fromTrack).find(Boolean) ||
    fromTrack(sources.pinned) ||
    sources.masterpieces?.map(fromTrack).find(Boolean) ||
    fromTrack(sources.playingTrack) ||
    null
  )
}
