#!/usr/bin/env node
// 检查前端能调的命令都真的注册在 Tauri 里、没有未使用的死命令、都有 mock、且事件通道一致。
//
// 这类问题在浏览器预览里完全看不出来（走的是 mock），只有真机点下去才会
// 报「命令不存在」。之前 UserHitView 少字段就是这么漏出去的，所以加一道静态闸门。
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'yield', 'await', 'new', 'else', 'do',
])

/** 剥离 Rust 中的 // 与嵌套 /* ... *\/ 注释，同时正确保留原始字符串、普通字符串、字符字面量与生命周期。 */
export function stripRustComments(src) {
  let out = ''
  let i = 0
  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]

    if (ch === '/' && next === '/') {
      i += 2
      while (i < src.length && src[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      let depth = 1
      i += 2
      while (i < src.length && depth > 0) {
        if (src[i] === '/' && src[i + 1] === '*') {
          depth += 1
          i += 2
        } else if (src[i] === '*' && src[i + 1] === '/') {
          depth -= 1
          i += 2
        } else {
          i += 1
        }
      }
      out += ' '
      continue
    }

    // 原始字符串：r"...", r#"..."#, br#"..."#, cr#"..."#
    const prev = i > 0 ? src[i - 1] : ''
    if (!/[A-Za-z0-9_]/.test(prev)) {
      let rPos = -1
      if (ch === 'r') rPos = i
      else if ((ch === 'b' || ch === 'c') && next === 'r') rPos = i + 1
      if (rPos >= 0) {
        let j = rPos + 1
        while (j < src.length && src[j] === '#') j += 1
        if (src[j] === '"') {
          const hashes = j - (rPos + 1)
          const close = '"' + '#'.repeat(hashes)
          const end = src.indexOf(close, j + 1)
          if (end >= 0) {
            out += src.slice(i, end + close.length)
            i = end + close.length
            continue
          }
        }
      }
    }

    if (ch === '"') {
      let j = i + 1
      while (j < src.length) {
        if (src[j] === '\\') {
          j += 2
          continue
        }
        if (src[j] === '"') {
          j += 1
          break
        }
        j += 1
      }
      out += src.slice(i, j)
      i = j
      continue
    }

    // 字符或字节字面量（如 'a'、'\''、'\u{1f600}'），不要把生命周期 'static / '_ 当成引号
    if (ch === "'") {
      if (next === '\\') {
        let j = i + 2
        if (j < src.length) {
          j += 1
          while (j < src.length && src[j] !== "'" && src[j] !== '\n' && j - i <= 16) j += 1
          if (src[j] === "'") {
            out += src.slice(i, j + 1)
            i = j + 1
            continue
          }
        }
      } else if (next && next !== "'" && next !== '\n' && src[i + 2] === "'") {
        out += src.slice(i, i + 3)
        i += 3
        continue
      }
    }

    out += ch
    i += 1
  }
  return out
}

/** 剥离 JS/TS 中的 // 与 /* ... *\/ 注释，同时正确识别字符串、模板字符串（含 ${...}）与正则字面量。 */
export function stripJsComments(src) {
  let out = ''
  let i = 0
  // 下一个 `/` 是否应当按正则字面量开头解析
  let expectRegex = true
  // 模板字符串内嵌 `${...}` 的花括号深度栈
  const templateBraceDepths = []

  const scanTemplateChunk = () => {
    while (i < src.length) {
      const ch = src[i]
      if (ch === '\\' && i + 1 < src.length) {
        out += src.slice(i, i + 2)
        i += 2
        continue
      }
      if (ch === '`') {
        out += ch
        i += 1
        expectRegex = false
        return
      }
      if (ch === '$' && src[i + 1] === '{') {
        out += '${'
        i += 2
        templateBraceDepths.push(0)
        expectRegex = true
        return
      }
      out += ch
      i += 1
    }
  }

  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]

    if (ch === '/' && next === '/') {
      i += 2
      while (i < src.length && src[i] !== '\n') i += 1
      continue
    }
    if (ch === '/' && next === '*') {
      i += 2
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i += 1
      i += 2
      out += ' '
      continue
    }

    if (ch === "'" || ch === '"') {
      const q = ch
      let j = i + 1
      while (j < src.length) {
        if (src[j] === '\\') {
          j += 2
          continue
        }
        if (src[j] === q) {
          j += 1
          break
        }
        j += 1
      }
      out += src.slice(i, j)
      i = j
      expectRegex = false
      continue
    }

    if (ch === '`') {
      out += ch
      i += 1
      scanTemplateChunk()
      continue
    }

    if (ch === '/' && expectRegex) {
      let j = i + 1
      let inClass = false
      while (j < src.length) {
        const c = src[j]
        if (c === '\\') {
          j += 2
          continue
        }
        if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) {
          j += 1
          while (j < src.length && /[a-z]/i.test(src[j])) j += 1
          break
        } else if (c === '\n') {
          break
        }
        j += 1
      }
      out += src.slice(i, j)
      i = j
      expectRegex = false
      continue
    }

    if (ch === '{') {
      if (templateBraceDepths.length > 0) {
        templateBraceDepths[templateBraceDepths.length - 1] += 1
      }
      out += ch
      i += 1
      expectRegex = true
      continue
    }

    if (ch === '}') {
      if (templateBraceDepths.length > 0) {
        const top = templateBraceDepths[templateBraceDepths.length - 1]
        if (top === 0) {
          templateBraceDepths.pop()
          out += ch
          i += 1
          scanTemplateChunk()
          continue
        }
        templateBraceDepths[templateBraceDepths.length - 1] = top - 1
      }
      out += ch
      i += 1
      expectRegex = true
      continue
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j += 1
      const word = src.slice(i, j)
      out += word
      i = j
      expectRegex = REGEX_PREV_KEYWORDS.has(word)
      continue
    }

    if (/[0-9]/.test(ch)) {
      let j = i + 1
      while (j < src.length && /[0-9A-Za-z_.]/.test(src[j])) j += 1
      out += src.slice(i, j)
      i = j
      expectRegex = false
      continue
    }

    if (/\s/.test(ch)) {
      out += ch
      i += 1
      continue
    }

    if (ch === ')' || ch === ']') {
      out += ch
      i += 1
      expectRegex = false
      continue
    }

    out += ch
    i += 1
    expectRegex = true
  }
  return out
}

function isIdentStart(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36
}

function isIdentPart(c) {
  return isIdentStart(c) || (c >= 48 && c <= 57)
}

function isDigit(c) {
  return c >= 48 && c <= 57
}

function isNumberPart(c) {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 46
}

function isAsciiAlpha(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
}

function isSpaceCode(src, idx) {
  const c = src.charCodeAt(idx)
  return c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11 || (c >= 128 && /\s/.test(src[idx]))
}

/** 将已去注释 JS/TS 中的字符串、模板文本段与正则字面量内部替换为空格（保持等长），避免误扫括号、逗号或伪 args 访问。 */
function maskJsLiterals(src) {
  const parts = []
  let copyFrom = 0
  let i = 0
  let expectRegex = true
  const templateBraceDepths = []

  const flushTo = (end) => {
    if (end > copyFrom) parts.push(src.slice(copyFrom, end))
  }

  const maskRun = (start, end) => {
    let seg = start
    while (seg < end) {
      const nl = src.indexOf('\n', seg)
      if (nl < 0 || nl >= end) {
        parts.push(' '.repeat(end - seg))
        return
      }
      if (nl > seg) parts.push(' '.repeat(nl - seg))
      parts.push('\n')
      seg = nl + 1
    }
  }

  const maskTemplateChunk = () => {
    let blankFrom = i
    while (i < src.length) {
      const ch = src[i]
      if (ch === '\\' && i + 1 < src.length) {
        maskRun(blankFrom, i)
        parts.push('  ')
        i += 2
        blankFrom = i
        continue
      }
      if (ch === '`') {
        maskRun(blankFrom, i)
        copyFrom = i
        i += 1
        expectRegex = false
        return
      }
      if (ch === '$' && src[i + 1] === '{') {
        maskRun(blankFrom, i)
        copyFrom = i
        i += 2
        templateBraceDepths.push(0)
        expectRegex = true
        return
      }
      i += 1
    }
    maskRun(blankFrom, i)
    copyFrom = i
  }

  while (i < src.length) {
    const ch = src[i]
    if (ch === "'" || ch === '"') {
      const q = ch
      flushTo(i + 1)
      i += 1
      let blankFrom = i
      while (i < src.length) {
        if (src[i] === '\\' && i + 1 < src.length) {
          maskRun(blankFrom, i)
          parts.push('  ')
          i += 2
          blankFrom = i
          continue
        }
        if (src[i] === q) {
          maskRun(blankFrom, i)
          copyFrom = i
          i += 1
          blankFrom = i
          break
        }
        i += 1
      }
      if (i > blankFrom) {
        maskRun(blankFrom, i)
        copyFrom = i
      }
      expectRegex = false
      continue
    }
    if (ch === '`') {
      flushTo(i + 1)
      i += 1
      maskTemplateChunk()
      continue
    }
    if (ch === '/' && expectRegex) {
      flushTo(i + 1)
      i += 1
      let blankFrom = i
      let inClass = false
      while (i < src.length) {
        const c = src[i]
        if (c === '\\' && i + 1 < src.length) {
          maskRun(blankFrom, i)
          parts.push('  ')
          i += 2
          blankFrom = i
          continue
        }
        if (c === '[') inClass = true
        else if (c === ']') inClass = false
        else if (c === '/' && !inClass) {
          maskRun(blankFrom, i)
          copyFrom = i
          i += 1
          while (i < src.length && isAsciiAlpha(src.charCodeAt(i))) i += 1
          blankFrom = i
          break
        } else if (c === '\n') {
          maskRun(blankFrom, i)
          copyFrom = i
          i += 1
          blankFrom = i
          break
        }
        i += 1
      }
      if (i > blankFrom) {
        maskRun(blankFrom, i)
        copyFrom = i
      }
      expectRegex = false
      continue
    }
    if (ch === '{') {
      if (templateBraceDepths.length > 0) templateBraceDepths[templateBraceDepths.length - 1] += 1
      i += 1
      expectRegex = true
      continue
    }
    if (ch === '}') {
      if (templateBraceDepths.length > 0) {
        const top = templateBraceDepths[templateBraceDepths.length - 1]
        if (top === 0) {
          templateBraceDepths.pop()
          flushTo(i + 1)
          i += 1
          maskTemplateChunk()
          continue
        }
        templateBraceDepths[templateBraceDepths.length - 1] = top - 1
      }
      i += 1
      expectRegex = true
      continue
    }
    const code = ch.charCodeAt(0)
    if (isIdentStart(code)) {
      let j = i + 1
      while (j < src.length && isIdentPart(src.charCodeAt(j))) j += 1
      expectRegex = REGEX_PREV_KEYWORDS.has(src.slice(i, j))
      i = j
      continue
    }
    if (isDigit(code)) {
      let j = i + 1
      while (j < src.length && isNumberPart(src.charCodeAt(j))) j += 1
      i = j
      expectRegex = false
      continue
    }
    if (isSpaceCode(src, i)) {
      i += 1
      continue
    }
    if (ch === ')' || ch === ']') {
      i += 1
      expectRegex = false
      continue
    }
    i += 1
    expectRegex = true
  }
  flushTo(src.length)
  return parts.join('')
}

/** 按顶层分隔符切分片段，跳过括号、字符串内部；仅在明确开启时追踪 `<...>` 泛型深度或 Rust 生命周期。 */
function splitTopLevel(src, sep = ',', { rustMode = false, trackAngles = false, maskedSrc = null } = {}) {
  const scanSrc = rustMode ? src : (maskedSrc ?? maskJsLiterals(src))
  const parts = []
  let start = 0
  let paren = 0
  let bracket = 0
  let brace = 0
  let angle = 0
  let quote = null
  for (let i = 0; i < scanSrc.length; i += 1) {
    const ch = scanSrc[i]
    if (rustMode) {
      if (quote) {
        if (ch === '\\') { i += 1; continue }
        if (ch === quote) quote = null
        continue
      }
      if (ch === '"') { quote = ch; continue }
      if (ch === "'" && (scanSrc[i + 1] === '\\' || scanSrc[i + 2] === "'")) { quote = ch; continue }
    }
    if (ch === '(') paren += 1
    else if (ch === ')') paren = Math.max(0, paren - 1)
    else if (ch === '[') bracket += 1
    else if (ch === ']') bracket = Math.max(0, bracket - 1)
    else if (ch === '{') brace += 1
    else if (ch === '}') brace = Math.max(0, brace - 1)
    else if (trackAngles && ch === '<') angle += 1
    else if (trackAngles && ch === '>' && scanSrc[i - 1] !== '=') angle = Math.max(0, angle - 1)
    else if (ch === sep && paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
      parts.push(src.slice(start, i))
      start = i + 1
    }
  }
  parts.push(src.slice(start))
  return parts
}

function findMatchingDelim(src, openIdx, openCh, closeCh, { rustMode = false, alreadyMasked = false } = {}) {
  const scanSrc = rustMode || alreadyMasked ? src : maskJsLiterals(src)
  let depth = 0
  let quote = null
  for (let i = openIdx; i < scanSrc.length; i += 1) {
    const ch = scanSrc[i]
    if (rustMode) {
      if (quote) {
        if (ch === '\\') { i += 1; continue }
        if (ch === quote) quote = null
        continue
      }
      if (ch === '"') { quote = ch; continue }
      if (ch === "'" && (scanSrc[i + 1] === '\\' || scanSrc[i + 2] === "'")) { quote = ch; continue }
    }
    if (ch === openCh) depth += 1
    else if (ch === closeCh) {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function toCamelCase(snake) {
  return snake.replace(/_([a-z0-9])/g, (_, c) => c.toUpperCase())
}

const TAURI_INJECTED_TYPE_RE = /^(?:&\s*)?(?:(?:tauri(?:::[a-z_]+)*::)?(?:State|AppHandle|Window|WebviewWindow|Webview|Request))\b/

/**
 * 解析 lib.rs 中所有 `#[tauri::command]` 函数的 IPC 参数契约（含 `rename_all` 规则与 `Option<...>` 可选性）。
 */
export function extractRustCommandParams(rawLibSrc, { alreadyStripped = false } = {}) {
  const src = alreadyStripped ? rawLibSrc : stripRustComments(rawLibSrc)
  const commands = new Map()
  const attrRe = /#\[tauri::command\b/g
  let m
  while ((m = attrRe.exec(src)) !== null) {
    const openBracket = src.indexOf('[', m.index)
    const closeBracket = findMatchingDelim(src, openBracket, '[', ']', { rustMode: true })
    if (closeBracket < 0) continue
    const attrText = src.slice(openBracket + 1, closeBracket)
    const renameMatch = attrText.match(/\brename_all\s*=\s*"([^"]+)"/)
    const renameAll = renameMatch ? renameMatch[1] : 'camelCase'

    let cursor = closeBracket + 1
    while (cursor < src.length) {
      while (cursor < src.length && /\s/.test(src[cursor])) cursor += 1
      if (src[cursor] === '#' && src[cursor + 1] === '[') {
        const endAttr = findMatchingDelim(src, cursor + 1, '[', ']', { rustMode: true })
        if (endAttr < 0) break
        cursor = endAttr + 1
        continue
      }
      break
    }
    const fnRe = /(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*/y
    fnRe.lastIndex = cursor
    const fnMatch = fnRe.exec(src)
    if (!fnMatch) continue
    const cmdName = fnMatch[1]
    let pos = fnRe.lastIndex
    if (src[pos] === '<') {
      const endGeneric = findMatchingDelim(src, pos, '<', '>', { rustMode: true })
      if (endGeneric < 0) continue
      pos = endGeneric + 1
      while (pos < src.length && /\s/.test(src[pos])) pos += 1
    }
    if (src[pos] !== '(') continue
    const openParen = pos
    const closeParen = findMatchingDelim(src, openParen, '(', ')', { rustMode: true })
    if (closeParen < 0) continue

    const required = new Set()
    const allowed = new Set()
    const rawParams = src.slice(openParen + 1, closeParen).trim()
    if (rawParams) {
      for (const entry of splitTopLevel(rawParams, ',', { rustMode: true, trackAngles: true })) {
        const trimmed = entry.trim()
        if (!trimmed) continue
        const colonParts = splitTopLevel(trimmed, ':', { rustMode: true, trackAngles: true })
        if (colonParts.length < 2) continue
        const rawIdent = colonParts[0].trim().replace(/^(?:mut|ref)\s+/, '').replace(/^r#/, '').trim()
        const rawType = colonParts.slice(1).join(':').trim()
        if (!rawIdent || TAURI_INJECTED_TYPE_RE.test(rawType)) continue
        const wireKey = renameAll === 'snake_case' ? rawIdent : toCamelCase(rawIdent)
        const optional = /^(?:(?:core|std)::option::)?Option\s*</.test(rawType)
        allowed.add(wireKey)
        if (!optional) required.add(wireKey)
      }
    }
    commands.set(cmdName, { required, allowed, renameAll })
    attrRe.lastIndex = closeParen + 1
  }
  return commands
}

function stripOuterParens(expr) {
  let s = expr.trim()
  while (s.startsWith('(') && s.endsWith(')')) {
    if (findMatchingDelim(s, 0, '(', ')') !== s.length - 1) break
    s = s.slice(1, -1).trim()
  }
  return s
}

/** 仅解析展开表达式 `...expr` 的顶层结果分支对象字面量，忽略条件表达式里的对象并保留动态分支标记。 */
function parseSpreadExpr(expr, target) {
  const s = stripOuterParens(expr)
  if (s.startsWith('{') && s.endsWith('}') && findMatchingDelim(s, 0, '{', '}') === s.length - 1) {
    const nested = parseObjectLiteralKeys(s)
    for (const k of nested.keys) target.optionalKeys.add(k)
    for (const k of nested.optionalKeys) target.optionalKeys.add(k)
    if (nested.dynamic) target.dynamic = true
    return
  }
  const masked = maskJsLiterals(s)
  let paren = 0
  let bracket = 0
  let brace = 0
  let qIdx = -1
  let colonIdx = -1
  let qDepth = 0
  let andIdx = -1
  for (let i = 0; i < masked.length; i += 1) {
    const ch = masked[i]
    if (ch === '(') paren += 1
    else if (ch === ')') paren = Math.max(0, paren - 1)
    else if (ch === '[') bracket += 1
    else if (ch === ']') bracket = Math.max(0, bracket - 1)
    else if (ch === '{') brace += 1
    else if (ch === '}') brace = Math.max(0, brace - 1)
    else if (paren === 0 && bracket === 0 && brace === 0) {
      if (ch === '?' && masked[i + 1] !== '.' && masked[i + 1] !== '?') {
        if (qIdx < 0) qIdx = i
        qDepth += 1
      } else if (ch === ':' && qDepth > 0) {
        qDepth -= 1
        if (qDepth === 0 && colonIdx < 0) colonIdx = i
      } else if (qIdx < 0 && ch === '&' && masked[i + 1] === '&') {
        andIdx = i
        i += 1
      }
    }
  }
  if (qIdx >= 0 && colonIdx > qIdx) {
    parseSpreadExpr(s.slice(qIdx + 1, colonIdx), target)
    parseSpreadExpr(s.slice(colonIdx + 1), target)
    return
  }
  if (andIdx >= 0) {
    parseSpreadExpr(s.slice(andIdx + 2), target)
    return
  }
  target.dynamic = true
}

function parseObjectLiteralKeys(objSrc) {
  const keys = new Set()
  const optionalKeys = new Set()
  const target = { keys, optionalKeys, dynamic: false }
  const inner = objSrc.trim().slice(1, -1).trim()
  if (!inner) return target
  for (const rawEntry of splitTopLevel(inner, ',', { rustMode: false, trackAngles: false })) {
    const entry = rawEntry.trim()
    if (!entry) continue
    if (entry.startsWith('...')) {
      parseSpreadExpr(entry.slice(3), target)
      continue
    }
    const colonParts = splitTopLevel(entry, ':', { rustMode: false, trackAngles: false })
    const lhs = colonParts[0].trim()
    const keyMatch = lhs.match(/^(?:['"]([A-Za-z0-9_$]+)['"]|([A-Za-z_$][A-Za-z0-9_$]*))$/)
    if (keyMatch) {
      keys.add(keyMatch[1] ?? keyMatch[2])
    } else {
      target.dynamic = true
    }
  }
  return target
}

/**
 * 提取 ipc.ts 中全部 `call`/`invoke` 命令名及每次调用传入的参数对象键集合。
 */
export function extractIpcCalls(rawIpcSrc) {
  const src = stripJsComments(rawIpcSrc)
  const masked = maskJsLiterals(src)
  const called = new Set()
  const calls = new Map()
  let i = 0
  let prevWord = ''
  let prevChar = ''
  while (i < src.length) {
    const ch = src[i]
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch
      i += 1
      while (i < src.length) {
        if (src[i] === '\\') {
          i += 2
          continue
        }
        if (src[i] === q) {
          i += 1
          break
        }
        i += 1
      }
      prevWord = ''
      prevChar = q
      continue
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j])) j += 1
      const word = src.slice(i, j)
      if ((word === 'call' || word === 'invoke') && prevWord !== 'function' && prevChar !== '.') {
        let k = j
        while (k < src.length && /\s/.test(src[k])) k += 1
        let ok = true
        if (src[k] === '<') {
          let depth = 0
          let quote = null
          while (k < src.length) {
            const c = src[k]
            if (quote) {
              if (c === '\\') {
                k += 2
                continue
              }
              if (c === quote) quote = null
              k += 1
              continue
            }
            if (c === "'" || c === '"' || c === '`') {
              quote = c
              k += 1
              continue
            }
            if (c === '=' && src[k + 1] === '>') {
              k += 2
              continue
            }
            if (c === '<') depth += 1
            else if (c === '>') {
              depth -= 1
              if (depth === 0) {
                k += 1
                break
              }
            }
            k += 1
          }
          if (depth !== 0) ok = false
          while (ok && k < src.length && /\s/.test(src[k])) k += 1
        }
        if (ok && src[k] === '(') {
          const openParen = k
          const closeParen = findMatchingDelim(masked, openParen, '(', ')', { alreadyMasked: true })
          k += 1
          while (k < src.length && /\s/.test(src[k])) k += 1
          const q = src[k]
          if (q === "'" || q === '"') {
            const start = k + 1
            const end = src.indexOf(q, start)
            if (end > start) {
              const name = src.slice(start, end)
              if (/^[a-z0-9_]+$/.test(name)) {
                called.add(name)
                if (closeParen > end) {
                  const argList = splitTopLevel(src.slice(openParen + 1, closeParen), ',', {
                    maskedSrc: masked.slice(openParen + 1, closeParen),
                  })
                  const secondArg = (argList[1] ?? '').trim()
                  let parsed
                  if (!secondArg || secondArg === 'undefined') {
                    parsed = { keys: new Set(), optionalKeys: new Set(), dynamic: false }
                  } else if (secondArg.startsWith('{') && secondArg.endsWith('}')) {
                    parsed = parseObjectLiteralKeys(secondArg)
                  } else {
                    parsed = { keys: new Set(), optionalKeys: new Set(), dynamic: true }
                  }
                  const list = calls.get(name) ?? []
                  list.push(parsed)
                  calls.set(name, list)
                }
              }
            }
          }
        }
      }
      prevWord = word
      prevChar = word[word.length - 1]
      i = j
      continue
    }
    if (!/\s/.test(ch)) {
      prevWord = ''
      prevChar = ch
    }
    i += 1
  }
  return { called, calls }
}

/**
 * 提取 ipc.ts 中全部 `call<...>('cmd'` / `call('cmd'` / `invoke<...>('cmd'` / `invoke('cmd'` 调用名。
 * 跳过字符串字面量，并使用平衡 `<...>` 扫描处理嵌套泛型与箭头类型。
 */
export function extractCalledCommands(rawIpcSrc) {
  return extractIpcCalls(rawIpcSrc).called
}

/**
 * 提取 mock.ts / mockPlayer.ts 中每个 `case 'cmd':` 分支实际读取的 `args` 字段名。
 */
export function extractMockArgReads(rawMockSrc, { alreadyStripped = false } = {}) {
  const src = alreadyStripped ? rawMockSrc : stripJsComments(rawMockSrc)
  const masked = maskJsLiterals(src)
  const reads = new Map()
  const switchRe = /\bswitch\s*\(/g
  let sm
  while ((sm = switchRe.exec(masked)) !== null) {
    const openParen = masked.indexOf('(', sm.index)
    const closeParen = findMatchingDelim(masked, openParen, '(', ')', { alreadyMasked: true })
    if (closeParen < 0) continue
    const switchExpr = src.slice(openParen + 1, closeParen).trim()
    if (!/^(?:command|cmd)$/.test(switchExpr)) continue
    let braceIdx = closeParen + 1
    while (braceIdx < masked.length && /\s/.test(masked[braceIdx])) braceIdx += 1
    if (masked[braceIdx] !== '{') continue
    const endBrace = findMatchingDelim(masked, braceIdx, '{', '}', { alreadyMasked: true })
    if (endBrace < 0) continue

    const body = src.slice(braceIdx + 1, endBrace)
    const maskedBody = masked.slice(braceIdx + 1, endBrace)
    // 找出本层 switch 顶层的 case / default 偏移（在已掩码源码上扫，避免字符串里的 } 或 case 截断）
    const labels = []
    let depth = 0
    for (let i = 0; i < maskedBody.length; i += 1) {
      const ch = maskedBody[i]
      if (ch === '{' || ch === '(' || ch === '[') depth += 1
      else if (ch === '}' || ch === ')' || ch === ']') depth = Math.max(0, depth - 1)
      else if (depth === 0) {
        const restMasked = maskedBody.slice(i)
        const cm = restMasked.match(/^case\s+(['"])\s*\1\s*:/)
        if (cm && (i === 0 || !/[A-Za-z0-9_$]/.test(maskedBody[i - 1]))) {
          const rawCase = body.slice(i, i + cm[0].length)
          const nameMatch = rawCase.match(/^case\s+['"]([a-z0-9_]+)['"]\s*:/)
          if (nameMatch) {
            labels.push({ kind: 'case', name: nameMatch[1], start: i, bodyStart: i + cm[0].length })
          }
          i += cm[0].length - 1
          continue
        }
        const dm = restMasked.match(/^default\s*:/)
        if (dm && (i === 0 || !/[A-Za-z0-9_$]/.test(maskedBody[i - 1]))) {
          labels.push({ kind: 'default', name: null, start: i, bodyStart: i + dm[0].length })
          i += dm[0].length - 1
          continue
        }
      }
    }

    // 合并连续空穿透 case 组，把它们对应的分支体解析出读取的 args 键
    let idx = 0
    while (idx < labels.length) {
      const group = []
      while (idx < labels.length) {
        const cur = labels[idx]
        const nextStart = idx + 1 < labels.length ? labels[idx + 1].start : body.length
        const slice = body.slice(cur.bodyStart, nextStart)
        const maskedSlice = maskedBody.slice(cur.bodyStart, nextStart)
        if (cur.kind === 'case') group.push(cur.name)
        idx += 1
        if (maskedSlice.trim().length > 0 || cur.kind === 'default') {
          if (group.length > 0) {
            const keys = new Set()
            for (const m of maskedSlice.matchAll(/(?<![A-Za-z0-9_$.])args\s*\??\.\s*([A-Za-z_$][A-Za-z0-9_$]*)/g)) {
              keys.add(m[1])
            }
            for (const m of maskedSlice.matchAll(/(?<![A-Za-z0-9_$.])args\s*(?:\?\.\s*)?\[\s*(['"])\s*\1\s*\]/g)) {
              const rawMatch = slice.slice(m.index, m.index + m[0].length)
              const km = rawMatch.match(/\[\s*['"]([A-Za-z0-9_$]+)['"]\s*\]/)
              if (km) keys.add(km[1])
            }
            for (const m of maskedSlice.matchAll(/(?<![A-Za-z0-9_$.])[A-Za-z_$][A-Za-z0-9_$]*\s*\(\s*args\s*,\s*(['"])\s*\1/g)) {
              const rawMatch = slice.slice(m.index, m.index + m[0].length)
              const km = rawMatch.match(/,\s*['"]([A-Za-z0-9_$]+)['"]/)
              if (km) keys.add(km[1])
            }
            const destructRe = /\b(?:const|let|var)\s*\{/g
            let dm
            while ((dm = destructRe.exec(maskedSlice)) !== null) {
              const openBrace = dm.index + dm[0].length - 1
              const closeBrace = findMatchingDelim(maskedSlice, openBrace, '{', '}', { alreadyMasked: true })
              if (closeBrace < 0) continue
              const after = maskedSlice.slice(closeBrace + 1)
              if (/^\s*=\s*args(?![A-Za-z0-9_$.\[])/.test(after)) {
                const inside = slice.slice(openBrace + 1, closeBrace)
                for (const part of splitTopLevel(inside, ',', {
                  rustMode: false,
                  trackAngles: false,
                  maskedSrc: maskedSlice.slice(openBrace + 1, closeBrace),
                })) {
                  const km = part.trim().match(/^([A-Za-z_$][A-Za-z0-9_$]*)/)
                  if (km) keys.add(km[1])
                }
              }
              destructRe.lastIndex = closeBrace + 1
            }
            for (const cmdName of group) {
              const prev = reads.get(cmdName) ?? new Set()
              for (const k of keys) prev.add(k)
              reads.set(cmdName, prev)
            }
          }
          break
        }
      }
    }
  }
  return reads
}

function parseRegisteredHandlers(cleanLib) {
  const startMatch = cleanLib.match(/generate_handler!\s*\[/)
  if (!startMatch || startMatch.index === undefined) return null
  const openIdx = startMatch.index + startMatch[0].length
  let depth = 1
  let i = openIdx
  while (i < cleanLib.length && depth > 0) {
    if (cleanLib[i] === '[') depth += 1
    else if (cleanLib[i] === ']') depth -= 1
    i += 1
  }
  if (depth !== 0) return null
  const body = cleanLib.slice(openIdx, i - 1)
  const registered = new Set()
  for (const rawEntry of body.split(',')) {
    const cleaned = rawEntry.replace(/#\[[^\]]*\]/g, '').trim()
    if (!cleaned) continue
    const leaf = cleaned.split('::').pop()?.trim() ?? ''
    if (/^[a-z][a-z0-9_]*$/.test(leaf)) {
      registered.add(leaf)
    }
  }
  return registered
}

const IPC_SPECIFIER_RE = /(?:^|\/)ipc(?:\.[jt]s)?$/

/** 在 const 声明后扫描直到顶层赋值 `=`（跨越泛型、括号与函数类型 `=>`），返回 `=` 后的起始偏移。 */
function findConstInitOffset(src, from) {
  let i = from
  let paren = 0
  let bracket = 0
  let brace = 0
  let angle = 0
  let quote = null
  while (i < src.length) {
    const ch = src[i]
    if (quote) {
      if (ch === '\\') { i += 2; continue }
      if (ch === quote) quote = null
      i += 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; i += 1; continue }
    if (ch === '(') paren += 1
    else if (ch === ')') paren = Math.max(0, paren - 1)
    else if (ch === '[') bracket += 1
    else if (ch === ']') bracket = Math.max(0, bracket - 1)
    else if (ch === '{') brace += 1
    else if (ch === '}') brace = Math.max(0, brace - 1)
    else if (ch === '<') angle += 1
    else if (ch === '>' && src[i - 1] !== '=') angle = Math.max(0, angle - 1)
    else if (paren === 0 && bracket === 0 && brace === 0 && angle === 0) {
      if (ch === '=' && src[i + 1] !== '>' && src[i + 1] !== '=') return i + 1
      if (ch === ';' || ch === '\n') {
        if (ch === ';') return -1
      }
    }
    i += 1
  }
  return -1
}

function isCallableRhs(rhs) {
  return /^(?:async\s+)?(?:\(|(?:<[^>]+>\s*)?\(|[A-Za-z_$][A-Za-z0-9_$]*\s*=>|function\b)/.test(rhs.trimStart())
}

/** 提取 ipc.ts 导出的全部函数/可调用常量包装名（支持泛型函数、函数类型 const、单参箭头和 export 列表，忽略纯类型导出）。 */
export function extractExportedWrappers(rawIpcSrc) {
  const src = stripJsComments(rawIpcSrc)
  const callableDecls = new Set()
  const names = new Set()

  for (const m of src.matchAll(/\b(export\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?:<[^>{}]*>\s*)?\(/g)) {
    callableDecls.add(m[2])
    if (m[1]) names.add(m[2])
  }
  for (const m of src.matchAll(/\b(export\s+)?const\s+([A-Za-z_$][A-Za-z0-9_$]*)\b/g)) {
    const initOffset = findConstInitOffset(src, m.index + m[0].length)
    if (initOffset < 0) continue
    if (isCallableRhs(src.slice(initOffset, initOffset + 120))) {
      callableDecls.add(m[2])
      if (m[1]) names.add(m[2])
    }
  }
  for (const m of src.matchAll(/\bexport\s+(?!type\b)\{([^}]+)\}(?!\s*from\b)/g)) {
    for (const rawItem of m[1].split(',')) {
      const item = rawItem.trim()
      if (!item || /^type\s+/.test(item)) continue
      const parts = item.split(/\s+as\s+/)
      const localName = parts[0].trim()
      const exportedName = (parts[1] ?? parts[0]).trim()
      if (callableDecls.has(localName)) names.add(exportedName)
    }
  }
  return names
}

/** 统计前端消费文件通过 ipc 模块实际引用的导出名（避免同名局部变量或字符串造成假阴性）。 */
function extractUsedIpcExports(consumerSources) {
  const used = new Set()
  for (const rawSrc of consumerSources) {
    const src = stripJsComments(rawSrc)
    const namespaces = new Set()
    for (const m of src.matchAll(/\bimport\s+\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s+['"]([^'"]+)['"]/g)) {
      if (IPC_SPECIFIER_RE.test(m[2])) namespaces.add(m[1])
    }
    for (const m of src.matchAll(/\bimport\s+(?!type\b)\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/g)) {
      if (!IPC_SPECIFIER_RE.test(m[2])) continue
      for (const rawItem of m[1].split(',')) {
        const item = rawItem.trim()
        if (!item || /^type\s+/.test(item)) continue
        const exportedName = item.split(/\s+as\s+/)[0].trim()
        if (exportedName) used.add(exportedName)
      }
    }
    for (const m of src.matchAll(/\bexport\s+(?!type\b)\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]/g)) {
      if (!IPC_SPECIFIER_RE.test(m[2])) continue
      for (const rawItem of m[1].split(',')) {
        const item = rawItem.trim()
        if (!item || /^type\s+/.test(item)) continue
        const exportedName = item.split(/\s+as\s+/)[0].trim()
        if (exportedName) used.add(exportedName)
      }
    }
    for (const ns of namespaces) {
      for (const m of src.matchAll(new RegExp(`\\b${ns}\\s*\\.\\s*([A-Za-z_$][A-Za-z0-9_$]*)`, 'g'))) {
        used.add(m[1])
      }
      for (const m of src.matchAll(new RegExp(`\\b${ns}\\s*\\[\\s*['"]([A-Za-z_$][A-Za-z0-9_$]*)['"]\\s*\\]`, 'g'))) {
        used.add(m[1])
      }
    }
  }
  return used
}

function collectConsumerSources(rootDir, excludeFiles) {
  const out = []
  const excluded = new Set(excludeFiles.map((file) => path.resolve(file)))
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(ts|tsx)$/.test(entry.name) && !excluded.has(path.resolve(full))) {
        out.push(fs.readFileSync(full, 'utf8'))
      }
    }
  }
  walk(rootDir)
  return out
}

export function auditIpc({ ipcSrc, libSrc, mockSrc, mockPlayerSrc, contractSrc, consumerSources }) {
  const errors = []
  const { called, calls } = extractIpcCalls(ipcSrc)

  const cleanLib = stripRustComments(libSrc)
  const registered = parseRegisteredHandlers(cleanLib)
  const commandParams = extractRustCommandParams(cleanLib, { alreadyStripped: true })
  if (!registered) {
    errors.push('找不到 generate_handler! 列表：lib.rs 结构变了？')
    return {
      ok: false,
      called,
      registered: new Set(),
      mocked: new Set(),
      commandParams,
      missing: [],
      dead: [],
      unmocked: [],
      unusedExports: [],
      paramMismatches: [],
      mockParamMismatches: [],
      errors,
    }
  }

  const mocked = new Set()
  const mockReads = new Map()
  for (const src of [mockSrc, mockPlayerSrc]) {
    const cleanMock = stripJsComments(src)
    for (const m of cleanMock.matchAll(/\bcase\s+['"]([a-z0-9_]+)['"]\s*:/g)) {
      mocked.add(m[1])
    }
    for (const [cmd, keys] of extractMockArgReads(cleanMock, { alreadyStripped: true })) {
      const merged = mockReads.get(cmd) ?? new Set()
      for (const k of keys) merged.add(k)
      mockReads.set(cmd, merged)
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

  let unusedExports = []
  if (Array.isArray(consumerSources)) {
    const exported = extractExportedWrappers(ipcSrc)
    const used = extractUsedIpcExports(consumerSources)
    unusedExports = [...exported]
      .filter((name) => !used.has(name))
      .sort()
    if (unusedExports.length > 0) {
      errors.push(`ipc.ts 导出了前端从未调用的包装函数：${unusedExports.join(', ')}`)
    }
  }

  const unparsedCommands = [...registered].filter((cmd) => !commandParams.has(cmd)).sort()
  if (unparsedCommands.length > 0) {
    errors.push(`已注册命令缺少可解析的 #[tauri::command] 参数定义：${unparsedCommands.join(', ')}`)
  }

  const paramMismatches = []
  const mockParamMismatches = []
  for (const [cmd, spec] of commandParams) {
    const callSites = calls.get(cmd) ?? []
    for (const site of callSites) {
      const sent = new Set([...site.keys, ...site.optionalKeys])
      const extra = [...sent].filter((k) => !spec.allowed.has(k)).sort()
      const missingReq = site.dynamic
        ? []
        : [...spec.required].filter((k) => !site.keys.has(k)).sort()
      if (extra.length > 0 || missingReq.length > 0) {
        const parts = []
        if (extra.length > 0) parts.push(`多余或命名不匹配键 [${extra.join(', ')}]`)
        if (missingReq.length > 0) parts.push(`缺少必填键 [${missingReq.join(', ')}]`)
        const detail = `${cmd}（rename_all=${spec.renameAll}）：${parts.join('，')}；后端允许 [${[...spec.allowed].sort().join(', ')}]`
        paramMismatches.push(detail)
        errors.push(`IPC 参数不匹配：${detail}`)
      }
    }
    const readKeys = mockReads.get(cmd)
    if (readKeys && readKeys.size > 0) {
      const unknownMock = [...readKeys].filter((k) => !spec.allowed.has(k)).sort()
      if (unknownMock.length > 0) {
        const detail = `${cmd}：mock 读取了后端不存在的参数 [${unknownMock.join(', ')}]；后端允许 [${[...spec.allowed].sort().join(', ')}]`
        mockParamMismatches.push(detail)
        errors.push(`Mock 参数不一致：${detail}`)
      }
    }
  }

  const rustChannel = cleanLib.match(/\bconst\s+CHANNEL\s*:\s*&str\s*=\s*"([^"]+)"/)?.[1]
  const tsChannel = stripJsComments(contractSrc).match(/\bexport\s+const\s+EVENT_CHANNEL\s*=\s*['"]([^'"]+)['"]/)?.[1]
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
    commandParams,
    unparsedCommands,
    missing,
    dead,
    unmocked,
    unusedExports,
    paramMismatches,
    mockParamMismatches,
    errors,
  }
}

function main() {
  const root = path.resolve(import.meta.dirname, '..')
  const ipcFile = path.join(root, 'apps/desktop/src/shared/lib/ipc.ts')
  const mockFile = path.join(root, 'apps/desktop/src/shared/lib/mock.ts')
  const mockPlayerFile = path.join(root, 'apps/desktop/src/shared/lib/mockPlayer.ts')
  const contractFile = path.join(root, 'apps/desktop/src/shared/lib/contract.ts')
  const result = auditIpc({
    ipcSrc: fs.readFileSync(ipcFile, 'utf8'),
    libSrc: fs.readFileSync(path.join(root, 'apps/desktop/src-tauri/src/lib.rs'), 'utf8'),
    mockSrc: fs.readFileSync(mockFile, 'utf8'),
    mockPlayerSrc: fs.readFileSync(mockPlayerFile, 'utf8'),
    contractSrc: fs.readFileSync(contractFile, 'utf8'),
    consumerSources: collectConsumerSources(path.join(root, 'apps/desktop/src'), [
      ipcFile,
      mockFile,
      mockPlayerFile,
      contractFile,
    ]),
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
