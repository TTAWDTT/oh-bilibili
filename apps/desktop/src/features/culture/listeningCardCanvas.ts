import type { ListenerRank, ListeningHabit, TopArtist } from './biliCulture'

export type ListeningCardRenderData = {
  rank: ListenerRank
  activityScore: number
  habit: ListeningHabit | null
  listeningLabel: string | null
  historyDisplay: string
  playlistCount: number
  momentLabel: string
  momentValue: number
  topArtists: readonly TopArtist[]
}

const CARD_WIDTH = 840
const CARD_HEIGHT = 460
const SCALE = 2
const CHEER_ASSET = '/assets/2233-cheer.png'

type Palette = {
  isDark: boolean
  canvas: string
  panel: string
  panelRaised: string
  line: string
  text1: string
  text2: string
  text3: string
  accentStrong: string
  accentFill: string
  biliPink: string
  fontFamily: string
}

function readToken(style: CSSStyleDeclaration, name: string, fallback: string): string {
  const value = style.getPropertyValue(name).trim()
  return value || fallback
}

function resolvePalette(): Palette {
  const root = document.documentElement
  const isDark = root.dataset.theme === 'dark'
  const style = getComputedStyle(root)
  const bodyFont = getComputedStyle(document.body).fontFamily
  return {
    isDark,
    canvas: readToken(style, '--canvas', isDark ? '#141619' : '#f6f7f8'),
    panel: readToken(style, '--panel', isDark ? '#1b1e23' : '#ffffff'),
    panelRaised: readToken(style, '--panel-raised', isDark ? '#242830' : '#f1f2f3'),
    line: readToken(style, '--line', isDark ? '#2f3540' : '#e3e5e7'),
    text1: readToken(style, '--text-1', isDark ? '#eef1f4' : '#18191c'),
    text2: readToken(style, '--text-2', isDark ? '#a6aeb8' : '#555b63'),
    text3: readToken(style, '--text-3', isDark ? '#929caa' : '#626871'),
    accentStrong: readToken(style, '--accent-strong', isDark ? '#49c4f5' : '#006e91'),
    accentFill: readToken(style, '--accent-fill', isDark ? '#26b7ee' : '#007a9f'),
    biliPink: readToken(style, '--bili-pink', isDark ? '#f48fb1' : '#b83b64'),
    fontFamily: bodyFont || '"LXGW WenKai", "PingFang SC", "Microsoft YaHei", sans-serif',
  }
}

function loadMascot(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image()
    let settled = false
    const finish = (value: HTMLImageElement | null) => {
      if (settled) return
      settled = true
      window.clearTimeout(timer)
      resolve(value)
    }
    const timer = window.setTimeout(() => finish(null), 2500)
    img.onload = () => finish(img.naturalWidth > 0 ? img : null)
    img.onerror = () => finish(null)
    img.src = src
  })
}

function roundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2)
  ctx.beginPath()
  ctx.moveTo(x + radius, y)
  ctx.arcTo(x + w, y, x + w, y + h, radius)
  ctx.arcTo(x + w, y + h, x, y + h, radius)
  ctx.arcTo(x, y + h, x, y, radius)
  ctx.arcTo(x, y, x + w, y, radius)
  ctx.closePath()
}

function truncateText(ctx: CanvasRenderingContext2D, value: string, maxWidth: number): string {
  if (ctx.measureText(value).width <= maxWidth) return value
  const chars = Array.from(value)
  while (chars.length > 0 && ctx.measureText(`${chars.join('')}…`).width > maxWidth) {
    chars.pop()
  }
  return `${chars.join('')}…`
}

function drawBiliTvGlyph(ctx: CanvasRenderingContext2D, x: number, y: number, color: string): void {
  ctx.save()
  ctx.strokeStyle = color
  ctx.fillStyle = color
  ctx.lineWidth = 2
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  // Antennae
  ctx.beginPath()
  ctx.moveTo(x + 6, y + 1)
  ctx.lineTo(x + 10, y + 6)
  ctx.moveTo(x + 18, y + 1)
  ctx.lineTo(x + 14, y + 6)
  ctx.stroke()
  // Screen frame
  roundedRect(ctx, x + 2, y + 6, 20, 15, 4)
  ctx.stroke()
  // Eyes
  ctx.beginPath()
  ctx.moveTo(x + 7, y + 12)
  ctx.lineTo(x + 10, y + 14)
  ctx.moveTo(x + 17, y + 12)
  ctx.lineTo(x + 14, y + 14)
  ctx.stroke()
  ctx.restore()
}

function drawPill(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  label: string,
  color: string,
  fillAlpha: number,
  strokeAlpha: number,
  font: string,
): number {
  ctx.save()
  ctx.font = font
  const padX = 12
  const height = 28
  const textWidth = ctx.measureText(label).width
  const width = Math.ceil(textWidth + padX * 2)

  roundedRect(ctx, x, y, width, height, height / 2)
  ctx.globalAlpha = fillAlpha
  ctx.fillStyle = color
  ctx.fill()
  ctx.globalAlpha = strokeAlpha
  ctx.strokeStyle = color
  ctx.lineWidth = 1
  ctx.stroke()

  ctx.globalAlpha = 1
  ctx.fillStyle = color
  ctx.textBaseline = 'middle'
  ctx.fillText(label, x + padX, y + height / 2 + 0.5)
  ctx.restore()
  return width
}

function formatToday(): string {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/** 渲染 840×460（2x HiDPI，1680×920 实像素）小电视听歌名片 PNG Blob。 */
export async function renderListeningCardPng(data: ListeningCardRenderData): Promise<Blob> {
  const palette = resolvePalette()
  const mascot = await loadMascot(CHEER_ASSET)

  const canvas = document.createElement('canvas')
  canvas.width = CARD_WIDTH * SCALE
  canvas.height = CARD_HEIGHT * SCALE
  const ctx = canvas.getContext('2d')
  if (!ctx) throw new Error('无法创建画布上下文')

  ctx.scale(SCALE, SCALE)

  // Outer backdrop
  ctx.fillStyle = palette.canvas
  ctx.fillRect(0, 0, CARD_WIDTH, CARD_HEIGHT)

  // Card surface with subtle dual-corner glow
  const pad = 20
  const cardX = pad
  const cardY = pad
  const cardW = CARD_WIDTH - pad * 2
  const cardH = CARD_HEIGHT - pad * 2

  ctx.save()
  roundedRect(ctx, cardX, cardY, cardW, cardH, 16)
  ctx.fillStyle = palette.panel
  ctx.fill()
  ctx.clip()

  const topRightGlow = ctx.createRadialGradient(cardX + cardW, cardY, 10, cardX + cardW, cardY, 340)
  topRightGlow.addColorStop(0, palette.biliPink)
  topRightGlow.addColorStop(1, 'transparent')
  ctx.save()
  ctx.globalAlpha = palette.isDark ? 0.16 : 0.11
  ctx.fillStyle = topRightGlow
  ctx.fillRect(cardX, cardY, cardW, cardH)
  ctx.restore()

  const bottomLeftGlow = ctx.createRadialGradient(cardX, cardY + cardH, 10, cardX, cardY + cardH, 300)
  bottomLeftGlow.addColorStop(0, palette.accentFill)
  bottomLeftGlow.addColorStop(1, 'transparent')
  ctx.save()
  ctx.globalAlpha = palette.isDark ? 0.14 : 0.09
  ctx.fillStyle = bottomLeftGlow
  ctx.fillRect(cardX, cardY, cardW, cardH)
  ctx.restore()
  ctx.restore()

  // Card border
  roundedRect(ctx, cardX, cardY, cardW, cardH, 16)
  ctx.strokeStyle = palette.line
  ctx.lineWidth = 1.25
  ctx.stroke()

  const innerLeft = cardX + 32
  const innerRight = cardX + cardW - 32

  // Mascot sticker (top-right)
  const mascotSize = 84
  const mascotX = innerRight - mascotSize
  const mascotY = cardY + 28
  if (mascot) {
    ctx.save()
    roundedRect(ctx, mascotX, mascotY, mascotSize, mascotSize, 14)
    ctx.clip()
    ctx.drawImage(mascot, mascotX, mascotY, mascotSize, mascotSize)
    ctx.restore()
    roundedRect(ctx, mascotX, mascotY, mascotSize, mascotSize, 14)
    ctx.strokeStyle = palette.line
    ctx.lineWidth = 1
    ctx.stroke()
  }

  // Brand + title
  drawBiliTvGlyph(ctx, innerLeft, cardY + 30, palette.biliPink)
  ctx.font = `600 13px ${palette.fontFamily}`
  ctx.fillStyle = palette.biliPink
  ctx.textBaseline = 'middle'
  ctx.fillText('oh-bilibili', innerLeft + 30, cardY + 42)

  ctx.font = `600 24px ${palette.fontFamily}`
  ctx.fillStyle = palette.text1
  ctx.textBaseline = 'top'
  ctx.fillText('我的小电视听歌名片', innerLeft, cardY + 62)

  // Pills row (rank + habit + duration)
  const pillY = cardY + 100
  let pillX = innerLeft
  const pillFont = `500 13px ${palette.fontFamily}`
  const rankW = drawPill(
    ctx,
    pillX,
    pillY,
    `Lv.${data.rank.level} ${data.rank.title}`,
    palette.biliPink,
    palette.isDark ? 0.16 : 0.11,
    0.42,
    pillFont,
  )
  pillX += rankW + 10

  if (data.habit) {
    const habitW = drawPill(
      ctx,
      pillX,
      pillY,
      data.habit.label,
      palette.accentStrong,
      palette.isDark ? 0.16 : 0.1,
      0.38,
      pillFont,
    )
    pillX += habitW + 10
  }

  if (data.listeningLabel) {
    drawPill(
      ctx,
      pillX,
      pillY,
      data.listeningLabel,
      palette.text2,
      palette.isDark ? 0.14 : 0.08,
      0.3,
      pillFont,
    )
  }

  // 3 metric tiles
  const statsY = cardY + 150
  const statsH = 88
  const gap = 16
  const tileW = (innerRight - innerLeft - gap * 2) / 3
  const metrics = [
    { label: '已听/看投稿', value: data.historyDisplay },
    { label: '已建歌单', value: String(data.playlistCount) },
    { label: data.momentLabel, value: String(data.momentValue) },
  ]
  for (let i = 0; i < metrics.length; i += 1) {
    const metric = metrics[i]!
    const tx = innerLeft + i * (tileW + gap)
    roundedRect(ctx, tx, statsY, tileW, statsH, 10)
    ctx.fillStyle = palette.panelRaised
    ctx.fill()
    ctx.strokeStyle = palette.line
    ctx.lineWidth = 1
    ctx.stroke()

    ctx.font = `400 13px ${palette.fontFamily}`
    ctx.fillStyle = palette.text3
    ctx.textBaseline = 'top'
    ctx.fillText(metric.label, tx + 18, statsY + 16)

    ctx.font = `600 30px ${palette.fontFamily}`
    ctx.fillStyle = palette.text1
    ctx.fillText(metric.value, tx + 18, statsY + 40)
  }

  // Top UP chips row
  const upY = cardY + 260
  ctx.font = `400 13px ${palette.fontFamily}`
  ctx.fillStyle = palette.text3
  ctx.textBaseline = 'middle'
  if (data.topArtists.length > 0) {
    ctx.fillText('常听 UP 主', innerLeft, upY + 14)
    let chipX = innerLeft + 78
    const maxRight = innerRight
    for (const artist of data.topArtists.slice(0, 3)) {
      const remaining = maxRight - chipX
      if (remaining < 72) break
      ctx.font = `500 13px ${palette.fontFamily}`
      const rawLabel = artist.count > 1 ? `${artist.name} · ${artist.count}` : artist.name
      const label = truncateText(ctx, rawLabel, Math.min(200, remaining - 24))
      const textW = ctx.measureText(label).width
      const chipW = Math.ceil(textW + 22)
      roundedRect(ctx, chipX, upY, chipW, 28, 14)
      ctx.fillStyle = palette.panelRaised
      ctx.fill()
      ctx.strokeStyle = palette.line
      ctx.lineWidth = 1
      ctx.stroke()

      ctx.fillStyle = palette.text1
      ctx.textBaseline = 'middle'
      ctx.fillText(label, chipX + 11, upY + 14.5)
      chipX += chipW + 8
    }
  } else {
    ctx.fillText('仅基于本机记录统计，不会上传。', innerLeft, upY + 14)
  }

  // Rank progress bar
  const barY = cardY + 314
  const progressText =
    data.rank.nextTitle && data.rank.nextAt !== null
      ? `距「${data.rank.nextTitle}」还差 ${Math.max(0, data.rank.nextAt - data.activityScore)} 分`
      : '已解锁最高称号 · 干杯'
  ctx.font = `400 12.5px ${palette.fontFamily}`
  const noteW = Math.ceil(ctx.measureText(progressText).width)
  const barW = Math.max(120, innerRight - innerLeft - noteW - 16)
  const barH = 8

  roundedRect(ctx, innerLeft, barY + 4, barW, barH, 4)
  ctx.fillStyle = palette.panelRaised
  ctx.fill()

  const fillW = Math.round(barW * Math.min(1, Math.max(0, data.rank.progress)))
  if (fillW > 0) {
    const barGrad = ctx.createLinearGradient(innerLeft, 0, innerLeft + barW, 0)
    barGrad.addColorStop(0, palette.biliPink)
    barGrad.addColorStop(1, palette.accentFill)
    roundedRect(ctx, innerLeft, barY + 4, Math.max(barH, fillW), barH, 4)
    ctx.fillStyle = barGrad
    ctx.fill()
  }

  ctx.fillStyle = palette.text3
  ctx.textBaseline = 'middle'
  ctx.fillText(progressText, innerRight - noteW, barY + 8)

  // Footer hairline + tagline
  const footerLineY = cardY + cardH - 54
  ctx.beginPath()
  ctx.moveTo(innerLeft, footerLineY)
  ctx.lineTo(innerRight, footerLineY)
  ctx.strokeStyle = palette.line
  ctx.lineWidth = 1
  ctx.stroke()

  const footerTextY = footerLineY + 27
  ctx.font = `500 13.5px ${palette.fontFamily}`
  ctx.fillStyle = palette.biliPink
  ctx.textBaseline = 'middle'
  ctx.fillText('哔哩哔哩 (゜-゜)つロ 干杯~', innerLeft, footerTextY)

  const stamp = `本地记录 · ${formatToday()}`
  ctx.font = `400 12px ${palette.fontFamily}`
  ctx.fillStyle = palette.text3
  const stampW = ctx.measureText(stamp).width
  ctx.fillText(stamp, innerRight - stampW, footerTextY)

  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob)
      else reject(new Error('无法生成听歌名片图片'))
    }, 'image/png')
  })
}
