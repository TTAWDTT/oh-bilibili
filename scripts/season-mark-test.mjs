// 合集书脊标记：用真实模块跑断言，覆盖稿数去重、当前稿兜底与损坏数据。
const store = new Map()
globalThis.localStorage = {
  get length() { return store.size },
  key: (index) => [...store.keys()][index] ?? null,
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, value),
  removeItem: (key) => store.delete(key),
}
const { seasonLabel, rememberSeason, readSeasonMark } =
  await import('../apps/desktop/src/features/tracks/seasonMark.ts')

let failed = 0
function check(name, ok) {
  if (ok) console.log(`ok   ${name}`)
  else {
    failed += 1
    console.error(`FAIL ${name}`)
  }
}

check('没有标记不显示', seasonLabel(null) === null)
check('有稿数写「合集 · N 稿」', seasonLabel({ id: 1, title: '收藏', count: 12 }) === '合集 · 12 稿')
check('稿数为 0 时退回「合集」', seasonLabel({ id: 1, title: '收藏', count: 0 }) === '合集')
check('单稿合集仍按稿数写', seasonLabel({ id: 1, title: '收藏', count: 1 }) === '合集 · 1 稿')

// 目录里没有当前稿时也要写进去，否则这张卡永远没有「所属合集」入口。
rememberSeason(
  {
    id: 7,
    work_count: null,
    title: '文物修复系列',
    episodes: [
      { key: 'BVother', title: '别集', cover: null, duration_ms: 1000, views: null, current: false },
    ],
  },
  'BVcurrent',
)
check('当前稿被补进合集标记', readSeasonMark('BVcurrent')?.id === 7)
check('不完整目录只标合集身份', seasonLabel(readSeasonMark('BVcurrent')) === '合集')
check('目录里的其它集同样被标记', readSeasonMark('BVother')?.id === 7)
check('没有目录时不写', (() => { rememberSeason(null, 'BVx'); return readSeasonMark('BVx') === null })())

// 损坏数据不能崩，也不该画出一个假书脊。
store.set('oh-bilibili:season-of:BVbroken', '{not json')
check('损坏的标记当没有', readSeasonMark('BVbroken') === null)
store.set('oh-bilibili:season-of:BVhalf', JSON.stringify({ id: 1 }))
check('缺稿数的标记当没有', readSeasonMark('BVhalf') === null)
rememberSeason(
  {
    id: 9,
    work_count: 250,
    title: '超大合集',
    episodes: Array.from({ length: 220 }, (_, index) => ({
      key: `BVcap${index}`,
      title: `第 ${index} 集`,
      cover: null,
      duration_ms: 1000,
      views: null,
      current: index === 0,
    })),
  },
  'BVcap0',
)
const cappedCount = [...store.keys()].filter((k) => k.startsWith('oh-bilibili:season-of:')).length
check('合集标记数量受缓存上限约束', cappedCount <= 200)
check('超长合集截断后仍保留当前观看集标记', readSeasonMark('BVcap0')?.id === 9)

// 再看一个无关稿件时，应淘汰最先写入的其它集而不是 current
rememberSeason(
  {
    id: 10,
    work_count: 1,
    title: '单集',
    episodes: [{ key: 'BVother2', title: '单集', cover: null, duration_ms: 1000, views: null, current: true }],
  },
  'BVother2',
)
check('后续新增合集标记不应优先淘汰 current', readSeasonMark('BVcap0')?.id === 9)

// 批量写入中途触发配额上限时，兜底仍保留当前观看集标记
store.clear()
const origSetItem = globalThis.localStorage.setItem
globalThis.localStorage.setItem = (key, value) => {
  if (store.size >= 2) {
    const err = new Error('QuotaExceededError')
    err.name = 'QuotaExceededError'
    throw err
  }
  store.set(key, value)
}
rememberSeason(
  {
    id: 11,
    work_count: 4,
    title: '配额受限合集',
    episodes: ['BVq1', 'BVq2', 'BVq3'].map((key) => ({ key, title: key, cover: null, duration_ms: 1000, views: null, current: false })),
  },
  'BVqcur',
)
globalThis.localStorage.setItem = origSetItem
check('配额中途耗尽时仍兜底保留当前观看集标记', readSeasonMark('BVqcur')?.id === 11)

if (failed > 0) process.exit(1)
console.log('season mark ok')
