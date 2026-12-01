export async function checkMouseShortcuts(page, wait, check, openSettings, openVideo) {
  const select = async (side, action) => {
    const selector = `[data-watch-mouse="${side}"]`
    await wait(`!!document.querySelector('${selector}')`)
    await page.evaluate(`(() => {
      const input = document.querySelector('${selector}')
      input.value = ${JSON.stringify(action)}
      input.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
  }
  const clickSide = async (button) => {
    const point = await page.evaluate(`(() => {
      const box = document.querySelector('[data-watch-player]').getBoundingClientRect()
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
    })()`)
    await page.mouseEvent({ type: 'mousePressed', ...point, button, clickCount: 1 })
    await page.mouseEvent({ type: 'mouseReleased', ...point, button, clickCount: 1 })
  }
  const cancelProbe = (button) => page.evaluate(`!document.body.dispatchEvent(
    new MouseEvent('auxclick', { button: ${button}, bubbles: true, cancelable: true })
  )`)
  await openSettings()
  await select('back', 'seekBack')
  await select('forward', 'seekForward')
  check('改过的侧键在设置页仍交给系统', !await cancelProbe(3) && !await cancelProbe(4))
  await openVideo('?seasonNone=1&commentJumps=1')
  await page.evaluate(`document.querySelector('[data-watch-player] button[aria-label="暂停"]').click()`)
  await wait(`!!document.querySelector('[data-watch-player] button[aria-label="播放"]')`)
  await page.evaluate(`import('/src/features/player/playerStore.ts').then(m => m.usePlayerStore.getState().seek(15000))`)
  await page.evaluate(`history.pushState(null, '', '#mouse-shortcut-check')`)
  await clickSide('back')
  await wait(`Math.abs(window.__ohBilibiliWatch?.state().lastSeek - 10000) < 200`)
  check('鼠标后退键只退 5 秒，留在当前页', await page.evaluate(`location.hash === '#mouse-shortcut-check'`))
  await clickSide('forward')
  check('鼠标前进键只进 30 秒', await wait(`Math.abs(window.__ohBilibiliWatch?.state().lastSeek - 40000) < 200`))
  await openSettings()
  check('两个侧键分别保存', await page.evaluate(`document.querySelector('[data-watch-mouse=back]').value === 'seekBack'
    && document.querySelector('[data-watch-mouse=forward]').value === 'seekForward'`))
  await select('back', 'system')
  await select('forward', 'subtitles')
  await openVideo('?seasonNone=1&bilingualSubtitles=1')
  check('默认侧键在观看页也交给系统', !await cancelProbe(3))
  const hasSubtitles = `document.querySelector('[data-watch-player] button[aria-label="字幕"]')`
  await wait(hasSubtitles)
  await clickSide('forward')
  await wait(`${hasSubtitles}?.classList.contains('text-[var(--accent)]')`)
  await clickSide('forward')
  check('侧键按一次开字幕，再按一次关字幕', await wait(`!${hasSubtitles}?.classList.contains('text-[var(--accent)]')`))
  const english = `[...document.querySelectorAll('[data-watch-menu] button')].find((button) => button.textContent.trim() === '英语')`
  await page.evaluate(`${hasSubtitles}.click()`)
  await wait(english)
  await page.evaluate(`${english}.click()`)
  await clickSide('forward')
  await wait(`!${hasSubtitles}?.classList.contains('text-[var(--accent)]')`)
  await clickSide('forward')
  await wait(`${hasSubtitles}?.classList.contains('text-[var(--accent)]')`)
  await page.evaluate(`${hasSubtitles}.click()`)
  await wait(english)
  check('侧键重开字幕后仍选中英语', await page.evaluate(`${english}.classList.contains('text-[var(--accent)]')`))
  await page.evaluate(`document.querySelector('[data-watch-menu] summary').click()`)
  check('侧键重开后双语导出仍以英语为主', await page.evaluate(`[...document.querySelectorAll('[data-watch-menu] button')].some((button) => button.textContent.trim() === '英语 + 中文（中国）')`))
  await openSettings()
  await select('forward', 'system')
}
