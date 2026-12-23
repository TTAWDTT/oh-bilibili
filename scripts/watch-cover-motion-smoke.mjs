export async function checkWatchCoverMotion(page, web, wait, check) {
  await page.viewport(1320, 900)
  await page.cdp('Page.navigate', { url: web })
  const hero = '[aria-label=推荐轮播] button[data-focus-id^="hero:"]'
  const pick = '[data-home-hero-grid] button[data-focus-id]:has(img[src^="data:"])'
  const back = 'button[aria-label=返回][title=返回]'
  const button = selector => `document.querySelector(${JSON.stringify(selector)})`
  const click = selector => page.evaluate(button(selector) + '.click()')
  const frame = '[data-watch-loading-frame], [data-watch-player]'
  const box = selector => page.evaluate(`(() => {const r=${button(selector)}.getBoundingClientRect();return [r.x,r.y,r.width,r.height]})()`)
  const near = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 3)
  function fits(picture, bounds, aspect, contain) {
    if (!contain) return near(picture, bounds)
    const [x, y, w, h] = picture
    const [left, top, width, height] = bounds
    return Math.abs(w / h - aspect) < 0.01 && w <= width + 2 && h <= height + 2 &&
      (Math.abs(w - width) < 2 || Math.abs(h - height) < 2) &&
      Math.abs(x + w / 2 - left - width / 2) < 3 && Math.abs(y + h / 2 - top - height / 2) < 3
  }
  await wait(button(hero) + '?.querySelector("img")?.naturalWidth')
  await page.evaluate(`
    window.coverMoves = []
    new MutationObserver(records => {
      for (const record of records) for (const img of record.addedNodes) {
        if (!img.classList?.contains('watch-cover-flight')) continue
        const a = img.getAnimations()[0]
        a.pause()
        const positions = [0, a.effect.getTiming().duration].map(t => {
          a.currentTime=t
          const r=img.getBoundingClientRect()
          return [r.x,r.y,r.width,r.height]
        })
        a.currentTime=a.effect.getTiming().duration/2
        const matrix=new DOMMatrix(getComputedStyle(img).transform)
        window.coverMoves.push({positions, src:img.src, pointer:getComputedStyle(img).pointerEvents,
          undistorted: Math.abs(matrix.a-matrix.d)<0.001 && getComputedStyle(img).objectFit==='cover'})
        a.currentTime=0
        a.play()
      }
    }).observe(document.body,{childList:true})
  `)
  const result = '[data-search-results] [data-track-card] button[data-focus-id^="card:"]'
  let searchPoint
  for (const [selector, width, height] of [[hero,1320,900], [hero,1200,560], [pick,1320,900], [result,1320,900]]) {
    await page.viewport(width, height)
    if (selector === result) {
      await page.evaluate(`(() => {
        const input = document.querySelector('input[aria-label="顶栏搜索"]')
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'修炼爱情')
        input.dispatchEvent(new Event('input',{bubbles:true}))
        input.form.requestSubmit()
      })()`)
    }
    await wait(button(selector) + '?.querySelector("img")?.naturalWidth')
    const img = selector + ' img:not([aria-hidden=true])'
    const origin = await box(img)
    const info = await page.evaluate(`(() => {const i=${button(img)};return {ratio:i.naturalWidth/i.naturalHeight,contain:getComputedStyle(i).objectFit==='contain'}})()`)
    const src = await page.evaluate(button(img) + '.currentSrc')
    await page.evaluate('window.coverMoves.length = 0')
    if (selector === result) searchPoint = await clickSearchCover(page, wait, check, selector)
    else await click(selector)
    await wait('window.coverMoves.length === 1')
    const open = await page.evaluate('window.coverMoves[0]')
    const target = await box(frame)
    const aligned = fits(open.positions[0], origin, info.ratio, info.contain) && fits(open.positions[1], target, info.ratio, true)
    if (!aligned) console.log({ selector, origin, target, positions: open.positions })
    check(`${width}×${height} 封面保持原比例展开至实际画面，画框仍接收鼠标`, open.src === src && open.pointer === 'none' && aligned && open.undistorted)
    await wait("!document.querySelector('.watch-cover-flight')")
    const departure = await box(frame)
    if (selector === result) {
      const [x, y, width, height] = await box(back)
      await clickAt(page, { x: x + width / 2, y: y + height / 2 })
    } else await click(back)
    await wait('window.coverMoves.length === 2')
    const close = await page.evaluate('window.coverMoves[1]')
    await wait("!document.querySelector('.watch-cover-flight')")
    if (selector !== result) {
      check('回到同一批推荐时原卡片静止', await page.evaluate(`getComputedStyle(${button(selector)}.closest('.bili-hero-swap')).animationName === 'none'`))
    }
    check('返回时落在原投稿的可见图片上', close.src === src && close.undistorted &&
      fits(close.positions[0], departure, info.ratio, true) && fits(close.positions[1], await box(img), info.ratio, info.contain))
  }
  await clickAt(page, searchPoint)
  await wait("document.querySelector('.watch-cover-flight')")
  await click(back)
  await wait(button(result))
  await wait("!document.querySelector('.watch-cover-flight')")
  check('返回后再点封面同一处能打开，立即返回仍可操作原列表', await page.evaluate(`!!${button(result)} && !${button(frame)}`))

  await page.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  await page.evaluate('window.coverMoves.length = 0')
  await click(result)
  await wait(button(frame))
  const painted = 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'
  await page.evaluate(painted)
  await click(back)
  await wait(button(result))
  await page.evaluate(painted)
  check('减少动态效果时往返都直接到位', await page.evaluate('window.coverMoves.length === 0'))
  await page.cdp('Emulation.setEmulatedMedia', { features: [] })
  await page.cdp('Page.navigate', { url: web + '?stageNoCover=1' })
  await wait(button(hero) + '?.querySelector("img")?.src.endsWith("/assets/cover-fallback.jpg")')
  await page.evaluate(`window.flew=false; new MutationObserver(records=>{
    if(records.some(r=>[...r.addedNodes].some(n=>n.classList?.contains('watch-cover-flight')))) window.flew=true
  }).observe(document.body,{childList:true})`)
  await click(hero)
  await wait(button('[data-watch-player]'))
  check('没有封面的视频直接打开，兜底图不会盖住画面', await page.evaluate("!window.flew && !document.querySelector('.watch-poster')"))
}

async function clickSearchCover(page, wait, check, selector) {
  const cover = `document.querySelector(${JSON.stringify(selector)})`
  const actions = `${cover}.closest('[data-track-card]').querySelector('[data-card-actions]')`
  const more = `${actions}.querySelector('button[aria-label="更多"]')`
  const press = async (key, code) => {
    for (const type of ['keyDown', 'keyUp']) await page.keyEvent({ type, key, code: key, windowsVirtualKeyCode: code })
  }
  await page.mouseEvent({ type: 'mouseMoved', x: 2, y: 2 })
  await page.evaluate('document.activeElement.blur()')
  await wait(`getComputedStyle(${actions}).opacity === '0'`)
  check('封面操作隐藏时仍可供无障碍工具直接点击', await page.evaluate(`getComputedStyle(${more}).pointerEvents === 'auto' && getComputedStyle(${actions}).pointerEvents === 'none'`))
  await page.evaluate(`${cover}.focus()`)
  await press('Tab', 9)
  check('Tab 从封面进入听视频按钮', await page.evaluate(`document.activeElement === ${actions}.querySelector('button')`))
  await press('Tab', 9)
  await press('Tab', 9)
  await press('Enter', 13)
  check('键盘能打开更多菜单', await wait(`${more}.ariaExpanded === 'true'`))
  await press('Escape', 27)
  const point = await page.evaluate(`(() => { const r=${more}.getBoundingClientRect(); return { x:r.x+r.width/2, y:r.y+r.height/2 } })()`)
  await clickAt(page, point)
  check('鼠标点更多只打开菜单', await wait(`${more}.ariaExpanded === 'true'`))
  await press('Escape', 27)
  const gap = await page.evaluate(`(() => { const r=${actions}.getBoundingClientRect(); return { x:r.x+12, y:r.y+36 } })()`)
  await page.mouseEvent({type:'mouseMoved', ...gap})
  const target = await page.evaluate(`document.elementFromPoint(${gap.x}, ${gap.y})?.closest('button')?.dataset.focusId`)
  check('鼠标悬停后动作栏的空白仍属于投稿封面', target === await page.evaluate(`${cover}.dataset.focusId`))
  await clickAt(page, gap)
  return gap
}

async function clickAt(page, point) {
  await page.mouseEvent({ type: 'mouseMoved', ...point })
  await page.mouseEvent({ type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 })
  await page.mouseEvent({ type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 })
}
