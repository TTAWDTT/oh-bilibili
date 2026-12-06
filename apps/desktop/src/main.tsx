import { StrictMode, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import App from './app/App'
import { CrashNote } from './app/CrashNote'
import { toastFailure } from './app/notice'
import { showMainWindow, themePreference } from './shared/lib/ipc'
import { isTauri } from './shared/lib/runtime'
import { saveThemePreference, startTheme } from './shared/lib/theme'
import './styles.css'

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
