export async function checkListeningDevices(page, web, wait, check) {
  const control = `[...document.querySelectorAll('[role="switch"]')].find(button => button.textContent.includes('听视频时保持 Mac 唤醒'))`
  const checked = `(${control})?.getAttribute('aria-checked')`
  const openSettings = async (platform, width) => {
    await page.viewport(width, 820)
    const override = await page.cdp('Emulation.setNavigatorOverrides', { platform })
    if (override.error) throw new Error(override.error.message)
    await page.cdp('Page.navigate', { url: web })
    await wait(`navigator.platform === ${JSON.stringify(platform)} && !!document.querySelector('[data-home-recommend]')`)
    await page.evaluate(`import('/src/app/appStore.ts').then(app => app.useAppStore.getState().navigate({ kind: 'settings' }))`)
    await wait(`document.querySelector('h1')?.textContent === '设置'`)
  }

  await openSettings('MacIntel', 380)
  await page.evaluate(`localStorage.removeItem('preview.listenAwake')`)
  await openSettings('MacIntel', 380)
  await wait(`${checked} === 'false'`)
  check('380px 的 Mac 播放设置显示关闭的唤醒开关，行宽适合窗口', await page.evaluate(`(() => {
    const rect = (${control}).getBoundingClientRect()
    return rect.left >= 0 && rect.right <= innerWidth && rect.width > 0
  })()`))
  await page.evaluate(`(${control}).focus()`)
  await page.pressSpace()
  await wait(`${checked} === 'true'`)
  await openSettings('MacIntel', 1200)
  await wait(`${checked} === 'true'`)
  check('通过键盘开启，重新打开宽窗的设置仍然开启', true)
  await page.evaluate(`(${control}).click()`)
  await wait(`${checked} === 'false' && localStorage.getItem('preview.listenAwake') === 'false'`)
  check('点击关闭后保存原来的休眠行为', true)
  await openSettings('Win32', 380)
  check('Windows 的播放设置只显示本机可用的选项', await page.evaluate(`!(${control}) && !!document.querySelector('section [role="switch"]')`))
}
