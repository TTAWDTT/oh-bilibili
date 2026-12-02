export async function chooseOption(page, selector, value) {
  await page.evaluate('document.querySelector(' + JSON.stringify(selector) + ')?.click()')
  return page.evaluate(`(() => {
    const button = document.querySelector(${JSON.stringify(selector)})
    if (!button || button.disabled) return false
    const list = document.getElementById(button.getAttribute('aria-controls'))
    const option = [...list.querySelectorAll('[role="option"]')].find(node => node.dataset.value === ${JSON.stringify(String(value))})
    if (!option?.getClientRects().length || option.getAttribute('aria-disabled') === 'true') return false
    option.click()
    return true
  })()`)
}
