#!/usr/bin/env node
/**
 * 主题颜色静态检查。
 *
 * 只报「确定是错」的组合，不报「可能有问题」的写法，这样退出码 0/1 就可信。
 * 覆盖在图片或视频上的深色遮罩（时长角标、播放遮罩、视频浮层）是合法的，
 * 它们出现在 DARK_CONTEXT_FILES 里的文件时会被跳过。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

const ROOT = join(import.meta.dirname, '../apps/desktop/src')

// 这些文件整体是深色语境（全屏视频浮层、banner 深色遮罩），浅色字合法
const DARK_CONTEXT_FILES = [
  // 观看页的提示文字压在视频画面上，底色是黑的
  'features/watch/WatchView.tsx',
  // 播放器控制条浮在画面上，文字与描边都压在黑色视频画面上
  'features/watch/WatchPlayer.tsx',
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
    re: /bg-black\/\d+[^"'`]*text-\[var\(--text-[123]\)\]/,
    skipDarkContext: false,
    hint: '深色遮罩上用了深色文字，改用 text-white',
  },
  {
    name: '主题色实心背景 + 固定白字',
    re: /bg-\[var\(--(?:accent[\w-]*|danger|warn|ok|coin)\)\][^"'`]*text-white\b/,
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

function walk(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p))
    else if (/\.(tsx|ts|css)$/.test(name)) out.push(p)
  }
  return out
}

const findings = []
for (const file of walk(ROOT)) {
  const rel = relative(ROOT, file).split(sep).join('/')
  const darkContext = DARK_CONTEXT_FILES.includes(rel)
  const lines = readFileSync(file, 'utf8').split('\n')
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
      findings.push({ file: rel, line: i + 1, rule: rule.name, hint: rule.hint, snippet: line.trim().slice(0, 96) })
    })
  }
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
