import { StrictMode, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import App from './app/App'
import { CrashNote, redactErrorText } from './app/CrashNote'
import { toastFailure } from './app/notice'
import { showMainWindow, themePreference } from './shared/lib/ipc'
import { isTauri } from './shared/lib/runtime'
import { saveThemePreference, startTheme } from './shared/lib/theme'
import './styles.css'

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

function recordRuntimeError(entry: RuntimeErrorEntry): void {
  try {
    runtimeErrors.push(entry)
    while (runtimeErrors.length > MAX_RUNTIME_ERRORS) runtimeErrors.shift()
    window.__ohbErrors = [...runtimeErrors]
  } catch {
    // 诊断记录失败不影响正常界面流程
  }
}

export function recentRuntimeErrors(): readonly RuntimeErrorEntry[] {
  return [...runtimeErrors]
}

function installErrorRing(): void {
  if (typeof window === 'undefined') return
  window.__ohbErrors = []
  window.addEventListener('error', (event) => {
    try {
      if (!event.message && !event.error) return
      const err = event.error instanceof Error ? event.error : null
      const source = event.filename
        ? `${redactErrorText(event.filename)}:${event.lineno}:${event.colno}`
        : undefined
      recordRuntimeError({
        kind: 'error',
        at: new Date().toISOString(),
        message: redactErrorText(event.message || err?.message || '未知脚本错误'),
        ...(source ? { source } : {}),
        ...(err?.stack ? { stack: redactErrorText(err.stack) } : {}),
      })
    } catch {
      // 不干扰默认错误处理
    }
  })
  window.addEventListener('unhandledrejection', (event) => {
    try {
      const reason: unknown = event.reason
      const message =
        reason instanceof Error
          ? `${reason.name}: ${reason.message}`
          : typeof reason === 'string'
            ? reason
            : (() => {
                try {
                  return JSON.stringify(reason) ?? String(reason)
                } catch {
                  return String(reason)
                }
              })()
      const stack = reason instanceof Error && reason.stack ? redactErrorText(reason.stack) : undefined
      recordRuntimeError({
        kind: 'unhandledrejection',
        at: new Date().toISOString(),
        message: redactErrorText(message),
        ...(stack ? { stack } : {}),
      })
    } catch {
      // 不干扰默认错误处理
    }
  })
}

installErrorRing()

const host = document.getElementById('root')
if (!host) {
  throw new Error('缺少 #root 挂载点')
}

startTheme()
if (isTauri) {
  try {
    saveThemePreference(await themePreference(null))
  } catch (cause) {
    toastFailure('读取主题', cause)
  }
  void showMainWindow().catch((cause) => console.error('显示主窗口失败', cause))
}

createRoot(host).render(
  <StrictMode>
    <CrashNote>
      <App />
    </CrashNote>
    <BootSplash />
  </StrictMode>,
)

function BootSplash() {
  useEffect(() => {
    const splash = document.getElementById('boot-splash')
    if (!splash) return
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        const fade = splash.animate([{ opacity: 1 }, { opacity: 0 }], {
          duration: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 0 : 160,
          fill: 'forwards',
        })
        fade.onfinish = () => splash.remove()
      })
    })
    return () => cancelAnimationFrame(frame)
  }, [])
  return null
}
