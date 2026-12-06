import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { test } from 'node:test'

test('离开观看页时取消仍在等待旧进度导入的打开请求', async () => {
  const desktop = new URL('../apps/desktop/src/shared/lib/', import.meta.url)
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === new URL('ipc.ts', desktop).href && specifier === './mock') {
        return { url: 'data:text/javascript,export function mockInvoke() { throw Error("unexpected mock IPC") }', shortCircuit: true }
      }
      if (context.parentURL?.startsWith(desktop.href) && specifier.startsWith('./')) {
        return nextResolve(new URL(specifier + '.ts', context.parentURL).href, context)
      }
      return nextResolve(specifier, context)
    },
  })
  const commands = []
  const watchCalls = []
  const migrating = Promise.withResolvers()
  const imported = Promise.withResolvers()
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke(command, args) {
        commands.push(command)
        if (command === 'watch_open' || command === 'close_watch') watchCalls.push(args)
        if (command === 'import_watch_progress') {
          migrating.resolve()
          return imported.promise
        }
        return Promise.resolve()
      },
    },
  }
  const legacy = new Map([['oh-bilibili:watch-page:BVFixture', '1']])
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      get length() { return legacy.size },
      key(index) { return [...legacy.keys()][index] },
      getItem(key) { return legacy.get(key) ?? null },
      removeItem(key) { legacy.delete(key) },
    },
  })
  try {
    const { closeWatch, watchOpen } = await import(new URL('ipc.ts', desktop))
    const controller = new AbortController()
    const opening = watchOpen('BVFixture', 1, undefined, { signal: controller.signal, session: 'old' })
    await migrating.promise

    controller.abort()
    await closeWatch('BVFixture', 'old')
    imported.resolve()

    await assert.rejects(opening, { name: 'AbortError' })
    assert.deepEqual(commands, ['import_watch_progress', 'close_watch'])
    assert.equal(legacy.size, 0)

    await watchOpen('BVFixture', 2, 13_000, { session: 'current' })
    assert.deepEqual(commands, ['import_watch_progress', 'close_watch', 'watch_open'])
    assert.deepEqual(watchCalls[0], { key: 'BVFixture', session: 'old' })
    assert.equal(watchCalls[1].session, 'current')
    assert.equal(watchCalls[1].page, 2)
    assert.equal(watchCalls[1].resume_at, 13_000)

    await closeWatch()
    assert.deepEqual(watchCalls[2], { key: null, session: null })
  } finally {
    hooks.deregister()
    delete globalThis.window
    delete globalThis.localStorage
  }
})

test('播放错误提示对应仓库内的 Shaka 错误码', async () => {
  const { describePlaybackError } = await import('../apps/desktop/src/features/watch/shaka.ts')
  const vendor = await readFile(new URL('../apps/desktop/public/vendor/shaka-player.compiled.js', import.meta.url), 'utf8')
  assert.match(vendor, /REQUEST_FILTER_ERROR:1006/)
  assert.match(vendor, /CONTENT_UNSUPPORTED_BY_BROWSER:4032/)
  assert.match(describePlaybackError({ code: 1006 }), /视频请求处理失败/)
  assert.match(describePlaybackError({ code: 4032 }), /编码本机不支持/)
})
