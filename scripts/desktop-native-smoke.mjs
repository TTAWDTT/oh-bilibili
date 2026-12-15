export async function checkDesktopNative(page, web, wait, check) {
  const one = selector => `document.querySelector(${JSON.stringify(selector)})`
  const click = async selector => {
    const node = one(selector)
    await wait(node)
    await page.evaluate(`${node}.focus(); ${node}.click()`)
  }
  const key = async (name, code) => {
    for (const type of ['keyDown', 'keyUp']) {
      const text = type === 'keyDown' && name === 'Enter' ? { text: '\r' } : {}
      await page.keyEvent({ type, key: name, code: name, windowsVirtualKeyCode: code, ...text })
    }
  }
  const menu = '[role="menu"]'
  async function rightClick(selector) {
    await wait(one(selector))
    const point = await page.evaluate(`(async () => {
      const el = ${one(selector)}
      el.scrollIntoView({ block: 'center' })
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      const rect = el.getBoundingClientRect()
      return {x: rect.x + rect.width / 2, y: rect.y + rect.height / 2}
    })()`)
    await page.mouseEvent({type:'mousePressed', button:'right', buttons:2, clickCount:1, ...point})
    await page.mouseEvent({type:'mouseReleased', button:'right', buttons:0, clickCount:1, ...point})
  }
  await page.viewport(1320, 900)
  await page.evaluate(`location.href = ${JSON.stringify(web + '?loggedIn=1')}`)
  const card = '[data-track-card] button'
  await rightClick(card)
  const items = `[...document.querySelectorAll('[role="menuitem"]')].map(b => b.textContent).join('|')`
  check('投稿右键显示观看、听视频、稍后再看', await wait(`${items} === '观看视频|听视频|稍后再看'`))
  check('菜单初始聚焦观看', await page.evaluate(`document.activeElement.textContent === '观看视频'`))
  await key('ArrowDown', 40)
  check('下方向键移动到听视频', await wait(`document.activeElement.textContent === '听视频'`))
  await key('ArrowUp', 38)
  await key('ArrowUp', 38)
  check('上方向键可回绕到最后一项稍后再看', await wait(`document.activeElement.textContent === '稍后再看'`))
  await key('Escape', 27)
  check('Esc 关闭并归还投稿焦点', await wait(`!${one(menu)} && !!document.activeElement.closest('[data-track-card]')`))
  const input = '[aria-label="顶栏搜索"]'
  check('搜索框保留系统编辑菜单', await page.evaluate(`${one(input)}.dispatchEvent(new MouseEvent('contextmenu', {bubbles:true,cancelable:true}))`))
  await rightClick(card)
  await page.evaluate("window.dispatchEvent(new Event('blur'))")
  check('窗口失焦收起菜单', await wait(`!${one(menu)}`))
  await rightClick(card)
  await click('[role="menuitem"]')
  await rightClick('[data-comment-id] [data-comment-text], [data-comment-id] p')
  check('评论可复制和回复', await wait(`${items}.includes('复制评论') && ${items}.includes('回复')`))
  await page.evaluate(`Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })
    document.addEventListener('copy', event => {
      const area = document.activeElement
      window.copiedComment = area.value.slice(area.selectionStart, area.selectionEnd)
      event.preventDefault()
    }, {once:true})`)
  await key('Enter', 13)
  check('备用复制方式保留完整正文，键盘焦点回到评论', await wait(`window.copiedComment && window.copiedComment === document.activeElement.querySelector('[data-comment-text], p')?.textContent && document.activeElement.matches('[data-comment-id]')`))
  await page.evaluate('delete navigator.clipboard')
  await wait("[...document.querySelectorAll('button')].some(b => b.textContent.trim() === '查看对话')")
  await page.clickExactText('查看对话')
  const dialogText = '[role=dialog][aria-label="对话"] li p'
  await rightClick(dialogText)
  await wait(one(menu))
  await key('Escape', 27)
  check('关掉对话内的右键菜单后回到对应评论', await wait(`document.activeElement === ${one(dialogText)}?.closest('li')`))
  const replyPhoto = '[aria-label="查看第 1 张对话图片"]'
  await click(replyPhoto)
  const viewer = one('[role=dialog][aria-label="查看图片"]')
  await wait(viewer)
  await key('Tab', 9)
  await key('Tab', 9)
  check('对话里打开图片后，Tab 能从关闭键继续走到看图工具', await wait(`document.activeElement.closest('.picture-tools') !== null`))
  await key('Escape', 27)
  check('第一次 Esc 回到原对话里的图片', await wait(`!${viewer} && document.activeElement === ${one(replyPhoto)}`))
  await key('Escape', 27)
  check('第二次 Esc 才关闭对话', await wait(`!${one('[role=dialog][aria-label="对话"]')}`))

  await page.clickExactText('曲库')
  await click('#scroll-main button [title="深夜循环"]')
  const trackCover = '[data-row="track"] [data-row="cover"]'
  await rightClick(trackCover)
  await wait(one(menu))
  await key('ArrowDown', 40)
  await key('ArrowDown', 40)
  await wait("document.activeElement?.textContent === '加入歌单'")
  await key('Enter', 13)
  const addTitle = '[role=dialog][aria-label="加入歌单"] h2'
  await rightClick(addTitle)
  check('歌单弹窗内右键不会弹出底下曲目的菜单', await page.evaluate(`!!${one(addTitle)} && !${one(menu)}`))
  await key('Escape', 27)
  check('一次 Esc 关闭歌单弹窗并回到对应曲目', await wait(`!${one(addTitle)} && document.activeElement === ${one(trackCover)}`))

  await click('nav[aria-label="主导航"] button[aria-label^="消息"]')
  await click('nav[aria-label="消息分类"] button[aria-label^="私信"]')
  await click('[data-direct-peer="5000"]')
  const photo = '[aria-label="查看图片消息"]'
  await click(photo)
  const actual = one('img[alt="原图"]')
  check('私信原图使用缩略图对应的文件', await wait(`${actual}?.naturalWidth > 0 && ${actual}.src === ${one(photo + ' img')}.src`))
  const zoom = one('[aria-label="还原图片大小"]')
  await click('[aria-label="放大"]')
  check('放大到 150%', await wait(`${zoom}.textContent === '150%' && ${actual}.style.transform.includes('scale(1.5)')`))
  await click('[aria-label="还原图片大小"]')
  check('还原到 100%', await wait(`${zoom}.textContent === '100%' && ${one('[aria-label="缩小"]')}.disabled`))
  await page.clickExactText('保存原图')
  check('保存后显示原图文件位置', await wait("document.body.innerText.includes('已保存原图') && document.body.innerText.includes('Pictures/oh-bilibili')"))
  await page.viewport(390, 720)
  check('窄窗口内可看到原图及缩放按钮', await page.evaluate(`[...${one('.picture-tools')}.querySelectorAll('button'), ${actual}].every(el => {
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth + 1
  })`))
  for (let step = 0; step < 4; step++) await click('[aria-label="放大"]')
  const point = await page.evaluate(`(() => {
    const r = ${one('.picture-viewport')}.getBoundingClientRect()
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 }
  })()`)
  await page.mouseEvent({type:'mousePressed', ...point, button:'left', buttons:1, clickCount:1})
  await page.mouseEvent({type:'mouseMoved', x:point.x + 45, y:point.y, button:'left', buttons:1})
  await page.mouseEvent({type:'mouseReleased', x:point.x + 45, y:point.y, button:'left', buttons:0, clickCount:1})
  check('放大后拖动能看到原图旁边的内容', await wait(`new DOMMatrix(getComputedStyle(${actual}).transform).m41 > 0`))
  await click('[aria-label="还原图片大小"]')
  check('还原图片时移回中心', await wait(`new DOMMatrix(getComputedStyle(${actual}).transform).m41 === 0`))
  await key('Escape', 27)
  check('退出看图回到同一条消息', await wait(`!${actual} && document.activeElement === ${one(photo)}`))
  await page.viewport(1320, 900)
  await click('nav[aria-label="主导航"] button[aria-label="动态"]')
  await click('button[aria-label="查看第 2 张图片"]')
  const counter = one('.picture-tools .num')
  check('点击动态图组的第二张，图片序号与缩略图相符', await wait(`${counter}?.textContent === '2 / 3' && ${actual}.src === ${one('button[aria-label="查看第 2 张图片"] img[loading="lazy"]')}.src`))
  await key('ArrowRight', 39)
  check('方向键切到下一张', await wait(`${counter}.textContent === '3 / 3'`))
  await click('[aria-label="下一张"]')
  check('最后一张之后回到第一张并还原大小', await wait(`${counter}.textContent === '1 / 3' && ${zoom}.textContent === '100%'`))
  await key('Escape', 27)
}
