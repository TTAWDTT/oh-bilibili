export async function checkPageFlows(page, web, wait, check) {
  const one = selector => `document.querySelector(${JSON.stringify(selector)})`
  const click = async selector => {
    await wait(one(selector))
    await page.evaluate(`${one(selector)}.click()`)
  }
  await page.viewport(1320, 780)
  await page.evaluate(`location.href=${JSON.stringify(web + '?loggedIn=1&favThree=1')}`)
  await wait(one('[data-track-card]'))
  await click('nav[aria-label="主导航"] [aria-label="收藏夹"]')
  const favCards = "document.querySelector('[data-shown]').querySelectorAll('[data-track-card]')"
  await wait(`${favCards}.length > 0`)
  const oldTitle = await page.evaluate(`${favCards}[0].querySelector('button[aria-label^="观看"]').ariaLabel`)
  await page.evaluate(`${favCards}[0].querySelector('button[aria-label=更多]').click()`)
  const remove = "[...document.querySelectorAll('[role=menuitem]')].find(b=>b.textContent==='移出收藏夹')"
  await wait(remove)
  await page.evaluate(`${remove}.click()`)
  check('移出收藏后菜单关闭，投稿从夹中消失', await wait(`!document.querySelector('[role=menu]') && ![...${favCards}].some(c=>c.querySelector('button[aria-label^="观看"]').ariaLabel === ${JSON.stringify(oldTitle)})`))
  await page.evaluate("import('/src/app/appStore.ts').then(m=>m.useAppStore.getState().setHeroQuery('晴天'))")
  const order = "[...document.querySelectorAll('.search-filter-row button')].find(b=>b.textContent==='最多播放')"
  await wait(order)
  const filterToggle = one('button[aria-controls="search-video-filters"]')
  const duration = one('[aria-label="视频时长"]')
  check('桌面默认只显示排序，返回入口只有一个', await page.evaluate(`
    ${order}.getClientRects().length > 0 && !${duration} && ${filterToggle}.ariaExpanded === 'false' &&
    ${filterToggle}.getClientRects().length > 0 && document.querySelectorAll('button[aria-label="返回"]').length === 1`))
  await page.evaluate(`${order}.click()`)
  const clear = one('.search-filter-summary button')
  check('桌面搜索保留清除入口，选中的排序有底色', await wait(`${clear}?.getClientRects().length && ${order}.ariaPressed === 'true' && getComputedStyle(${order}).backgroundColor !== 'rgba(0, 0, 0, 0)'`))
  await page.evaluate(`${clear}.click()`)
  check('清除恢复综合排序并把焦点留在筛选按钮上', await wait(`!${clear} &&
    ${order}.ariaPressed === 'false' && document.activeElement === ${filterToggle}`))

  await page.viewport(380, 720)
  check('窄窗默认收起排序，筛选按钮完整可见', await page.evaluate(`
    !${order}.getClientRects().length && ${filterToggle}.getBoundingClientRect().right <= innerWidth`))
  await page.evaluate(`${filterToggle}.focus()`)
  await page.pressSpace()
  check('空格展开后可选择时长和分区', await wait(`${filterToggle}.ariaExpanded === 'true' &&
    ${duration}?.getClientRects().length && ${one('[aria-label="视频分区"]')}?.getClientRects().length`))
  const short = `${duration}.querySelectorAll('button')[1]`
  await page.evaluate(`${short}.click(); ${short}.focus()`)
  for (const type of ['keyDown', 'keyUp']) {
    await page.keyEvent({ type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  }
  check('Esc 收起后保留时长和清除入口，焦点回到筛选', await wait(`
    document.activeElement === ${filterToggle} && ${filterToggle}.ariaExpanded === 'false' && !${duration} &&
    ${clear}.parentElement.textContent.includes('10 分钟以下')`))
  await page.evaluate(`${clear}.click()`)
  await page.viewport(1320, 780)

  const keys = await page.evaluate(`(async () => {
    const { CATALOG } = await import('/src/shared/lib/mockCatalog.ts')
    const { usePlayerStore } = await import('/src/features/player/playerStore.ts')
    const ks = CATALOG.slice(0,4).map(t => t.key)
    await usePlayerStore.getState().playContext(ks, 0)
    return ks
  })()`)
  await click('[aria-label="播放队列"]')
  const queueRow = k => `${one('[data-queue-remove="' + k + '"]')}.closest('[draggable]')`
  await wait(one('[data-queue-remove="' + keys[0] + '"]'))
  const drag = async (type, k, side) => page.evaluate(`(() => {
    const row = ${queueRow(k)}
    if ('${type}' === 'dragstart') window.queueDragTest = new DataTransfer()
    const rect = row.getBoundingClientRect()
    row.dispatchEvent(new DragEvent('${type}', { dataTransfer:window.queueDragTest, bubbles:true,
      cancelable:true, clientY:rect.top + rect.height * ${side === 'top' ? 0.2 : 0.8} }))
  })()`)
  await drag('dragstart',keys[0])
  check('拖动行显示半透明', await wait(`Number(getComputedStyle(${queueRow(keys[0])}).opacity) < 1`))
  await drag('dragover',keys[3],'top')
  check('上半行显示上方插入线', await wait(`${queueRow(keys[3])}.dataset.dropEdge === 'before' && getComputedStyle(${queueRow(keys[3])}).boxShadow !== 'none'`))
  await drag('dragover',keys[3],'bottom')
  check('下半行切换到下方插入线', await wait(`${queueRow(keys[3])}.dataset.dropEdge === 'after'`))
  await drag('drop',keys[3],'bottom')
  await drag('dragend',keys[0])
  const orderKeys = `[...${queueRow(keys[0])}.closest('.overflow-y-auto').querySelectorAll('[data-queue-remove]')].map(b=>b.dataset.queueRemove).join(',')`
  check('拖到底部后当前曲目仍亮在最后，拖动样式清除', await wait(`${orderKeys} === ${JSON.stringify([...keys.slice(1),keys[0]].join(','))} && ${queueRow(keys[0])}.getAttribute('aria-current') === 'true' && !document.querySelector('[data-queue-dragging],[data-drop-edge]')`))
  await drag('dragstart',keys[0])
  await drag('dragover',keys[2],'top')
  await drag('drop',keys[2],'top')
  await drag('dragend',keys[0])
  check('向上拖到另一项前方，最终顺序与插入线一致', await wait(`${orderKeys} === ${JSON.stringify([keys[1],keys[0],keys[2],keys[3]].join(','))}`))
  await click('[aria-label="播放队列"]')

  await page.viewport(380,720)
  const title = one('.bili-marquee')
  check('380px 底栏曲名至少 120px，短标题静止', await wait(`${title}.getBoundingClientRect().width >= 120 && !${title}.hasAttribute('data-overflow')`))
  await page.evaluate(`(async () => {
    const {usePlayerStore} = await import('/src/features/player/playerStore.ts')
    const {CATALOG} = await import('/src/shared/lib/mockCatalog.ts')
    CATALOG[1].title = '一段足够长的完整投稿标题'.repeat(12)
    await usePlayerStore.getState().playContext(CATALOG.slice(0, 2).map(t => t.key), 1)
  })()`)
  await wait(`${title}.hasAttribute('data-overflow')`)
  const pt = await page.evaluate(`(() => { const r = ${title}.getBoundingClientRect(); return {x:r.x+5,y:r.y+5} })()`)
  await page.mouseEvent({type:'mouseMoved',...pt})
  check('长标题悬停后只平移被截断的长度', await wait(`getComputedStyle(${title}.firstElementChild).animationName === 'player-title-scroll' &&
    Math.abs(parseFloat(${title}.style.getPropertyValue('--title-travel')) + ${title}.firstElementChild.scrollWidth - ${title}.clientWidth) < 2`))
  await page.viewport(1320,520)
  await click('button[aria-label="歌词栏"]')
  const rail = one('[data-lyrics-following]')
  await wait(`(() => { const e = ${rail}; if (!e || e.scrollHeight <= e.clientHeight+80) return false
    const r=e.getBoundingClientRect(); return e.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)) })()`)
  const cursor = await page.evaluate(`(() => { const r = ${rail}.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2} })()`)
  const origin = await page.evaluate(`${rail}.scrollTop`)
  await page.mouseEvent({type:'mouseWheel', ...cursor, deltaX:0, deltaY:150})
  check('滚轮能向下浏览歌词，浏览时暂停跟随', await wait(`${rail}.dataset.lyricsFollowing === 'false' && ${rail}.scrollTop > ${origin} + 40`))
  check('三秒后滚动回当前歌词的位置', await wait(`(() => { const e=${rail}, active=e.querySelector('[aria-current=time]')
    if (!active || e.dataset.lyricsFollowing !== 'true') return false
    const box=e.getBoundingClientRect(), line=active.getBoundingClientRect()
    return line.top >= box.top && line.bottom <= box.bottom })()`))
  const countLyricFrames = () => page.evaluate(`new Promise(resolve => {
    const original = window.requestAnimationFrame
    let frames = 0
    window.requestAnimationFrame = callback => {
      if (/useSmoothIndex\\.ts|LyricsView\\.tsx/.test(new Error().stack)) frames++
      return original.call(window, callback)
    }
    setTimeout(() => { window.requestAnimationFrame = original; resolve(frames) }, 350)
  })`)
  const playingFrames = await countLyricFrames()
  await click('.listening-bar button[aria-label="暂停"]')
  await wait("document.querySelector('.listening-bar button[aria-label=播放]')")
  check('播放时歌词逐帧更新，暂停后停止请求动画帧', playingFrames > 2 && await countLyricFrames() === 0)
  await click('.listening-bar button[aria-label="播放"]')
  await page.viewport(1320,780)
  await click('button[aria-label="打开播放舞台"]')
  const current = one('[data-stage-lyrics] [data-current]')
  await wait(`${current}?.nextElementSibling?.tagName === 'BUTTON'`)
  const upcoming = `${current}.nextElementSibling`
  const targetLine = await page.evaluate(`${upcoming}.textContent`)
  const previousHeight = await page.evaluate(`${upcoming}.offsetHeight`)
  await page.evaluate(`${upcoming}.click()`)
  check('点歌词切句，选中时原行高度不变', await wait(`${current}.textContent === ${JSON.stringify(targetLine)} && ${current}.offsetHeight === ${previousHeight}`))

  // 大歌单（>100 首）启用窗口化虚拟列表，DOM 仅挂载可视区附近行。
  await click('button[aria-label="退出舞台"]')
  await page.evaluate(`(async () => {
    const [{ state }, { CATALOG, registerTrack }, { useAppStore }, { useLibraryStore }] = await Promise.all([
      import('/src/shared/lib/mockEngine.ts'),
      import('/src/shared/lib/mockCatalog.ts'),
      import('/src/app/appStore.ts'),
      import('/src/features/library/libraryStore.ts'),
    ])
    const bigKeys = Array.from({ length: 120 }, (_, i) => {
      const base = CATALOG[i % CATALOG.length]
      const key = 'BV1BIGLIST' + String(i).padStart(3, '0')
      registerTrack({ ...base, key, title: '长歌单曲目 ' + (i + 1) })
      return key
    })
    const bigId = 999
    state.playlists.push({ id: bigId, name: '百首长歌单', keys: bigKeys })
    await useLibraryStore.getState().load()
    useAppStore.getState().navigate({ kind: 'playlist', id: bigId, name: '百首长歌单' })
  })()`)
  await wait(`document.querySelectorAll('[data-row="track"]').length > 0`)
  const renderedRows = await page.evaluate(`document.querySelectorAll('[data-row="track"]').length`)
  check('百首长歌单只挂载可视区附近行而非全量渲染', renderedRows > 0 && renderedRows < 60)
  await page.evaluate(`document.querySelector('#scroll-main').scrollTop = 3200`)
  const scrolledMounted = await wait(`[...document.querySelectorAll('[data-row="track"]')].some(r => /长歌单曲目 (6[0-9]|7[0-9]|8[0-9])/.test(r.textContent || ''))`)
  const renderedAfterScroll = await page.evaluate(`document.querySelectorAll('[data-row="track"]').length`)
  check('百首长歌单向下滚动后切换挂载后段曲目并保持窗口化', scrolledMounted && renderedAfterScroll > 0 && renderedAfterScroll < 60)

  // 舞台倍速与睡眠定时入口 + 播放栏 1024px 不遮挡且直达看视频
  await click('button[aria-label="打开播放舞台"]')
  check('播放舞台包含倍速与睡眠定时入口', await wait(`!!document.querySelector('.stage button[aria-label^="播放倍速"]') && !!document.querySelector('.stage button[aria-label="睡眠定时"]')`))
  await click('button[aria-label="退出舞台"]')
  await wait(`!document.querySelector('.stage')`)
  await page.viewport(1024, 780)
  check('1024px 下播放栏「看视频」与中间控制区不重叠', await page.evaluate(`(() => {
    const transport = document.querySelector('.listening-transport')?.getBoundingClientRect()
    const watchBtn = document.querySelector('.listening-bar button[aria-label="看视频"]')?.getBoundingClientRect()
    return !!transport && !!watchBtn && watchBtn.width > 0 && watchBtn.left >= transport.right - 1
  })()`))
  await page.viewport(1320, 780)
  await click('.listening-bar button[aria-label="看视频"]')
  check('底部播放栏「看视频」可直达观看页', await wait(`!!document.querySelector('[data-watch-player]')`))

  // 本地歌单完整操作：重命名、排序、移出曲目、删除歌单
  await page.evaluate(`(async () => {
    const [{ state }, { CATALOG }, { useAppStore }, { useLibraryStore }] = await Promise.all([
      import('/src/shared/lib/mockEngine.ts'),
      import('/src/shared/lib/mockCatalog.ts'),
      import('/src/app/appStore.ts'),
      import('/src/features/library/libraryStore.ts'),
    ])
    const editId = 998
    state.playlists.push({ id: editId, name: '待整理歌单', keys: [CATALOG[0].key, CATALOG[1].key] })
    await useLibraryStore.getState().load()
    useAppStore.getState().navigate({ kind: 'playlist', id: editId, name: '待整理歌单' })
  })()`)
  await wait(`document.querySelectorAll('[data-row="track"]').length === 2`)
  await page.evaluate(`[...document.querySelectorAll('main button')].find(b => b.textContent.trim() === '重命名').click()`)
  await wait(`!!document.querySelector('[role="dialog"] input[aria-label="新歌单名"]')`)
  await page.evaluate(`(() => {
    const input = document.querySelector('[role="dialog"] input[aria-label="新歌单名"]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '整理后的歌单')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    document.querySelector('[role="dialog"] button[type="submit"]').click()
  })()`)
  check('歌单支持重命名并同步更新标题', await wait(`document.querySelector('main h2')?.textContent.trim() === '整理后的歌单' && !document.querySelector('[role="dialog"]')`))
  await wait(`document.querySelectorAll('[data-row="track"]').length === 2`)

  const beforeFirst = await page.evaluate(`document.querySelector('[data-row="track"]').dataset.trackKey`)
  await page.evaluate(`document.querySelector('[data-row="track"]').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 200 }))`)
  await wait(`!![...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent.trim() === '下移')`)
  await page.evaluate(`[...document.querySelectorAll('[role="menuitem"]')].find(b => b.textContent.trim() === '下移').click()`)
  check('歌单曲目支持调整顺序', await wait(`document.querySelector('[data-row="track"]')?.dataset.trackKey !== ${JSON.stringify(beforeFirst)}`))

  await click('[data-row="track"] button[title="从歌单移除"]')
  check('歌单曲目支持单条移除', await wait(`document.querySelectorAll('[data-row="track"]').length === 1`))

  await page.evaluate(`[...document.querySelectorAll('main button')].find(b => b.textContent.trim() === '删除歌单').click()`)
  await wait(`!!document.querySelector('[role="dialog"][aria-label="删除歌单？"]')`)
  await page.evaluate(`[...document.querySelectorAll('[role="dialog"] button')].find(b => b.textContent.trim() === '删除歌单').click()`)
  check('删除歌单后返回曲库且该歌单不再出现', await wait(`document.querySelector('main .text-page-title')?.textContent.trim() === '曲库' && !document.querySelector('[data-playlist-name="整理后的歌单"]')`))

  // 下载页：取消进行中下载 + 分 P 下载项打开对应 P2 视频页
  await page.evaluate(`(async () => {
    const [{ useAppStore }, { useDownloadsStore }] = await Promise.all([
      import('/src/app/appStore.ts'),
      import('/src/features/downloads/downloadsStore.ts'),
    ])
    const { state } = await import('/src/shared/lib/mockEngine.ts')
    const { CATALOG } = await import('/src/shared/lib/mockCatalog.ts')
    if (!state.downloads.some((item) => item.state === 'running' || item.state === 'queued')) {
      const target = CATALOG[1]
      state.downloads = state.downloads.filter((item) => item.key !== target.key)
      state.downloads.push({
        key: target.key,
        title: target.title,
        cover: target.cover,
        state: 'running',
        progress: 0.35,
        path: null,
        error: null,
      })
    }
    const p2Key = CATALOG[0].key + '_p2'
    if (!state.downloads.some((item) => item.key === p2Key)) {
      state.downloads.push({
        key: p2Key,
        title: CATALOG[0].title + ' · P2',
        cover: CATALOG[0].cover,
        state: 'done',
        progress: 1,
        path: '/mock/part2.m4a',
        error: null,
      })
    }
    await useDownloadsStore.getState().load()
    useAppStore.getState().navigate({ kind: 'downloads' })
  })()`)
  await wait(`!!document.querySelector('button[title="取消下载"]')`)
  await click('button[title="取消下载"]')
  check('下载页可取消进行中的任务并移除记录', await wait(`!document.querySelector('button[title="取消下载"]')`))
  await wait(`!!document.querySelector('main button[aria-label*="· P2"][title="看视频"]')`)
  await click('main button[aria-label*="· P2"][title="看视频"]')
  check('已下载的分 P 条目可直接打开对应分 P 观看页', await wait(`(() => {
    if (!document.querySelector('[data-watch-player]')) return false
    return import('/src/app/appStore.ts').then(({ useAppStore }) => {
      const view = useAppStore.getState().view
      return view.kind === 'watch' && view.page === 2
    })
  })()`))

  // Wave 12 回归 1：歌单筛选、加入播放队列、加入歌单显示「已收录」
  const waitAsync = async (asyncExpr, timeoutMs = 8000) => {
    const end = Date.now() + timeoutMs
    while (Date.now() < end) {
      if ((await page.evaluate(`(async () => Boolean(${asyncExpr}))()`)) === true) return true
      await new Promise((resolve) => setTimeout(resolve, 80))
    }
    return false
  }
  await page.evaluate(`(async () => {
    const [{ state }, { CATALOG }, { useAppStore }, { useLibraryStore }] = await Promise.all([
      import('/src/shared/lib/mockEngine.ts'),
      import('/src/shared/lib/mockCatalog.ts'),
      import('/src/app/appStore.ts'),
      import('/src/features/library/libraryStore.ts'),
    ])
    const plId = 997
    state.playlists.push({ id: plId, name: '筛选测试歌单', keys: [CATALOG[0].key, CATALOG[1].key] })
    await useLibraryStore.getState().load()
    useAppStore.getState().navigate({ kind: 'playlist', id: plId, name: '筛选测试歌单' })
  })()`)
  await wait(`document.querySelectorAll('[data-row="track"]').length === 2`)
  await page.evaluate(`(() => {
    const input = document.querySelector('input[aria-label="筛选歌单曲目"]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '晴天')
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  check('歌单支持关键词筛选并显示匹配数量', await wait(`document.querySelectorAll('[data-row="track"]').length === 1 && document.querySelector('main').textContent.includes('匹配 1/2 首')`))
  await click('button[aria-label="清除歌单筛选"]')
  await wait(`document.querySelectorAll('[data-row="track"]').length === 2`)
  await click('[data-row="track"] button[aria-label="加入歌单"]')
  check('加入歌单弹窗标记已收录歌单为已收录', await wait(`(() => {
    const dialog = document.querySelector('[role="dialog"][aria-label="加入歌单"]')
    if (!dialog) return false
    const row = [...dialog.querySelectorAll('button')].find((b) => b.textContent.includes('筛选测试歌单'))
    return Boolean(row && row.disabled && row.textContent.includes('已收录'))
  })()`))
  await click('[role="dialog"][aria-label="加入歌单"] button[aria-label="关闭"]')
  await page.evaluate(`(async () => {
    const { usePlayerStore } = await import('/src/features/player/playerStore.ts')
    await usePlayerStore.getState().clearQueue()
  })()`)
  await page.evaluate(`[...document.querySelectorAll('main button')].find(b => b.textContent.trim() === '加入队列').click()`)
  check(
    '歌单「加入队列」将曲目追加至播放队列',
    await waitAsync(`(await import('/src/features/player/playerStore.ts')).usePlayerStore.getState().queue?.items.length === 2`),
  )

  // Wave 12 回归 2：队列「存为歌单」创建新本地歌单并写入全部曲目
  await page.evaluate(`(async () => {
    const { useAppStore } = await import('/src/app/appStore.ts')
    const { usePlayerStore } = await import('/src/features/player/playerStore.ts')
    const items = usePlayerStore.getState().queue?.items ?? []
    if (items.length) await usePlayerStore.getState().playContext(items.map(t => t.key), 0)
    useAppStore.getState().setRail('queue')
  })()`)
  await wait(`[...document.querySelectorAll('aside button')].some(b => b.textContent.trim() === '存为歌单')`)
  await page.evaluate(`[...document.querySelectorAll('aside button')].find(b => b.textContent.trim() === '存为歌单').click()`)
  await wait(`!!document.querySelector('[role="dialog"][aria-label="存为歌单"] input[aria-label="歌单名"]')`)
  await page.evaluate(`(() => {
    const input = document.querySelector('[role="dialog"][aria-label="存为歌单"] input[aria-label="歌单名"]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, '队列保存测试')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    document.querySelector('[role="dialog"][aria-label="存为歌单"] button[type="submit"]').click()
  })()`)
  check(
    '队列支持存为新歌单并完整写入全部曲目',
    await waitAsync(`!document.querySelector('[role="dialog"][aria-label="存为歌单"]') && (await (async () => {
      const [{ useLibraryStore }, ipc] = await Promise.all([
        import('/src/features/library/libraryStore.ts'),
        import('/src/shared/lib/ipc.ts'),
      ])
      const saved = (useLibraryStore.getState().playlists ?? []).find(p => p.name === '队列保存测试')
      if (!saved) return false
      const tracks = await ipc.libraryTracks(saved.id)
      return tracks.length === 2
    })())`),
  )

  // Wave 12 回归 3：下载页状态筛选、全部重试与播放全部
  await page.evaluate(`(async () => {
    const [{ useAppStore }, { useDownloadsStore }, { usePlayerStore }, { state }, { CATALOG }] = await Promise.all([
      import('/src/app/appStore.ts'),
      import('/src/features/downloads/downloadsStore.ts'),
      import('/src/features/player/playerStore.ts'),
      import('/src/shared/lib/mockEngine.ts'),
      import('/src/shared/lib/mockCatalog.ts'),
    ])
    await usePlayerStore.getState().clearQueue()
    state.downloads.push({
      key: CATALOG[2].key,
      title: CATALOG[2].title,
      cover: CATALOG[2].cover,
      state: 'failed',
      progress: 0,
      path: null,
      error: '测试失败',
    })
    await useDownloadsStore.getState().load()
    useAppStore.getState().navigate({ kind: 'downloads' })
  })()`)
  await wait(`!!document.querySelector('[role="group"][aria-label="下载状态筛选"]')`)
  await page.evaluate(`[...document.querySelectorAll('[role="group"][aria-label="下载状态筛选"] button')].find(b => b.textContent.includes('异常')).click()`)
  check(
    '下载状态筛选可隐藏已完成项、只看异常条目并显示全部重试入口',
    await wait(`document.querySelectorAll('main button[title="播放本地音频"]').length === 0 && document.querySelectorAll('main button[title="重试"]').length >= 1 && [...document.querySelectorAll('main button')].some(b => b.textContent.includes('全部重试'))`),
  )
  await page.evaluate(`[...document.querySelectorAll('main button')].find(b => b.textContent.includes('全部重试')).click()`)
  check(
    '下载页「全部重试」重新入队异常条目',
    await wait(`document.querySelectorAll('main button[title="重试"]').length === 0`),
  )
  await page.evaluate(`[...document.querySelectorAll('[role="group"][aria-label="下载状态筛选"] button')].find(b => b.textContent.includes('已完成')).click()`)
  await wait(`document.querySelectorAll('main button[title="播放本地音频"]').length >= 1 && [...document.querySelectorAll('main button')].some(b => b.textContent.includes('播放全部'))`)
  await page.evaluate(`[...document.querySelectorAll('main button')].find(b => b.textContent.includes('播放全部')).click()`)
  check(
    '下载页「播放全部」可实际启动本地音频播放',
    await waitAsync(`Boolean((await import('/src/features/player/playerStore.ts')).usePlayerStore.getState().snapshot?.track)`),
  )

  // Wave 12 回归 4：播放历史筛选与行内「观看视频」直达观看页
  await page.evaluate(`import('/src/app/appStore.ts').then(({ useAppStore }) => useAppStore.getState().navigate({ kind: 'history' }))`)
  await wait(`!!document.querySelector('input[aria-label="筛选播放历史"]') && document.querySelectorAll('[data-history-row]').length > 0`)
  const firstHistTitle = await page.evaluate(`document.querySelector('[data-history-row] button[data-history-play]')?.textContent?.trim() ?? ''`)
  await page.evaluate(`(() => {
    const input = document.querySelector('input[aria-label="筛选播放历史"]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(firstHistTitle.slice(0, 2))})
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  check('播放历史支持本地关键词筛选', await wait(`document.querySelectorAll('[data-history-row]').length >= 1 && document.querySelector('main').textContent.includes('匹配')`))
  await click('[data-history-row] button[title="更多操作"]')
  check(
    '播放历史操作面板仅保留单条删除项',
    await wait(`(() => {
      const panel = document.querySelector('[role="dialog"][aria-label="历史记录操作"]')
      if (!panel) return false
      const btns = [...panel.querySelectorAll('button')]
      return btns.length === 1 && btns[0].textContent.trim() === '删除这条记录'
    })()`),
  )
  await page.evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
  await wait(`!document.querySelector('[role="dialog"][aria-label="历史记录操作"]')`)
  await click('[data-history-row] button[title="观看视频"]')
  check('播放历史行内「观看视频」可直接进入观看页', await wait(`!!document.querySelector('[data-watch-player]')`))

  // Wave 16 回归：喜欢页「加入队列」、稍后再看筛选与「加入队列」
  await page.evaluate(`(async () => {
    const [{ useAppStore }, { usePlayerStore }] = await Promise.all([
      import('/src/app/appStore.ts'),
      import('/src/features/player/playerStore.ts'),
    ])
    await usePlayerStore.getState().clearQueue()
    useAppStore.getState().navigate({ kind: 'liked' })
  })()`)
  await wait(`[...document.querySelectorAll('main button')].some(b => b.textContent.trim() === '加入队列' && !b.disabled)`)
  await page.evaluate(`[...document.querySelectorAll('main button')].find(b => b.textContent.trim() === '加入队列').click()`)
  check(
    '喜欢页「加入队列」将曲目追加至播放队列',
    await waitAsync(`(await import('/src/features/player/playerStore.ts')).usePlayerStore.getState().queue?.items.length > 0`),
  )

  await page.evaluate(`(async () => {
    const [{ useAppStore }, { usePlayerStore }] = await Promise.all([
      import('/src/app/appStore.ts'),
      import('/src/features/player/playerStore.ts'),
    ])
    await usePlayerStore.getState().clearQueue()
    useAppStore.getState().navigate({ kind: 'watchLater' })
  })()`)
  await wait(`!!document.querySelector('input[aria-label="筛选稍后再看"]') && document.querySelectorAll('[data-watchlater-row]').length >= 2`)
  const laterTotal = await page.evaluate(`document.querySelectorAll('[data-watchlater-row]').length`)
  const firstLaterTitle = await page.evaluate(`document.querySelector('[data-watchlater-row] button:not([data-focus-id])')?.textContent?.trim() ?? ''`)
  await page.evaluate(`(() => {
    const input = document.querySelector('input[aria-label="筛选稍后再看"]')
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(firstLaterTitle)})
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  check(
    '稍后再看支持关键词筛选并清除恢复全部',
    (await wait(`document.querySelectorAll('[data-watchlater-row]').length === 1`)) &&
      (await click('button[aria-label="清除稍后再看筛选"]'), await wait(`document.querySelectorAll('[data-watchlater-row]').length === ${laterTotal}`)),
  )
  await page.evaluate(`[...document.querySelectorAll('main button')].find(b => b.textContent.trim() === '加入队列').click()`)
  check(
    '稍后再看「加入队列」将当前列表追加至播放队列',
    await waitAsync(`(await import('/src/features/player/playerStore.ts')).usePlayerStore.getState().queue?.items.length === ${laterTotal}`),
  )
}
