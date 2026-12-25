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
  const press = async (key, code, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) await page.keyEvent({ type, key, code, windowsVirtualKeyCode })
  }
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
    await page.evaluate(`import('/src/features/watch/shaka.ts').then(m => m.ensureShakaLoaded())`)
    await run(installShakaProbe)
    const slider = find('[data-watch-player] [role="slider"][aria-label="播放进度"]')
    const seekCount = `${timeline('player_seek')}.length`
    const list = find('[data-watch-rail] .watch-dm-directory button')
    const comments = find('[data-watch-rail] [aria-label="按时间排列的弹幕"]')

    await run(() => {
      const fixture = window.watchFixture
      fixture.close = Promise.withResolvers()
      fixture.initialDanmaku = Promise.withResolvers()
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
        if (command === 'watch_open' && fixture.switchPart && args.page === fixture.switchPart.page) await fixture.switchPart.promise
        if (command === 'danmaku_colored' && args.cid === 2) return fixture.oldDanmaku.promise
        if (command === 'danmaku_colored' && args.cid === 1) {
          if (fixture.initialDanmaku) {
            fixture.initialDanmakuStarted = true
            await fixture.initialDanmaku.promise
            return [{ secs: 1, text: '已切走的 P1 弹幕', color: 0xffffff, mode: 1 }]
          }
          if (fixture.currentDanmaku) {
            fixture.currentDanmakuStarted = true
            await fixture.currentDanmaku.promise
            const sent = fixture.timeline
              .filter(entry => entry.command === 'danmaku_send' && entry.args.cid === 1)
              .map(({ args: item }) => ({ secs: item.progress_ms / 1000, text: item.text, color: item.color, mode: item.mode }))
            const fillerSecs = Math.max(0, (sent[0]?.secs ?? 1) - 0.1)
            const fillers = Array.from({ length: 14 }, (_, idx) => ({
              secs: fillerSecs,
              text: `占轨弹幕${idx + 1}`,
              color: 0xffffff,
              mode: 1,
            }))
            const merged = [...await next(), ...fillers, ...sent]
            fixture.expectedDanmakuCount = merged.length
            return merged
          }
        }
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
    await wait('watchFixture.loads.length === 1 && watchFixture.initialDanmakuStarted')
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
    await page.evaluate('watchFixture.initialDanmaku.resolve(); watchFixture.initialDanmaku = null')
    await pause(100)
    check('旧 P 的弹幕列表成功回执不会出现在当前 P', await page.evaluate(`!${list}`))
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
    await page.evaluate(`${slider}.focus()`)
    await press('ArrowLeft', 'ArrowLeft', 37)
    await wait(`${timeline('player_seek')}.at(-1)?.args.position_ms === 26000`)
    await page.evaluate('watchFixture.player.showFrame(27)')
    check('回退后旧目标帧仍不会撤掉封面', await page.evaluate(`Boolean(${find('.watch-poster')})`))
    await page.evaluate('watchFixture.player.showFrame(26)')
    check('暂停续播回退到 26 秒后，新帧就绪即撤掉封面', await wait(`!${find('.watch-poster')}`))

    const dmInput = find('input[aria-label="发弹幕"]')
    await wait(dmInput)
    const enterDanmaku = (composing) => page.evaluate(`${dmInput}.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', isComposing: ${composing}, bubbles: true
    }))`)
    const fillDanmaku = (text) => run((text) => {
      const input = document.querySelector('input[aria-label="发弹幕"]')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, text)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }, text)
    await fillDanmaku('旧 P 弹幕回执')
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

    await page.evaluate(`watchFixture.switchPart = { page: 1, ...Promise.withResolvers() };
      watchFixture.currentDanmaku = Promise.withResolvers()`)
    await click(locatePart(1))
    check('切 P 等待期间旧播放器控件失效', await wait(
      `${find('[data-watch-player]')}?.closest('[inert]') && document.body.textContent.includes('正在切换到 P1')`,
    ))
    await page.evaluate('watchFixture.switchPart.resolve(); watchFixture.switchPart = null')
    await wait(`${locatePart(1)}?.getAttribute('aria-pressed') === 'true' && !${find('[data-watch-player]')}.closest('[inert]')`)
    await hoverTimeline()
    const previewSrc = `${find('[data-watch-seek-image] img')}?.src`
    await wait(`${previewSrc}?.endsWith('#p1')`)
    await wait('watchFixture.currentDanmakuStarted')
    await fillDanmaku('本 P 弹幕回显')
    await enterDanmaku(false)
    await wait(`${timeline('danmaku_send')}.length === 2 && !${dmInput}.value`)
    await fillDanmaku('本 P 弹幕回显')
    await enterDanmaku(false)
    await wait(`${timeline('danmaku_send')}.length === 3 && !${dmInput}.value`)
    await click(list)
    check('本 P 的列表请求挂起时已显示两次发送回显', await wait(
      `${comments}?.querySelectorAll('[title="本 P 弹幕回显"]').length === 2`,
    ))
    await page.evaluate('watchFixture.currentDanmaku.resolve(); watchFixture.currentDanmaku = null')
    await wait(`${list}?.textContent.includes(watchFixture.expectedDanmakuCount + ' 条')`)
    await page.evaluate(`(() => { const scroller = ${comments}.firstElementChild; scroller.scrollTop = 360; scroller.dispatchEvent(new Event('scroll')) })()`)
    check('本 P 的列表到达后满轨画面与列表同时保留两条自发弹幕', await wait(
      `${comments}?.textContent.includes('爷青回') && ${comments}?.querySelectorAll('[title="本 P 弹幕回显"]').length === 2 &&
        [...document.querySelectorAll('.video-danmaku span')].filter(el => el.textContent === '本 P 弹幕回显').length === 2`,
    ))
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
    const railSlot = find('.rail-slot')
    const railContent = find('[aria-label="播放右栏"]')
    await wait(`${timeline('lyrics_get')}.length > 0 && ${railSlot}.getBoundingClientRect().width === 320`)
    await wait(`!${railContent}?.textContent.includes('正在取歌词')`)
    await run(async () => {
      const { usePlayerStore } = await import('/src/features/player/playerStore.ts')
      const player = usePlayerStore.getState()
      await player.applySnapshot({ ...player.snapshot, phase: 'playing', position_ms: 1000 })
      window.__lyricsOpenRaf = 0
      window.__lyricsClosedRaf = 0
      window.__origRaf = window.requestAnimationFrame
      window.requestAnimationFrame = (cb) => {
        const stack = new Error().stack ?? ''
        if (stack.includes('LyricsView') || stack.includes('useSmoothIndex')) {
          if (document.querySelector('.rail-slot')?.dataset.open === 'false') window.__lyricsClosedRaf += 1
          else window.__lyricsOpenRaf += 1
        }
        return window.__origRaf(cb)
      }
    })
    await wait('window.__lyricsOpenRaf > 0')
    const readRailRequests = `(${timeline('lyrics_get')}.length + ${timeline('related')}.length)`
    const railRequests = await page.evaluate(readRailRequests)
    await click(find('button[aria-label="收起右栏"]'))
    check('关闭歌词栏时立即禁止交互，收起动画中仍保留内容', await wait(
      `${railSlot}.dataset.open === 'false' && ${railSlot}.inert && ${railSlot}.getBoundingClientRect().width > 0 && ${railContent}`,
    ))
    await click(lyricsButton)
    await wait(`${railSlot}.dataset.open === 'true' && ${railSlot}.getBoundingClientRect().width === 320`)
    await pause(80)
    check('收起动画中途重新打开同一首歌时保留歌词且不重发请求', await page.evaluate(
      `${readRailRequests} === ${railRequests} && !${railContent}?.textContent.includes('正在取歌词')`,
    ))
    const changeTrack = (index) => run(async (index) => {
      const { usePlayerStore } = await import('/src/features/player/playerStore.ts')
      const { CATALOG } = await import('/src/shared/lib/mockCatalog.ts')
      const player = usePlayerStore.getState()
      await player.applySnapshot({ ...player.snapshot, track: CATALOG[index] })
    }, index)
    await run(async () => {
      const fixture = window.watchFixture
      const { CATALOG } = await import('/src/shared/lib/mockCatalog.ts')
      const targetKey = CATALOG[1].key
      fixture.pendingTrackB = Promise.withResolvers()
      const prev = fixture.intercept
      fixture.intercept = async (command, args, next) => {
        if ((command === 'lyrics_get' || command === 'related') && args.key === targetKey && fixture.pendingTrackB) {
          await fixture.pendingTrackB.promise
        }
        return prev(command, args, next)
      }
    })
    await changeTrack(1)
    await wait(`${railContent}?.textContent.includes('正在取歌词') && ${railContent}?.textContent.includes('正在取相关推荐')`)
    await changeTrack(0)
    await page.evaluate('watchFixture.pendingTrackB.resolve(); watchFixture.pendingTrackB = null')
    check('切歌未回包即切回原曲时歌词与相关推荐正常恢复', await wait(
      `!${railContent}?.textContent.includes('正在取歌词') && !${railContent}?.textContent.includes('正在取相关推荐') && ${railContent}?.textContent.includes('相关推荐')`,
    ))
    const railRequestsBeforeClose = await page.evaluate(readRailRequests)
    await click(find('button[aria-label="收起右栏"]'))
    await wait(`${railSlot}.dataset.open === 'false' && ${railSlot}.inert && ${railSlot}.getBoundingClientRect().width > 0 && ${railContent}`)
    await changeTrack(1)
    await wait(`!${railContent} && ${railSlot}.getBoundingClientRect().width === 0`)
    await pause(120)
    const lyricsRafAfterClose = await page.evaluate('(() => { const n = window.__lyricsClosedRaf; window.requestAnimationFrame = window.__origRaf; return n })()')
    check('歌词栏收起动画期间不再逐帧跟随播放', lyricsRafAfterClose === 0)
    check('收起动画内换曲没有新的歌词或推荐请求', await page.evaluate(`${readRailRequests} === ${railRequestsBeforeClose}`))
    await changeTrack(2)
    await pause(100)
    check('歌词栏收起后换曲没有新的歌词或推荐请求', await page.evaluate(`${readRailRequests} === ${railRequestsBeforeClose}`))
    await page.emulateMedia([{ name: 'prefers-reduced-motion', value: 'reduce' }])
    await click(lyricsButton)
    await wait(railContent)
    await click(find('button[aria-label="收起右栏"]'))
    check('开启减少动态效果时歌词栏直接收起', await wait(
      `!${railContent} && ${railSlot}.getBoundingClientRect().width === 0 && getComputedStyle(${railSlot}).transitionDuration === '0s'`,
    ))
    await page.emulateMedia([])

    await route(1, 19_000)
    await wait('watchFixture.loads.at(-1)?.startTime === 19')
    await click(list)
    const row = find('[data-watch-rail] .watch-dm-row')
    await wait(row)
    const bookmark = find('[data-watch-rail] [data-bookmark-add]')
    const bookmarkStore = async () => {
      const { useVideoNoteStore } = await import('/src/features/watch/videoNoteStore.ts')
      return useVideoNoteStore.getState().notes
    }
    const beforeSwitchNote = await run(bookmarkStore)
    const beforeSwitchSeek = await page.evaluate(seekCount)
    const toggleCount = `${timeline('player_toggle')}.length`
    const beforeSwitchToggle = await page.evaluate(toggleCount)
    await run(() => {
      const fixture = window.watchFixture
      fixture.intercept = async (command, args, next) => {
        if (command === 'watch_open' && fixture.failSwitch && args.page === fixture.failSwitch.page) {
          const failure = fixture.failSwitch.error
          fixture.failSwitch = null
          throw failure
        }
        if (command === 'watch_open' && fixture.switchPart && args.page === fixture.switchPart.page) {
          await fixture.switchPart.promise
        }
        return next()
      }
    })
    await page.evaluate(`watchFixture.failSwitch = { page: 2, error: { class: 'retryable', message: '切集临时失败' } }`)
    await click(locatePart(2))
    await wait(`${find('[role="alert"]')}?.textContent.includes('切集临时失败')`)
    await page.evaluate('watchFixture.switchPart = { page: 2, ...Promise.withResolvers() }')
    const beforeRetryOpen = await page.evaluate(`${timeline('watch_open')}.length`)
    await click(button('重试'))
    await wait(`${timeline('watch_open')}.length > ${beforeRetryOpen}`)
    await page.evaluate('document.activeElement?.blur()')
    await press(' ', 'Space', 32)
    await press('ArrowLeft', 'ArrowLeft', 37)
    await pause(100)
    check('切 P 失败后点击重试仍禁用旧播放器并拦截快捷键', await page.evaluate(
      `!!${find('[data-watch-player]')}?.closest('[inert]') && ${bookmark}.disabled &&
        document.body.textContent.includes('正在切换到 P2') &&
        ${toggleCount} === ${beforeSwitchToggle} && ${seekCount} === ${beforeSwitchSeek}`,
    ))
    await page.evaluate('watchFixture.staleSwitch = watchFixture.switchPart; watchFixture.switchPart = { page: 1, ...Promise.withResolvers() }')
    await click(locatePart(1))
    await wait(`${timeline('watch_open')}.at(-1)?.args.page === 1`)
    await page.evaluate('watchFixture.staleSwitch?.resolve(); watchFixture.staleSwitch = null')
    await page.evaluate('document.activeElement?.blur()')
    await press(' ', 'Space', 32)
    await press('ArrowLeft', 'ArrowLeft', 37)
    await pause(120)
    check('切回原 P 清单未返回时仍保持禁用且拦截空格和方向键', await page.evaluate(
      `!!${find('[data-watch-player]')}?.closest('[inert]') && ${bookmark}.disabled && ${toggleCount} === ${beforeSwitchToggle} && ${seekCount} === ${beforeSwitchSeek}`,
    ))
    await page.evaluate('watchFixture.staleSwitch = watchFixture.switchPart; watchFixture.switchPart = { page: 2, ...Promise.withResolvers() }')
    await click(locatePart(2))
    await wait(`${timeline('watch_open')}.at(-1)?.args.page === 2 && ${find('[data-watch-player]')}.closest('[inert]')`)
    await page.evaluate('watchFixture.staleSwitch?.resolve(); watchFixture.staleSwitch = null')
    await page.evaluate('document.activeElement.blur()')
    await press(' ', 'Space', 32)
    await press('ArrowLeft', 'ArrowLeft', 37)
    await click(row)
    await press('b', 'KeyB', 66)
    await click(bookmark)
    await pause(100)
    check('等待 P2 清单时，空格、方向键和旧 P 弹幕都不会发送播放或定位命令', await page.evaluate(
      `${toggleCount} === ${beforeSwitchToggle} && ${seekCount} === ${beforeSwitchSeek}`,
    ))
    check('等待 P2 清单时，B 键和书签按钮均不写入旧 P 书签', await page.evaluate(`${bookmark}.disabled`) &&
      JSON.stringify(await run(bookmarkStore)) === JSON.stringify(beforeSwitchNote))
    await click(button('P2 03:20', '#watch-comments [data-comment-id="1"]'))
    await wait(`${timeline('watch_open')}.at(-1)?.args.resume_at === 200000`)
    await page.evaluate('watchFixture.switchPart.resolve(); watchFixture.switchPart = null')
    check('等待切 P 时，带 P 号的时间码仍能定位到目标分 P', await wait(
      `${locatePart(2)}?.getAttribute('aria-pressed') === 'true' && watchFixture.loads.at(-1)?.startTime === 200`,
    ))

    // 无页码评论时间点（03:20（分 P 未注明））只需 2 次点击即可跳转到目标分 P。
    await click(button('03:20（分 P 未注明）', '#watch-comments [data-comment-id="1"]'))
    await click(button('P1', '#watch-comments [data-comment-id="1"]'))
    await wait(`${locatePart(1)}?.getAttribute('aria-pressed') === 'true' && watchFixture.loads.at(-1)?.startTime === 200`)
    check('分 P 未注明的时间码 2 次点击直达目标分 P', true)

    // 右键菜单支持键盘 (0,0) 居中定位、Esc 捕获关闭、及点击视频关闭菜单不误触暂停。
    await page.evaluate(`document.querySelector('[data-watch-player]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 0, clientY: 0 }))`)
    await wait(`!!document.querySelector('[data-shot-menu]')`)
    check('键盘触发右键菜单时坐标钳制在画面内', await page.evaluate(`(() => {
      const m = document.querySelector('[data-shot-menu]')
      return parseFloat(m.style.left) >= 8 && parseFloat(m.style.top) >= 8
    })()`))
    await press('Escape', 'Escape', 27)
    await wait(`!document.querySelector('[data-shot-menu]')`)
    check('Esc 关闭右键菜单', true)

    // 左键点击画面收起已打开的右键菜单时，不触发播放/暂停切换；右键重开再 Esc 后，下次左键仍正常触发切换。
    const toggleBeforeDismiss = await page.evaluate(toggleCount)
    await page.evaluate(`(() => {
      const video = document.querySelector('[data-watch-player] video')
      const box = video.getBoundingClientRect()
      const cx = box.left + box.width / 2
      const cy = box.top + box.height / 2
      video.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: cx, clientY: cy }))
    })()`)
    await wait(`!!document.querySelector('[data-shot-menu]')`)
    await page.evaluate(`(() => {
      const video = document.querySelector('[data-watch-player] video')
      const box = video.getBoundingClientRect()
      const cx = box.left + box.width / 2
      const cy = box.top + box.height / 2
      video.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, button: 0, clientX: cx, clientY: cy }))
      video.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, isPrimary: true, button: 0, clientX: cx, clientY: cy }))
      video.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail: 1, clientX: cx, clientY: cy }))
    })()`)
    await wait(`!document.querySelector('[data-shot-menu]')`)
    await pause(550)
    check('点击画面收起右键菜单时不误触播放/暂停', (await page.evaluate(toggleCount)) === toggleBeforeDismiss)

    // 右键重开菜单后用 Esc 关闭，再左键点击画面应正常触发播放/暂停。
    await page.evaluate(`(() => {
      const video = document.querySelector('[data-watch-player] video')
      const box = video.getBoundingClientRect()
      const cx = box.left + box.width / 2
      const cy = box.top + box.height / 2
      video.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: cx, clientY: cy }))
      video.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, button: 2, clientX: cx, clientY: cy }))
      video.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: cx + 10, clientY: cy + 10 }))
    })()`)
    await wait(`!!document.querySelector('[data-shot-menu]')`)
    await press('Escape', 'Escape', 27)
    await wait(`!document.querySelector('[data-shot-menu]')`)
    await page.evaluate(`(() => {
      const video = document.querySelector('[data-watch-player] video')
      const box = video.getBoundingClientRect()
      const cx = box.left + box.width / 2
      const cy = box.top + box.height / 2
      video.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, isPrimary: true, button: 0, clientX: cx, clientY: cy }))
      video.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, cancelable: true, isPrimary: true, button: 0, clientX: cx, clientY: cy }))
      video.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, detail: 1, clientX: cx, clientY: cy }))
    })()`)
    await wait(`${toggleCount} === ${toggleBeforeDismiss + 1}`)
    check('右键菜单重新打开并由 Esc 收起后，下一次左键点击画面正常切换播放', true)

    // 未先加载到内存的 localStorage 笔记在 append 时不能被清空覆盖。
    const appendPreserved = await run(async () => {
      const { useVideoNoteStore } = await import('/src/features/watch/videoNoteStore.ts')
      const key = 'BV1UNHYDRATED'
      localStorage.setItem('oh-bilibili:watch-note:' + key, 'P1 [00:10] 原有笔记')
      useVideoNoteStore.setState((s) => {
        const next = { ...s.notes }
        delete next[key]
        return { notes: next }
      })
      useVideoNoteStore.getState().append(key, 30_000, 2, 2)
      const saved = localStorage.getItem('oh-bilibili:watch-note:' + key) ?? ''
      localStorage.removeItem('oh-bilibili:watch-note:' + key)
      return saved.includes('原有笔记') && saved.includes('P2 [0:30]')
    })
    check('未水合的本地笔记追加书签时保留原有内容', appendPreserved)

    await route(1, 20_000)
    await wait('watchFixture.loads.at(-1)?.startTime === 20')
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
