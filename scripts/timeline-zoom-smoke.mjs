export async function checkTimelineZoom(page, web, wait, check) {
  const slider = `document.querySelector('[role="slider"][aria-label="播放进度"]')`
  const reset = `document.querySelector('button[aria-label="恢复全片时间轴"]')`
  const probe = 'window.__ohBilibiliWatch?.state()'
  const preview = 'document.querySelector("[data-watch-seek-preview]")'
  const open = async (query) => {
    await page.evaluate(`location.href = ${JSON.stringify(web + '?' + query)}`)
    await wait(`location.search === ${JSON.stringify('?' + query)} && document.querySelector('[data-track-card]')`)
    await page.evaluate(`import('/src/features/watch/shaka.ts').then(m => m.ensureShakaLoaded())`)
    await page.evaluate(`window.shaka.Player.prototype.load = async function () {}`)
    await page.evaluate(`document.querySelector('[data-track-card] button[aria-label^="观看"]').click()`)
    await wait(`${probe}?.ready && ${slider}`)
    await page.evaluate(`document.querySelector('[data-watch-player] button[aria-label="暂停"]')?.click()`)
    await wait(`!${probe}.playing`)
    await page.evaluate(`${slider}.scrollIntoView({ block: 'center' })`)
    return page.evaluate(`(() => {
      const box = ${slider}.getBoundingClientRect()
      return { left: box.left, width: box.width, y: box.top + box.height / 2 }
    })()`)
  }
  await page.viewport(1320, 900)
  const box = await open('commentJumps=1&seasonNone=1')
  const point = (r) => ({ x: Math.round(box.left + box.width * r), y: Math.round(box.y) })
  const anchor = point(0.25)
  const wheel = (where, deltaY) => page.mouseEvent({ type: 'mouseWheel', ...where, deltaX: 0, deltaY })
  const text = () => page.evaluate(`${preview}?.querySelector('.num')?.textContent`)
  await page.mouseEvent({ type: 'mouseMoved', ...anchor })
  await wait(`${preview}?.querySelector('.num')`)
  const initial = await text()
  check('默认显示全片的 1:15', initial === '1:15' && !(await page.evaluate(`!!${reset}`)))
  await wheel(anchor, -100)
  await wait(reset)
  check('滚轮围绕指针放大且不跳播', await text() === initial && await page.evaluate(`${probe}.lastSeek == null`))
  const dest = point(0.75)
  await page.mouseEvent({ type: 'mousePressed', button: 'left', buttons: 1, ...anchor })
  await page.mouseEvent({ type: 'mouseMoved', button: 'left', buttons: 1, ...dest })
  await wait(`${slider}.dataset.scrubbing === 'true'`)
  check('拖动中的预览使用放大后的时间范围', await text() === '2:30')
  await page.mouseEvent({ type: 'mouseReleased', button: 'left', ...dest })
  await wait(`Math.abs(${probe}.lastSeek - 150000) < 500`)
  const landed = await page.evaluate(`${probe}.lastSeek`)
  check('松手定位在 2:30 附近', Math.abs(landed - 150000) < 500)
  await page.evaluate(`${slider}.focus()`)
  for (const type of ['keyDown', 'keyUp']) {
    await page.keyEvent({ type, key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 })
  }
  await wait(`Math.abs(${probe}.lastSeek - ${landed + 1000}) < 20`)
  check('进度条右键精确前进 1 秒', true)
  await wheel(dest, 100)
  await wait(`!${reset}`)
  check('反向滚动恢复全片', await text() === '3:45')

  const beat = point(15_400 / 300_000)
  await page.mouseEvent({ type: 'mouseMoved', ...beat })
  await wait(`${preview}?.textContent.includes('弹幕 1')`)
  check('悬停同一时刻可看章节、缩图来源和该秒弹幕数', await page.evaluate(`
    ${preview}.textContent.includes('副歌') && !!${preview}.querySelector('img[src]')
  `))
  await wheel(beat, -100)
  await wait(reset)
  await page.viewport(380, 800)
  check('窄窗放大后可以看到全片按钮和右侧的全屏键', await page.evaluate(`(() => {
    const bar = document.querySelector('[data-watch-controls]').getBoundingClientRect()
    return [${reset}, document.querySelector('[data-watch-controls] button[aria-label="全屏"]')].every(button => {
      const bounds = button.getBoundingClientRect()
      return bounds.width > 0 && bounds.left >= bar.left - 1 && bounds.right <= bar.right + 1
    })
  })()`))
  await page.evaluate(`${reset}.click()`)
  await wait(`!${reset}`)
  check('点全片可以恢复原范围', true)
  await page.viewport(1320, 900)
  await page.evaluate(`${slider}.scrollIntoView({ block: 'center' })`)
  await wheel(beat, -100)
  await wait(reset)
  // 放大在 0:00–2:30 区间内时，点击外部时间码（3:20）应自动恢复全片时间轴。
  await page.evaluate(`document.querySelector('#watch-comments')?.scrollIntoView({ block: 'start' })`)
  await wait(`[...document.querySelectorAll('#watch-comments button')].some(b => b.textContent.trim() === 'P1 03:20')`)
  await page.evaluate(`[...document.querySelectorAll('#watch-comments button')].find(b => b.textContent.trim() === 'P1 03:20')?.click()`)
  await wait(`!${reset} && Math.abs(${probe}.lastSeek - 200000) < 500`)
  check('外部时间码跳出放大区间时自动恢复全片时间轴', true)

  await page.evaluate(`${slider}.scrollIntoView({ block: 'center' })`)
  const freshBox = await page.evaluate(`(() => {
    const b = ${slider}.getBoundingClientRect()
    return { x: Math.round(b.left + b.width * (15_400 / 300_000)), y: Math.round(b.top + b.height / 2) }
  })()`)
  await wheel(freshBox, -100)
  await wait(reset)
  const p2 = 'document.querySelector("[data-watch-pages] li:nth-child(2) button")'
  await wait(p2)
  await page.evaluate(`${p2}.click()`)
  await wait(`${p2}?.getAttribute('aria-pressed') === 'true' && !${reset}`)
  check('切换分 P 清除上一个分 P 的缩放', true)

  const short = await open('seasonNone=1')
  await wheel({ x: short.left + short.width / 2, y: short.y }, -100)
  await page.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  check('短视频保留原始进度条', !(await page.evaluate(`!!${reset}`)) && await page.evaluate(`${probe}.duration < 90000`))
}
