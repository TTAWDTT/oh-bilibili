import assert from 'node:assert/strict'

const saved = new Map()
globalThis.localStorage = {
  getItem: (key) => saved.get(key) ?? null,
  setItem: (key, value) => saved.set(key, String(value)),
  removeItem: (key) => saved.delete(key),
}

// 导入前先放一段坏 JSON，确认读不出来时整张表回默认。
saved.set('oh-bilibili:shortcuts', '{ 不是 JSON')

const {
  DEFAULT_BINDINGS,
  SHORTCUT_ACTIONS,
  bindingLabel,
  bindingsOf,
  codeLabel,
  isSearchShortcut,
  isModifierOnly,
  sameBinding,
  useShortcutSettings,
} = await import('../apps/desktop/src/features/settings/shortcutSettings.ts')

assert.deepEqual(
  [...SHORTCUT_ACTIONS],
  [
    'playPause',
    'seekBack',
    'seekForward',
    'volumeDown',
    'volumeUp',
    'danmaku',
    'mute',
    'fullscreen',
    'webFullscreen',
    'favorite',
    'bookmark',
    'search',
  ],
  '十二个动作都在表里',
)
assert.deepEqual(
  Object.fromEntries(Object.entries(DEFAULT_BINDINGS).map(([action, binding]) => [action, binding.code])),
  {
    playPause: 'Space',
    seekBack: 'ArrowLeft',
    seekForward: 'ArrowRight',
    volumeDown: 'ArrowDown',
    volumeUp: 'ArrowUp',
    danmaku: 'KeyD',
    mute: 'KeyM',
    fullscreen: 'KeyF',
    webFullscreen: 'KeyW',
    favorite: 'KeyE',
    bookmark: 'KeyB',
    search: 'KeyK',
  },
  '默认键位与改造前一致',
)
assert.equal(DEFAULT_BINDINGS.search.meta, !DEFAULT_BINDINGS.search.ctrl, '顶栏搜索跟平台走 ⌘ 或 Ctrl')
assert.deepEqual(bindingsOf(useShortcutSettings.getState()), DEFAULT_BINDINGS, '损坏 JSON 回默认')
assert.equal('setBinding' in bindingsOf(useShortcutSettings.getState()), false, '快照只含持久化字段')

assert.equal(codeLabel('KeyA'), 'A')
assert.equal(codeLabel('Digit3'), '3')
assert.equal(codeLabel('Space'), '空格')
assert.equal(codeLabel('ArrowLeft'), '←')
assert.equal(codeLabel('ArrowRight'), '→')
assert.equal(codeLabel('Slash'), '/')
assert.equal(codeLabel('Enter'), '回车')
assert.equal(codeLabel('Tab'), 'Tab')
assert.equal(codeLabel('F5'), 'F5')
assert.equal(codeLabel('F12'), 'F12')
assert.equal(codeLabel('Whatever'), 'Whatever', '未知 code 原样返回')

const none = { meta: false, ctrl: false, alt: false, shift: false }
assert.equal(bindingLabel({ code: 'KeyK', ...none, meta: true }, true), '⌘K')
assert.equal(bindingLabel({ code: 'KeyK', ...none, ctrl: true }, false), 'Ctrl+K')
assert.equal(bindingLabel({ code: 'KeyR', ...none, ctrl: true, shift: true }, false), 'Ctrl+Shift+R')
assert.equal(bindingLabel({ code: 'Space', ...none }, true), '空格')

for (const code of [
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
]) {
  assert.equal(isModifierOnly(code), true, `${code} 是纯修饰键`)
}
assert.equal(isModifierOnly('KeyA'), false)
assert.equal(isModifierOnly('Space'), false)

assert.equal(sameBinding({ code: 'KeyD', ...none }, { code: 'KeyD', ...none }), true)
assert.equal(sameBinding({ code: 'KeyD', ...none }, { code: 'KeyD', ...none, shift: true }), false)
assert.equal(sameBinding({ code: 'KeyD', ...none }, { code: 'KeyE', ...none }), false)

const keyEvent = (over) => ({ code: 'KeyK', altKey: false, shiftKey: false, metaKey: false, ctrlKey: false, ...over })
assert.equal(isSearchShortcut(keyEvent({ metaKey: true }), DEFAULT_BINDINGS.search), true, '⌘K 命中')
assert.equal(isSearchShortcut(keyEvent({ ctrlKey: true }), DEFAULT_BINDINGS.search), true, 'Ctrl+K 也命中')
assert.equal(isSearchShortcut(keyEvent({}), DEFAULT_BINDINGS.search), false, '不带主修饰键不命中')
assert.equal(isSearchShortcut(keyEvent({ ctrlKey: true, shiftKey: true }), DEFAULT_BINDINGS.search), false, '多按 Shift 不命中')
assert.equal(isSearchShortcut(keyEvent({ ctrlKey: true, code: 'KeyJ' }), DEFAULT_BINDINGS.search), false, '换键后不再命中')

const customSearch = { code: 'KeyR', ...none, meta: true, ctrl: true }
assert.equal(isSearchShortcut(keyEvent({ code: 'KeyR', ctrlKey: true }), customSearch), false)
assert.equal(isSearchShortcut(keyEvent({ ctrlKey: true, metaKey: true }), DEFAULT_BINDINGS.search), false)

const conflict = useShortcutSettings
  .getState()
  .setBinding('danmaku', { code: 'KeyM', ...none })
assert.equal(conflict, 'mute', '和静音撞键时返回被换走的动作')
const swapped = bindingsOf(useShortcutSettings.getState())
assert.equal(swapped.danmaku.code, 'KeyM')
assert.equal(swapped.mute.code, 'KeyD', '互换后静音拿走弹幕原来的键')
const stored = JSON.parse(saved.get('oh-bilibili:shortcuts'))
assert.equal(stored.danmaku.code, 'KeyM', '冲突互换写回 localStorage')
assert.equal(stored.mute.code, 'KeyD')
assert.equal(useShortcutSettings.getState().setBinding('favorite', { code: 'KeyG', ...none }), null)
assert.equal(bindingsOf(useShortcutSettings.getState()).favorite.code, 'KeyG')

useShortcutSettings.getState().reset()
assert.deepEqual(bindingsOf(useShortcutSettings.getState()), DEFAULT_BINDINGS, '恢复默认清掉改键')
assert.deepEqual(JSON.parse(saved.get('oh-bilibili:shortcuts')), DEFAULT_BINDINGS, '恢复默认也落盘')

console.log('快捷键设置测试通过')
