import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { browserPath } from './smoke-browser.mjs'

const web = new URL(process.env.SMOKE_WEB || 'http://127.0.0.1:1420/')
const port = Number(process.env.SMOKE_CDP_PORT || 9224)
let failed = 0
let passed = 0

function check(name, ok) {
  console.log(`${ok ? '✓' : '✗'} ${name}`)
  if (ok) passed += 1
  else failed += 1
}

async function until(predicate, timeout = 3000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (await predicate()) return true
    await sleep(20)
  }
  return false
}

assert(existsSync(browserPath), `找不到浏览器 ${browserPath}`)
const response = await fetch(web)
assert(response.ok, `Vite 返回 HTTP ${response.status}`)
const profile = process.env.SMOKE_PROFILE_DIR
  ? (mkdirSync(process.env.SMOKE_PROFILE_DIR, { recursive: true }), process.env.SMOKE_PROFILE_DIR)
  : mkdtempSync(join(tmpdir(), 'oh-bilibili-triple-comments-'))
const chrome = spawn(browserPath, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--disable-background-networking',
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
  try { rmSync(profile, { recursive: true, force: true }) } catch { /* ignore */ }
  process.exit(code)
}
const onSigint = () => { void abortAndExit(130) }
const onSigterm = () => { void abortAndExit(143) }
process.once('SIGINT', onSigint)
process.once('SIGTERM', onSigterm)
let socket
try {
  let debuggerUrl
  assert(await until(async () => {
    try {
      const pages = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      debuggerUrl = pages.find((page) => page.type === 'page')?.webSocketDebuggerUrl
      return debuggerUrl
    } catch {
      return false
    }
  }, 15_000), 'Chrome 调试端口未就绪')
  socket = new WebSocket(debuggerUrl)
  await once(socket, 'open')
  let nextId = 0
  const pending = new Map()
  const fixtures = []
  socket.addEventListener('message', ({ data }) => {
    const message = JSON.parse(data)
    if (message.method === 'Fetch.requestPaused') {
      fixtures.push(fixtureMock(message.params))
      return
    }
    const reply = pending.get(message.id)
    if (!reply) return
    pending.delete(message.id)
    if (message.error) reply.reject(new Error(message.error.message))
    else reply.resolve(message.result)
  })
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = ++nextId
    pending.set(id, { resolve, reject })
    socket.send(JSON.stringify({ id, method, params }))
  })

  async function fixtureMock({ request, requestId }) {
    const source = await fetch(request.url)
    assert(source.ok, '取不到 Vite 的 mock 模块')
    const original = await source.text()
    const entry = 'export async function mockInvoke(command, args) {'
    assert(original.includes(entry), 'mockInvoke 入口已变更')
    const code = original.replace(entry, 'async function runMock(command, args) {') + `
window.smokeReactions = [];
window.smokeRelations = [];
window.smokeCommentsLoads = 0;
const relationFixture = JSON.parse(new URLSearchParams(location.search).get('smokeRelation'));
let holdRelations = true;
window.releaseSmokeRelations = () => {
  holdRelations = false;
  window.smokeRelations.splice(0).forEach(resolve => resolve());
};
let nestedReplyId;
export async function mockInvoke(command, args) {
  if (['like_set', 'coin_set', 'fav_set'].includes(command)) {
    await new Promise((resolve, reject) => window.smokeReactions.push({ command, args, resolve, reject }));
  }
  const result = await runMock(command, args);
  if (command === 'relation_states' && holdRelations) {
    await new Promise(resolve => window.smokeRelations.push(resolve));
    if (relationFixture) return result.map(([key]) => [key, ...relationFixture]);
  }
  if (command === 'comment_add' && args.text.endsWith('展开后加载的自有回复')) {
    nestedReplyId = result;
  }
  if (command === 'watch_replies' && nestedReplyId && result.items.length) {
    const [parent] = result.items;
    parent.replies = [{ ...parent, id: nestedReplyId, text: '展开后加载的自有回复', replies: [] }];
  }
  if (command === 'watch_comments') {
    window.smokeCommentsLoads += 1;
    const hot = result.items.find(({ id }) => id === '1');
    hot.replies.push({ ...hot.replies[0], id: '9003', text: '第三条预览回复' });
    hot.reply_count = 5;
    hot.author = '热评作者的名字要完整显示';
    hot.vip = true;
    hot.medal = result.items.find(({ medal }) => medal).medal;
    hot.location = 'IP属地：上海';
    const last = result.items.at(-1);
    result.items.push(...Array.from({ length: 12 }, (_, i) => ({ ...last, id: 'smoke-' + i })));
  }
  return result;
}
`
    await send('Fetch.fulfillRequest', {
      requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'text/javascript' }],
      body: Buffer.from(code).toString('base64'),
    })
  }

  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (result.exceptionDetails) throw new Error(result.result.description || result.exceptionDetails.text)
    return result.result.value
  }
  const waitFor = (expression, timeout) => until(() => evaluate(expression), timeout)
  const mouse = (type, { x, y }) => send('Input.dispatchMouseEvent', {
    type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1,
  })
  const viewport = (width) =>
    send('Emulation.setDeviceMetricsOverride', { width, height: 900, deviceScaleFactor: 1, mobile: false })
  await viewport(1440)
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] })
  await send('Fetch.enable', { patterns: [{ urlPattern: `${web.origin}/src/shared/lib/mock.ts*` }] })
  web.searchParams.set('loggedIn', '1')
  const card = "document.querySelectorAll('[data-track-card]')[1]?.querySelector('button')"
  const buttons = "[...document.querySelectorAll('[data-watch-actions] .bili-tri-btn')]"
  const openWatch = async (relationFixture) => {
    const previousFixtures = fixtures.length
    web.searchParams.set('smokeRun', String(previousFixtures))
    if (relationFixture) web.searchParams.set('smokeRelation', JSON.stringify(relationFixture))
    await send('Page.navigate', { url: web.href })
    assert(await waitFor(`!!${card}`, 10000), '发现页没有视频卡片')
    assert(fixtures.length > previousFixtures, '未拦截 mock 模块')
    await Promise.all(fixtures.slice(previousFixtures))
    await evaluate(`${card}.click()`)
    assert(await waitFor(`${buttons}.length === 3`), '观看页未显示三连按钮')
    assert(await waitFor('smokeRelations.length > 0'), '打开视频时没有发出互动状态查询')
  }
  const reactionPoint = () => evaluate(`(() => {
    const button = ${buttons}[0]
    button.scrollIntoView({ block: 'center' })
    const box = button.getBoundingClientRect()
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  })()`)
  await openWatch()
  const likePoint = await reactionPoint()
  const reactions = () => evaluate(`${buttons}.map(button => button.getAttribute('aria-pressed') === 'true')`)
  const counts = () => evaluate(`${buttons}.map(button => Number(button.textContent.trim()))`)
  const fill = () => evaluate(`${buttons}[1].querySelector('svg[viewBox="0 0 28 28"]').getAttribute('fill')`)
  const rings = () => evaluate("document.querySelectorAll('.bili-tri-charge').length")
  const settle = (command, error = null) => evaluate(`(() => {
    const index = smokeReactions.findIndex(entry => entry.command === ${JSON.stringify(command)})
    if (index < 0) return false
    const [entry] = smokeReactions.splice(index, 1)
    const error = ${JSON.stringify(error)}
    if (error) entry.reject({ class: 'internal', message: error })
    else entry.resolve()
    return true
  })()`)
  const afterPaint = () => evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  const releaseRelations = async () => {
    await evaluate('releaseSmokeRelations()')
    await afterPaint()
  }
  const initial = await counts()
  check('未投币时图标为空心', await fill() === 'none')
  await mouse('mousePressed', likePoint)
  await sleep(100)
  check('按住未满 180 毫秒时没有蓄力圈', await rings() === 0)
  await mouse('mouseReleased', likePoint)
  const immediatelyLiked = await waitFor(`${buttons}[0].getAttribute('aria-pressed') === 'true'`, 250)
  check('单击在点赞回执前点亮、加一并回弹', immediatelyLiked &&
    (await counts())[0] === initial[0] + 1 &&
    await evaluate("document.getAnimations().some(animation => animation.id === 'watch-like-tap')"))
  assert(await settle('like_set', '服务端未确认操作'), '点赞请求未发出')
  check('点赞失败恢复图标和计数并显示提示', await waitFor(`${buttons}[0].getAttribute('aria-pressed') === 'false' &&
    document.body.innerText.includes('服务端未确认操作')`) && (await counts())[0] === initial[0])

  await mouse('mousePressed', likePoint)
  await sleep(240)
  check('越过起手时间后三枚图标蓄力，充满前保持原状态', await rings() === 3 &&
    (await reactions()).every((active) => !active))
  await sleep(320)
  check('按住约 550 毫秒时仍在蓄力', (await reactions()).every((active) => !active))
  await sleep(240)
  const active = await reactions()
  const pendingCommands = await evaluate('smokeReactions.map(entry => entry.command).sort()')
  check('充满时先点亮三项并播放庆祝，再等待三个并行回执',
    active.every(Boolean) && await fill() === 'currentColor' &&
    await evaluate("document.querySelectorAll('.bili-tri-celebrate').length === 3") &&
    pendingCommands.join() === 'coin_set,fav_set,like_set')
  await mouse('mouseReleased', likePoint)
  await settle('like_set')
  await settle('fav_set')
  await releaseRelations()
  const afterRelation = await reactions()
  check(`旧查询返回后已确认的收藏和待确认的投币仍点亮（${afterRelation.join()}）`, afterRelation.every(Boolean))
  await settle('coin_set', '服务端未确认投币')
  check('投币失败只回滚投币，点赞和收藏仍有效',
    await waitFor("document.body.innerText.includes('未确认：投币')") &&
    (await reactions()).join() === 'true,false,true' && await fill() === 'none' &&
    (await counts()).map((count, index) => count - initial[index]).join() === '1,0,1')

  await mouse('mousePressed', likePoint)
  await sleep(800)
  check('再次三连只补缺少的两枚币',
    await evaluate("smokeReactions.length === 1 && smokeReactions[0].command === 'coin_set' && smokeReactions[0].args.count === 2"))
  await mouse('mouseReleased', likePoint)
  await settle('coin_set')
  check('补投完成后保留全部图标和对应计数',
    await waitFor("document.body.innerText.includes('点赞、投币、收藏都已确认')") &&
    (await reactions()).every(Boolean) && await fill() === 'currentColor' &&
    (await counts()).map((count, index) => count - initial[index]).join() === '1,2,1')

  const tap = async (point = likePoint) => {
    await mouse('mousePressed', point)
    await mouse('mouseReleased', point)
  }
  await tap()
  await tap()
  assert(await settle('like_set', '过期的取消点赞回执'), '取消点赞请求未发出')
  check('连续点赞时旧请求失败不会回滚较新的点赞或弹提示',
    await waitFor("smokeReactions.some(entry => entry.command === 'like_set' && entry.args.liked)") &&
    (await reactions())[0] && (await counts())[0] === initial[0] + 1 &&
    !await evaluate("document.body.innerText.includes('过期的取消点赞回执')"))
  await settle('like_set')

  await tap()
  assert(await waitFor("smokeReactions.some(entry => entry.command === 'like_set' && !entry.args.liked)"))
  await settle('like_set')
  await tap()
  assert(await waitFor("smokeReactions.some(entry => entry.command === 'like_set' && entry.args.liked)"))
  await mouse('mousePressed', likePoint)
  await sleep(800)
  await mouse('mouseReleased', likePoint)
  await settle('like_set', '单击点赞未确认')
  const retry = await waitFor("smokeReactions.some(entry => entry.command === 'like_set' && entry.args.liked)")
  check('三连遇到待确认点赞，原请求失败后仍补交点赞', retry &&
    (await reactions())[0] && (await counts())[0] === initial[0] + 1)
  if (retry) await settle('like_set', '三连点赞未确认')
  check('三连补交点赞失败时恢复图标和计数，只确认投币和收藏',
    await waitFor("document.body.innerText.includes('未确认：点赞') && document.body.innerText.includes('已确认：投币、收藏')") &&
    (await reactions()).join() === 'false,true,true' && (await counts())[0] === initial[0])

  await evaluate(`document.querySelectorAll('button[aria-label="关闭提示"]').forEach(button => button.click())`)
  await tap()
  assert(await waitFor("smokeReactions.some(entry => entry.command === 'like_set' && entry.args.liked)"))
  await mouse('mousePressed', likePoint)
  await sleep(800)
  await mouse('mouseReleased', likePoint)
  const reportedEarly = await evaluate("document.body.innerText.includes('点赞、投币、收藏都已确认')")
  await settle('like_set')
  check('单击点赞确认后，三连报告完成且不重复提交点赞',
    !reportedEarly && await waitFor("document.body.innerText.includes('点赞、投币、收藏都已确认')") &&
    await evaluate('smokeReactions.length === 0') && (await reactions()).every(Boolean))

  const root = "document.querySelector('[data-comment-id=\"1\"]')"
  assert(await waitFor(`!!${root}`), '没有热评夹具')
  check('标题、简介和根评论正文可以划选复制', await evaluate(`[
    document.querySelector('.watch-head h1'),
    document.querySelector('.watch-details p.selectable'),
    ${root}.querySelector('p'),
  ].every(element => element && getComputedStyle(element).userSelect === 'text')`))
  await viewport(480)
  check('窄窗评论作者行仍显示完整作者名，互动移至正文下方', await evaluate(`(() => {
    const comment = ${root}
    const byText = (text) => [...comment.querySelectorAll('button')].find(button => button.textContent === text)
    const body = comment.querySelector('p')
    const author = comment.querySelector('button[title^="看 "]')
    const like = comment.querySelector('button[aria-label="点赞"]')
    return author.scrollWidth <= author.clientWidth &&
      author.parentElement.children.length > 1 &&
      !author.parentElement.contains(like) && !author.parentElement.innerText.includes('IP属地') &&
      like.parentElement.parentElement.innerText.includes('IP属地：上海') &&
      like.getBoundingClientRect().top >= body.getBoundingClientRect().bottom &&
      byText('回复').getBoundingClientRect().top >= body.getBoundingClientRect().bottom
  })()`))
  await viewport(1440)

  const submit = async (comment, text) => {
    await evaluate(`[...${comment}.querySelectorAll('button')].find(button => button.textContent === '回复').click()`)
    assert(await waitFor("document.activeElement?.tagName === 'TEXTAREA'"), '回复输入框没有获得焦点')
    await send('Input.insertText', { text })
    await evaluate("document.querySelector('#watch-comments button[aria-label=\"发送\"]').click()")
    assert(await waitFor("!!document.querySelector('#watch-comments textarea[aria-label=\"发评论\"]')"), '提交回复后输入框未收起')
  }
  check('提交前热评已有三条预览回复',
    await evaluate(`${root}.querySelectorAll(':scope > ul > [data-comment-depth="1"]').length === 3`))
  await submit(root, '第四条预览仍可见')
  check('三条预览之后的新回复仍显示在原楼',
    await evaluate(`${root}.innerText.includes('第四条预览仍可见')`))
  await submit(root, '展开后加载的自有回复')

  const open = `[...${root}.querySelectorAll('button')].find(button => button.textContent.includes('条回复'))`
  assert(await evaluate(`!!${open}`), '热评缺少展开入口')
  await evaluate(`${open}.click()`)
  const expanded = `${root}.querySelector('[data-comment-id="r1"]')`
  const expandedReady = await waitFor(`!!${expanded}`, 1000)
  const newReply = '展开后回复楼中楼'
  if (expandedReady) await submit(expanded, newReply)
  check('展开后回楼中楼，新回复保留在已展开的列表',
    expandedReady && await evaluate(`${root}.innerText.includes(${JSON.stringify(newReply)})`))

  const nested = `${expanded}.querySelector('[data-comment-depth="2"]')`
  assert(await waitFor(`!!${nested}`), '展开后未载入第二层回复')
  const nestedId = await evaluate(`${nested}.dataset.commentId`)
  await evaluate(`[...${nested}.querySelectorAll('button')].find(button => button.textContent === '删除').click()`)
  check('删除深层回复后移除原行，展开列表和其他回复仍可见',
    await waitFor(`!!${expanded} && !${root}.querySelector('[data-comment-id="${nestedId}"]')`) &&
    await evaluate(`${root}.innerText.includes(${JSON.stringify(newReply)})`))

  const removedText = expandedReady ? newReply : '第四条预览仍可见'
  const row = `[...${root}.querySelectorAll('[data-comment-depth="1"]')].find(element =>
    element.querySelector('p').textContent.includes(${JSON.stringify(removedText)}))`
  const beforeDelete = await evaluate(`(() => {
    const comment = ${row}
    if (!comment) return null
    const scroller = comment.closest('[data-scroll-root]')
    comment.scrollIntoView({ block: 'center' })
    return { top: scroller.scrollTop, loads: smokeCommentsLoads }
  })()`)
  if (beforeDelete) await evaluate(`[...${row}.querySelectorAll('button')].find(button => button.textContent === '删除').click()`)
  check('删除只移除目标回复，保留评论列表和滚动位置', beforeDelete && await waitFor(`!${row}`) &&
    await evaluate(`document.querySelector('[data-scroll-root]').scrollTop >= ${beforeDelete.top} - 55 &&
      ${beforeDelete.top} > 100 && smokeCommentsLoads === ${beforeDelete.loads} && !!${root}`))

  const ownRoot = '浏览器冒烟根评论'
  const ownRow = `[...document.querySelectorAll('[data-comment-depth="0"]')].find(element =>
    element.querySelector('p').textContent === ${JSON.stringify(ownRoot)})`
  await evaluate("document.querySelector('#watch-comments textarea').focus()")
  await send('Input.insertText', { text: ownRoot })
  await evaluate("document.querySelector('#watch-comments button[aria-label=\"发送\"]').click()")
  assert(await waitFor(`!!${ownRow}`), '发出的根评论未出现')
  const loads = await evaluate('smokeCommentsLoads')
  await evaluate(`[...${ownRow}.querySelectorAll('button')].find(button => button.textContent === '删除').click()`)
  check('删除根评论后原有列表保留且不重取评论', await waitFor(`!${ownRow}`) &&
    await evaluate(`smokeCommentsLoads === ${loads} && !!${root}`))

  const emoji = "document.querySelector('#watch-comments button[aria-label=\"表情\"]')"
  await evaluate(`${emoji}.click()`)
  const opened = await waitFor(`${emoji}.getAttribute('aria-expanded') === 'true'`)
  await evaluate(`document.querySelector('#watch-comments h3').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }))`)
  check('点击表情浮层外部即关闭', opened && await waitFor(`${emoji}.getAttribute('aria-expanded') === 'false'`))
  await evaluate(`if (${emoji}.getAttribute('aria-expanded') === 'false') ${emoji}.click()`)
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  check('Escape 关闭表情浮层', await waitFor(`${emoji}.getAttribute('aria-expanded') === 'false'`))

  for (const likeConfirmed of [false, true]) {
    await openWatch([false, true, 1])
    const point = await reactionPoint()
    await tap(point)
    assert(await waitFor("smokeReactions.some(entry => entry.command === 'like_set' && entry.args.liked)"), '点赞请求未发出')
    if (likeConfirmed) {
      assert(await settle('like_set'), '点赞请求未确认')
      await afterPaint()
    }
    await releaseRelations()
    const timing = likeConfirmed ? '点赞确认后' : '点赞等待确认时'
    const active = await reactions()
    check(`${timing}，旧查询仍同步投币和收藏，点赞保持点亮（${active.join()}）`, active.every(Boolean))
    if (!likeConfirmed) {
      assert(await settle('like_set'), '点赞请求未确认')
      await afterPaint()
    }
    await mouse('mousePressed', point)
    assert(await waitFor("smokeReactions.some(entry => entry.command === 'coin_set')"), '后续三连没有投币请求')
    await mouse('mouseReleased', point)
    const writes = await evaluate('smokeReactions.map(({ command, args }) => ({ command, count: args.count }))')
    check(`${timing}，随后三连只补一枚币（${JSON.stringify(writes)}）`,
      writes.length === 1 && writes[0].command === 'coin_set' && writes[0].count === 1)
    await settle('coin_set')
  }

  await openWatch([false, true, 0])
  await evaluate(`${buttons}[1].click()`)
  const coin = "[...document.querySelectorAll('button')].find(button => button.textContent.trim() === '投 1 枚')"
  assert(await waitFor(`!!${coin}`), '投币面板未打开')
  await evaluate(`${coin}.click()`)
  assert(await waitFor("smokeReactions.some(entry => entry.command === 'coin_set' && entry.args.also_like)"), '未提交同时点赞的投币请求')
  assert(await settle('coin_set'), '投币请求未确认')
  assert(await waitFor("document.body.innerText.includes('同时点了个赞')"), '投币成功提示未显示')
  await releaseRelations()
  const afterCoin = await reactions()
  check(`投币同时点赞后，旧查询仍同步收藏，点赞和投币保持点亮（${afterCoin.join()}）`, afterCoin.every(Boolean))

  web.searchParams.set('favThree', '1')
  await openWatch([true, false, 1])
  await evaluate(`${buttons}[2].click()`)
  const folder = "[...document.querySelectorAll('[role=dialog] button')].find(button => button.textContent.includes('空收藏夹'))"
  assert(await waitFor(`!!${folder}`), '指定收藏夹未显示')
  await evaluate(`${folder}.click()`)
  assert(await waitFor("smokeReactions.some(entry => entry.command === 'fav_set' && entry.args.folder_id === 3)"), '未提交指定收藏夹的请求')
  assert(await settle('fav_set'), '收藏请求未确认')
  assert(await waitFor("document.body.innerText.includes('已收进所选收藏夹')"), '收藏成功提示未显示')
  await releaseRelations()
  const afterFav = await reactions()
  check(`收藏到指定文件夹后，旧查询仍同步点赞和投币，收藏保持点亮（${afterFav.join()}）`, afterFav.every(Boolean))

  console.log(`${passed} 项通过，${failed} 项失败`)
  assert.equal(failed, 0)
} finally {
  process.off('SIGINT', onSigint)
  process.off('SIGTERM', onSigterm)
  socket?.close()
  await terminateChrome()
  try { rmSync(profile, { recursive: true, force: true }) } catch { /* ignore */ }
}
