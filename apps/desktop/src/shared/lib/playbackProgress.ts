export function isFinished(position: number, duration: number): boolean {
  return duration > 0 && position >= duration - 1_000
}

export function rememberFinishedPart(key: string, page: number): void {
  try {
    localStorage.setItem(`oh-bilibili:watch-finished:${key}:${page}`, '1')
  } catch {
    // 播放不依赖本机存储。
  }
}
