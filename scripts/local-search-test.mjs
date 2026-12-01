import assert from 'node:assert/strict'
import { searchLocal } from '../apps/desktop/src/features/search/localSearch.ts'

const track = {key:'BVTest', title:'长视频', artist:'课程作者', pages:3, duration_ms:3600000, cover:null}
const catalog = {
  library: [{track, in_history:true, page:3, position_ms:123000, downloaded:true}],
  seasons:[{label:'公开课', tracks:[track]}],
  cloud:[{label:'收藏 · 物理', tracks:[track]}, {label:'稍后再看', tracks:[track]}],
  note_tracks:[],
}
const notes = {BVTest:'P2 [01:15] 抛物线\nP3 [02:03] 例题\n实验中的误差\n[03:00] 旧版未标分 P'}
const [hit] = searchLocal(catalog, notes, '长视频')
assert.equal(hit.sources.length, 7)
assert.equal(hit.excerpt, '实验中的误差')
assert.equal(searchLocal(catalog,{BVTest:'P2 [07:37]'},'长视频')[0].excerpt, '')
assert.deepEqual(hit.bookmarks.map((b) => [b.page, b.at]), [[2,75000],[3,123000]])
assert.deepEqual([hit.page, hit.progress], [3,123000])
for (const term of ['01:15', 'P2 [01:15]', '1:15']) {
  assert.deepEqual(searchLocal(catalog,notes,term)[0].bookmarks.map((b) => [b.page,b.at]), [[2,75000]])
}
assert.equal(searchLocal(catalog,notes,'物理')[0].track.key, track.key)
assert.equal(searchLocal(catalog,notes,'公开课')[0].track.key, track.key)
assert.equal(searchLocal(catalog,notes,'bvtest')[0].track.key, track.key)
assert.equal(searchLocal(catalog,notes,'误差')[0].excerpt, '实验中的误差')
assert.deepEqual(searchLocal(catalog,notes,'抛物线')[0].bookmarks.map((b)=>[b.page,b.at]), [[2,75000]])
assert.equal(searchLocal({...catalog,library:[],seasons:[],cloud:null}, {BVAlone:'独立笔记'}, '独立')[0].track.key, 'BVAlone')
console.log('本地七类来源、续看位置、跨 P 时间码、旧笔记与离线搜索通过')
