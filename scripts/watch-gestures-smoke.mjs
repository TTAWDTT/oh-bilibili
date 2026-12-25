import { setTimeout as sleep } from 'node:timers/promises'

export async function checkWatchGestures(page, web, wait, check) {
  const q = selector => `document.querySelector(${JSON.stringify(selector)})`
  const video = q('[data-watch-player] video')
  const frame = q('[data-watch-player]')
  const slider = q('[aria-label="播放进度"]')
  const notice = q('.watch-feedback')
  const probe = 'window.__ohBilibiliWatch.state()'
  const state = 'window.gesturePlayer.getState().snapshot'
  const center = element => page.evaluate(`(() => {
    const r = ${element}.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })()`)
  const mouse = (type, point, count = 1, button = 'left') => page.mouseEvent({
    type, ...point, button, buttons: type === 'mousePressed' ? (button === 'left' ? 1 : 2) : 0, clickCount: count,
  })
  const tap = async (point, count = 1) => {
    await mouse('mousePressed', point, count)
    await mouse('mouseReleased', point, count)
  }
  const key = (type, code = 'ArrowRight') => page.keyEvent({ type, code, key: code, windowsVirtualKeyCode: code === 'Escape' ? 27 : 39 })
  const click = async (el) => {
    await wait(el)
    await page.evaluate(`(${el}).click()`)
  }
  await page.viewport(1320, 900)
  await page.evaluate(`location.href = ${JSON.stringify(web + '?seasonNone=1&commentJumps=1')}`)
  await wait(`${q('[data-track-card]')}`)
  await page.evaluate(`import('/src/features/watch/shaka.ts').then(m => m.ensureShakaLoaded())`)
  await page.evaluate(`window.shaka.Player.prototype.load = async function () {}`)
  await click(q('[data-track-card] button[aria-label^="听"]'))
  await click(q('[data-track-card] button[aria-label^="观看"]'))
  await wait(`window.__ohBilibiliWatch?.state().ready && ${video}`)
  await page.evaluate(`(async () => {
    const {usePlayerStore} = await import('/src/features/player/playerStore.ts')
    window.gesturePlayer = usePlayerStore
    window.gesturePhases = []
    usePlayerStore.subscribe((s, p) => {
      if (s.snapshot?.phase !== p.snapshot?.phase) window.gesturePhases.push(s.snapshot?.phase)
    })
    await usePlayerStore.getState().setSpeed(1.25)
  })()`)
  await wait(`${state}.phase === 'playing'`)
  const point = await center(video)
  await tap(point)
  check('单击先等双击判定', await page.evaluate(`${state}.phase === 'playing'`))
  await wait(`${state}.phase === 'paused' && ${notice}?.textContent === '暂停'`)
  check('单击只暂停一次并显示中央提示', await page.evaluate(`window.gesturePhases.join() === 'paused'`))
  await tap(point)
  await wait(`${state}.phase === 'playing' && ${notice}?.textContent === '播放'`)
  await page.evaluate('window.gesturePhases.length = 0')
  await tap(point)
  await sleep(450)
  await tap(point, 2)
  await wait(`${frame}.dataset.watchCinema === 'true'`)
  await sleep(480)
  check('双击进影院时声音始终在播放', await page.evaluate(`${state}.phase === 'playing' && window.gesturePhases.length === 0`))
  await click(q('button.watch-cinema-exit'))
  await wait(`${frame}.dataset.watchCinema === 'false'`)
  const v = await center(video)
  await mouse('mousePressed', v)
  await wait(`${state}.speed === 2 && ${notice}?.textContent === '2 倍速'`)
  await mouse('mouseReleased', v)
  await wait(`${state}.speed === 1.25`)
  await sleep(480)
  check('画面长按松手恢复 1.25 倍且播放不中断', await page.evaluate(`${state}.phase === 'playing' && window.gesturePhases.length === 0`))
  await mouse('mousePressed', v)
  await wait(`${state}.speed === 2`)
  await page.mouseEvent({type:'mouseMoved', x: 2, y: 2, buttons: 1})
  await wait(`${state}.speed === 1.25`)
  await mouse('mouseReleased', {x: 2,y: 2})
  check('长按时移出画面也会复原', true)
  await mouse('mousePressed', v, 1, 'right')
  await mouse('mouseReleased', v, 1, 'right')
  await wait(q('[data-shot-menu]'))
  check('右键保留播放菜单', true)
  await tap(await center(q('[data-watch-controls] [aria-label="暂停"]')))
  await wait(`!${q('[data-shot-menu]')} && ${state}.phase === 'paused'`)
  await page.evaluate('document.activeElement.blur()')
  const before = await page.evaluate(`${state}.position_ms`)
  await key('keyDown')
  await key('keyUp')
  await wait(`${notice}?.textContent === '+5 秒'`)
  check('轻点右键精确前进五秒', Math.abs((await page.evaluate(`${probe}.lastSeek`)) - before - 5000) < 150)
  const jumped = await page.evaluate(`${probe}.lastSeek`)
  await key('keyDown')
  await wait(`${state}.speed === 2`)
  await key('keyUp')
  await wait(`${state}.speed === 1.25`)
  check('长按右键松开恢复倍速和暂停，进度不动', await page.evaluate(`${state}.phase === 'paused' && ${probe}.lastSeek === ${jumped}`))
  const volume = await page.evaluate(`${state}.volume`)
  await page.mouseEvent({type:'mouseWheel', ...v, deltaX:0, deltaY:100})
  await wait(`${notice}?.querySelector('.watch-feedback-volume')`)
  const quieter = await page.evaluate(`${state}.volume`)
  check('画面内滚轮调低 5% 音量', Math.abs(volume - quieter - .05) < .001)
  await page.mouseEvent({type:'mouseWheel', ...await center(slider), deltaX:0, deltaY:-100})
  await wait(q('[aria-label="恢复全片时间轴"]'))
  check('进度条上的滚轮仍缩放时间轴', await page.evaluate(`${state}.volume === ${quieter}`))
  await click(q('[aria-label="恢复全片时间轴"]'))
  await wait(`!${q('[aria-label="恢复全片时间轴"]')} && ${slider}.querySelector('[aria-label="副歌"]')`)
  const coordinates = await page.evaluate(`(() => {
    const r = ${slider}.getBoundingClientRect()
    return {left:r.x, width:r.width, y:r.y + r.height / 2, duration:${probe}.duration}
  })()`)
  const at = ms => ({x: Math.round(coordinates.left + ms / coordinates.duration * coordinates.width), y: coordinates.y})
  const drag = async (from, to) => {
    await mouse('mousePressed', at(from))
    await page.mouseEvent({type:'mouseMoved', ...at(to), button:'left', buttons:1, pointerType:'mouse'})
    await mouse('mouseReleased', at(to))
  }
  const near = 15000 + 2 * coordinates.duration / coordinates.width
  await drag(5000, near)
  const snapped = await page.evaluate(`${probe}.lastSeek`)
  check(`拖到章节附近吸附到 15 秒，实际 ${snapped} 毫秒`, snapped === 15000)
  await tap(at(near))
  const clicked = await page.evaluate(`${probe}.lastSeek`)
  check('直接点章节旁仍能落在准确位置', clicked > 15000 && Math.abs(clicked - near) <= coordinates.duration / coordinates.width)
  await drag(5000, 19500)
  const far = await page.evaluate(`${probe}.lastSeek`)
  check('拖到章节以外不吸附', Math.abs(far - 19500) <= coordinates.duration / coordinates.width)
  await click(q('.watch-dm-toggle'))
  await wait(`${notice}?.textContent.startsWith('弹幕')`)
  check('弹幕开关共用同一个中央提示且不拦指针', await page.evaluate(`getComputedStyle(${notice}).pointerEvents === 'none'`))
  await wait(`!${notice}`)
  const comments = q('#watch-comments')
  await page.evaluate(`${comments}.scrollIntoView({ block: 'start' })`)
  const body = await page.evaluate(`(()=>{const r=${comments}.getBoundingClientRect(); return { x:r.left+r.width/2, y:Math.max(20,r.top)+40 }})()`)
  await page.mouseEvent({type:'mouseWheel', ...body, deltaX:0, deltaY:100})
  check('评论里滚动保留原音量', await page.evaluate(`${state}.volume === ${quieter}`))
  await page.evaluate(`${video}.scrollIntoView({ block: 'center' })`)
  for (const width of [380, 420, 700, 1320]) {
    await page.viewport(width, 860)
    const fit = await page.evaluate(`(() => {
      const r = ${frame}.getBoundingClientRect()
      const row = ${q('[data-watch-controls]')}
      return row.scrollWidth <= row.clientWidth + 1 && ['播放','下一 P','静音','字幕','播放设置','全屏'].every(name => {
        const b = ${frame}.querySelector('button[aria-label="' + name + '"]')?.getBoundingClientRect()
        return b && b.width > 0 && b.left >= r.left - 1 && b.right <= r.right + 1
      })
    })()`)
    check(`${width} 像素宽直接可用播放、切集、音量、字幕和全屏`, fit)
  }
  await page.viewport(420, 820)
  await page.evaluate(`document.activeElement.blur()`)
  const cinemaPoint = await center(video)
  await tap(cinemaPoint)
  await tap(cinemaPoint, 2)
  await wait(`${frame}.dataset.watchCinema === 'true'`)
  check('窄窗影院里控制条、弹幕和选集都可见', await page.evaluate(`(() => {
    const row = ${q('[data-watch-controls]')}
    return row.scrollWidth <= row.clientWidth + 1 && ['选集', '字幕', '全屏'].every(label =>
      row.querySelector('button[aria-label="' + label + '"]')?.offsetWidth > 0) &&
      row.querySelector('.watch-dm-toggle').offsetWidth > 0
  })()`))
  await click(q('button.watch-cinema-exit'))
  await page.viewport(1320, 900)
  await click(q('[data-watch-controls] [aria-label="播放设置"]'))
  await wait(q('.watch-settings'))
  check('截图、循环、音效归入播放设置', await page.evaluate(`['截图','单集循环','音量一致','人声优先'].every(text => ${q('.watch-settings')}.textContent.includes(text))`))
  await key('keyDown','Escape')
  await key('keyUp','Escape')
  await page.clickText('听视频')
  const bar = q('.media-bar')
  const speedButton = q('section button[aria-label^="播放倍速"]')
  await wait(bar)
  await click(speedButton)
  const panel = q('[role="dialog"][aria-label="播放倍速"]')
  await wait(panel)
  check('底栏倍速面板贴在触发按钮上方', await page.evaluate(`(() => {
    const p=${panel}.getBoundingClientRect(), b=${speedButton}.getBoundingClientRect()
    return Math.abs(p.bottom - b.top) <= 10 && p.left <= b.right && p.right >= b.left
  })()`))
  await click(`[...${panel}.querySelectorAll('button')].find(b => b.textContent.trim() === '1.5x')`)
  await wait(`${state}.speed === 1.5 && !${panel}`)
  check('选中 1.5 倍直接生效且焦点回到按钮', await page.evaluate(`document.activeElement === ${speedButton}`))
  await click(speedButton)
  await key('keyDown','Escape')
  await key('keyUp','Escape')
  await wait(`!${panel}`)
  check('Esc 收起倍速面板并还回焦点', await page.evaluate(`document.activeElement === ${speedButton}`))
}
