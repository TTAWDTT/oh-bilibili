import assert from 'node:assert/strict'
import { resolveBrowserPath } from './smoke-browser.mjs'
import { describeWireError, toWireError } from '../apps/desktop/src/shared/lib/errors.ts'
import { clamp, formatCount, formatSpan, formatTime } from '../apps/desktop/src/shared/lib/format.ts'

// 1. errors.ts：清理 reqwest 签名 URL，包括字符串、Error 和 WireError
const rawReqwest = 'error sending request for url (https://api.bilibili.com/x/web-interface/view?w_rid=secret123)'
assert.equal(toWireError(rawReqwest).message, '连不上 B 站，检查一下网络。', '字符串 rejection 应脱敏')
assert.equal(toWireError(new Error(rawReqwest)).message, '连不上 B 站，检查一下网络。', 'Error rejection 应脱敏')
assert.equal(
  toWireError({ class: 'retryable', message: rawReqwest }).message,
  '连不上 B 站，检查一下网络。',
  'WireError 消息应脱敏',
)
assert.equal(toWireError('Request was banned').message, '请求太频繁，等一会儿再试。', '限流文案应转换')
assert.deepEqual(
  describeWireError({ class: 'rate_limited', message: '请稍后', retry_after_ms: 2100 }),
  { title: '请求被限流', detail: '请稍后（3 秒后重试）' },
  'rate_limited 应向上取整提示等待秒数',
)

// 2. format.ts：边界值与非有限值处理
assert.equal(clamp(Number.NaN, 0, 10), 0, 'NaN 返回下界')
assert.equal(clamp(Number.NEGATIVE_INFINITY, 0, 10), 0, '-Infinity 夹到下界')
assert.equal(clamp(Number.POSITIVE_INFINITY, 0, 10), 10, '+Infinity 夹到上界')
assert.equal(formatTime(Number.NaN), '0:00')
assert.equal(formatTime(-5000), '0:00')
assert.equal(formatTime(3_661_000), '1:01:01')
assert.equal(formatSpan(Number.NaN), '0 秒')
assert.equal(formatSpan(-1000), '0 秒')
assert.equal(formatSpan(3_720_000), '1 小时 2 分')
assert.equal(formatCount(Number.NaN), '0')
assert.equal(formatCount(-42), '0')
assert.equal(formatCount(12_345), '1.2万')
assert.equal(formatCount(234_567_890), '2.3亿')

// 3. legacyWatchProgress.ts：按时间戳淘汰缓存，且 pageCountKey 不做多余 JSON 解析
const store = new Map()
let jsonReadCount = 0
let throwOnKey = false
globalThis.localStorage = {
  get length() { return store.size },
  key(index) {
    if (throwOnKey) throw new Error('storage blocked')
    return [...store.keys()][index] ?? null
  },
  getItem(key) {
    const val = store.get(key) ?? null
    if (key.startsWith('oh-bilibili:page-count:')) jsonReadCount += 1
    return val
  },
  setItem(key, value) { store.set(key, value) },
  removeItem(key) { store.delete(key) },
}
const { pageCountKey, readLegacyWatchProgress, recentPositionKey, setCappedCache } =
  await import('../apps/desktop/src/shared/lib/legacyWatchProgress.ts')

for (let i = 0; i < 200; i += 1) {
  const ts = i === 150 ? 10 : 1000 + i
  store.set(`${recentPositionKey}k${i}`, JSON.stringify([{ page: 1, at: 5000, leftAt: ts }]))
}
setCappedCache(recentPositionKey, 'new', JSON.stringify([{ page: 1, at: 5000, leftAt: 9999 }]))
assert.equal(store.has(`${recentPositionKey}k150`), false, '应优先淘汰 leftAt 最早的条目')
assert.equal(store.has(`${recentPositionKey}k0`), true, '较新的条目应保留')
assert.equal(store.has(`${recentPositionKey}new`), true, '新写入条目应保留')

store.clear()
for (let i = 0; i < 200; i += 1) store.set(`${pageCountKey}p${i}`, String(i + 1))
jsonReadCount = 0
setCappedCache(pageCountKey, 'pnew', '3')
assert.equal(jsonReadCount, 0, 'pageCountKey 淘汰不应读取并解析 JSON 时间戳')

throwOnKey = true
assert.deepEqual(readLegacyWatchProgress(), { keys: [], records: {} }, 'storage.key 抛错时应安全退回空记录')
throwOnKey = false

// 4. watchLaterGroups.ts：QuotaExceededError 返回 false 而非抛错
const { loadLaterGroups, saveLaterGroups } =
  await import('../apps/desktop/src/features/library/watchLaterGroups.ts')
store.clear()
assert.equal(saveLaterGroups(100, [{ name: '清单', keys: ['BV1'] }]), true)
assert.deepEqual(loadLaterGroups(100), [{ name: '清单', keys: ['BV1'] }])
globalThis.localStorage.setItem = () => {
  const err = new Error('QuotaExceededError')
  err.name = 'QuotaExceededError'
  throw err
}
assert.equal(saveLaterGroups(100, [{ name: '新', keys: ['BV2'] }]), false, '写入配额失败时应返回 false')

// 5. smoke-browser.mjs：跨平台浏览器路径解析与缺失环境变量兜底
assert.equal(
  resolveBrowserPath('win32', {}, () => false, '/tmp'),
  'msedge.exe',
  'Windows 环境变量缺失时不应抛出 TypeError',
)
assert.equal(
  resolveBrowserPath(
    'win32',
    { ProgramFiles: 'C:\\PF' },
    (p) => p.includes('Google/Chrome'),
    '/tmp',
  ),
  'C:\\PF/Google/Chrome/Application/chrome.exe'.replaceAll('/', process.platform === 'win32' ? '\\' : '/'),
  'Windows 应回退探测 Chrome',
)
assert.equal(
  resolveBrowserPath(
    'darwin',
    {},
    (p) => p.includes('Chromium.app'),
    '/Users/demo',
  ),
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'macOS 缺少 Chrome 时应回退探测 Chromium',
)
assert.equal(
  resolveBrowserPath('linux', { CHROME_PATH: '/custom/chrome' }, () => false, '/home/demo'),
  '/custom/chrome',
  'CHROME_PATH 应优先',
)

console.log('shared-lib: all passed')
