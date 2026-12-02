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
        window.coverMoves.push({positions, src:img.src, pointer:getComputedStyle(img).pointerEvents})
        a.currentTime=0
        a.play()
      }
    }).observe(document.body,{childList:true})
  `)
  const result = '[data-search-results] [data-track-card] button[data-focus-id^="card:"]'
  for (const selector of [hero, pick, result]) {
    if (selector === result) {
      await page.evaluate(`import('/src/app/appStore.ts').then(m => m.useAppStore.getState().setHeroQuery('修炼爱情'))`)
    }
    await wait(button(selector) + '?.querySelector("img")?.naturalWidth')
    const img = selector + ' img:not([aria-hidden=true])'
    const origin = await box(img)
    const src = await page.evaluate(button(img) + '.currentSrc')
    await page.evaluate('window.coverMoves.length = 0')
    await click(selector)
    await wait('window.coverMoves.length === 1')
    const open = await page.evaluate('window.coverMoves[0]')
    const target = await box(frame)
    const aligned = near(open.positions[0], origin) && near(open.positions[1], target)
    if (!aligned) console.log({ selector, origin, target, positions: open.positions })
    check('从所点封面放大到播放器，画框仍接收鼠标', open.src === src && open.pointer === 'none' && aligned)
    await wait("!document.querySelector('.watch-cover-flight')")
    await click(back)
    await wait('window.coverMoves.length === 2')
    const close = await page.evaluate('window.coverMoves[1]')
    check('返回时落在原来的投稿', close.src === src && near(close.positions[1], await box(img)))
    await wait("!document.querySelector('.watch-cover-flight')")
  }
  await click(result)
  await wait("document.querySelector('.watch-cover-flight')")
  await click(back)
  await wait(button(result))
  await wait("!document.querySelector('.watch-cover-flight')")
  check('打开中立即返回仍可操作原列表', await page.evaluate(`!!${button(result)} && !${button(frame)}`))

  await page.cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] })
  await page.evaluate('window.coverMoves.length = 0')
  await click(result)
  await wait(button(frame))
  await click(back)
  await wait(button(result))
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
