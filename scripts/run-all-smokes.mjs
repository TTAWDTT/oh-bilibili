// 一次启动 Vite，依次跑完所有无头 Chrome 冒烟套件（watch-smoke 核心与全部模块化子套件 + 独立冒烟脚本）。
// 支持按套件名过滤：node scripts/run-all-smokes.mjs browse-layout typography
import { execFileSync, spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const DESKTOP_DIR = fileURLToPath(new URL('../apps/desktop', import.meta.url))
const VITE_BIN = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url))

const MODULAR_FLAGS = [
  '--watch-interactions-only',
  '--visual-consistency-only',
  '--ui-craft-only',
  '--page-flows-only',
  '--watch-cover-motion-only',
  '--browse-layout-only',
  '--following-inbox-only',
  '--desktop-native-only',
  '--download-space-only',
  '--media-controls-only',
  '--watch-gestures-only',
  '--preload-only',
  '--listening-devices-only',
  '--audio-effects-only',
  '--subtitle-priority-only',
  '--local-search-only',
  '--highlights-only',
  '--shortcuts-only',
  '--diagnostics-only',
  '--watch-later-organize-only',
  '--timeline-zoom-only',
  '--subtitle-only',
  '--recent-positions-only',
  '--sleep-timer-only',
  '--bookmarks-only',
  '--season-follow-only',
  '--space-catalog-only',
  '--social-only',
  '--typography-only',
  '--discovery-only',
  '--watch-link-only',
  '--comment-pause-only',
  '--watch-comfort-only',
  '--watch-history-only',
  '--history-parts-only',
  '--stage-moments-only',
  '--channel-nav',
  '--topbar-only',
  '--live-only',
  '--triple-only',
  '--ranking-skeleton-only',
  '--popular-paging-only',
  '--library-empty-only',
  '--profile-only',
  '--favorites-only',
  '--following-only',
  '--dynamic-return',
  '--library-partial',
]

const STANDALONE_SCRIPTS = [
  'scripts/motion-danmaku-smoke.mjs',
  'scripts/triple-comments-smoke.mjs',
  'scripts/nav-return-state-smoke.mjs',
]

const SUITES = [
  { name: 'watch-core', script: 'scripts/watch-smoke.mjs', args: [] },
  ...MODULAR_FLAGS.map((flag) => ({
    name: flag.replace(/^--/, ''),
    script: 'scripts/watch-smoke.mjs',
    args: [flag],
  })),
  ...STANDALONE_SCRIPTS.map((script) => ({
    name: script.replace(/^scripts\//, '').replace(/\.mjs$/, ''),
    script,
    args: [],
  })),
]

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close((err) => (err ? reject(err) : resolve(port)))
    })
    server.on('error', reject)
  })
}

let vite = null
let viteExited = null
let viteStderr = ''
let activeChild = null
let activeProfileDir = null

const MAX_OUTPUT_CHARS = 256 * 1024
const OUTPUT_HEAD_CHARS = 32 * 1024
const MAX_FAILED_LINES = 100
const MAX_LINE_CHARS = 1024
const TRUNCATION_MARKER = '\n…[输出过长，中间已截断]…\n'

function recordFailedLine(state, rawLine) {
  const line = rawLine.length > MAX_LINE_CHARS ? `${rawLine.slice(0, MAX_LINE_CHARS)}…` : rawLine
  if (line.trimStart().startsWith('✗') && state.failedLines.length < MAX_FAILED_LINES && !state.failedSet.has(line)) {
    state.failedSet.add(line)
    state.failedLines.push(line)
  }
}

function appendBounded(state, chunk, stream = 'stdout') {
  const pendingKey = stream === 'stderr' ? 'pendingStderr' : 'pendingStdout'
  const overflowKey = stream === 'stderr' ? 'overflowStderr' : 'overflowStdout'
  let cursor = 0
  while (cursor < chunk.length) {
    const nl = chunk.indexOf('\n', cursor)
    if (nl < 0) {
      const rest = chunk.slice(cursor)
      if (!state[overflowKey]) {
        const room = MAX_LINE_CHARS - state[pendingKey].length
        if (rest.length <= room) {
          state[pendingKey] += rest
        } else {
          state[pendingKey] += rest.slice(0, Math.max(0, room))
          state[overflowKey] = true
        }
      }
      break
    }
    const piece = chunk.slice(cursor, nl)
    if (state[overflowKey]) {
      recordFailedLine(state, `${state[pendingKey]}…`)
      state[pendingKey] = ''
      state[overflowKey] = false
    } else {
      recordFailedLine(state, state[pendingKey] + piece)
      state[pendingKey] = ''
    }
    cursor = nl + 1
  }
  const next = state.output + chunk
  if (next.length <= MAX_OUTPUT_CHARS) {
    state.output = next
    return
  }
  state.truncated = true
  const tailBudget = Math.max(0, MAX_OUTPUT_CHARS - OUTPUT_HEAD_CHARS - TRUNCATION_MARKER.length)
  state.output = next.slice(0, OUTPUT_HEAD_CHARS) + TRUNCATION_MARKER + next.slice(-tailBudget)
}

function flushPendingLines(state) {
  if (state.pendingStdout) {
    recordFailedLine(state, state.overflowStdout ? `${state.pendingStdout}…` : state.pendingStdout)
    state.pendingStdout = ''
    state.overflowStdout = false
  }
  if (state.pendingStderr) {
    recordFailedLine(state, state.overflowStderr ? `${state.pendingStderr}…` : state.pendingStderr)
    state.pendingStderr = ''
    state.overflowStderr = false
  }
}

async function waitForWeb(url) {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (viteExited) {
      throw new Error(`Vite 提前退出（${viteExited}）：${viteStderr.trim() || '无错误输出'}`)
    }
    try {
      const res = await fetch(url)
      if (res.ok) return
    } catch {
      // 等待 Vite 就绪
    }
    await sleep(200)
  }
  throw new Error(`Vite 没能在 20 秒内就绪：${url}`)
}

function killTree(child, signal) {
  if (!child) return
  if (process.platform === 'win32') {
    if (typeof child.pid === 'number' && child.exitCode === null && child.signalCode === null) {
      try {
        execFileSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' })
        return
      } catch {
        // 回退到单进程终止
      }
    }
  } else if (typeof child.pid === 'number') {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {
      // 进程组不存在时回退单进程终止
    }
  }
  if (child.exitCode !== null || child.signalCode !== null) return
  try {
    child.kill(signal)
  } catch {
    // ignore
  }
}

function runSuite(suite, webUrl, cdpPort, profileDir) {
  const envTimeout = Number(process.env.SMOKE_TIMEOUT_MS)
  const timeoutMs =
    Number.isFinite(envTimeout) && envTimeout > 0
      ? envTimeout
      : suite.name === 'watch-core'
        ? 600_000
        : 120_000
  return new Promise((resolve) => {
    const started = Date.now()
    const child = spawn(process.execPath, [suite.script, ...suite.args], {
      cwd: REPO_ROOT,
      detached: process.platform !== 'win32',
      env: {
        ...process.env,
        SMOKE_WEB: webUrl,
        SMOKE_CDP_PORT: String(cdpPort),
        SMOKE_PROFILE_DIR: profileDir,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    activeChild = child
    const out = {
      output: '',
      pendingStdout: '',
      pendingStderr: '',
      overflowStdout: false,
      overflowStderr: false,
      failedLines: [],
      failedSet: new Set(),
      truncated: false,
    }
    let settled = false
    let timedOut = false
    let killTimer = null
    const finish = (result) => {
      if (settled) return
      settled = true
      flushPendingLines(out)
      clearTimeout(suiteTimer)
      if (!timedOut && killTimer) clearTimeout(killTimer)
      if (activeChild === child) activeChild = null
      resolve(result)
    }
    const suiteTimer = setTimeout(() => {
      timedOut = true
      appendBounded(out, `\n套件超时（超过 ${(timeoutMs / 1000).toFixed(0)} 秒），正在终止进程组\n`, 'stderr')
      killTree(child, 'SIGTERM')
      killTimer = setTimeout(() => {
        killTree(child, 'SIGKILL')
      }, 3000)
    }, timeoutMs)
    child.stdout.on('data', (chunk) => { appendBounded(out, chunk.toString(), 'stdout') })
    child.stderr.on('data', (chunk) => { appendBounded(out, chunk.toString(), 'stderr') })
    child.on('error', (error) => {
      finish({
        suite,
        ok: false,
        code: null,
        signal: null,
        ms: Date.now() - started,
        output: `${out.output}\n${error.message}`.trim(),
        failedLines: out.failedLines,
        truncated: out.truncated,
      })
    })
    child.on('close', (code, signal) => {
      finish({
        suite,
        ok: !timedOut && code === 0 && !signal,
        code,
        signal: timedOut ? 'TIMEOUT' : signal,
        ms: Date.now() - started,
        output: out.output,
        failedLines: out.failedLines,
        truncated: out.truncated,
      })
    })
  })
}

const filters = process.argv.slice(2)
const selected = filters.length
  ? SUITES.filter((suite) => filters.some((needle) => suite.name.includes(needle)))
  : SUITES

if (!selected.length) {
  console.error(`没有匹配到冒烟套件：${filters.join(', ')}`)
  process.exit(1)
}

let webUrl = process.env.SMOKE_WEB
let viteExit = Promise.resolve()
if (!webUrl) {
  const webPort = await freePort()
  webUrl = `http://127.0.0.1:${webPort}/`
  vite = spawn(process.execPath, [VITE_BIN, '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
    cwd: DESKTOP_DIR,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  viteExit = new Promise((resolve) => {
    vite.once('exit', () => resolve())
    vite.once('error', () => resolve())
  })
  vite.stderr.on('data', (chunk) => { viteStderr += chunk.toString() })
  vite.on('error', (error) => { viteExited = `error: ${error.message}` })
  vite.on('exit', (code, signal) => { viteExited = `code=${code ?? signal}` })
}

async function waitWithTimeout(promise, ms) {
  const ac = new AbortController()
  try {
    await Promise.race([promise, sleep(ms, undefined, { signal: ac.signal }).catch(() => {})])
  } finally {
    ac.abort()
  }
}

const cleanupSync = () => {
  killTree(activeChild, 'SIGTERM')
  killTree(vite, 'SIGTERM')
  if (activeProfileDir) {
    try {
      rmSync(activeProfileDir, { recursive: true, force: true })
    } catch {
      // ignore cleanup failures during signal exit
    }
    activeProfileDir = null
  }
}
const cleanup = async () => {
  killTree(activeChild, 'SIGTERM')
  if (vite && vite.exitCode === null && vite.signalCode === null) {
    killTree(vite, 'SIGTERM')
    await waitWithTimeout(viteExit, 2500)
    if (vite.exitCode === null && vite.signalCode === null) {
      killTree(vite, 'SIGKILL')
      await waitWithTimeout(viteExit, 1500)
    }
  }
}
process.on('SIGINT', () => { cleanupSync(); process.exit(130) })
process.on('SIGTERM', () => { cleanupSync(); process.exit(143) })

const failures = []
try {
  await waitForWeb(webUrl)
  console.log(`准备运行 ${selected.length} 组冒烟（${webUrl}）`)
  for (const [index, suite] of selected.entries()) {
    const cdpPort = await freePort()
    const profileDir = join(tmpdir(), `oh-bilibili-smoke-${cdpPort}`)
    let result
    activeProfileDir = profileDir
    try {
      result = await runSuite(suite, webUrl, cdpPort, profileDir)
    } finally {
      await rm(profileDir, { recursive: true, force: true }).catch(() => {})
      if (activeProfileDir === profileDir) activeProfileDir = null
    }
    const secs = (result.ms / 1000).toFixed(1)
    if (result.ok) {
      console.log(`✓ [${index + 1}/${selected.length}] ${suite.name} (${secs}s)`)
    } else {
      const reason = result.signal === 'TIMEOUT' ? 'TIMEOUT' : `code=${result.code ?? result.signal}`
      console.log(`✗ [${index + 1}/${selected.length}] ${suite.name} (${secs}s, ${reason})`)
      const lines = result.output.trim().split('\n').filter(Boolean)
      const tailLines = lines.slice(-25)
      const extra = result.truncated ? [`…[输出过长，中间已截断；已保留前 ${MAX_FAILED_LINES} 条 ✗ 失败行]…`] : []
      const shown = [...new Set([...extra, ...(result.failedLines ?? []), ...tailLines])].join('\n')
      if (shown) console.log(shown)
      failures.push(result)
    }
  }
} finally {
  await cleanup()
}

console.log(`\n冒烟汇总：${selected.length - failures.length}/${selected.length} 通过`)
if (failures.length) {
  console.log('失败套件：' + failures.map((item) => item.suite.name).join(', '))
  process.exit(1)
}
