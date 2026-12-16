import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

async function measureContrast(samples, screenshot) {
  const frame = screenshot && new Image()
  if (frame) {
    frame.src = 'data:image/png;base64,' + screenshot
    await frame.decode()
  }
  const ctx = new OffscreenCanvas(1, 1).getContext('2d')
  const rgb = () => ctx.getImageData(0, 0, 1, 1).data
  const paint = (color, alpha = 1) => {
    ctx.globalAlpha = alpha
    ctx.fillStyle = color
    ctx.fillRect(0, 0, 1, 1)
    ctx.globalAlpha = 1
  }
  const luminance = (rgb) => {
    const linear = Array.from(rgb.slice(0, 3), (channel) => {
      const value = channel / 255
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
    })
    return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722
  }
  return samples.map(([selector, , pseudo]) => {
    const element = document.querySelector(selector)
    if (!element?.getClientRects().length) return 0
    const parseOpacity = (value) => {
      const n = Number.parseFloat(value)
      return Number.isFinite(n) ? n : 1
    }
    let textAlpha = 1
    if (frame) {
      const box = element.getBoundingClientRect()
      ctx.drawImage(frame, Math.round(box.right - 8), Math.round(box.top + box.height / 2), 1, 1, 0, 0, 1, 1)
      const style = pseudo ? getComputedStyle(element, pseudo) : getComputedStyle(element)
      textAlpha = parseOpacity(style.opacity)
    } else {
      const chain = []
      for (let node = element; node; node = node.parentElement) {
        const style = getComputedStyle(node)
        chain.push({ bg: style.backgroundColor, opacity: parseOpacity(style.opacity) })
      }
      paint('white')
      let inheritedAlpha = 1
      for (const layer of chain.reverse()) {
        inheritedAlpha *= layer.opacity
        paint(layer.bg, inheritedAlpha)
      }
      textAlpha = inheritedAlpha * (pseudo ? parseOpacity(getComputedStyle(element, pseudo).opacity) : 1)
    }
    const backdrop = luminance(rgb())
    paint(pseudo ? getComputedStyle(element, pseudo).backgroundColor : getComputedStyle(element).color, textAlpha)
    const text = luminance(rgb())
    return (Math.max(backdrop, text) + 0.05) / (Math.min(backdrop, text) + 0.05)
  })
}

async function checkThemes(page, web, wait, check) {
  const output = process.env.SMOKE_SCREENSHOT_DIR
  if (output) await mkdir(output, { recursive: true })
  const capture = async () => {
    await wait("!document.getElementById('boot-splash')")
    await page.evaluate(`Promise.all([
      document.fonts.ready,
      ...document.getAnimations().filter(animation =>
        animation.playState === 'running' && animation.effect.getTiming().iterations !== Infinity
      ).map(animation => animation.finished.catch(() => undefined)),
    ]).then(() => true)`)
    const { result } = await page.cdp('Page.captureScreenshot', { format: 'png' })
    return result.data
  }
  const screenshot = async (name, frame) => {
    if (output) await writeFile(join(output, name + '.png'), Buffer.from(frame ?? await capture(), 'base64'))
  }
  const one = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const click = async selector => {
    await wait(one(selector))
    await page.evaluate(one(selector) + '.click()')
  }
  const visit = view => page.evaluate("import('/src/app/appStore.ts').then(m => m.useAppStore.getState().navigate(" + JSON.stringify(view) + "))")
  const settings = () => visit({ kind: 'settings' })
  const media = scheme => page.emulateMedia([{ name: 'prefers-color-scheme', value: scheme }])
  const radio = mode => '[role=radiogroup][aria-label="主题"] input[value="' + mode + '"]'
  const checked = mode => one(radio(mode)) + '?.checked'
  const theme = scheme => 'document.documentElement.dataset.theme === ' + JSON.stringify(scheme)
  const choose = async (mode, scheme = mode) => {
    await click(radio(mode))
    await wait(checked(mode) + ' && ' + theme(scheme))
  }
  const ready = '[data-home-recommend]'
  await page.cdp('Page.enable')
  const boot = await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: '(' + function () {
    const observer = new MutationObserver(() => {
      const splash = document.getElementById('boot-splash')
      const root = document.getElementById('root')
      if (!splash || !root) return
      observer.disconnect()
      window.themeBoot = {
        scheme: document.documentElement.dataset.theme,
        background: getComputedStyle(splash).backgroundColor,
        beforeReact: root.childElementCount === 0,
      }
    })
    observer.observe(document, { childList: true, subtree: true })
  } + ')()' })
  const reload = async () => {
    const time = await page.evaluate('performance.timeOrigin')
    await page.cdp('Page.reload')
    await wait('performance.timeOrigin !== ' + time + ' && ' + one(ready))
  }
  const verifyBoot = async (scheme) => {
    const actual = await page.evaluate('window.themeBoot')
    const background = scheme === 'dark' ? 'rgb(20, 22, 25)' : 'rgb(246, 247, 248)'
    check(scheme + ' React 挂载前的遮罩 ' + JSON.stringify(actual), actual?.beforeReact && actual.scheme === scheme && actual.background === background)
  }

  await page.viewport(1320, 900)
  await media('dark')
  await page.cdp('Page.navigate', { url: web + '?loggedIn=1&liveRooms=1&directMedia=1' })
  await wait(one(ready))
  await page.evaluate("localStorage.removeItem('oh-bilibili:theme')")
  await reload()
  await verifyBoot('dark')
  await settings()
  check('无本地偏好时默认跟随系统', await wait(checked('system') + ' && ' + theme('dark')))
  const time = await page.evaluate('performance.timeOrigin')
  await media('light')
  await wait(theme('light'))
  await media('dark')
  check('系统主题在当前页面实时生效',
    await wait(theme('dark') + ' && ' + checked('system') + ' && performance.timeOrigin === ' + time))

  const blockThemeStorage = async (method, error) => {
    const { result } = await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source: '(' + function (method, error) {
      const original = Storage.prototype[method]
      Storage.prototype[method] = function (key, ...args) {
        if (key === 'oh-bilibili:theme') throw new DOMException('测试主题缓存受限', error)
        return original.call(this, key, ...args)
      }
    } + ')(' + JSON.stringify(method) + ', ' + JSON.stringify(error) + ')' })
    return () => page.cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: result.identifier })
  }
  await page.evaluate("localStorage.setItem('oh-bilibili:theme', 'light')")
  const unblockRead = await blockThemeStorage('getItem', 'SecurityError')
  await reload()
  await verifyBoot('dark')
  await settings()
  check('主题缓存读取抛 SecurityError 时仍挂载并跟随系统', await wait(checked('system') + ' && ' + theme('dark')))
  await unblockRead()
  await page.evaluate("localStorage.removeItem('oh-bilibili:theme')")

  const unblockWrite = await blockThemeStorage('setItem', 'QuotaExceededError')
  await reload()
  await settings()
  await choose('light')
  await wait(one('[role=radiogroup][aria-label="主题"][aria-busy=false]'))
  check('主题缓存写入抛 QuotaExceededError 时仍切换且不提示保存失败', await page.evaluate(`
    localStorage.getItem('oh-bilibili:theme') === null &&
    getComputedStyle(document.documentElement).colorScheme === 'light' &&
    !document.body.textContent.includes('保存主题')
  `))
  await unblockWrite()
  await reload()
  await settings()

  for (const scheme of ['light', 'dark']) {
    const opposite = scheme === 'light' ? 'dark' : 'light'
    const contrast = async (name, samples, frame) => {
      await wait(samples.map(([selector]) => one(selector)).join(' && '))
      await page.evaluate(`Promise.all(
        document.getAnimations().filter(animation =>
          animation.playState === 'running' && animation.effect?.getTiming().iterations !== Infinity
        ).map(animation => animation.finished.catch(() => undefined))
      ).then(() => true)`)
      const ratios = await page.evaluate('(' + measureContrast + ')(...'+ JSON.stringify([samples, frame]) + ')')
      check(scheme + ' ' + name + ' 对比度 ' + ratios.map(ratio => ratio.toFixed(2)).join(' / '),
        ratios.every((ratio, index) => ratio >= (samples[index][1] ?? 4.5)))
    }
    await media(opposite)
    await choose(scheme)
    await reload()
    await verifyBoot(scheme)
    check(scheme + ' 显式选择刷新后仍覆盖系统',
      await page.evaluate(theme(scheme) + ' && getComputedStyle(document.documentElement).colorScheme === ' + JSON.stringify(scheme)))
    await wait(one('[data-home-feed] [data-track-card]'))
    await contrast('发现', [
      ['nav[aria-label="主导航"] [aria-current]'],
      ['[data-home-hero-grid] button > span:nth-child(2)'],
    ])
    await screenshot('home-' + scheme)

    await page.evaluate(one('[data-home-feed] [data-track-card]') +
      ".dispatchEvent(new MouseEvent('contextmenu', { bubbles:true, cancelable:true, clientX:320, clientY:410 }))")
    await contrast('右键菜单', [['[role=menuitem]']])
    await click('[role=menuitem]:last-child')
    await contrast('Toast', [['.toast-in [class*="text-1"]'], ['.toast-in > span', 3]])
    await click('.toast-in button[aria-label="关闭提示"]')

    await page.evaluate("import('/src/app/appStore.ts').then(m => m.useAppStore.getState().setHeroQuery('晴天'))")
    await wait(one('.search-results-tabs'))
    await contrast('搜索', [['.search-results-tabs [aria-current]'], ['main [data-track-card] mark']])
    await wait(one('main [data-track-card]'))
    await screenshot('search-' + scheme)

    await visit({ kind: 'popular' })
    await contrast('热门', [['[data-hot-page] .text-page-title', 3], ['main [data-wide-card] .text-work-name']])

    await visit({ kind: 'ranking' })
    await contrast('排行榜前三名', [
      ['[data-rank="1"] .num'],
      ['[data-rank="2"] .num'],
      ['[data-rank="3"] .num'],
    ])

    await visit({ kind: 'bangumi' })
    await contrast('番剧前三名角标', [
      ['#scroll-main > .grid > button:nth-child(1) span.num.left-0.top-0'],
      ['#scroll-main > .grid > button:nth-child(2) span.num.left-0.top-0'],
      ['#scroll-main > .grid > button:nth-child(3) span.num.left-0.top-0'],
    ])

    await visit({ kind: 'following' })
    await contrast('关注筛选激活计数', [['[data-following-filter="all"] .num']])

    await settings()
    await contrast('设置', [[radio(scheme) + ' + span'], ['[role=combobox][aria-label="下一 P 预加载"]']])
    await screenshot('settings-' + scheme)
    await click('[role=combobox][aria-label="下一 P 预加载"]')
    await contrast('Select', [['.choice-menu [aria-selected=true]'], ['.choice-menu [role=option]']])
    await click('[role=combobox][aria-label="下一 P 预加载"]')

    await visit({ kind: 'profile' })
    await contrast('个人中心', [['[data-profile-account] button'], ['[data-profile-account] .num']])
    await screenshot('profile-' + scheme)

    await visit({ kind: 'downloads' })
    await contrast('已下载', [['main .text-page-title', 3], ['main span[title=晴天]']])

    await visit({ kind: 'library' })
    await contrast('曲库', [['main .text-page-title', 3], ['[data-track-count]']])
    await wait(one('[data-playlist-name]'))
    check(scheme + ' 曲库可打开新建歌单', await page.clickExactText('新建歌单'))
    await contrast('Modal', [['[role=dialog][aria-label="新建歌单"] h2'], ['[aria-label="歌单名"]']])
    await click('[role=dialog][aria-label="新建歌单"] button[aria-label=关闭]')

    await visit({ kind: 'home' })
    await click('[data-home-feed] button[aria-label^="观看"]')
    await contrast('观看页', [['.watch-head h1', 3], ['.watch-head-stats'], ['[data-watch-danmaku-toolbar] [aria-label="发弹幕"]']])
    await screenshot('watch-' + scheme)
    if (scheme === 'light') {
      const quality = '[data-watch-controls] button[title="画质"]'
      await click(quality)
      const selected = quality + '[aria-expanded=true] + div > button[aria-pressed=true]'
      await wait(one(selected) + '?.textContent.trim() === "自动"')
      await contrast('画质菜单选中项', [[selected]], await capture())
      await click(quality)
    } else {
      await contrast('弹幕开关圆点与轨道', [['.watch-dm-toggle[aria-pressed=true] .watch-dm-indicator', 3, '::after']])
    }
    await click('[data-watch-danmaku-toolbar] [aria-label="弹幕设置"]')
    await contrast('弹幕设置', [['.danmaku-settings-title'], ['.danmaku-setting-choice[aria-pressed=true]']])
    await click('[aria-label="关闭弹幕设置"]')
    await click('button[aria-label="分享"]')
    await contrast('分享主按钮', [['[role="dialog"][aria-label="分享"] button[aria-live="polite"]']])
    await click('[role="dialog"][aria-label="分享"] button[aria-label="关闭"]')

    await page.evaluate(`(async () => {
      const { CATALOG } = await import('/src/shared/lib/mockCatalog.ts')
      const { usePlayerStore } = await import('/src/features/player/playerStore.ts')
      await usePlayerStore.getState().playContext(CATALOG.slice(0, 2).map(track => track.key), 0)
    })()`)
    await click('button[aria-label="打开播放舞台"]')
    const stageFrame = await capture()
    check(scheme + ' 听歌舞台标记 dialog 与 aria-modal 语义', await page.evaluate(`(() => {
      const stage = document.querySelector('.stage')
      return stage?.getAttribute('role') === 'dialog' && stage?.getAttribute('aria-modal') === 'true'
    })()`))
    await contrast('听歌舞台', [
      ['.stage button[aria-label="退出舞台"]'],
      ['[data-stage-lyrics] button:not([data-current])'],
    ], stageFrame)
    await contrast('听歌舞台播放键', [['.stage .media-primary', 3]])
    await screenshot('stage-' + scheme, stageFrame)
    await click('.stage button[aria-label="退出舞台"]')
    await wait('!document.querySelector(".stage")')

    await visit({ kind: 'precious' })
    await wait(one('.precious-editing-desk'))
    await screenshot('precious-' + scheme)
    await visit({ kind: 'messages', tab: 'direct' })
    await wait(one('.messages-header-content'))
    await screenshot('messages-' + scheme)

    await settings()
    check(scheme + ' 刷新后外观保留同一选项', await wait(checked(scheme)))
  }
  await choose('system', 'light')
  await page.evaluate(one(radio('system')) + '.focus()')
  for (const type of ['keyDown', 'keyUp']) {
    await page.keyEvent({ type, key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 })
  }
  check('外观分段支持方向键选择', await wait(checked('dark') + ' && ' + theme('dark')))
  await choose('system', 'light')
  await page.cdp('Page.removeScriptToEvaluateOnNewDocument', { identifier: boot.result.identifier })
}

export async function checkVisualConsistency(page, web, wait, check) {
  await checkThemes(page, web, wait, check)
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
  const fromFeed = "document.querySelector('[data-home-feed] [data-track-card] button[aria-label^=观看]')"
  await wait(fromFeed)
  await page.evaluate(fromFeed + '.click()')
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
