// 一次启动 Vite，依次跑完所有无头 Chrome 冒烟套件（watch-smoke 全部模块化子套件 + 独立冒烟脚本）。
// 支持按套件名过滤：node scripts/run-all-smokes.mjs browse-layout typography
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'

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

async function waitForWeb(url) {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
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

function runSuite(suite, webUrl, cdpPort) {
  return new Promise((resolve) => {
    const started = Date.now()
    const child = spawn(process.execPath, [suite.script, ...suite.args], {
      env: {
        ...process.env,
        SMOKE_WEB: webUrl,
        SMOKE_CDP_PORT: String(cdpPort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk.toString() })
    child.stderr.on('data', (chunk) => { output += chunk.toString() })
    child.on('exit', (code, signal) => {
      resolve({
        suite,
        ok: code === 0 && !signal,
        code,
        signal,
        ms: Date.now() - started,
        output,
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

let vite = null
let webUrl = process.env.SMOKE_WEB
if (!webUrl) {
  const webPort = await freePort()
  webUrl = `http://127.0.0.1:${webPort}/`
  vite = spawn('npx', ['vite', '--host', '127.0.0.1', '--port', String(webPort), '--strictPort'], {
    cwd: 'apps/desktop',
    stdio: 'ignore',
  })
}

const cleanup = () => {
  if (vite && !vite.killed) {
    vite.kill('SIGTERM')
  }
}
process.on('SIGINT', () => { cleanup(); process.exit(130) })
process.on('SIGTERM', () => { cleanup(); process.exit(143) })

const failures = []
try {
  await waitForWeb(webUrl)
  console.log(`准备运行 ${selected.length} 组冒烟（${webUrl}）`)
  for (const [index, suite] of selected.entries()) {
    const cdpPort = await freePort()
    const result = await runSuite(suite, webUrl, cdpPort)
    const secs = (result.ms / 1000).toFixed(1)
    if (result.ok) {
      console.log(`✓ [${index + 1}/${selected.length}] ${suite.name} (${secs}s)`)
    } else {
      console.log(`✗ [${index + 1}/${selected.length}] ${suite.name} (${secs}s, code=${result.code ?? result.signal})`)
      const tail = result.output.trim().split('\n').slice(-25).join('\n')
      if (tail) console.log(tail)
      failures.push(result)
    }
  }
} finally {
  cleanup()
}

console.log(`\n冒烟汇总：${selected.length - failures.length}/${selected.length} 通过`)
if (failures.length) {
  console.log('失败套件：' + failures.map((item) => item.suite.name).join(', '))
  process.exit(1)
}
