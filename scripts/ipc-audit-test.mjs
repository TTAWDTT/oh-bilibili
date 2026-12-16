#!/usr/bin/env node
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { auditIpc, extractCalledCommands } from './ipc-audit.mjs'

const root = path.resolve(import.meta.dirname, '..')

// 1. 嵌套泛型、函数类型与直接 invoke 均能解析
{
  const ipcSrc = `
    async function call<T>(command: string, args: Record<string, unknown>): Promise<T> {
      return invoke<T>(command, args)
    }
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
    fn run() {
      tauri::generate_handler![
        watch_progress,
        queue_restore_progress,
        health,
      ]
    }
  `,
  mockSrc: `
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

// 2. 完整一致时通过
{
  const res = auditIpc(baseFixture)
  assert.equal(res.ok, true, res.errors.join('\n'))
  assert.equal(res.called.size, 3)
}

// 3. 前端调用了未注册的命令 -> 失败
{
  const res = auditIpc({
    ...baseFixture,
    ipcSrc: `${baseFixture.ipcSrc}\nexport const d = () => call<void>('ghost_cmd', {})`,
    mockSrc: `${baseFixture.mockSrc.replace('}', "case 'ghost_cmd': return null\n}")}`,
  })
  assert.equal(res.ok, false)
  assert.deepEqual(res.missing, ['ghost_cmd'])
}

// 4. 后端注册了前端从未调用的死命令 -> 失败
{
  const res = auditIpc({
    ...baseFixture,
    libSrc: baseFixture.libSrc.replace('health,', 'health,\n        unused_cmd,'),
  })
  assert.equal(res.ok, false)
  assert.deepEqual(res.dead, ['unused_cmd'])
}

// 5. queue_* / player_* 漏 mock 不再被跳过 -> 失败
{
  const res = auditIpc({
    ...baseFixture,
    mockPlayerSrc: `switch (cmd) {}`,
  })
  assert.equal(res.ok, false)
  assert.deepEqual(res.unmocked, ['queue_restore_progress'])
}

// 6. 事件通道不一致 -> 失败
{
  const res = auditIpc({
    ...baseFixture,
    contractSrc: `export const EVENT_CHANNEL = 'bilimusic://wrong'`,
  })
  assert.equal(res.ok, false)
  assert.ok(res.errors.some((e) => e.includes('事件通道不一致')))
}

// 7. 真实仓库必须 100% 通过
{
  const res = auditIpc({
    ipcSrc: fs.readFileSync(path.join(root, 'apps/desktop/src/shared/lib/ipc.ts'), 'utf8'),
    libSrc: fs.readFileSync(path.join(root, 'apps/desktop/src-tauri/src/lib.rs'), 'utf8'),
    mockSrc: fs.readFileSync(path.join(root, 'apps/desktop/src/shared/lib/mock.ts'), 'utf8'),
    mockPlayerSrc: fs.readFileSync(path.join(root, 'apps/desktop/src/shared/lib/mockPlayer.ts'), 'utf8'),
    contractSrc: fs.readFileSync(path.join(root, 'apps/desktop/src/shared/lib/contract.ts'), 'utf8'),
  })
  assert.equal(res.ok, true, res.errors.join('\n'))
  assert.ok(res.called.has('watch_progress'), '应覆盖嵌套泛型命令 watch_progress')
  assert.ok(res.called.has('health'), '应覆盖 health 命令')
  assert.ok(res.called.has('queue_restore_progress'), '应覆盖 queue_restore_progress 命令')
}

console.log('✓ ipc-audit 单元测试通过（7/7）')
