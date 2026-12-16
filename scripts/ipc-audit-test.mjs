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

console.log('✓ ipc-audit 单元测试通过（10/10）')
