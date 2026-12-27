import type { ErrorClass, WireError } from './contract'

const CLASSES: readonly ErrorClass[] = ['retryable', 'rate_limited', 'needs_login', 'input', 'internal']

function isWireError(value: unknown): value is WireError {
  if (typeof value !== 'object' || value === null) return false
  const candidate = value as { class?: unknown; message?: unknown }
  return typeof candidate.message === 'string' && CLASSES.includes(candidate.class as ErrorClass)
}

/** 命令失败与后台事件共用 WireError；其余任何抛出物都在这里收敛成同一种形状。 */
export function toWireError(cause: unknown): WireError {
  // Rust 侧也会把 reqwest 原文塞进 WireError，签名 URL 一样不能进界面。
  if (isWireError(cause)) return { ...cause, message: explainTransport(cause.message) }
  if (cause instanceof Error) return { class: 'internal', message: explainTransport(cause.message) }
  if (typeof cause === 'string') return { class: 'internal', message: explainTransport(cause) }
  return { class: 'internal', message: '发生了未预期的错误' }
}

const RISK_352 = /(?:^|[^a-zA-Z0-9])-352\b/
const RISK_412 = /(?:^|[^a-zA-Z0-9])-412\b/
const RATE_799 = /(?:^|[^a-zA-Z0-9])-799\b/

const SENSITIVE_KV =
  /\b(SESSDATA|bili_jct|DedeUserID(?:__ckMd5)?|buvid\d?|qrcode_key|w_rid|wts|access_token|refresh_token|csrf|cookie|set-cookie|authorization|token|auth_key|upsig)(["']?\s*[:=]\s*)(?!\[已隐藏\])(?:"[^"]*"|'[^']*'|[^&\s'"()<>},;，。；：、！？）]+)/gi
const SENSITIVE_HEADER = /\b(Cookie|Set-Cookie|Authorization)\s*:\s*(?!\[已隐藏\])([^\r\n;，。；]+)/gi
const BEARER_AUTH = /\b(Bearer|Basic)\s+(?!\[已隐藏\])[A-Za-z0-9\-._~+/]+=*/gi
const RAW_URL = /\bhttps?:\/\/[^\s'"()<>，。；：、！？）]+/gi
const UNIX_HOME_PATH = /(?:file:\/\/)?\/(?:Users|home)\/[^/\s"'<>:;,)\]，。；：、！？）]+/g
const WIN_HOME_PATH = /(?:file:\/\/\/|\b)[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'<>:;,)\]，。；：、！？）]+/gi

export function redactHomePaths(input: string): string {
  return input
    .replace(WIN_HOME_PATH, '~')
    .replace(UNIX_HOME_PATH, '~')
}

function redactSensitive(message: string): string {
  return redactHomePaths(
    message
      .replace(SENSITIVE_HEADER, '$1: [已隐藏]')
      .replace(BEARER_AUTH, '$1 [已隐藏]')
      .replace(SENSITIVE_KV, '$1$2[已隐藏]')
      .replace(RAW_URL, '[链接已隐藏]'),
  )
}

function normalizeRetryDurations(message: string): string {
  return message
    .replace(/(\d+(?:\.\d+)?)\s*ms\s*后重试/gi, (_, raw: string) => `${Math.max(0, Math.ceil(Number(raw) / 1000))} 秒后重试`)
    .replace(/(\d+(?:\.\d+)?)\s*s\s*后重试/gi, (_, raw: string) => `${Math.max(0, Math.ceil(Number(raw)))} 秒后重试`)
}

/**
 * Tauri 的 IPC 失败会把底层 reqwest 的原文抛上来：
 * 「error sending request for url (https://api.bilibili.com/...?w_rid=...)」。
 * 这条串里带着签名和完整查询参数，既看不懂也不该出现在界面上。
 */
function explainTransport(message: string): string {
  if (/error sending request|error trying to connect|operation timed out|dns error|connection refused|connection reset|failed to lookup/i.test(message)) {
    return '连不上 B 站，检查一下网络。'
  }
  const has352 = RISK_352.test(message)
  const has412 = RISK_412.test(message)
  if (has352 && has412) {
    return '触发 B 站风控拦截（-352/-412），请稍后再试或登录后重试。'
  }
  if (has352) {
    return '触发 B 站风控校验（-352），请稍后再试或登录后重试。'
  }
  if (has412) {
    return '触发 B 站风控拦截（-412），请稍后再试或登录后重试。'
  }
  if (/request was banned/i.test(message)) {
    return '触发 B 站风控拦截，请稍后再试或登录后重试。'
  }
  if (RATE_799.test(message)) {
    return '请求太频繁（-799），等一会儿再试。'
  }
  return normalizeRetryDurations(redactSensitive(message))
}

const HEADLINE: Record<ErrorClass, string> = {
  retryable: '可以再试一次',
  rate_limited: '请求被限流',
  needs_login: '需要登录',
  input: '操作没有完成',
  internal: '出了点问题',
}

export function describeWireError(error: WireError): { title: string; detail: string } {
  const message = explainTransport(error.message)
  const retry =
    error.class === 'rate_limited' && error.retry_after_ms !== undefined && error.retry_after_ms > 0
      ? `（${Math.ceil(error.retry_after_ms / 1000)} 秒后重试）`
      : ''
  return { title: HEADLINE[error.class], detail: `${message}${retry}` }
}
