import assert from 'node:assert/strict'
import {
  HIGH_ENERGY_KEYWORDS,
  detectHighEnergyPeaks,
  extractDanmakuHotWords,
  findHighEnergyKeyword,
  formatPeakBadge,
} from '../apps/desktop/src/features/culture/highEnergy.ts'
import {
  computeActivityScore,
  countNoteMoments,
  formatListeningCard,
  formatListeningDuration,
  greetingForHour,
  listenerRank,
  listeningHabitFromHistory,
  pickTopArtist,
  topArtists,
  totalListeningMs,
} from '../apps/desktop/src/features/culture/biliCulture.ts'
import {
  MAX_AID,
  avToBv,
  bvToAv,
  formatJumpClock,
  parseBiliJumpTarget,
} from '../apps/desktop/src/features/culture/biliId.ts'
import {
  filterDanmaku,
  isLowSignalDanmaku,
} from '../apps/desktop/src/features/player/danmakuFilter.ts'

// 1. 高能关键词匹配：具体长词优先于短词
assert.equal(findHighEnergyKeyword('前方高能预警！！'), '前方高能')
assert.equal(findHighEnergyKeyword('高能来袭'), '高能')
assert.equal(findHighEnergyKeyword('空降 1:42'), '空降')
assert.equal(findHighEnergyKeyword('开口跪了'), '开口跪')
assert.equal(findHighEnergyKeyword('普通评论'), null)
assert.equal(findHighEnergyKeyword('   '), null)
assert.ok(HIGH_ENERGY_KEYWORDS.includes('爷青回'))
assert.ok(HIGH_ENERGY_KEYWORDS.includes('鸡皮疙瘩'))

// 2. 空数组与零/非法时长
assert.deepEqual(detectHighEnergyPeaks([], 0, 120_000), [])
assert.deepEqual(detectHighEnergyPeaks([{ at: 1000, text: '前方高能' }], 0, 0), [])
assert.deepEqual(detectHighEnergyPeaks([{ at: 1000, text: '前方高能' }], 0, -5000), [])
assert.deepEqual(detectHighEnergyPeaks([{ at: Number.NaN, text: '前方高能' }], 0, 60_000), [])

// 3. 平坦分布（每桶 3 条，无高能词）不应误报
{
  const flat = []
  for (let i = 0; i < 40; i += 1) {
    const base = i * 3000 + 200
    flat.push(
      { at: base, text: '好听' },
      { at: base + 100, text: '支持 UP' },
      { at: base + 200, text: '打卡' },
    )
  }
  assert.deepEqual(detectHighEnergyPeaks(flat, 0, 120_000), [])
}

// 4. 尖锐密度峰（>= 2.2x 中位数且 >= 5 条）
{
  const items = []
  for (let i = 0; i < 20; i += 1) {
    const base = i * 6000 + 100
    items.push({ at: base, text: '不错' }, { at: base + 50, text: '来了' })
  }
  // 在桶 104（~104s 处，duration=120s，每桶 1s，原本为空桶）集中塞入 6 条（6 >= 2.2 * 2 且 >= 5）
  for (let j = 0; j < 6; j += 1) {
    items.push({ at: 104_100 + j * 40, text: `这段太顶了 ${j}` })
  }
  const peaks = detectHighEnergyPeaks(items, 0, 120_000)
  assert.equal(peaks.length, 1)
  assert.equal(peaks[0].reason, 'density')
  assert.equal(peaks[0].label, '前方高能')
  assert.equal(peaks[0].count, 6)
  assert.equal(peaks[0].bucketIndex, 104)
  assert.equal(formatPeakBadge(peaks[0]), '前方高能 · 空降 1:44')
}

// 5. 关键词命中（即使条数少于 5）与密度+关键词优先合并
{
  const items = [
    { at: 10_200, text: '泪目了家人们' },
    { at: 60_200, text: '开口跪' },
    { at: 60_260, text: '鸡皮疙瘩起来了' },
    { at: 60_320, text: '副歌太稳' },
    { at: 60_380, text: '燃起来了' },
    { at: 60_420, text: '名场面' },
  ]
  const peaks = detectHighEnergyPeaks(items, 0, 120_000)
  assert.equal(peaks.length, 2)
  assert.equal(peaks[0].keyword, '泪目')
  assert.equal(peaks[0].reason, 'keyword')
  assert.equal(peaks[1].reason, 'both')
  assert.equal(peaks[1].count, 5)
  assert.ok(peaks[0].atMs < peaks[1].atMs, '结果应按时间升序排列')
}

// 6. 最小间距与最多 3 个高能点
{
  const items = []
  // 紧挨着的两个高能桶（间距小于默认 9 桶）应只保留一个
  for (let j = 0; j < 8; j += 1) {
    items.push({ at: 20_100 + j * 10, text: '前方高能' })
  }
  for (let j = 0; j < 6; j += 1) {
    items.push({ at: 22_100 + j * 10, text: '高能' })
  }
  // 另外三个充分分散的关键词/密度峰
  items.push(
    { at: 45_100, text: '爷青回' },
    { at: 75_100, text: '名场面' },
    { at: 105_100, text: '开口跪' },
  )
  const peaks = detectHighEnergyPeaks(items, 0, 120_000)
  assert.equal(peaks.length, 3)
  for (let i = 1; i < peaks.length; i += 1) {
    assert.ok(
      Math.abs(peaks[i].bucketIndex - peaks[i - 1].bucketIndex) >= 9,
      '相邻高能峰需满足最小间距',
    )
  }
  assert.ok(peaks.some((peak) => peak.reason === 'both' && peak.bucketIndex === 20))
}

// 7. 四个时段问候语覆盖 0..23
assert.equal(greetingForHour(5).period, 'morning')
assert.equal(greetingForHour(9).text, '早安，今天的耳机先给谁')
assert.equal(greetingForHour(11).period, 'morning')
assert.equal(greetingForHour(12).period, 'afternoon')
assert.equal(greetingForHour(15).text, '午后摸鱼，刷点好玩的')
assert.equal(greetingForHour(17).period, 'afternoon')
assert.equal(greetingForHour(18).period, 'evening')
assert.equal(greetingForHour(20).text, '下班路上，干杯')
assert.equal(greetingForHour(22).period, 'evening')
assert.equal(greetingForHour(23).period, 'night')
assert.equal(greetingForHour(2).text, '深夜戴好耳机，弹幕护体')
assert.equal(greetingForHour(4).period, 'night')
assert.equal(greetingForHour(-1).period, 'night')
assert.equal(greetingForHour(25).period, 'night')

// 8. 听歌称号阈值
assert.equal(listenerRank(-3).title, '初来乍到 · 干杯')
assert.equal(listenerRank(0).level, 1)
assert.equal(listenerRank(4).level, 1)
assert.equal(listenerRank(5).title, '弹幕新星')
assert.equal(listenerRank(19).level, 2)
assert.equal(listenerRank(20).title, '耳机常驻')
assert.equal(listenerRank(49).level, 3)
assert.equal(listenerRank(50).title, '深夜电台搭子')
assert.equal(listenerRank(99).level, 4)
assert.equal(listenerRank(100).title, '小电视守夜人')
assert.equal(listenerRank(150).progress, 1)
assert.equal(listenerRank(150).nextTitle, null)

// 9. 活跃分、书签计数、常听 UP 主与纯文本名片
const noteStats = countNoteMoments({
  BV1: '[01:24] 副歌开口跪\nP2 [1:02:03] 尾奏神仙',
  BV2: '纯文字记录',
  BV3: '   ',
})
assert.deepEqual(noteStats, { momentCount: 2, noteCount: 2 })
assert.equal(computeActivityScore({ historyCount: 10, playlistCount: 2, ...noteStats }), 22)
assert.equal(pickTopArtist([{ artist: 'UP甲' }, { artist: ' ' }, { artist: 'UP乙' }, { artist: 'UP甲' }]), 'UP甲')
assert.equal(pickTopArtist([{ artist: '' }, { artist: '未知' }]), null)

const cardText = formatListeningCard({
  historyCount: 12,
  playlistCount: 2,
  momentCount: 4,
  noteCount: 2,
  topArtist: '某音乐UP',
  rank: listenerRank(26),
})
assert.ok(cardText.includes('oh-bilibili · 我的小电视听歌名片'))
assert.ok(cardText.includes('称号：耳机常驻（Lv.3）'))
assert.ok(cardText.includes('已听/看投稿：12'))
assert.ok(cardText.includes('已建歌单：2'))
assert.ok(cardText.includes('名场面书签：4'))
assert.ok(cardText.includes('常听 UP 主：某音乐UP'))
assert.ok(cardText.includes('干杯'))

const guestText = formatListeningCard({
  historyCount: 0,
  playlistCount: 0,
  momentCount: 0,
  noteCount: 0,
  topArtist: null,
  rank: listenerRank(0),
})
assert.ok(guestText.includes('称号：初来乍到 · 干杯（Lv.1）'))
assert.ok(!guestText.includes('常听 UP 主'))

const cappedText = formatListeningCard({
  historyCount: 100,
  historyHasMore: true,
  playlistCount: 1,
  momentCount: 0,
  noteCount: 1,
  topArtist: null,
  rank: listenerRank(104),
})
assert.ok(cappedText.includes('已听/看投稿：100+'))
assert.ok(cappedText.includes('视频笔记：1'))

// 10. 弹幕热词提取（去重、过滤填充噪声、返回真实高密度爆发点、不伪造）
assert.deepEqual(extractDanmakuHotWords([]), [])
assert.deepEqual(
  extractDanmakuHotWords([
    { at: 1000, text: '哈哈哈哈' },
    { at: 1200, text: '哈哈' },
    { at: 1400, text: '111' },
    { at: 1600, text: '666' },
    { at: 1800, text: '???' },
    { at: 2000, text: '燃' },
    { at: 2200, text: '燃' },
    { at: 2400, text: '独一无二的话' },
  ]),
  [],
)
{
  const hot = extractDanmakuHotWords(
    [
      { at: 12_000, text: '神仙编曲' },
      { at: 58_000, text: '神仙编曲！' },
      { at: 59_500, text: '神仙编曲' },
      { at: 61_000, text: '神仙编曲' },
      { at: 30_000, text: '这段前方高能预警' },
      { at: 31_000, text: '前方高能' },
      { at: 32_000, text: '前方高能！' },
      { at: 80_000, text: '泪目了' },
      { at: 81_000, text: '泪目' },
      { at: 90_000, text: '全员起立' },
      { at: 91_000, text: '全员起立' },
      { at: 95_000, text: '副歌绝了' },
      { at: 96_000, text: '副歌太稳' },
      { at: 97_000, text: '哈哈哈哈哈' },
    ],
    3,
  )
  assert.equal(hot.length, 3)
  assert.equal(hot[0].word, '神仙编曲')
  assert.equal(hot[0].count, 4)
  assert.equal(hot[0].peakAtMs, 58_000)
  assert.equal(hot[1].word, '前方高能')
  assert.equal(hot[1].count, 3)
  assert.equal(hot[1].peakAtMs, 30_000)
  assert.ok(!hot.some((entry) => entry.word === '高能'), '子串应去重避免重复热词')
  assert.ok(hot.some((entry) => entry.word === '泪目' || entry.word === '全员起立' || entry.word === '副歌'))
}

// 11. 防刷屏护体：isLowSignalDanmaku 与 filterDanmaku 可选参数（默认行为不变）
for (const noise of ['', '   ', '?', '？', '???!', '。。。', '1', '6', '111', '666', '23333', '哈', '哈哈', '哈哈哈', '哈哈哈哈！', 'h', 'hhh', 'www', 'hahaha']) {
  assert.equal(isLowSignalDanmaku(noise), true, `应识别为刷屏噪声: ${JSON.stringify(noise)}`)
}
for (const signal of ['前方高能', '开口跪', '爷青回', 'GG', 'NB', 'awsl', '1:42', '空降 1:42', '燃', '神', '好听']) {
  assert.equal(isLowSignalDanmaku(signal), false, `应保留有效弹幕: ${JSON.stringify(signal)}`)
}
{
  const raw = [
    { at: 0, text: '???', mode: 1 },
    { at: 100, text: '哈哈哈', mode: 1 },
    { at: 200, text: '111', mode: 5 },
    { at: 300, text: '开口跪', mode: 1 },
    { at: 400, text: '剧透预警', mode: 4 },
  ]
  assert.equal(filterDanmaku(raw, [], []), raw, '默认调用必须保持原样返回')
  const shielded = filterDanmaku(raw, [], [], { spamShield: true })
  assert.deepEqual(shielded.map((x) => x.text), ['开口跪', '剧透预警'])
  const combined = filterDanmaku(raw, ['剧透'], [], { spamShield: true })
  assert.deepEqual(combined.map((x) => x.text), ['开口跪'])
}

// 12. 常听时段称号：empty / <3 / 四个时段 / 名片输出
const localAt = (hour, day = 1) => new Date(2026, 0, day, hour, 30, 0, 0).getTime()
assert.equal(listeningHabitFromHistory([]), null)
assert.equal(listeningHabitFromHistory([{ played_at: localAt(23, 1) }, { played_at: localAt(23, 2) }]), null)
assert.equal(
  listeningHabitFromHistory([
    { played_at: localAt(23, 1) },
    { played_at: null },
    { played_at: 0 },
    { played_at: Number.NaN },
    { played_at: localAt(1, 2) },
  ]),
  null,
)

const nightHabit = listeningHabitFromHistory([
  { played_at: localAt(23, 1) },
  { played_at: localAt(1, 2) },
  { played_at: localAt(3, 3) },
  { played_at: localAt(14, 4) },
])
assert.equal(nightHabit?.period, 'night')
assert.equal(nightHabit?.label, '深夜党')
assert.equal(nightHabit?.count, 3)
assert.equal(nightHabit?.total, 4)
assert.equal(nightHabit?.share, 0.75)

assert.equal(
  listeningHabitFromHistory([
    { played_at: localAt(7, 1) },
    { played_at: localAt(8, 2) },
    { played_at: localAt(10, 3) },
  ])?.label,
  '早八搭子',
)
assert.equal(
  listeningHabitFromHistory([
    { played_at: localAt(12, 1) },
    { played_at: localAt(15, 2) },
    { played_at: localAt(17, 3) },
  ])?.label,
  '午后摸鱼人',
)
assert.equal(
  listeningHabitFromHistory([
    { played_at: localAt(18, 1) },
    { played_at: localAt(20, 2) },
    { played_at: localAt(22, 3) },
  ])?.label,
  '黄金档玩家',
)

const habitCardText = formatListeningCard({
  historyCount: 4,
  playlistCount: 1,
  momentCount: 0,
  noteCount: 0,
  topArtist: null,
  rank: listenerRank(7),
  habit: nightHabit,
})
assert.ok(habitCardText.includes('常听时段：深夜党（75%）'))
assert.ok(!cardText.includes('常听时段：'), '无时段数据时不应输出伪造时段')

// 13. 离线 AV/BV 互转：官方向量、BigInt 边界与非法/溢出拒绝
const AV_BV_VECTORS = [
  [2, 'BV1xx411c7mD'],
  [170001, 'BV17x411w7KC'],
  [455017605, 'BV1Q541167Qg'],
]
for (const [aid, bvid] of AV_BV_VECTORS) {
  assert.equal(avToBv(aid), bvid, `av${aid} 应转换为 ${bvid}`)
  assert.equal(avToBv(BigInt(aid)), bvid, `BigInt av${aid} 应转换为 ${bvid}`)
  assert.equal(bvToAv(bvid), aid, `${bvid} 应还原为 av${aid}`)
}
{
  const maxValidAid = MAX_AID - 1n
  const maxBv = avToBv(maxValidAid)
  assert.ok(maxBv && maxBv.startsWith('BV1') && maxBv.length === 12)
  assert.equal(bvToAv(maxBv), Number(maxValidAid))
}
for (const badAid of [0, -1, -170001, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER, 0n, -5n, MAX_AID, MAX_AID + 1n]) {
  assert.equal(avToBv(badAid), null, `非法/溢出 aid 应返回 null: ${String(badAid)}`)
}
for (const badBv of ['', 'BV1xx411c7m', 'BV1xx411c7mDD', 'BV2xx411c7mD', 'bv1xx411c7mD', 'BV1Mk4y11000', 'BV1000000000', 'BV1IIIIIIIII', 'BV1FFFFFFFFF', 'BV1fffffffff']) {
  assert.equal(bvToAv(badBv), null, `非法 BV 应返回 null: ${JSON.stringify(badBv)}`)
}

// 14. formatJumpClock 与 parseBiliJumpTarget：裸 ID、P2 01:23、分享文案与恶意域名拦截
assert.equal(formatJumpClock(0), '00:00')
assert.equal(formatJumpClock(15_000), '00:15')
assert.equal(formatJumpClock(83_000), '01:23')
assert.equal(formatJumpClock(3_723_000), '1:02:03')
assert.equal(formatJumpClock(-100), '00:00')
assert.equal(formatJumpClock(Number.NaN), '00:00')

assert.deepEqual(parseBiliJumpTarget('BV1xx411c7mD'), { bvid: 'BV1xx411c7mD', aid: 2 })
assert.deepEqual(parseBiliJumpTarget('av2'), { bvid: 'BV1xx411c7mD', aid: 2, fromAv: true })
assert.deepEqual(parseBiliJumpTarget('AV170001'), { bvid: 'BV17x411w7KC', aid: 170001, fromAv: true })
assert.deepEqual(parseBiliJumpTarget('av2 0:15'), { bvid: 'BV1xx411c7mD', aid: 2, fromAv: true, atMs: 15_000 })
assert.deepEqual(parseBiliJumpTarget('av170001 P2 01:23'), {
  bvid: 'BV17x411w7KC',
  aid: 170001,
  fromAv: true,
  page: 2,
  atMs: 83_000,
})
assert.deepEqual(parseBiliJumpTarget('BV17x411w7KC 1:02:03 p3'), {
  bvid: 'BV17x411w7KC',
  aid: 170001,
  page: 3,
  atMs: 3_723_000,
})
assert.deepEqual(parseBiliJumpTarget('av170001?p=2&t=83'), {
  bvid: 'BV17x411w7KC',
  aid: 170001,
  fromAv: true,
  page: 2,
  atMs: 83_000,
})
assert.deepEqual(parseBiliJumpTarget('av2 1：23'), {
  bvid: 'BV1xx411c7mD',
  aid: 2,
  fromAv: true,
  atMs: 83_000,
})
assert.deepEqual(parseBiliJumpTarget('https://www.bilibili.com/video/av170001/?p=2&t=83&spm_id_from=333.337'), {
  bvid: 'BV17x411w7KC',
  aid: 170001,
  fromAv: true,
  page: 2,
  atMs: 83_000,
})
assert.deepEqual(parseBiliJumpTarget('bilibili.com/video/BV1Q541167Qg?t=12.5'), {
  bvid: 'BV1Q541167Qg',
  aid: 455017605,
  atMs: 12_500,
})
assert.deepEqual(
  parseBiliJumpTarget('【经典现场】 https://m.bilibili.com/video/BV1Q541167Qg?p=2&t=83&vd_source=test'),
  { bvid: 'BV1Q541167Qg', aid: 455017605, page: 2, atMs: 83_000 },
)
assert.deepEqual(
  parseBiliJumpTarget('《晴天》 P2 01:23 https://www.bilibili.com/video/BV17x411w7KC?p=2&t=83'),
  { bvid: 'BV17x411w7KC', aid: 170001, page: 2, atMs: 83_000 },
)
assert.deepEqual(parseBiliJumpTarget('https://www.bilibili.com/video/BV1Mk4y11000?p=2&t=77'), {
  bvid: 'BV1Mk4y11000',
  page: 2,
  atMs: 77_000,
})

for (const rejected of [
  '',
  '   ',
  '晴天',
  'av0',
  'av999999999999999999',
  'av2 P0',
  'av2 1:65',
  'av170001 鬼畜全明星',
  'BV1xx411c7mD 原曲',
  'https://evil.bilibili.com/video/BV1xx411c7mD',
  'https://bilibili.com.evil.com/video/BV1xx411c7mD',
  'https://example.org/video/av170001',
  '【标题】 https://evil.bilibili.com/video/BV1xx411c7mD?t=83',
  'https://evil.com/redirect?url=https://www.bilibili.com/video/BV1xx411c7mD',
  'https://evil.com https://www.bilibili.com/video/BV1xx411c7mD',
  'https://user:pass@www.bilibili.com/video/BV1xx411c7mD',
  'javascript:alert("https://www.bilibili.com/video/BV1xx411c7mD")',
  'ftp://www.bilibili.com/video/BV1xx411c7mD',
]) {
  assert.equal(parseBiliJumpTarget(rejected), null, `应拒绝非法或恶意输入: ${JSON.stringify(rejected)}`)
}

// 15. totalListeningMs、formatListeningDuration 与 topArtists
assert.equal(totalListeningMs([]), 0)
assert.equal(formatListeningDuration(0), null)
assert.equal(formatListeningDuration(59_999), null)
assert.equal(formatListeningDuration(60_000), '已陪伴 1 分钟')
assert.equal(formatListeningDuration(3_600_000), '已陪伴 1 小时')
assert.equal(formatListeningDuration(5_400_000), '已陪伴 1 小时 30 分')
assert.equal(formatListeningDuration(Number.NaN), null)

{
  const ms = totalListeningMs([
    { position_ms: 120_000, page_duration_ms: 90_000, track: { duration_ms: 300_000 } }, // 按分 P 夹紧到 90s
    { position_ms: 500_000, page_duration_ms: null, track: { duration_ms: 180_000 } }, // 按稿件夹紧到 180s
    { position_ms: 30_000, track: { duration_ms: null } }, // 无时长时直接计 30s
    { position_ms: -5000, track: { duration_ms: 100_000 } }, // 负数忽略
    { position_ms: Number.NaN, track: { duration_ms: 100_000 } }, // NaN 忽略
    { position_ms: Number.POSITIVE_INFINITY, track: { duration_ms: 100_000 } }, // Infinity 忽略
    { position_ms: 0, track: { duration_ms: 100_000 } },
  ])
  assert.equal(ms, 300_000)
  assert.equal(formatListeningDuration(ms), '已陪伴 5 分钟')

  // 无有效时长但 position_ms 损坏极大时夹紧到 24 小时上限
  assert.equal(totalListeningMs([{ position_ms: 9_999_999_999_999 }]), 24 * 60 * 60 * 1000)

  const durationCard = formatListeningCard({
    historyCount: 3,
    playlistCount: 1,
    momentCount: 0,
    noteCount: 0,
    topArtist: null,
    rank: listenerRank(6),
    listeningMs: 5_400_000,
  })
  assert.ok(durationCard.includes('已陪伴 1 小时 30 分'))
  assert.ok(!cardText.includes('已陪伴 '), '未传 listeningMs 时不应输出陪伴时长')
}

{
  const ranked = topArtists(
    [
      { track: { artist: '未知', up_mid: 1 } },
      { track: { artist: '未知 UP 主', up_mid: 2 } },
      { track: { artist: '  ', up_mid: 3 } },
      { track: { artist: '周杰伦', up_mid: null } },
      { track: { artist: '周深', up_mid: 202 } },
      { track: { artist: '陈奕迅', up_mid: 303 } },
      { track: { artist: '周杰伦', up_mid: 101 } }, // 后续条目补回合法 up_mid
      { track: { artist: '周深', up_mid: 202 } },
      { track: { artist: '林俊杰', up_mid: 0 } }, // 非法 mid=0 应规范为 null
    ],
    3,
  )
  assert.deepEqual(ranked, [
    { name: '周杰伦', mid: 101, count: 2 },
    { name: '周深', mid: 202, count: 2 },
    { name: '陈奕迅', mid: 303, count: 1 },
  ])
  assert.deepEqual(topArtists([{ artist: '林俊杰', up_mid: -5 }], 3), [
    { name: '林俊杰', mid: null, count: 1 },
  ])
  assert.deepEqual(topArtists([{ artist: '周杰伦', up_mid: 1 }], 0), [])
}

console.log('bili culture ok')
