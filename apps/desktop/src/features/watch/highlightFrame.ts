import { formatTime } from '../../shared/lib/format'
import type { DanmakuItem } from '../player/danmakuMerge'

export function canvasPng(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => canvas.toBlob((blob) => {
    if (blob) resolve(blob)
    else reject(new Error('无法生成图片'))
  }, 'image/png'))
}

export function recentQuotes(danmaku: DanmakuItem[], atMs: number): string[] {
  return [...new Set(danmaku.filter((item) => item.at <= atMs && item.at >= atMs - 6000)
    .sort((a, b) => b.at - a.at).map((item) => item.text))]
}

export function thumbnailOf(frame: HTMLCanvasElement): string {
  const thumb = document.createElement('canvas')
  const scale = Math.min(1, 420 / Math.max(frame.width, frame.height))
  thumb.width = Math.max(1, Math.round(frame.width * scale))
  thumb.height = Math.max(1, Math.round(frame.height * scale))
  const ctx = thumb.getContext('2d')
  if (!ctx) throw new Error('无法生成预览')
  ctx.drawImage(frame, 0, 0, thumb.width, thumb.height)
  return thumb.toDataURL('image/jpeg', 0.84)
}

export function highlightPicture(frame: HTMLCanvasElement, title: string, quote: string, key: string, page: number, atMs: number): Promise<Blob> {
  const card = document.createElement('canvas')
  const pad = Math.max(8, Math.round(frame.width * 0.025))
  const line = Math.round(pad * 1.5)
  card.width = frame.width
  card.height = frame.height + 2 * pad + line * (quote ? 3 : 2)
  const ctx = card.getContext('2d')
  if (!ctx) throw new Error('无法导出图片')
  ctx.fillStyle = '#13171c'
  ctx.fillRect(0, frame.height, card.width, card.height - frame.height)
  ctx.drawImage(frame, 0, 0)
  const text = (value: string, row: number, color: string, font: string): void => {
    ctx.font = font
    ctx.fillStyle = color
    ctx.textBaseline = 'middle'
    const width = card.width - 2 * pad
    let visible = value
    if (ctx.measureText(value).width > width) {
      const chars = Array.from(value)
      while (chars.length && ctx.measureText(chars.join('') + '…').width > width) chars.pop()
      visible = chars.join('') + '…'
    }
    ctx.fillText(visible, pad, frame.height + pad + line * (row + 0.5))
  }
  text(title, 0, '#ffffff', `600 ${pad}px sans-serif`)
  if (quote) text(quote, 1, '#e0e6ed', `${Math.round(pad * 0.86)}px sans-serif`)
  text(`${key}   P${page}   ${formatTime(atMs)}`, quote ? 2 : 1, '#b7c5cd', `${Math.round(pad * 0.75)}px sans-serif`)
  return canvasPng(card)
}
