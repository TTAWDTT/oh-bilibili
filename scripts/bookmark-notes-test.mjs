import assert from 'node:assert/strict'
import { appendBookmark, noteMarkdown, parseBookmarks } from '../apps/desktop/src/features/watch/bookmarkNotes.ts'

const note = 'P1 [00:30] 第三\n\nP2 [01:00] 第二\n\nP1 [00:10] 第一'
assert.deepEqual(
  parseBookmarks(note, 1, 2).map((item) => [item.page, item.at, item.label]),
  [[1, 10_000, 'P1 0:10 第一'], [1, 30_000, 'P1 0:30 第三']],
  '多 P 只显示当前 P 并按时间排序',
)
assert.deepEqual(
  parseBookmarks(note, 2, 2).map((item) => item.label),
  ['P2 1:00 第二'],
  '其他分 P 的书签不能混进当前列表',
)
assert.deepEqual(
  parseBookmarks('P2 [00:10] 第二\n\nP1 [00:30] 第一\n\nP0 [00:05] 零\n\nP99 [00:08] 越界', null, 2, 2).map((item) => item.label),
  ['P1 0:30 第一', 'P2 0:10 第二'],
  '笔记编辑器传入 null 与最大分 P 时过滤越界分 P 并按分 P 与时间排序',
)
assert.equal(parseBookmarks('[00:10] 单 P', 1, 1)[0].label, '0:10 单 P', '单 P 不加前缀')
assert.equal(parseBookmarks('[00:10] 旧稿', 2, 2).length, 0, '多 P 旧时间码不能猜分 P')
assert.equal(parseBookmarks('[00:10] 旧稿', 1, 2).length, 0, '多 P 的 P1 也不能把旧时间码当成当前页')
assert.deepEqual(
  parseBookmarks('[00:10] 第一 [00:20] 第二', 1, 1).map((item) => item.at),
  [10_000, 20_000],
  '同一行的多个时间码都要成为书签',
)
assert.equal(parseBookmarks('APP2 [00:10] 非分 P', 1, 2).length, 0, 'APP2 不能被误认成 P2')

assert.equal(appendBookmark('', 30_000, 1, 1), '[0:30] ', '单 P 追加时间码')
assert.equal(
  appendBookmark('[00:10] 第一', 30_000, 2, 2),
  '[00:10] 第一\n\nP2 [0:30] ',
  '多 P 追加时保留原文和分 P',
)
assert.equal(appendBookmark('原文  ', 30_000, 1, 1), '原文  \n\n[0:30] ', '追加时保留原文末尾空格')

const markdown = noteMarkdown(
  { key: 'BV1BOOKMARK', title: '测试视频' },
  2,
  'P2 [00:30] 重点',
)
assert.match(markdown, /# 测试视频/)
assert.match(markdown, /BV：BV1BOOKMARK/)
assert.match(markdown, /分 P：2/)
assert.match(markdown, /P2 \[00:30\] 重点/)
assert.match(noteMarkdown({ key: 'BV1X', title: '<b>*标题' }, 1, '  原文  '), /# &lt;b&gt;\\\*标题/)

console.log('bookmark notes ok')
