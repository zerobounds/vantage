/** Local Web document and authenticated HTTP forwarding for the application window. */
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { extname, resolve, sep } from 'node:path'

const MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.woff2': 'font/woff2', '.png': 'image/png', '.ico': 'image/x-icon',
}
const BOOT = '<script>globalThis.__DSH_BOOT_READY__ = Promise.withResolvers()</script>'

/**
 * The application document's Content Security Policy, as `zb web` sends it: scripts from this origin or carrying the
 * per-response nonce (the boot script and the Host's injected rows), no objects, no framing; `connect-src` adds the
 * loopback Host the client streams from.
 * @param nonce - this response's script nonce.
 * @returns the header value.
 */
export function desktopDocumentPolicy(nonce: string): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'wasm-unsafe-eval'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob: https: http:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    "connect-src 'self' http://127.0.0.1:* ws://127.0.0.1:*",
    "worker-src 'self' blob:",
    "frame-src 'self' blob: https: http:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ')
}

/**
 * Read an application-owned static asset; the index waits for asynchronous Host injections.
 * @param request - Local application request.
 * @param root - Packaged directory containing the requested documents or assets.
 * @param pathPrefix - URL directory mounted at root, without a trailing slash; empty by default.
 * @returns Static response, or a missing/invalid path response.
 */
export async function serveWebDocument(request: Request, root: string, pathPrefix = ''): Promise<Response> {
  if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405 })
  const url = new URL(request.url)
  let pathname: string
  try { pathname = decodeURIComponent(url.pathname) } catch { return new Response(null, { status: 400 }) }
  if (pathPrefix !== '' && !pathname.startsWith(pathPrefix + '/')) return new Response(null, { status: 404 })
  pathname = pathname.slice(pathPrefix.length)
  const target = resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname))
  const directory = resolve(root)
  if (!target.startsWith(directory + sep)) return new Response(null, { status: 403 })
  let body: Buffer
  try { body = await readFile(target) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Response(null, { status: 404 })
    throw error
  }
  const isIndex = pathname === '/' || pathname === '/index.html'
  const nonce = randomBytes(18).toString('base64url')
  const content = isIndex
    ? body.toString().replace('<head>', '<head>' + BOOT).replace(/<script(?=[\s>])/giu, `<script nonce="${nonce}"`)
    : new Uint8Array(body)
  const type = MIME[extname(target)] ?? 'application/octet-stream'
  return new Response(request.method === 'HEAD' ? null : content, {
    headers: {
      'content-type': type,
      ...isIndex ? { 'content-security-policy': desktopDocumentPolicy(nonce) } : {},
      ...type.startsWith('text/html') ? { 'x-frame-options': 'DENY' } : {},
    },
  })
}

/** Cookie store operations used to remove legacy Host authentication cookies. */
export interface HostCookieStore {
  get(filter: { url: string }): Promise<readonly { readonly name: string }[]>
  remove(url: string, name: string): Promise<void>
}

/**
 * Remove every `dsh-auth-*` cookie that earlier releases left in a cookie store for the Host's hostname.
 * Cookies ignore ports, so cookies from earlier random-port Hosts would otherwise travel with every
 * request to that hostname until they expire.
 * @param cookies - Electron session cookie store.
 * @param url - Host URL; cookies for its hostname on every port are removed.
 */
export async function removeLegacyHostCookies(cookies: HostCookieStore, url: string): Promise<void> {
  const origin = new URL(url).origin
  for (const { name } of await cookies.get({ url: origin })) {
    if (name.startsWith('dsh-auth-')) await cookies.remove(origin, name)
  }
}

/**
 * Response headers not relayed to the renderer. `set-cookie` would hand the
 * Host's authentication cookie to the page's cookie jar, which the shell owns
 * instead; the rest describe the Node `fetch` connection (its encoding, length,
 * and hop-by-hop transport), which Chromium never sees.
 */
const WITHHELD_RESPONSE_HEADERS = [
  'set-cookie',
  'content-encoding', 'content-length',
  'transfer-encoding', 'connection', 'keep-alive', 'te', 'trailer', 'upgrade', 'proxy-authenticate', 'proxy-authorization',
]

/**
 * Header carrying the per-launch application nonce on forwarded requests. The main process adds it in
 * `webRequest.onBeforeSendHeaders` to requests the application document or its workers start
 * ({@link isApplicationInitiated}), and {@link forwardWebRequest} requires it. The nonce never enters a
 * renderer, so a frame with another origin in the same window (the interactive HTML preview, a sidebar
 * page) cannot reach the Host even though Chromium gives `protocol.handle` no frame or Origin facts.
 */
export const APPLICATION_NONCE_HEADER = 'x-zb-desktop-nonce'

/** The application document's origin. */
const APPLICATION_ORIGIN = 'dsh-app://app'

/**
 * Create the per-launch nonce {@link APPLICATION_NONCE_HEADER} carries.
 * @returns 32 random bytes as base64url.
 */
export function createApplicationNonce(): string {
  return randomBytes(32).toString('base64url')
}

/** The `webRequest` facts that attribute one request to its initiator. */
export interface RequestInitiator {
  /** Browser-computed origin of the document or worker that started the request. */
  readonly initiatorOrigin?: string
  /** The requesting frame; absent for worker requests. */
  readonly frame?: { readonly origin: string } | null
}

/**
 * Whether the application document (or a worker it created) started a request. Chromium computes
 * `initiatorOrigin` in the browser process, so an opaque sandboxed frame reports `null` and cannot claim
 * the application origin; a frame request additionally needs a frame of the application origin.
 * @param details - `webRequest` details of one request.
 * @returns true only for requests the application itself started.
 */
export function isApplicationInitiated(details: RequestInitiator): boolean {
  if (details.initiatorOrigin !== APPLICATION_ORIGIN) return false
  if (details.frame === undefined || details.frame === null) return true
  try {
    return details.frame.origin === APPLICATION_ORIGIN
  } catch (_detached) {
    // A frame that navigated away or closed while its request was pending no longer answers.
    return false
  }
}

/**
 * Request headers for one `dsh-app://app` request: the nonce for application requests, and no
 * caller-supplied nonce header for any other.
 * @param details - `webRequest` details, including the outgoing request headers.
 * @param nonce - this launch's nonce.
 * @returns headers to send.
 */
export function applicationRequestHeaders(
  details: RequestInitiator & { readonly requestHeaders: Record<string, string> }, nonce: string,
): Record<string, string> {
  const headers = Object.fromEntries(Object.entries(details.requestHeaders)
    .filter(([name]) => name.toLowerCase() !== APPLICATION_NONCE_HEADER))
  return isApplicationInitiated(details) ? { ...headers, [APPLICATION_NONCE_HEADER]: nonce } : headers
}

function nonceMatches(actual: string | null, expected: string): boolean {
  if (actual === null) return false
  const actualBytes = Buffer.from(actual, 'utf8')
  const expectedBytes = Buffer.from(expected, 'utf8')
  return actualBytes.byteLength === expectedBytes.byteLength && timingSafeEqual(actualBytes, expectedBytes)
}

/** Host routes whose responses carry immutable cache headers keyed by a per-process revision. */
const PLUGIN_BUNDLE_PATH = /^\/plugins\//u

/**
 * Forward local application requests to its authenticated Host, preserving streaming and cancellation.
 * Plugin bundle responses lose their `cache-control` for `no-store`: the Host marks them immutable
 * under a revision that changes every launch, so Chromium's disk cache would only accumulate bundles
 * no later launch can reuse.
 * @param request - Request from the application origin.
 * @param host - Owned Host URL.
 * Requests without this launch's {@link APPLICATION_NONCE_HEADER} are refused with 403 before anything
 * reaches the Host.
 * @param cookie - Desktop-private credential carried in the Cookie header for the owned Host.
 * @param nonce - this launch's application nonce.
 * @returns Host response without connection-level headers.
 */
export async function forwardWebRequest(request: Request, host: string, cookie: string, nonce: string): Promise<Response> {
  const source = new URL(request.url)
  const origin = request.headers.get('origin')
  if (origin !== null && origin !== APPLICATION_ORIGIN) return new Response(null, { status: 403 })
  if (!nonceMatches(request.headers.get(APPLICATION_NONCE_HEADER), nonce)) return new Response(null, { status: 403 })
  const target = new URL(host)
  target.pathname = source.pathname
  target.search = source.search
  const headers = new Headers(request.headers)
  for (const name of ['host', 'origin', 'cookie', 'sec-fetch-site', APPLICATION_NONCE_HEADER]) headers.delete(name)
  headers.set('cookie', cookie)
  const init = { method: request.method, headers, body: request.body, signal: request.signal, duplex: 'half', redirect: 'manual' as const }
  const response = await fetch(target, init)
  const outgoing = new Headers(response.headers)
  for (const name of WITHHELD_RESPONSE_HEADERS) outgoing.delete(name)
  if (PLUGIN_BUNDLE_PATH.test(source.pathname)) outgoing.set('cache-control', 'no-store')
  return new Response(response.body, { status: response.status, headers: outgoing })
}
