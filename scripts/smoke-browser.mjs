import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

export function resolveBrowserPath(
  platform = process.platform,
  env = process.env,
  exists = existsSync,
  home = homedir(),
) {
  if (env.CHROME_PATH) return env.CHROME_PATH
  if (platform === 'win32') {
    const roots = [env['ProgramFiles(x86)'], env.ProgramFiles, env.LOCALAPPDATA].filter(Boolean)
    const candidates = roots.flatMap((root) => [
      win32.join(root, 'Microsoft/Edge/Application/msedge.exe'),
      win32.join(root, 'Google/Chrome/Application/chrome.exe'),
    ])
    return candidates.find((candidate) => exists(candidate)) ?? candidates[0] ?? 'msedge.exe'
  }
  if (platform === 'darwin') {
    const candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      posix.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
    ]
    return candidates.find((candidate) => exists(candidate)) ?? candidates[0]
  }
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]
  return candidates.find((candidate) => exists(candidate)) ?? candidates[0]
}

export const browserPath = resolveBrowserPath()
