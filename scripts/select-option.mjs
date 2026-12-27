export async function chooseOption(page, selector, value) {
  await page.evaluate('document.querySelector(' + JSON.stringify(selector) + ')?.click()')
  return page.evaluate(`(async () => {
    const deadline = performance.now() + 1000
    while (performance.now() < deadline) {
      const button = document.querySelector(${JSON.stringify(selector)})
      if (!button || button.disabled) return false
      const list = document.getElementById(button.getAttribute('aria-controls'))
      if (list) {
        const options = [...list.querySelectorAll('[role="option"]')]
        const option = options.find(node => node.dataset.value === ${JSON.stringify(String(value))})
        if (!option) {
          if (options.length > 0) return false
        } else if (option.getAttribute('aria-disabled') === 'true') {
          return false
        } else if (option.getClientRects().length) {
          option.click()
          return true
        }
      }
      await new Promise(resolve => requestAnimationFrame(resolve))
    }
    return false
  })()`)
}
