export function isFinished(position: number, duration: number): boolean {
  return duration > 0 && position >= duration - 1_000
}
