export async function checkVisualConsistency(page, web, wait, check) {
  const visit = view => page.evaluate(`import('/src/app/appStore.ts').then(m => m.useAppStore.getState().navigate(${JSON.stringify(view)}))`)
  const open = async query => {
    const url = web + '?' + query
    await page.evaluate(`location.href = ${JSON.stringify(url)}`)
    await wait(`location.href === ${JSON.stringify(url)} && document.querySelector('[data-home-recommend]')`)
  }
  const press = async (key, code) => {
    for (const type of ['keyDown', 'keyUp']) await page.keyEvent({ type, key, code: key, windowsVirtualKeyCode: code })
  }
  for (const [scheme, width] of [['light', 1280], ['dark', 740]]) {
    await page.emulateMedia([{ name: 'prefers-color-scheme', value: scheme }])
    await page.viewport(width, 820)
    await open('loggedIn=1&liveRooms=1&directMedia=1&scheme=' + scheme)
    await visit({ kind: 'settings' })
    const picker = "document.querySelector('[role=combobox][aria-label=\"下一 P 预加载\"]')"
    await wait(picker)
    await page.evaluate(`(${picker}).focus()`)
    await press('Enter', 13)
    await wait(`(${picker}).getAttribute('aria-expanded') === 'true'`)
    const last = await page.evaluate("[...document.querySelectorAll('[role=listbox] [role=option]')].at(-1).dataset.value")
    await press('End', 35)
    await press('Enter', 13)
    await wait(`(${picker}).getAttribute('aria-expanded') === 'false'`)
    check(scheme + ' 下拉键盘选择并保留焦点', await page.evaluate(`document.activeElement === ${picker} && ${picker}.value === ${JSON.stringify(last)}`))
    await press('Enter', 13)
    await wait(`(${picker}).getAttribute('aria-expanded') === 'true'`)
    await press('Escape', 27)
    await wait(`(${picker}).getAttribute('aria-expanded') === 'false'`)

    await visit({ kind: 'downloads' })
    await wait("document.querySelector('[role=progressbar]')")
    check(scheme + ' 下载行有进度底槽与图标操作', await page.evaluate(`(() => {
      const bar = document.querySelector('[role=progressbar]')
      return getComputedStyle(bar).backgroundColor !== getComputedStyle(document.querySelector('main')).backgroundColor &&
        bar.clientHeight >= 4 && Number(bar.getAttribute('aria-valuenow')) > 0 && Number(bar.getAttribute('aria-valuenow')) < 100 &&
        document.querySelector('button[title=文件改名] svg') && !!document.querySelector('button[title=在文件夹中显示] svg')
    })()`))
    await page.evaluate(`window.coverLoading = new Set()
      new MutationObserver(() => {
        for (const status of document.querySelectorAll('main [role=status][aria-label]')) {
          window.coverLoading.add(status.getAttribute('aria-label'))
        }
      }).observe(document.querySelector('main'), { childList: true, subtree: true })`)
    await visit({ kind: 'live' })
    await wait("document.querySelector('[data-live-hero] .cover-frame')")
    check(scheme + ' 直播首卡按 16:9 裁切', await page.evaluate(`(() => {
      const image = document.querySelector('[data-live-hero] .cover-frame')
      const box = image.getBoundingClientRect()
      return Math.abs(box.width / box.height - 16 / 9) < 0.01 && getComputedStyle(image).objectFit === 'cover'
    })()`))
    await page.evaluate("document.querySelector('[data-live-hero] img').dispatchEvent(new Event('error'))")
    await wait("document.querySelector('[data-live-hero] [data-cover-fallback]')")
    await visit({ kind: 'bangumi' })
    await wait("document.querySelector('button[title] .aspect-video, #scroll-main .cover-frame')")
    check(scheme + ' 番剧标题和竖封面', await page.evaluate(`document.querySelector('#scroll-main .text-page-title')?.textContent.trim() === '番剧' &&
      [...document.querySelectorAll('#scroll-main .cover-frame')].some(img => img.parentElement.style.aspectRatio === '3 / 4')`))
    check(scheme + ' 直播和番剧首屏先显示骨架', await page.evaluate("window.coverLoading.has('正在取直播间') && window.coverLoading.has('正在取榜单')"))
    await visit({ kind: 'messages', tab: 'direct' })
    await wait("document.querySelector('[data-direct-peer=\"5000\"]')")
    await page.evaluate("document.querySelector('[data-direct-peer=\"5000\"]').click()")
    await wait("document.querySelector('[data-direct-card] .cover-frame')")
    check(scheme + ' 私信视频卡片使用封面', await page.evaluate("document.querySelector('[data-direct-card] img.cover-frame').getBoundingClientRect().width > 0"))
    await visit({ kind: 'favs', moments: true })
    await wait("document.querySelector('main')?.innerText.includes('还没有名场面')")
    check(scheme + ' 名场面空态保留收藏入口说明', await page.evaluate("document.querySelector('main').innerText.includes('收藏名场面') && !!document.querySelector('main .text-page-title')"))
  }

  await page.evaluate('location.reload()')
  await wait("document.querySelector('[data-home-recommend]')")
  await visit({ kind: 'downloads' })
  await wait("document.querySelector('main [title=晴天]')")
  check('重开页面仍从下载记录读取同一张封面', await page.evaluate(`(async () => {
    const { useDownloadsStore } = await import('/src/features/downloads/downloadsStore.ts')
    const { trackByTitle } = await import('/src/shared/lib/mockCatalog.ts')
    const record = useDownloadsStore.getState().items.find(item => item.title === '晴天')
    const image = document.querySelector('main [title=晴天]').closest('.group').querySelector('.cover-frame')
    return record.cover === trackByTitle('晴天').cover && image?.src === new URL(record.cover, location.href).href
  })()`))

  for (const failure of ['retryable', 'rate_limited', 'needs_login']) {
    await open('listError=' + failure)
    await visit({ kind: 'favs' })
    await wait("document.querySelector('main').innerText.includes('读不到收藏夹')")
    const detail = await page.evaluate("document.querySelector('main').innerText")
    const login = failure === 'needs_login'
    check('收藏夹按错误原因给出操作 ' + failure, login ? detail.includes('去登录') :
      detail.includes('重试') && detail.includes(failure === 'rate_limited' ? '3 秒后重试' : '检查一下网络'))
    await page.clickExactText(login ? '去登录' : '重试')
    if (login) await wait("document.querySelector('[role=dialog][aria-label=扫码登录]')")
    await wait("document.querySelector('main .text-page-title') && !document.querySelector('main').innerText.includes('读不到收藏夹')")
    check(login ? '登录后收藏夹自动重试' : '收藏夹在原页重试 ' + failure, true)
  }
  await page.viewport(1440, 900)
  await open('loggedIn=1&seasonFollow=1&multiP=1')
  await page.evaluate("document.querySelector('[data-track-card] button[aria-label^=观看]').click()")
  await wait("document.querySelector('[data-season-episode] button[aria-current]')")
  check('正在观看的合集封面完整显示，并与侧栏和分 P 使用同一选中标记', await page.evaluate(`(() => {
    const selected = [
      document.querySelector('nav[aria-label="主导航"] [aria-current]'),
      document.querySelector('[data-watch-pages] [aria-pressed="true"]'),
      document.querySelector('[data-season-episode] button[aria-current]')
    ]
    const [nav, part, episode] = selected
    const color = getComputedStyle(nav).backgroundColor
    return color !== 'rgba(0, 0, 0, 0)' && episode.disabled && [part, episode].every(row =>
      getComputedStyle(row).opacity === '1' && getComputedStyle(row).backgroundColor === color &&
      getComputedStyle(row, '::before').content !== 'none')
  })()`))
  const selectedNav = 'nav[aria-label="主导航"] [aria-current]'
  const navPoint = await page.evaluate(`(() => {
    const row = document.querySelector('${selectedNav}')
    const rect = row.getBoundingClientRect()
    return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
  })()`)
  await page.mouseEvent({ type: 'mouseMoved', ...navPoint })
  check('指针移到当前导航仍保留选中底色', await page.evaluate(`(() => {
    const nav = document.querySelector('${selectedNav}:hover')
    const part = document.querySelector('[data-watch-pages] [aria-pressed="true"]')
    return nav && getComputedStyle(nav).backgroundColor === getComputedStyle(part).backgroundColor
  })()`))
  check('观看页标题、投稿信息、弹幕输入栏沿用相同正文字体', await page.evaluate(`
    ['.watch-head-stats','.watch-dm-toolbar','.watch-actions'].every(selector =>
      getComputedStyle(document.querySelector(selector)).fontFamily === getComputedStyle(document.querySelector('.watch-head h1')).fontFamily)
  `))
  await page.viewport(380, 760)
  check('窄窗标题和听视频入口各自完整可见', await page.evaluate(`(() => {
    const title = document.querySelector('.watch-head h1').getBoundingClientRect()
    const listen = document.querySelector('.watch-listen-button').getBoundingClientRect()
    return listen.top >= title.bottom && listen.right <= innerWidth && listen.left >= 0 && listen.width > 30
  })()`))
  check('页面没有脚本异常', page.runtimeErrors.length === 0)
}
