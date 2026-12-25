/** 快捷键冒烟：设置页改键、冲突互换、恢复默认，以及观看页按键和帮助弹窗同步。 */
export async function checkShortcuts(page, web, wait, check) {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const element = (selector) => `document.querySelector(${JSON.stringify(selector)})`
  const click = async (expression) => {
    await wait(expression)
    await page.evaluate(`(${expression}).click()`)
  }
  /** CDP 的 keydown 才带 code，全局快捷键只认物理键位。 */
  const keyEvent = async (key, code, virtual) => {
    await page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: virtual })
    await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: virtual })
    await sleep(100)
  }
  const rowKey = (action) =>
    page.evaluate(`document.querySelector('[data-shortcut-action="${action}"] kbd')?.textContent.trim() ?? ''`)
  const rowText = (action) =>
    page.evaluate(`document.querySelector('[data-shortcut-action="${action}"]')?.textContent.trim() ?? ''`)
  const danmakuEnabled = () =>
    page.evaluate(`import('/src/features/player/danmakuSettings.ts').then((m) => m.useDanmakuSettings.getState().enabled)`)
  const setDanmakuEnabled = (enabled) =>
    page.evaluate(`import('/src/features/player/danmakuSettings.ts').then((m) => m.useDanmakuSettings.getState().setEnabled(${enabled}))`)
  const volume = () =>
    page.evaluate(`import('/src/features/player/playerStore.ts').then((m) => m.usePlayerStore.getState().snapshot?.volume ?? null)`)
  const setVolume = (value) =>
    page.evaluate(`import('/src/features/player/playerStore.ts').then((m) => m.usePlayerStore.getState().setVolume(${value}))`)
  const storedBindings = () => page.evaluate(`JSON.parse(localStorage.getItem('oh-bilibili:shortcuts'))`)
  const openSettings = async () => {
    await page.evaluate(`import('/src/app/appStore.ts').then((app) => app.useAppStore.getState().navigate({ kind: 'settings' }))`)
    await wait(`document.querySelector('h1')?.textContent?.trim() === '设置' && !!document.querySelector('[data-shortcut-action="danmaku"]')`)
  }
  const startListening = async (action) => {
    await click(element(`[data-shortcut-edit="${action}"]`))
    await wait(`(document.querySelector('[data-shortcut-action="${action}"]')?.textContent ?? '').includes('按下组合键')`)
  }
  const openVideo = async (query = '?seasonNone=1') => {
    await page.evaluate(`location.href = ${JSON.stringify(web + query)}`)
    await wait(`location.search === ${JSON.stringify(query)} && !!document.querySelector('[data-home-recommend]')`)
    await page.evaluate(`import('/src/features/watch/shaka.ts').then(m => m.ensureShakaLoaded())`)
    await page.evaluate(`window.shaka.Player.prototype.load = async function () { await new Promise((resolve) => setTimeout(resolve, 20)) }`)
    await click(element('[data-track-card] button[aria-label^="观看"]'))
    await wait(`!!document.querySelector('[data-watch-player] button[aria-label="播放"]:not([disabled]), [data-watch-player] button[aria-label="暂停"]')`)
    await page.evaluate(`document.querySelector('[data-watch-player] button[aria-label="播放"]')?.click()`)
    await wait(`!!document.querySelector('[data-watch-player] button[aria-label="暂停"]')`)
    await page.evaluate(`document.activeElement?.blur()`)
  }

  await page.viewport(380, 800)
  await page.evaluate(`location.href = ${JSON.stringify(web)}`)
  await wait(`!!document.querySelector('#main-content')`)
  await openSettings()
  check(
    '窄窗也能看到快捷键表',
    await page.evaluate(`(document.querySelector('[data-shortcut-action="danmaku"]')?.getClientRects().length ?? 0) > 0`),
  )
  await page.viewport(1320, 900)
  await sleep(200)

  check('默认弹幕键位是 D', (await rowKey('danmaku')) === 'D')
  await startListening('danmaku')
  check('点修改后进入监听态', (await rowText('danmaku')).includes('按下组合键'))
  await keyEvent('Shift', 'ShiftLeft', 16)
  check('纯修饰键不记录，仍在监听', (await rowText('danmaku')).includes('按下组合键'))
  await keyEvent('Escape', 'Escape', 27)
  check('Esc 取消修改且键位不变', (await rowKey('danmaku')) === 'D' && !(await rowText('danmaku')).includes('按下组合键'))
  await startListening('danmaku')
  await keyEvent('r', 'KeyR', 82)
  check('改键后表格显示 R', (await rowKey('danmaku')) === 'R')
  check('改键写进 localStorage', (await storedBindings()).danmaku.code === 'KeyR')

  await page.evaluate(`location.reload()`)
  await wait(`!!document.querySelector('#main-content')`)
  await openSettings()
  check('刷新后仍保留改键', (await rowKey('danmaku')) === 'R')

  await startListening('search')
  await keyEvent('j', 'KeyJ', 74)
  const searchInput = `document.querySelector('input[aria-label="搜索"], input[placeholder*="搜索"]')`
  await wait(searchInput)
  check('顶栏搜索提示随改键更新', await page.evaluate(`[...document.querySelectorAll('form kbd')].some(el => el.textContent === 'J')`))
  await page.evaluate(`(${searchInput}).focus()`)
  const inputResult = await page.evaluate(`(${searchInput}).dispatchEvent(new KeyboardEvent('keydown', {
    key: 'j', code: 'KeyJ', bubbles: true, cancelable: true
  }))`)
  check('单字母搜索快捷键不吞输入框文字', inputResult)

  await openVideo()
  const enabledBefore = await danmakuEnabled()
  await keyEvent('r', 'KeyR', 82)
  check('观看页按 R 切弹幕', (await danmakuEnabled()) === !enabledBefore)
  await keyEvent('d', 'KeyD', 68)
  check('观看页按 D 不再切弹幕', (await danmakuEnabled()) === !enabledBefore)

  await page.evaluate(`(() => {
    const player = document.querySelector('[data-watch-player]')
    const box = player.getBoundingClientRect()
    player.dispatchEvent(new MouseEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      clientX: box.left + box.width / 2,
      clientY: box.top + box.height / 2,
    }))
  })()`)
  await click(`[...document.querySelectorAll('[data-shot-menu] button')].find((button) => button.textContent.includes('快捷键'))`)
  await wait(`[...document.querySelectorAll('[role="dialog"]')].some((node) => node.textContent.includes('播放器快捷键'))`)
  const helpDanmakuKey = await page.evaluate(`(() => {
    const dialog = [...document.querySelectorAll('[role="dialog"]')].find((node) => node.textContent.includes('播放器快捷键'))
    const term = [...(dialog?.querySelectorAll('dt') ?? [])].find(
      (node) => node.nextElementSibling?.textContent?.trim() === '弹幕开 / 关',
    )
    return term?.textContent?.trim() ?? ''
  })()`)
  check('帮助弹窗显示新键位 R', helpDanmakuKey === 'R')
  await keyEvent('Escape', 'Escape', 27)
  await wait(`![...document.querySelectorAll('[role="dialog"]')].some((node) => node.textContent.includes('播放器快捷键'))`)

  await openSettings()
  await startListening('danmaku')
  await keyEvent('m', 'KeyM', 77)
  check('与静音冲突后两者互换', (await rowKey('danmaku')) === 'M' && (await rowKey('mute')) === 'R')
  const toast = await page.evaluate(`[...document.querySelectorAll('[role="status"]')].map((node) => node.textContent).join(' ')`)
  check('冲突时提示已和静音交换', toast.includes('已和「静音 / 恢复」交换'))
  const swapped = await storedBindings()
  check('互换结果写进 localStorage', swapped.danmaku.code === 'KeyM' && swapped.mute.code === 'KeyR')

  await openVideo()
  const danmakuBefore = await danmakuEnabled()
  const volumeBefore = await volume()
  await keyEvent('m', 'KeyM', 77)
  check('互换后按 M 切弹幕', (await danmakuEnabled()) === !danmakuBefore)
  await keyEvent('r', 'KeyR', 82)
  const volumeAfter = await volume()
  // 音量会跨运行留在 localStorage 里，所以只断言它真的被切换到另一头。
  check(
    '互换后按 R 静音',
    volumeBefore !== volumeAfter && (volumeBefore === 0 || volumeAfter === 0),
  )

  await openSettings()
  await click(element('[data-shortcut-reset]'))
  check(
    '恢复默认后 D 与 M 回位',
    (await rowKey('danmaku')) === 'D' && (await rowKey('mute')) === 'M',
  )
  const reset = await storedBindings()
  check('恢复默认写回 localStorage', reset.danmaku.code === 'KeyD' && reset.mute.code === 'KeyM')

  await openVideo()
  const danmakuReset = await danmakuEnabled()
  await keyEvent('d', 'KeyD', 68)
  check('恢复默认后按 D 重新切弹幕', (await danmakuEnabled()) === !danmakuReset)

  // 非文本输入（checkbox/radio/range）聚焦时保留原生行为且不拦截单字母快捷键；readOnly 输入框与 ARIA switch 也不被误劫持。
  const probeInputCheck = await page.evaluate(`(() => {
    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.id = 'shortcut-probe-cb'
    document.body.appendChild(cb)
    cb.focus()
    return document.activeElement === cb
  })()`)
  const dmOnCb = await danmakuEnabled()
  await keyEvent('d', 'KeyD', 68)
  check('复选框聚焦时单字母快捷键 D 仍生效', probeInputCheck && (await danmakuEnabled()) === !dmOnCb)
  await page.evaluate(`document.getElementById('shortcut-probe-cb')?.remove()`)

  const radioArrowAllowed = await page.evaluate(`(() => {
    const radio = document.createElement('input')
    radio.type = 'radio'
    radio.name = 'shortcut-probe-radio'
    document.body.appendChild(radio)
    radio.focus()
    const allowed = radio.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'ArrowRight', code: 'ArrowRight', bubbles: true, cancelable: true,
    }))
    radio.remove()
    return allowed
  })()`)
  check('单选框聚焦时方向键不被全局快进劫持', radioArrowAllowed)

  const rangeAndSwitch = await page.evaluate(`(() => {
    const range = document.createElement('input')
    range.type = 'range'
    document.body.appendChild(range)
    range.focus()
    const rangeAllowed = range.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'ArrowLeft', code: 'ArrowLeft', bubbles: true, cancelable: true,
    }))
    range.remove()

    const sw = document.createElement('div')
    sw.setAttribute('role', 'switch')
    sw.tabIndex = 0
    document.body.appendChild(sw)
    sw.focus()
    const switchSpaceAllowed = sw.dispatchEvent(new KeyboardEvent('keydown', {
      key: ' ', code: 'Space', bubbles: true, cancelable: true,
    }))
    sw.remove()

    const ro = document.createElement('input')
    ro.type = 'text'
    ro.readOnly = true
    document.body.appendChild(ro)
    ro.focus()
    const roAllowed = ro.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'd', code: 'KeyD', bubbles: true, cancelable: true,
    }))
    ro.remove()
    return { rangeAllowed, switchSpaceAllowed, roAllowed }
  })()`)
  check(
    '滑块方向键、ARIA 开关空格和只读输入框按键均不被全局快捷键吞掉',
    rangeAndSwitch.rangeAllowed && rangeAndSwitch.switchSpaceAllowed && rangeAndSwitch.roAllowed,
  )

  // OS 全屏状态下按 W 退回网页全屏（cinema 保持 true，osFullscreen 变 false）。
  await page.evaluate(`import('/src/app/appStore.ts').then((m) => { m.useAppStore.getState().setCinema(true); m.useAppStore.getState().setOsFullscreen(true) })`)
  await keyEvent('w', 'KeyW', 87)
  const stageAfterW = await page.evaluate(`import('/src/app/appStore.ts').then((m) => ({ cinema: m.useAppStore.getState().cinema, os: m.useAppStore.getState().osFullscreen }))`)
  check('系统全屏下按 W 切回网页全屏而非失效', stageAfterW.cinema === true && stageAfterW.os === false)
  await keyEvent('w', 'KeyW', 87)
  const stageExitW = await page.evaluate(`import('/src/app/appStore.ts').then((m) => ({ cinema: m.useAppStore.getState().cinema, os: m.useAppStore.getState().osFullscreen }))`)
  check('再按 W 退出网页全屏', stageExitW.cinema === false && stageExitW.os === false)

  // 冒烟共用一个 Chrome profile，弹幕开关和音量会留给后面跑的套件，收尾还原。
  await setDanmakuEnabled(enabledBefore)
  if (volumeBefore !== null) await setVolume(volumeBefore)
  const { checkMouseShortcuts } = await import('./mouse-shortcuts-smoke.mjs')
  await checkMouseShortcuts(page, wait, check, openSettings, openVideo)
}
