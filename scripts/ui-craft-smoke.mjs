import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export async function checkUiCraft(page, web, wait, check) {
  const output = process.env.UI_CRAFT_CAPTURE_DIR
  const one = selector => `document.querySelector(${JSON.stringify(selector)})`
  const named = (scope, text) => `[...document.querySelectorAll(${JSON.stringify(scope + ' button')})].find(button => button.textContent.trim() === ${JSON.stringify(text)})`
  const click = async expression => {
    if (!await wait(expression)) throw Error('找不到点击目标 ' + expression)
    await page.evaluate(`${expression}.click()`)
  }
  const clickVisible = async expression => {
    await wait(expression)
    const point = await page.evaluate(`(() => {
      const button = ${expression}
      const rect = button.getBoundingClientRect()
      const x = rect.left + rect.width / 2
      const y = rect.top + rect.height / 2
      return button.contains(document.elementFromPoint(x, y)) ? { x, y } : null
    })()`)
    if (!point) throw Error('点击目标不在可见区域 ' + expression)
    await page.mouseEvent({ type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 })
    await page.mouseEvent({ type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 })
  }
  const route = kind => page.evaluate(`import('/src/app/appStore.ts').then(({useAppStore}) => useAppStore.getState().navigate({kind:${JSON.stringify(kind)}}))`)
  const load = async params => {
    const url = new URL(web)
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)
    await page.cdp('Page.navigate', { url: url.href })
    if (!await wait(`location.href === ${JSON.stringify(url.href)} && document.querySelector('[data-home-hero-grid]')`)) {
      throw Error('预览首页未加载 ' + url.href)
    }
  }
  const capture = async name => {
    if (!output) return
    await page.evaluate(`Promise.race([
      Promise.all([...document.images].filter(image => image.getBoundingClientRect().top < innerHeight).map(image => image.decode().catch(() => {}))),
      new Promise(resolve => setTimeout(resolve, 1500))
    ])`)
    const screenshot = await page.cdp('Page.captureScreenshot', { format: 'png' })
    await writeFile(join(output, name + '.png'), Buffer.from(screenshot.result.data, 'base64'))
  }

  await page.viewport(1320, 900)
  await load({ loggedIn: '1', listError: 'retryable', historyLong: '1' })
  const hero = '[data-home-hero-grid] button[data-focus-id^="herocard:"]'
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia([{ name: 'prefers-color-scheme', value: theme }])
    for (const width of [1200, 1320]) {
      await page.viewport(width, 900)
      const cards = await page.evaluate(`[...document.querySelectorAll(${JSON.stringify(hero)})].map(button => {
        const cover = button.querySelector('img').parentElement
        const overlay = cover.lastElementChild
        const [counts, duration] = overlay.children
        const [plays, danmaku] = counts.children
        const visible = [plays, danmaku, duration].filter(node => node.getClientRects().length)
        const bounds = overlay.getBoundingClientRect()
        return {
          width: bounds.width,
          danmaku: getComputedStyle(danmaku).display !== 'none',
          fits: visible.every((node, index) => {
            const range = document.createRange()
            range.selectNodeContents(node)
            const text = range.getBoundingClientRect()
            const next = visible[index + 1]?.getBoundingClientRect()
            return node.textContent.trim() && getComputedStyle(node).textOverflow !== 'ellipsis' &&
              text.width > 0 && text.left >= bounds.left && text.right <= bounds.right && (!next || text.right <= next.left)
          }),
        }
      })`)
      check(`${theme} ${width}px 首页 6 张小卡的播放量与时长完整可读`,
        cards?.length === 6 && cards.every(card => card.fits && card.danmaku === (card.width >= 190)))
      if (width === 1320) await capture('home-1320-' + theme)
    }
    await route('popular')
    const cover = one('[data-wide-card] button > img.cover-frame')
    await wait(cover)
    check(theme + ' 热门封面图透明时看得到主题底色', await page.evaluate(`(() => {
      const image = ${cover}
      if (!image) return false
      image.style.opacity = '0'
      const frame = image.parentElement
      const probe = document.createElement('span')
      probe.style.backgroundColor = 'var(--ga1)'
      frame.append(probe)
      const color = getComputedStyle(frame).backgroundColor
      const expected = getComputedStyle(probe).backgroundColor
      probe.remove()
      image.style.removeProperty('opacity')
      return color === expected && color !== 'rgba(0, 0, 0, 0)'
    })()`))
    await route('home')
    await wait(one(hero))
  }

  await route('library')
  check('歌单首次读取失败显示错误和重试', await wait(`(() => {
    const text = document.getElementById('main-content').textContent
    return text.includes('歌单列表没取到') && !text.includes('还没有歌单') && !!(${named('#main-content', '重试')})
  })()`))
  await click(named('#main-content', '重试'))
  check('重试恢复歌单列表', await wait(one('[data-playlist-name]')))

  await route('settings')
  check('设置只保留一个页面标题', await page.evaluate(`[...document.querySelectorAll('main h1, main h2')].filter(heading => heading.textContent.trim() === '设置').map(heading => heading.tagName).join() === 'H1'`))
  await page.viewport(380, 420)
  await page.evaluate("document.getElementById('scroll-main').scrollTop = 1000")
  const topButton = one('button[aria-label="回到顶部"]')
  if (!await wait(topButton)) throw Error('设置页滚动后没有返回顶部按钮')
  await page.evaluate(`${topButton}.focus()`)
  await page.pressSpace()
  check('返回顶部后焦点交回主要内容', await wait(`!${topButton} &&
    document.getElementById('scroll-main').scrollTop === 0 && document.activeElement.id === 'main-content'`))

  const mobileNav = 'nav[aria-label="主要导航"]'
  const mobileSelection = one(mobileNav + ' [aria-current="page"]')
  for (const [kind, label] of [
    ['popular', '发现'], ['ranking', '发现'], ['weekly', '发现'], ['precious', '发现'],
    ['history', '我的'], ['favs', '我的'], ['watchLater', '我的'], ['seasonFollows', '我的'],
    ['following', '我的'], ['downloads', '我的'], ['settings', '我的'], ['liked', '赞过'],
  ]) {
    await route(kind)
    check('窄窗 ' + kind + ' 选中' + label, await wait(`${mobileSelection}?.textContent.trim() === ${JSON.stringify(label)}`))
  }

  for (const width of [767, 768, 1023, 1024]) {
    await page.viewport(width, 900)
    await route('home')
    await click(one(hero))
    const controls = one('[data-watch-controls]')
    const discover = width < 1024 ? named(mobileNav, '发现') : one('nav[aria-label="主导航"] button[aria-label="发现"]')
    await wait(controls)
    check(width + 'px 观看页的主导航可用，播放器控件可点', await wait(`(() => {
      const controls = ${controls}
      const navButton = ${discover}
      if (!controls || !navButton || navButton.getAttribute('aria-current') !== 'page') return false
      const box = controls.getBoundingClientRect()
      const player = controls.closest('[data-watch-player]').getBoundingClientRect()
      const buttons = [...controls.querySelectorAll('button')].filter(button => button.getClientRects().length && !button.disabled)
      const reachable = button => {
        const rect = button.getBoundingClientRect()
        return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth &&
          button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
      }
      return box.left >= player.left && box.right <= player.right + 1 && reachable(navButton) &&
        buttons.length >= 5 && buttons.every(reachable)
    })()`))
    await page.evaluate(`${discover}.focus()`)
    await page.pressSpace()
    check(width + 'px 可以通过键盘导航返回发现', await wait(one(hero)))
  }

  await page.viewport(380, 780)
  await route('messages')
  const directTab = one('nav[aria-label="消息分类"] :is(button[aria-label="私信"],button[aria-label^="私信，"])')
  await click(directTab)
  const contact = one('[data-direct-peer="5000"]')
  if (!await wait(contact)) throw Error('私信联系人未加载')
  await page.evaluate(`${contact}.focus()`)
  await page.pressSpace()
  check('窄窗私信打开后聚焦返回联系人按钮', await wait("document.activeElement.getAttribute('aria-label') === '返回联系人'"))
  await page.pressSpace()
  check('窄窗退出私信后焦点回到同一联系人', await wait(`document.activeElement === ${contact}`))

  const back = one('button[aria-label="返回联系人"]')
  await page.viewport(768, 780)
  await page.evaluate(`${contact}.focus()`)
  await page.pressSpace()
  check('768px 打开私信时焦点留在原联系人', await wait(`${back} && document.activeElement === ${contact}`))
  await page.viewport(767, 780)
  check('私信缩到 767px 后焦点交给返回联系人按钮', await wait(`document.activeElement === ${back}`))
  await page.viewport(768, 780)
  check('私信拉宽到 768px 后焦点回到原联系人', await wait(`document.activeElement === ${contact}`))
  await click(named('.dm-contacts', '更多联系人'))
  const lastContact = one('[data-direct-peer="5003"]')
  if (!await wait(lastContact)) throw Error('末尾私信联系人未加载')
  await page.viewport(768, 350)
  await click(lastContact)
  await page.evaluate(`document.querySelector('.dm-list').scrollTop = 0`)
  const hiddenBefore = await page.evaluate(`(() => {
    const list = document.querySelector('.dm-list').getBoundingClientRect()
    const peer = ${lastContact}.getBoundingClientRect()
    return peer.bottom > list.bottom + 1
  })()`)
  await page.evaluate(`document.querySelector('.dm-contacts button[aria-label="刷新联系人"]').focus()`)
  await page.viewport(767, 350)
  await wait(`document.activeElement === ${back}`)
  await page.viewport(768, 350)
  check('私信长列表拉宽到 768px 后原联系人滚入可见区并获得焦点', hiddenBefore && await wait(`(() => {
    const list = document.querySelector('.dm-list')
    const peer = ${lastContact}
    if (!list || !peer || document.activeElement !== peer) return false
    const listBox = list.getBoundingClientRect()
    const peerBox = peer.getBoundingClientRect()
    return peerBox.top >= listBox.top - 1 && peerBox.bottom <= listBox.bottom + 1
  })()`))
  await page.viewport(768, 780)
  const composer = one('.dm-compose textarea')
  await page.evaluate(`${composer}.focus()`)
  await page.viewport(767, 780)
  check('私信跨断点时保留仍可见的输入框焦点', await wait(`document.activeElement === ${composer}`))
  await page.evaluate(`${directTab}.focus()`)
  await page.viewport(768, 780)
  check('私信跨断点时保留消息区外的焦点', await wait(`document.activeElement === ${directTab}`))
  await page.viewport(380, 780)

  await page.evaluate(`Promise.all([import('/src/features/player/playerStore.ts'), import('/src/shared/lib/mockCatalog.ts')])
    .then(([{usePlayerStore}, {CATALOG}]) => usePlayerStore.getState().playContext(CATALOG.slice(0, 2).map(track => track.key), 0))`)
  await click(one('button[aria-label="播放队列"]'))
  const rail = '[role="dialog"][aria-label="播放详情"]'
  await wait(`${one(rail + ' .bili-eq')}`)
  check('播放队列均衡器挂有 .bili-eq 动效类名且浅色下不使用纯白背景', await page.evaluate(`(() => {
    const bars = [...document.querySelectorAll('${rail} .bili-eq')]
    return bars.length === 3 && bars.every(bar => {
      const style = getComputedStyle(bar)
      return style.backgroundColor !== 'rgb(255, 255, 255)' && style.animationPlayState === 'running'
    })
  })()`))
  await page.evaluate(`import('/src/features/player/playerStore.ts').then(({usePlayerStore}) => usePlayerStore.getState().toggle())`)
  check('暂停播放后队列均衡器动效暂停', await wait(`(() => {
    const bars = [...document.querySelectorAll('${rail} .bili-eq')]
    return bars.length === 3 && bars.every(bar => getComputedStyle(bar).animationPlayState === 'paused')
  })()`))
  await page.evaluate(`import('/src/features/player/playerStore.ts').then(({usePlayerStore}) => usePlayerStore.getState().toggle())`)
  for (const label of ['队列', '歌词']) {
    const tab = named(rail, label)
    await click(tab)
    await click(tab)
    check('重复点击 ' + label + ' 标签时播放抽屉保持打开', await wait(`${tab}?.getAttribute('aria-pressed') === 'true'`))
  }
  await page.keyEvent({ type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  await page.keyEvent({ type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
  check('Esc 关闭播放抽屉', await wait(`!${one(rail)}`))

  await route('home')
  const contextMenu = expression => page.evaluate(`${expression}.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }))`)
  check('应用没有拦截主内容空白区的系统右键', await contextMenu(one('main')))
  await wait(one(hero))
  check('推荐卡片接管右键并显示应用菜单', (await contextMenu(one(hero))) === false && await wait(one('[role="menu"]')))

  await page.viewport(380, 420)
  await route('bangumi')
  const scroller = one('#scroll-main')
  await wait(one('#scroll-main section h3'))
  const bangumiTabs = 'nav[aria-label="番剧浏览"]'
  const mineTab = named(bangumiTabs, '我的追番')
  const publicTab = named(bangumiTabs, '公共番剧')
  const scrollDown = () => page.evaluate(`(() => {
    const box = ${scroller}
    box.scrollTop = Math.min(260, box.scrollHeight - box.clientHeight)
    return box.scrollTop
  })()`)
  const thumb = one('#scroll-main > .grid button[title] .cover-frame')
  const publicCover = await page.evaluate(`${thumb}.parentElement.parentElement.title`)
  const publicTop = await scrollDown()
  for (const theme of ['light', 'dark']) {
    await page.emulateMedia([{ name: 'prefers-color-scheme', value: theme }])
    await wait(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`)
    check(theme + ' 番剧切换栏有不透明底色和底边线，列表从栏下开始', await page.evaluate(`(() => {
      const bar = ${one(bangumiTabs)}
      const style = getComputedStyle(bar)
      return style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.borderBottomWidth === '1px' &&
        style.borderBottomColor !== style.backgroundColor &&
        bar.getBoundingClientRect().bottom <= ${scroller}.getBoundingClientRect().top
    })()`))
  }
  const tabFocused = tab => `document.activeElement === ${tab} && ${tab}.getAttribute('aria-pressed') === 'true'`
  await clickVisible(mineTab)
  check('公共榜单滚动后可以点进我的追番，焦点留在已选标签', publicTop > 100 && await wait(tabFocused(mineTab)))
  await wait(thumb)
  const mineTop = await scrollDown()
  await clickVisible(publicTab)
  check('从追番列表深处切回公共榜单，保留滚动位置和焦点', await wait(
    `${tabFocused(publicTab)} && ${thumb}?.parentElement.parentElement.title === ${JSON.stringify(publicCover)} &&
      Math.abs(${scroller}.scrollTop - ${publicTop}) < 2`))
  await clickVisible(mineTab)
  check('再次打开我的追番也恢复滚动位置和焦点', mineTop > 30 && await wait(
    `${tabFocused(mineTab)} && Math.abs(${scroller}.scrollTop - ${mineTop}) < 2`))

  await page.viewport(1320, 900)
  const search = word => page.evaluate(`import('/src/app/appStore.ts').then(({useAppStore}) => useAppStore.getState().setHeroQuery(${JSON.stringify(word)}))`)
  const card = one('[data-search-results] [data-track-card]')
  const loading = "[...document.querySelectorAll('[data-search-results] [role=status]')].find(status => status.textContent.includes('正在 B 站里翻…'))"
  await search('晴天')
  if (!await wait(card)) throw Error('搜索未返回首批结果')
  const sort = named('.search-sort-row', '最多播放')
  const filterChanged = await page.evaluate(`new Promise(resolve => {
    ${sort}.click()
    requestAnimationFrame(() => resolve(!!${loading} && !${card}))
  })`)
  check('切换排序后一帧内隐藏旧结果并显示加载态', filterChanged)
  if (!await wait(card)) throw Error('筛选后的结果未加载')
  const video = named('nav[aria-label="搜索结果分类"]', '视频')
  check('切换结果分类后一帧内进入加载态', await page.evaluate(`new Promise(resolve => {
    ${video}.click()
    requestAnimationFrame(() => resolve(!!${loading} && !${card}))
  })`))
  if (!await wait(card)) throw Error('视频分类未加载')
  await search('海底')
  check('提交新词后只显示当前关键词的结果', await wait(`${card}?.dataset.trackTitle.includes('海底')`))

  await page.viewport(380, 420)
  const pagingQuery = '翻页回归'
  await page.evaluate(`import('/src/shared/lib/mockCatalog.ts').then(({ CATALOG }) => {
    CATALOG.push(...Array.from({ length: 16 }, (_, index) => ({
      ...CATALOG[0], key: 'search-paging-' + index, title: ${JSON.stringify(pagingQuery)} + ' ' + (index + 1),
    })))
  })`)
  await search(pagingQuery)
  const rank = named('.search-sort-row', '综合排序')
  const filter = one('.search-filter-toggle')
  await clickVisible(filter)
  await clickVisible(rank)
  const resultCount = `${one('.search-video-heading .num')}?.textContent.trim()`
  await wait(`${resultCount} === '已加载 8 个'`)
  await page.evaluate(`${scroller}.scrollTop = ${scroller}.scrollHeight`)
  check('综合排序滚到第 2 页，累计 16 条结果', await wait(`${resultCount} === '已加载 16 个'`))
  await page.evaluate(`${scroller}.scrollTop = 0`)
  await clickVisible(sort)
  check('翻页后切到最多播放，渲染首批 8 条结果', await wait(
    `${sort}.getAttribute('aria-pressed') === 'true' && ${resultCount} === '已加载 8 个' && !${loading}`))
  await clickVisible(rank)
  check('切回综合排序后从第 1 页渲染，退出加载态', await wait(
    `${rank}.getAttribute('aria-pressed') === 'true' && ${resultCount} === '已加载 8 个' &&
      ${card}?.dataset.trackTitle === ${JSON.stringify(pagingQuery + ' 1')} && !${loading}`))
  await page.viewport(1320, 900)

  await route('dynamic')
  const tabs = 'nav[aria-label="动态分类"]'
  const videos = named(tabs, '视频投稿')
  await click(videos)
  check('动态切签后的高亮与 aria-pressed 一致', await wait(`(() => {
    const pressed = [...document.querySelectorAll('${tabs} [aria-pressed="true"]')]
    return pressed.length === 1 && pressed[0] === ${videos} && Number(getComputedStyle(pressed[0]).fontWeight) >= 500
  })()`))

  await page.viewport(380, 360)
  await load({ loggedIn: '1', historyLong: '1' })
  await route('library')
  await wait(one('[data-playlist-name]'))
  await page.evaluate(`(() => {
    const url = new URL(location.href)
    url.searchParams.set('listError', 'retryable')
    history.replaceState(null, '', url)
  })()`)
  const emit = type => page.evaluate(`import('/src/shared/lib/mockEngine.ts').then(({emit}) => emit({type:${JSON.stringify(type)}}))`)
  await emit('library_changed')
  check('歌单刷新失败保留已有列表', await wait(`${one('[data-playlist-name]')} && ${one('main [role=status]')}?.textContent.includes('歌单列表没取到')`))

  await page.evaluate(`history.replaceState(null, '', '?loggedIn=1&historyLong=1')`)
  await route('downloads')
  const localPlay = one('button[aria-label^="播放本地音频"]')
  await wait(localPlay)
  const downloadOffset = await scrollDown()
  await page.evaluate(`history.replaceState(null, '', '?loggedIn=1&historyLong=1&listError=retryable')`)
  await emit('downloads_changed')
  check('下载刷新失败保留原列表和滚动位置', downloadOffset > 0 && await wait(`
    ${localPlay} && ${one('main [role=status]')}?.textContent.includes('下载列表没取到') &&
    Math.abs(${one('#scroll-main')}.scrollTop - ${downloadOffset}) < 2`))
  await click(named('main', '重试'))
  await wait(`!${named('main', '重试')}`)
  check('本地播放和文件操作在窄窗常驻，按钮至少 28px', await page.evaluate(`
    ['播放本地音频','文件改名','在文件夹中显示','删除本地音频'].every(label => {
      const button = document.querySelector('button[aria-label^="' + label + '"]')
      const rect = button?.getBoundingClientRect()
      return rect?.width >= 28 && rect.height >= 28 && getComputedStyle(button).opacity === '1'
    })`))
  const narrowLayout = await page.evaluate(`(() => {
    const inputEl = document.querySelector('input[aria-label="顶栏搜索"]')
    const input = inputEl?.getBoundingClientRect()
    const submit = inputEl?.form?.querySelector('button[type="submit"]')?.getBoundingClientRect()
    const titleEl = document.querySelector('#scroll-main span[title="晴天"]')
    const titleBox = titleEl?.parentElement?.getBoundingClientRect()
    return {
      inputW: Math.round(input?.width ?? 0),
      submitW: Math.round(submit?.width ?? 0),
      submitRight: Math.round(submit?.right ?? 0),
      innerWidth,
      titleContainerW: Math.round(titleBox?.width ?? 0),
      titleTruncated: titleEl ? titleEl.scrollWidth > titleEl.clientWidth + 1 : true,
    }
  })()`)
  check(
    `380px 顶栏搜索框与提交按钮、已下载标题均保持可读宽度 ${JSON.stringify(narrowLayout)}`,
    narrowLayout.inputW >= 100 &&
      narrowLayout.submitW > 0 &&
      narrowLayout.submitRight <= narrowLayout.innerWidth + 1 &&
      narrowLayout.titleContainerW >= 160 &&
      !narrowLayout.titleTruncated,
  )

  await page.evaluate(`history.replaceState(null, '', '?loggedIn=1&historyLong=1')`)
  await route('history')
  await wait(one('[data-history-row]'))
  const historyOffset = await scrollDown()
  await page.evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
  await route('settings')
  await page.evaluate(`history.replaceState(null, '', '?loggedIn=1&historyLong=1&listError=retryable')`)
  await route('history')
  check('历史刷新失败保留已有记录和滚动位置', historyOffset > 100 && await wait(`
    ${one('main [role=status]')}?.textContent.includes('读取历史失败') &&
    ${one('[data-history-row]')} && Math.abs(${one('#scroll-main')}.scrollTop - ${historyOffset}) < 2`))

  await page.evaluate(`${scroller}.scrollTop = 0`)
  await clickVisible(named('main', '清空历史'))
  await clickVisible(named('main', '清空'))
  const emptyHistory = one('[data-history-empty]')
  check('刷新失败后确认清空历史，旧错误消失并聚焦空态', await wait(
    `${emptyHistory}?.textContent.includes('还没有播放记录') &&
      document.activeElement === ${emptyHistory} &&
      !${one('[data-history-row]')} && !document.querySelector('main').textContent.includes('读取历史失败')`))

  // Wave 11 回归 1：收起的 Select 聚焦时，不匹配选项前缀的单键快捷键仍可触发全局动作。
  await page.viewport(1320, 900)
  await route('settings')
  const preloadSelect = one('[role="combobox"][aria-label="下一 P 预加载"]')
  await wait(preloadSelect)
  const dmBefore = await page.evaluate(`import('/src/features/player/danmakuSettings.ts').then(({useDanmakuSettings}) => useDanmakuSettings.getState().enabled)`)
  await page.evaluate(`${preloadSelect}.focus()`)
  await page.keyEvent({ type: 'keyDown', key: 'd', code: 'KeyD', windowsVirtualKeyCode: 68 })
  await page.keyEvent({ type: 'keyUp', key: 'd', code: 'KeyD', windowsVirtualKeyCode: 68 })
  check('收起的 Select 放行单键全局快捷键且不误弹下拉菜单', await wait(`(() => {
    const trigger = ${preloadSelect}
    return trigger?.getAttribute('aria-expanded') === 'false'
  })()`) && (await page.evaluate(`import('/src/features/player/danmakuSettings.ts').then(({useDanmakuSettings}) => useDanmakuSettings.getState().enabled)`)) !== dmBefore)
  await page.evaluate(`import('/src/features/player/danmakuSettings.ts').then(({useDanmakuSettings}) => useDanmakuSettings.getState().setEnabled(${JSON.stringify(dmBefore)}))`)

  // Wave 11 回归 2：当前无曲目时清空队列，播放队列入口与撤销条在撤销窗口内仍可达，撤销后队列保持打开且恢复曲目。
  await page.evaluate(`Promise.all([import('/src/features/player/playerStore.ts'), import('/src/shared/lib/mockCatalog.ts')])
    .then(async ([{usePlayerStore}, {CATALOG}]) => {
      const store = usePlayerStore.getState()
      await store.playContext(CATALOG.slice(0, 2).map(track => track.key), 0)
      await store.clearQueue()
      const current = usePlayerStore.getState().snapshot
      if (current) usePlayerStore.setState({ snapshot: { ...current, phase: 'stopped', track: null } })
    })`)
  const queueToggle = one('button[aria-label="播放队列"]:not([disabled])')
  await wait(queueToggle)
  await click(queueToggle)
  check('无当前曲目时撤销窗口仍可打开队列并显示撤销条', await wait(`${one('[data-queue-undo]')}?.textContent.includes('撤销')`))
  await click(one('[data-queue-undo] button'))
  check('点击撤销后恢复队列曲目且右栏保持打开', await wait(`!${one('[data-queue-undo]')} && document.querySelectorAll('[data-queue-remove]').length >= 2 && document.querySelector('.rail-slot')?.dataset.open === 'true'`))

  // Wave 11 回归 3：未登录态观看页不应把非空 auth 对象误判为已登录，弹幕栏显示「登录后发弹幕」。
  await load({})
  await click(one(hero))
  await wait(one('[data-watch-danmaku-toolbar]'))
  check('未登录态观看页弹幕栏显示登录入口而非输入框', await wait(`(() => {
    const bar = ${one('[data-watch-danmaku-toolbar]')}
    if (!bar) return false
    const loginBtn = [...bar.querySelectorAll('button')].some((button) => button.textContent.trim() === '登录后发弹幕')
    return loginBtn && !bar.querySelector('input[aria-label="发弹幕"]')
  })()`))
}
