export const HOT_CHANNELS = [
  { view: 'popular', label: '综合热门' },
  { view: 'ranking', label: '排行榜' },
  { view: 'weekly', label: '每周必看' },
  { view: 'precious', label: '入站必刷' },
] as const

export type HotChannel = (typeof HOT_CHANNELS)[number]['view']
