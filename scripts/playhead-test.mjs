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
