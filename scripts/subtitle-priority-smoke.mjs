export async function checkSubtitlePriority(page, web, wait, check) {
  const layer = "document.querySelector('.video-danmaku')"
  const caption = "document.querySelector('.watch-subtitle span')"
  const settings = "document.querySelector('button[aria-label=弹幕设置]')"
  const option = "[...document.querySelectorAll('button[role=switch]')].find(b=>b.textContent.trim()==='弹幕优先')"
  const mask = `getComputedStyle(${layer}).maskImage`
  const overlap = `(() => {
    const c=${caption}.getBoundingClientRect()
    return [...${layer}.querySelectorAll('.danmaku-pinned')].filter(el=>{
      const r=el.getBoundingClientRect()
      return r.top<c.bottom && r.bottom>c.top && r.left<c.right && r.right>c.left
    }).length
  })()`
  const click = async (expr) => { await wait(expr); await page.evaluate(`(${expr}).click()`) }
  const setPriority = async (expected) => {
    await click(settings)
    await click(option)
    await wait(`(${option}).getAttribute('aria-checked') === '${expected}'`)
    await click("document.querySelector('button[aria-label=关闭弹幕设置]')")
  }
  await page.viewport(1180,800)
  await page.evaluate(`location.href=${JSON.stringify(web+'?subtitlePriority=1&commentJumps=1')}`)
  await wait("document.querySelector('[data-track-card]')")
  await page.evaluate("import('/src/features/watch/shaka.ts').then(m => m.ensureShakaLoaded())")
  await page.evaluate("import('/src/features/player/danmakuSettings.ts').then(m=>m.useDanmakuSettings.getState().patch({area:1,size:13}))")
  await page.evaluate("window.shaka.Player.prototype.load=async()=>{}; document.querySelector('[data-track-card] button[aria-label^=观看]').click()")
  await wait("window.__ohBilibiliWatch?.state().ready")
  await page.evaluate("document.querySelector('[data-watch-player] button[aria-label=播放]')?.click()")
  await wait("window.__ohBilibiliWatch.state().playing")
  await click("document.querySelector('[data-watch-player] button[aria-label=暂停]')")
  await wait("!window.__ohBilibiliWatch.state().playing")
  await page.evaluate("import('/src/features/player/playerStore.ts').then(m=>m.usePlayerStore.getState().seek(1000))")

  await wait(`${layer}.querySelectorAll('.danmaku-pinned').length===5`)
  await click("document.querySelector('[data-watch-player] button[aria-label=字幕]')")
  await page.clickExactText('中文（中国）')
  await wait(`${caption} && ${mask} !== 'none'`)
  check('字幕优先时五条固定弹幕均避开当前字幕', await page.evaluate(`${overlap}===0 && ${layer}.querySelectorAll('.danmaku-pinned').length===5`))
  await setPriority(true)
  check('选择弹幕优先后取消局部衰减并恢复被字幕占住的原轨道', await wait(`${mask}==='none' && ${overlap}>0 && +getComputedStyle(${caption}.parentElement).zIndex < +getComputedStyle(${layer}).zIndex`))
  await setPriority(false)
  check('切回字幕优先会立即避让', await wait(`${mask}!=='none' && ${overlap}===0`))
  await page.viewport(380,680)
  await wait(`window.innerWidth===380 && ${mask}.includes('gradient')`)
  await page.evaluate("import('/src/features/player/playerStore.ts').then(m=>m.usePlayerStore.getState().seek(3500))")
  check('两句之间没有字幕时弹幕正常显示', await wait(`!${caption} && ${mask}==='none'`))
  await page.evaluate("import('/src/features/player/playerStore.ts').then(m=>m.usePlayerStore.getState().seek(5000))")
  check('窄窗多行字幕按实际的上下边缘保护', await wait(`(() => {
    const c=${caption}?.getBoundingClientRect()
    if (!c || c.height<35) return false
    const f=${layer}.getBoundingClientRect()
    const stops=[...${mask}.matchAll(/([-+\\d.]+)px/g)].map(match=>Number(match[1]))
    return Math.abs(stops[4]-(c.top-f.top-10))<1 && Math.abs(stops[6]-(c.bottom-f.top))<1
  })()`))
  await setPriority(true)
  await page.evaluate('location.reload()')
  await wait("document.querySelector('[data-track-card] button[aria-label^=观看]')")
  await page.evaluate("import('/src/features/watch/shaka.ts').then(m => m.ensureShakaLoaded())")
  await page.evaluate("window.shaka.Player.prototype.load=async()=>{}; document.querySelector('[data-track-card] button[aria-label^=观看]').click()")
  await click(settings)
  check('重开时记住用户的弹幕优先选择', await wait(`(${option}).getAttribute('aria-checked')==='true'`))
}
