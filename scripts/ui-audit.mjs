#!/usr/bin/env node
/**
 * 主题颜色静态检查。
 *
 * 只报「确定是错」的组合，不报「可能有问题」的写法，这样退出码 0/1 就可信。
 * 覆盖在图片或视频上的深色遮罩（时长角标、播放遮罩、视频浮层）是合法的，
 * 它们出现在 DARK_CONTEXT_FILES 里的文件时会被跳过。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(import.meta.dirname, '../apps/desktop/src')

// 这些文件整体是深色语境（全屏视频浮层、banner 深色遮罩），浅色字合法
const DARK_CONTEXT_FILES = [
  // 播放器控制条浮在画面上，文字与描边都压在黑色视频画面上
  'features/watch/WatchPlayer.tsx',
  'features/watch/WatchEndOverlay.tsx',
  'features/watch/PlaybackDiagnostics.tsx',
  // 卡片动作排压在封面图的黑色渐变上
  'features/tracks/CardActions.tsx',
  // 发现页轮播的标题与按钮压在封面图上，白字是唯一可读的选择
  'features/home/HeroBanner.tsx',
]

// 封面上的字母字画在图片上，白色是对的，不参与浅色主题检查
const ON_IMAGE_PROPS = ['glyphClassName']

const RULES = [
  {
    name: '深底 + 深字（文字完全不可见）',
    re: /(?<![:\w-])bg-black\/\d+[^"'`]*(?<![:\w-])text-\[var\(--text-[123]\)\]/,
    skipDarkContext: false,
    hint: '深色遮罩上用了深色文字，改用 text-white',
  },
  {
    name: '主题色实心背景 + 固定白字',
    re: /(?<![:\w-])bg-\[var\(--(?:accent[\w-]*|danger|warn|ok|coin)\)\][^"'`]*(?<![:\w-])text-white\b/,
    skipDarkContext: false,
    hint: '强调色使用 --accent-fill 和 --accent-on-fill，语义色使用 --status-on-fill',
  },
  {
    name: 'hover:text-white（浅色底上悬停即消失）',
    re: /hover:text-white\b/,
    skipDarkContext: true,
    hint: '改用 hover:text-[var(--text-1)]',
  },
  {
    name: '深色卡片底（深色主题遗留）',
    re: /bg-\[#0[0-9a-f]{5}\]/,
    skipDarkContext: false,
    hint: '改用 var(--panel)',
  },
  {
    name: '半透明白字（只可能出现在深色底上）',
    re: /text-white\/\d+/,
    skipDarkContext: true,
    hint: '浅色界面上读不到；图片/视频上的文字属于 DARK_CONTEXT 或加 ui-audit-ok',
  },
  {
    name: '白描边（浅色底上看不见）',
    re: /border-white\/\d+/,
    skipDarkContext: true,
    hint: '改用 var(--line) 或强调色；图片上的描边可保留',
  },
  {
    // 深色主题那套霓虹色（浅绿/亮粉/亮青）在白底上对比度极低。
    // 这两条是实测发现的：下载状态与歌词高亮都踩过。
    name: '深色主题的霓虹色（浅色底上看不清）',
    re: /#(7bf0a0|ff6b8a|5ce1e6|00ffcc|ff5c8a)\b/i,
    skipDarkContext: true,
    hint: '改用语义色 var(--ok)、var(--danger) 或 var(--accent-strong)',
  },
  {
    // 浅色主题上从 #fff 起头的文字渐变，等于把字画没了。
    name: '文字渐变从白色起头（浅色底上字会消失）',
    re: /linear-gradient\([^)]*#fff(fff)?\s+\d/i,
    skipDarkContext: true,
    hint: '起手色改用 var(--text-1) 这类深色',
  },
]

const PAIR_RULES = [
  {
    name: '深底 + 深字（文字完全不可见）',
    a: /(?<![:\w-])bg-black\/\d+\b/,
    b: /(?<![:\w-])text-\[var\(--text-[123]\)\]/,
    hint: '深色遮罩上用了深色文字，改用 text-white',
  },
  {
    name: '主题色实心背景 + 固定白字',
    a: /(?<![:\w-])bg-\[var\(--(?:accent[\w-]*|danger|warn|ok|coin)\)\]/,
    b: /(?<![:\w-])text-white\b/,
    hint: '强调色使用 --accent-fill 和 --accent-on-fill，语义色使用 --status-on-fill',
  },
  {
    name: '悬停主题色实心背景 + 悬停固定白字',
    a: /(?<![:\w-])hover:bg-\[var\(--(?:accent[\w-]*|danger|warn|ok|coin)\)\]/,
    b: /(?<![:\w-])hover:text-white\b/,
    hint: '悬停强调色使用 hover:bg-[var(--accent-fill)] 和 hover:text-[var(--accent-on-fill)]',
  },
]

function walk(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (/\.(tsx|ts|css)$/.test(name)) out.push(p)
  }
  return out
}

function lineNumberAt(source, index) {
  let line = 1
  for (let i = 0; i < index; i += 1) {
    if (source.charCodeAt(i) === 10) line += 1
  }
  return line
}

/**
 * 提取 JSX className 属性块（支持单行字符串、多行数组、嵌套模板字面量）。
 * 返回每块内所有字符串片段及它们是否处于无条件（非三元分支）位置。
 */
export function extractClassNameBlocks(source) {
  const blocks = []
  const re = /\bclassName\s*=\s*/g
  let match
  while ((match = re.exec(source))) {
    const start = match.index
    const i = match.index + match[0].length
    const opener = source[i]
    if (opener === '"' || opener === "'") {
      let end = -1
      for (let j = i + 1; j < source.length; j += 1) {
        if (source[j] === '\\') { j += 1; continue }
        if (source[j] === opener) { end = j; break }
      }
      if (end < 0) continue
      const text = source.slice(i + 1, end)
      blocks.push({ start, end: end + 1, raw: source.slice(start, end + 1), segments: [{ text, unconditional: true }] })
      re.lastIndex = end + 1
      continue
    }
    if (opener !== '{') continue
    const stack = ['brace']
    let quote = null
    let end = -1
    for (let j = i + 1; j < source.length; j += 1) {
      const ch = source[j]
      if (quote) {
        if (ch === '\\') { j += 1; continue }
        if (quote === '`' && ch === '$' && source[j + 1] === '{') {
          quote = null
          stack.push('tpl-expr')
          j += 1
          continue
        }
        if (ch === quote) quote = null
        continue
      }
      if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
      if (ch === '/' && source[j + 1] === '/') {
        const nl = source.indexOf('\n', j)
        j = nl < 0 ? source.length : nl
        continue
      }
      if (ch === '/' && source[j + 1] === '*') {
        const close = source.indexOf('*/', j + 2)
        j = close < 0 ? source.length : close + 1
        continue
      }
      if (ch === '{') stack.push('brace')
      else if (ch === '}') {
        const top = stack.pop()
        if (top === 'tpl-expr') quote = '`'
        else if (stack.length === 0) { end = j + 1; break }
      }
    }
    if (end < 0) continue
    const raw = source.slice(start, end)
    const inner = source.slice(i + 1, end - 1)
    const segments = parseClassSegments(inner)
    blocks.push({ start, end, raw, segments })
    re.lastIndex = end
  }
  return blocks
}

function isWholeTemplateLiteral(str) {
  if (!str.startsWith('`') || !str.endsWith('`') || str.length < 2) return false
  const stack = []
  let quote = '`'
  for (let i = 1; i < str.length; i += 1) {
    const ch = str[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (quote === '`' && ch === '$' && str[i + 1] === '{') {
        quote = null
        stack.push('tpl-expr')
        i += 1
        continue
      }
      if (ch === quote) {
        quote = null
        if (stack.length === 0) return i === str.length - 1
      }
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === '/' && str[i + 1] === '/') {
      const nl = str.indexOf('\n', i)
      i = nl < 0 ? str.length : nl
      continue
    }
    if (ch === '/' && str[i + 1] === '*') {
      const close = str.indexOf('*/', i + 2)
      i = close < 0 ? str.length : close + 1
      continue
    }
    if (ch === '{') stack.push('brace')
    else if (ch === '}') {
      const top = stack.pop()
      if (top === 'tpl-expr') quote = '`'
    }
  }
  return false
}

function collectLiterals(source, unconditional, segments) {
  const stack = []
  let quote = null
  let cur = ''
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    if (quote) {
      if (ch === '\\') { cur += ch + (source[i + 1] ?? ''); i += 1; continue }
      if (quote === '`' && ch === '$' && source[i + 1] === '{') {
        if (cur.trim()) segments.push({ text: cur, unconditional: unconditional && stack.length === 0 })
        cur = ''
        quote = null
        stack.push('tpl-expr')
        i += 1
        continue
      }
      if (ch === quote) {
        if (cur.trim()) segments.push({ text: cur, unconditional: unconditional && stack.length === 0 })
        cur = ''
        quote = null
        continue
      }
      cur += ch
      continue
    }
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i)
      i = nl < 0 ? source.length : nl
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2)
      i = close < 0 ? source.length : close + 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; cur = ''; continue }
    if (ch === '{') stack.push('brace')
    else if (ch === '}') {
      const top = stack.pop()
      if (top === 'tpl-expr') { quote = '`'; cur = '' }
    }
  }
}

function stripStringsAndComments(source) {
  let out = ''
  const stack = []
  let quote = null
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (quote === '`' && ch === '$' && source[i + 1] === '{') {
        quote = null
        stack.push('tpl-expr')
        out += ' '
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i)
      i = nl < 0 ? source.length : nl
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2)
      i = close < 0 ? source.length : close + 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ' '; continue }
    if (ch === '{') stack.push('brace')
    else if (ch === '}') {
      const top = stack.pop()
      if (top === 'tpl-expr') { quote = '`'; out += ' '; continue }
    }
    out += ch
  }
  return out
}

function splitTopLevel(input, delimiter) {
  const parts = []
  let buf = ''
  let paren = 0
  let bracket = 0
  const braceStack = []
  let quote = null
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (quote) {
      buf += ch
      if (ch === '\\') { buf += input[i + 1] ?? ''; i += 1; continue }
      if (quote === '`' && ch === '$' && input[i + 1] === '{') {
        buf += '{'
        quote = null
        braceStack.push('tpl-expr')
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '/' && input[i + 1] === '/') {
      const nl = input.indexOf('\n', i)
      i = nl < 0 ? input.length : nl
      continue
    }
    if (ch === '/' && input[i + 1] === '*') {
      const close = input.indexOf('*/', i + 2)
      i = close < 0 ? input.length : close + 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; buf += ch; continue }
    if (ch === '(') paren += 1
    else if (ch === ')') paren -= 1
    else if (ch === '[') bracket += 1
    else if (ch === ']') bracket -= 1
    else if (ch === '{') braceStack.push('brace')
    else if (ch === '}') {
      const top = braceStack.pop()
      if (top === 'tpl-expr') quote = '`'
    } else if (ch === delimiter && paren === 0 && bracket === 0 && braceStack.length === 0) {
      parts.push(buf)
      buf = ''
      continue
    }
    buf += ch
  }
  if (buf.trim()) parts.push(buf)
  return parts
}

function hasTopLevelConditional(input) {
  let paren = 0
  let bracket = 0
  const braceStack = []
  let quote = null
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (quote === '`' && ch === '$' && input[i + 1] === '{') {
        quote = null
        braceStack.push('tpl-expr')
        i += 1
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '/' && input[i + 1] === '/') {
      const nl = input.indexOf('\n', i)
      i = nl < 0 ? input.length : nl
      continue
    }
    if (ch === '/' && input[i + 1] === '*') {
      const close = input.indexOf('*/', i + 2)
      i = close < 0 ? input.length : close + 1
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    if (ch === '(') paren += 1
    else if (ch === ')') paren -= 1
    else if (ch === '[') bracket += 1
    else if (ch === ']') bracket -= 1
    else if (ch === '{') braceStack.push('brace')
    else if (ch === '}') {
      const top = braceStack.pop()
      if (top === 'tpl-expr') quote = '`'
    } else if (paren === 0 && bracket === 0 && braceStack.length === 0) {
      if (ch === '?' || ch === ':') return true
      if ((ch === '&' && input[i + 1] === '&') || (ch === '|' && input[i + 1] === '|')) return true
    }
  }
  return false
}

export function parseClassSegments(expr) {
  const trimmed = expr.trim()
  const segments = []
  // 模板字面量：外层静态段是无条件类名，${...} 内的字面量可能是条件分支。
  if (isWholeTemplateLiteral(trimmed)) {
    collectLiterals(trimmed, true, segments)
    return segments
  }
  // 其他表达式（如 [base, cond ? a : b].join(' ') 或 clsx(base, cond && a)）：按顶层逗号拆分。
  let body = trimmed
  const callMatch = /^(?:clsx|cn|classNames)\(([\s\S]*)\)$/.exec(trimmed)
  if (trimmed.startsWith('[') && /\.join\(/.test(trimmed)) {
    body = trimmed.slice(1, trimmed.lastIndexOf(']'))
  } else if (callMatch) {
    body = callMatch[1]
  }
  for (const commaPart of splitTopLevel(body, ',')) {
    if (hasTopLevelConditional(commaPart)) {
      collectLiterals(commaPart, false, segments)
      continue
    }
    for (const part of splitTopLevel(commaPart, '+')) {
      const codeOnly = stripStringsAndComments(part)
      const conditional = /[?:]|&&|\|\|/.test(codeOnly)
      collectLiterals(part, !conditional, segments)
    }
  }
  return segments
}

/** 跳过 JSX 属性中的 `{...}` 表达式（支持嵌套大括号、字符串、注释和嵌套模板字面量）。 */
function skipJsxExpr(source, start) {
  let i = start + 1
  const braceStack = ['jsx-expr']
  let quote = null
  while (i < source.length && braceStack.length > 0) {
    const ch = source[i]
    if (quote) {
      if (ch === '\\') { i += 2; continue }
      if (quote === '`' && ch === '$' && source[i + 1] === '{') {
        quote = null
        braceStack.push('tpl-expr')
        i += 2
        continue
      }
      if (ch === quote) quote = null
      i += 1
      continue
    }
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i)
      i = nl < 0 ? source.length : nl + 1
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2)
      i = close < 0 ? source.length : close + 2
      continue
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch
      i += 1
      continue
    }
    if (ch === '{') { braceStack.push('brace'); i += 1; continue }
    if (ch === '}') {
      const top = braceStack.pop()
      if (top === 'tpl-expr') quote = '`'
      i += 1
      continue
    }
    i += 1
  }
  return i
}

/** 提取 TSX 中的原生 <button ...> 开始标签并准确解析顶层属性名以判断显式 type 属性。 */
export function extractButtonOpenTags(source) {
  const tags = []
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    if (ch === '/' && source[i + 1] === '/') {
      const prev = i > 0 ? source[i - 1] : '\n'
      if (prev !== ':') {
        const nl = source.indexOf('\n', i)
        i = nl < 0 ? source.length : nl + 1
        continue
      }
    }
    if (ch === '/' && source[i + 1] === '*') {
      const close = source.indexOf('*/', i + 2)
      i = close < 0 ? source.length : close + 2
      continue
    }
    if (ch === '<' && source.startsWith('<button', i) && /[\s/>]/.test(source[i + 7] ?? '')) {
      const start = i
      let j = i + 7
      let hasType = false
      while (j < source.length) {
        while (j < source.length && /\s/.test(source[j])) j += 1
        if (j >= source.length) break
        if (source[j] === '/' && source[j + 1] === '/') {
          const nl = source.indexOf('\n', j)
          j = nl < 0 ? source.length : nl + 1
          continue
        }
        if (source[j] === '/' && source[j + 1] === '*') {
          const close = source.indexOf('*/', j + 2)
          j = close < 0 ? source.length : close + 2
          continue
        }
        if (source[j] === '/' && source[j + 1] === '>') {
          j += 2
          tags.push({ start, end: j, raw: source.slice(start, j), hasType })
          break
        }
        if (source[j] === '>') {
          j += 1
          tags.push({ start, end: j, raw: source.slice(start, j), hasType })
          break
        }
        if (source[j] === '{') {
          j = skipJsxExpr(source, j)
          continue
        }
        const nameStart = j
        while (j < source.length && /[A-Za-z0-9_:-]/.test(source[j])) j += 1
        const attrName = source.slice(nameStart, j)
        if (!attrName) {
          j += 1
          continue
        }
        while (j < source.length && /\s/.test(source[j])) j += 1
        if (source[j] === '=') {
          j += 1
          while (j < source.length && /\s/.test(source[j])) j += 1
          if (attrName === 'type') hasType = true
          if (source[j] === '"' || source[j] === "'") {
            const q = source[j]
            j += 1
            while (j < source.length) {
              if (source[j] === '\\') { j += 2; continue }
              if (source[j] === q) { j += 1; break }
              j += 1
            }
          } else if (source[j] === '{') {
            j = skipJsxExpr(source, j)
          }
        } else if (attrName === 'type') {
          hasType = true
        }
      }
      i = j
      continue
    }
    i += 1
  }
  return tags
}

export function auditSource(source, rel) {
  const findings = []
  const seenFinding = new Set()
  const record = (finding) => {
    const key = `${finding.file}:${finding.line}:${finding.rule}`
    if (seenFinding.has(key)) return
    seenFinding.add(key)
    findings.push(finding)
  }
  const darkContext = DARK_CONTEXT_FILES.includes(rel)
  const lines = source.split('\n')
  for (const rule of RULES) {
    if (darkContext && rule.skipDarkContext) continue
    lines.forEach((line, i) => {
      rule.re.lastIndex = 0
      if (!rule.re.test(line)) return
      // 封面上的字母字画在图片上；行内标记可以显式放过
      const marked =
        line.includes('ui-audit-ok') ||
        (i > 0 && lines[i - 1].includes('ui-audit-ok')) ||
        ON_IMAGE_PROPS.some((prop) => line.includes(prop))
      if (marked) return
      record({ file: rel, line: i + 1, rule: rule.name, hint: rule.hint, snippet: line.trim().slice(0, 96) })
    })
  }
  if (/\.(tsx|ts)$/.test(rel)) {
    for (const block of extractClassNameBlocks(source)) {
      const line = lineNumberAt(source, block.start)
      const prevLine = line > 1 ? lines[line - 2] : ''
      if (block.raw.includes('ui-audit-ok') || prevLine.includes('ui-audit-ok')) continue
      for (const rule of PAIR_RULES) {
        const sameSegHit = block.segments.some((seg) => rule.a.test(seg.text) && rule.b.test(seg.text))
        const uncondA = block.segments.some((seg) => seg.unconditional && rule.a.test(seg.text))
        const uncondB = block.segments.some((seg) => seg.unconditional && rule.b.test(seg.text))
        const anyA = block.segments.some((seg) => rule.a.test(seg.text))
        const anyB = block.segments.some((seg) => rule.b.test(seg.text))
        if (sameSegHit || (uncondA && anyB) || (uncondB && anyA)) {
          record({
            file: rel,
            line,
            rule: rule.name,
            hint: rule.hint,
            snippet: lines[line - 1].trim().slice(0, 96),
          })
        }
      }
    }
  }
  if (rel.endsWith('.tsx')) {
    for (const tag of extractButtonOpenTags(source)) {
      if (tag.hasType) continue
      const line = lineNumberAt(source, tag.start)
      const prevLine = line > 1 ? lines[line - 2] : ''
      if (tag.raw.includes('ui-audit-ok') || prevLine.includes('ui-audit-ok')) continue
      record({
        file: rel,
        line,
        rule: '<button> 缺少显式 type 属性',
        hint: '为原生 <button> 显式写上 type="button" 或 type="submit"，避免在表单内误触提交',
        snippet: lines[line - 1].trim().slice(0, 96),
      })
    }
  }
  return findings
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const findings = []
  for (const file of walk(ROOT)) {
    const rel = relative(ROOT, file).split(sep).join('/')
    findings.push(...auditSource(readFileSync(file, 'utf8'), rel))
  }

  if (findings.length === 0) {
    console.log('✓ 没有发现已知的主题配色错误')
    process.exit(0)
  }

  console.log(`发现 ${findings.length} 处：\n`)
  let last = ''
  for (const f of findings) {
    if (f.rule !== last) {
      console.log(`── ${f.rule}\n   ${f.hint}`)
      last = f.rule
    }
    console.log(`   ${f.file}:${f.line}  ${f.snippet}`)
  }
  process.exit(1)
}
