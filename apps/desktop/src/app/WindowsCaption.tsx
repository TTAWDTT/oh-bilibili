import { useEffect, useState } from 'react'
import { getCurrentWindow } from '@tauri-apps/api/window'

export function WindowsCaption() {
  const [maximized, setMaximized] = useState(false)
  useEffect(() => {
    let disposed = false
    const appWindow = getCurrentWindow()
    const read = () => {
      void appWindow.isMaximized()
        .then((next) => { if (!disposed) setMaximized(next) })
        .catch(() => {})
    }
    read()
    const stop = appWindow.onResized(read)
    stop.catch(() => {})
    return () => {
      disposed = true
      void stop.then((unlisten) => unlisten()).catch(() => {})
    }
  }, [])

  return <div className="windows-caption" role="group" aria-label="窗口">
    <button type="button" aria-label="最小化" onClick={() => void getCurrentWindow().minimize().catch(() => {})}>&#xe921;</button>
    <button type="button" aria-label={maximized ? '还原窗口' : '最大化'} onClick={() => void getCurrentWindow().toggleMaximize().catch(() => {})}>{maximized ? '\uE923' : '\uE922'}</button>
    <button type="button" aria-label="关闭窗口" onClick={() => void getCurrentWindow().close().catch(() => {})}>&#xe8bb;</button>
  </div>
}
