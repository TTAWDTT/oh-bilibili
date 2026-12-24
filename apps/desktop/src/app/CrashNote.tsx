import { Component, type ErrorInfo, type ReactNode } from 'react'
import { copyText } from '../shared/lib/clipboard'

export type RuntimeErrorEntry = {
  kind: 'error' | 'unhandledrejection'
  at: string
  message: string
  source?: string
  stack?: string
}

declare global {
  interface Window {
    __ohbErrors?: RuntimeErrorEntry[]
  }
}

const MAX_RUNTIME_ERRORS = 30
const runtimeErrors: RuntimeErrorEntry[] = []

export function recordRuntimeError(entry: RuntimeErrorEntry): void {
  try {
    runtimeErrors.push(entry)
    while (runtimeErrors.length > MAX_RUNTIME_ERRORS) runtimeErrors.shift()
    if (typeof window !== 'undefined') window.__ohbErrors = [...runtimeErrors]
  } catch {
    // 诊断记录失败不影响正常界面流程
  }
}

export function recentRuntimeErrors(): readonly RuntimeErrorEntry[] {
  return [...runtimeErrors]
}

const MAX_REDACTED_LENGTH = 2000

const SENSITIVE_QUERY_RE =
  /([?&](?:SESSDATA|bili_jct|DedeUserID(?:__ckMd5)?|buvid\d?|refresh_token|access_(?:key|token)|csrf(?:_token)?|w_rid|wts|sign|signature|auth_key|upsig|token|cookie|session(?:id)?)=)[^&#\s"'<>]+/gi
const BEARER_RE = /\b(Bearer|Basic)\s+(?!\[REDACTED\])[A-Za-z0-9\-._~+/]+=*/gi
const SENSITIVE_PAIR_RE =
  /(\b(?:set-cookie|cookie|authorization|x-csrf-token|sessdata|bili_jct|refresh_token|access_key|access_token|csrf_token|csrf|token)\b["']?\s*[:=]\s*)(?!\[REDACTED\]|(?:Bearer|Basic)\s+\[REDACTED\])(?:"[^"]*"|'[^']*'|[^\s;,}\]&]+)/gi
const RAW_URL_RE = /\bhttps?:\/\/[^\s'"()<>，。；：、！？）]+/gi
const UNIX_HOME_RE = /(?:file:\/\/)?\/(?:Users|home)\/[^/\s"'<>:;,)\]]+/g
const WIN_HOME_RE = /(?:file:\/\/\/)?[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'<>:;,)\]]+/gi

/** 脱敏错误信息中的 Cookie、Token、签名参数、原始 URL 与本机用户目录，并限制单条长度。 */
export function redactErrorText(input: string): string {
  const cleaned = input
    .replace(BEARER_RE, '$1 [REDACTED]')
    .replace(SENSITIVE_QUERY_RE, '$1[REDACTED]')
    .replace(SENSITIVE_PAIR_RE, '$1[REDACTED]')
    .replace(RAW_URL_RE, '[链接已隐藏]')
    .replace(UNIX_HOME_RE, '~')
    .replace(WIN_HOME_RE, '~')
  return cleaned.length > MAX_REDACTED_LENGTH
    ? `${cleaned.slice(0, MAX_REDACTED_LENGTH)}…`
    : cleaned
}

function formatErrorSummary(error: Error, componentStack: string): string {
  const head = [error.name, error.message, String(error), error.stack ?? '']
    .filter(Boolean)
    .join('\n')
  const sections = [redactErrorText(head)]
  const stack = componentStack.trim()
  if (stack) sections.push(`组件栈:\n${redactErrorText(stack)}`)
  const recorded = recentRuntimeErrors()
  const pool =
    recorded.length > 0
      ? recorded
      : typeof window !== 'undefined' && Array.isArray(window.__ohbErrors)
        ? window.__ohbErrors
        : []
  if (pool.length > 0) {
    const recent = pool.slice(-5).map((entry) => {
      const detail = entry.source ? ` (${redactErrorText(entry.source)})` : ''
      return `[${entry.at}] ${entry.kind}: ${redactErrorText(entry.message)}${detail}`
    })
    sections.push(`最近运行时错误:\n${recent.join('\n')}`)
  }
  return sections.join('\n\n')
}

type CrashState = {
  error: Error | null
  componentStack: string
  copyState: 'idle' | 'copied' | 'failed'
}

/**
 * 渲染出错时把错误显示出来。
 *
 * 没有这层时一个未捕获的异常会把整棵 DOM 卸掉，窗口变成一片白，
 * 用户看到的是「应用坏了」，开发者拿不到任何线索。
 */
export class CrashNote extends Component<
  { children: ReactNode; resetKey?: string },
  CrashState
> {
  state: CrashState = { error: null, componentStack: '', copyState: 'idle' }
  private copyTimer: number | null = null

  static getDerivedStateFromError(error: Error): Pick<CrashState, 'error' | 'copyState'> {
    return { error, copyState: 'idle' }
  }

  componentDidUpdate(prevProps: { children: ReactNode; resetKey?: string }): void {
    if (this.state.error !== null && prevProps.resetKey !== this.props.resetKey) {
      this.clearCopyTimer()
      this.setState({ error: null, componentStack: '', copyState: 'idle' })
    }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error('渲染失败', error, info.componentStack)
    this.setState({ componentStack: info.componentStack ?? '' })
  }

  componentWillUnmount(): void {
    this.clearCopyTimer()
  }

  private clearCopyTimer(): void {
    if (this.copyTimer !== null) {
      window.clearTimeout(this.copyTimer)
      this.copyTimer = null
    }
  }

  private handleCopy = (): void => {
    const { error, componentStack } = this.state
    if (!error) return
    const summary = formatErrorSummary(error, componentStack)
    void copyText(summary).then((ok) => {
      this.clearCopyTimer()
      this.setState({ copyState: ok ? 'copied' : 'failed' })
      this.copyTimer = window.setTimeout(() => {
        this.copyTimer = null
        this.setState({ copyState: 'idle' })
      }, 2000)
    })
  }

  private handleRetry = (): void => {
    this.clearCopyTimer()
    this.setState({ error: null, componentStack: '', copyState: 'idle' })
  }

  render(): ReactNode {
    const { error, componentStack, copyState } = this.state
    if (!error) return this.props.children
    const copyLabel = copyState === 'copied' ? '已复制错误摘要' : copyState === 'failed' ? '复制失败' : '复制错误摘要'
    return (
      <div className="flex h-full flex-col gap-2 p-6 text-[13px]">
        <h1 className="text-[15px] font-medium">这个页面渲染失败了</h1>
        <p className="text-[var(--text-2)]">其余页面仍可用。下面的信息是给开发者看的。</p>
        <pre className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words rounded-[6px] border border-[var(--line)] bg-[var(--panel)] p-3 text-[12px] text-[var(--text-2)]">
          {[error.name, error.message, String(error), error.stack ?? ''].filter(Boolean).join('\n')}
        </pre>
        <pre className="max-h-[30%] overflow-auto whitespace-pre-wrap break-words rounded-[6px] border border-[var(--line)] bg-[var(--panel)] p-3 text-[12px] text-[var(--text-2)]">
          {componentStack}
        </pre>
        <div className="flex items-center gap-2">
          <button
            type="button"
            className="t press self-start rounded-[6px] border border-[var(--line)] px-3 py-1.5"
            onClick={this.handleRetry}
          >
            重试
          </button>
          <button
            type="button"
            className="t press self-start rounded-[6px] border border-[var(--line)] bg-[var(--panel)] px-3 py-1.5 text-[var(--text-2)] hover:border-[var(--accent)] hover:text-[var(--accent)]"
            onClick={this.handleCopy}
          >
            {copyLabel}
          </button>
        </div>
      </div>
    )
  }
}
