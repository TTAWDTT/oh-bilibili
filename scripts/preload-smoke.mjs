export async function checkPreload(page, web, wait, check) {
  await page.evaluate(`location.href = ${JSON.stringify(web + '?multiP=1&preloadCheck=1')}`)
  await wait("location.search.includes('preloadCheck') && !!document.querySelector('[data-home-recommend]')")
  await page.evaluate("import('/src/app/appStore.ts').then(m => m.useAppStore.getState().navigate({ kind: 'settings' }))")
  const select = 'document.querySelector(\'select[aria-label="下一 P 预加载"]\')'
  await wait(select)
  check('默认仅 Wi-Fi 预加载', await page.evaluate(`(${select}).value === 'wifi'`))
  await page.evaluate(`(${select}).value = 'off'; (${select}).dispatchEvent(new Event('change', {bubbles:true}))`)
  await page.evaluate('location.reload()')
  await wait("!!document.querySelector('#main-content')")
  await page.evaluate("import('/src/app/appStore.ts').then(m => m.useAppStore.getState().navigate({ kind: 'settings' }))")
  await wait(select)
  check('重开保留关闭选择', await page.evaluate(`(${select}).value === 'off'`))
  await page.evaluate("import('/src/app/appStore.ts').then(m => m.useAppStore.getState().navigate({ kind: 'home' }))")
  await wait("window.shaka?.Player && !!document.querySelector('[data-track-card] button[aria-label^=观看]')")
  await page.evaluate('window.shaka.Player.prototype.load = async () => {}')
  await page.evaluate("document.querySelector('[data-track-card] button[aria-label^=观看]').click()")
  await wait("document.querySelector('[data-watch-player] button[aria-label=播放]:not([disabled]), [data-watch-player] button[aria-label=暂停]')")
  await page.evaluate("document.querySelector('[data-watch-player] button[aria-label=播放]')?.click()")
  await wait("!!document.querySelector('[data-watch-player] button[aria-label=暂停]')")
  const mark = "performance.getEntriesByName('preload-next')"
  const at = (sec) => page.evaluate(`(() => { const v=document.querySelector('video'); Object.defineProperty(v,'currentTime',{configurable:true,value:${sec},writable:true}); v.dispatchEvent(new Event('timeupdate')); })()`)
  const duration = await page.evaluate("window.__ohBilibiliWatch?.state().duration")
  const last = (duration ?? 0) / 1000 - 1
  check('使用多 P 播放夹具', last > 0)
  await at(last)
  check('已关闭时片尾不调用预加载', await page.evaluate(`${mark}.length === 0`))
  await page.evaluate("import('/src/features/watch/nextPagePreload.ts').then(m => m.usePreloadSettings.getState().setPolicy('always'))")
  await at(0)
  check('片头不提前占用网络', await page.evaluate(`${mark}.length === 0`))
  await at(last)
  await wait(`${mark}.length > 0`)
  await at(last)
  check('片尾只准备一次并保留当前 P', await page.evaluate(`${mark}.length === 1 && ${mark}[0].detail.page === 1 && ${mark}[0].detail.policy === 'always'`))
  await page.evaluate(`(async () => {
    const video = document.querySelector('video')
    delete video.currentTime
    const source = document.createElement('canvas')
    source.width = 160
    source.height = 90
    const context = source.getContext('2d')
    const stream = source.captureStream(0)
    video.srcObject = stream
    const started = video.play()
    context.fillStyle = 'rgb(210, 67, 42)'
    context.fillRect(0, 0, source.width, source.height)
    stream.getVideoTracks()[0].requestFrame()
    await started
    video.pause()
    window.shaka.Player.prototype.load = async () => {
      video.srcObject = null
      window.nextFrameReady = () => {
        video.srcObject = stream
        context.fillStyle = 'rgb(43, 80, 210)'
        context.fillRect(0, 0, source.width, source.height)
        stream.getVideoTracks()[0].requestFrame()
        return video.play()
      }
    }
    document.querySelectorAll('[data-watch-pages] ol button')[1].click()
  })()`)
  const canvas = "document.querySelector('[data-watch-player] canvas[aria-hidden]')"
  await wait(`window.nextFrameReady && (${canvas})?.hidden === false`)
  const held = await page.evaluate(`Array.from((${canvas}).getContext('2d').getImageData(0,0,1,1).data)`)
  check('下一 P 等待首帧期间保留上一 P 画面', held[0] > 160 && held[0] > held[2] * 2)
  await page.evaluate('window.nextFrameReady()')
  await wait(`(${canvas}).hidden && document.querySelector('video').readyState >= 2`)
  check('下一 P 首帧接替旧画面', await page.evaluate("document.querySelector('[data-watch-pages] button[aria-pressed=true]')?.textContent.includes('P2')"))

}
