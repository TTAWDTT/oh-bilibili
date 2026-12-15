import { chooseOption } from './select-option.mjs'
export async function checkLaterOrganizer(page, web, wait, check) {
  const rows = "[...document.querySelectorAll('[data-watchlater-row]')]"
  const btn = (text) => `[...document.querySelectorAll('button')].find(b => b.textContent.trim() === ${JSON.stringify(text)})`
  const click = async (exp) => { await wait(exp); await page.evaluate(`(${exp}).click()`) }
  const select = (label, value) => chooseOption(page, '[role=combobox][aria-label="' + label + '"]', value)
  const visit = async () => {
    await page.evaluate("import('/src/app/appStore.ts').then(m=>m.useAppStore.getState().navigate({kind:'watchLater'}))")
    await wait(`${rows}.length > 0`)
  }
  await page.viewport(1120, 800)
  await page.evaluate(`location.href = ${JSON.stringify(web + '?laterOrganizer=1&multiP=1&seasonNone=1')}`)
  await wait("location.search.includes('laterOrganizer') && document.querySelector('[data-home-recommend]')")
  await page.evaluate("import('/src/shared/lib/mockCatalog.ts').then(({CATALOG}) => { const key = CATALOG[3].key; localStorage.setItem('oh-bilibili:watch-finished:'+key+':1','1'); localStorage.setItem('oh-bilibili:watch-pos:'+key+':2','6000') })")
  await page.evaluate('location.reload()')
  await wait("document.querySelector('[data-home-recommend]')")
  await visit()
  const keys = await page.evaluate(`${rows}.map(row=>row.dataset.watchlaterRow)`)
  check('原清单载入九条，单 P 完播和多 P 部分完播分开', keys.length === 9 && await page.evaluate(
    `${rows}[1].textContent.includes('已看完') && ${rows}[2].textContent.includes('已看完') && !${rows}[0].textContent.includes('已看完')`))
  await page.evaluate("import('/src/shared/lib/mockCatalog.ts').then(m=>{window.laterCatalog=m.CATALOG})")
  await wait("window.laterCatalog?.length > 0")
  check('未知总 P 的旧记录即使 P1 完播也保留', await page.evaluate(`!${rows}[3].textContent.includes('已看完')`))
  const ordered = (by) => page.evaluate(`(() => {
    const records = ${rows}.map(row=>window.laterCatalog.find(item=>item.key===row.dataset.watchlaterRow))
    return records.length === 9 && records.every((item,i)=>i === 0 || (${by}))
  })()`)
  await select('稍后再看排序','up')
  check('UP 主排序',await ordered("records[i-1].artist.localeCompare(item.artist,'zh-CN') <= 0"))
  await select('稍后再看排序','long')
  check('时长从长到短',await ordered("(records[i-1].duration_ms ?? 0) >= (item.duration_ms ?? 0)"))
  await select('稍后再看排序','short')
  check('时长从短到长',await ordered("(records[i-1].duration_ms || Infinity) <= (item.duration_ms || Infinity)"))
  await select('稍后再看排序','added')
  await click(btn('批量整理'))
  const checkbox = (key) => `document.querySelector('[data-watchlater-row="${key}"] input[type=checkbox]')`
  await click(checkbox(keys[0])); await click(checkbox(keys[1]))
  await click(btn('分到清单'))
  await click("document.querySelector('input[aria-label=新清单名称]')")
  await page.cdp('Input.insertText',{text:'课程'})
  await click(btn('保存'))
  await select('待看清单','课程')
  await wait(`${rows}.length === 2`)
  check('命名清单只显示所选两条', await page.evaluate(`${rows}.every(row=>${JSON.stringify(keys.slice(0,2))}.includes(row.dataset.watchlaterRow))`))
  await page.evaluate('location.reload()')
  await wait("document.querySelector('[data-home-recommend]')")
  await visit(); await select('待看清单','课程'); await wait(`${rows}.length === 2`)
  check('重新打开仍可选课程并从其中连续观看',await page.evaluate(`!!${btn('连续观看')} && !${btn('连续观看')}.disabled`))
  await select('待看清单',''); await click(btn('批量整理'))
  await click(btn('清理已看完（2）'))
  await click(btn('取消'))
  check('取消清理保留原九条',await page.evaluate(`${rows}.length === 9`))
  await click(btn('清理已看完（2）')); await click(btn('确认移除'))
  await wait(`${rows}.length === 8`)
  check('远端部分失败时只移除成功项，保留失败项可重试',await page.evaluate(
    `!${checkbox(keys[1])} && ${checkbox(keys[2])}?.checked && !${checkbox(keys[0])}.checked`))
  await click(btn('移除选中（1）')); await click(btn('确认移除'))
  await wait(`${rows}.length === 7`)
  check('重试移除失败项成功，部分观看的视频仍在',await page.evaluate(`!${checkbox(keys[2])} && !!${checkbox(keys[0])}`))
  await select('待看清单','课程')
  await wait(`${rows}.length === 1`)
  check('清理后命名清单同步更新',await page.evaluate(`${rows}[0].dataset.watchlaterRow === ${JSON.stringify(keys[0])}`))
  await click(btn('改名'))
  await wait(`document.querySelector('input[aria-label="清单名称"]')`)
  await page.evaluate(`(() => {
    const input = document.querySelector('input[aria-label="清单名称"]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '精选课')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await click(btn('保存'))
  await wait(`document.querySelector('[role=combobox][aria-label="待看清单"]')?.textContent.includes('精选课')`)
  check('本地待看清单支持改名并保留内容', await page.evaluate(`${rows}.length === 1`))
  await click(btn('删除清单'))
  await wait(`!document.querySelector('[role=combobox][aria-label="待看清单"]') && ${rows}.length === 7`)
  check('删除本地待看清单不删视频且自动切回全部', true)
  // 恢复原测试分组给后续视口校验
  await click(checkbox(keys[0]))
  await click(btn('分到清单'))
  await click("document.querySelector('input[aria-label=新清单名称]')")
  await page.cdp('Input.insertText',{text:'课程'})
  await click(btn('保存'))
  await select('待看清单','课程')
  await wait(`${rows}.length === 1`)
  await page.viewport(380, 720)
  check('窄窗的清单、排序及批量工具留在窗口内',await page.evaluate(
    `[...document.querySelectorAll('main select, #scroll-main select, #scroll-main input[type=checkbox]')].every(el=>{const r=el.getBoundingClientRect();return r.left>=0 && r.right<=innerWidth+1})`))
  await page.viewport(1390, 900)
  await page.evaluate(`(async () => {
    const { mockInvoke } = await import('/src/shared/lib/mock.ts')
    await mockInvoke('import_watch_progress', { legacy: {
      [${JSON.stringify(keys[0])}]: { last_page: 1, parts: [{ page: 1, position_ms: 0, duration_ms: null, finished: true }] }
    } })
    window.shaka.Player.prototype.load = async function(){}
    document.querySelector('[data-watchlater-row] button[aria-label^="观看"]').click()
  })()`)
  await wait("document.querySelector('[data-watch-player]')")
  await wait("document.querySelectorAll('[data-watch-pages] ol button').length === 2")
  await page.evaluate("document.querySelectorAll('[data-watch-pages] ol button')[1].click()")
  await wait("document.querySelector('[data-watch-pages] button[aria-pressed=true]')?.textContent.includes('P2') && window.__ohBilibiliWatch?.state().ready")
  await page.evaluate(`import('/src/features/player/playerStore.ts').then(async ({ usePlayerStore }) => {
    const player = usePlayerStore.getState()
    if (player.snapshot?.phase !== 'playing') await player.toggle()
    await player.seek(usePlayerStore.getState().snapshot.duration_ms - 250)
  })`)
  await wait(`window.__ohBilibiliWatch?.state().playing === false`)
  await visit()
  check('最后一 P 的结束事件发生后才把整个投稿显示为已看完',await page.evaluate(`${rows}.find(row=>row.dataset.watchlaterRow===${JSON.stringify(keys[0])}).textContent.includes('已看完')`))

}
