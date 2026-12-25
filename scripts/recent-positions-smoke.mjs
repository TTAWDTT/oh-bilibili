export async function checkRecentPositions(page, web, wait, check) {
  const element = (selector) => `document.querySelector(${JSON.stringify(selector)})`
  const click = async (expression) => {
    await wait(expression)
    await page.evaluate(`(${expression}).click()`)
  }
  const byText = (scope, text) => `[...document.querySelectorAll(${JSON.stringify(scope + ' button')})]
    .find((button) => button.getClientRects().length && button.textContent.trim() === ${JSON.stringify(text)})`
  const newPage = async (query) => {
    await page.evaluate(`location.href = ${JSON.stringify(web + '?' + query)}`)
    await wait(`location.search === ${JSON.stringify('?' + query)} && document.querySelector('[data-home-recommend]')`)
  }

  await page.viewport(1320, 900)
  await newPage('seasonNone=1')
  await page.evaluate(`import('/src/features/watch/shaka.ts').then(m => m.ensureShakaLoaded())`)
  await page.evaluate(`window.shaka.Player.prototype.load = async function () { await new Promise((resolve) => setTimeout(resolve, 20)) }`)
  await click(element('[data-track-card] button[aria-label^="观看"]'))
  await wait(`!!document.querySelector('[data-watch-player] button[aria-label="播放"]:not([disabled]), [data-watch-player] button[aria-label="暂停"]')`)
  await page.evaluate(`document.querySelector('[data-watch-player] button[aria-label="播放"]')?.click()`)
  await wait(`!!document.querySelector('[data-watch-player] button[aria-label="暂停"]')`)
  const key = await page.evaluate(`import('/src/shared/lib/mockEngine.ts').then((engine) => engine.state.watchPage?.key)`)
  const recentStorage = `localStorage.getItem('oh-bilibili:recent-positions:${key}')`
  await page.evaluate(`localStorage.removeItem('oh-bilibili:recent-positions:${key}')`)
  await new Promise((resolve) => setTimeout(resolve, 6000))
  await click(element('[data-watch-player] button[aria-label="暂停"]'))
  await wait(`${recentStorage}?.includes('"page":1')`)
  const pausedCount = await page.evaluate(`JSON.parse(${recentStorage}).length`)
  check('暂停后记录最近离开位置', pausedCount === 1)
  await click(byText('[data-watch-rail]', '回到上次'))
  await wait(`document.querySelector('[role="dialog"][aria-label="回到上次"] [data-recent-position]')`)
  const firstAt = await page.evaluate(`Number(document.querySelector('[data-recent-position]').dataset.positionAt)`)
  check('回到上次面板显示离开点', firstAt > 0)
  await click(`document.querySelector('[role="dialog"][aria-label="回到上次"] [data-recent-position]')`)
  await wait(`!document.querySelector('[role="dialog"][aria-label="回到上次"]')`)
  await new Promise((resolve) => setTimeout(resolve, 500))
  check('选择离开点后关闭面板并保持暂停', await page.evaluate(`
    !!document.querySelector('[data-watch-player] button[aria-label="播放"]')
  `))
  await page.evaluate(`document.querySelector('[data-watch-player] button[aria-label="播放"]').click()`)
  await new Promise((resolve) => setTimeout(resolve, 4000))
  const beforeClose = await page.evaluate(`JSON.parse(${recentStorage}).map((item) => item.leftAt)`)
  const beforeCloseAt = await page.evaluate(`import('/src/shared/lib/mockEngine.ts').then((engine) => engine.state.position)`)
  await click(element('button[aria-label="返回"]'))
  await wait(`!document.querySelector('[data-watch-player]')`)
  const afterClose = await page.evaluate(`JSON.parse(${recentStorage})`)
  check(
    '播放中直接返回也会记下离开点',
    afterClose.length === 2 && afterClose[0].leftAt > Math.max(...beforeClose) && Math.abs(afterClose[0].at - beforeCloseAt) < 1500,
  )
  await page.evaluate(`document.querySelector('[data-track-card] button[aria-label^="观看"]')?.click()`)
  await wait(`!!document.querySelector('[data-watch-player] button[aria-label="播放"]:not([disabled]), [data-watch-player] button[aria-label="暂停"]')`)
  await page.evaluate(`document.querySelector('[data-watch-player] button[aria-label="播放"]')?.click()`)
  // 这条模拟视频只有 28 秒，离开结尾十秒内的位置不记录，所以只播三秒。
  await new Promise((resolve) => setTimeout(resolve, 3000))
  const beforeListen = await page.evaluate(`import('/src/shared/lib/mockEngine.ts').then((engine) => engine.state.position)`)
  const leftBeforeListen = await page.evaluate(`JSON.parse(${recentStorage})[0].leftAt`)
  await click(byText('body', '听视频'))
  await wait(`!!document.querySelector('[aria-label="打开播放舞台"]')`)
  const afterListen = await page.evaluate(`JSON.parse(${recentStorage})`)
  check(
    '切到听视频时记下当前位置',
    afterListen[0].leftAt > leftBeforeListen && Math.abs(afterListen[0].at - beforeListen) < 1500,
  )
  await click(element('[aria-label="打开播放舞台"]'))
  await click(byText('body', '看视频'))
  await wait(`!!document.querySelector('[data-watch-player]')`)
  await page.viewport(380, 560)
  await click(byText('body', '回到上次'))
  await wait(`document.querySelector('[role="dialog"][aria-label="回到上次"] [data-recent-position]')`)
  check('窄窗可以打开回到上次', true)
}
