import assert from 'node:assert/strict'

function installTransport() {
  const callbacks = new Map()
  const unlisten = new Map()
  const timeline = []
  let id = 0
  window.watchFixture = { timeline, intercept: (command, args, next) => next() }
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} }
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: 'main' } },
    transformCallback(callback) {
      const handler = ++id
      callbacks.set(handler, callback)
      return handler
    },
    async invoke(command, args) {
      const { mockInvoke, mockSubscribe } = await import('/src/shared/lib/mock.ts')
      if (command === 'plugin:event|listen') {
        if (args.event === 'bilimusic://event') {
          unlisten.set(args.handler, mockSubscribe((payload) => callbacks.get(args.handler)?.({ payload })))
        }
        return args.handler
      }
      if (command === 'plugin:event|unlisten') {
        unlisten.get(args.eventId)?.()
        unlisten.delete(args.eventId)
        callbacks.delete(args.eventId)
        return
      }
      if (command.startsWith('plugin:window|')) return false
      timeline.push({ command, args })
      return window.watchFixture.intercept(command, args, () => mockInvoke(command, args))
    },
  }
}

function installShakaProbe() {
  const fixture = window.watchFixture
  fixture.loads = []
  window.shaka.Player = class extends EventTarget {
    constructor(video) {
      super()
      fixture.player = this
      this.video = video
      this.time = 0
      this.variants = [{ active: true, height: 1080, bandwidth: 2_400_000 }]
      Object.defineProperties(video, {
        readyState: { configurable: true, get: () => 2 },
        currentTime: { configurable: true, get: () => this.time, set: (time) => { this.time = time } },
      })
    }
    async load(url, startTime) {
      fixture.loads.push({ url, startTime, maxHeight: this.maxHeight })
      this.video.dispatchEvent(new Event('loadeddata'))
    }
    configure(options) { this.maxHeight = options.abr?.restrictions?.maxHeight ?? this.maxHeight }
    getVariantTracks() { return this.variants }
    selectVariantTrack(track) { this.variants = [{ ...track, active: true }] }
    destroy() { return Promise.resolve() }
    showFrame(at) {
      this.time = at
      this.video.dispatchEvent(new Event('seeked'))
    }
  }
}

export async function checkWatchInteractions(page, web, wait, check) {
  const find = (selector) => `document.querySelector(${JSON.stringify(selector)})`
  const button = (text, scope = 'body') => `[...document.querySelectorAll(${JSON.stringify(scope + ' button')})]
    .find(button => button.getClientRects().length && button.textContent.trim() === ${JSON.stringify(text)})`
  const run = (fn, ...args) => page.evaluate(`(${fn})(...${JSON.stringify(args)})`)
  const click = async (element) => {
    await wait(element)
    await page.evaluate(`(${element}).click()`)
  }
  const timeline = (command) => `watchFixture.timeline.filter(entry => entry.command === ${JSON.stringify(command)})`
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const scrollComments = () => page.evaluate(`document.getElementById('scroll-main').scrollTo(0, 100000)`)
  const locatePart = (no) => `[...document.querySelectorAll('[data-watch-rail] [data-watch-pages] ol button')]
    .find(button => button.firstElementChild.textContent.trim() === 'P${no}')`
  const route = (pageNo, atMs) => run(async (pageNo, atMs) => {
    const { useAppStore } = await import('/src/app/appStore.ts')
    const { CATALOG } = await import('/src/shared/lib/mockCatalog.ts')
    useAppStore.getState().navigate({ kind: 'watch', track: CATALOG[0], page: pageNo, atMs, startPaused: true })
  }, pageNo, atMs)

  await page.viewport(1320, 900)
  await page.cdp('Page.enable')
  const { result } = await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: `(${installTransport})()` })
  assert.ok(result?.identifier)
  try {
    await page.cdp('Page.navigate', { url: web + '?loggedIn=1&commentJumps=1&highlightMedia=/fixture.mpd' })
    await wait(`window.watchFixture && ${find('[data-home-recommend]')}`)
    await wait('window.shaka?.Player')
    await run(installShakaProbe)

    await run(() => {
      const fixture = window.watchFixture
      fixture.close = Promise.withResolvers()
      fixture.oldDanmaku = Promise.withResolvers()
      fixture.oldShots = Promise.withResolvers()
      fixture.oldSend = Promise.withResolvers()
      fixture.author = Promise.withResolvers()
      fixture.intercept = async (command, args, next) => {
        if (command === 'close_watch' && args.session === fixture.oldSession) {
          await fixture.close.promise
          const snapshot = await next()
          fixture.closeCompleted = true
          return snapshot
        }
        if (command === 'author_card') await fixture.author.promise
        if (command === 'watch_open' && args.page === 1 && fixture.switchPart) await fixture.switchPart.promise
        if (command === 'danmaku_colored' && args.cid === 2) return fixture.oldDanmaku.promise
        if (command === 'video_shots') {
          if (args.cid === 2) await fixture.oldShots.promise
          const shots = await next()
          return { ...shots, images: [`data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7#p${args.cid}`] }
        }
        if (command === 'danmaku_send' && args.cid === 2) await fixture.oldSend.promise
        return next()
      }
    })

    await route(1, 0)
    await wait('watchFixture.loads.length === 1')
    const charge = find('.watch-owner-rail button[title="去 B 站给 UP 主充电"]')
    await wait(charge)
    check('粉丝数待加载时充电和关注在同一行并从左侧排起', await page.evaluate(`(() => {
      const charge = ${charge}
      const follow = charge.nextElementSibling
      const row = charge.parentElement.parentElement.getBoundingClientRect()
      const first = charge.getBoundingClientRect()
      const second = follow.getBoundingClientRect()
      return row.width > 0 && first.top === second.top && Math.abs(first.left - row.left) <= 2
    })()`))
    await page.evaluate('watchFixture.author.resolve()')
    check('空书签的 Markdown 导出保留同一行的紧凑图标', await page.evaluate(`(() => {
      const save = ${find('[data-watch-rail] [data-bookmark-add]')}
      const exported = ${find('[data-watch-rail] [data-bookmark-export]')}
      const saveBox = save.getBoundingClientRect()
      const exportBox = exported.getBoundingClientRect()
      return exported.getAttribute('aria-label') === '导出 Markdown' && !!exported.querySelector('svg') &&
        Math.abs(exportBox.top + exportBox.height / 2 - saveBox.top - saveBox.height / 2) <= 2 &&
        exportBox.width > 0 && exportBox.width <= 38
    })()`))
    await page.evaluate(`watchFixture.oldSession = ${timeline('watch_open')}.at(-1).args.session`)
    await route(2, 27_000)
    await wait('watchFixture.loads.length === 2')
    check('同 BV 重挂载时两个页面使用不同会话标识', await page.evaluate(`(() => {
      const [first, second] = ${timeline('watch_open')}.slice(-2)
      return first.args.key === second.args.key && first.args.session && second.args.session &&
        first.args.session !== second.args.session
    })()`))
    await wait(`${timeline('close_watch')}.some(entry => entry.args.session === watchFixture.oldSession)`)
    await page.evaluate('watchFixture.close.resolve()')
    await wait('watchFixture.closeCompleted')
    check('旧页面迟到的关闭回执保留新 P 和暂停位置', await run(async () => {
      const { mockInvoke } = await import('/src/shared/lib/mock.ts')
      const current = await mockInvoke('player_state', {})
      return current.mode === 'watch' && current.page.no === 2 && current.phase === 'paused' && current.position_ms === 27000
    }))
    check('Shaka 从目标秒数加载，旧帧就绪时仍保留封面', await page.evaluate(
      `watchFixture.loads.at(-1).startTime === 27 && Boolean(${find('.watch-poster')})`,
    ))
    await page.evaluate('watchFixture.player.showFrame(27)')
    check('目标帧就绪后撤掉封面', await wait(`!${find('.watch-poster')}`))

    const dmInput = find('input[aria-label="发弹幕"]')
    await wait(dmInput)
    const enterDanmaku = (composing) => page.evaluate(`${dmInput}.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', isComposing: ${composing}, bubbles: true
    }))`)
    await run(() => {
      const input = document.querySelector('input[aria-label="发弹幕"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '旧 P 弹幕回执')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await enterDanmaku(true)
    await pause(100)
    check('输入法确认候选词未发送弹幕', await page.evaluate(`${timeline('danmaku_send')}.length === 0`))
    await enterDanmaku(false)
    await wait(`${timeline('danmaku_send')}.length === 1`)

    const hoverTimeline = () => run(() => {
      const slider = document.querySelector('[data-watch-player] [role="slider"][aria-label="播放进度"]')
      const box = slider.getBoundingClientRect()
      slider.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
      slider.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: box.left + box.width / 2 }))
    })
    await hoverTimeline()
    await wait(`${timeline('video_shots')}.some(entry => entry.args.cid === 2)`)

    await page.evaluate('watchFixture.switchPart = Promise.withResolvers()')
    await click(locatePart(1))
    check('切 P 等待期间旧播放器控件失效', await wait(
      `${find('[data-watch-player]')}?.closest('[inert]') && document.body.textContent.includes('正在切换到 P1')`,
    ))
    await page.evaluate('watchFixture.switchPart.resolve(); watchFixture.switchPart = null')
    await wait(`${locatePart(1)}?.getAttribute('aria-pressed') === 'true' && !${find('[data-watch-player]')}.closest('[inert]')`)
    await hoverTimeline()
    const previewSrc = `${find('[data-watch-seek-image] img')}?.src`
    await wait(`${previewSrc}?.endsWith('#p1')`)
    const list = find('.watch-dm-directory button')
    await click(list)
    const comments = find('[aria-label="按时间排列的弹幕"]')
    await wait(comments)
    await page.evaluate(`watchFixture.oldDanmaku.reject({ class: 'retryable', message: '旧 P 的弹幕取失败' });
      watchFixture.oldShots.resolve(); watchFixture.oldSend.resolve()`)
    await pause(200)
    check('旧 P 的预览、弹幕发送与拉取失败均未覆盖当前 P', await page.evaluate(
      `${previewSrc}?.endsWith('#p1') && ${comments}?.textContent.includes('爷青回') &&
        !${comments}?.textContent.includes('旧 P 弹幕回执')`,
    ))

    await run(async () => {
      const { useMouseShortcuts } = await import('/src/features/watch/watchMouseShortcuts.ts')
      useMouseShortcuts.getState().setAction('back', 'seekBack')
    })
    const side = () => page.evaluate(`window.dispatchEvent(new PointerEvent('pointerup', { button: 3, bubbles: true, cancelable: true }))`)
    const seekCount = `${timeline('player_seek')}.length`
    const beforeSeek = await page.evaluate(seekCount)
    await page.evaluate(`${dmInput}.focus()`)
    await side()
    await pause(100)
    check('焦点在弹幕输入框时鼠标侧键不会跳播', await page.evaluate(`${seekCount} === ${beforeSeek}`))
    await click(find('button[aria-label="视频笔记"]'))
    await wait(find('[role="dialog"]'))
    await page.evaluate('document.activeElement.blur()')
    await side()
    await pause(100)
    check('弹窗打开时鼠标侧键不会跳播', await page.evaluate(`${seekCount} === ${beforeSeek}`))
    await click(button('取消', '[role="dialog"]'))
    await page.evaluate('document.activeElement.blur()')
    await side()
    check('离开弹窗和输入框后鼠标侧键恢复控制', await wait(`${seekCount} === ${beforeSeek + 1}`))

    const commentsArea = find('#watch-comments')
    const replyInput = find('#watch-comments textarea[aria-label^="回复 @"]')
    await click(button('回复', '#watch-comments [data-comment-id="1"]'))
    await wait(replyInput)
    await run(() => {
      const input = document.querySelector('#watch-comments textarea[aria-label^="回复 @"]')
      window.watchFixture.commentInput = input
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(input, '待发评论草稿')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    for (const label of ['网页全屏', '全屏']) {
      await click(find(`button[aria-label="${label}"]`))
      await wait(`${commentsArea}.getClientRects().length === 0`)
      await click(find(`button[aria-label="退出${label}"]`))
      check(`${label}退出后回复对象与评论草稿仍在`, await wait(
        `${replyInput} === watchFixture.commentInput && ${replyInput}.value === '待发评论草稿' && ${replyInput}.getClientRects().length`,
      ))
    }

    await run(() => {
      const fixture = window.watchFixture
      fixture.paging = Promise.withResolvers()
      fixture.intercept = async (command, args, next) => {
        if (command !== 'watch_comments') return next()
        if (args.hot && args.cursor === null) return { ...await next(), next: 'next', has_more: true }
        if (!args.hot) return next()
        if (fixture.paging) return fixture.paging.promise
        throw { class: 'rate_limited', message: '翻页限流测试', retry_after_ms: 30_000 }
      }
    })
    await click(button('最新', '#watch-comments'))
    await click(button('最热', '#watch-comments'))
    await wait(`${find('[data-comment-id="1"]')}`)
    await scrollComments()
    await wait(`${timeline('watch_comments')}.some(entry => entry.args.cursor === 'next')`)
    await click(button('最新', '#watch-comments'))
    await wait(`${find('[data-comment-id="1"]')}`)
    await page.evaluate(`watchFixture.paging.reject({ class: 'retryable', message: '切排序前的旧失败' });
      watchFixture.paging = null`)
    await pause(100)
    check('切换排序后丢弃旧请求的失败回执', await page.evaluate(`!${commentsArea}.textContent.includes('切排序前的旧失败')`))

    await click(button('最热', '#watch-comments'))
    await wait(`${find('[data-comment-id="1"]')}`)
    await scrollComments()
    await wait(`${commentsArea}.textContent.includes('秒后自动重试')`)
    const pagesRequested = await page.evaluate(`${timeline('watch_comments')}.filter(entry => entry.args.cursor === 'next').length`)
    await scrollComments()
    await pause(700)
    check('评论翻页失败后保留冷却且没有自动重发', await page.evaluate(
      `${timeline('watch_comments')}.filter(entry => entry.args.cursor === 'next').length === ${pagesRequested} &&
        ${commentsArea}.textContent.includes('秒后自动重试')`,
    ))
    await click(button('立即重试', '#watch-comments'))
    check('冷却期间仍支持手动重试一次', await wait(
      `${timeline('watch_comments')}.filter(entry => entry.args.cursor === 'next').length === ${pagesRequested + 1}`,
    ))

    await run(async () => {
      const fixture = window.watchFixture
      fixture.listen = Promise.withResolvers()
      fixture.intercept = async (command, args, next) => {
        const result = await next()
        if (command === 'set_mode') await fixture.listen.promise
        return result
      }
      const { state, emit, snapshot } = await import('/src/shared/lib/mockEngine.ts')
      state.phase = 'ended'
      state.position = state.duration
      emit({ type: 'state', snapshot: snapshot() })
    })
    await click(find('.watch-listen-button'))
    await wait(`${timeline('set_mode')}.length === 1 && ${find('.watch-listen-button')}?.disabled`)
    await click(find('.watch-listen-button'))
    check('播完后听视频从零开始并且等待时不能重复点击', await page.evaluate(
      `${timeline('set_mode')}.length === 1 && ${timeline('set_mode')}[0].args.at_ms === 0`,
    ))
    check('观看页处于听模式时歌词面板仍不挂载', await page.evaluate(
      `!${find('[aria-label="播放右栏"]')} && ${timeline('lyrics_get')}.length === 0`,
    ))
    await run(async () => {
      const { useAppStore } = await import('/src/app/appStore.ts')
      useAppStore.getState().navigate({ kind: 'history' })
    })
    await wait(`!${find('.watch-listen-button')}`)
    await page.evaluate('watchFixture.listen.resolve()')
    await pause(150)
    check('听视频回执到达时用户已切页，停留在用户选的页面', await run(async () => {
      const { useAppStore } = await import('/src/app/appStore.ts')
      return useAppStore.getState().view.kind === 'history'
    }))

    const lyricsButton = find('button[aria-label="歌词栏"]')
    await wait(lyricsButton)
    check('歌词栏收起时没有歌词请求', await page.evaluate(`${timeline('lyrics_get')}.length === 0`))
    await click(lyricsButton)
    await wait(`${timeline('lyrics_get')}.length > 0 && ${find('.rail-slot')}?.dataset.open === 'true'`)
    await click(find('button[aria-label="收起右栏"]'))
    await wait(`${find('.rail-slot')}?.dataset.open === 'false'`)
    const railRequests = await page.evaluate(`${timeline('lyrics_get')}.length`)
    await run(async () => {
      const { usePlayerStore } = await import('/src/features/player/playerStore.ts')
      const { CATALOG } = await import('/src/shared/lib/mockCatalog.ts')
      const player = usePlayerStore.getState()
      await player.applySnapshot({ ...player.snapshot, track: CATALOG[1] })
    })
    await pause(150)
    check('收起歌词栏后换曲没有新的歌词请求', await page.evaluate(
      `${timeline('lyrics_get')}.length === ${railRequests} && !${find('[aria-label="播放右栏"]')}`,
    ))

    await route(1, 19_000)
    await wait('watchFixture.loads.at(-1)?.startTime === 19')
    const loaded = await page.evaluate('watchFixture.loads.length')
    await run(() => {
      const player = window.watchFixture.player
      player.variants = [{ active: true, height: 720, bandwidth: 1_200_000 }]
      player.dispatchEvent(new Event('adaptation'))
      player.variants = []
      player.dispatchEvent(new CustomEvent('error', { detail: { code: 1002 } }))
    })
    await wait(`document.body.textContent.includes('连不上 B 站的视频服务器')`)
    check('自适应已降到最低档时，播放错误不会重复降到同一档', await page.evaluate(
      `watchFixture.loads.length === ${loaded}`,
    ))

    for (const [code, message] of [[1006, '视频请求处理失败（1006）'], [4032, '编码本机不支持']]) {
      await run((code) => {
        window.shaka.Player.prototype.load = async () => { throw { code } }
      }, code)
      await route(1, code)
      check(`Shaka ${code} 使用正确的错误提示`, await wait(`document.body.textContent.includes(${JSON.stringify(message)})`))
    }
  } catch (error) {
    console.log(await page.evaluate(`({ url: location.href, loads: window.watchFixture?.loads, recent: window.watchFixture?.timeline.slice(-15),
      page: document.querySelector('main h1')?.textContent, body: document.querySelector('main')?.textContent.slice(0, 450) })`))
    console.log(page.errors.slice(-10))
    throw error
  } finally {
    await page.cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: result.identifier })
  }
}
