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
    skipDarkContext: false,
    hint: '深色遮罩上用了深色文字，改用 text-white',
  },
  {
    name: '主题色实心背景 + 固定白字',
    a: /(?<![:\w-])bg-\[var\(--(?:accent[\w-]*|danger|warn|ok|coin)\)\]/,
    b: /(?<![:\w-])text-white\b/,
    skipDarkContext: false,
    hint: '强调色使用 --accent-fill 和 --accent-on-fill，语义色使用 --status-on-fill',
  },
  {
    name: '悬停主题色实心背景 + 悬停固定白字',
    a: /(?<![:\w-])hover:bg-\[var\(--(?:accent[\w-]*|danger|warn|ok|coin)\)\]/,
    b: /(?<![:\w-])hover:text-white\b/,
    skipDarkContext: false,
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

const REGEX_PREV_KEYWORDS = new Set([
  'return', 'case', 'throw', 'typeof', 'void', 'delete', 'in', 'instanceof', 'new', 'of', 'await', 'yield', 'else', 'do',
])
const REGEX_PREV_CHARS = new Set(['', '(', '[', '{', ',', ';', ':', '?', '=', '!', '&', '|', '^', '~', '+', '-', '*', '%'])
const QUOTE_CODE_PREV_CHARS = new Set(['', '(', '[', '{', ',', ';', ':', '?', '=', '+', '!'])

function skipComment(source, index) {
  if (source[index] !== '/') return -1
  if (source[index + 1] === '/') {
    const nl = source.indexOf('\n', index)
    return nl < 0 ? source.length : nl + 1
  }
  if (source[index + 1] === '*') {
    const close = source.indexOf('*/', index + 2)
    return close < 0 ? source.length : close + 2
  }
  return -1
}

function skipQuoted(source, start, quote = source[start]) {
  for (let i = start + 1; i < source.length; i += 1) {
    if (source[i] === '\\') { i += 1; continue }
    if (source[i] === quote) return i + 1
  }
  return source.length
}

function skipTemplateLiteral(source, start) {
  return scanJs(source, start + 1, source.length, {
    initialQuote: '`',
    onQuoteEnd: (_idx, stack) => {
      if (stack.length === 0) return false
    },
  })
}

function skipRegex(source, start) {
  let inClass = false
  for (let i = start + 1; i < source.length; i += 1) {
    const ch = source[i]
    if (ch === '\\') { i += 1; continue }
    if (ch === '\n' || ch === '\r') return -1
    if (ch === '[') inClass = true
    else if (ch === ']') inClass = false
    else if (ch === '/' && !inClass) {
      let end = i + 1
      while (end < source.length && /[a-z]/i.test(source[end])) end += 1
      return end
    }
  }
  return -1
}

function prevNonSpaceInfo(source, index) {
  let j = index - 1
  while (j >= 0 && /\s/.test(source[j])) j -= 1
  if (j < 0) return { ch: '', prev2: '', word: '' }
  const ch = source[j]
  const prev2 = j > 0 ? source[j - 1] + ch : ch
  if (!/[A-Za-z0-9_$]/.test(ch)) return { ch, prev2, word: '' }
  let start = j
  while (start > 0 && /[A-Za-z0-9_$]/.test(source[start - 1])) start -= 1
  return { ch, prev2, word: source.slice(start, j + 1) }
}

function canStartRegex(source, index) {
  if (index > 0 && source[index - 1] === '<') return false
  const { ch, prev2, word } = prevNonSpaceInfo(source, index)
  if (prev2 === '++' || prev2 === '--') return false
  if (prev2 === '=>') return true
  return REGEX_PREV_KEYWORDS.has(word) || REGEX_PREV_CHARS.has(ch)
}

function canStartCodeQuote(source, index) {
  const { ch, prev2, word } = prevNonSpaceInfo(source, index)
  if (prev2 === '&&' || prev2 === '||' || prev2 === '=>') return true
  return REGEX_PREV_KEYWORDS.has(word) || QUOTE_CODE_PREV_CHARS.has(ch)
}

/** 通用 JS/TS 词法遍历器：统一处理注释、引号、模板字面量插值与正则字面量。 */
function scanJs(source, start, end, hooks) {
  const stack = hooks.initialStack ? [...hooks.initialStack] : []
  let quote = hooks.initialQuote ?? null
  for (let i = start; i < end; i += 1) {
    const ch = source[i]
    if (quote) {
      if (ch === '\\') {
        hooks.onQuoteChar?.(ch + (source[i + 1] ?? ''), quote, stack)
        i += 1
        continue
      }
      if (quote === '`' && ch === '$' && source[i + 1] === '{') {
        hooks.onTemplateExprStart?.(stack)
        quote = null
        stack.push('tpl-expr')
        i += 1
        continue
      }
      if (ch === quote) {
        quote = null
        if (hooks.onQuoteEnd?.(i, stack) === false) return i + 1
        continue
      }
      hooks.onQuoteChar?.(ch, quote, stack)
      continue
    }
    const afterComment = skipComment(source, i)
    if (afterComment >= 0) {
      i = afterComment - 1
      continue
    }
    if (ch === '/' && canStartRegex(source, i)) {
      const afterRegex = skipRegex(source, i)
      if (afterRegex >= 0) {
        hooks.onToken?.(source.slice(i, afterRegex), stack)
        i = afterRegex - 1
        continue
      }
    }
    if ((ch === '"' || ch === "'" || ch === '`') && (!hooks.quoteGuard || hooks.quoteGuard(source, i))) {
      quote = ch
      hooks.onQuoteStart?.(ch, i, stack)
      continue
    }
    if (hooks.onCodeChar?.(ch, i, stack) === false) return i + 1
    if (ch === '{') {
      stack.push('brace')
    } else if (ch === '}') {
      const top = stack.pop()
      if (top === 'tpl-expr') {
        quote = '`'
        hooks.onTemplateResume?.(stack)
      }
      if (hooks.onBraceClose?.(top, i, stack) === false) return i + 1
    }
  }
  return end
}

/**
 * 提取 JSX className 属性块（支持单行字符串、多行数组、嵌套模板字面量）。
 * 跳过注释、字符串字面量、模板字面量与正则字面量中的伪匹配。
 */
export function extractClassNameBlocks(source) {
  const blocks = []
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    const afterComment = skipComment(source, i)
    if (afterComment >= 0) {
      i = afterComment
      continue
    }
    if (ch === '/' && canStartRegex(source, i)) {
      const afterRegex = skipRegex(source, i)
      if (afterRegex >= 0) {
        i = afterRegex
        continue
      }
    }
    if ((ch === '"' || ch === "'" || ch === '`') && canStartCodeQuote(source, i)) {
      i = ch === '`' ? skipTemplateLiteral(source, i) : skipQuoted(source, i, ch)
      continue
    }
    if (
      source.startsWith('className', i) &&
      !/[A-Za-z0-9_$-]/.test(source[i - 1] ?? '') &&
      /[\s=]/.test(source[i + 9] ?? '')
    ) {
      let j = i + 9
      while (j < source.length && /\s/.test(source[j])) j += 1
      if (source[j] !== '=') {
        i += 9
        continue
      }
      j += 1
      while (j < source.length && /\s/.test(source[j])) j += 1
      const opener = source[j]
      if (opener === '"' || opener === "'") {
        const after = skipQuoted(source, j, opener)
        if (after > j) {
          const text = source.slice(j + 1, after - 1)
          blocks.push({ start: i, end: after, raw: source.slice(i, after), segments: [{ text, unconditional: true }] })
          i = after
          continue
        }
      } else if (opener === '{') {
        let end = -1
        scanJs(source, j + 1, source.length, {
          initialStack: ['brace'],
          onBraceClose: (_top, idx, stack) => {
            if (stack.length === 0) {
              end = idx + 1
              return false
            }
          },
        })
        if (end >= 0) {
          const raw = source.slice(i, end)
          const inner = source.slice(j + 1, end - 1)
          blocks.push({ start: i, end, raw, segments: parseClassSegments(inner) })
          i = end
          continue
        }
      }
    }
    i += 1
  }
  return blocks
}

function isWholeTemplateLiteral(str) {
  if (!str.startsWith('`') || !str.endsWith('`') || str.length < 2) return false
  let closedAt = -1
  scanJs(str, 1, str.length, {
    initialQuote: '`',
    onQuoteEnd: (idx, stack) => {
      if (stack.length === 0) {
        closedAt = idx
        return false
      }
    },
  })
  return closedAt === str.length - 1
}

function collectLiterals(source, unconditional, segments) {
  let cur = ''
  const flush = (stack) => {
    if (cur.trim()) segments.push({ text: cur, unconditional: unconditional && stack.length === 0 })
    cur = ''
  }
  scanJs(source, 0, source.length, {
    onQuoteStart: () => { cur = '' },
    onQuoteChar: (chunk) => { cur += chunk },
    onTemplateExprStart: flush,
    onQuoteEnd: (_idx, stack) => { flush(stack) },
    onTemplateResume: () => { cur = '' },
  })
}

function stripStringsAndComments(source) {
  let out = ''
  scanJs(source, 0, source.length, {
    onQuoteStart: () => { out += ' ' },
    onTemplateExprStart: () => { out += ' ' },
    onTemplateResume: () => { out += ' ' },
    onToken: () => { out += ' ' },
    onCodeChar: (ch) => { out += ch },
  })
  return out
}

function splitTopLevel(input, delimiter) {
  const parts = []
  let buf = ''
  let paren = 0
  let bracket = 0
  scanJs(input, 0, input.length, {
    onQuoteStart: (ch) => { buf += ch },
    onQuoteChar: (chunk) => { buf += chunk },
    onTemplateExprStart: () => { buf += '${' },
    onQuoteEnd: (idx) => { buf += input[idx] },
    onToken: (tok) => { buf += tok },
    onCodeChar: (ch, _idx, stack) => {
      if (ch === '(') paren += 1
      else if (ch === ')') paren -= 1
      else if (ch === '[') bracket += 1
      else if (ch === ']') bracket -= 1
      else if (ch === delimiter && paren === 0 && bracket === 0 && stack.length === 0) {
        parts.push(buf)
        buf = ''
        return
      }
      buf += ch
    },
  })
  if (buf.trim()) parts.push(buf)
  return parts
}

function hasTopLevelConditional(input) {
  let paren = 0
  let bracket = 0
  let hit = false
  scanJs(input, 0, input.length, {
    onCodeChar: (ch, idx, stack) => {
      if (ch === '(') paren += 1
      else if (ch === ')') paren -= 1
      else if (ch === '[') bracket += 1
      else if (ch === ']') bracket -= 1
      else if (paren === 0 && bracket === 0 && stack.length === 0) {
        if (ch === '?' || ch === ':' || (ch === '&' && input[idx + 1] === '&') || (ch === '|' && input[idx + 1] === '|')) {
          hit = true
          return false
        }
      }
    },
  })
  return hit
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

/** 跳过 JSX 属性中的 `{...}` 表达式（复用统一词法遍历器）。 */
function skipJsxExpr(source, start) {
  return scanJs(source, start + 1, source.length, {
    initialStack: ['jsx-expr'],
    quoteGuard: canStartCodeQuote,
    onBraceClose: (_top, _idx, stack) => {
      if (stack.length === 0) return false
    },
  })
}

/** 提取 TSX 中的原生 <button ...> 开始标签并准确解析顶层属性名以判断显式 type 属性。 */
export function extractButtonOpenTags(source) {
  const tags = []
  let i = 0
  while (i < source.length) {
    const ch = source[i]
    const afterComment = skipComment(source, i)
    if (afterComment >= 0) {
      i = afterComment
      continue
    }
    if (ch === '/' && canStartRegex(source, i)) {
      const afterRegex = skipRegex(source, i)
      if (afterRegex >= 0) {
        i = afterRegex
        continue
      }
    }
    if ((ch === '"' || ch === "'" || ch === '`') && canStartCodeQuote(source, i)) {
      i = ch === '`' ? skipTemplateLiteral(source, i) : skipQuoted(source, i, ch)
      continue
    }
    if (ch === '<' && source.startsWith('<button', i) && /[\s/>]/.test(source[i + 7] ?? '')) {
      const start = i
      let j = i + 7
      let hasType = false
      while (j < source.length) {
        while (j < source.length && /\s/.test(source[j])) j += 1
        if (j >= source.length) break
        const afterTagComment = skipComment(source, j)
        if (afterTagComment >= 0) {
          j = afterTagComment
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
            j = skipQuoted(source, j, source[j])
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
        if (darkContext && rule.skipDarkContext) continue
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
