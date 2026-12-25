export async function checkDiagnostics(page, web, wait, check) {
  const panel = "document.querySelector('[data-playback-diagnostics]')"
  const action = (label) => `[...${panel}.querySelectorAll('button')].find((button) => button.textContent.trim() === ${JSON.stringify(label)})`
  const status = `${panel}?.querySelector('[role=status]')?.textContent`
  const captureClipboard = () => page.evaluate(`Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {writeText: async (text) => {window.copiedDiag = text}},
  })`)
  const open = async (query) => {
    const navigation = await page.cdp('Page.navigate', { url: web + query })
    if (!navigation.result || navigation.result.errorText) {
      throw new Error(`打开诊断测试页失败：${navigation.result?.errorText ?? navigation.error?.message}`)
    }
    await wait(`location.search === ${JSON.stringify(query)} && document.querySelector('[data-track-card]')`)
    await page.evaluate(`import('/src/features/watch/shaka.ts').then(m => m.ensureShakaLoaded())`)
    await page.evaluate(`(() => {
      const proto = window.shaka.Player.prototype
      window.loads = []
      window.variants = [{height:1080, bandwidth:2400000, active:true}, {height:720, bandwidth:1200000, active:false}]
      proto.getVariantTracks = () => window.variants
      proto.selectVariantTrack = (selected) => window.variants.forEach((v) => { v.active = v === selected })
      proto.load = async function(url, startTime) {
        window.playbackTestPlayer = this
        window.loads.push(url)
        window.loadStartTime = startTime
        await window.holdLoad
      }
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
  await page.cdp('Storage.clearDataForOrigin', { origin: new URL(web).origin, storageTypes: 'local_storage' })
  await open('?commentJumps=1')
  await page.evaluate(`import('/src/features/player/playerStore.ts').then(async ({usePlayerStore}) => {
    const store = usePlayerStore.getState()
    await store.setVolume(0)
    await store.seek(45000)
  })`)
  await wait('Math.abs(window.__ohBilibiliWatch.state().now - 45000) < 1000')
  await page.evaluate(`(() => {
    const slider = document.querySelector('[aria-label="播放进度"]')
    window.reloadTimes = []
    window.reloadObserver = new MutationObserver(() => window.reloadTimes.push(slider.getAttribute('aria-valuetext')))
    window.reloadObserver.observe(slider, { attributes: true, attributeFilter: ['aria-valuetext'] })
    window.holdLoad = new Promise(resolve => { window.finishLoad = resolve })
  })()`)
  await page.evaluate(`${action('换线路')}.click()`)
  await wait("window.loads.at(-1).includes('-backup.mpd')")
  await page.evaluate('window.finishLoad()')
  await wait("window.loads.at(-1).includes('-backup.mpd') && window.__ohBilibiliWatch.state().ready")
  check('备用画面加载期间进度条保持在暂停位置', await page.evaluate(`(() => {
    window.reloadObserver.disconnect()
    return document.querySelector('[aria-label="播放进度"]').getAttribute('aria-valuetext').startsWith('0:45')
      && window.reloadTimes.every(value => value.startsWith('0:45'))
  })()`))
  const opens = "performance.getEntriesByName('comment-page-ready')"
  check('换线路载入不同清单，保留 45 秒与暂停', await page.evaluate(`${opens}.at(-1).detail.at === 45000 && ${opens}.at(-1).detail.paused && ${panel}.textContent.includes('备用线路')`))
  const failure = (status) => `window.playbackTestPlayer.dispatchEvent(Object.assign(new Event('error'),{
    detail: { code: 1001, data: ['https://cdn.invalid/track?token=private', ${status}, 'private response'] }
  }))`
  const expiryCount = await page.evaluate('window.loads.length')
  await page.evaluate(failure(403))
  await wait(`window.loads.length > ${expiryCount} && window.__ohBilibiliWatch.state().ready`)
  check('403 先重取清单，保留分 P、暂停、位置和备用线路', await page.evaluate(`(() => {
    const detail = ${opens}.at(-1).detail
    return detail.page === 1 && detail.paused && detail.at === 45000 && detail.backup && detail.refresh &&
      !detail.continueAudio && window.variants.find(v => v.active).height === 1080
  })()`))
  check('画面地址刷新后仍保持静音', await page.evaluate(`import('/src/features/player/playerStore.ts')
    .then(({usePlayerStore}) => usePlayerStore.getState().snapshot.volume === 0)`))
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
  const beforePageChange = await page.evaluate(`${opens}.length`)
  await page.evaluate(`document.querySelectorAll('[data-watch-pages] ol button')[1].click(); ${failure(404)}`)
  await wait(`${opens}.at(-1)?.detail.page === 2 && window.__ohBilibiliWatch.state().ready`)
  check('切 P 时旧清单失效不会切回上一 P', await page.evaluate(`(() => {
    const newOpens = ${opens}.slice(${beforePageChange})
    return newOpens.length > 0 && newOpens.every(mark => mark.detail.page === 2)
  })()`))
  await page.evaluate(`document.querySelector('[data-watch-player] button[aria-label="播放"]')?.click()`)
  await wait(`window.__ohBilibiliWatch.state().playing`)
  await page.evaluate(`${action('换线路')}.click()`)
  check('正在换线路时向用户显示该动作', await wait(`${status} === '正在切换线路'`))
  await wait("window.loads.at(-1).includes('-backup.mpd') && window.__ohBilibiliWatch.state().ready")
  check('正在播放的第二 P 换线后继续播放', await page.evaluate(`${opens}.at(-1).detail.page === 2 && !${opens}.at(-1).detail.paused`))
  const beforeAudioRecovery = await page.evaluate('window.loads.length')
  await page.evaluate(`Promise.all([import('/src/shared/lib/mockEngine.ts'), import('/src/features/player/playerStore.ts')])
    .then(([mock, {usePlayerStore}]) => {
      const key = usePlayerStore.getState().snapshot.track.key
      mock.emit({type:'watch_audio_recovered',key,page:2,position_ms:45000,backup_line:true})
    })`)
  await wait(`window.loads.length > ${beforeAudioRecovery} && window.__ohBilibiliWatch.state().ready`)
  check('音频恢复后重新取同一 P 的画面，音频继续原线路', await page.evaluate(`(() => {
    const detail = ${opens}.at(-1).detail
    return detail.page === 2 && detail.at === 45000 && !detail.paused && detail.backup && detail.refresh && detail.continueAudio
  })()`))
  await page.evaluate(`(() => {
    const video = document.querySelector('[data-watch-player] video')
    Object.defineProperty(video, 'readyState', { configurable: true, value: HTMLMediaElement.HAVE_CURRENT_DATA })
    video.currentTime = window.loadStartTime
    video.dispatchEvent(new Event('loadeddata'))
  })()`)
  await wait(`${panel}.textContent.includes('画面首帧')`)
  const beforeSeek = await page.evaluate('window.__ohBilibiliWatch.state().lastSeek')
  await page.evaluate(`document.querySelector('[data-watch-player] [aria-label="播放进度"]')
    .dispatchEvent(new KeyboardEvent('keydown', {key:'ArrowRight', bubbles:true}))`)
  await wait(`window.__ohBilibiliWatch.state().lastSeek !== ${JSON.stringify(beforeSeek)}`)
  await page.evaluate("document.querySelector('[data-watch-player] video').dispatchEvent(new Event('seeked'))")
  check('定位画面后显示拖动耗时', await wait(`${panel}.textContent.includes('定位画面')`))
  await captureClipboard()
  await page.evaluate(`${action('复制诊断')}.click()`)
  check('诊断可复制首帧耗时，摘要只含统计和状态', await wait("window.copiedDiag?.includes('画面首帧') && window.copiedDiag.includes('备用线路') && !/https?:|token|private/.test(window.copiedDiag)"))
  await page.evaluate("localStorage.removeItem('bilimusic.quality.auto'); localStorage.removeItem('oh-bilibili:quality.auto')")
  await open('?commentJumps=1&singleLine=1')
  check('源站只提供一条线路时隐藏换线路', await page.evaluate(`!${action('换线路')}`))
  await page.evaluate(`import('/src/features/player/playerStore.ts').then(({usePlayerStore}) => usePlayerStore.getState().seek(45000))`)
  await wait('window.__ohBilibiliWatch.state().now === 45000')
  const beforeMissing = await page.evaluate(`${opens}.length`)
  const missingCount = await page.evaluate('window.loads.length')
  await page.evaluate(failure(404))
  await wait(`window.loads.length > ${missingCount} && window.__ohBilibiliWatch.state().ready`)
  await page.evaluate(failure(404))
  await wait(`window.loads.length > ${missingCount + 1} && window.__ohBilibiliWatch.state().ready`)
  await wait('window.variants.find(v => v.active)?.height === 720')
  check('新清单仍报 404 时从 45 秒降档，同一次故障只刷新一次', await page.evaluate(`
    ${opens}.length === ${beforeMissing + 1} && window.loadStartTime === 45 &&
    window.playbackTestPlayer.getConfiguration().abr.restrictions.maxHeight === 720`))
  const quality = `document.querySelector('[data-watch-player] button[title="画质"]')`
  const auto = `[...${quality}.parentElement.querySelectorAll('button')].slice(1).find(b => b.textContent.trim() === '自动')`
  await page.evaluate(`${quality}.click()`)
  await wait(auto)
  await page.evaluate(`${auto}.click()`)
  check('选回自动画质会解除降档上限', await page.evaluate(`(() => {
    const abr = window.playbackTestPlayer.getConfiguration().abr
    return abr.enabled && abr.restrictions.maxHeight === Infinity
  })()`))
  await page.evaluate(failure(404))
  const directRetry = "[...document.querySelectorAll('[data-watch-player] button')].find(b => b.textContent.trim() === '从这里重试')"
  check('最低画质也失败时可直接从画面重试', await wait(directRetry))
  await captureClipboard()
  await page.evaluate(`${action('复制诊断')}.click()`)
  check('失败诊断也不会复制媒体地址和响应内容', await wait("window.copiedDiag?.includes('画面地址已失效') && !/https?:|token|private/.test(window.copiedDiag)"))
}
