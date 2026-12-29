const $ = id => document.getElementById(id)
const root = new URL('./', location.href)
const origin = location.origin
const text = new TextDecoder()
const encoder = new TextEncoder()
let current, controller, worker, busy = false
let total = 0
const validId = id => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id)
const supported = window.top === window.self && window.isSecureContext && navigator.serviceWorker && crypto.subtle && window.DecompressionStream
const msg = (s, error = false) => {
  $('note').textContent = s
  $('note').classList.toggle('bad', error)
}
function enterState(state) {
  busy = state
  $('pick').disabled = $('manual').disabled = $('enter').disabled = state
  $('progress').hidden = !state
}
async function download(url, options = {}) {
  if (url.origin !== origin) throw Error('origin')
  const init = {redirect: 'error', credentials: 'omit', ...options}
  if (!init.signal) init.signal = AbortSignal.timeout(35000)
  const result = await fetch(url, init)
  if (!result.ok) throw Error('request')
  return result
}
async function unseal(key, id, name, signal, reload = false) {
  if (!validId(id)) throw Error('entry')
  const url = new URL('p/' + id + '.box', root)
  const response = await download(url, {signal, cache: reload ? 'reload' : 'default'})
  const body = new Uint8Array(await response.arrayBuffer())
  const sum = new Uint8Array(await crypto.subtle.digest('SHA-256', body))
  if (Array.from(sum, c => c.toString(16).padStart(2, '0')).join('') !== id) throw Error('damaged')
  const params = {
    name: 'AES-GCM', iv: body.subarray(0, 12), tagLength: 128,
    additionalData: encoder.encode('SEU/preview/v1/' + name)
  }
  const decoded = new Uint8Array(await crypto.subtle.decrypt(params, key, body.subarray(12)))
  if (decoded[0] === 0) return decoded.slice(1).buffer
  if (decoded[0] !== 1) throw Error('encoding')
  const stream = new Blob([decoded.subarray(1)]).stream().pipeThrough(new DecompressionStream('gzip'))
  return new Response(stream).arrayBuffer()
}
async function latest() {
  const url = new URL('version.json', root)
  url.searchParams.set('t', String(Date.now()))
  const {id} = await (await download(url, {cache: 'no-store'})).json()
  if (!validId(id)) throw Error('catalog')
  return id
}
async function openLibrary(key, id) {
  const data = await unseal(key, id, 'catalog')
  const catalog = JSON.parse(text.decode(data))
  if (catalog.version !== 1 || !catalog.files?.['index.html']) throw Error('catalog')
  return {key, id, files: catalog.files}
}

function reply(e) {
  if (e.source?.scriptURL !== new URL('play/worker.js', root).href || e.origin !== origin ||
      e.data?.type !== 'preview-file' || e.ports.length !== 1) return
  const port = e.ports[0]
  const send = (status, bytes) => {
    port.postMessage({status, bytes}, bytes ? [bytes] : [])
    port.close()
  }
  if (!current || e.source !== worker?.active || e.data.edition !== current.id) return send(423)
  const path = e.data.path
  if (typeof path !== 'string' || !Object.hasOwn(current.files, path)) return send(404)
  const abort = new AbortController()
  port.onmessage = () => abort.abort()
  const session = current
  unseal(session.key, session.files[path], path, abort.signal, e.data.reload).then(bytes => {
    if (session !== current) return send(423)
    total += bytes.byteLength
    if (!$('gate').hidden) msg('正在打开校园 · ' + (total / 1e6).toFixed(1) + ' MB')
    send(200, bytes)
  }, () => send(502))
}
async function connect() {
  if (worker?.active) return
  const instance = await navigator.serviceWorker.register(new URL('play/worker.js', root), {
    scope: new URL('play/', root).href, updateViaCache: 'none'
  })
  if (!instance.active || instance.installing || instance.waiting) {
    const pending = instance.installing || instance.waiting
    if (!pending) throw Error('worker')
    await new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error('worker')), 35000)
      const check = () => {
        if (pending.state === 'activated' || pending.state === 'redundant') {
          clearTimeout(timeout)
          if (pending.state === 'activated') resolve()
          else reject(Error('worker'))
        }
      }
      pending.addEventListener('statechange', check)
      check()
    })
  }
  worker = instance
}
function clientPath() {
  const {port1, port2} = new MessageChannel()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      port1.close()
      reject(Error('worker'))
    }, 6000)
    port1.onmessage = e => {
      clearTimeout(timer)
      port1.close()
      if (/^[\w-]{8,80}$/.test(e.data)) resolve(e.data)
      else reject(Error('worker'))
    }
    worker.active.postMessage('preview-client', [port2])
  })
}
function launch(session, client) {
  const target = new URL('play/v2/' + client + '/' + session.id + '/index.html', root)
  const q = new URLSearchParams(location.search).get('quality')
  if (['low', 'standard', 'high'].includes(q)) target.searchParams.set('quality', q)
  target.hash = location.hash
  total = 0
  current = session
  controller?.abort()
  controller = new AbortController()
  const {signal} = controller
  const frame = $('play')
  const recover = () => {
    controller.abort()
    current = null
    frame.hidden = true
    frame.src = 'about:blank'
    $('gate').hidden = false
    enterState(false)
    msg('这一页没有载入成功。请检查网络并重新选择钥匙。', true)
  }
  const deadline = setTimeout(recover, 90000)
  signal.addEventListener('abort', () => clearTimeout(deadline), {once: true})
  frame.addEventListener('load', () => {
    clearTimeout(deadline)
    if (!frame.contentDocument?.querySelector('#world')) return recover()
    $('gate').hidden = true
    enterState(false)
    frame.focus()
    frame.contentWindow.addEventListener('hashchange', () => {
      history.replaceState(null, '', location.pathname + location.search + frame.contentWindow.location.hash)
    }, {signal})
    frame.contentWindow.dispatchEvent(new Event('resize'))
  }, {once: true, signal})
  msg('正在打开校园…')
  frame.hidden = false
  frame.src = target.href
}
async function unlock(secret) {
  if (busy || !supported) return
  enterState(true)
  msg('正在本机验证…')
  try {
    if (!/^[a-zA-Z0-9_-]{43}$/.test(secret)) throw Error('format')
    const raw = Uint8Array.from(atob(secret.replaceAll('-', '+').replaceAll('_', '/') + '='), c => c.charCodeAt(0))
    const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt'])
    raw.fill(0)
    const id = await latest()
    const session = await openLibrary(key, id)
    await connect()
    launch(session, await clientPath())
  } catch (err) {
    current = null
    enterState(false)
    msg(err.name === 'OperationError' || err.message === 'format' ?
      '钥匙不匹配，请选择收到的预览钥匙文件。' : '无法打开预览，请检查网络并用新版 Chrome 或 Edge 重试。', true)
  }
}
async function fromFile(file) {
  if (!file || busy) return
  if (file.size > 160) return msg('请选择单独收到的 .txt 钥匙文件。', true)
  try { await unlock((await file.text()).trim()) }
  catch { msg('无法读取这个文件，请重新选择。', true) }
}
$('pick').onclick = () => $('file').click()
$('file').onchange = () => {
  const file = $('file').files[0]
  $('file').value = ''
  void fromFile(file)
}
$('manual').onclick = () => {
  const el = $('form')
  el.hidden = !el.hidden
  $('manual').setAttribute('aria-expanded', String(!el.hidden))
  $('secret').value = ''
  if (!el.hidden) $('secret').focus()
}
$('form').onsubmit = e => {
  e.preventDefault()
  const value = $('secret').value.trim()
  $('secret').value = ''
  void unlock(value)
}
for (const type of ['dragover', 'dragleave', 'drop']) {
  window.addEventListener(type, e => {
    if (current) return
    e.preventDefault()
    $('pick').classList.toggle('hover', type === 'dragover')
    if (type === 'drop') void fromFile(e.dataTransfer.files[0])
  })
}
if (!supported) {
  $('pick').disabled = $('manual').disabled = true
  msg('请用启用了网站数据的新版 Chrome 或 Edge 打开 HTTPS 预览。', true)
} else navigator.serviceWorker.addEventListener('message', reply)
addEventListener('hashchange', () => {
  if (current && $('gate').hidden) $('play').contentWindow.location.hash = location.hash
})
let lastCheck = 0
document.addEventListener('visibilitychange', async () => {
  if (document.hidden || !current || busy || Date.now() - lastCheck < 90000) return
  lastCheck = Date.now()
  try { $('update').hidden = current.id === await latest() } catch {}
})
$('update').onclick = async () => {
  if (!current || busy) return
  busy = true
  $('update').disabled = true
  try {
    const next = await openLibrary(current.key, await latest())
    const client = await clientPath()
    if (!confirm('切换版本会重新载入校园。请先保存当前进度。现在切换吗？')) return
    $('update').hidden = true
    enterState(true)
    $('gate').hidden = false
    launch(next, client)
  } catch {
    $('update').textContent = '更新未成功，点此重试'
  } finally {
    if ($('gate').hidden) busy = false
    $('update').disabled = false
  }
}
