// 一次启动 Vite，按有界并发池跑完所有无头 Chrome 冒烟套件（watch-smoke 核心与全部模块化子套件 + 独立冒烟脚本）。
// 支持按套件名过滤：node scripts/run-all-smokes.mjs browse-layout typography
// 并发与选项：--concurrency=<n> | --serial | SMOKE_CONCURRENCY=<n> | --json=<path> | SMOKE_REPORT=<path> | --no-shard | --core-shard=<k/n>
import { execFileSync, spawn } from 'node:child_process'
import { readFileSync, rmSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { cpus, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const DESKTOP_DIR = fileURLToPath(new URL('../apps/desktop', import.meta.url))
const VITE_BIN = fileURLToPath(new URL('../node_modules/vite/bin/vite.js', import.meta.url))
const WATCH_SMOKE_PATH = fileURLToPath(new URL('./watch-smoke.mjs', import.meta.url))
const CORE_SHARD_COUNT = 4
const DEFAULT_CONCURRENCY = Math.min(8, Math.max(2, Math.floor(cpus().length / 2)))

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

function watchSmokeSupportsCoreShard() {
  try {
    return readFileSync(WATCH_SMOKE_PATH, 'utf8').includes('--core-shard=')
  } catch {
    return false
  }
}

function buildSuites({ noShard, explicitCoreShards }) {
  let coreSuites
  if (explicitCoreShards.length > 0) {
    coreSuites = explicitCoreShards.map((spec) => ({
      name: `watch-core#${spec}`,
      script: 'scripts/watch-smoke.mjs',
      args: [`--core-shard=${spec}`],
      isCore: true,
    }))
  } else if (!noShard && watchSmokeSupportsCoreShard()) {
    coreSuites = Array.from({ length: CORE_SHARD_COUNT }, (_, i) => {
      const spec = `${i + 1}/${CORE_SHARD_COUNT}`
      return {
        name: `watch-core#${spec}`,
        script: 'scripts/watch-smoke.mjs',
        args: [`--core-shard=${spec}`],
        isCore: true,
      }
    })
  } else {
    coreSuites = [{ name: 'watch-core', script: 'scripts/watch-smoke.mjs', args: [], isCore: true }]
  }

  return [
    ...coreSuites,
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
}

function parsePositiveInt(raw, label) {
  const value = Number(raw)
  if (!raw.trim() || !Number.isInteger(value) || value < 1) {
    console.error(`无效的 ${label} 值：${raw}（需要 >= 1 的整数）`)
    process.exit(1)
  }
  return value
}

function parseArgs(argv) {
  let cliConcurrency = null
  let jsonPath = null
  let noShard = false
  const explicitCoreShards = []
  const filters = []

  for (const arg of argv) {
    if (arg === '--serial') {
      cliConcurrency = 1
    } else if (arg.startsWith('--concurrency=')) {
      cliConcurrency = parsePositiveInt(arg.slice('--concurrency='.length), '--concurrency')
    } else if (arg.startsWith('--json=')) {
      const value = arg.slice('--json='.length)
      if (!value) {
        console.error('无效的 --json 值：路径不能为空')
        process.exit(1)
      }
      jsonPath = value
    } else if (arg === '--no-shard') {
      noShard = true
    } else if (arg.startsWith('--core-shard=')) {
      const spec = arg.slice('--core-shard='.length)
      if (!spec) {
        console.error('无效的 --core-shard 值：分片参数不能为空')
        process.exit(1)
      }
      explicitCoreShards.push(spec)
    } else {
      filters.push(arg)
    }
  }

  const concurrency =
    cliConcurrency !== null
      ? cliConcurrency
      : process.env.SMOKE_CONCURRENCY
        ? parsePositiveInt(process.env.SMOKE_CONCURRENCY, 'SMOKE_CONCURRENCY')
        : DEFAULT_CONCURRENCY

  const reportPath = jsonPath ?? (process.env.SMOKE_REPORT || null)
  return { concurrency, reportPath, noShard, explicitCoreShards, filters }
}

const activePorts = new Set()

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

async function allocateFreePort() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const port = await freePort()
    if (!activePorts.has(port)) {
      activePorts.add(port)
      return port
    }
  }
  throw new Error('连续 20 次未能分配到空闲 CDP 端口')
}

let vite = null
let viteExited = null
let viteStderr = ''
const activeChildren = new Set()
const activeProfileDirs = new Set()
let shuttingDown = false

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
      : suite.isCore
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
    activeChildren.add(child)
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
      activeChildren.delete(child)
      resolve(result)
    }
    const suiteTimer = setTimeout(() => {
      timedOut = true
      appendBounded(out, `\n套件超时（超过 ${(timeoutMs / 1000).toFixed(0)} 秒），正在终止进程组\n`, 'stderr')
      killTree(child, 'SIGTERM')
      killTimer = setTimeout(() => {
        killTree(child, 'SIGKILL')
      }, 3000)
      killTimer.unref?.()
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

function formatFailureDetails(result) {
  const lines = result.output.trim().split('\n').filter(Boolean)
  const tailLines = lines.slice(-25)
  const extra = result.truncated ? [`…[输出过长，中间已截断；已保留前 ${MAX_FAILED_LINES} 条 ✗ 失败行]…`] : []
  return [...new Set([...extra, ...(result.failedLines ?? []), ...tailLines])].join('\n')
}

const { concurrency, reportPath, noShard, explicitCoreShards, filters } = parseArgs(process.argv.slice(2))
const suites = buildSuites({ noShard, explicitCoreShards })
const selected = filters.length
  ? suites.filter((suite) => filters.some((needle) => suite.name.includes(needle)))
  : suites

if (!selected.length) {
  console.error(`没有匹配到冒烟套件：${filters.join(', ')}`)
  process.exit(1)
}

const runStartedAt = Date.now()
const viteStartedAt = Date.now()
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
  shuttingDown = true
  for (const child of activeChildren) {
    killTree(child, 'SIGTERM')
  }
  activeChildren.clear()
  killTree(vite, 'SIGTERM')
  for (const dir of activeProfileDirs) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // ignore cleanup failures during signal exit
    }
  }
  activeProfileDirs.clear()
}
const cleanup = async () => {
  shuttingDown = true
  const pendingChildren = [...activeChildren]
  for (const child of pendingChildren) {
    killTree(child, 'SIGTERM')
  }
  if (pendingChildren.length) {
    const exits = pendingChildren.map((child) =>
      new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve()
          return
        }
        child.once('exit', resolve)
        child.once('error', resolve)
      }),
    )
    await waitWithTimeout(Promise.all(exits), 1500)
    for (const child of pendingChildren) {
      if (child.exitCode === null && child.signalCode === null) {
        killTree(child, 'SIGKILL')
      }
    }
    await waitWithTimeout(Promise.all(exits), 1000)
  }
  activeChildren.clear()
  if (vite && vite.exitCode === null && vite.signalCode === null) {
    killTree(vite, 'SIGTERM')
    await waitWithTimeout(viteExit, 2500)
    if (vite.exitCode === null && vite.signalCode === null) {
      killTree(vite, 'SIGKILL')
      await waitWithTimeout(viteExit, 1500)
    }
  }
  const remainingDirs = [...activeProfileDirs]
  activeProfileDirs.clear()
  await Promise.all(remainingDirs.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => {})))
}
process.on('SIGINT', () => { cleanupSync(); process.exit(130) })
process.on('SIGTERM', () => { cleanupSync(); process.exit(143) })

const effectiveConcurrency = Math.min(concurrency, selected.length)
const results = new Array(selected.length)
let viteStartupMs = 0
let poolStartedAt = Date.now()
let totalMs = 0
try {
  await waitForWeb(webUrl)
  viteStartupMs = vite ? Date.now() - viteStartedAt : 0
  console.log(`准备运行 ${selected.length} 组冒烟（${webUrl}，并发 ${effectiveConcurrency}）`)
  poolStartedAt = Date.now()
  let nextIndex = 0
  let completedCount = 0

  async function worker() {
    while (!shuttingDown) {
      const index = nextIndex
      nextIndex += 1
      if (index >= selected.length) return
      const suite = selected[index]
      let cdpPort = null
      let profileDir = null
      try {
        cdpPort = await allocateFreePort()
        if (shuttingDown) return
        profileDir = await mkdtemp(join(tmpdir(), 'oh-bilibili-smoke-'))
        activeProfileDirs.add(profileDir)
        if (shuttingDown) return
        const result = await runSuite(suite, webUrl, cdpPort, profileDir)
        results[index] = result
        completedCount += 1
        const secs = (result.ms / 1000).toFixed(1)
        if (result.ok) {
          console.log(`✓ [${completedCount}/${selected.length}] ${suite.name} (${secs}s)`)
        } else {
          const reason = result.signal === 'TIMEOUT' ? 'TIMEOUT' : `code=${result.code ?? result.signal}`
          console.log(`✗ [${completedCount}/${selected.length}] ${suite.name} (${secs}s, ${reason})`)
        }
      } finally {
        if (profileDir) {
          await rm(profileDir, { recursive: true, force: true }).catch(() => {})
          activeProfileDirs.delete(profileDir)
        }
        if (cdpPort !== null) {
          activePorts.delete(cdpPort)
        }
      }
    }
  }

  await Promise.all(Array.from({ length: effectiveConcurrency }, () => worker()))
  totalMs = Date.now() - poolStartedAt
} finally {
  await cleanup()
}

const orderedResults = results.filter(Boolean)
const failures = orderedResults.filter((item) => !item.ok)
if (failures.length) {
  console.log('\n失败详情（按套件顺序）：')
  for (const result of failures) {
    const secs = (result.ms / 1000).toFixed(1)
    const reason = result.signal === 'TIMEOUT' ? 'TIMEOUT' : `code=${result.code ?? result.signal}`
    console.log(`\n✗ ${result.suite.name} (${secs}s, ${reason})`)
    const shown = formatFailureDetails(result)
    if (shown) console.log(shown)
  }
}

const sumSuiteMs = orderedResults.reduce((sum, item) => sum + item.ms, 0)
const passedCount = orderedResults.length - failures.length
console.log(
  `\n冒烟汇总：${passedCount}/${selected.length} 通过（总耗时 ${(totalMs / 1000).toFixed(1)}s，套件累计 ${(sumSuiteMs / 1000).toFixed(1)}s）`,
)

if (reportPath) {
  const report = {
    webUrl,
    concurrency: effectiveConcurrency,
    sharded: selected.some((suite) => suite.name.startsWith('watch-core#')),
    startedAt: new Date(runStartedAt).toISOString(),
    viteStartupMs,
    totalMs,
    sumSuiteMs,
    speedup: sumSuiteMs > 0 && totalMs > 0 ? Number((sumSuiteMs / totalMs).toFixed(2)) : 1,
    total: selected.length,
    passed: passedCount,
    failed: failures.length,
    ok: failures.length === 0,
    suites: orderedResults.map((item) => ({
      name: item.suite.name,
      script: item.suite.script,
      args: item.suite.args,
      ok: item.ok,
      code: item.code,
      signal: item.signal,
      ms: item.ms,
      truncated: item.truncated,
      failedLines: item.failedLines,
    })),
  }
  await mkdir(dirname(reportPath), { recursive: true })
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
}

if (failures.length || orderedResults.length !== selected.length) {
  if (failures.length) {
    console.log('失败套件：' + failures.map((item) => item.suite.name).join(', '))
  }
  process.exit(1)
}
