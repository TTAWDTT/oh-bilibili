import assert from 'node:assert/strict'
import { resolveBrowserPath } from './smoke-browser.mjs'
import { describeWireError, redactHomePaths, toWireError } from '../apps/desktop/src/shared/lib/errors.ts'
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
assert.equal(toWireError('Request was banned').message, '触发 B 站风控拦截，请稍后再试或登录后重试。', '风控文案应转换')
assert.deepEqual(
  describeWireError({ class: 'rate_limited', message: '请稍后', retry_after_ms: 2100 }),
  { title: '请求被限流', detail: '请稍后（3 秒后重试）' },
  'rate_limited 应向上取整提示等待秒数',
)

// 1b. errors.ts：脱敏 qrcode_key、DedeUserID、buvid 与本机用户路径
const leakyMessage =
  '扫码失败 qrcode_key=qr_secret_99 DedeUserID=123456 DedeUserID__ckMd5=abcdef01 buvid3=b3_val buvid4=b4_val buvid=b0_val /Users/alice/Library/db.sqlite /home/bob/.local/db.sqlite C:\\Users\\Charlie\\AppData\\db.sqlite'
const redactedMessage = toWireError(leakyMessage).message
for (const secret of ['qr_secret_99', '123456', 'abcdef01', 'b3_val', 'b4_val', 'b0_val', 'alice', 'bob', 'Charlie']) {
  assert.equal(redactedMessage.includes(secret), false, `敏感字段 ${secret} 应被脱敏`)
}
assert.equal(redactedMessage.includes('~/Library/db.sqlite'), true, 'macOS 家目录应脱敏为 ~')
assert.equal(redactedMessage.includes('~/.local/db.sqlite'), true, 'Linux 家目录应脱敏为 ~')
assert.equal(redactedMessage.includes('~\\AppData\\db.sqlite'), true, 'Windows 家目录应脱敏为 ~')
assert.equal(redactHomePaths('file:///Users/alice/test.ts'), '~/test.ts', 'file:// 家目录路径应脱敏为 ~')
assert.equal(redactHomePaths('C:/Users/Alice/test.ts'), '~/test.ts', 'Windows 正斜杠家目录路径应脱敏为 ~')
assert.equal(redactHomePaths('file:///C:/Users/Alice/test.ts'), '~/test.ts', 'Windows file:// 家目录路径应脱敏为 ~')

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
assert.equal(formatSpan(7_190_000), '2 小时', '59.8 分应进位为 2 小时')
assert.equal(formatCount(Number.NaN), '0')
assert.equal(formatCount(-42), '0')
assert.equal(formatCount(12_345), '1.2万')
assert.equal(formatCount(99_994_999), '9999.5万')
assert.equal(formatCount(99_999_499), '9999.9万')
assert.equal(formatCount(99_999_500), '1.0亿', '四舍五入达 10000.0万 应进位到 1.0亿')
assert.equal(formatCount(99_999_950), '1.0亿')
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
const { pageCountKey, readLegacyWatchProgress, recentPositionKey, setCappedCache, setCappedCacheMany } =
  await import('../apps/desktop/src/shared/lib/legacyWatchProgress.ts')

for (let i = 0; i < 200; i += 1) {
  const ts = i === 150 ? 10 : 1000 + i
  store.set(`${recentPositionKey}k${i}`, JSON.stringify([{ page: 1, at: 5000, leftAt: ts }]))
}
const writeOrder = []
globalThis.localStorage.setItem = (key, value) => {
  writeOrder.push({ action: 'set', key, size: store.size })
  store.set(key, value)
}
const origRemove = globalThis.localStorage.removeItem
globalThis.localStorage.removeItem = (key) => {
  writeOrder.push({ action: 'remove', key, size: store.size })
  origRemove(key)
}
setCappedCache(recentPositionKey, 'new', JSON.stringify([{ page: 1, at: 5000, leftAt: 9999 }]))
assert.equal(writeOrder[0]?.action, 'remove', '应先淘汰旧条目再写入新条目')
assert.equal(store.has(`${recentPositionKey}k150`), false, '应优先淘汰 leftAt 最早的条目')
assert.equal(store.has(`${recentPositionKey}k0`), true, '较新的条目应保留')
assert.equal(store.has(`${recentPositionKey}new`), true, '新写入条目应保留')
globalThis.localStorage.removeItem = origRemove

// 配额已满时应逐条淘汰同前缀旧记录并重试写入成功
store.clear()
store.set(`${recentPositionKey}old1`, JSON.stringify([{ page: 1, at: 1, leftAt: 1 }]))
store.set(`${recentPositionKey}old2`, JSON.stringify([{ page: 1, at: 1, leftAt: 5 }]))
let quotaBlocked = true
globalThis.localStorage.setItem = (key, value) => {
  if (quotaBlocked && store.size >= 2) {
    const err = new Error('QuotaExceededError')
    err.name = 'QuotaExceededError'
    throw err
  }
  store.set(key, value)
}
setCappedCache(recentPositionKey, 'fresh', JSON.stringify([{ page: 1, at: 2, leftAt: 10 }]))
assert.equal(store.has(`${recentPositionKey}old1`), false, 'QuotaExceededError 时应先淘汰最旧记录')
assert.equal(store.has(`${recentPositionKey}fresh`), true, 'QuotaExceededError 淘汰后应重试写入成功')
quotaBlocked = false
globalThis.localStorage.setItem = (key, value) => { store.set(key, value) }

store.clear()
setCappedCacheMany(pageCountKey, Array.from({ length: 210 }, (_, i) => ({ key: `m${i}`, value: String(i) })))
assert.equal(store.size, 200, '批量写入应保持 200 条上限')
assert.equal(store.has(`${pageCountKey}m0`), false, '批量写入应淘汰最早条目')
assert.equal(store.has(`${pageCountKey}m209`), true, '批量写入应保留最新条目')
setCappedCache(pageCountKey, 'm210', '210')
assert.equal(store.has(`${pageCountKey}m10`), false, '后续单条写入应按正序淘汰最先写入的 m10')
assert.equal(store.has(`${pageCountKey}m209`), true, '后续单条写入应保留末尾的 m209')

// 配额在批量写入中途耗尽时必须重新抛出错误，且淘汰候选不能重复删除
store.clear()
store.set(`${recentPositionKey}a`, JSON.stringify([{ page: 1, at: 1, leftAt: 1 }]))
store.set(`${recentPositionKey}b`, JSON.stringify([{ page: 1, at: 1, leftAt: 2 }]))
const removedBatch = []
globalThis.localStorage.removeItem = (key) => {
  removedBatch.push(key)
  origRemove(key)
}
globalThis.localStorage.setItem = (key, value) => {
  if (store.size >= 2) {
    const err = new Error('QuotaExceededError')
    err.name = 'QuotaExceededError'
    throw err
  }
  store.set(key, value)
}
assert.throws(
  () => setCappedCacheMany(recentPositionKey, [
    { key: 'ep1', value: 'v1' },
    { key: 'ep2', value: 'v2' },
    { key: 'current', value: 'vc' },
  ]),
  (err) => err?.name === 'QuotaExceededError',
  '配额耗尽后仍写不进时必须重新抛出 QuotaExceededError',
)
assert.deepEqual(
  removedBatch,
  [`${recentPositionKey}a`, `${recentPositionKey}b`],
  'recentPositionKey 淘汰候选不应被重复删除',
)

globalThis.localStorage.removeItem = origRemove
globalThis.localStorage.setItem = () => {
  const err = new Error('SecurityError')
  err.name = 'SecurityError'
  throw err
}
assert.throws(
  () => setCappedCache(pageCountKey, 'sec', '1'),
  (err) => err?.name === 'SecurityError',
  '非配额错误必须重新抛出，不能被静默吞掉',
)
globalThis.localStorage.setItem = (key, value) => { store.set(key, value) }

store.clear()
for (let i = 0; i < 200; i += 1) store.set(`${pageCountKey}p${i}`, String(i + 1))
jsonReadCount = 0
setCappedCache(pageCountKey, 'pnew', '3')
assert.equal(jsonReadCount, 0, 'pageCountKey 淘汰不应读取并解析 JSON 时间戳')

throwOnKey = true
assert.deepEqual(readLegacyWatchProgress(), { keys: [], records: {} }, 'storage.key 抛错时应安全退回空记录')
throwOnKey = false

// storage.getItem 抛错时 readLegacyWatchProgress 与 setCappedCache 淘汰均不得抛错崩溃
store.clear()
store.set('oh-bilibili:watch-pos:BV1safe:1', '12000')
store.set('oh-bilibili:watch-pos:BV1bad:1', '9000')
const origGetItem = globalThis.localStorage.getItem
globalThis.localStorage.getItem = (key) => {
  if (key.includes('BV1bad')) throw new Error('getItem blocked')
  return origGetItem(key)
}
const partialLegacy = readLegacyWatchProgress()
assert.deepEqual(partialLegacy.keys, ['oh-bilibili:watch-pos:BV1safe:1'], 'getItem 抛错的旧进度键应跳过而非崩溃')
assert.equal(partialLegacy.records.BV1safe?.parts[0]?.position_ms, 12000, '其余可读旧进度应保留')

store.clear()
for (let i = 0; i < 200; i += 1) {
  store.set(`${recentPositionKey}r${i}`, JSON.stringify([{ page: 1, at: 1000, leftAt: 2000 + i }]))
}
globalThis.localStorage.getItem = (key) => {
  if (key === `${recentPositionKey}r10`) throw new Error('getItem blocked')
  return origGetItem(key)
}
setCappedCache(recentPositionKey, 'rnew', JSON.stringify([{ page: 1, at: 1000, leftAt: 9999 }]))
assert.equal(store.has(`${recentPositionKey}r10`), false, 'getItem 抛错的淘汰候选应按最旧处理并安全淘汰')
assert.equal(store.has(`${recentPositionKey}rnew`), true, 'getItem 抛错不应阻断新记录写入')
globalThis.localStorage.getItem = origGetItem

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
    (p) => p.replaceAll('\\', '/').includes('Google/Chrome'),
    '/tmp',
  ),
  'C:\\PF\\Google\\Chrome\\Application\\chrome.exe',
  'Windows 应回退探测 Chrome 且始终使用反斜杠',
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
