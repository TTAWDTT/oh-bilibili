import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readPlayhead, resetPlayheadForTest, syncPlayhead } from '../apps/desktop/src/shared/lib/playhead.ts'

test('播放位置按实际倍速前进，暂停后停在最后一次快照', (t) => {
  let now = 1000
  t.mock.method(performance, 'now', () => now)
  resetPlayheadForTest()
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
  resetPlayheadForTest()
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
  resetPlayheadForTest()
  // 基线：offset = 10_000 - 5_000 = 5_000
  syncPlayhead(1000, true, 0, 1, 5000)
  assert.equal(readPlayhead(), 1000)

  // 5 秒内 offset 上升 1200ms 仍视为晚到心跳并做延迟补偿（验证对照基线）。
  now = 12_000
  syncPlayhead(2000, true, 0, 1, 5800)
  assert.equal(readPlayhead(), 3200)

  // 休眠 60 秒后唤醒：虽然 offset 仍只比旧基线高 1200ms（<=2000ms），
  // 但静默超过 5 秒必须重新标定，不能再叠加 1200ms 误差。
  now = 72_000
  syncPlayhead(3000, true, 0, 1, 65_800)
  assert.equal(readPlayhead(), 3000)

  // 随后又来一条慢到 150ms 的心跳，仍能正常做延迟补偿。
  now = 72_350
  syncPlayhead(3200, true, 0, 1, 66_000)
  assert.equal(readPlayhead(), 3350)

  // 单次超过 2000ms 的异常跳变立刻重置，下一条正常心跳可回落到更低时钟差。
  now = 75_000
  syncPlayhead(4000, true, 0, 1, 66_100)
  assert.equal(readPlayhead(), 4000)
  now = 75_200
  syncPlayhead(4200, true, 0, 1, 68_900)
  assert.equal(readPlayhead(), 4200)
})
