import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { close, evaluate, waitFor } from './webview.mjs'

const stage = process.argv[2]
assert.ok(['seed', 'verify'].includes(stage))
const key = 'BV1Upgrade01'
const web = JSON.parse(await readFile('source/scripts/fixtures/v013-web-storage.json', 'utf8'))
try {
  await waitFor('document.querySelector(\'input[aria-label="顶栏搜索"]\') && !!window.__TAURI_INTERNALS__?.invoke', 'The installed application did not open')
  await waitFor("window.__TAURI_INTERNALS__.invoke('queue_state').then(q => q.items.length === 2)", 'Saved listening queue was not restored')
  const saved = await evaluate(`(async () => {
    const invoke = window.__TAURI_INTERNALS__.invoke.bind(window.__TAURI_INTERNALS__)
    return {
      history: await invoke('library_history_timed', {limit:10,before_played_at:null,before_id:null}),
      downloads: await invoke('downloads_list'),
      queue: await invoke('queue_state'),
      awake: await invoke('listen_awake', {enabled:null}),
    }
  })()`)
  assert.deepEqual(saved.queue.items.map(t => t.key), ['BV1Upgrade02', key])
  assert.equal(saved.queue.index, 1)
  assert.equal(saved.awake, true)
  const history = saved.history.find(row => row.track.key === key)
  assert.equal(history.page_no, 2)
  assert.equal(history.position_ms, 51000)
  const download = saved.downloads.find(row => row.key === key)
  assert.equal(download.state, 'done')
  const digest = data => createHash('sha256').update(data).digest('hex')
  const audioHash = digest(await readFile(download.path))
  assert.equal(audioHash, digest(await readFile('source/crates/core/tests/fixtures/local-playback.m4a')))
  if (stage === 'seed') {
    const readback = await evaluate(`(() => {
      const fixture = ${JSON.stringify(web)}
      for (const [k, v] of Object.entries(fixture)) localStorage.setItem(k, v)
      return Object.fromEntries(Object.keys(fixture).map(k => [k, localStorage.getItem(k)]))
    })()`)
    assert.deepEqual(readback, web)
  } else {
    await waitFor(`localStorage.getItem('oh-bilibili:watch-pos:${key}:1') === null`, 'Old split progress was not migrated at startup')
    const progress = await evaluate(`window.__TAURI_INTERNALS__.invoke('watch_progress',{keys:[${JSON.stringify(key)}]})`)
    assert.equal(progress[key].last_page, 2)
    assert.deepEqual(progress[key].parts.map(p => [p.page,p.position_ms,p.duration_ms]), [[1,11000,90000],[2,51000,90000]])
    const noteKey = 'oh-bilibili:watch-note:' + key
    assert.equal(await evaluate(`localStorage.getItem(${JSON.stringify(noteKey)})`), web[noteKey])
    await evaluate(`document.querySelector('nav[aria-label="主导航"] button[aria-label="设置"]').click()`)
    await waitFor(`document.querySelector('[role="combobox"][aria-label="下一 P 预加载"]')?.value === 'off'`, 'The saved preload preference did not reach Settings')
    await writeFile('release-output/windows-upgrade.json', JSON.stringify({
      previous: '0.1.3', current: '0.1.4', historyMs: history.position_ms, partMs: progress[key].parts.map(p => p.position_ms),
      queue: saved.queue.items.map(t => t.key), queueIndex: saved.queue.index, audioHash, bookmark: web[noteKey],
      listenAwake: saved.awake, nextPagePreload: 'off',
    }, null, 2))
  }
  console.log('Installed upgrade profile check passed:', stage)
} finally {
  close()
}
