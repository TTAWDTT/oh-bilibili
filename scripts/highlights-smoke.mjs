import { checkHighlightPlayback } from './highlight-playback-smoke.mjs'

export async function checkHighlights(page, web, wait, check, contrastRatio) {
  await page.evaluate(`location.href = ${JSON.stringify(web + '?multiP=1&commentJumps=1')}`)
  await wait("document.querySelector('[data-track-card] button[aria-label^=观看]')")
  await page.evaluate("import('/src/features/watch/shaka.ts').then(m => m.ensureShakaLoaded())")
  await page.evaluate("window.shaka.Player.prototype.load = async () => {}; document.querySelector('[data-track-card] button[aria-label^=观看]').click()")
  await wait("document.querySelectorAll('[data-watch-pages] ol button').length > 1")
  await page.clickExactText('收藏名场面')
  await wait("document.body.textContent.includes('画面还没准备好')")
  check('无画面时告知原因', true)

  const showFrame = () => page.evaluate(`(async () => {
    const video = document.querySelector('[data-watch-player] video')
    const source = document.createElement('canvas')
    source.width = 320
    source.height = 180
    const drawing = source.getContext('2d')
    const stream = source.captureStream(0)
    video.srcObject = stream
    const playing = video.play()
    drawing.fillStyle = 'rgb(24, 180, 88)'
    drawing.fillRect(0, 0, source.width, source.height)
    stream.getVideoTracks()[0].requestFrame()
    await playing
    video.pause()
    Object.defineProperty(video, 'currentTime', {configurable:true, value:5, writable:true})
  })()`)
  const dialog = "document.querySelector('[role=dialog][aria-label=收藏名场面]')"
  await showFrame()
  await page.evaluate(`(() => {
    const api = window.shaka.Player.prototype
    const destroy = api.destroy
    api.destroy = async function () {
      await new Promise((resolve) => { window.finishSwitch = resolve })
      api.destroy = destroy
      return destroy.call(this)
    }
  })()`)
  await page.evaluate("document.querySelectorAll('[data-watch-pages] ol button')[1].click()")
  await wait("document.querySelector('[data-watch-pages] button[aria-pressed=true]')?.textContent.includes('P2')")
  await wait("window.finishSwitch && !document.querySelector('[data-watch-player] canvas[aria-hidden]').hidden")
  await page.clickExactText('收藏名场面')
  check('等待下一 P 首帧时不会把旧画面存成新的分 P', await page.evaluate(`!(${dialog})`))
  await page.evaluate(`(${dialog})?.querySelector('button[aria-label=关闭]').click(); window.finishSwitch()`)
  await wait("window.__ohBilibiliWatch?.state().ready")
  await showFrame()
  await wait("document.querySelector('[data-watch-player] video').readyState >= 2")
  await page.clickExactText('收藏名场面')
  await wait(`(${dialog})?.querySelector('img')?.naturalWidth === 320`)
  check('截图、P2、时间和对应弹幕同时出现', await page.evaluate(`(${dialog}).textContent.includes('P2 · 0:05') && (${dialog}).querySelector('[role=combobox][aria-label=弹幕]')?.value === '这段变奏好喜欢'`))
  await page.evaluate(`(${dialog}).querySelector('button[aria-label=关闭]').click()`)
  const store = "import('/src/features/watch/highlightStore.ts')"
  check('取消时不存图', await page.evaluate(`(async () => (await (await ${store}).listHighlights()).length === 0)()`))

  await page.clickExactText('收藏名场面')
  await wait(dialog)
  await page.clickExactText('保存')
  await wait("document.body.textContent.includes('已存入收藏夹的名场面')")
  const nav = "document.querySelector('nav[aria-label=主导航] button[aria-label=收藏夹]')"
  await page.evaluate(`(${nav}).click()`)
  await page.clickExactText('名场面')
  const article = "document.querySelector('section[aria-label=名场面] article')"
  await wait(article)
  check('收藏夹以截到的画面、标题、时间和弹幕展示', await page.evaluate(`(${article}).querySelector('img').naturalWidth === 320 && (${article}).textContent.includes('这段变奏好喜欢') && (${article}).textContent.includes('P2 · 0:05')`))
  check('导出图保留原帧，并在画面外绘制文字和时间码', await page.evaluate(`(async () => {
    const api = await ${store}
    const [card] = await api.listHighlights()
    const png = await api.readHighlightPicture(card.id)
    const bitmap = await createImageBitmap(png)
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const ctx = canvas.getContext('2d')
    ctx.drawImage(bitmap,0,0)
    const pixel = ctx.getImageData(20,20,1,1).data
    const footer = ctx.getImageData(0,180,320,bitmap.height-180).data
    return png.type === 'image/png' && bitmap.width === 320 && bitmap.height > 200 && pixel[1] > 140 && pixel[0] < 60 && footer.some((v,i) => i%4===0 && v>145)
  })()`))
  await page.evaluate(`(${article}).querySelector('button[aria-label^=导出图片]').click()`)
  await wait("document.body.textContent.includes('图片已导出')")
  await page.evaluate('location.reload()')
  await wait(nav)
  await page.evaluate(`(${nav}).click()`)
  await page.clickExactText('名场面')
  await wait(article)
  check('刷新后保留收藏', true)
  await page.viewport(380, 800)
  check('窄窗双列卡片内有足够空间点导出和移除', await page.evaluate(`(() => {
    const card=(${article}), bounds=card.getBoundingClientRect()
    const buttons=[...card.querySelectorAll('button[aria-label]')].map(b=>b.getBoundingClientRect())
    return bounds.width >= 150 && bounds.right <= innerWidth && buttons.length===2 &&
      buttons.every(b=>b.width>=32 && b.height>=32 && b.left>=bounds.left && b.right<=bounds.right) &&
      buttons[0].right <= buttons[1].left
  })()`))
  check('名场面标记记录分集和毫秒位置', await page.evaluate(`(${article}).querySelector('.time-mark[data-page="2"][data-at-ms="5000"]') !== null`))
  const colors = await page.evaluate(`(() => {
    const style = getComputedStyle((${article}).querySelector('.time-mark'))
    return [style.color, style.backgroundColor]
  })()`)
  check('缩略图上的时间码使用不透明底色，文字对比度至少为 4.5', colors[1].startsWith('rgb(') && contrastRatio(...colors) >= 4.5)
  await page.evaluate("import('/src/features/player/playerStore.ts').then(m=>{const p=m.usePlayerStore.getState();p.applySnapshot({...p.snapshot, phase:'paused'})})")
  await page.evaluate(`(${article}).querySelector('button').click()`)
  await wait("document.querySelector('[data-watch-player]') && performance.getEntriesByName('comment-page-ready').some(e=>e.detail.page===2 && e.detail.at===5000)")
  check('暂停时重开名场面停在 P2 第 5 秒，并显示跳转位置', await wait("performance.getEntriesByName('comment-page-ready').at(-1)?.detail.paused && document.body.textContent.includes('前往 P2 0:05')"))
  await page.evaluate("document.querySelector('button[aria-label=返回]').click()")
  await wait(article)
  await page.evaluate(`(${article}).querySelector('button[aria-label^=移除]').click()`)
  await wait("document.querySelector('[role=dialog][aria-label=\"移除名场面？\"]')")
  await page.clickExactText('取消')
  check('取消移除保留收藏', await page.evaluate(`!!(${article})`))
  await page.evaluate(`(${article}).querySelector('button[aria-label^=移除]').click()`)
  await page.clickExactText('移除')
  await wait("document.body.textContent.includes('还没有名场面')")
  check('确认移除后墙为空', true)
  await checkHighlightPlayback(page, web, wait, check)
}
