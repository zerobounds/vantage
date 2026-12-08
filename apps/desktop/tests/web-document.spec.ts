import { afterEach, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  APPLICATION_NONCE_HEADER, applicationRequestHeaders, forwardWebRequest, isApplicationInitiated, removeLegacyHostCookies, serveWebDocument,
} from '../src/web-document.ts'

const NONCE = 'launch-nonce'
/** A request the main process marked as sent by the application document. */
function appRequest(url: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers)
  headers.set(APPLICATION_NONCE_HEADER, NONCE)
  return new Request(url, { ...init, headers })
}

const roots: string[] = []
afterEach(async () => {
  vi.unstubAllGlobals()
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })))
})

it('serves the Web entry and assets without starting or contacting a Host', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-web-'))
  roots.push(root)
  await mkdir(join(root, 'assets'))
  await writeFile(join(root, 'index.html'), '<html><head></head><body><script src="assets/entry.js"></script></body></html>')
  await writeFile(join(root, 'assets/entry.js'), 'globalThis.entryLoaded = true')
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const response = await serveWebDocument(new Request('dsh-app://app/'), root)
  const html = await response.text()
  expect(html.indexOf('Promise.withResolvers()')).toBeLessThan(html.indexOf('assets/entry.js'))
  // Only this origin's scripts and the nonce-bearing boot script run, and nothing may frame the window.
  const policy = response.headers.get('content-security-policy') ?? ''
  const nonce = /'nonce-([\w-]+)'/u.exec(policy)?.[1]
  expect(policy).toContain("frame-ancestors 'none'")
  expect(policy).toContain("object-src 'none'")
  expect(html.match(/<script nonce="([\w-]+)"/gu)).toEqual([`<script nonce="${nonce}"`, `<script nonce="${nonce}"`])
  expect(response.headers.get('x-frame-options')).toBe('DENY')
  expect(await (await serveWebDocument(new Request('dsh-app://app/assets/entry.js'), root)).text()).toContain('entryLoaded')
  expect(fetch).not.toHaveBeenCalled()
  expect((await serveWebDocument(new Request('dsh-app://app/%2e%2e%2fprivate'), root)).status).toBe(403)
  expect((await serveWebDocument(new Request('dsh-app://app/missing.js'), root)).status).toBe(404)
})

it('serves mounted welcome assets while keeping paths inside their asset directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-welcome-assets-'))
  roots.push(root)
  await writeFile(join(root, 'welcome.js'), 'globalThis.welcomeLoaded = true')
  await writeFile(join(root, 'font.woff2'), new Uint8Array([1, 2, 3]))
  const prefix = '/lib/welcome'
  const script = await serveWebDocument(new Request('dsh-app://shell/lib/welcome/welcome.js'), root, prefix)
  expect(script.status).toBe(200)
  expect(script.headers.get('content-type')).toContain('text/javascript')
  expect(await script.text()).toContain('welcomeLoaded')
  const font = await serveWebDocument(new Request('dsh-app://shell/lib/welcome/font.woff2'), root, prefix)
  expect(font.headers.get('content-type')).toBe('font/woff2')
  expect(new Uint8Array(await font.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
  const head = await serveWebDocument(new Request('dsh-app://shell/lib/welcome/welcome.js', { method: 'HEAD' }), root, prefix)
  expect(head.status).toBe(200)
  expect(await head.text()).toBe('')
  expect((await serveWebDocument(new Request('dsh-app://shell/lib/welcome/%2e%2e%2fmain.js'), root, prefix)).status).toBe(403)
  expect((await serveWebDocument(new Request('dsh-app://shell/lib/welcome-other/welcome.js'), root, prefix)).status).toBe(404)
  expect((await serveWebDocument(new Request('dsh-app://shell/lib/welcome/missing.js'), root, prefix)).status).toBe(404)
})

it('forwards upload bytes and cancellation with Host credentials while keeping the response streaming', async () => {
  const body = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('stream')); controller.close() } })
  const fetch = vi.fn().mockResolvedValue(new Response(body, { headers: { 'content-encoding': 'gzip', 'set-cookie': 'private' } }))
  vi.stubGlobal('fetch', fetch)
  const request = new Request('dsh-app://app/api/upload?name=file', {
    method: 'POST', body: 'upload bytes',
    headers: { origin: 'dsh-app://app', cookie: 'untrusted', host: 'untrusted', 'sec-fetch-site': 'cross-site', accept: 'text/plain', [APPLICATION_NONCE_HEADER]: NONCE },
  })
  const response = await forwardWebRequest(request, 'http://127.0.0.1:1234/', 'dsh-desktop-session=owned', NONCE)
  const [target, init] = fetch.mock.calls[0] as [URL, RequestInit]
  expect(target.href).toBe('http://127.0.0.1:1234/api/upload?name=file')
  expect(new Headers(init.headers).get('cookie')).toBe('dsh-desktop-session=owned')
  for (const name of ['origin', 'host', 'sec-fetch-site', APPLICATION_NONCE_HEADER]) expect(new Headers(init.headers).get(name)).toBeNull()
  expect(new Headers(init.headers).get('accept')).toBe('text/plain')
  expect(request.headers.get('cookie')).toBe('untrusted')
  expect(init.signal).toBe(request.signal)
  expect(init.body).toBe(request.body)
  expect(response.headers.get('set-cookie')).toBeNull()
  expect(response.headers.get('content-encoding')).toBeNull()
  expect(await response.text()).toBe('stream')
})

it('drops connection-level headers the Host wrote for its own transport', async () => {
  const fetch = vi.fn().mockResolvedValue(new Response('body', { headers: {
    'transfer-encoding': 'chunked', connection: 'keep-alive', 'keep-alive': 'timeout=5', trailer: 'x', te: 'trailers',
    'content-type': 'text/plain', 'cache-control': 'no-cache', etag: '"1"',
  } }))
  vi.stubGlobal('fetch', fetch)
  const response = await forwardWebRequest(appRequest('dsh-app://app/api/read'), 'http://127.0.0.1:1234/', 'session=owned', NONCE)
  for (const name of ['transfer-encoding', 'connection', 'keep-alive', 'trailer', 'te']) expect(response.headers.get(name)).toBeNull()
  expect(response.headers.get('content-type')).toBe('text/plain')
  expect(response.headers.get('cache-control')).toBe('no-cache')
  expect(response.headers.get('etag')).toBe('"1"')
})

it('replaces the immutable cache header of plugin bundles with no-store and leaves other routes alone', async () => {
  const immutable = 'public, max-age=31536000, immutable'
  const fetch = vi.fn().mockImplementation(async () => new Response('js', { headers: { 'cache-control': immutable } }))
  vi.stubGlobal('fetch', fetch)
  const bundle = await forwardWebRequest(appRequest('dsh-app://app/plugins/??a/client.js&rev=1'), 'http://127.0.0.1:1234/', 'c', NONCE)
  expect(bundle.headers.get('cache-control')).toBe('no-store')
  const chunk = await forwardWebRequest(appRequest('dsh-app://app/plugins/a/client.x.js?rev=1'), 'http://127.0.0.1:1234/', 'c', NONCE)
  expect(chunk.headers.get('cache-control')).toBe('no-store')
  const asset = await forwardWebRequest(appRequest('dsh-app://app/api/plugins/list'), 'http://127.0.0.1:1234/', 'c', NONCE)
  expect(asset.headers.get('cache-control')).toBe(immutable)
})

it('refuses another page origin without forwarding its request', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const response = await forwardWebRequest(appRequest('dsh-app://app/api/read', { headers: { origin: 'https://other.example' } }), 'http://127.0.0.1:1234/', 'session=owned', NONCE)
  expect(response.status).toBe(403)
  expect(fetch).not.toHaveBeenCalled()
})

it('refuses a request without this launch nonce before it reaches the Host', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  const host = 'http://127.0.0.1:1234/'
  for (const request of [
    new Request('dsh-app://app/api/zerobounds/signOut', { method: 'POST', body: '{}' }),
    new Request('dsh-app://app/api/read', { headers: { [APPLICATION_NONCE_HEADER]: 'guessed-nonce' } }),
    new Request('dsh-app://app/api/read', { headers: { [APPLICATION_NONCE_HEADER]: `${NONCE}x` } }),
    new Request('dsh-app://app/plugins/a/client.js'),
  ]) expect((await forwardWebRequest(request, host, 'session=owned', NONCE)).status).toBe(403)
  expect(fetch).not.toHaveBeenCalled()
})

it('adds the nonce only to requests the application document or its workers start', () => {
  const requestHeaders = { accept: '*/*', [APPLICATION_NONCE_HEADER.toUpperCase()]: 'forged' }
  const app = { origin: 'dsh-app://app' }
  // Main frame and a worker it created (worker requests carry no frame).
  expect(applicationRequestHeaders({ initiatorOrigin: 'dsh-app://app', frame: app, requestHeaders }, NONCE))
    .toEqual({ accept: '*/*', [APPLICATION_NONCE_HEADER]: NONCE })
  expect(isApplicationInitiated({ initiatorOrigin: 'dsh-app://app', frame: null })).toBe(true)
  // The interactive HTML preview is an opaque sandboxed frame; its workers are opaque too.
  for (const details of [
    { initiatorOrigin: 'null', frame: { origin: 'null' } },
    { initiatorOrigin: 'null', frame: null },
    { initiatorOrigin: 'dsh-app://app', frame: { origin: 'null' } },
    { initiatorOrigin: 'https://page.example', frame: { origin: 'https://page.example' } },
    { frame: app },
  ]) expect(applicationRequestHeaders({ ...details, requestHeaders }, NONCE)).toEqual({ accept: '*/*' })
  const detached = { get origin(): string { throw new Error('Render frame was disposed') } }
  expect(isApplicationInitiated({ initiatorOrigin: 'dsh-app://app', frame: detached })).toBe(false)
})

it('removes only legacy Host authentication cookies for the Host hostname', async () => {
  const removed: [string, string][] = []
  const cookies = {
    get: vi.fn(async () => [{ name: 'dsh-auth-old' }, { name: 'other-app' }, { name: 'dsh-auth-older' }]),
    remove: vi.fn(async (url: string, name: string) => { removed.push([url, name]) }),
  }
  await removeLegacyHostCookies(cookies, 'http://127.0.0.1:1234/?token=secret')
  expect(cookies.get).toHaveBeenCalledExactlyOnceWith({ url: 'http://127.0.0.1:1234' })
  expect(removed).toEqual([['http://127.0.0.1:1234', 'dsh-auth-old'], ['http://127.0.0.1:1234', 'dsh-auth-older']])
})
