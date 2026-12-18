type KeyEventLike = {
  isComposing?: boolean
  keyCode?: number
  nativeEvent?: { isComposing?: boolean; keyCode?: number }
}

/** 兼容 macOS WKWebView：输入法确认候选词时可能出现 `isComposing === false` 但 `keyCode === 229`。 */
export function isImeComposing(event: KeyEventLike): boolean {
  const native = event.nativeEvent ?? event
  return Boolean(native.isComposing || native.keyCode === 229)
}
