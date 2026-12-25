export async function checkAudioEffects(page, web, wait, check) {
  const button = (label) => `[...document.querySelectorAll('button')].find((b) => b.getClientRects().length && (b.getAttribute('aria-label') === ${JSON.stringify(label)} || b.textContent.trim() === ${JSON.stringify(label)}))`
  const checkbox = (label) => `[...document.querySelectorAll('[role="dialog"] label')].find((l) => l.textContent.trim() === ${JSON.stringify(label)})?.querySelector('input')`
  const click = async (expression) => {
    await wait(expression)
    await page.evaluate(`(${expression}).click()`)
  }
  await page.viewport(1320, 900)
  await page.evaluate(`location.href = ${JSON.stringify(web)}`)
  await wait(`document.querySelector('[data-home-recommend]')`)
  await page.evaluate(`import('/src/features/watch/shaka.ts').then(m => m.ensureShakaLoaded())`)
  await page.evaluate(`window.shaka.Player.prototype.load = async function () {}`)
  await click(`document.querySelector('[data-track-card] button[aria-label^="观看"]')`)
  await page.viewport(380, 660)
  await wait(`window.innerWidth === 380`)
  check('窄窗口的声音设置和全屏按钮都在画面内', await page.evaluate(`(() => {
    const row = document.querySelector('[data-watch-controls]')
    const visible = [...row.querySelectorAll('button')].filter((el) => el.getClientRects().length)
    return visible.every((el) => el.getBoundingClientRect().left >= 0 && el.getBoundingClientRect().right <= window.innerWidth)
  })()`))
  const point = await page.evaluate(`(() => {
    const rect = document.querySelector('[data-watch-controls] .volume-compact > button').getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })()`)
  await page.mouseEvent({ type: 'mouseMoved', ...point })
  await wait(`getComputedStyle(document.querySelector('[data-volume-panel]')).visibility === 'visible'`)
  await click(button('声音设置'))
  await click(checkbox('音量一致'))
  await click(checkbox('人声优先'))
  await wait(`(${checkbox('音量一致')})?.checked && (${checkbox('人声优先')})?.checked`)
  check('观看时可以分别启用两种音效', true)
  await page.keyEvent({ type: 'keyDown', key: 'Escape', code: 'Escape' })
  await page.keyEvent({ type: 'keyUp', key: 'Escape', code: 'Escape' })
  await page.viewport(1320, 900)
  await click(button('听视频'))
  await wait(`!document.querySelector('[data-watch-player]')`)
  await click(button('声音设置'))
  check('切到听视频保留两项设置', await page.evaluate(`(${checkbox('音量一致')})?.checked && (${checkbox('人声优先')})?.checked`))
  await click(checkbox('人声优先'))
  await wait(`(${checkbox('音量一致')})?.checked && !(${checkbox('人声优先')})?.checked`)
  check('关闭人声优先保留音量一致', true)
}
