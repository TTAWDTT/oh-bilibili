export async function checkMediaControls(page, web, wait, check) {
  await page.viewport(380, 800)
  await page.evaluate(`location.href = ${JSON.stringify(web)}`)
  await wait("!!document.querySelector('[data-track-card]')")
  const keys = await page.evaluate(`(async () => {
    const { CATALOG } = await import('/src/shared/lib/mockCatalog.ts')
    const { usePlayerStore } = await import('/src/features/player/playerStore.ts')
    const keys = CATALOG.slice(0, 3).map(track => track.key)
    await usePlayerStore.getState().playContext(keys, 0)
    return keys
  })()`)
  const bar = "document.querySelector('.media-bar')?.closest('section')"
  const btn = (name) => `(${bar})?.querySelector('button[aria-label="${name}"]')`
  await wait(btn('暂停'))
  const inside = await page.evaluate(`['上一首','暂停','下一首','静音','播放队列'].every(name => {
    const r = (${bar}).querySelector('[aria-label="' + name + '"]')?.getBoundingClientRect()
    return r?.width >= 28 && r.left >= 0 && r.right <= innerWidth
  })`)
  check('380 像素底栏内可直接暂停、切歌、调音量和打开队列', inside)
  await page.evaluate(`${btn('下一首')}.click()`)
  const current = "(await (await import('/src/shared/lib/ipc.ts')).playerState())"
  await wait(`(async() => ${current}.track.key === ${JSON.stringify(keys[1])})()`)
  await page.evaluate(`${btn('上一首')}.click()`)
  await wait(`(async() => ${current}.track.key === ${JSON.stringify(keys[0])})()`)
  check('底栏上一首、下一首按原队列顺序播放', true)

  await page.evaluate(`${btn('静音')}.focus()`)
  const panel = `(${bar}).querySelector('[data-volume-panel]')`
  const slider = `(${panel}).querySelector('[role=slider]')`
  const pos = await page.evaluate(`(() => {
    const r = ${btn('静音')}.getBoundingClientRect()
    return {x:r.x+r.width/2,y:r.y+r.height/2}
  })()`)
  await page.mouseEvent({type: 'mouseMoved', ...pos})
  const rail = await page.evaluate(`(() => {
    const r = (${slider}).firstElementChild.getBoundingClientRect()
    return {left:r.x,width:r.width,y:r.y+r.height/2}
  })()`)
  const at = ratio => ({ x: rail.left + rail.width * ratio, y: rail.y })
  await page.mouseEvent({type:'mousePressed', button:'left', buttons:1, ...at(0.6)})
  await page.mouseEvent({type:'mouseMoved', button:'left', buttons:1, ...at(0.32)})
  await wait(`(async() => Math.abs(${current}.volume - .32) < .02)()`)
  check('按住滑块拖动时声音已随手势改变', true)
  await page.mouseEvent({type:'mouseReleased', button:'left', ...at(0.32)})
  const saved = await page.evaluate(`(async() => ${current}.volume)()`)
  await page.evaluate(`${btn('静音')}.click()`)
  await wait(`(async() => ${current}.volume === 0)()`)
  await page.evaluate("document.activeElement?.blur()")
  await page.keyEvent({type:'keyDown', key:'m', code:'KeyM', windowsVirtualKeyCode:77})
  await page.keyEvent({type:'keyUp', key:'m', code:'KeyM', windowsVirtualKeyCode:77})
  await wait(`(async() => Math.abs(${current}.volume - ${saved}) < .001)()`)
  check('按钮静音后，M 键恢复拖动前设置的音量', saved > .29 && saved < .35)
  await page.evaluate(`${btn('打开播放舞台')}.click()`)
  await wait("document.querySelector('.stage .media-stage')")
  check('舞台播放与切歌键具有独立的大点击区域', await page.evaluate(`(() => {
    const buttons = Array.from(document.querySelectorAll('.stage .media-transport-core button'))
    return buttons.length === 3 && buttons.every(b => b.getBoundingClientRect().width >= 40)
  })()`))
  await page.evaluate(`location.href = ${JSON.stringify(web + '?multiP=1&commentJumps=1')}`)
  await wait("document.querySelector('[data-track-card]')")
  await page.evaluate("import('/src/features/watch/shaka.ts').then(m => m.ensureShakaLoaded())")
  await page.evaluate("window.shaka.Player.prototype.load = async () => {}; document.querySelector('[data-track-card] button[aria-label^=观看]').click()")
  const watch = "document.querySelector('[data-watch-controls]')"
  await wait(`(${watch})?.querySelector('button[aria-label=字幕]')`)
  await page.evaluate(`(${watch}).querySelector('button[aria-label=暂停]')?.click(); (${watch}).querySelector('button[aria-label=字幕]').click()`)
  await page.clickExactText('中文（中国）')
  await wait("document.querySelector('.watch-subtitle')")
  for (const width of [320, 380]) {
    await page.viewport(width, 800)
    const mute = `(${watch}).querySelector('.media-volume button')`
    const pointer = await page.evaluate(`(() => { const r = ${mute}.getBoundingClientRect(); return { x:r.x+r.width/2, y:r.y+r.height/2 } })()`)
    await page.mouseEvent({type: 'mouseMoved', ...pointer})
    const watchPanel = `(${watch}).querySelector('[data-volume-panel]')`
    await wait(`getComputedStyle(${watchPanel}).visibility === 'visible'`)
    for (const [key, expected] of [['Home', 0], ['End',100]]) {
      await page.evaluate(`(${watchPanel}).querySelector('[role=slider]').dispatchEvent(new KeyboardEvent('keydown',{key:${JSON.stringify(key)},bubbles:true}))`)
      await wait(`(${watchPanel}).querySelector('[role=slider]').getAttribute('aria-valuenow') === '${expected}'`)
      check(`${width} 像素下音量 ${expected}% 的游标完整可见`, await page.evaluate(`(() => {
        const popup = ${watchPanel}.getBoundingClientRect(), thumb = ${watchPanel}.querySelector('[data-slider-thumb]').getBoundingClientRect()
        const frame = document.querySelector('[data-watch-player]').getBoundingClientRect()
        return thumb.left >= popup.left && thumb.right <= popup.right && popup.left >= frame.left && popup.right <= frame.right
      })()`))
    }
    if (width === 380) {
      await page.evaluate(`(${watchPanel}).querySelector('[role=slider]').focus()`)
      await page.keyEvent({type:'keyDown', key:'Tab', code:'Tab', windowsVirtualKeyCode:9})
      await page.keyEvent({type:'keyUp', key:'Tab', code:'Tab', windowsVirtualKeyCode:9})
      check('窄窗可用 Tab 进入单色的声音设置', await page.evaluate(`(() => {
        const button = (${watchPanel}).querySelector('button[aria-label="声音设置"]')
        return document.activeElement === button && getComputedStyle(button).visibility === 'visible'
          && !!button.querySelector('svg') && !button.querySelector('img')
      })()`))
    }
    check(`${width} 像素下字幕避开时间轴，并保留切集和全屏`, await page.evaluate(`(() => {
      const row = ${watch}.getBoundingClientRect(), frame = document.querySelector('[data-watch-player]').getBoundingClientRect()
      const caption = document.querySelector('.watch-subtitle').getBoundingClientRect(), slider = document.querySelector('.watch-timeline').getBoundingClientRect()
      return caption.top >= frame.top && caption.bottom <= slider.top && ['下一 P','全屏'].every(name => {
        const r = (${watch}).querySelector('button[aria-label="'+name+'"]').getBoundingClientRect()
        return r.width >= 24 && r.left >= row.left && r.right <= row.right + 1
      })
    })()`))
  }

}
