import assert from 'node:assert/strict'
import { parseWatchUrl, watchUrl } from '../apps/desktop/src/features/watch/watchUrl.ts'
import { watchTargetForKey, watchViewForTrack } from '../apps/desktop/src/shared/lib/watchTarget.ts'
import { chaptersFrom } from '../apps/desktop/src/shared/lib/chapters.ts'

// 1. watchUrl / parseWatchUrl
assert.equal(watchUrl('BV1xx411c7mD', 1), 'https://www.bilibili.com/video/BV1xx411c7mD')
assert.equal(watchUrl('BV1xx411c7mD', 3), 'https://www.bilibili.com/video/BV1xx411c7mD?p=3')
assert.deepEqual(parseWatchUrl('https://www.bilibili.com/video/BV1xx411c7mD/'), { bvid: 'BV1xx411c7mD' })
assert.deepEqual(parseWatchUrl('https://m.bilibili.com/video/BV1xx411c7mD?p=2&t=12.5'), {
  bvid: 'BV1xx411c7mD',
  page: 2,
  atMs: 12500,
})
assert.deepEqual(parseWatchUrl('https://bilibili.com/video/BV1xx411c7mD?p=0&t=-5'), {
  bvid: 'BV1xx411c7mD',
})
assert.equal(parseWatchUrl('https://evil.bilibili.com/video/BV1xx411c7mD'), null)
assert.equal(parseWatchUrl('javascript:alert(1)'), null)
assert.equal(parseWatchUrl('not a url'), null)

// 2. watchTargetForKey / watchViewForTrack
assert.deepEqual(watchTargetForKey('BV1xx411c7mD', '晴天'), {
  bvid: 'BV1xx411c7mD',
  title: '晴天',
})
assert.deepEqual(watchTargetForKey('BV1xx411c7mD_p2', '晴天 · P2'), {
  bvid: 'BV1xx411c7mD',
  page: 2,
  title: '晴天',
})
assert.equal(watchTargetForKey('local:song.m4a', '本地'), null)
assert.equal(watchTargetForKey('BV1xx411c7mD_p0', '无效分P'), null)

const baseTrack = {
  key: 'BV1xx411c7mD_p3',
  title: '专辑 · P3',
  artist: '周杰伦',
  duration_ms: 240_000,
  cover: null,
}
assert.deepEqual(watchViewForTrack(baseTrack), {
  kind: 'watch',
  track: { ...baseTrack, key: 'BV1xx411c7mD', title: '专辑' },
  page: 3,
})
assert.deepEqual(watchViewForTrack(baseTrack, { page: 5, atMs: 15_000 }), {
  kind: 'watch',
  track: { ...baseTrack, key: 'BV1xx411c7mD', title: '专辑' },
  page: 5,
  atMs: 15_000,
})
assert.equal(watchViewForTrack({ ...baseTrack, key: 'local:1' }), null)

// 3. chaptersFrom
const desc = [
  '这是一段正文，里面顺口提到 01:30 不应被当成章节。',
  '02:00 副歌',
  '00:00 开场',
  '[00:45] 主歌',
  '00:45 重复时间点应忽略',
  '【1:02:03】尾声',
].join('\n')
assert.deepEqual(chaptersFrom(desc), [
  { at: 0, title: '开场' },
  { at: 45_000, title: '主歌' },
  { at: 120_000, title: '副歌' },
  { at: 3_723_000, title: '尾声' },
])
assert.equal(
  chaptersFrom(Array.from({ length: 50 }, (_, i) => `00:${String(i).padStart(2, '0')} 第${i}章`).join('\n')).length,
  40,
  '章节上限应截断为 40 条',
)

console.log('watch helpers ok')
