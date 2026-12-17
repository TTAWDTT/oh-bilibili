import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readPlayhead, syncPlayhead } from '../apps/desktop/src/shared/lib/playhead.ts'

test('播放位置按实际倍速前进，暂停后停在最后一次快照', (t) => {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  syncPlayhead(5000, true, 6000, 2)
  now = 1200
  assert.equal(readPlayhead(), 5400)
  now = 2000
  assert.equal(readPlayhead(), 6000)
  syncPlayhead(5500, false, 6000, 2)
  now = 2200
  assert.equal(readPlayhead(), 5500)
})

test('心跳间隔变化不会当成延迟，晚到时按当前倍速补上', (t) => {
  let now = 5000
  t.mock.method(performance, 'now', () => now)
  syncPlayhead(1500, true, 0, 1.5, 2000)
  now = 5400
  syncPlayhead(2100, true, 0, 1.5, 2400)
  assert.equal(readPlayhead(), 2100)
  now = 5700
  syncPlayhead(2400, true, 0, 1.5, 2600)
  assert.equal(readPlayhead(), 2550)
})

test('休眠唤醒或时钟差向上跳变后重新标定，不再永久叠加虚假延迟', (t) => {
  let now = 10_000
  t.mock.method(performance, 'now', () => now)
  syncPlayhead(1000, true, 0, 1, 5000)
  assert.equal(readPlayhead(), 1000)

  // 休眠 60 秒后唤醒：前端单调时钟比引擎多走 1200ms，不能一直加 1200ms 误差。
  now = 70_000
  syncPlayhead(1100, true, 0, 1, 63_800)
  assert.equal(readPlayhead(), 1100)

  // 随后又来一条慢到 150ms 的心跳，仍能正常做延迟补偿。
  now = 70_350
  syncPlayhead(1300, true, 0, 1, 64_000)
  assert.equal(readPlayhead(), 1450)

  // 单次超过 2000ms 的异常跳变立刻重置，下一条正常心跳可回落到更低时钟差。
  now = 73_000
  syncPlayhead(2000, true, 0, 1, 64_100)
  assert.equal(readPlayhead(), 2000)
  now = 73_200
  syncPlayhead(2200, true, 0, 1, 66_900)
  assert.equal(readPlayhead(), 2200)
})
