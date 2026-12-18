export async function checkSeasonFollow(page, web, wait, check) {
  const element = (selector) => `document.querySelector(${JSON.stringify(selector)})`
  const click = async (expression) => {
    await wait(expression)
    await page.evaluate(`(${expression}).click()`)
  }
  const waitValue = async (expression) => {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      if (await page.evaluate(expression)) return true
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error(`追更验收超时：${expression}`)
  }
  const byText = (scope, text) => `[...document.querySelectorAll(${JSON.stringify(scope + ' button')})]
    .find((button) => button.getClientRects().length && button.textContent.trim() === ${JSON.stringify(text)})`
  const newPage = async (query) => {
    await page.evaluate(`location.href = ${JSON.stringify(web + '?' + query)}`)
    await wait(`location.search === ${JSON.stringify('?' + query)} && document.querySelector('[data-home-recommend]')`)
  }
  const openFollows = () => click(`[...document.querySelectorAll('nav[aria-label="主导航"] button')]
    .find((button) => button.getAttribute('aria-label')?.startsWith('合集追更'))`)
  const openFirstFollow = () => click(element('[data-season-follow-card]'))
  const progressQuery = 'seasonFollow=1&seasonProgress=1:60000,2:12000,3:0'

  await page.viewport(1320, 900)
  await newPage(`${progressQuery}&seasonFollowNew=1&seasonFollowTwo=1`)
  await openFollows()
  await wait(element('[data-season-follow-card]'))
  check('追更列表显示新稿和下一集进度', await page.evaluate(`
    document.querySelector('[data-season-follow-card]').innerText.includes('已看 1/5') &&
    document.querySelector('[data-season-new]').textContent.includes('新 2') &&
    document.querySelector('[data-season-follow-card]').innerText.includes('起风了')
  `))
  await openFirstFollow()
  await wait(element('[data-season-next]'))
  check('打开目录高亮下一集并保留两集新稿', await page.evaluate(`
    document.querySelector('[data-season-next]').innerText.includes('起风了') &&
    document.querySelectorAll('[data-season-episode][data-new="true"]').length === 2
  `))
  await wait(`document.querySelector('nav[aria-label="主导航"] button[aria-label="合集追更"]')`)
  check('打开目录后新稿角标清除', await page.evaluate(`
    !!document.querySelector('nav[aria-label="主导航"] button[aria-label="合集追更"]') &&
    !document.querySelector('nav[aria-label="主导航"] button[aria-label="合集追更，2 条新稿"]')
  `))
  await click(byText('#scroll-main', '返回追更'))
  await wait(element('[data-season-follow-card]'))
  await wait(`document.activeElement?.dataset.focusId === 'season-follow:1'`)
  check('返回追更列表保留目录和进度', await page.evaluate(`
    document.querySelector('[data-season-follow-card]').innerText.includes('已看 1/5') &&
    !document.querySelector('[data-season-new]') &&
    document.activeElement?.dataset.focusId === 'season-follow:1'
  `))

  await newPage(`${progressQuery}&seasonFollowNew=1&seasonFollowOffline=1`)
  await openFollows()
  await wait(`${element('[data-season-new]')}?.textContent.includes('新 1')`)
  await openFirstFollow()
  await wait(`[...document.querySelectorAll('[role="status"]')].some((node) => node.textContent?.includes('目录刷新失败'))`)
  await wait(element('[data-season-next]'))
  check('离线打开使用本地目录并保留新稿提醒', await page.evaluate(`
    document.querySelector('[data-season-next]').innerText.includes('起风了') &&
    !!document.querySelector('nav[aria-label="主导航"] button[aria-label="合集追更，1 条新稿"]')
  `))

  await newPage(progressQuery)
  await page.evaluate(`import('/src/shared/lib/mockEngine.ts').then((engine) => { engine.state.downloads = [] })`)
  await openFollows()
  await openFirstFollow()
  const expectedDownload = await page.evaluate(`Promise.all([import('/src/shared/lib/mockSeasonFollow.ts'), import('/src/shared/lib/mockCatalog.ts')]).then(([follow, catalog]) => follow.mockSeasonOf(catalog.CATALOG[0].key).episodes.slice(1).map((episode) => episode.key))`)
  await click(byText('#scroll-main', '下载未看'))
  await wait(`[...document.querySelectorAll('[role="status"]')].some((node) => node.textContent?.includes('2 个视频'))`)
  check('下载未看只加入部分观看和未看两集', await page.evaluate(`
    import('/src/shared/lib/mockEngine.ts').then((engine) => {
      const expected = ${JSON.stringify(expectedDownload)}
      const keys = engine.state.downloads.map((item) => item.key)
      return JSON.stringify(keys) === JSON.stringify(expected)
    })
  `))
  await click(`[...document.querySelectorAll('nav[aria-label="主导航"] button')]
    .find((button) => button.getAttribute('aria-label') === '已下载')`)
  await wait(`document.querySelector('#scroll-main')?.innerText.includes('起风了')`)
  check('批量下载在已下载列表按合集顺序出现', await page.evaluate(`
    (() => {
      const text = document.querySelector('#scroll-main').innerText
      return text.indexOf('起风了') >= 0 && text.indexOf('起风了') < text.indexOf('孤勇者')
    })()
  `))

  await page.evaluate(`(async () => {
    const engine = await import('/src/shared/lib/mockEngine.ts')
    const keys = ${JSON.stringify(expectedDownload)}
    for (const key of keys) {
      engine.state.downloads = engine.state.downloads.filter((item) => item.key !== key)
      engine.state.downloads.push({ key, title: key, state: 'done', progress: 1, path: '/tmp/' + key + '.m4a', error: null })
    }
  })()`)
  await click(`[...document.querySelectorAll('nav[aria-label="主导航"] button')]
    .find((button) => button.getAttribute('aria-label') === '已下载')`)
  await wait(`document.querySelector('#scroll-main')?.innerText.includes('起风了')`)
  await openFollows()
  await openFirstFollow()
  await wait(`[...document.querySelectorAll('#scroll-main button')].find((button) => button.textContent.trim() === '离线连播' && !button.disabled)`)
  await click(byText('#scroll-main', '离线连播'))
  await waitValue(`import('/src/shared/lib/mockEngine.ts').then((engine) => engine.state.offlineKeys.size === 2)`)
  check('离线连播把已下载两集加入本地优先队列', await page.evaluate(`
    import('/src/shared/lib/mockEngine.ts').then((engine) => engine.state.localKey === engine.state.keys[0])
  `))
  await page.evaluate(`import('/src/shared/lib/mockEngine.ts').then((engine) => engine.setPosition(engine.state.duration - 5))`)
  await waitValue(`import('/src/shared/lib/mockEngine.ts').then((engine) => engine.state.localKey === engine.state.keys[1])`)
  check('本地第一集结束后自动播放第二集', await page.evaluate(`
    import('/src/shared/lib/mockEngine.ts').then((engine) =>
      engine.state.localKey === engine.state.keys[1] && engine.state.phase === 'playing')
  `))
  await page.evaluate(`import('/src/features/player/playerStore.ts').then((store) => store.usePlayerStore.getState().playQueueIndex(0))`)
  await waitValue(`import('/src/shared/lib/mockEngine.ts').then((engine) => engine.state.localKey === engine.state.keys[0] && engine.state.offlineKeys.size === 2)`)
  check('队列点选保留离线标记并回到本地第一集', true)
  await page.evaluate(`Promise.all([import('/src/shared/lib/ipc.ts'), import('/src/shared/lib/mockCatalog.ts')]).then(([ipc, catalog]) => ipc.playerPlay(catalog.CATALOG[5].key))`)
  const directState = await page.evaluate(`Promise.all([import('/src/shared/lib/mockEngine.ts'), import('/src/shared/lib/mockCatalog.ts')]).then(([engine, catalog]) => ({
    offline: engine.state.offlineKeys.size,
    local: engine.state.localKey,
    current: engine.state.keys[engine.state.index],
    expected: catalog.CATALOG[5].key
  }))`)
  check('从离线队列切到普通视频时恢复在线播放并更新队列当前项',
    directState.offline === 0 && directState.local === null && directState.current === directState.expected)

  await newPage('seasonFollow=1&seasonFollowRefreshFail=1')
  await openFollows()
  await page.evaluate(`import('/src/features/seasons/seasonFollowStore.ts').then((store) => store.useSeasonFollowStore.setState({ error: null }))`)
  await click(element('button[aria-label="刷新合集追更"]'))
  await wait(`document.querySelector('#scroll-main')?.innerText.includes('这次没刷新成功')`)
  check('刷新失败保留旧目录并显示重试提示', await page.evaluate(`!!document.querySelector('[data-season-follow-card]')`))

  await newPage(`${progressQuery}&seasonFollowNew=1&seasonFollowSlowAck=1`)
  await openFollows()
  await openFirstFollow()
  await wait(element('[data-season-episode][data-new="true"]'))
  check('新稿先显示，确认已读前保留角标', await page.evaluate(`
    !!document.querySelector('nav[aria-label="主导航"] button[aria-label="合集追更，1 条新稿"]')
  `))
  await wait(`!document.querySelector('nav[aria-label="主导航"] button[aria-label="合集追更，1 条新稿"]')`)
  check('目录显示后确认已读并清除角标', true)

  await page.viewport(380, 560)
  await openFollows()
  await openFirstFollow()
  await wait(`document.querySelector('#scroll-main')?.innerText.includes('下载未看')`)
  check('380×560 追更详情无横向溢出且操作可见', await page.evaluate(`
    document.documentElement.scrollWidth <= innerWidth &&
    (() => {
      const area = document.querySelector('#scroll-main').getBoundingClientRect()
      return [...document.querySelectorAll('#scroll-main button')]
        .filter((button) => ['下载未看', '离线连播'].includes(button.textContent.trim()))
        .every((button) => {
          const rect = button.getBoundingClientRect()
          return rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.right <= innerWidth &&
            rect.top >= area.top && rect.bottom <= area.bottom
        })
    })()
  `))
  await click(byText('#scroll-main', '返回追更'))
  await wait(element('[data-season-follow-card]'))
  check('380×560 追更列表无横向溢出且卡片可见', await page.evaluate(`
    document.documentElement.scrollWidth <= innerWidth &&
    document.querySelector('[data-season-follow-card]').getBoundingClientRect().right <= innerWidth
  `))

  await page.viewport(1320, 900)
  await newPage('multiPages=1')
  await click(element('[data-track-card] button[aria-label^="观看"]'))
  await wait(element('[data-season-follow]'))
  await click(element('[data-season-follow="off"]'))
  await wait(element('[data-season-follow="on"]'))
  check('观看页可以追更当前合集', await page.evaluate(`
    document.querySelector('[data-season-follow="on"]').getAttribute('aria-pressed') === 'true'
  `))
  await openFollows()
  await openFirstFollow()
  await wait(element('[data-season-episode]'))
  await click(byText('#scroll-main', '取消追更'))
  await wait(`!document.querySelector('[data-season-episode]') && !document.querySelector('[data-season-follow-card]') && document.body.innerText.includes('还没有追更的合集')`)
  check('取消追更后列表移除合集', true)
  await page.evaluate(`(async () => {
    const { useSeasonFollowStore } = await import('/src/features/seasons/seasonFollowStore.ts')
    await useSeasonFollowStore.getState().load(false)
  })()`)
  check('取消后重新读取不会恢复演示追更', await wait(`!document.querySelector('[data-season-follow-card]') && document.body.innerText.includes('还没有追更的合集')`))
}
