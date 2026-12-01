export async function checkDiagnostics(page, web, wait, check) {
  const panel = "document.querySelector('[data-playback-diagnostics]')"
  const action = (label) => `[...${panel}.querySelectorAll('button')].find((button) => button.textContent.trim() === ${JSON.stringify(label)})`
  const status = `${panel}?.querySelector('[role=status]')?.textContent`
  const open = async (query) => {
    await page.evaluate(`location.href = ${JSON.stringify(web + query)}`)
    await wait(`location.search === ${JSON.stringify(query)} && document.querySelector('[data-track-card]') && window.shaka?.Player`)
    await page.evaluate(`(() => {
      const proto = window.shaka.Player.prototype
      window.loads = []
      window.variants = [{height:1080, bandwidth:2400000, active:true}, {height:720, bandwidth:1200000, active:false}]
      proto.getVariantTracks = () => window.variants
      proto.selectVariantTrack = (selected) => window.variants.forEach((v) => { v.active = v === selected })
      proto.load = async function(url) { window.playbackTestPlayer = this; window.loads.push(url) }
      document.querySelector('[data-track-card] button[aria-label^="观看"]').click()
    })()`)
    await wait('window.__ohBilibiliWatch?.state().ready')
    await page.evaluate(`document.querySelector('[data-watch-player] button[aria-label="播放"]')?.click()`)
    await wait(`document.querySelector('[data-watch-player] button[aria-label="暂停"]')`)
    await page.evaluate(`document.querySelector('[data-watch-player] button[aria-label="暂停"]').click()`)
    await wait(`!window.__ohBilibiliWatch.state().playing`)
    await page.evaluate(`document.querySelector('video').dispatchEvent(new MouseEvent('contextmenu',{bubbles:true, cancelable:true}))`)
    const option = "[...document.querySelectorAll('[data-shot-menu] button')].find(b => b.textContent.includes('播放诊断'))"
    await wait(option)
    await page.evaluate(`${option}.click()`)
    await wait(panel)
  }
  await page.viewport(1280, 840)
  await open('?commentJumps=1')
  await page.evaluate(`import('/src/features/player/playerStore.ts').then(m => m.usePlayerStore.getState().seek(45000))`)
  await wait('Math.abs(window.__ohBilibiliWatch.state().now - 45000) < 1000')
  await page.evaluate(`${action('换线路')}.click()`)
  await wait("window.loads.at(-1).includes('-backup.mpd') && window.__ohBilibiliWatch.state().ready")
  const opens = "performance.getEntriesByName('comment-page-ready')"
  check('换线路载入不同清单，保留 45 秒与暂停', await page.evaluate(`${opens}.at(-1).detail.at === 45000 && ${opens}.at(-1).detail.paused && ${panel}.textContent.includes('备用线路')`))
  await page.evaluate(`${action('降至 720P')}.click()`)
  check('降档切到实际 720P 轨道，播放位置保留', await page.evaluate(`window.variants.find(v=>v.active).height === 720 && Math.abs(window.__ohBilibiliWatch.state().now - 45000) < 1000`))
  const count = await page.evaluate('window.loads.length')
  await page.evaluate(`${action('重新加载')}.click()`)
  await wait(`window.loads.length > ${count} && window.__ohBilibiliWatch.state().ready`)
  check('重新加载后仍为原线路、分 P、位置和暂停', await page.evaluate(`window.loads.at(-1).includes('-backup.mpd') && ${opens}.at(-1).detail.page === 1 && ${opens}.at(-1).detail.at === 45000 && ${opens}.at(-1).detail.paused`))

  check('重载后仍固定 720P，自动画质不会切回高档', await page.evaluate(`window.variants.find(v => v.active).height === 720 && !window.playbackTestPlayer.getConfiguration().abr.enabled`))

  await page.evaluate(`window.playbackTestPlayer.dispatchEvent(Object.assign(new Event('buffering'),{buffering:true}))`)
  check('没有当前位置的缓冲时显示等待网络', await wait(`${status} === '正在等网络送来画面'`))
  await page.evaluate(`${panel}.querySelector('[aria-label="关闭播放诊断"]').click()`)
  const stalled = "[...document.querySelectorAll('[data-watch-player] button')].find(b => b.textContent.includes('正在等网络送来画面 · 播放诊断'))"
  check('卡住时在画面上直接说明等待网络', await wait(stalled))
  await page.evaluate(`${stalled}.click()`)
  await wait(panel)
  await page.evaluate(`(() => {
    const v = document.querySelector('video')
    window.frames = 100
    window.drops = 0
    Object.defineProperty(v,'buffered',{configurable:true,value:{length:1,start:()=>0,end:()=>v.currentTime+5}})
    v.getVideoPlaybackQuality = () => ({totalVideoFrames:window.frames,droppedVideoFrames:window.drops})
    window.playbackTestPlayer.dispatchEvent(Object.assign(new Event('buffering'),{buffering:false}))
  })()`)
  await wait(`${panel}.textContent.includes('已缓冲 5.0 秒')`)
  await page.evaluate('window.frames += 30; window.drops += 12')
  check('有缓冲且新增丢帧才提示解码跟不上', await wait(`${status}?.includes('解码时持续丢帧')`))
  await wait(`${status} === '播放就绪'`)
  check('历史累计丢帧不会一直报错', await page.evaluate(`${panel}.textContent.includes('已丢 12 帧')`))
  await page.evaluate(`import('/src/features/player/playerStore.ts').then(m=>{
    const store=m.usePlayerStore.getState();store.applySnapshot({...store.snapshot,local:true,phase:'loading'})
  })`)
  check('实际为本地音频时提示读取文件', await wait(`${status} === '正在读取本地音频'`))
  await open('?commentJumps=1&multiP=1')
  await page.evaluate("document.querySelectorAll('[data-watch-pages] ol button')[1].click()")
  await wait(`${opens}.at(-1)?.detail.page === 2 && window.__ohBilibiliWatch.state().ready`)
  await page.evaluate(`document.querySelector('[data-watch-player] button[aria-label="播放"]')?.click()`)
  await wait(`window.__ohBilibiliWatch.state().playing`)
  await page.evaluate(`${action('换线路')}.click()`)
  check('正在换线路时向用户显示该动作', await wait(`${status} === '正在切换线路'`))
  await wait("window.loads.at(-1).includes('-backup.mpd') && window.__ohBilibiliWatch.state().ready")
  check('正在播放的第二 P 换线后继续播放', await page.evaluate(`${opens}.at(-1).detail.page === 2 && !${opens}.at(-1).detail.paused`))
  await open('?singleLine=1')
  check('源站只提供一条线路时隐藏换线路', await page.evaluate(`!${action('换线路')}`))
}
