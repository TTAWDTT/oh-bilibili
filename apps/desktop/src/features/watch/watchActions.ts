/**
 * 观看页自己的动作，给全局快捷键用。
 *
 * 快捷键挂在 window 上，收藏却要按当前页面选中的收藏夹走，所以这里只留一个
 * 入口：页面挂载时把自己的处理函数放进来，卸载时拿走。
 */
let favHandler: (() => void) | null = null

export function setWatchFavHandler(next: (() => void) | null): void {
  favHandler = next
}

export function watchFav(): void {
  favHandler?.()
}

type WatchSeek = (atMs: number, page?: number) => void
let seekHandler: WatchSeek | null = null

export function setWatchSeekHandler(next: WatchSeek | null): void {
  seekHandler = next
}

export function seekCurrentWatch(atMs: number, page?: number): void {
  seekHandler?.(atMs, page)
}

let bookmarkHandler: (() => void) | null = null

export function setBookmarkHandler(next: (() => void) | null): void {
  bookmarkHandler = next
}

export function addCurrentBookmark(): void {
  bookmarkHandler?.()
}

let subtitleSearchHandler: (() => void) | null = null

export function setSubtitleSearchHandler(next: (() => void) | null): void {
  subtitleSearchHandler = next
}

export function openSubtitleSearch(): boolean {
  if (!subtitleSearchHandler) return false
  subtitleSearchHandler()
  return true
}

type SeekKeyHandler = (delta: number, allowHold: boolean) => void
let seekKeyHandler: SeekKeyHandler | null = null

export function setWatchSeekKeyHandler(next: SeekKeyHandler | null): void {
  seekKeyHandler = next
}

export function handleWatchSeekKey(delta: number, allowHold: boolean): boolean {
  if (!seekKeyHandler) return false
  seekKeyHandler(delta, allowHold)
  return true
}

let partSwitching = false

export function setWatchPartSwitching(switching: boolean): void {
  partSwitching = switching
}

export function isWatchPartSwitching(): boolean {
  return partSwitching
}
