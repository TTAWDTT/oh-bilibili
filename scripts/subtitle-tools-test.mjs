import assert from 'node:assert/strict'
import { filterCues, splitMatches, subtitleLanguage, toBilingualSrt, toPlainText, toSrt } from '../apps/desktop/src/features/watch/subtitleTools.ts'

const cues = [
  { at_ms: 0, end_ms: 2400, text: '预览字幕第一句' },
  { at_ms: 62_345, end_ms: 65_000, text: 'Hello World 第二句' },
  { at_ms: 3_600_000, end_ms: 3_601_500, text: '第三句' },
]

const srt = toSrt(cues)
assert.equal(
  srt,
  '1\r\n00:00:00,000 --> 00:00:02,400\r\n预览字幕第一句\r\n' +
    '\r\n2\r\n00:01:02,345 --> 00:01:05,000\r\nHello World 第二句\r\n' +
    '\r\n3\r\n01:00:00,000 --> 01:00:01,500\r\n第三句\r\n',
  'SRT 序号从 1 起，时间码 HH:MM:SS,mmm，块之间空一行',
)
assert.equal(srt.replace(/\r\n/g, '').includes('\n'), false, 'SRT 行尾只用 CRLF')
assert.equal(toSrt([]), '', '没有台词时是空文件')
assert.equal(
  toSrt([{ at_ms: 0, end_ms: 1000, text: '第一行\n\n第二行' }]),
  '1\r\n00:00:00,000 --> 00:00:01,000\r\n第一行 第二行\r\n',
  '台词里的空行不能拆成两个 SRT 块',
)
assert.equal(
  toSrt([{ at_ms: 5000, end_ms: undefined, text: '缺结束时间' }]),
  '1\r\n00:00:05,000 --> 00:00:05,000\r\n缺结束时间\r\n',
  '缺 end_ms 时用 at_ms 兜底',
)

assert.equal(
  toSrt([{ at_ms: 999.6, end_ms: 1999.7, text: '小数毫秒进位' }]),
  '1\r\n00:00:01,000 --> 00:00:02,000\r\n小数毫秒进位\r\n',
  'SRT 时间码四舍五入后应正确进位到秒',
)
assert.equal(
  toSrt([{ at_ms: -500, end_ms: Number.NaN, text: '异常时间兜底' }]),
  '1\r\n00:00:00,000 --> 00:00:00,000\r\n异常时间兜底\r\n',
  '负数或 NaN 时间码应兜底为 00:00:00,000',
)

assert.equal(
  toPlainText(cues),
  '[00:00] 预览字幕第一句\n[01:02] Hello World 第二句\n[60:00] 第三句',
  '纯文本每行 [mm:ss] 台词',
)
assert.equal(toPlainText([]), '', '没有台词时是空文件')

assert.deepEqual(filterCues(cues, '第二句'), [cues[1]], '按关键词过滤')
assert.deepEqual(filterCues(cues, 'hello'), [cues[1]], '英文不分大小写')
assert.deepEqual(filterCues(cues, '  '), cues, '空关键词返回全部')
assert.deepEqual(filterCues(cues, '没有的词'), [], '没命中就是空')

assert.deepEqual(
  splitMatches('预览字幕第一句', '字幕'),
  [{ text: '预览', hit: false }, { text: '字幕', hit: true }, { text: '第一句', hit: false }],
  '按命中切段',
)
assert.deepEqual(
  splitMatches('Hello hello', 'HELLO'),
  [
    { text: 'Hello', hit: true },
    { text: ' ', hit: false },
    { text: 'hello', hit: true },
  ],
  '一处以上的命中各自标出',
)
assert.deepEqual(splitMatches('abc', ''), [{ text: 'abc', hit: false }], '空关键词不切')
assert.deepEqual(splitMatches('abc', 'x'), [{ text: 'abc', hit: false }], '没命中不切')
assert.deepEqual(splitMatches('字幕', '字幕'), [{ text: '字幕', hit: true }], '整句命中')

const early = { at_ms: 0, end_ms: 2000, text: '甲' }
const late = { at_ms: 2000, end_ms: 3000, text: '乙' }
const translation = [{ at_ms: 1000, end_ms: 4000, text: 'One\nline' }]
assert.equal(toBilingualSrt([early, late], translation, ''), [
  '1\r\n00:00:00,000 --> 00:00:01,000\r\n甲\r\n',
  '2\r\n00:00:01,000 --> 00:00:02,000\r\n甲\r\nOne line\r\n',
  '3\r\n00:00:02,000 --> 00:00:03,000\r\n乙\r\nOne line\r\n',
  '4\r\n00:00:03,000 --> 00:00:04,000\r\nOne line\r\n',
].join('\r\n'), '两轨分句不同或只有一轨说话时保留各自的时间')
assert.equal(toBilingualSrt([early, late], translation, '乙'),
  '1\r\n00:00:02,000 --> 00:00:03,000\r\n乙\r\nOne line\r\n', '只导出匹配的原文及同时出现的译文')
assert.equal(toBilingualSrt([early], translation, '丙'), '')
assert.equal(subtitleLanguage({ lan: 'ai-zh', label: 'AI 中文' }), subtitleLanguage({ lan: 'zh-CN', label: '中文' }))

console.log('subtitle tools ok')
