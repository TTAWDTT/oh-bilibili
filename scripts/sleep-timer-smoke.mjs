export async function checkSleepTimer(page, web, wait, check) {
  const element = (selector) => `document.querySelector(${JSON.stringify(selector)})`
  const click = async (expression) => {
    await wait(expression)
    await page.evaluate(`(${expression}).click()`)
  }
  const playerState = () => page.evaluate(`import('/src/shared/lib/ipc.ts').then((ipc) => ipc.playerState())`)
  const mockState = (expression) => page.evaluate(`import('/src/shared/lib/mockEngine.ts').then((engine) => (${expression}))`)
  const waitForState = async (predicate) => {
    const deadline = Date.now() + 8000
    while (Date.now() < deadline) {
      const hit = await page.evaluate(`import('/src/shared/lib/ipc.ts').then((ipc) => ipc.playerState()).then((state) => (${predicate}))`)
      if (hit) return
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
    throw new Error(`睡眠定时验收超时：${predicate}`)
  }
  const toastText = () => page.evaluate(`[...document.querySelectorAll('[role="status"]')].map((node) => node.textContent).join(' ')`)
  const watchSleepButton = element('[data-watch-player] button[aria-label="睡眠定时"]')
  const pick = async (option) => {
    await wait(`document.querySelector('[data-sleep-option=${JSON.stringify(String(option))}]')`)
    await page.evaluate(`document.querySelector('[data-sleep-option=${JSON.stringify(String(option))}]').click()`)
  }

  await page.viewport(1320, 900)
  await page.evaluate(`location.href = ${JSON.stringify(web + '?seasonNone=1')}`)
  await wait(`location.search === '?seasonNone=1' && document.querySelector('[data-home-recommend]')`)
  await page.evaluate(`import('/src/features/watch/shaka.ts').then(m => m.ensureShakaLoaded())`)
  await page.evaluate(`window.shaka.Player.prototype.load = async function () { await new Promise((resolve) => setTimeout(resolve, 20)) }`)
  await click(element('[data-track-card] button[aria-label^="观看"]'))
  await wait(`!!document.querySelector('[data-watch-player] button[aria-label="播放"]:not([disabled]), [data-watch-player] button[aria-label="暂停"]')`)
  await page.evaluate(`document.querySelector('[data-watch-player] button[aria-label="播放"]')?.click()`)
  await wait(`!!document.querySelector('[data-watch-player] button[aria-label="暂停"]')`)

  await click(watchSleepButton)
  await pick(15)
  let snapshot = await playerState()
  check('观看页选 15 分钟后快照带定时', snapshot.sleep?.kind === 'minutes' && snapshot.sleep.ends_at_ms > Date.now())
  await wait(`document.querySelector('[data-watch-player]').textContent.includes('后暂停')`)
  check('观看页显示剩余时间', await page.evaluate(`document.querySelector('[data-watch-player]').textContent.includes('后暂停')`))
  check('设置定时有提示', (await toastText()).includes('睡眠定时'))

  await click(`[...document.querySelectorAll('[data-watch-player] button')].find((button) => button.textContent.trim() === '取消')`)
  await wait(`!document.querySelector('[data-watch-player]').textContent.includes('后暂停')`)
  snapshot = await playerState()
  check('点取消后定时清掉', snapshot.sleep === null)

  await click(watchSleepButton)
  await pick('end')
  snapshot = await playerState()
  check('选播完当前后快照带定时', snapshot.sleep?.kind === 'end_of_track')
  const keyBeforeEnd = await mockState('engine.state.watchPage?.key')
  const pageBeforeEnd = await mockState('engine.state.watchPage?.page?.no ?? 1')
  await mockState('(engine.state.position = engine.state.duration - 200, true)')
  await waitForState(`state.phase === 'ended'`)
  snapshot = await playerState()
  check('播完后停住并清掉定时', snapshot.sleep === null)
  check('播完有提示', (await toastText()).includes('已播完当前视频'))
  await new Promise((resolve) => setTimeout(resolve, 6500))
  const keyAfterEnd = await mockState('engine.state.watchPage?.key')
  const pageAfterEnd = await mockState('engine.state.watchPage?.page?.no ?? 1')
  // 结束卡上的「即将播放」是常驻推荐；倒计时数字和进度环才是自动连播的信号。
  const countdownShown = await page.evaluate(`
    [...document.querySelectorAll('[data-watch-player] svg circle[pathLength]')].length > 0
  `)
  check(
    '播完当前后不起自动连播',
    keyAfterEnd === keyBeforeEnd && pageAfterEnd === pageBeforeEnd && !countdownShown && (await playerState()).phase === 'ended',
  )

  await page.evaluate(`document.querySelector('[data-watch-player] button[aria-label="播放"]')?.click()`)
  await wait(`!!document.querySelector('[data-watch-player] button[aria-label="暂停"]')`)
  await click(watchSleepButton)
  await pick(30)
  // 真机上截止时间固定、时间自然流逝；mock 里把同一对象的截止时间改到过去。
  await mockState('(engine.state.sleep.ends_at_ms = Date.now() - 1000, true)')
  await waitForState(`state.phase === 'paused' && state.sleep === null`)
  check('到点后暂停并清掉定时', true)
  await wait(`[...document.querySelectorAll('[role="status"]')].some((node) => node.textContent.includes('已暂停播放'))`)
  check('到点有提示', true)

  await click(`[...document.querySelectorAll('button')].find((button) => button.getClientRects().length && button.textContent.trim() === '听视频')`)
  await wait(`!!document.querySelector('section button[aria-label="睡眠定时"]')`)
  await click(element('section button[aria-label="睡眠定时"]'))
  await pick(60)
  snapshot = await playerState()
  check('听歌播放条可以设置定时', snapshot.sleep?.kind === 'minutes' && snapshot.sleep.ends_at_ms > Date.now())
  const remainingOnButton = `/^(\\d+:)?\\d\\d:\\d\\d$/.test(document.querySelector('section button[aria-label="睡眠定时"]').textContent.trim())`
  await wait(remainingOnButton)
  check('听歌播放条按钮显示剩余时间', await page.evaluate(remainingOnButton))
  await click(element('section button[aria-label="睡眠定时"]'))
  await pick('cancel')
  snapshot = await playerState()
  check('听歌播放条可以取消定时', snapshot.sleep === null)

  // 听歌：播完当前不切歌，单集循环也不重播。
  await page.evaluate(`document.querySelector('section button[aria-label="播放"]')?.click()`)
  await wait(`!!document.querySelector('section button[aria-label="暂停"]')`)
  await page.evaluate(`import('/src/shared/lib/ipc.ts').then((ipc) => ipc.playerRepeat('one'))`)
  await click(element('section button[aria-label="睡眠定时"]'))
  await pick('end')
  const indexBeforeEnd = await mockState('engine.state.index')
  await mockState('(engine.state.position = engine.state.duration - 200, true)')
  await waitForState(`state.phase === 'ended' && state.sleep === null`)
  await new Promise((resolve) => setTimeout(resolve, 1200))
  const indexAfterEnd = await mockState('engine.state.index')
  check('听歌播完当前后不切歌', indexAfterEnd === indexBeforeEnd && (await playerState()).phase === 'ended')
  check('单集循环不盖过播完当前', (await playerState()).phase === 'ended' && (await mockState('engine.state.position')) > 0)

  // 本来就暂停时到期：只清掉定时，不改相位。
  await page.evaluate(`import('/src/shared/lib/ipc.ts').then((ipc) => ipc.playerRepeat('off'))`)
  await page.evaluate(`document.querySelector('section button[aria-label="播放"]')?.click()`)
  await wait(`!!document.querySelector('section button[aria-label="暂停"]')`)
  await click(element('section button[aria-label="睡眠定时"]'))
  await pick(15)
  await page.evaluate(`document.querySelector('section button[aria-label="暂停"]')?.click()`)
  await wait(`!!document.querySelector('section button[aria-label="播放"]')`)
  await mockState('(engine.state.sleep.ends_at_ms = Date.now() - 1000, true)')
  await waitForState(`state.sleep === null`)
  snapshot = await playerState()
  check('暂停时到期只清掉定时', snapshot.phase === 'paused' && snapshot.sleep === null)
}
