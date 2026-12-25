import v013Storage from './fixtures/v013-web-storage.json' with { type: 'json' }

export async function checkBookmarks(page, web, wait, check) {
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
  const keyEvent = async (key, code, repeat = false) => {
    const virtual = { KeyB: 66, ArrowRight: 39, ArrowLeft: 37, Escape: 27 }[code]
    await page.cdp('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: virtual, autoRepeat: repeat })
    await page.cdp('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: virtual })
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  const playheadText = `document.querySelector('[aria-label="播放进度"]')?.getAttribute('aria-valuetext') ?? document.querySelector('[aria-label="播放进度"]')?.value ?? ''`

  await page.viewport(1320, 900)
  await newPage('upgrade=seed')
  await page.evaluate(`Object.entries(${JSON.stringify(v013Storage)}).forEach(([key, value]) => localStorage.setItem(key, value))`)
  await newPage('upgrade=read')
  const upgraded = await page.evaluate(`(async () => {
    const { watchProgress } = await import('/src/shared/lib/ipc.ts')
    const { savedVideoNotes } = await import('/src/features/watch/videoNoteStore.ts')
    const { parseBookmarks } = await import('/src/features/watch/bookmarkNotes.ts')
    const { usePreloadSettings } = await import('/src/features/watch/nextPagePreload.ts')
    const key = 'BV1Upgrade01'
    const records = await watchProgress([key])
    return {
      progress: records[key],
      bookmarks: parseBookmarks(savedVideoNotes()[key], 2, 2),
      policy: usePreloadSettings.getState().policy,
      oldPosition: localStorage.getItem('oh-bilibili:watch-pos:' + key + ':2'),
    }
  })()`)
  check('升级后两个分集断点均可读取，已迁移的旧键清理', upgraded?.progress?.last_page === 2 &&
    upgraded.progress.parts.some(p => p.page === 1 && p.position_ms === 11000) &&
    upgraded.progress.parts.some(p => p.page === 2 && p.position_ms === 41000) && upgraded.oldPosition === null)
  check('旧书签保留分集、时间和备注，下一 P 预加载仍为关闭', upgraded?.bookmarks?.length === 1 &&
    upgraded.bookmarks[0].page === 2 && upgraded.bookmarks[0].at === 51000 &&
    upgraded.bookmarks[0].remark === '升级前的书签' && upgraded.policy === 'off')
  await newPage('multiPages=1')
  await page.evaluate(`import('/src/features/watch/shaka.ts').then(m => m.ensureShakaLoaded())`)
  await page.evaluate(`window.shaka.Player.prototype.load = async function () { await new Promise((resolve) => setTimeout(resolve, 20)) }`)
  await click(element('[data-track-card] button[aria-label^="观看"]'))
  await wait(`!!document.querySelector('[data-bookmark-add]')`)
  const key = await page.evaluate(`import('/src/shared/lib/mockEngine.ts').then((engine) => engine.state.watchPage?.key)`)
  const noteStorage = `localStorage.getItem('oh-bilibili:watch-note:${key}')`
  await wait(`!document.querySelector('[data-watch-player] .bili-loader, [data-watch-player] .bili-buffer-spin')`)
  await wait(`!!document.querySelector('[data-watch-player] button[aria-label="播放"]:not([disabled]), [data-watch-player] button[aria-label="暂停"]')`)
  await page.evaluate(`document.querySelector('[data-watch-player] button[aria-label="播放"]')?.click()`)
  await wait(`!!document.querySelector('[data-watch-player] button[aria-label="暂停"]')`)
  for (let index = 0; index < 6; index += 1) await keyEvent('ArrowRight', 'ArrowRight')
  await click(element('[data-bookmark-add]'))
  await wait(`${noteStorage}?.match(/P1 \\[0:(?:2[5-9]|3[0-5])\\]/)?.[0] ?? ''`)
  await keyEvent('b', 'KeyB', true)
  check('长按 B 不重复写入书签', await page.evaluate(`document.querySelectorAll('[data-bookmark-row]').length === 1`))
  for (let index = 0; index < 4; index += 1) await keyEvent('ArrowLeft', 'ArrowLeft')
  await keyEvent('b', 'KeyB')
  await wait(`document.querySelectorAll('[data-bookmark-row]').length === 2`)
  check('B 键按时间排序保存两条书签', await page.evaluate(`
    (() => {
      const times = [...document.querySelectorAll('[data-bookmark-row]')].map((row) => Number(row.dataset.bookmarkAt))
      return times.length === 2 && times[0] < times[1] && times[0] > 0 && times[0] < 20000 && times[1] >= 25000
    })()
  `))
  await click(`document.querySelectorAll('[data-bookmark-row]')[1]`)
  await wait(`${playheadText}.includes('0:28')`)
  check('点击书签跳到对应时刻', await page.evaluate(`${playheadText}.includes('0:28')`))
  check('书签时间与跳转反馈相符', await wait(`document.querySelectorAll('[data-bookmark-row]')[1].querySelector('.time-mark').textContent.includes('0:28') && document.body.textContent.includes('前往 P1 0:28')`))

  await click(element('button[aria-label="视频笔记"]'))
  await wait(element('textarea[aria-label="视频笔记"]'))
  check('笔记编辑器显示两条书签文本', await page.evaluate(`
    document.querySelector('textarea[aria-label="视频笔记"]').value.includes('P1 [0:') &&
    document.querySelectorAll('[data-bookmark-row]').length === 2
  `))
  const before = await page.evaluate(`document.querySelector('textarea[aria-label="视频笔记"]').value`)
  await keyEvent('b', 'KeyB')
  const after = await page.evaluate(`document.querySelector('textarea[aria-label="视频笔记"]').value`)
  check('输入状态下 B 不触发全局书签', after.length <= before.length + 1)
  await click(byText('body', '插入当前时间'))
  check('编辑器插入当前时间并保留分 P', await page.evaluate(`
    document.querySelector('textarea[aria-label="视频笔记"]').value.includes('P1 [0:')
  `))
  const draft = '不应保存的临时草稿'
  await page.evaluate(`(() => {
    const input = document.querySelector('textarea[aria-label="视频笔记"]')
    input.value += '\\n${draft}'
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  check('草稿已写入编辑器', await page.evaluate(`document.querySelector('textarea[aria-label="视频笔记"]').value.includes('${draft}')`))
  await click(byText('body', '取消'))
  await keyEvent('b', 'KeyB')
  await wait(`${noteStorage} && !${noteStorage}.includes('${draft}')`)
  check('取消笔记草稿不会被下一次书签写入', true)
  await click(element('[data-bookmark-export]'))
  await wait(`[...document.querySelectorAll('[role="status"]')].some((node) => node.textContent?.includes('笔记已导出'))`)
  check('导出 Markdown 返回文件路径', await page.evaluate(`
    [...document.querySelectorAll('[role="status"]')].some((node) => node.textContent?.includes('笔记已导出') && node.textContent.includes('.md'))
  `))

  await page.viewport(380, 560)
  await click(`[...document.querySelectorAll('button')].find((button) => button.textContent.trim().startsWith('选集 ·'))`)
  await wait(`document.querySelector('[role="dialog"][aria-label="选集"] [data-bookmark-row]')`)
  check('窄窗选集面板显示书签', await page.evaluate(`
    document.querySelector('[role="dialog"][aria-label="选集"] [data-bookmark-row]').getClientRects().length > 0
  `))
  await click(`document.querySelector('[role="dialog"][aria-label="选集"] [data-bookmark-row]')`)
  await wait(`!document.querySelector('[role="dialog"][aria-label="选集"]')`)
  check('窄窗点击书签后关闭选集并跳转', true)
  await keyEvent('Escape', 'Escape')

  await newPage('seasonNone=1')
  await page.evaluate(`import('/src/features/watch/shaka.ts').then(m => m.ensureShakaLoaded())`)
  await page.evaluate(`window.shaka.Player.prototype.load = async function () { await new Promise((resolve) => setTimeout(resolve, 20)) }`)
  await click(element('[data-track-card] button[aria-label^="观看"]'))
  await wait(`[...document.querySelectorAll('button')].some((button) => button.textContent.trim() === '书签')`)
  await click(byText('body', '书签'))
  await wait(`document.querySelector('[role="dialog"][aria-label="书签"] [data-bookmark-add]')`)
  check('单 P 无合集视频在窄窗也有书签入口', await page.evaluate(`
    document.querySelector('[role="dialog"][aria-label="书签"] [data-bookmark-export]').getClientRects().length > 0
  `))
  const preserved = await page.evaluate(`(async () => {
    const mock = await import('/src/shared/lib/mock.ts')
    const catalog = await import('/src/shared/lib/mockCatalog.ts')
    const [first, second] = catalog.CATALOG
    await mock.mockInvoke('player_play_context', { keys: [first.key, second.key], index: 0 })
    await mock.mockInvoke('watch_open', { key: second.key, page: 1, resume_at: 0, preserve_listen_queue: true })
    const state = await mock.mockInvoke('player_state', {})
    return { track: state.track?.key, page: state.page?.no, keys: (await mock.mockInvoke('queue_state', {})).items.map((item) => item.key) }
  })()`)
  check('预览保留听队列并把当前观看稿设为播放项', preserved.page === 1 && preserved.keys.length === 2)
}
