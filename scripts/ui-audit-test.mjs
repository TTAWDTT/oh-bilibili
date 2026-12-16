import assert from 'node:assert/strict'
import { auditSource, extractClassNameBlocks } from './ui-audit.mjs'

// 1. 模板字面量内含 ${...} 且跨行时必须被完整提取并捕获违规
const templateViolation = `
export function Demo({ failed }: { failed: boolean }) {
  return (
    <button
      type="button"
      className={\`t mt-1.5 h-7 rounded px-3 text-white \${
        failed ? 'bg-[var(--danger)]' : 'bg-[var(--accent)]'
      }\`}
    />
  )
}
`
assert.equal(extractClassNameBlocks(templateViolation).length, 1, '应提取完整模板字面量 className')
assert.ok(
  auditSource(templateViolation, 'features/demo/Demo.tsx').some((f) => f.rule === '主题色实心背景 + 固定白字'),
  '模板字面量无条件 text-white + 条件主题背景应被检出',
)

// 2. 嵌套模板字面量后的后续 className 不能被吞掉
const nestedTemplates = `
export function Multi({ a, b }: { a: boolean; b: boolean }) {
  return (
    <div>
      <span className={\`base \${a ? \`inner \${b ? 'foo' : 'bar'}\` : 'baz'}\`} />
      <span className="text-white bg-[var(--accent)]" />
    </div>
  )
}
`
assert.equal(extractClassNameBlocks(nestedTemplates).length, 2, '嵌套模板字面量不能吞掉后续 className')
assert.equal(auditSource(nestedTemplates, 'features/demo/Multi.tsx').length, 1)

// 3. 数组 .join(' ') 的无条件基类包含 Tailwind 变体冒号（disabled:opacity-40）时，仍视为无条件基类
const arrayWithVariantColon = `
export function Pill({ active }: { active: boolean }) {
  return (
    <button
      type="button"
      className={[
        't press disabled:opacity-40 text-white',
        active ? 'bg-[var(--accent)]' : 'bg-black/50',
      ].join(' ')}
    />
  )
}
`
assert.ok(
  auditSource(arrayWithVariantColon, 'features/demo/Pill.tsx').some((f) => f.rule === '主题色实心背景 + 固定白字'),
  '含 Tailwind 变体冒号的无条件基类不应被误判为条件分支',
)

// 4. 合法的三元分支（一边是主题色配 --accent-on-fill，另一边是深底白字）不得误报
const validTernary = `
export function RankBadge({ rank }: { rank: number }) {
  return (
    <span
      className={\`num px-1.5 \${
        rank === 1
          ? 'bg-[var(--accent-fill)] text-[var(--accent-on-fill)]'
          : 'bg-black/55 text-white'
      }\`}
    />
  )
}
`
assert.deepEqual(auditSource(validTernary, 'features/demo/RankBadge.tsx'), [], '互斥三元分支不应误报')

// 5. 常规深底白字 + hover 主题色配 --accent-on-fill 不得误报；但 hover 主题色配 hover:text-white 必须检出
const validHover = `<button type="button" className="bg-black/75 text-white hover:bg-[var(--accent-fill)] hover:text-[var(--accent-on-fill)]" />`
assert.deepEqual(auditSource(validHover, 'features/demo/ValidHover.tsx'), [], 'hover 变体不应与非 hover text-white 交叉误报')

const badHover = `<button type="button" className="text-[var(--text-2)] hover:bg-[var(--accent-fill)] hover:text-white" />`
assert.ok(
  auditSource(badHover, 'features/demo/BadHover.tsx').some((f) => f.rule === '悬停主题色实心背景 + 悬停固定白字'),
  'hover 主题色背景 + hover:text-white 应被检出',
)

// 6. ui-audit-ok 注释可显式放过
const markedOk = `
/* ui-audit-ok: 特殊深底演示 */
<button type="button" className="bg-[var(--accent)] text-white" />
`
assert.deepEqual(auditSource(markedOk, 'features/demo/Marked.tsx'), [], 'ui-audit-ok 注释应放过该块')

// 7. + 号字符串拼接的 className 也能被拆分审计
const plusConcat = `
export function PlusDemo({ on }: { on: boolean }) {
  return <button type="button" className={'text-white ' + (on ? 'bg-[var(--accent)]' : 'bg-black/50')} />
}
`
assert.ok(
  auditSource(plusConcat, 'features/demo/PlusDemo.tsx').some((f) => f.rule === '主题色实心背景 + 固定白字'),
  '+ 号拼接的无条件 text-white + 条件主题色背景应被检出',
)

// 8. 缺少显式 type 属性的 <button> 必须被拦截（包含多行与箭头函数 onClick）
const untypedButton = `
export function BadButton() {
  return <button onClick={() => console.log('x')}>点我</button>
}
`
assert.ok(
  auditSource(untypedButton, 'features/demo/BadButton.tsx').some((f) => f.rule === '<button> 缺少显式 type 属性'),
  '缺少 type 的 <button> 应被检出',
)
const typedButton = `
export function GoodButton() {
  return <button onClick={() => console.log('x')} type="button">点我</button>
}
`
assert.deepEqual(auditSource(typedButton, 'features/demo/GoodButton.tsx'), [], '带 type 的 <button> 不应误报')

console.log('ui-audit: all passed')
