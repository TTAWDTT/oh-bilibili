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

// 9. 三元分支内部的 + 拼接不应被错误提成无条件基类（运算符优先级回归）
const ternaryPlusValid = `
export function TernaryPlus({ on }: { on: boolean }) {
  return <div className={on ? "bg-[var(--accent)]" : "bg-black/50 " + "text-white"} />
}
`
assert.deepEqual(auditSource(ternaryPlusValid, 'features/demo/TernaryPlus.tsx'), [], '三元分支内 + 拼接不应误报')

// 10. data-type、属性值里的 type=、以及 JSX 文本单引号后的 <button> 必须被准确检出
const buttonEdgeCases = `
export function ButtonEdge({ setUrl }: { setUrl: (u: string) => void }) {
  return (
    <div>
      <p>Don't click</p>
      <button data-type="primary">坏按钮1</button>
      <button onClick={() => setUrl("?type=1")}>坏按钮2</button>
    </div>
  )
}
`
assert.equal(
  auditSource(buttonEdgeCases, 'features/demo/ButtonEdge.tsx').filter((f) => f.rule === '<button> 缺少显式 type 属性').length,
  2,
  'data-type、属性值里的 type= 和撇号后的裸 <button> 都必须检出',
)

// 11. 注释、字符串、模板与正则中的伪 className 和伪 <button> 不得误报，而含 spread 的缺 type <button> 仍应检出
const literalNoise = `
// <button>注释里的伪标签</button>
// className="bg-[var(--accent)] text-white"
const str = '<button>字符串</button>'
const tpl = \`className="bg-[var(--accent)] text-white"\`
const re = /<button className="bg-[var(--accent)] text-white">/
export function SpreadDemo(props: Record<string, unknown>) {
  return (
    <div>
      {/<button/.test(str) ? null : <span className={\`base \${'ok'}\`} />}
      <button {...props} data-type="primary">缺 type</button>
      <button {...props} type="button">有 type</button>
    </div>
  )
}
`
assert.equal(extractClassNameBlocks(literalNoise).length, 1, '注释、字符串、模板、正则内的伪 className 应被跳过')
assert.equal(
  auditSource(literalNoise, 'features/demo/SpreadDemo.tsx').filter((f) => f.rule === '<button> 缺少显式 type 属性').length,
  1,
  '仅应检出缺少显式 type 的原生 <button {...props}>',
)

console.log('ui-audit: all passed')
