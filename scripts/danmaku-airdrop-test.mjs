import assert from 'node:assert/strict'
import {
  QUICK_DANMAKU_PHRASES,
  formatAirdropArrival,
  parseDanmakuAirdrop,
} from '../apps/desktop/src/features/culture/highEnergy.ts'
import { useActiveDanmaku } from '../apps/desktop/src/features/culture/danmakuContext.ts'

// 1. 合法空降坐标（常见前缀、后缀、中文冒号、小时格式）
assert.equal(parseDanmakuAirdrop('空降 1:42', 180_000), 102_000)
assert.equal(parseDanmakuAirdrop('空降1:42', 180_000), 102_000)
assert.equal(parseDanmakuAirdrop('空降:1:42', 180_000), 102_000)
assert.equal(parseDanmakuAirdrop('空降：1：42', 180_000), 102_000)
assert.equal(parseDanmakuAirdrop('空降坐标 02:05', 180_000), 125_000)
assert.equal(parseDanmakuAirdrop('指路 02:30', 180_000), 150_000)
assert.equal(parseDanmakuAirdrop('跳到 1:02:03', 4_000_000), 3_723_000)
assert.equal(parseDanmakuAirdrop('正片开始 0:45', 180_000), 45_000)
assert.equal(parseDanmakuAirdrop('副歌 1:18 开口跪', 180_000), 78_000)
assert.equal(parseDanmakuAirdrop('1:42 空降', 180_000), 102_000)
assert.equal(parseDanmakuAirdrop('02:30 正片', 180_000), 150_000)

// 2. 拒绝无提示词裸时间、年份/日期、画幅比例/比分、非法时钟、空降成功
for (const invalid of [
  '',
  '   ',
  '1:42',
  '02:30 好听',
  '2024:01',
  '空降 2024:01',
  '2024年 空降',
  '空降 2024-01:02',
  '16:9',
  '空降 16:9',
  '高能 4:3 画幅',
  '21:9 电影感',
  '空降 3:2',
  '空降 1:65',
  '空降 1:60:00',
  '空降 1:2:3',
  '空降 1:02:03:04',
  '空降 1.2:30',
  '空降成功 1:42',
]) {
  assert.equal(
    parseDanmakuAirdrop(invalid, 4_000_000),
    null,
    `不应识别为合法空降坐标: ${JSON.stringify(invalid)}`,
  )
}

// 3. 越界与非法时长：仅允许严格在 (0, durationMs) 内
assert.equal(parseDanmakuAirdrop('空降 0:00', 180_000), null)
assert.equal(parseDanmakuAirdrop('空降 3:00', 180_000), null)
assert.equal(parseDanmakuAirdrop('空降 5:00', 180_000), null)
assert.equal(parseDanmakuAirdrop('空降 1:42', 0), null)
assert.equal(parseDanmakuAirdrop('空降 1:42', -1000), null)
assert.equal(parseDanmakuAirdrop('空降 1:42', Number.NaN), null)
assert.equal(parseDanmakuAirdrop('空降 2:59', 180_000), 179_000)

// 4. 距离当前弹幕时刻不足 3 秒的原地坐标拒绝，>= 3 秒通过
assert.equal(parseDanmakuAirdrop('空降 1:42', 180_000, 102_000), null)
assert.equal(parseDanmakuAirdrop('空降 1:42', 180_000, 100_000), null)
assert.equal(parseDanmakuAirdrop('空降 1:42', 180_000, 104_999), null)
assert.equal(parseDanmakuAirdrop('空降 1:42', 180_000, 99_001), null)
assert.equal(parseDanmakuAirdrop('空降 1:42', 180_000, 99_000), 102_000)
assert.equal(parseDanmakuAirdrop('空降 1:42', 180_000, 105_000), 102_000)

// 5. 快捷弹幕短句与空降成功格式化
assert.equal(QUICK_DANMAKU_PHRASES.length, 6)
assert.deepEqual([...QUICK_DANMAKU_PHRASES], ['前方高能', 'awsl', '泪目', '下次一定', '弹幕护体', '干杯~'])
assert.equal(formatAirdropArrival(0), '空降成功 0:00')
assert.equal(formatAirdropArrival(83_900), '空降成功 1:23')
assert.equal(formatAirdropArrival(3_723_400), '空降成功 1:02:03')
assert.equal(formatAirdropArrival(-500), '空降成功 0:00')
assert.equal(formatAirdropArrival(Number.NaN), '空降成功 0:00')

// 6. useActiveDanmaku.fillDraft 的 owner 隔离
{
  const ownerA = Symbol('player-a')
  const ownerB = Symbol('player-b')
  const receivedA = []
  const receivedB = []
  const fillA = (text) => receivedA.push(text)
  const fillB = (text) => receivedB.push(text)
  const seekA = () => {}
  const seekB = () => {}

  useActiveDanmaku.getState().setActive(ownerA, [{ at: 1000, text: 'A' }], seekA, fillA)
  assert.equal(useActiveDanmaku.getState().owner, ownerA)
  assert.equal(useActiveDanmaku.getState().fillDraft, fillA)
  useActiveDanmaku.getState().fillDraft?.('前方高能')
  assert.deepEqual(receivedA, ['前方高能'])

  // 新播放器挂载接管 owner，旧播放器延迟卸载不能清空新播放器的 fillDraft / items / onSeek
  useActiveDanmaku.getState().setActive(ownerB, [{ at: 2000, text: 'B' }], seekB, fillB)
  useActiveDanmaku.getState().clearActive(ownerA)
  assert.equal(useActiveDanmaku.getState().owner, ownerB)
  assert.equal(useActiveDanmaku.getState().items.length, 1)
  assert.equal(useActiveDanmaku.getState().onSeek, seekB)
  assert.equal(useActiveDanmaku.getState().fillDraft, fillB)
  useActiveDanmaku.getState().fillDraft?.('干杯~')
  assert.deepEqual(receivedB, ['干杯~'])
  assert.deepEqual(receivedA, ['前方高能'])

  // 不传第 4 个参数时 fillDraft 复位为 null（兼容旧调用方与未登录态）
  useActiveDanmaku.getState().setActive(ownerB, [{ at: 2000, text: 'B' }], seekB)
  assert.equal(useActiveDanmaku.getState().fillDraft, null)

  // 当前 owner 卸载时彻底清理状态
  useActiveDanmaku.getState().clearActive(ownerB)
  assert.equal(useActiveDanmaku.getState().owner, null)
  assert.equal(useActiveDanmaku.getState().items.length, 0)
  assert.equal(useActiveDanmaku.getState().onSeek, null)
  assert.equal(useActiveDanmaku.getState().fillDraft, null)
}

console.log('danmaku airdrop & context ok')
