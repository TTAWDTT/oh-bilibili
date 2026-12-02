/** WKWebView 里 clipboard API 偶尔不可用，保留 textarea + execCommand 作为兜底。 */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    const previous = document.activeElement
    const area = document.createElement('textarea')
    try {
      area.value = text
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.opacity = '0'
      document.body.appendChild(area)
      area.select()
      return document.execCommand('copy')
    } catch {
      return false
    } finally {
      area.remove()
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true })
    }
  }
}
