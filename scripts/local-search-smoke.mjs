export async function checkLocalSearch(page, web, wait, check) {
  const results = "document.querySelector('[data-local-search]')"
  const input = "document.querySelector('input[aria-label=顶栏搜索]')"
  const search = async (word) => {
    await page.evaluate(`(() => { const el=${input}; el.focus(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,${JSON.stringify(word)});el.dispatchEvent(new Event('input',{bubbles:true}));el.form.requestSubmit() })()`)
    await wait(`${results} && document.querySelector('.search-committed-query')?.textContent.includes(${JSON.stringify(word)})`)
  }
  await page.viewport(1200, 800)
  await page.evaluate(`location.href=${JSON.stringify(web+'?loggedIn=1&seasonFollow=1&favThree=1&multiP=1&commentJumps=1')}`)
  await wait("document.querySelector('[data-track-card]') && window.shaka?.Player")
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
