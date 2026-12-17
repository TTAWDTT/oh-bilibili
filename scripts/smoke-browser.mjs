import { existsSync } from 'node:fs'
import { join } from 'node:path'

function defaultBrowserPath() {
  if (process.platform === 'win32') {
    return join(process.env['ProgramFiles(x86)'] || process.env.ProgramFiles, 'Microsoft/Edge/Application/msedge.exe')
  }
  if (process.platform === 'darwin') {
    return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  }
  const candidates = [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ]
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
}

export const browserPath = process.env.CHROME_PATH || defaultBrowserPath()
