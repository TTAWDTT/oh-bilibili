import { setTimeout as delay } from 'node:timers/promises'

let page
for (let i = 0; i < 60 && !page; i++) {
  try {
    const response = await fetch('http://127.0.0.1:19864/json/list')
    const targets = await response.json()
    page = targets.find(t => t.type === 'page' && /^https?:\/\/tauri\.localhost\//.test(t.url))
  } catch {}
  if (!page) await delay(1000)
}
if (!page) throw Error('No installed oh-bilibili WebView2 page was available')

const ws = new WebSocket(page.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })
let id = 0
const pending = new Map()
ws.onmessage = event => {
  const reply = JSON.parse(event.data)
  const done = pending.get(reply.id)
  if (!done) return
  pending.delete(reply.id)
  if (reply.error) done.reject(new Error(reply.error.message))
  else done.resolve(reply.result)
}
function send(method, params) {
  const seq = ++id
  return new Promise((resolve, reject) => {
    pending.set(seq, { resolve, reject })
    ws.send(JSON.stringify({ id: seq, method, params }))
  })
}
async function evaluate(expression) {
  const reply = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (reply.exceptionDetails) throw Error(reply.exceptionDetails.text)
  return reply.result.value
}
async function waitFor(expression, error) {
  for (let i = 0; i < 120; i++) {
    const result = await evaluate(expression)
    if (result) return result
    await delay(250)
  }
  throw Error(error)
}
export { evaluate, send, waitFor }
export const close = () => ws.close()
