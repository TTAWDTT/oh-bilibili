import assert from 'node:assert/strict'
import { inboxGroups, readPosts, trackFromPost } from '../apps/desktop/src/features/home/followingInboxModel.ts'

const empty = { unread: false, duration: '', category: '', season: '' }
const posts = [599999, 600000, 1799999, 1800000, null].map((duration_ms, i) => ({
  id: 'p' + i, bvid: 'BV' + i, author: i % 2 ? 'B' : 'A', mid: i % 2, duration_ms, title: '视频' + i,
  cover: '', face: '', views: 3, danmaku: 1,
}))
const tags = new Map(posts.slice(0, 4).map((post, i) => [post.bvid, {
  category: i < 3 ? '科学' : '音乐', season: i % 2 ? { id: 12, title: '周刊' } : null,
}]))
const read = new Set(['BV0'])
const grouped = (filters) => inboxGroups([...posts, { ...posts[1], id: '重复动态' }], read, { ...empty, ...filters }, tags)
const ids = (filters) => [...grouped(filters).groups.values()].flat().map((post) => post.bvid)
assert.deepEqual(ids({}), ['BV0', 'BV2', 'BV4', 'BV1', 'BV3'])
assert.deepEqual(ids({ duration: 'short' }), ['BV0'])
assert.deepEqual(ids({ duration: 'medium' }), ['BV1', 'BV2'])
assert.deepEqual(ids({ duration: 'long' }), ['BV3'])
assert.deepEqual(ids({ unread: true, category: '科学', season: '12', duration: 'medium' }), ['BV1'])
assert.deepEqual(ids({ season: 'none' }), ['BV0', 'BV2'])
assert.deepEqual([...grouped({}).seasons], [[12, '周刊']])
const track = trackFromPost(posts[0])
assert.deepEqual([track.key, track.artist, track.up_mid, track.duration_ms], ['BV0', 'A', 0, 599999])
globalThis.localStorage = { getItem: (key) => key === 'tom' ? '["BV0",42]' : '{' }
assert.deepEqual([...readPosts('tom')], ['BV0'])
assert.deepEqual([...readPosts('lee')], [])
console.log('收件箱按 UP 主、去重、时长边界、分区合集、未取资料、账号未看记录通过')
