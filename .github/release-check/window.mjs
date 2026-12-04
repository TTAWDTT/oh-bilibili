import { writeFile } from 'node:fs/promises'
import { close, evaluate, send, waitFor } from './webview.mjs'
try {
  await waitFor("document.querySelector('input[aria-label=顶栏搜索]') && !!document.querySelector('button[aria-label=发现]')", 'The installed window did not render search and Discover')
  await waitFor(`(async () => {
    const mark = document.querySelector('nav[aria-label="主导航"] button[aria-label="发现"] [aria-hidden="true"]')
    if (!mark?.getBoundingClientRect().width) return false
    const mask = getComputedStyle(mark).maskImage
    if (!mask.startsWith('url("')) return false
    const image = new Image()
    image.src = mask.slice(5, -2)
    await image.decode()
    return image.naturalWidth > 0
  })()`, 'Discover icon did not load inside the installed application')
  const caption = "document.querySelector('[role=group][aria-label=窗口]')"
  await waitFor(`!!${caption}?.querySelector('button[aria-label=最小化]') && !!${caption}.querySelector('button[aria-label=关闭窗口]')`, 'The native Windows window controls did not appear')
  const maximized = "window.__TAURI_INTERNALS__.invoke('plugin:window|is_maximized',{label:'main'})"
  const initial = await evaluate(maximized)
  const windowStates = [initial]
  for (const [label, expected] of [[initial ? '还原窗口' : '最大化', !initial], [initial ? '最大化' : '还原窗口', initial]]) {
    const button = `${caption}.querySelector('button[aria-label="${label}"]')`
    await waitFor(`!!${button}`, 'Window resize button did not update')
    await evaluate(`${button}.click()`)
    await waitFor(`${maximized}.then(value => value === ${expected})`, 'Window resize button did not change native maximized state')
    windowStates.push(await evaluate(maximized))
  }
  await writeFile('release-output/windows-window.json', JSON.stringify({ maximized: windowStates }))
  if (process.env.VERIFY_NO_AUDIO === '1') {
    await evaluate("document.querySelector('nav[aria-label=主导航] button[aria-label=已下载]').click()")
    const localPlay = "document.querySelector('button[aria-label=\"播放本地音频 升级前的分集\"]')"
    await waitFor('!!' + localPlay, 'The recording from v0.1.4 did not appear under Downloads')
    await evaluate(localPlay + '.click()')
    const deviceErrors = "[...document.querySelectorAll('[role=status]')].filter(e => e.textContent.includes('没有可用的输出设备') && e.textContent.includes('连接耳机或扬声器'))"
    const notice = await waitFor(deviceErrors + '[0]?.textContent', 'Playing without an output device did not show a sound-device error')
    await evaluate(deviceErrors + '.forEach(e => e.querySelector(\'button[aria-label=关闭提示]\').click())')
    await waitFor(deviceErrors + '.length === 0', 'The earlier sound-device notice could not be dismissed')
    const retry = "document.querySelector('.media-transport.media-bar button[aria-label=播放]:enabled')"
    await waitFor('!!' + retry, 'The normal playback control cannot retry after a sound-device error')
    await evaluate(retry + '.click()')
    const retryNotice = await waitFor(deviceErrors + '[0]?.textContent', 'The playback control did not report the sound-device error on retry')
    const player = await evaluate("window.__TAURI_INTERNALS__.invoke('player_state')")
    if (!['idle', 'faulted', 'paused'].includes(player.phase)) throw Error('The player unexpectedly reported ' + player.phase)
    if (await evaluate("!!document.querySelector('.media-transport-core button[aria-label=暂停]')")) throw Error('The player controls reported playback without an output')
    const playbackCheck = { notice, retryNotice, phase: player.phase }
    await writeFile('release-output/windows-no-audio.json', JSON.stringify(playbackCheck, null, 2))
    console.log('No output device playback check:', JSON.stringify(playbackCheck))
  }
  await evaluate("document.querySelector('nav[aria-label=主导航] button[aria-label=收藏夹]').click()")
  const highlights = "[...document.querySelectorAll('nav[aria-label=收藏分类] button')].find(b => b.textContent === '名场面')"
  await waitFor('!!' + highlights, 'Unable to open Favorites in the installed application')
  await evaluate(highlights + '.click()')
  await waitFor("document.querySelector('main')?.textContent.includes('还没有名场面')", 'The guest highlights view did not render')
  const png = await send('Page.captureScreenshot', { format: 'png' })
  await writeFile('release-output/windows-startup.png', Buffer.from(png.data, 'base64'))
  console.log('Windows WebView2 rendered the Discover icon, search and the guest highlights tab from the installed application.')
} finally {
  close()
}
