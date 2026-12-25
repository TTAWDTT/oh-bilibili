import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'

export async function checkHighlightPlayback(page, web, wait, check) {
  const clip = await readFile(new URL('./fixtures/highlight-clock.mp4', import.meta.url))
  const server = createServer((request, response) => {
    const offset = /^bytes=(\d+)-$/.exec(request.headers.range ?? '')
    const start = offset ? Number(offset[1]) : 0
    if (offset) response.setHeader('Content-Range', `bytes ${start}-${clip.length - 1}/${clip.length}`)
    response.writeHead(offset ? 206 : 200, {
      'Access-Control-Allow-Origin': '*',
      'Accept-Ranges': 'bytes',
      'Content-Type': 'video/mp4',
      'Content-Length': clip.length - start,
    }).end(clip.subarray(start))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const url = new URL(web)
    url.searchParams.set('highlightMedia', `http://127.0.0.1:${server.address().port}/clock.mp4`)
    await page.viewport(1320, 900)
    await page.cdp('Page.navigate', { url: url.href })
    const card = "document.querySelector('[data-track-card] button[aria-label^=观看]')"
    await wait(`location.href === ${JSON.stringify(url.href)} && ${card}`)
    await page.evaluate(`import('/src/features/watch/shaka.ts').then(m => m.ensureShakaLoaded())`)
    await page.evaluate(`${card}.click()`)

    const video = "document.querySelector('[data-watch-player] video')"
    const ready = `window.__ohBilibiliWatch?.state().ready && ${video}?.readyState >= 2 && ${video}.videoWidth > 0 && !${video}.seeking`
    const control = "document.querySelector('[data-watch-controls] button[aria-label=播放], [data-watch-controls] button[aria-label=暂停]')"
    const favorites = "document.querySelector('nav[aria-label=主导航] button[aria-label=收藏夹]')"
    const clock = `(() => { const v = ${video}; return { time: v.currentTime, paused: v.paused,
      button: ${control}?.getAttribute('aria-label'), request: performance.getEntriesByName('comment-page-ready').at(-1)?.detail } })()`
    await wait(`${ready} && !${video}.paused && ${video}.currentTime > 0.25 && ${control}?.ariaLabel === '暂停'`)
    check('真实视频开始走时后封面已让出画面', await page.evaluate("!document.querySelector('.watch-poster')"))
    const seeded = await page.evaluate(`(async () => {
      const { usePlayerStore } = await import('/src/features/player/playerStore.ts')
      const { saveHighlight } = await import('/src/features/watch/highlightStore.ts')
      const track = usePlayerStore.getState().snapshot.track
      const canvas = document.createElement('canvas')
      const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'))
      await saveHighlight({ id: 'highlight-clock', track, title: track.title, page: 1, atMs: 15000,
        thumbnail: canvas.toDataURL(), quote:'', savedAt: Date.now() }, png)
      return true
    })()`)
    if (!seeded) throw new Error('没有写入名场面测试数据')

    const openAndObserve = async (paused, label, expectedPhase = 'stopped') => {
      const beforeLabel = paused ? '播放' : '暂停'
      await page.evaluate(`${favorites}.click()`)
      const tab = "document.querySelector('nav[aria-label=收藏分类] button:last-child')"
      await wait(tab)
      await page.evaluate(`${tab}.click()`)
      const saved = "document.querySelector('section[aria-label=名场面] button[data-focus-id=highlight-clock]')"
      await wait(saved)
      const phase = await page.evaluate("import('/src/shared/lib/ipc.ts').then(ipc => ipc.playerState()).then(state => state.phase)")
      await page.evaluate(`${saved}.click()`)
      await wait(`${ready} && ${video}.currentTime >= 14.9`)
      const first = await page.evaluate(clock)
      await new Promise(resolve => setTimeout(resolve, 1250))
      const later = await page.evaluate(clock)
      const motion = later.time - first.time
      const ok = phase === expectedPhase && first.request?.page === 1 && first.request?.at === 15000 &&
        first.request?.paused === paused && later.paused === paused && later.button === beforeLabel &&
        (paused ? Math.abs(first.time - 15) < 0.1 && Math.abs(motion) < 0.05 : motion > 0.4)
      console.log(JSON.stringify({ phase, first, later, expectedPaused: paused }))
      check(label, ok)
      return later
    }

    for (const paused of [true, false]) {
      const beforeLabel = paused ? '播放' : '暂停'
      await page.evaluate(`${control}.click()`)
      await wait(`${ready} && ${video}.paused === ${paused} && ${control}?.ariaLabel === ${JSON.stringify(beforeLabel)}`)
      const later = await openAndObserve(paused, paused
        ? '暂停离开后从收藏夹打开名场面，加载完成仍停在 0:15'
        : '播放中离开后从收藏夹打开名场面，加载完成后继续走时')
      if (paused && !later.paused) await page.evaluate(`${control}.click()`)
      if (paused) await wait(`${video}.paused && ${control}?.ariaLabel === '播放'`)
    }

    await page.evaluate(`${control}.click()`)
    await wait(`${video}.paused && ${control}?.ariaLabel === '播放'`)
    const oldSession = await page.evaluate('performance.timeOrigin')
    await page.cdp('Page.navigate', { url: url.href })
    await wait(`performance.timeOrigin !== ${oldSession} && ${favorites}`)
    await openAndObserve(false, '新会话直接打开已保存名场面，保持默认播放', 'idle')

    await page.evaluate(`(async () => {
      const { emit, snapshot, state } = await import('/src/shared/lib/mockEngine.ts')
      state.phase = 'stopped'
      emit({ type: 'state', snapshot: snapshot() })
    })()`)
    await wait(`${video}.paused && ${control}?.ariaLabel === '播放'`)
    const stoppedAt = await page.evaluate(`${video}.currentTime`)
    await page.evaluate(`(async () => {
      const { emit } = await import('/src/shared/lib/mockEngine.ts')
      const { playerSeek } = await import('/src/shared/lib/ipc.ts')
      emit({ type: 'state', snapshot: await playerSeek(6000) })
    })()`)
    const timeline = "document.querySelector('[data-watch-player] [aria-label=播放进度]')"
    await wait(`${timeline}?.getAttribute('aria-valuetext')?.startsWith('0:06 /')`)
    await wait(`${ready} && Math.abs(${video}.currentTime - 6) < 0.1`)
    const sought = await page.evaluate(clock)
    console.log(JSON.stringify({ stoppedAt, sought }))
    check('收到系统定位快照后，停止态画面和进度条同步到 0:06', stoppedAt > 14.9 && sought.paused && sought.button === '播放')

    await page.evaluate(`(async () => {
      const { emit } = await import('/src/shared/lib/mockEngine.ts')
      const { playerSeek } = await import('/src/shared/lib/ipc.ts')
      emit({ type: 'state', snapshot: await playerSeek(6600) })
    })()`)
    await wait(`${ready} && Math.abs(${video}.currentTime - 6.6) < 0.05`)
    await page.evaluate(`(async () => {
      const { emit } = await import('/src/shared/lib/mockEngine.ts')
      const { playerSeek } = await import('/src/shared/lib/ipc.ts')
      emit({ type: 'state', snapshot: await playerSeek(6400) })
    })()`)
    await wait(`${timeline}?.getAttribute('aria-valuetext')?.startsWith('0:06 /')`)
    await wait(`${ready} && Math.abs(${video}.currentTime - 6.4) < 0.05`)
    const fineSought = await page.evaluate(clock)
    check('停止态收到 200 毫秒系统定位后画面同步到 6.4 秒', fineSought.paused && Math.abs(fineSought.time - 6.4) < 0.05)

    await page.evaluate("import('/src/features/watch/highlightStore.ts').then(api => api.removeHighlight('highlight-clock'))")
  } finally {
    server.closeAllConnections()
    server.close()
  }
}
