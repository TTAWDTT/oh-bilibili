/**
 * 等级颜色沿用 B 站 `level.png` 的顺序：
 * LV0/1 灰、LV2 薄荷绿、LV3 浅蓝、LV4 蜜桃橙、LV5 橙、LV6 红、LV7 品红、LV8 紫、LV9 黑。
 */
const COLORS = [
  '#bfbfbf',
  '#bfbfbf',
  '#95ddb2',
  '#92d1e5',
  '#ffb37c',
  '#f09f67',
  '#f28b8e',
  '#d88edf',
  '#841cf9',
  '#151515',
]

export function LevelBadge({ level }: { level: number }) {
  if (level <= 0) return null
  return (
    <span
      className="shrink-0 rounded-[3px] px-1.5 text-[11.5px] font-semibold leading-[18px]"
      style={{ background: COLORS[level] ?? COLORS[0], color: level === 8 || level === 9 ? '#fff' : '#0d1419' }}
      title={`LV${level}`}
    >
      LV{level}
    </span>
  )
}
