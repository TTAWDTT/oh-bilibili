export async function checkLocalSearch(page, web, wait, check) {
  const results = "document.querySelector('[data-local-search]')"
  const input = "document.querySelector('input[aria-label=顶栏搜索]')"
  const search = async (word) => {
    await page.evaluate(`(() => { const el=${input}; el.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(word)});el.dispatchEvent(new Event('input',{bubbles:true}));el.form.requestSubmit() })()`)
    await wait(`${results} && document.querySelector('.search-committed-query')?.textContent.includes(${JSON.stringify(word)})`)
  }
  await page.viewport(1200, 800)
  await page.evaluate(`location.href=${JSON.stringify(web+'?loggedIn=1&seasonFollow=1&favThree=1&multiP=1&commentJumps=1')}`)
  await wait("document.querySelector('[data-track-card]')")
  await page.evaluate("import('/src/features/watch/shaka.ts').then(m => m.ensureShakaLoaded())")
  const track = await page.evaluate("import('/src/shared/lib/mockCatalog.ts').then(m=>m.CATALOG[0])")
  await page.evaluate(`localStorage.setItem(${JSON.stringify('oh-bilibili:watch-note:'+track.key)},'P2 [01:15] 独家实验\\n测量误差'); window.shaka.Player.prototype.load=async()=>{}; ${input}.focus()`)
  await wait("document.querySelector('[data-search-suggest-panel]')")
  await page.clickExactText('搜索本地资料')
  await search('独家实验')
  await wait(`${results}.textContent.includes('收藏 · 长标题')`)
  check('按书签备注能同时找到历史、稍后再看、收藏、追更和笔记来源', await page.evaluate(`['书签','笔记','稍后再看','合集 · 预览合集','历史'].every(label=>${results}.textContent.includes(label))`))
  for (const term of ['01:15', 'P2 [01:15]', '1:15']) {
    await search(term)
    check(`搜「${term}」得到可点的时间码`, await wait(`[...${results}.querySelectorAll('button')].some(b => b.textContent.trim()==='P2 1:15 独家实验')`))
  }
  await search('独家实验')
  await page.clickExactText('P2 1:15 独家实验')
  check('点时间码打开第二 P 的 1:15', await wait("performance.getEntriesByName('comment-page-ready').at(-1)?.detail.at===75000 && performance.getEntriesByName('comment-page-ready').at(-1).detail.page===2"))
  await page.evaluate("import('/src/app/appStore.ts').then(m=>m.useAppStore.getState().goBack())")
  check('看完返回保留本地分类和原来的词', await wait(`${results} && ${input}.value==='独家实验'`))
  await search('收藏 95')
  check('能找出收藏夹第三页的第 95 条', await wait(`${results}.querySelector('article')?.textContent.includes('收藏 95')`))
  await search('收藏')
  const rows = `${results}?.querySelectorAll('article [data-focus-id]')`
  const back = "document.querySelector('button[aria-label=返回][title=返回]')"
  await wait(`${rows}?.length === 30`)
  await page.clickExactText('显示更多')
  await page.clickExactText('显示更多')
  const picked = await page.evaluate(`(() => {
    const row = ${rows}[45]
    row.scrollIntoView({block:'center'})
    return {id: row.dataset.focusId, top: row.getBoundingClientRect().top}
  })()`)
  const target = `document.querySelector(${JSON.stringify('[data-focus-id="' + picked.id + '"]')})`
  await page.evaluate(`${target}.click()`)
  await wait("document.querySelector('[data-watch-player]')")
  await page.evaluate(`${back}.click()`)
  check('本地资料返回保留已展开的 90 条及原结果的焦点和位置', await wait(`${rows}?.length === 90
    && document.activeElement === ${target}
    && Math.abs(${target}.getBoundingClientRect().top - ${picked.top}) < 3`).catch(() => false))
  await search('收藏 95')
  await wait(`${rows}?.length === 1`)
  await search('收藏')
  check('重新提交搜索从首批 30 条开始', await wait(`${rows}?.length === 30`))
  const returnToList = async () => {
    await page.evaluate(`${rows}[8].click()`)
    await wait("document.querySelector('[data-watch-player]')")
    await page.evaluate(`${back}.click()`)
    await wait(`${rows}?.length === 30`)
  }
  await returnToList()
  await page.keyEvent({type:'keyDown', key:'Tab', code:'Tab', windowsVirtualKeyCode:9})
  await page.keyEvent({type:'keyUp', key:'Tab', code:'Tab', windowsVirtualKeyCode:9})
  check('返回后主动按 Tab，焦点留在用户刚选中的控件', await page.evaluate(`(async () => {
    const chosen = document.activeElement
    await new Promise(resolve => setTimeout(resolve, 650))
    return chosen !== document.body && chosen !== ${rows}[8] && chosen === document.activeElement
  })()`))
  await returnToList()
  const point = await page.evaluate(`(() => {
    const rect = ${input}.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })()`)
  await page.mouseEvent({type:'mousePressed', button:'left', clickCount:1, ...point})
  await page.mouseEvent({type:'mouseReleased', button:'left', clickCount:1, ...point})
  check('返回后点击搜索框，可继续输入', await page.evaluate(`(async () => {
    await new Promise(resolve => setTimeout(resolve, 650))
    return document.activeElement === ${input}
  })()`))
  await returnToList()
  await page.mouseEvent({type:'mouseWheel', x:600, y:450, deltaX:0, deltaY:420})
  check('返回后用滚轮继续浏览，页面保留滚动位置', await page.evaluate(`(async () => {
    await new Promise(resolve => setTimeout(resolve, 650))
    return document.activeElement !== ${rows}[8] && document.querySelector('#scroll-main').scrollTop > 300
  })()`))
  await search('下载')
  check('已下载的搜索结果提供本地播放', await wait(`${results}.textContent.includes('播放下载音频')`))
  await page.evaluate("history.replaceState(null,'',location.pathname+'?loggedIn=1&favError=1')")
  await page.clickExactText('同步收藏与稍后再看')
  await wait(`${results}.textContent.includes('同步失败')`)
  await search('收藏 95')
  check('同步中断后旧收藏快照仍可搜索', await wait(`${results}.querySelector('article')?.textContent.includes('收藏 95')`))
  await page.evaluate("import('/src/features/auth/authStore.ts').then(m=>m.useAuthStore.getState().logout())")
  check('退出登录后隐藏该账号的收藏快照', await wait(`${results}?.textContent.includes('本地没有找到') && !${results}.textContent.includes('默认收藏夹')`))
  await page.evaluate(`location.href=${JSON.stringify(web+'?loggedIn=1&favManyFolders=1')}`)
  await wait("document.querySelector('[data-track-card]')")
  await page.evaluate(`${input}.focus()`)
  await page.clickExactText('搜索本地资料')
  await search('收藏夹 101')
  check('完整目录包含第 101 个收藏夹', await wait(`${results}.querySelector('article')?.textContent.includes('收藏夹 101')`))

}
