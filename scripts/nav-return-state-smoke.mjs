import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { browserPath } from './smoke-browser.mjs'

const web = process.env.SMOKE_WEB ?? 'http://127.0.0.1:28109/'
const port = Number(process.env.SMOKE_CDP_PORT ?? 28209)
const select = (selector) => `document.querySelector(${JSON.stringify(selector)})`
const all = (selector) => `[...document.querySelectorAll(${JSON.stringify(selector)})]`
const byText = (text, scope) => `${all(scope + ' button')}.find(el => el.textContent.trim() === ${JSON.stringify(text)})`
const nav = 'nav[aria-label="主导航"]'
const tabNav = 'nav[aria-label="热门频道"]'
const scroll = select('#scroll-main')
const back = select('button[title="返回"][aria-label="返回"]')
const rocket = select('button[aria-label="回到顶部"]')
const watch = select('[data-watch-player]')
const author = select('header[data-up-mid]')

async function waitFor(label, read, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const result = await read()
    if (result) return result
    await sleep(60)
  }
  throw new Error(`等待超时：${label}`)
}

async function run() {
  const profile = process.env.SMOKE_PROFILE_DIR
    ? (await mkdir(process.env.SMOKE_PROFILE_DIR, { recursive: true }), process.env.SMOKE_PROFILE_DIR)
    : await mkdtemp(join(tmpdir(), 'bilimusic-nav-return-'))
  const chrome = spawn(browserPath, [
    '--headless=new', '--disable-gpu', '--mute-audio', '--no-first-run',
    '--no-default-browser-check', '--disable-background-networking',
    '--proxy-server=http://127.0.0.1:1',
    `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' })
  const exited = new Promise((resolve) => {
    chrome.once('exit', resolve)
    chrome.once('error', resolve)
  })
  const waitWithTimeout = async (promise, ms) => {
    const ac = new AbortController()
    try {
      await Promise.race([promise, sleep(ms, undefined, { signal: ac.signal }).catch(() => {})])
    } finally {
      ac.abort()
    }
  }
  const terminateChrome = async () => {
    if (chrome.exitCode !== null || chrome.signalCode !== null) return
    try { chrome.kill('SIGTERM') } catch { /* ignore */ }
    await waitWithTimeout(exited, 3000)
    if (chrome.exitCode === null && chrome.signalCode === null) {
      try { chrome.kill('SIGKILL') } catch { /* ignore */ }
      await waitWithTimeout(exited, 2000)
    }
  }
  const abortAndExit = async (code) => {
    await terminateChrome()
    await rm(profile, { recursive: true, force: true }).catch(() => {})
    process.exit(code)
  }
  const onSigint = () => { void abortAndExit(130) }
  const onSigterm = () => { void abortAndExit(143) }
  process.once('SIGINT', onSigint)
  process.once('SIGTERM', onSigterm)

  let socket
  try {
    const target = await waitFor('Chrome 调试页面', async () => {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) }).catch(() => null)
      if (!response?.ok) return null
      const entries = await response.json().catch(() => null)
      return Array.isArray(entries) ? entries.find((entry) => entry.type === 'page') : null
    }, 25_000)
    socket = new WebSocket(target.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true })
      socket.addEventListener('error', reject, { once: true })
    })
    const pending = new Map()
    let nextId = 0
    socket.addEventListener('message', ({ data }) => {
      const reply = JSON.parse(data)
      const request = pending.get(reply.id)
      if (!request) return
      pending.delete(reply.id)
      if (reply.error) request.reject(new Error(reply.error.message))
      else request.resolve(reply.result)
    })
    const cdp = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++nextId
      pending.set(id, { resolve, reject })
      socket.send(JSON.stringify({ id, method, params }))
    })
    const { promise: fixtureFailure, reject: rejectFixture } = Promise.withResolvers()
    socket.addEventListener('message', async ({ data }) => {
      const event = JSON.parse(data)
      if (event.method !== 'Fetch.requestPaused') return
      const { requestId } = event.params
      try {
        const { body, base64Encoded } = await cdp('Fetch.getResponseBody', { requestId })
        const source = base64Encoded ? Buffer.from(body, 'base64').toString() : body
        const entry = 'export async function mockInvoke(command, args) {'
        assert.ok(source.includes(entry), '找到浏览器预览的 IPC 入口')
        const injected = source.replace(entry, entry + `
          const outage = window.__navSmokeAuthorOutage;
          if (outage && command === 'space_videos' && args.mid === 900015 && args.page === 1 && !args.keyword) {
            outage.firstPageCalls += 1;
            if (!outage.recovered) throw new Error('暂时无法加载空间投稿');
          }
        `)
        await cdp('Fetch.fulfillRequest', {
          requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'content-type', value: 'text/javascript; charset=utf-8' }],
          body: Buffer.from(injected).toString('base64'),
        })
      } catch (error) {
        rejectFixture(error)
      }
    })
    const loadAuthorFixture = async (load) => {
      await cdp('Fetch.enable', { patterns: [{ urlPattern: '*/src/shared/lib/mock.ts*', requestStage: 'Response' }] })
      try {
        await Promise.race([load(), fixtureFailure])
      } finally {
        await cdp('Fetch.disable')
      }
    }
    await checkNavigation(cdp, loadAuthorFixture)
  } finally {
    process.off('SIGINT', onSigint)
    process.off('SIGTERM', onSigterm)
    socket?.close()
    await terminateChrome()
    await rm(profile, { recursive: true, force: true }).catch(() => {})
  }
}

async function checkNavigation(cdp, loadAuthorFixture) {
  let passed = 0
  const evaluate = async (expression) => {
    const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value
  }
  const step = (expression) => waitFor(expression, () => evaluate(`(async () => Boolean(await (${expression})))()`))
  const check = async (label, expression) => {
    await waitFor(label, () => evaluate(`(async () => Boolean(await (${expression})))()`))
    console.log(`✓ ${label}`)
    passed += 1
  }
  const click = async (expression) => {
    await step(expression)
    await evaluate(`(${expression}).click()`)
  }
  const key = async (key, code, modifiers, windowsVirtualKeyCode) => {
    for (const type of ['rawKeyDown', 'keyUp']) {
      await cdp('Input.dispatchKeyEvent', { type, key, code, modifiers, windowsVirtualKeyCode })
    }
  }
  const open = async (query = '') => {
    const url = new URL('?' + query, web)
    await cdp('Page.navigate', { url: url.href })
    await step(`location.search === ${JSON.stringify(url.search)} && ${select('[data-home-recommend]')}`)
  }
  const viewport = (width, height) =>
    cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  const frame = 'new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))'
  const openRoute = (view) => evaluate(`import('/src/app/appStore.ts').then(
    ({ useAppStore }) => useAppStore.getState().navigate(${JSON.stringify(view)})
  )`)
  const visible = (controls) => `${all(controls)}.find(button => {
    const box = ${scroll}.getBoundingClientRect()
    const rect = button.getBoundingClientRect()
    return rect.height > 0 && rect.top >= box.top && rect.bottom <= box.bottom
  })`
  const scrollTo = async (top) => {
    await evaluate(`${scroll}.scrollTop = ${top}`)
    await evaluate(frame)
    return evaluate(`${scroll}.scrollTop`)
  }
  const readFocus = (control) => evaluate(`(${control})?.dataset.focusId`)
  const samePosition = (top) => `Math.abs(${scroll}.scrollTop - ${top}) <= 1`
  const sameFocus = (id) => `document.activeElement?.dataset.focusId === ${JSON.stringify(id)}`
  const returnTo = async (label, control, top, condition) => {
    const focus = await readFocus(control)
    assert.ok(focus, '进入观看页前找到可见、可恢复焦点的封面')
    assert.ok(top > 0, '进入观看页前已滚动')
    await click(control)
    await step(`!${control} && document.querySelector('main h1')?.textContent.startsWith('观看：')`)
    await click(back)
    await check(label, `(${condition}) && ${samePosition(top)} && ${sameFocus(focus)}`)
  }

  await viewport(1320, 620)
  await open('loggedIn=1&popularFailOnce=1')
  await check('侧栏与顶栏显示相同未读数', `(() => {
    const side = ${select(nav + ' button[aria-label^="消息，"]')}
    const title = ${select('button[title="消息"]')}
    return side && title && side.ariaLabel === title.ariaLabel &&
      side.querySelector('.num')?.textContent === title.querySelector('.num')?.textContent
  })()`)
  await check('桌面侧栏只有一个热门入口，顶栏保留消息、搜索、投稿和账号', `
    ${all(nav + ' button')}.filter(el => ['热门', '综合热门', '排行榜', '每周必看', '入站必刷'].includes(el.ariaLabel))
      .map(el => el.ariaLabel).join() === '热门' &&
      ${all('.safe-top button[title]')}.every(el => !['历史', '收藏夹', '稍后再看'].includes(el.title)) &&
      ${select('button[title="消息"]')} && ${select('input[aria-label="顶栏搜索"]')} &&
      ${select('button[aria-label="账号菜单"]')} && ${byText('投稿', 'div')}
  `)
  await check('初始发现页没有全局返回键', `!${back}`)
  await click(select(nav + ' button[aria-label="热门"]'))
  await check('热门页按约定顺序显示四个标签', `
    ${all(tabNav + ' button')}.map(el => el.textContent.trim()).join() === '综合热门,排行榜,每周必看,入站必刷'
  `)
  const popularCards = all('[data-wide-card]')
  const popularCount = `${popularCards}.length`
  await step(`${popularCount} === 20`)
  const firstPopular = await evaluate(`${popularCards}[0].dataset.wideCard`)
  await scrollTo(`${scroll}.scrollHeight`)
  await check('热门第二页失败时保留第一页和当前位置', `
    ${popularCount} === 20 && ${scroll}.scrollTop > 0 &&
    document.querySelector('main').innerText.includes('预览：热门第二页失败')
  `)
  await click(byText('重试', 'main'))
  await check('热门原地重试只追加一次且保留第一页', `
    ${popularCount} === 40 && ${scroll}.scrollTop > 0 &&
    new Set(${popularCards}.map(card => card.dataset.wideCard)).size === 40 &&
    ${popularCards}[0].dataset.wideCard === ${JSON.stringify(firstPopular)}
  `)
  for (const [text, kind] of [['排行榜', 'ranking'], ['每周必看', 'weekly'], ['入站必刷', 'precious'], ['综合热门', 'popular']]) {
    await click(byText(text, tabNav))
    await check(`热门标签可切换到${text}`, `
      ${select(`[data-hot-page="${kind}"]`)} &&
      ${select(tabNav + ' [aria-current="page"]')}?.textContent.trim() === ${JSON.stringify(text)} &&
      ${select(nav + ' [aria-current="page"]')}?.ariaLabel === '热门'
    `)
  }

  await step(`${popularCount} === 40`)
  const laterPopular = '[data-wide-card]:nth-child(n+21) button[data-focus-id^="wide:"]'
  await evaluate(`${select(laterPopular)}.scrollIntoView({ block: 'center', behavior: 'instant' })`)
  await evaluate(frame)
  await returnTo('综合热门返回保留两页、滚动位置和所选封面', visible(laterPopular), await evaluate(`${scroll}.scrollTop`), `${popularCount} === 40`)
  await click(byText('入站必刷', tabNav))
  const preciousCover = 'button[data-focus-id^="precious:"]'
  await step(`${all(preciousCover)}.length === 12`)
  await returnTo('入站必刷返回保留片单、滚动位置和所选封面', visible(preciousCover), await scrollTo(850), `${all(preciousCover)}.length === 12`)
  await click(back)
  await check('非观看页的顶栏返回键回到发现', `${select('[data-home-recommend]')} && !${back}`)

  await click(select(nav + ' button[aria-label="个人中心"]'))
  await check('个人中心保留历史并能进入曲库与合集追更', `
    ${select('[data-profile-service="history"]')}?.textContent.trim() === '历史' &&
      ${select('[data-profile-service="library"]')} && ${select('[data-profile-service="seasonFollows"]')}
  `)
  const search = select('input[aria-label="顶栏搜索"]')
  await evaluate(`${search}.focus()`)
  await key('ArrowLeft', 'ArrowLeft', 1, 37)
  await key('[', 'BracketLeft', 4, 219)
  await check('输入框聚焦时两种返回快捷键不切页', `document.activeElement === ${search} && ${select('[data-profile-account]')}`)
  await evaluate(`${search}.blur()`)
  await key('ArrowLeft', 'ArrowLeft', 1, 37)
  await check('Alt+← 从个人中心返回发现', `${select('[data-home-recommend]')} && !${back}`)
  await click(select(nav + ' button[aria-label="曲库"]'))
  const playlist = select('[data-playlist-name] > button')
  await click(playlist)
  await check('歌单详情有全局返回键', `document.querySelector('main h1')?.textContent.startsWith('播放列表：') && ${back}`)
  await key('[', 'BracketLeft', 4, 219)
  await check('⌘[ 从歌单详情返回曲库', `document.querySelector('main h1')?.textContent === '曲库' && ${back}`)

  await open('loggedIn=1&seasonFollow=1')
  await click(select(nav + ' button[aria-label^="合集追更"]'))
  await click(select('[data-season-follow-card]'))
  await click(select('[data-season-episode] button:not([disabled])'))
  await step(watch)
  await click(back)
  await check('观看合集分集后返回同一合集详情', `${select('[data-season-episode]')} && !${select('[data-season-follow-card]')}`)

  await open('loggedIn=1&listError=retryable&multiPages=1')
  await click(select(nav + ' button[aria-label="稍后再看"]'))
  await step(`${byText('重试', 'main')} && !${scroll}`)
  await click(byText('重试', 'main'))
  await step(select('[data-watchlater-row]'))
  await scrollTo(`${scroll}.scrollHeight`)
  await check('异步挂载稍后再看后能显示回到顶部', rocket)
  await click(rocket)
  await check('回到顶部按钮把当前列表滚到零', `${scroll}.scrollTop === 0 && !${rocket}`)

  await click(select('[data-watchlater-row] button[data-focus-id^="card:"]'))
  await step(watch)
  await step(`${scroll}.scrollHeight > ${scroll}.clientHeight * 2`)
  await scrollTo(`${scroll}.scrollHeight`)
  await check('观看页滚动超过一屏后显示回到顶部', rocket)
  const related = select('[data-watch-rail] [data-related-item]')
  await step(related)
  const nextTitle = await evaluate(`${related}.title`)
  await click(related)
  await step(`${watch} && document.querySelector('main h1')?.textContent === ${JSON.stringify('观看：' + nextTitle)}`)
  await step(`${scroll}.scrollHeight > ${scroll}.clientHeight * 2`)
  await scrollTo(`${scroll}.scrollHeight`)
  await check('同为观看页，换到相关推荐后回到顶部仍有效', rocket)

  await open('loggedIn=1&authorLong=1&spaceShowcase=1&spaceSlowMid=900015')
  const authorEntry = select('[data-track-card] button[aria-label="UP 张学友"]')
  await click(authorEntry)
  await step(`${author}?.dataset.upMid === '900015'`)
  await click(byText('最多播放', 'main'))
  const uploads = '[aria-label="作者投稿"] [data-track-card]:not([data-space-pinned])'
  await step(`${all(uploads)}.length === 125 && ${select(uploads)}?.dataset.trackTitle === '一路上有你 第 125 期'`)
  await scrollTo(2250)
  await check('空间投稿滚动后显示回到顶部', rocket)
  await openRoute({ kind: 'author', mid: 900014, name: '指弹' })
  await check('切换作者后显示新作者的投稿和默认排序', `
    ${author}?.dataset.upMid === '900014' && ${all(uploads)}.length === 125 &&
    ${byText('最新发布', 'main')}?.ariaPressed === 'true' &&
    ${select(uploads)}?.dataset.trackTitle === '吉他 · 午后四点 第 1 期'
  `)
  await scrollTo(2250)
  await check('切换到另一位 UP 主后回到顶部仍有效', rocket)
  await click(back)
  await step(`${author}?.dataset.upMid === '900015' && ${select(uploads)}?.dataset.trackTitle === '一路上有你 第 125 期'`)
  await openRoute({ kind: 'author', name: '900015' })
  await check('数字昵称与上一位作者 UID 相同时也独立加载投稿', `
    document.querySelector('main h1')?.textContent === 'UP 主：900015' &&
    ${select('[aria-label="作者投稿"]')}?.innerText.includes('没找到这个 UP 主') &&
    ${all(uploads)}.length === 0
  `)
  await click(back)
  await step(`${author}?.dataset.upMid === '900015' && ${all(uploads)}.length === 125`)
  await returnTo('UP 主空间返回保留排序、三页投稿、滚动和焦点', visible(uploads + ' button[data-focus-id^="card:"]'),
    await scrollTo(2250), `${all(uploads)}.length === 125 && ${byText('最多播放', 'main')}?.ariaPressed === 'true'`)
  await click(byText('代表作', 'nav[aria-label="空间内容"]'))
  const masterpiece = select('.space-content [data-track-card] button[data-focus-id^="card:"]')
  await click(masterpiece)
  await click(back)
  await check('从代表作视频返回保留代表作标签', `
    ${byText('代表作', 'nav[aria-label="空间内容"]')}?.ariaPressed === 'true' && ${masterpiece}
  `)

  await loadAuthorFixture(() => open('loggedIn=1&authorLong=1'))
  await evaluate('window.__navSmokeAuthorOutage = { recovered: false, firstPageCalls: 0 }')
  await click(authorEntry)
  const searchFallback = `${select('[aria-label="作者投稿"]')}?.innerText.includes('来自搜索结果')`
  await check('空间投稿暂时失败时显示两条搜索结果', `
    ${searchFallback} && ${all(uploads)}.length === 2 && window.__navSmokeAuthorOutage.firstPageCalls > 0
  `)
  const firstPageCalls = await evaluate('(window.__navSmokeAuthorOutage.recovered = true, window.__navSmokeAuthorOutage.firstPageCalls)')
  await click(back)
  await click(authorEntry)
  await check('接口恢复后重开空间会重新请求并显示完整投稿列表', `
    window.__navSmokeAuthorOutage.firstPageCalls > ${firstPageCalls} && !${searchFallback} &&
    ${all(uploads)}.length >= 50 && ${select(uploads)}?.dataset.trackTitle === '一路上有你 第 1 期'
  `)
  await openRoute({ kind: 'author', name: '张学友' })
  await check('没有 UID 时仍能按作者名显示搜索结果', `
    ${searchFallback} && ${all(uploads)}.length === 2
  `)

  await click(select(nav + ' button[aria-label="历史"]'))
  await check('历史页可见标题与导航统一为历史', `
    [...document.querySelectorAll('main h2')].some(heading =>
      heading.textContent === '历史' && heading.getClientRects().length > 0)
  `)

  await open('laterOrganizer=1')
  await viewport(1120, 460)
  await click(select(nav + ' button[aria-label="稍后再看"]'))
  await click(byText('批量整理', 'main'))
  await click(select('#scroll-main input[type="checkbox"]:not([aria-label])'))
  await click(`${all('[data-watchlater-row] input[type="checkbox"]')}.at(-1)`)
  await click(byText('分到清单', 'main'))
  await click(select('input[aria-label="新清单名称"]'))
  await cdp('Input.insertText', { text: '复看清单' })
  await click(byText('保存', '[role="dialog"]'))
  await click(byText('完成', 'main'))
  const group = select('[role="combobox"][aria-label="待看清单"]')
  const sort = select('[role="combobox"][aria-label="稍后再看排序"]')
  for (const [control, value] of [[group, '复看清单'], [sort, 'short']]) {
    await click(control)
    await click(select(`[role="option"][data-value="${value}"]`))
  }
  const duration = `${all('#scroll-main button[aria-pressed]')}.find(el => el.textContent.trim().startsWith('10 分钟以内'))`
  await click(duration)
  const rowCover = '[data-watchlater-row] button[data-focus-id^="card:"]'
  const rows = await evaluate(`${all(rowCover)}.map(el => el.dataset.focusId)`)
  assert.equal(rows.length, 8, '复看清单保留选中的八条视频')
  await returnTo('稍后再看返回恢复清单、排序、时长、滚动和所选封面', visible(rowCover),
    await scrollTo(320), `${group}?.value === '复看清单' && ${sort}?.value === 'short' &&
      ${duration}?.ariaPressed === 'true' &&
      JSON.stringify(${all(rowCover)}.map(el => el.dataset.focusId)) === ${JSON.stringify(JSON.stringify(rows))}`)

  await viewport(1320, 620)
  await open()
  const discoverFocus = '[data-home-feed] button[data-focus-id^="card:"]'
  await step(select(discoverFocus))
  await step(select('[data-focus-id^="hero-quote:"]'))
  const discoverTop = await scrollTo(410)
  await returnTo('发现返回还原滚动位置，并把键盘焦点交还给打开的封面', visible(discoverFocus), discoverTop,
    select('[data-focus-id^="hero-quote:"]'))

  await viewport(380, 560)
  await openRoute({ kind: 'weekly' })
  await check('窄窗仍可用四个热门标签且无横向溢出', `
    ${all(tabNav + ' button')}.length === 4 &&
    ${select(tabNav + ' [aria-current="page"]')}?.textContent.trim() === '每周必看' &&
    !${select('[aria-label="切换频道"]')} &&
    document.documentElement.scrollWidth <= innerWidth
  `)

  console.log(`导航返回通过 ${passed} 项`)
}

await run()
