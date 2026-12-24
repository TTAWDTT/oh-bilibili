import assert from 'node:assert/strict'
import { readMigratedStorage } from '../apps/desktop/src/shared/lib/storage.ts'

function installStorage(entries = [], overrides = {}) {
  const map = new Map(entries)
  const ops = []
  const storage = {
    getItem(key) {
      ops.push(['get', key])
      return map.has(key) ? map.get(key) : null
    },
    setItem(key, value) {
      ops.push(['set', key, String(value)])
      map.set(key, String(value))
    },
    removeItem(key) {
      ops.push(['remove', key])
      map.delete(key)
    },
    ...overrides,
  }
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: storage,
  })
  return { map, ops }
}

// 1. 全新空存储：返回 null，不写不删
{
  const { map, ops } = installStorage()
  assert.equal(readMigratedStorage('oh-bilibili:autoplay', 'bilimusic.autoplay'), null)
  assert.deepEqual(ops, [
    ['get', 'oh-bilibili:autoplay'],
    ['get', 'bilimusic.autoplay'],
  ])
  assert.equal(map.size, 0)
}

// 2. 新键优先于旧键（含空字符串值），不覆盖不删旧键
{
  const { map, ops } = installStorage([
    ['oh-bilibili:search-history', '["new"]'],
    ['bilimusic.searchHistory', '["old"]'],
  ])
  assert.equal(readMigratedStorage('oh-bilibili:search-history', 'bilimusic.searchHistory'), '["new"]')
  assert.deepEqual(ops, [['get', 'oh-bilibili:search-history']])
  assert.equal(map.get('bilimusic.searchHistory'), '["old"]')
}
{
  const { map, ops } = installStorage([
    ['oh-bilibili:k', ''],
    ['bilimusic.k', 'legacy'],
  ])
  assert.equal(readMigratedStorage('oh-bilibili:k', 'bilimusic.k'), '')
  assert.deepEqual(ops, [['get', 'oh-bilibili:k']])
  assert.equal(map.get('bilimusic.k'), 'legacy')
}

// 3. 仅有旧键：返回旧值、写入新键、删除旧键；二次读取直接命中新键
{
  const { map, ops } = installStorage([['bilimusic.nextPagePreload', 'off']])
  assert.equal(
    readMigratedStorage('oh-bilibili:watch:next-page-preload', 'bilimusic.nextPagePreload'),
    'off',
  )
  assert.equal(map.get('oh-bilibili:watch:next-page-preload'), 'off')
  assert.equal(map.has('bilimusic.nextPagePreload'), false)
  assert.deepEqual(ops, [
    ['get', 'oh-bilibili:watch:next-page-preload'],
    ['get', 'bilimusic.nextPagePreload'],
    ['set', 'oh-bilibili:watch:next-page-preload', 'off'],
    ['remove', 'bilimusic.nextPagePreload'],
  ])

  ops.length = 0
  assert.equal(
    readMigratedStorage('oh-bilibili:watch:next-page-preload', 'bilimusic.nextPagePreload'),
    'off',
  )
  assert.deepEqual(ops, [['get', 'oh-bilibili:watch:next-page-preload']])
}

// 4. 配额满 / setItem 抛错：安全返回旧值且不删除旧键，零数据丢失
{
  const { map, ops } = installStorage([['bilimusic.volume', '0.42']], {
    setItem() {
      throw new Error('QuotaExceededError')
    },
  })
  assert.equal(readMigratedStorage('oh-bilibili:volume', 'bilimusic.volume'), '0.42')
  assert.equal(map.get('bilimusic.volume'), '0.42')
  assert.equal(map.has('oh-bilibili:volume'), false)
  assert.equal(ops.some(([op]) => op === 'remove'), false)
}

// 5. removeItem 抛错但 setItem 成功：新键保留且返回旧值不抛错
{
  const { map } = installStorage([['bilimusic.autoplay', '0']], {
    removeItem() {
      throw new Error('SecurityError')
    },
  })
  assert.equal(readMigratedStorage('oh-bilibili:watch:autoplay', 'bilimusic.autoplay'), '0')
  assert.equal(map.get('oh-bilibili:watch:autoplay'), '0')
  assert.equal(map.get('bilimusic.autoplay'), '0')
}

// 6. localStorage 不可用 / getItem 抛错：安全返回 null，不误覆盖新键
{
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    get() {
      throw new Error('SecurityError')
    },
  })
  assert.equal(readMigratedStorage('oh-bilibili:shortcuts', 'bilimusic.shortcuts'), null)
}
{
  const { map, ops } = installStorage([['bilimusic.shortcuts', '{"old":true}']], {
    getItem(key) {
      ops.push(['get', key])
      if (key === 'oh-bilibili:shortcuts') throw new Error('ReadError')
      return map.has(key) ? map.get(key) : null
    },
  })
  assert.equal(readMigratedStorage('oh-bilibili:shortcuts', 'bilimusic.shortcuts'), null)
  assert.deepEqual(ops, [['get', 'oh-bilibili:shortcuts']])
  assert.equal(map.has('oh-bilibili:shortcuts'), false)
}

// 7. 覆盖与删除语义：迁移后覆盖读新值，删除后不复活旧值
{
  const { map } = installStorage([['bilimusic.searchHistory', '["old"]']])
  assert.equal(readMigratedStorage('oh-bilibili:search-history', 'bilimusic.searchHistory'), '["old"]')
  assert.equal(map.has('bilimusic.searchHistory'), false)

  map.set('oh-bilibili:search-history', '["updated"]')
  assert.equal(readMigratedStorage('oh-bilibili:search-history', 'bilimusic.searchHistory'), '["updated"]')

  map.delete('oh-bilibili:search-history')
  assert.equal(readMigratedStorage('oh-bilibili:search-history', 'bilimusic.searchHistory'), null)
}
{
  const { map } = installStorage([['bilimusic.autoplay', '0']], {
    removeItem() {
      throw new Error('SecurityError')
    },
  })
  assert.equal(readMigratedStorage('oh-bilibili:watch:autoplay', 'bilimusic.autoplay'), '0')
  map.set('oh-bilibili:watch:autoplay', '1')
  assert.equal(readMigratedStorage('oh-bilibili:watch:autoplay', 'bilimusic.autoplay'), '1')
}

// 8. 相同新旧键时安全返回 null，不触发冗余读写
{
  const { ops } = installStorage()
  assert.equal(readMigratedStorage('oh-bilibili:same', 'oh-bilibili:same'), null)
  assert.deepEqual(ops, [['get', 'oh-bilibili:same']])
}

// 9. 真实模块端到端迁移验证（autoplay / nextPagePreload / searchHistory / shortcutSettings）
{
  const { map } = installStorage([
    ['bilimusic.autoplay', '0'],
    ['bilimusic.nextPagePreload', 'off'],
    ['bilimusic.searchHistory', '["洛天依","初音"]'],
    ['bilimusic.shortcuts', JSON.stringify({ danmaku: { code: 'KeyR', meta: false, ctrl: false, alt: false, shift: false } })],
  ])
  const { useAutoplay } = await import('../apps/desktop/src/features/watch/autoplay.ts')
  const { usePreloadSettings } = await import('../apps/desktop/src/features/watch/nextPagePreload.ts')
  const { useSearchHistory } = await import('../apps/desktop/src/shared/lib/searchHistory.ts')
  const { useShortcutSettings } = await import('../apps/desktop/src/features/settings/shortcutSettings.ts')

  assert.equal(useAutoplay.getState().enabled, false)
  assert.equal(map.get('oh-bilibili:watch:autoplay'), '0')
  assert.equal(map.has('bilimusic.autoplay'), false)
  useAutoplay.getState().setEnabled(true)
  assert.equal(map.get('oh-bilibili:watch:autoplay'), '1')
  assert.equal(map.has('bilimusic.autoplay'), false)

  assert.equal(usePreloadSettings.getState().policy, 'off')
  assert.equal(map.get('oh-bilibili:watch:next-page-preload'), 'off')
  assert.equal(map.has('bilimusic.nextPagePreload'), false)
  usePreloadSettings.getState().setPolicy('always')
  assert.equal(map.get('oh-bilibili:watch:next-page-preload'), 'always')

  assert.deepEqual(useSearchHistory.getState().items, ['洛天依', '初音'])
  assert.equal(map.get('oh-bilibili:search-history'), '["洛天依","初音"]')
  assert.equal(map.has('bilimusic.searchHistory'), false)
  useSearchHistory.getState().push('星尘')
  assert.deepEqual(JSON.parse(map.get('oh-bilibili:search-history')), ['星尘', '洛天依', '初音'])

  assert.equal(useShortcutSettings.getState().danmaku.code, 'KeyR')
  assert.equal(map.has('bilimusic.shortcuts'), false)
  assert.equal(JSON.parse(map.get('oh-bilibili:shortcuts')).danmaku.code, 'KeyR')
}

console.log('storage-migration-test 通过')
