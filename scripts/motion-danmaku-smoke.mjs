import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { browserPath } from './smoke-browser.mjs'

const web = process.env.SMOKE_WEB ?? 'http://127.0.0.1:1420/'
const port = Number(process.env.SMOKE_CDP_PORT ?? 9224)
const profile = process.env.SMOKE_PROFILE_DIR
  ? (await mkdir(process.env.SMOKE_PROFILE_DIR, { recursive: true }), process.env.SMOKE_PROFILE_DIR)
  : await mkdtemp(join(tmpdir(), 'bilimusic-motion-'))
const chrome = spawn(browserPath, [
  '--headless=new', '--disable-gpu', '--mute-audio', '--no-first-run', '--no-default-browser-check',
  '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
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
let passed = 0
try {
  const target = await waitFor('Chrome 调试页面', async () => {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`).catch(() => null)
    return response?.ok && (await response.json()).find((entry) => entry.type === 'page')
  })
  socket = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true })
    socket.addEventListener('error', reject, { once: true })
  })
  const pending = new Map()
  let nextId = 0
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId
    pending.set(id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params }))
  })

  let releaseImages
  const imagesReady = new Promise((resolve) => { releaseImages = resolve })
  const imageBody = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="240" height="150"><rect width="240" height="150" fill="#dce7ec"/></svg>').toString('base64')
  socket.addEventListener('message', async ({ data }) => {
    const message = JSON.parse(data)
    if (message.method === 'Fetch.requestPaused') {
      await imagesReady
      await cdp('Fetch.fulfillRequest', {
        requestId: message.params.requestId,
        responseCode: 200,
        responseHeaders: [{ name: 'Content-Type', value: 'image/svg+xml' }, { name: 'Cache-Control', value: 'public, max-age=3600' }],
        body: imageBody,
      })
      return
    }
    const request = pending.get(message.id)
    if (!request) return
    pending.delete(message.id)
    if (message.error) request.reject(new Error(message.error.message))
    else request.resolve(message.result)
  })

  const evaluate = async (expression) => {
    const result = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text)
    return result.result.value
  }
  const select = (selector) => `document.querySelector(${JSON.stringify(selector)})`
  const button = (label, scope = '') => select(`${scope} button[aria-label="${label}"]`)
  const byText = (text, scope = '') => `[...document.querySelectorAll(${JSON.stringify(scope + ' button')})].find(el => el.textContent.trim() === ${JSON.stringify(text)} && el.getClientRects().length)`
  const click = async (expression) => {
    await waitFor(expression, () => evaluate(`Boolean(${expression})`))
    await evaluate(`(${expression}).click()`)
  }
  const check = async (label, expression) => {
    await waitFor(label, () => evaluate(`(async () => Boolean(await (${expression})))()`))
    console.log(`✓ ${label}`)
    passed += 1
  }
  const mouse = (type, x, y) => cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 })
  const viewport = (width, height) => cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  const navigate = (query = '') => cdp('Page.navigate', { url: new URL(query, web).href })
  const cover = select('[data-track-card] img.bili-card-cover[src*="hdslb.com"]')
  const modal = select('.modal-panel[aria-label="扫码登录"]')
  const backdrop = button('关闭遮罩')
  const dialog = select('[role="dialog"][aria-label="弹幕设置"]')
  const watch = '[data-watch-player]'
  const scrollLine = (scope) => select(`${scope} .danmaku`)

  await cdp('Page.enable')
  await viewport(1280, 840)
  await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] })
  await cdp('Fetch.enable', { patterns: [{ urlPattern: '*://*.hdslb.com/*', resourceType: 'Image' }] })
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.coverFade = new WeakSet();
    document.addEventListener('transitionrun', event => {
      if (event.propertyName === 'opacity') window.coverFade.add(event.target)
    }, true);
  ` })
  await navigate('?realCovers=1')
  await check('未收到图片时封面等待淡入', `${cover} && !${cover}.complete && getComputedStyle(${cover}).opacity === '0'`)
  releaseImages()
  await check('封面触发 150ms 淡入，加载后可见', `${cover}.naturalWidth > 0 && window.coverFade?.has(${cover}) &&
    getComputedStyle(${cover}).transitionDuration.split(', ').includes('0.15s') && getComputedStyle(${cover}).opacity === '1'`)

  await click(byText('登录'))
  await check('登录弹窗有入场动画', `${modal} && getComputedStyle(${modal}).animationName !== 'none' &&
    parseFloat(getComputedStyle(${modal}).animationDuration) > 0`)
  await mouse('mousePressed', 10, 100)
  await check('按住遮罩时整张遮罩保持原尺寸', `${backdrop}.matches(':active') && getComputedStyle(${backdrop}).transform === 'none'`)
  await mouse('mouseReleased', 10, 100)
  await click(byText('登录'))
  const qr = select('.spin-slow')
  await check('等待扫码时外圈旋转', `${qr} && getComputedStyle(${qr}).animationName === 'spin-slow'`)
  const toast = select('.toast-in[role="status"]')
  await check('登录成功提示有入场动画', `${toast}?.textContent.includes('已登录') && getComputedStyle(${toast}).animationName !== 'none'`)
  await navigate('?loggedIn=1&commentJumps=1')
  await waitFor('观看预览已准备', () => evaluate(`Boolean(${select('[data-track-card]')})`))
  await evaluate("import('/src/features/watch/shaka.ts').then(m => m.ensureShakaLoaded())")
  await evaluate('window.shaka.Player.prototype.load = async () => {}')
  await click(select('[data-track-card] button[aria-label^="观看"]'))

  await click(button('弹幕设置', '[data-watch-danmaku-toolbar]'))
  await check('浅色观看页弹幕面板有入场动画和三条滑杆', `${dialog}?.querySelectorAll('input[type=range]').length === 3 &&
    getComputedStyle(${dialog}).backgroundColor === 'rgb(255, 255, 255)' &&
    getComputedStyle(${dialog}).animationName !== 'none'`)
  await cdp('DOM.enable')
  await cdp('CSS.enable')
  async function sliderColors() {
    const { root } = await cdp('DOM.getDocument', { depth: -1, pierce: true })
    const walk = function* (node) {
      yield node
      for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) yield* walk(child)
    }
    const { nodeId } = await cdp('DOM.querySelector', { nodeId: root.nodeId, selector: '[role=dialog] input[type=range]' })
    const range = [...walk(root)].find((node) => node.nodeId === nodeId)
    const parts = [...walk(range)].filter((node) =>
      node.attributes?.some((attr) => attr === 'track' || attr === 'thumb'),
    )
    assert.equal(parts.length, 2, 'Chrome 应返回轨道和滑块两个节点')
    return Promise.all(parts.map(async ({ nodeId }) => {
      const { computedStyle } = await cdp('CSS.getComputedStyleForNode', { nodeId })
      return computedStyle.find(({ name }) => name === 'background-color').value
    }))
  }
  const light = await sliderColors()
  assert.deepEqual(light, ['rgb(121, 127, 135)', 'rgb(0, 110, 145)'])
  console.log(`✓ 浅色轨道为灰色、滑块为蓝色（${light.join('，')}）`)
  passed += 1
  await click(button('关闭弹幕设置'))
  await click(button('网页全屏', watch))
  const send = button('发送', '.watch-cinema-discussion')
  await check('全屏发送按钮至少 48px，两字保持一行', `${send}?.getBoundingClientRect().width >= 48 &&
    getComputedStyle(${send}).whiteSpace === 'nowrap'`)
  await click(button('弹幕设置', '.watch-cinema-discussion'))
  await waitFor('全屏弹幕设置', () => evaluate(`Boolean(${dialog})`))
  assert.deepEqual(await sliderColors(), ['rgb(255, 255, 255)', 'rgb(255, 255, 255)'])
  console.log('✓ 全屏轨道和滑块为白色')
  passed += 1
  await click(button('关闭弹幕设置'))
  await click(button('退出网页全屏', '[data-watch-controls]'))
  await waitFor('观看页就绪', () => evaluate('window.__ohBilibiliWatch?.state().ready'))
  await click(button('播放', '[data-watch-controls]'))
  const videoLine = scrollLine(watch)
  await waitFor('观看页显示滚动弹幕', () => evaluate(`${videoLine}?.getBoundingClientRect().left < ${select(watch)}.getBoundingClientRect().right - 10`))
  await evaluate(`void (window.line = ${videoLine})`)
  await click(select('[data-watch-controls] button[aria-label^="播放倍速"]'))
  await click(byText('1.5x', '[data-watch-controls]'))
  await check('切到 1.5 倍后原弹幕继续滚动', `window.line.isConnected && window.line.getAnimations()[0]?.playbackRate === 1.5`)
  await evaluate(`(() => {
    const end = performance.now() + 420;
    while (performance.now() < end) {}
  })()`)
  await sleep(200)
  await check('主线程短暂停顿后弹幕留在画面', `window.line.isConnected &&
    window.line.getBoundingClientRect().right > ${select(watch)}.getBoundingClientRect().left`)
  await check('弹幕以 600 字重和四向描边显示', `getComputedStyle(window.line).fontWeight === '600' &&
    getComputedStyle(window.line).textShadow.match(/rgba?\\(/g).length === 5`)

  await click(byText('听视频', 'main'))
  await click(byText('曲库', 'nav'))
  await click(button('打开播放舞台'))
  await click(button('弹幕设置', '.stage'))
  await check('舞台提供整数和百分比滑杆、区域与屏蔽控件', `${dialog} && [...${dialog}.querySelectorAll('label:has(input[type=range])')]
    .map(el => el.textContent.trim()).join('|').match(/^不透明度\\d+%\\|字号\\d+\\|速度\\d+%$/) &&
    ['显示区域','屏蔽类型','屏蔽词'].every(text => ${dialog}.textContent.includes(text)) &&
    ${dialog}.querySelector('button[role=switch]')`)
  await click(button('关闭弹幕设置'))
  await check('舞台歌词可划选，滚动区域有淡出遮罩', `(() => {
    const lyrics = ${select('.stage .lyrics-mask')};
    return lyrics && getComputedStyle(lyrics).userSelect === 'text' && getComputedStyle(lyrics).maskImage !== 'none';
  })()`)
  await waitFor('舞台已完成入场', () => evaluate("getComputedStyle(document.querySelector('.stage')).opacity === '1'"))
  const lyricsText = await evaluate(`(() => {
    const row = document.querySelector('.stage .lyrics-mask button, .stage .lyrics-mask p')
    const range = document.createRange()
    range.selectNodeContents(row)
    const rect = range.getBoundingClientRect()
    return { left: rect.left, right: rect.right, y: rect.y + rect.height / 2 }
  })()`)
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x: lyricsText.left + 2, y: lyricsText.y })
  await mouse('mousePressed', lyricsText.left + 2, lyricsText.y)
  await cdp('Input.dispatchMouseEvent', {
    type: 'mouseMoved', button: 'left', buttons: 1, x: (lyricsText.left + lyricsText.right) / 2, y: lyricsText.y,
  })
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', button: 'left', buttons: 1, x: lyricsText.right - 2, y: lyricsText.y })
  await mouse('mouseReleased', lyricsText.right - 2, lyricsText.y)
  await check('拖选舞台能复制歌词文字', 'window.getSelection().toString().length > 0')
  await click(button('退出舞台'))
  const stripLine = scrollLine('[data-danmaku-fullscreen]')
  await waitFor('曲库弹幕上屏', () => evaluate(`!${select('.stage')} && ${stripLine}?.getBoundingClientRect().left < innerWidth - 20`))
  await evaluate(`void (window.line = ${stripLine})`)
  await click(button('暂停', '.media-bar'))
  await check('暂停后曲库弹幕原地定格', `(async () => {
    const start = window.line.getBoundingClientRect().x;
    await new Promise(resolve => setTimeout(resolve, 300));
    return window.line.isConnected && Math.abs(window.line.getBoundingClientRect().x - start) < 1;
  })()`)
  const pausedAt = await evaluate('window.line.getBoundingClientRect().x')
  await click(button('播放', '.media-bar'))
  await check('继续播放后同一条弹幕继续向左走', `window.line.isConnected && window.line.getBoundingClientRect().x < ${pausedAt - 4}`)
  console.log(`动效与弹幕通过 ${passed} 项`)
} finally {
  process.off('SIGINT', onSigint)
  process.off('SIGTERM', onSigterm)
  socket?.close()
  await terminateChrome()
  await rm(profile, { recursive: true, force: true }).catch(() => {})
}

async function waitFor(label, read) {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    const result = await read()
    if (result) return result
    await sleep(100)
  }
  throw new Error(`等待超时：${label}`)
}
