// 评论区「课代表 / 空降坐标」提炼单元测试：直接用 Node 类型剥离跑真实模块。
import assert from 'node:assert/strict'
import {
  AIRDROP_CUE_PATTERN,
  MAX_AIRDROP_CHIPS,
  extractCommentAirdrop,
} from '../apps/desktop/src/features/culture/commentAirdrop.ts'

const singlePage = [{ no: 1, duration_ms: 300_000 }]
const multiPages = [
  { no: 1, duration_ms: 200_000 },
  { no: 2, duration_ms: 180_000 },
]

// 1. 空评论、空分 P、无时间点、单时间点无提示词均返回 null
assert.equal(extractCommentAirdrop([], singlePage), null)
assert.equal(
  extractCommentAirdrop(
    [{ id: '1', author: '课代表', text: '00:30 前奏\n01:20 副歌', likes: 99 }],
    [],
  ),
  null,
)
assert.equal(
  extractCommentAirdrop(
    [
      { id: '1', author: '路人甲', text: '好听，循环一整天', likes: 120 },
      { id: '2', author: '路人乙', text: '01:15 这句唱得真稳', likes: 80 },
    ],
    singlePage,
  ),
  null,
)

// 2. 课代表（>=2 有效时间点）优先于高赞单点空降；同类按点赞最高选
{
  const result = extractCommentAirdrop(
    [
      { id: 'a1', author: '热心空降员', text: '空降 01:30 正片开始', likes: 888 },
      { id: 'r1', author: '小课代表', text: '00:20 前奏\n01:30 副歌', likes: 25 },
      { id: 'r2', author: '大课代表', text: '00:15 开头\n01:10 进副歌\n02:05 间奏\n02:40 尾奏\n03:10 彩蛋', likes: 160 },
    ],
    singlePage,
  )
  assert.ok(result !== null)
  assert.equal(result.kind, 'rep')
  assert.equal(result.commentId, 'r2')
  assert.equal(result.author, '大课代表')
  assert.equal(result.totalAnchors, 5)
  assert.equal(result.chips.length, MAX_AIRDROP_CHIPS)
  assert.deepEqual(
    result.chips.map((c) => ({ ms: c.ms, token: c.token, label: c.label })),
    [
      { ms: 15_000, token: '00:15', label: '开头' },
      { ms: 70_000, token: '01:10', label: '进副歌' },
      { ms: 125_000, token: '02:05', label: '间奏' },
      { ms: 160_000, token: '02:40', label: '尾奏' },
    ],
  )
  assert.equal(result.anchors.length, 5)
}

// 3. 无课代表时回退到点赞最高的单点 + 提示词空降坐标（覆盖全部 7 个提示词）
for (const cue of ['空降', '指路', '正片', '高能', '副歌', '开始', '跳过']) {
  assert.ok(AIRDROP_CUE_PATTERN.test(cue), `提示词应匹配: ${cue}`)
  const hit = extractCommentAirdrop(
    [
      { id: 'low', author: '甲', text: `${cue} 00:45`, likes: 5 },
      { id: 'high', author: '乙', text: `01:20 ${cue}片段`, likes: 42 },
    ],
    singlePage,
  )
  assert.ok(hit !== null)
  assert.equal(hit.kind, 'airdrop')
  assert.equal(hit.commentId, 'high')
  assert.equal(hit.chips.length, 1)
  assert.equal(hit.chips[0].ms, 80_000)
  assert.equal(hit.chips[0].label, `${cue}片段`)
}

// 4. 超出视频时长的时间点会被拒绝；多点中超时的剔除后若仅剩 1 个且带提示词则降级为 airdrop
{
  assert.equal(
    extractCommentAirdrop(
      [{ id: 'over', author: '超时', text: '空降 08:30 正片开始', likes: 500 }],
      singlePage,
    ),
    null,
  )
  assert.equal(
    extractCommentAirdrop(
      [{ id: 'one-valid-no-cue', author: '甲', text: '01:00 好听\n09:00 不存在', likes: 50 }],
      singlePage,
    ),
    null,
  )
  const degraded = extractCommentAirdrop(
    [{ id: 'degraded', author: '乙', text: '01:00 正片开始\n09:00 超出时长', likes: 50 }],
    singlePage,
  )
  assert.ok(degraded !== null)
  assert.equal(degraded.kind, 'airdrop')
  assert.equal(degraded.chips.length, 1)
  assert.equal(degraded.chips[0].ms, 60_000)
}

// 5. 多 P 分集标记、分组标题、越界分 P 与本稿/他稿时间链接
{
  const multi = extractCommentAirdrop(
    [
      {
        id: 'm1',
        author: '多P课代表',
        text: 'P1 03:20 正片演示\nP2 02:30 对照演示\nP2 03:20 超出P2时长\nP3 01:00 不存在的分P',
        likes: 30,
      },
    ],
    multiPages,
    'BV1test',
  )
  assert.ok(multi !== null)
  assert.equal(multi.kind, 'rep')
  assert.equal(multi.totalAnchors, 2)
  assert.deepEqual(
    multi.chips.map((c) => ({ page: c.page, ms: c.ms, label: c.label })),
    [
      { page: 1, ms: 200_000, label: '正片演示' },
      { page: 2, ms: 150_000, label: '对照演示' },
    ],
  )

  const grouped = extractCommentAirdrop(
    [{ id: 'g1', author: '分组课代表', text: 'P2\n00:30 前奏\n01:15 副歌', likes: 12 }],
    multiPages,
  )
  assert.ok(grouped !== null)
  assert.equal(grouped.kind, 'rep')
  assert.deepEqual(
    grouped.chips.map((c) => ({ page: c.page, ms: c.ms, label: c.label })),
    [
      { page: 2, ms: 30_000, label: '前奏' },
      { page: 2, ms: 75_000, label: '副歌' },
    ],
  )

  // 多 P 下未标页码但超过所有分 P 时长的时间点应被拒绝
  assert.equal(
    extractCommentAirdrop(
      [{ id: 'over-all', author: '丙', text: '空降 05:00 正片', likes: 20 }],
      multiPages,
    ),
    null,
  )

  // 同稿链接计入有效空降，他稿链接被忽略
  const linkHit = extractCommentAirdrop(
    [
      { id: 'other', author: '他稿', text: '空降 https://www.bilibili.com/video/BV2other/?p=1&t=60', likes: 999 },
      { id: 'own', author: '本稿', text: '指路 https://www.bilibili.com/video/BV1test/?p=2&t=75 高能片段', likes: 15 },
    ],
    multiPages,
    'BV1test',
  )
  assert.ok(linkHit !== null)
  assert.equal(linkHit.kind, 'airdrop')
  assert.equal(linkHit.commentId, 'own')
  assert.equal(linkHit.chips[0].page, 2)
  assert.equal(linkHit.chips[0].ms, 75_000)
}

// 6. 同条评论重复写同一时间点不应被误判为课代表
{
  const dup = extractCommentAirdrop(
    [{ id: 'dup', author: '复读机', text: '空降 01:20，记住 01:20 别错过', likes: 66 }],
    singlePage,
  )
  assert.ok(dup !== null)
  assert.equal(dup.kind, 'airdrop')
  assert.equal(dup.chips.length, 1)
}

console.log('comment airdrop ok')
