import { memo, useCallback, useState } from 'react'
import { thumbWide } from '../lib/thumb'

const MAX_LOADED_COVERS = 800
const loadedCovers = new Set<string>()

function rememberLoadedCover(url: string): void {
  if (loadedCovers.has(url)) {
    loadedCovers.delete(url)
    loadedCovers.add(url)
    return
  }
  if (loadedCovers.size >= MAX_LOADED_COVERS) {
    const oldest = loadedCovers.values().next().value
    if (oldest !== undefined) loadedCovers.delete(oldest)
  }
  loadedCovers.add(url)
}

type CoverProps = {
  cover: string | null
  title: string
  className: string
  /**
   * 目标渲染宽度（CSS 像素）。
   *
   * B 站图床支持 `@宽w_高h_1c.webp` 后缀，同一张原创封面实测 477KB → 22KB。
   * 网格卡片只有 206–380 宽，不缩图就是拿原图铺小格子，一屏能拉几 MB，
   * 表现为「划下去要等」。
   */
  width?: number
}

export const Cover = memo(function Cover({ cover, title, className, width }: CoverProps) {
  const [brokenSrc, setBrokenSrc] = useState<string | null>(null)
  const src = cover ? (width ? thumbWide(cover, width * 2) ?? cover : cover) : null
  const broken = src !== null && brokenSrc === src
  const cached = src !== null && loadedCovers.has(src)

  const initCover = useCallback(
    (image: HTMLImageElement | null) => {
      if (!image || !src) return
      if (image.complete && image.naturalWidth > 0) {
        rememberLoadedCover(src)
        if ('coverLoading' in image.dataset) delete image.dataset.coverLoading
      } else if (!loadedCovers.has(src)) {
        if (!('coverLoading' in image.dataset)) image.dataset.coverLoading = ''
      } else if ('coverLoading' in image.dataset) {
        delete image.dataset.coverLoading
      }
    },
    [src],
  )

  if (src && !broken) {
    // 按 16:9 请求（原图比例），显示比例交给外层 CSS 裁。
    // 请求比原图更宽会让图床补黑边，16:10 的卡片格子就曾因此出现黑边。
    return (
      <img
        key={src}
        ref={initCover}
        src={src}
        alt=""
        draggable={false}
        /* B 站图床对非 bilibili 的 Referer 一律 403，webview 默认会带页面来源，
           所以必须显式不发 Referer。缺这一条，封面在真机上全部裂图。 */
        referrerPolicy="no-referrer"
        // 已加载过的封面切回视图时直接 eager 命中缓存，避免 WKWebView 懒加载滞留占位态；
        // 未加载过的长列表卡片仍保持 lazy，避免一次性发上百条图床请求。
        loading={cached ? 'eager' : 'lazy'}
        // 解码放到别的线程：一屏几十张封面时，同步解码会卡住滚动的那一帧。
        decoding="async"
        className={`${className} cover-frame object-cover`}
        onLoad={(event) => {
          rememberLoadedCover(src)
          if ('coverLoading' in event.currentTarget.dataset) {
            delete event.currentTarget.dataset.coverLoading
          }
        }}
        onError={() => {
          loadedCovers.delete(src)
          setBrokenSrc((prev) => (prev === src ? prev : src))
        }}
      />
    )
  }

  // 没有封面时用一张品牌色底图，不用渐变加斜条纹：
  // 那种兜底在浅色界面上像加载失败，读起来也不像 B 站。
  return (
    <img
      src="/assets/cover-fallback.jpg"
      alt=""
      draggable={false}
      decoding="async"
      aria-hidden
      data-cover-fallback
      className={`${className} cover-frame object-cover`}
      title={title}
    />
  )
})
