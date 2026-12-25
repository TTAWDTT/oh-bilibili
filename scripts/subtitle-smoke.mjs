export async function checkSubtitles(page, web, wait, check) {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const element = (selector) => `document.querySelector(${JSON.stringify(selector)})`
  const click = async (expression) => {
    await wait(expression)
    await page.evaluate(`(${expression}).click()`)
  }
  const byText = (text) => `[...document.querySelectorAll('button')]
    .find((button) => button.getClientRects().length && button.textContent.trim() === ${JSON.stringify(text)})`
  /** 导出项会带「（匹配 N 条）」后缀，按前缀找。 */
  const byTextPrefix = (text) => `[...document.querySelectorAll('button')]
    .find((button) => button.getClientRects().length && button.textContent.trim().startsWith(${JSON.stringify(text)}))`
  const keyEvent = async (params) => {
    await page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', ...params })
    await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...params })
    await sleep(50)
  }
  const escape = () => keyEvent({ key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  const openSearch = () => keyEvent({ key: 'f', code: 'KeyF', windowsVirtualKeyCode: 70, modifiers: 4 })
  const dialog = `document.querySelector('[role="dialog"][aria-label="搜索字幕"]')`
  const searchInput = `${dialog}.querySelector('input[placeholder="搜台词"]')`
  const rows = `[...document.querySelectorAll('[data-subtitle-row]')]`
  const count = `document.querySelector('[data-subtitle-count]').textContent`
  const subtitleButton = element('[data-watch-player] button[aria-label="字幕"]')
  const playerReady = `!!document.querySelector('[data-watch-player] button[aria-label="播放"]:not([disabled]), [data-watch-player] button[aria-label="暂停"]')`
  const lastSeek = `window.__ohBilibiliWatch.state().lastSeek`
  const saved = `import('/src/shared/lib/mock.ts').then((mock) => mock.savedSubtitles)`
  const savedCount = () => page.evaluate(`${saved}.then((list) => list.length)`)
  const openVideo = async (query) => {
    await page.evaluate(`location.href = ${JSON.stringify(`${web}?${query}`)}`)
    await wait(`location.search === ${JSON.stringify(`?${query}`)} && document.querySelector('[data-home-recommend]')`)
    await page.evaluate(`import('/src/features/watch/shaka.ts').then(m => m.ensureShakaLoaded())`)
    await page.evaluate(`window.shaka.Player.prototype.load = async function () { await new Promise((resolve) => setTimeout(resolve, 20)) }`)
    await click(element('[data-track-card] button[aria-label^="观看"]'))
    await wait(playerReady)
  }
  /** 从字幕菜单点一项导出，等 mock 记下来，返回这次写出的文件。 */
  const exportFromMenu = async (label) => {
    await click(subtitleButton)
    const before = await savedCount()
    await click(byTextPrefix(label))
    const deadline = Date.now() + 8000
    while (Date.now() < deadline && (await savedCount()) === before) await sleep(50)
    return page.evaluate(`${saved}.then((list) => list.at(-1))`)
  }

  await page.viewport(1320, 900)
  const startErrors = page.runtimeErrors.length
  try {
  await openVideo('seasonNone=1')
  await wait(subtitleButton)
  const video = await page.evaluate(`import('/src/shared/lib/mockEngine.ts').then(async (engine) => {
    const { findTrack } = await import('/src/shared/lib/mockCatalog.ts')
    const key = engine.state.watchPage?.key
    return { key, title: findTrack(key).title }
  })`)
  const stem = `${video.title} [${video.key}]`

  await click(subtitleButton)
  await wait(byText('搜索字幕'))
  const menuItems = await page.evaluate(`
    [...document.querySelectorAll('button')].filter((button) => button.getClientRects().length).map((button) => button.textContent.trim())
  `)
  check(
    '字幕菜单出现搜索、导出 SRT、导出文本三项',
    ['搜索字幕', '导出 SRT', '导出文本'].every((text) => menuItems.includes(text)),
  )
  await escape()
  await wait(`!${byText('搜索字幕')}`)

  const fullSrt = await exportFromMenu('导出 SRT')
  check(
    '导出 SRT 写出全部台词',
    fullSrt?.name === stem &&
      fullSrt.extension === 'srt' &&
      fullSrt.content ===
        '1\r\n00:00:00,000 --> 00:00:02,400\r\n预览字幕第一句\r\n\r\n2\r\n00:00:02,600 --> 00:00:05,200\r\n预览字幕第二句\r\n',
  )
  check('导出后提示落盘路径', await page.evaluate(`
    [...document.querySelectorAll('[role="status"]')].some((node) => node.textContent.includes('字幕已导出') && node.textContent.includes('.srt'))
  `))
  const fullTxt = await exportFromMenu('导出文本')
  check(
    '导出文本每行 [mm:ss] 台词',
    fullTxt?.extension === 'txt' && fullTxt.content === '[00:00] 预览字幕第一句\n[00:02] 预览字幕第二句',
  )

  await keyEvent({ key: '/', code: 'Slash', windowsVirtualKeyCode: 191 })
  await wait(`!!${dialog}`)
  await sleep(100)
  check('/ 打开搜索面板并聚焦输入框', await page.evaluate(`document.activeElement === ${searchInput}`))
  await wait(`${rows}.length === 2`)
  check('没有搜索词时列出全部台词', await page.evaluate(`${rows}.length === 2 && ${count}.includes('2')`))
  check(
    '正在播的台词行高亮',
    await page.evaluate(`${rows}[0].getAttribute('aria-current') === 'true' && ${rows}[1].getAttribute('aria-current') !== 'true'`),
  )
  const danmakuSetting = `import('/src/features/player/danmakuSettings.ts').then((module) => module.useDanmakuSettings.getState().enabled)`
  const danmakuBefore = await page.evaluate(danmakuSetting)
  await keyEvent({ key: 'd', code: 'KeyD', windowsVirtualKeyCode: 68 })
  check('搜索面板开着时全局快捷键不抢键', (await page.evaluate(danmakuSetting)) === danmakuBefore)

  await page.cdp('Input.insertText', { text: '第二句' })
  await wait(`${rows}.length === 1`)
  check(
    '输入关键词即时过滤并高亮命中',
    await page.evaluate(`
      document.querySelector('[data-subtitle-row] mark')?.textContent === '第二句' && ${count}.includes('1')
    `),
  )
  await click(`${rows}[0]`)
  await wait(`${lastSeek} === 2600`)
  check(
    '点击结果跳到该句，面板不关',
    await page.evaluate(`!!${dialog} && ${rows}[0].getAttribute('aria-current') === 'true'`),
  )
  await escape()
  await wait(`!${dialog}`)
  check('Esc 关闭搜索面板', true)

  check('Esc 关闭后焦点回到字幕按钮', await page.evaluate(`document.activeElement === ${subtitleButton}`))

  await click(subtitleButton)
  await wait(byTextPrefix('导出 SRT'))
  check(
    '有搜索词时导出项标出匹配数',
    await page.evaluate(`[...document.querySelectorAll('button')].some((button) => button.textContent.trim() === '导出 SRT（匹配 1 条）')`),
  )
  await escape()
  await wait(`!${byTextPrefix('导出 SRT')}`)

  const filteredSrt = await exportFromMenu('导出 SRT')
  check(
    '有搜索词时 SRT 只含匹配行',
    filteredSrt?.content === '1\r\n00:00:02,600 --> 00:00:05,200\r\n预览字幕第二句\r\n',
  )
  const filteredTxt = await exportFromMenu('导出文本')
  check('有搜索词时文本只含匹配行', filteredTxt?.content === '[00:02] 预览字幕第二句')

  // 焦点在输入框里时，⌘F 留给系统查找。
  await page.evaluate(`document.querySelector('input[aria-label="顶栏搜索"]')?.focus()`)
  await openSearch()
  check('输入框里 ⌘F 不打开字幕搜索', await page.evaluate(`!${dialog}`))
  await page.evaluate(`document.activeElement?.blur()`)

  await openSearch()
  await wait(`!!${dialog}`)
  check('⌘F 打开搜索面板并保留搜索词', await page.evaluate(`${searchInput}.value === '第二句' && ${rows}.length === 1`))
  await escape()

  await click(subtitleButton)
  check('单语轨不显示双语导出', await page.evaluate(`!document.querySelector('[data-watch-menu] details')`))
  await escape()
  await openVideo('seasonNone=1&bilingualSubtitles=1')
  await wait(subtitleButton)
  await keyEvent({ key: '/', code: 'Slash', windowsVirtualKeyCode: 191 })
  await wait(`${rows}.length === 2`)
  await page.cdp('Input.insertText', { text: '第二句' })
  await wait(`${rows}.length === 1`)
  await escape()
  await click(subtitleButton)
  await click(element('[data-watch-menu] summary'))
  await click(byText('中文（中国） + 英语'))
  for (let attempts = 0; (await savedCount()) === 0 && attempts < 100; attempts++) await sleep(50)
  const bilingual = await page.evaluate(`${saved}.then((list) => list.at(-1))`)
  check('双语导出保留语言、P号和搜索命中对应的两行台词',
    bilingual.name.includes('P1 zh-CN+en-US') && bilingual.extension === 'srt' &&
    bilingual.content === '1\r\n00:00:02,600 --> 00:00:05,200\r\n预览字幕第二句\r\nSecond line\r\n')
  await click(subtitleButton)
  await click(byText('英语'))
  await click(subtitleButton)
  await click(element('[data-watch-menu] summary'))
  check('选英语字幕后导出顺序反过来', await page.evaluate(`!!${byText('英语 + 中文（中国）')}`))
  await escape()

  // 切回同一多语视频，验证字幕偏好（英语）已持久化并在重新打开时恢复。
  await openVideo('seasonNone=1&bilingualSubtitles=1')
  await wait(subtitleButton)
  await wait(`document.querySelector('[data-watch-player] button[aria-label="字幕"]')?.className.includes('text-[var(--accent)]')`)
  await click(subtitleButton)
  await wait(element('[data-watch-menu] summary'))
  await click(element('[data-watch-menu] summary'))
  check('重新打开视频时保持上次选中的英语字幕', await page.evaluate(`!!${byText('英语 + 中文（中国）')}`))
  await escape()

  // 搜不存在的词后点导出：应提示没有可导出的字幕，不写出空文件。
  await keyEvent({ key: '/', code: 'Slash', windowsVirtualKeyCode: 191 })
  await wait(`!!${dialog}`)
  await page.evaluate(`(() => {
    const input = ${searchInput}
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '不存在的台词关键字')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await wait(`${rows}.length === 0`)
  await escape()
  const beforeEmptyExport = await savedCount()
  await click(subtitleButton)
  await click(byTextPrefix('导出 SRT'))
  await wait(`[...document.querySelectorAll('[role="status"]')].some((node) => node.textContent.includes('当前没有可导出的字幕'))`)
  check('空匹配结果不写出空白字幕文件', (await savedCount()) === beforeEmptyExport)

  await page.evaluate(`localStorage.removeItem('oh-bilibili:subtitle-pref')`)

  await openVideo('seasonNone=1&noSubtitles=1')
  // 字幕按钮要等 watch_meta 回来才决定出不出现，章节列表来自同一次响应，拿它当「已经回来」的信号。
  await wait(`[...document.querySelectorAll('button')].some((button) => button.textContent.includes('开场'))`)
  check('没有字幕轨时不出字幕按钮', await page.evaluate(`!${subtitleButton}`))
  await openSearch()
  await wait(`${dialog}?.textContent.includes('这条视频没有字幕')`)
  check(
    '没有字幕轨时搜索面板提示这条视频没有字幕',
    await page.evaluate(`${dialog}.textContent.includes('这条视频没有字幕') && ${rows}.length === 0`),
  )
  await escape()
  const errors = page.runtimeErrors.slice(startErrors)
  check('字幕搜索与导出没有控制台错误', errors.length === 0)
  for (const error of errors) console.log(error)
  } finally {
    await page.evaluate(`localStorage.removeItem('oh-bilibili:subtitle-pref')`).catch(() => {})
  }
}
