import assert from 'node:assert/strict'

const values = new Map()
globalThis.localStorage = {
  get length() { return values.size },
  key: (index) => [...values.keys()][index] ?? null,
  getItem: (key) => values.get(key) ?? null,
  setItem: (key, value) => values.set(key, value),
  removeItem: (key) => values.delete(key),
}
const { readRecentPositions, rememberRecentPosition } =
  await import('../apps/desktop/src/features/watch/recentPositionStore.ts')

const key = 'BV1RECENT'
assert.deepEqual(readRecentPositions(key), [], '没有记录时返回空列表')
assert.deepEqual(
  rememberRecentPosition(key, 1, 10_000, 1000),
  [{ page: 1, at: 10_000, leftAt: 1000 }],
  '记录第一个离开点',
)
assert.deepEqual(
  rememberRecentPosition(key, 2, 20_000, 2000),
  [
    { page: 2, at: 20_000, leftAt: 2000 },
    { page: 1, at: 10_000, leftAt: 1000 },
  ],
  '新的离开点排在前面',
)
rememberRecentPosition(key, 1, 10_500, 3000)
assert.equal(readRecentPositions(key).length, 2, '同一位置不重复插入')
assert.equal(readRecentPositions(key)[0].leftAt, 3000, '同一位置只更新记录时间')
rememberRecentPosition(key, 3, 30_000, 4000)
rememberRecentPosition(key, 4, 40_000, 5000)
assert.deepEqual(
  readRecentPositions(key).map((item) => item.page),
  [4, 3, 1],
  '最多保留三个离开点',
)
rememberRecentPosition(key, 2, 20_000, 500)
assert.deepEqual(
  readRecentPositions(key).map((item) => item.leftAt),
  [5000, 4000, 3000],
  '记录时间倒序，时钟回拨的旧记录排在后面',
)
rememberRecentPosition(key, 1, 10_001, 6000, 20_000, 2)
assert.equal(
  readRecentPositions(key)[0]?.leftAt,
  5000,
  '距离结尾十秒内不记录',
)
rememberRecentPosition(key, 1, 10_000, 6000, 20_000, 2)
assert.equal(
  readRecentPositions(key)[0]?.leftAt,
  6000,
  '刚好差十秒的位置可以记录',
)
rememberRecentPosition(key, 2, 10_000, 7000, 100_000, 1)
assert.equal(
  readRecentPositions(key)[0]?.leftAt,
  6000,
  '分 P 超出范围不记录',
)
values.set(`oh-bilibili:recent-positions:${key}`, JSON.stringify([
  { page: 0, at: 1000, leftAt: 1 },
  { page: 1, at: 4000, leftAt: 2 },
  { page: '1', at: 10_000, leftAt: 3 },
  null,
]))
assert.deepEqual(readRecentPositions(key), [], '无效位置不显示')
values.set(`oh-bilibili:recent-positions:${key}`, '{bad json')
assert.deepEqual(readRecentPositions(key), [], '损坏数据不崩溃')
for (let index = 0; index < 210; index += 1) {
  rememberRecentPosition(`BV${index}`, 1, 10_000, index)
}
assert.equal(values.size, 200, '最多保存两百个视频的离开点')
assert.equal(readRecentPositions('BV209')[0]?.at, 10_000)
console.log('recent positions ok')
