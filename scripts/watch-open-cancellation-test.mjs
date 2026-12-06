import assert from 'node:assert/strict'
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
  const migrating = Promise.withResolvers()
  const imported = Promise.withResolvers()
  globalThis.window = {
    __TAURI_INTERNALS__: {
      invoke(command) {
        commands.push(command)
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
    const opening = watchOpen('BVFixture', 1, undefined, { signal: controller.signal })
    await migrating.promise

    controller.abort()
    await closeWatch()
    imported.resolve()

    await assert.rejects(opening, { name: 'AbortError' })
    assert.deepEqual(commands, ['import_watch_progress', 'close_watch'])
    assert.equal(legacy.size, 0)

    await watchOpen('BVFixture', 1)
    assert.deepEqual(commands, ['import_watch_progress', 'close_watch', 'watch_open'])
  } finally {
    hooks.deregister()
    delete globalThis.window
    delete globalThis.localStorage
  }
})
