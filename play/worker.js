// Only the game frame is in this scope. Each request needs a live,
// unlocked parent. Nothing confidential is written to CacheStorage.
const base = new URL(self.registration.scope)
const home = new URL('../', base)
const mime = {
  html: 'text/html; charset=utf-8', svg: 'image/svg+xml', webp: 'image/webp',
  jpg: 'image/jpeg', bin: 'application/octet-stream', csv: 'text/csv; charset=utf-8',
  txt: 'text/plain; charset=utf-8'
}
const headers = {
  'Cache-Control': 'private, no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'self' blob: data:; base-uri 'none'; object-src 'none'; frame-ancestors 'self'; script-src 'self' blob: 'unsafe-inline' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; connect-src 'self' data: blob:"
}

self.addEventListener('install', e => e.waitUntil(self.skipWaiting()))
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()))

function isGate(client) {
  if (!client || client.type !== 'window') return false
  const u = new URL(client.url)
  return u.origin === home.origin && [home.pathname, home.pathname + 'index.html'].includes(u.pathname)
}

// Use the browser's own ephemeral window id as the relative path prefix.
// A reload gets a new client, even when the same preview is still open.
self.addEventListener('message', e => {
  if (e.data === 'preview-client' && isGate(e.source)) e.ports[0]?.postMessage(e.source.id)
})

function readFrom(client, path, signal, reload, edition) {
  return new Promise(resolve => {
    const {port1, port2} = new MessageChannel()
    const end = result => {
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
      port1.close()
      resolve(result)
    }
    const abort = () => {
      port1.postMessage('cancel')
      end({status: 499})
    }
    const timeout = setTimeout(abort, 180000)
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, {once: true})
    port1.onmessage = e => end(e.data)
    port1.onmessageerror = () => end({status: 502})
    client.postMessage({type: 'preview-file', path, reload, edition}, [port2])
  })
}

async function serve(request) {
  const u = new URL(request.url)
  const route = u.pathname.slice(base.pathname.length)
  const match = route.match(/^v2\/([\w-]{8,80})\/([0-9a-f]{64})\/(.*)$/)
  const path = (match ? match[3] : route) || 'index.html'
  const type = mime[path.slice(path.lastIndexOf('.') + 1)]
  const fail = status => new Response('Preview unavailable', {status, headers})
  if (!['GET', 'HEAD'].includes(request.method) || !type ||
      !/^[a-z0-9._/-]+$/i.test(path) || path.includes('..')) return fail(404)
  // The unprefixed path only serves a first-edition window already open.
  const windows = match ? [await self.clients.get(match[1])] :
    await self.clients.matchAll({type: 'window', includeUncontrolled: true})
  for (const client of windows) {
    if (!isGate(client)) continue
    const result = await readFrom(client, path, request.signal, request.cache === 'reload', match?.[2])
    if (result.status === 423) continue
    if (result.status !== 200 || !(result.bytes instanceof ArrayBuffer)) return fail(result.status || 502)
    return new Response(request.method === 'HEAD' ? null : result.bytes, {
      headers: {...headers, 'Content-Type': type, 'Content-Length': String(result.bytes.byteLength)}
    })
  }
  if (request.mode === 'navigate') return Response.redirect(home.href, 302)
  return fail(423)
}

self.addEventListener('fetch', event => {
  if (event.request.url.startsWith(base.href)) event.respondWith(serve(event.request))
})
