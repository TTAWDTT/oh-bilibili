export async function checkDownloadSpace(page, web, wait, check) {
  const buttons = text => `[...document.querySelectorAll('button')].find(b => b.textContent.trim()===${JSON.stringify(text)})`
  const click = async element => { await wait(element); await page.evaluate(`(${element}).click()`) }
  const labels = "[...document.querySelectorAll('button[aria-label^=\"文件改名 \"]')].map(el=>el.getAttribute('aria-label'))"
  const field = (label) => `[...document.querySelectorAll('label')].find(el=>el.textContent.includes('${label}')).querySelector('input')`
  const fill = async (selector, value) => page.evaluate(`(() => {
    const input = ${selector}
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '${value}')
    input.dispatchEvent(new Event('input', {bubbles:true}))
  })()`)
  const visit = () => page.evaluate("import('/src/app/appStore.ts').then(m=>m.useAppStore.getState().navigate({kind:'downloads'}))")
  await page.viewport(1040, 720)
  await page.evaluate('location.href=' + JSON.stringify(web))
  await wait("document.querySelector('[data-home-recommend]')")
  await page.evaluate(`(async()=> {
    const {state} = await import('/src/shared/lib/mockEngine.ts')
    state.downloads = ['访谈','教程','动画'].map((title,i)=>({key:'BVSPACE'+i,title,state:'done',progress:1,path:'/preview/'+title+'.m4a',error:null}))
    state.historyPositions = new Map([['BVSPACE0',6000]])
  })()`)
  await visit()
  await wait(`${labels}.length===3 && document.body.innerText.includes('已用')`)
  await click(buttons('大文件优先'))
  check('按实际大小从大到小排列，三条文件都有容量',await wait(`${labels}.join(',')==='文件改名 动画,文件改名 教程,文件改名 访谈' && document.body.innerText.includes('10.6 MiB')`))
  await click("document.querySelector('button[aria-label=\"播放本地音频 教程\"]')")
  check('点击本地播放以当前下载列表建立离线播放队列', await wait(`(() => {
    return import('/src/features/player/playerStore.ts').then(m => {
      const q = m.usePlayerStore.getState().queue
      return q?.items.length === 3 && q.index === 1 && q.items[1]?.key === 'BVSPACE1'
    })
  })()`))
  await click("document.querySelector('button[aria-label=\"文件改名 教程\"]')")
  const filename = "document.querySelector('input[aria-label^=文件名]')"
  await fill(filename, '新课名')
  await click(buttons('保存'))
  check('文件改名保留扩展名并更新路径',await wait("document.body.innerText.includes('/preview/新课名.m4a')"))
  await click(buttons('空间设置'))
  await fill(field('占用上限'), 512)
  await fill(field('追更合集'), 3)
  await click(buttons('保存并清理较早期'))
  check('设置上限后显示已用与 512 MiB 上限',await wait("document.body.innerText.includes('/ 512.0 MiB')"))
  await click(buttons('空间设置'))
  check('重新打开设置保留最近三期',await page.evaluate(`Number((${field('追更合集')}).value) === 3`))
  await click(buttons('取消'))
  await click(buttons('清理听过的文件'))
  check('删除前显示一个有播放进度的文件及真实容量',await wait("document.querySelector('[role=dialog]')?.innerText.includes('1 个有播放进度的文件，共 3.5 MiB')"))
  await click(buttons('取消'))
  check('取消后保留三个文件', await page.evaluate(`${labels}.length===3`))
  await click(buttons('清理听过的文件'))
  await click(buttons('删除文件'))
  check('清理只删除已听过的文件',await wait(`${labels}.length===2 && !${labels}.includes('文件改名 访谈')`))
  await page.viewport(380,720)
  check('380px 下下载工具均在窗口内', await page.evaluate(`[...document.querySelectorAll('#scroll-main button,#scroll-main select')].every(el=>{const b=el.getBoundingClientRect();return b.left>=0 && b.right<=innerWidth+1})`))
  await page.evaluate('location.reload()')
  await wait("document.querySelector('[data-home-recommend]')")
  await visit(); await wait("document.body.innerText.includes('/ 512.0 MiB')")
  check('重启后上限保留', true)
}
