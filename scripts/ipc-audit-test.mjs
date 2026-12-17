#!/usr/bin/env node
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { auditIpc, extractCalledCommands } from './ipc-audit.mjs'

const root = path.resolve(import.meta.dirname, '..')

// 1. 嵌套泛型、函数类型、直接 invoke，并跳过注释和字符串字面量里的伪调用
{
  const ipcSrc = `
    async function call<T>(command: string, args: Record<string, unknown>): Promise<T> {
      return invoke<T>(command, args)
    }
    const hint = "call('not_a_command')"
    export const a = () => call<Record<string, WatchProgress>>('watch_progress', {})
    export const b = () => invoke<Health>('health')
    export const c = () => call<(x: number) => Promise<Map<string, Array<number>>>>('nested_arrow', {})
    // call<void>('commented_out', {})
    export const d = () => call('no_generic', {})
  `
  const called = [...extractCalledCommands(ipcSrc)].sort()
  assert.deepEqual(called, ['health', 'nested_arrow', 'no_generic', 'watch_progress'])
}

const baseFixture = {
  ipcSrc: `
    export const a = () => call<Record<string, WatchProgress>>('watch_progress', {})
    export const b = () => call<void>('queue_restore_progress', {})
    export const c = () => invoke<Health>('health')
  `,
  libSrc: `
    const CHANNEL: &str = "bilimusic://event";
    struct Health { version: &'static str }
    #[tauri::command(rename_all = "snake_case")]
    fn watch_progress(_state: tauri::State<'_, Arc<Engine>>) {}
    #[tauri::command(rename_all = "snake_case")]
    fn queue_restore_progress(_state: tauri::State<'_, Arc<Engine>>) {}
    #[tauri::command]
    fn health(_state: tauri::State<'_, Arc<Engine>>) {}
    const RAW: &str = r#"contains // and ' and /*"#;
    fn run() {
      tauri::generate_handler![
        // keep sorted alphabetically
        watch_progress,
        queue_restore_progress,
        #[cfg(not(test))]
        commands::health,
      ]
    }
  `,
  mockSrc: `
    function clean(s: string) {
      return s.replace(/[/\\\\:*?"<>|\\u0000-\\u001f]/g, '-')
    }
    switch (cmd) {
      case 'watch_progress': return {}
      case 'health': return { ok: true }
    }
  `,
  mockPlayerSrc: `
    switch (cmd) {
      case 'queue_restore_progress': return null
    }
  `,
  contractSrc: `export const EVENT_CHANNEL = 'bilimusic://event'`,
}

// 2. 带 Rust 生命周期、原始字符串、路径限定 handler、#[cfg]、以及含引号的 JS 正则时仍能通过
{
  const res = auditIpc(baseFixture)
  assert.equal(res.ok, true, res.errors.join('\n'))
  assert.equal(res.called.size, 3)
}

// 3. Rust 生命周期之后把 handler 注释掉 -> 必须检出 missing（不能漏过）
{
  const res = auditIpc({
    ...baseFixture,
    libSrc: baseFixture.libSrc.replace('commands::health,', '// commands::health,'),
  })
  assert.equal(res.ok, false)
  assert.deepEqual(res.missing, ['health'])
}

// 4. JS 正则含双引号之后把 mock case 注释掉 -> 必须检出 unmocked（不能漏过）
{
  const res = auditIpc({
    ...baseFixture,
    mockSrc: baseFixture.mockSrc.replace("case 'health':", "// case 'health':"),
  })
  assert.equal(res.ok, false)
  assert.deepEqual(res.unmocked, ['health'])
}

// 5. 前端调用了未注册的命令 -> 失败
{
  const res = auditIpc({
    ...baseFixture,
    ipcSrc: `${baseFixture.ipcSrc}\nexport const d = () => call<void>('ghost_cmd', {})`,
    mockSrc: `${baseFixture.mockSrc.replace("case 'health': return { ok: true }", "case 'health': return { ok: true }\n      case 'ghost_cmd': return null")}`,
  })
  assert.equal(res.ok, false)
  assert.deepEqual(res.missing, ['ghost_cmd'])
}

// 6. 后端注册了前端从未调用的死命令 -> 失败
{
  const res = auditIpc({
    ...baseFixture,
    libSrc: baseFixture.libSrc.replace('commands::health,', 'commands::health,\n        unused_cmd,'),
  })
  assert.equal(res.ok, false)
  assert.deepEqual(res.dead, ['unused_cmd'])
}

// 7. queue_* / player_* 漏 mock 不再被跳过 -> 失败
{
  const res = auditIpc({
    ...baseFixture,
    mockPlayerSrc: `switch (cmd) {}`,
  })
  assert.equal(res.ok, false)
  assert.deepEqual(res.unmocked, ['queue_restore_progress'])
}

// 8. 事件通道不一致 -> 失败
{
  const res = auditIpc({
    ...baseFixture,
    contractSrc: `export const EVENT_CHANNEL = 'bilimusic://wrong'`,
  })
  assert.equal(res.ok, false)
  assert.ok(res.errors.some((e) => e.includes('事件通道不一致')))
}

// 9. 真实仓库必须 100% 通过，且把真实 lib.rs/mock.ts 里的命令注释掉能被实时拦截
{
  const realFiles = {
    ipcSrc: fs.readFileSync(path.join(root, 'apps/desktop/src/shared/lib/ipc.ts'), 'utf8'),
    libSrc: fs.readFileSync(path.join(root, 'apps/desktop/src-tauri/src/lib.rs'), 'utf8'),
    mockSrc: fs.readFileSync(path.join(root, 'apps/desktop/src/shared/lib/mock.ts'), 'utf8'),
    mockPlayerSrc: fs.readFileSync(path.join(root, 'apps/desktop/src/shared/lib/mockPlayer.ts'), 'utf8'),
    contractSrc: fs.readFileSync(path.join(root, 'apps/desktop/src/shared/lib/contract.ts'), 'utf8'),
  }
  const res = auditIpc(realFiles)
  assert.equal(res.ok, true, res.errors.join('\n'))
  assert.equal(
    res.commandParams.size,
    res.registered.size,
    `所有已注册命令都必须解析出 #[tauri::command] 参数契约（parsed=${res.commandParams.size}, registered=${res.registered.size}）`,
  )
  assert.ok(res.called.has('watch_progress'), '应覆盖嵌套泛型命令 watch_progress')
  assert.ok(res.called.has('health'), '应覆盖 health 命令')
  assert.ok(res.called.has('queue_restore_progress'), '应覆盖 queue_restore_progress 命令')

  const commentedRust = auditIpc({
    ...realFiles,
    libSrc: realFiles.libSrc.replace('            health,', '            // health,'),
  })
  assert.deepEqual(commentedRust.missing, ['health'], '真实 lib.rs 注释掉 health 必须被拦截')

  const commentedMock = auditIpc({
    ...realFiles,
    mockSrc: realFiles.mockSrc.replace("    case 'health':", "    // case 'health':"),
  })
  assert.deepEqual(commentedMock.unmocked, ['health'], '真实 mock.ts 注释掉 health 必须被拦截')
}

// 10. ipc.ts 导出但前端未引用的包装函数必须被拦截（包括同名局部标识符不误算调用、泛型函数、函数类型 const 和 export 列表）
{
  const res = auditIpc({
    ...baseFixture,
    ipcSrc: `
      ${baseFixture.ipcSrc}
      export function genericWrap<T>(x: T) { return call('cmd_a', { x }) }
      export const typedArrow: (x: string) => Promise<void> = x => call('cmd_b', { x })
      function localHelper() { return call('cmd_c', {}) }
      export { localHelper as aliasedWrap }
    `,
    consumerSources: [
      'import * as ipc from "./ipc"; const b = 1; const kind = "genericWrap"; void ipc.a(); void ipc.c(); void b; void kind',
      'import { typedArrow } from "../shared/lib/ipc"; void typedArrow("ok")',
    ],
  })
  assert.equal(res.ok, false)
  assert.deepEqual(res.unusedExports, ['aliasedWrap', 'b', 'genericWrap'])
}

// 11. Rust #[tauri::command] 默认 camelCase 与 snake_case 参数名不匹配必须被拦截
{
  const res = auditIpc({
    ipcSrc: `export const seek = (ms: number) => call<void>('player_seek', { position_ms: ms })`,
    libSrc: `
      const CHANNEL: &str = "bilimusic://event";
      #[tauri::command]
      async fn player_seek(state: tauri::State<'_, Arc<Engine>>, position_ms: u64) {}
      fn run() { tauri::generate_handler![player_seek] }
    `,
    mockSrc: `switch (cmd) {}`,
    mockPlayerSrc: `switch (cmd) { case 'player_seek': return args.position_ms }`,
    contractSrc: `export const EVENT_CHANNEL = 'bilimusic://event'`,
  })
  assert.equal(res.ok, false)
  assert.equal(res.paramMismatches.length, 1)
  assert.ok(res.paramMismatches[0].includes('rename_all=camelCase'))
  assert.equal(res.mockParamMismatches.length, 1)
}

// 12. 缺少必填参数、多余参数与 Option<T> 省略的精确校验
{
  const libSrc = `
    const CHANNEL: &str = "bilimusic://event";
    #[tauri::command(rename_all = "snake_case")]
    async fn space_catalog(
      state: tauri::State<'_, Arc<Engine>>,
      mid: u64,
      catalog: CatalogArg,
      offset: Option<String>,
    ) {}
    fn run() { tauri::generate_handler![space_catalog] }
  `
  // 合法：省略 Option<String>，mock 解构子对象 args.catalog 不误报
  const okRes = auditIpc({
    ipcSrc: `export const f = () => call('space_catalog', { mid: 1, catalog: { kind: 'opus' } })`,
    libSrc,
    mockSrc: `switch (cmd) { case 'space_catalog': { const { kind } = args.catalog; return [num(args, 'mid'), kind] } }`,
    mockPlayerSrc: `switch (cmd) {}`,
    contractSrc: `export const EVENT_CHANNEL = 'bilimusic://event'`,
  })
  assert.equal(okRes.ok, true, okRes.errors.join('\n'))

  // 非法：缺必填参数 catalog
  const missingReq = auditIpc({
    ipcSrc: `export const f = () => call('space_catalog', { mid: 1 })`,
    libSrc,
    mockSrc: `switch (cmd) { case 'space_catalog': return num(args, 'mid') }`,
    mockPlayerSrc: `switch (cmd) {}`,
    contractSrc: `export const EVENT_CHANNEL = 'bilimusic://event'`,
  })
  assert.equal(missingReq.ok, false)
  assert.ok(missingReq.paramMismatches.some((msg) => msg.includes('缺少必填键 [catalog]')))
}

// 13. mock case 穿透导致读取后端不存在的参数（如 dynamic_feed 误读 mid）必须被拦截
{
  const res = auditIpc({
    ipcSrc: `
      export const a = () => call('space_dynamics', { mid: 1, offset: null })
      export const b = () => call('dynamic_feed', { offset: null })
    `,
    libSrc: `
      const CHANNEL: &str = "bilimusic://event";
      #[tauri::command(rename_all = "snake_case")]
      async fn space_dynamics(state: tauri::State<'_, Arc<Engine>>, mid: u64, offset: Option<String>) {}
      #[tauri::command(rename_all = "snake_case")]
      async fn dynamic_feed(state: tauri::State<'_, Arc<Engine>>, offset: Option<String>) {}
      fn run() { tauri::generate_handler![space_dynamics, dynamic_feed] }
    `,
    mockSrc: `
      switch (cmd) {
        case 'space_dynamics':
        case 'dynamic_feed':
          return [num(args, 'mid'), args.offset]
      }
    `,
    mockPlayerSrc: `switch (cmd) {}`,
    contractSrc: `export const EVENT_CHANNEL = 'bilimusic://event'`,
  })
  assert.equal(res.ok, false)
  assert.equal(res.mockParamMismatches.length, 1)
  assert.ok(res.mockParamMismatches[0].includes('dynamic_feed'))
  assert.ok(res.mockParamMismatches[0].includes('[mid]'))
}

// 14. JS 单引号字符串含 `}` / `,` / `)`、比较运算符 `<`、展开条件对象、以及 `event.args` / `'args.x'` 均不造成漏报或误报
{
  // (a) mock 单引号字符串里含 `}` 不能截断 switch 导致漏检后续 case
  const braceInSingleQuote = auditIpc({
    ipcSrc: `
      export const a = () => call('cmd_a', {})
      export const b = () => call('cmd_b', {})
    `,
    libSrc: `
      const CHANNEL: &str = "bilimusic://event";
      #[tauri::command(rename_all = "snake_case")]
      fn cmd_a() {}
      #[tauri::command(rename_all = "snake_case")]
      fn cmd_b() {}
      fn run() { tauri::generate_handler![cmd_a, cmd_b] }
    `,
    mockSrc: `
      switch (cmd) {
        case 'cmd_a': return 'bad } string'
        case 'cmd_b': return args.nonexistent
      }
    `,
    mockPlayerSrc: `switch (cmd) {}`,
    contractSrc: `export const EVENT_CHANNEL = 'bilimusic://event'`,
  })
  assert.equal(braceInSingleQuote.ok, false)
  assert.ok(braceInSingleQuote.mockParamMismatches.some((m) => m.includes('cmd_b') && m.includes('nonexistent')))

  // (b) call 参数里的单引号含 `)` / `,` 以及 `<` 比较运算符都不能跳过键校验或误吞后续键
  const jsExprAudit = auditIpc({
    ipcSrc: `
      export const a = (n: number) => call('cmd_a', { label: 'step 1)', flag: n < 10, bogus: 1 })
      export const b = (n: number) => call('cmd_b', { text: 'hello, world', flag: n < 10 })
    `,
    libSrc: `
      const CHANNEL: &str = "bilimusic://event";
      #[tauri::command(rename_all = "snake_case")]
      fn cmd_a(label: String, flag: bool) {}
      #[tauri::command(rename_all = "snake_case")]
      fn cmd_b(text: String, flag: bool, required_count: u32) {}
      fn run() { tauri::generate_handler![cmd_a, cmd_b] }
    `,
    mockSrc: `
      switch (cmd) {
        case 'cmd_a': {
          const { label = {} } = args
          const ignoreStr = 'args.fake_in_str'
          const ignoreProp = event.args.fake_on_event
          return [label, ignoreStr, ignoreProp]
        }
        case 'cmd_b': return args.text
      }
    `,
    mockPlayerSrc: `switch (cmd) {}`,
    contractSrc: `export const EVENT_CHANNEL = 'bilimusic://event'`,
  })
  assert.equal(jsExprAudit.ok, false)
  assert.ok(jsExprAudit.paramMismatches.some((m) => m.includes('cmd_a') && m.includes('bogus')))
  assert.ok(jsExprAudit.paramMismatches.some((m) => m.includes('cmd_b') && m.includes('required_count')))
  assert.equal(jsExprAudit.mockParamMismatches.length, 0, jsExprAudit.mockParamMismatches.join('\n'))

  // (c) 展开条件里的对象字面量不误当参数键，且动态分支标为 dynamic
  const spreadAudit = auditIpc({
    ipcSrc: `export const a = (extra: Record<string, unknown>) => call('cmd_a', { ...(has({ k: 1 }) ? { a: 1 } : extra) })`,
    libSrc: `
      const CHANNEL: &str = "bilimusic://event";
      #[tauri::command(rename_all = "snake_case")]
      fn cmd_a(a: Option<u32>, b: u32) {}
      fn run() { tauri::generate_handler![cmd_a] }
    `,
    mockSrc: `switch (cmd) { case 'cmd_a': return args.a }`,
    mockPlayerSrc: `switch (cmd) {}`,
    contractSrc: `export const EVENT_CHANNEL = 'bilimusic://event'`,
  })
  assert.equal(spreadAudit.ok, true, spreadAudit.errors.join('\n'))

  // (d) 带嵌套泛型的 #[tauri::command] 可正常解析；若已注册命令完全缺少 #[tauri::command] 定义必须直接失败
  const genericAndUnparsed = auditIpc({
    ipcSrc: `
      export const a = () => call('cmd_gen', { value: 'ok' })
      export const b = () => call('cmd_missing_attr', {})
    `,
    libSrc: `
      const CHANNEL: &str = "bilimusic://event";
      #[tauri::command(rename_all = "snake_case")]
      async fn cmd_gen<T: Into<Option<String>>>(state: tauri::State<'_, Arc<Engine>>, value: String) {}
      fn cmd_missing_attr() {}
      fn run() { tauri::generate_handler![cmd_gen, cmd_missing_attr] }
    `,
    mockSrc: `switch (cmd) { case 'cmd_gen': return args.value; case 'cmd_missing_attr': return null }`,
    mockPlayerSrc: `switch (cmd) {}`,
    contractSrc: `export const EVENT_CHANNEL = 'bilimusic://event'`,
  })
  assert.equal(genericAndUnparsed.ok, false)
  assert.deepEqual(genericAndUnparsed.unparsedCommands, ['cmd_missing_attr'])
  assert.ok(genericAndUnparsed.commandParams.has('cmd_gen'))
}

console.log('✓ ipc-audit 单元测试通过（14/14）')
