// 并发直接用 process.execPath 执行所有单元测试（绕过逐条 npm 包装开销），并按固定顺序汇总输出。
import { spawn } from 'node:child_process'
import { cpus } from 'node:os'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url))
const CONCURRENCY = Math.max(1, Math.min(8, cpus().length))

const SUITES = [
  { name: 'test:ui-audit', args: ['scripts/ui-audit-test.mjs'] },
  { name: 'test:ipc-audit', args: ['scripts/ipc-audit-test.mjs'] },
  { name: 'test:shared-lib', args: ['scripts/shared-lib-test.mjs'] },
  { name: 'test:sources', args: ['scripts/sources-test.mjs'] },
  { name: 'test:watch-session (open-cancellation)', args: ['--test', 'scripts/watch-open-cancellation-test.mjs'] },
  { name: 'test:watch-session (session)', args: ['scripts/watch-session-test.mjs'] },
  { name: 'test:watch-session (listen-order)', args: ['scripts/watch-listen-order-test.mjs'] },
  { name: 'test:watch-session (listen-return)', args: ['scripts/watch-listen-return-test.mjs'] },
  { name: 'playhead-test', args: ['scripts/playhead-test.mjs'] },
  { name: 'test:watch-sync', args: ['--test', 'scripts/watch-sync-test.mjs'] },
  { name: 'test:bookmarks', args: ['scripts/bookmark-notes-test.mjs'] },
  { name: 'test:recent-positions', args: ['scripts/recent-positions-test.mjs'] },
  { name: 'test:subtitle-tools', args: ['scripts/subtitle-tools-test.mjs'] },
  { name: 'test:shortcuts', args: ['scripts/shortcut-settings-test.mjs'] },
  { name: 'test:local-search', args: ['scripts/local-search-test.mjs'] },
  { name: 'test:following-inbox', args: ['scripts/following-inbox-test.mjs'] },
  { name: 'test:comment-time', args: ['scripts/comment-time-test.mjs'] },
  { name: 'test:fav-pages', args: ['scripts/fav-pages-test.mjs'] },
  { name: 'test:danmaku-merge', args: ['scripts/danmaku-merge-test.mjs'] },
  { name: 'test:note-reader', args: ['scripts/note-reader-test.mjs'] },
  { name: 'test:season-mark', args: ['scripts/season-mark-test.mjs'] },
  { name: 'test:page-spine', args: ['scripts/page-spine-test.mjs'] },
  { name: 'test:danmaku-filter', args: ['scripts/danmaku-filter-test.mjs'] },
  { name: 'test:watch-helpers', args: ['scripts/watch-helpers-test.mjs'] },
  { name: 'test:bili-culture', args: ['scripts/bili-culture-test.mjs'] },
  { name: 'test:comment-airdrop', args: ['scripts/comment-airdrop-test.mjs'] },
  { name: 'test:danmaku-airdrop', args: ['scripts/danmaku-airdrop-test.mjs'] },
  { name: 'test:storage-migration', args: ['scripts/storage-migration-test.mjs'] },
  { name: 'test:virtual-window', args: ['scripts/virtual-window-test.mjs'] },
]

const activeChildren = new Set()
let stopping = false

function killChild(child, signal) {
  if (child.exitCode !== null || child.signalCode !== null || typeof child.pid !== 'number') return
  if (process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal)
      return
    } catch {
      // 进程组不存在时回退单进程终止
    }
  }
  try {
    child.kill(signal)
  } catch {
    // ignore
  }
}

function handleSignal(signal, exitCode) {
  if (stopping) return
  stopping = true
  for (const child of activeChildren) {
    killChild(child, signal)
  }
  process.exit(exitCode)
}

process.on('SIGINT', () => handleSignal('SIGINT', 130))
process.on('SIGTERM', () => handleSignal('SIGTERM', 143))

function runSuite(suite) {
  return new Promise((resolve) => {
    const started = performance.now()
    const stdoutChunks = []
    const stderrChunks = []
    const child = spawn(process.execPath, suite.args, {
      cwd: REPO_ROOT,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    activeChildren.add(child)
    let settled = false
    const finish = (outcome) => {
      if (settled) return
      settled = true
      activeChildren.delete(child)
      resolve({
        suite,
        ms: performance.now() - started,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        ...outcome,
      })
    }
    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk))
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk))
    child.on('error', (error) => {
      finish({ ok: false, code: null, signal: null, error })
    })
    child.on('close', (code, signal) => {
      finish({ ok: code === 0 && !signal, code, signal, error: null })
    })
  })
}

const results = new Array(SUITES.length)
let nextIndex = 0
const startedAll = performance.now()

async function worker() {
  while (!stopping) {
    const index = nextIndex
    if (index >= SUITES.length) return
    nextIndex += 1
    results[index] = await runSuite(SUITES[index])
  }
}

await Promise.all(Array.from({ length: Math.min(CONCURRENCY, SUITES.length) }, () => worker()))
if (stopping) process.exit(143)
const totalMs = performance.now() - startedAll

const width = String(SUITES.length).length
const failures = []
for (const [index, result] of results.entries()) {
  const label = `[${String(index + 1).padStart(width)}/${SUITES.length}] ${result.suite.name} (${Math.round(result.ms)}ms)`
  if (result.ok) {
    console.log(`✓ ${label}`)
    continue
  }
  const reason = result.error
    ? `error=${result.error.message}`
    : result.signal
      ? `signal=${result.signal}`
      : `code=${result.code}`
  console.log(`✗ ${label}, ${reason}`)
  const combined = [result.stdout.trimEnd(), result.stderr.trimEnd()].filter(Boolean).join('\n')
  if (combined) console.log(combined)
  failures.push(result.suite.name)
}

console.log(`\n单元测试汇总：${SUITES.length - failures.length}/${SUITES.length} 通过（${Math.round(totalMs)}ms，并发 ${CONCURRENCY}）`)
if (failures.length) {
  console.log(`失败套件：${failures.join(', ')}`)
  process.exitCode = 1
}
