#!/usr/bin/env node
// 检查前端能调的命令都真的注册在 Tauri 里、没有未使用的死命令、都有 mock、且事件通道一致。
//
// 这类问题在浏览器预览里完全看不出来（走的是 mock），只有真机点下去才会
// 报「命令不存在」。之前 UserHitView 少字段就是这么漏出去的，所以加一道静态闸门。
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** 剥离 JS/TS/Rust 中的 // 与 /* ... *\/ 注释（保留字符串字面量）。 */
function stripComments(src) {
  let out = ''
  let i = 0
  let quote = null
  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]
    if (quote) {
      out += ch
      if (ch === '\\' && i + 1 < src.length) {
        out += src[i + 1]
        i += 2
        continue
      }
      if (ch === quote) quote = null
      i += 1
      continue
    }
    if (ch === '/' && next === '/') {
      i += 2
      while (i < src.length && src[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1
      i += 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch
      out += ch
      i += 1
      continue
    }
    out += ch
    i += 1
  }
  return out
}

/**
 * 提取 ipc.ts 中全部 `call<...>('cmd'` / `call('cmd'` / `invoke<...>('cmd'` / `invoke('cmd'` 调用名。
 * 使用平衡 `<...>` 扫描以正确处理嵌套泛型（如 `Record<string, WatchProgress>` 或 `(x: T) => U`）。
 */
export function extractCalledCommands(rawIpcSrc) {
  const src = stripComments(rawIpcSrc)
  const called = new Set()
  const identRe = /\b(call|invoke)\b/g
  let match
  while ((match = identRe.exec(src)) !== null) {
    const before = src.slice(Math.max(0, match.index - 24), match.index)
    if (/\bfunction\s+$/.test(before) || /\.\s*$/.test(before)) continue
    let i = match.index + match[0].length
    while (i < src.length && /\s/.test(src[i])) i += 1
    if (src[i] === '<') {
      let depth = 0
      let quote = null
      while (i < src.length) {
        const ch = src[i]
        if (quote) {
          if (ch === '\\') {
            i += 2
            continue
          }
          if (ch === quote) quote = null
          i += 1
          continue
        }
        if (ch === "'" || ch === '"' || ch === '`') {
          quote = ch
          i += 1
          continue
        }
        if (ch === '=' && src[i + 1] === '>') {
          i += 2
          continue
        }
        if (ch === '<') {
          depth += 1
        } else if (ch === '>') {
          depth -= 1
          if (depth === 0) {
            i += 1
            break
          }
        }
        i += 1
      }
      if (depth !== 0) continue
      while (i < src.length && /\s/.test(src[i])) i += 1
    }
    if (src[i] !== '(') continue
    i += 1
    while (i < src.length && /\s/.test(src[i])) i += 1
    const q = src[i]
    if (q !== "'" && q !== '"') continue
    const start = i + 1
    const end = src.indexOf(q, start)
    if (end < 0) continue
    const name = src.slice(start, end)
    if (/^[a-z0-9_]+$/.test(name)) {
      called.add(name)
    }
  }
  return called
}

export function auditIpc({ ipcSrc, libSrc, mockSrc, mockPlayerSrc, contractSrc }) {
  const errors = []
  const called = extractCalledCommands(ipcSrc)

  const cleanLib = stripComments(libSrc)
  const handlerBlock = cleanLib.match(/generate_handler!\s*\[([\s\S]*?)\]/)
  if (!handlerBlock) {
    errors.push('找不到 generate_handler! 列表：lib.rs 结构变了？')
    return { ok: false, called, registered: new Set(), mocked: new Set(), missing: [], dead: [], unmocked: [], errors }
  }
  const registered = new Set(
    [...handlerBlock[1].matchAll(/\b([a-z][a-z0-9_]*)\b/g)].map((m) => m[1]),
  )

  const mocked = new Set()
  for (const src of [mockSrc, mockPlayerSrc]) {
    for (const m of stripComments(src).matchAll(/\bcase\s+['"]([a-z0-9_]+)['"]\s*:/g)) {
      mocked.add(m[1])
    }
  }

  const missing = [...called].filter((name) => !registered.has(name)).sort()
  if (missing.length > 0) {
    errors.push(
      `前端调用了没注册的命令：${missing.join(', ')}\n  在 apps/desktop/src-tauri/src/lib.rs 的 generate_handler! 里补上，否则真机会报「命令不存在」。`,
    )
  }

  const dead = [...registered].filter((name) => !called.has(name)).sort()
  if (dead.length > 0) {
    errors.push(`后端注册了前端从未调用的命令：${dead.join(', ')}`)
  }

  const unmocked = [...called].filter((name) => !mocked.has(name)).sort()
  if (unmocked.length > 0) {
    errors.push(`前端命令缺少浏览器 mock（请检查 mock.ts / mockPlayer.ts）：${unmocked.join(', ')}`)
  }

  const rustChannel = cleanLib.match(/\bconst\s+CHANNEL\s*:\s*&str\s*=\s*"([^"]+)"/)?.[1]
  const tsChannel = stripComments(contractSrc).match(/\bexport\s+const\s+EVENT_CHANNEL\s*=\s*['"]([^'"]+)['"]/)?.[1]
  if (!rustChannel || !tsChannel) {
    errors.push(`事件通道常量缺失：Rust CHANNEL=${rustChannel ?? '缺失'}，TS EVENT_CHANNEL=${tsChannel ?? '缺失'}`)
  } else if (rustChannel !== tsChannel) {
    errors.push(`事件通道不一致：Rust CHANNEL="${rustChannel}" vs TS EVENT_CHANNEL="${tsChannel}"`)
  }

  return {
    ok: errors.length === 0,
    called,
    registered,
    mocked,
    missing,
    dead,
    unmocked,
    errors,
  }
}

function main() {
  const root = path.resolve(import.meta.dirname, '..')
  const result = auditIpc({
    ipcSrc: fs.readFileSync(path.join(root, 'apps/desktop/src/shared/lib/ipc.ts'), 'utf8'),
    libSrc: fs.readFileSync(path.join(root, 'apps/desktop/src-tauri/src/lib.rs'), 'utf8'),
    mockSrc: fs.readFileSync(path.join(root, 'apps/desktop/src/shared/lib/mock.ts'), 'utf8'),
    mockPlayerSrc: fs.readFileSync(path.join(root, 'apps/desktop/src/shared/lib/mockPlayer.ts'), 'utf8'),
    contractSrc: fs.readFileSync(path.join(root, 'apps/desktop/src/shared/lib/contract.ts'), 'utf8'),
  })

  if (!result.ok) {
    for (const err of result.errors) {
      console.error(`✗ ${err}`)
    }
    process.exit(1)
  }

  console.log(`✓ ${result.called.size} 个命令全部注册、无死命令、均有 mock，且事件通道一致`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main()
}
