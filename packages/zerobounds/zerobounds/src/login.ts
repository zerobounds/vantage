/**
 * Zerobounds sign-in flows against the API (`/auth/start`, `/auth/token`),
 * shared by `zb login`, the Desktop welcome window and the in-app sign-in of
 * the Web UI. The browser flow uses a PKCE-protected loopback redirect to
 * 127.0.0.1; the device flow shows a short code to type at the verification
 * page and polls. Both end with an API key that the caller stores; this module
 * never prints or logs the key. Node built-ins only, so any Host can bundle it.
 * @module @deepseek-ai/dsh-zerobounds/login
 */

import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isSitePage } from './site.ts'
import { terminalSafe } from './text.ts'

/** Result of a completed sign-in. */
export interface IssuedKey {
  readonly apiKey: string
  readonly name: string
  readonly prefix: string
  readonly expiresAt: string | null
}

/** A sign-in that ended without a key, worded for people. */
export class LoginError extends Error {
  /** @param message - what happened and what to do next. */
  constructor(message: string) {
    super(message)
    this.name = 'LoginError'
  }
}

/** Output sinks and environment hooks, replaceable in tests. */
export interface LoginIo {
  /** Progress text for the person at the terminal (stderr). */
  readonly say: (line: string) => void
  /** Open a URL in the default browser; resolves false when no browser could be started. */
  readonly openBrowser: (url: string) => Promise<boolean>
  /** Wait between device polls. */
  readonly sleep: (ms: number) => Promise<void>
  /** Ends the sign-in early (Desktop's Cancel); the flow rejects with a {@link LoginCancelledError}. */
  readonly signal?: AbortSignal
  /** `User-Agent` for the sign-in requests; defaults to a generic Harness one. */
  readonly userAgent?: string
  /** Called once the device flow has a code to show, in addition to `say`. */
  readonly showDeviceCode?: (userCode: string, verificationUri: string) => void
}

/** The sign-in was cancelled through {@link LoginIo.signal}. */
export class LoginCancelledError extends LoginError {
  constructor() {
    super('Sign-in cancelled.')
    this.name = 'LoginCancelledError'
  }
}

function aborted(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_, reject) => {
    if (signal === undefined) return
    if (signal.aborted) { reject(new LoginCancelledError()); return }
    signal.addEventListener('abort', () => { reject(new LoginCancelledError()) }, { once: true })
  })
}

function defaultUserAgent(): string {
  return 'zerobounds-harness (+https://chat.zerobounds.org)'
}

interface ApiErrorBody { message?: string; code?: string | null }

class AuthHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

const base64url = (bytes: Buffer): string => bytes.toString('base64url')

/**
 * New PKCE pair: a 43-character verifier from 32 random bytes and its S256 challenge.
 * @returns verifier and challenge, both unpadded base64url.
 */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(32))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  return { verifier, challenge }
}

async function post<T>(base: string, path: string, body: unknown, io?: Pick<LoginIo, 'signal' | 'userAgent'>): Promise<T> {
  let response: Response
  try {
    response = await fetch(`${base}${path}`, {
      method: 'POST', redirect: 'error',
      ...(io?.signal === undefined ? {} : { signal: io.signal }),
      headers: { 'user-agent': io?.userAgent ?? defaultUserAgent(), 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    })
  } catch (cause) {
    if (io?.signal?.aborted === true) throw new LoginCancelledError()
    throw new LoginError(`Could not reach ${new URL(base).origin}: ${cause instanceof Error ? cause.message : String(cause)}`)
  }
  const text = await response.text()
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch (_notJson) { parsed = undefined }
  if (!response.ok) {
    const error = (parsed as { error?: ApiErrorBody } | undefined)?.error ?? {}
    throw new AuthHttpError(response.status, typeof error.code === 'string' ? error.code : '', terminalSafe(error.message ?? `HTTP ${response.status}`))
  }
  return parsed as T
}

interface TokenResponse { api_key: string; name: string; prefix: string; expires_at: string | null }

function issued(body: TokenResponse): IssuedKey {
  if (typeof body?.api_key !== 'string' || body.api_key.length === 0) throw new LoginError('The sign-in finished but no API key came back. Run zb login again.')
  const text = (value: unknown): string => (typeof value === 'string' ? terminalSafe(value) : '')
  return { apiKey: body.api_key, name: text(body.name), prefix: text(body.prefix), expiresAt: typeof body.expires_at === 'string' ? body.expires_at : null }
}

/** Longest sign-in wait honored from the server's `expires_in`, in seconds. */
const MAX_EXPIRES_IN_SECONDS = 3600

/**
 * The server's `expires_in` as a bounded wait: `setTimeout` fires at once for a delay past 2^31-1 ms.
 * @param value - the server's `expires_in`.
 * @returns seconds from 1 to {@link MAX_EXPIRES_IN_SECONDS}; 600 when absent or invalid.
 */
function expiresInSeconds(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(value, MAX_EXPIRES_IN_SECONDS) : 600
}

/**
 * The sign-in tests' browser stand-in (`ZB_BROWSER`), honored only in a test
 * run (`NODE_ENV=test`, which vitest and the mock e2e suites set): outside
 * tests, no variable decides which program receives the sign-in address.
 * @param env - process environment.
 * @returns the stand-in's path, or undefined.
 */
function testBrowser(env: NodeJS.ProcessEnv): string | undefined {
  return env.NODE_ENV === 'test' && env.ZB_BROWSER ? env.ZB_BROWSER : undefined
}

/**
 * Whether a browser can plausibly be opened here: not over SSH, and on Linux
 * only with a graphical session. In a test run `ZB_BROWSER` forces the browser flow.
 * @param env - process environment.
 * @returns true when the browser flow should be tried first.
 */
export function canOpenBrowser(env: NodeJS.ProcessEnv = process.env): boolean {
  if (testBrowser(env) !== undefined) return true
  if (env.SSH_CONNECTION || env.SSH_TTY) return false
  if (process.platform === 'linux') return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY)
  return true
}

/**
 * A page that sends the browser to `url`, in a fresh directory only this user
 * can read, so the approval address is on no command line: the platform opener
 * and the browser receive the page's file URL. It is deleted after two minutes
 * or when this process exits.
 * @param url - the approval page.
 * @returns the page's file URL.
 */
function launcherPage(url: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'zb-login-open-'))
  const page = join(dir, 'open.html')
  const attribute = url.replaceAll('&', '&amp;').replaceAll('"', '&quot;')
  writeFileSync(page, `<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url=${attribute}"><title>Zerobounds</title>`, { mode: 0o600 })
  const remove = (): void => { rmSync(dir, { recursive: true, force: true }) }
  setTimeout(remove, 120_000).unref()
  process.once('exit', remove)
  return pathToFileURL(page).href
}

/**
 * Open a URL with the platform opener, through a launcher page (see
 * {@link launcherPage}), or in a test run the `$ZB_BROWSER` executable when set
 * (run without a shell, with the URL as its only argument).
 * @param url - the authorize URL.
 * @returns whether the opener started successfully.
 */
export function openWithSystemBrowser(url: string): Promise<boolean> {
  const custom = testBrowser(process.env)
  let target = url
  if (custom === undefined) {
    try { target = launcherPage(url) } catch (_unwritable) { target = url }
  }
  const [command, args] = custom
    ? [custom, [url]] as const
    : process.platform === 'darwin' ? ['open', [target]] as const
      : process.platform === 'win32' ? ['rundll32', ['url.dll,FileProtocolHandler', target]] as const
        : ['xdg-open', [target]] as const
  return new Promise((resolve) => {
    try {
      const child = spawn(command, [...args], { stdio: 'ignore', detached: true })
      child.once('error', () => { resolve(false) })
      child.once('spawn', () => { child.unref(); resolve(true) })
    } catch (_spawnFailed) {
      resolve(false)
    }
  })
}

/** Listen on 127.0.0.1 on a free port in 1024–65535. */
async function listenLoopback(server: Server): Promise<number> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const port = 1024 + Math.floor(Math.random() * (65535 - 1024 + 1))
    const bound = await new Promise<boolean>((resolve) => {
      const onError = () => { resolve(false) }
      server.once('error', onError)
      server.listen(port, '127.0.0.1', () => { server.off('error', onError); resolve(true) })
    })
    if (bound) return port
  }
  throw new Error('no free loopback port')
}

/**
 * Browser sign-in with a PKCE-protected loopback redirect.
 * @param base - API root, e.g. https://chat.zerobounds.org/api/v1.
 * @param io - output and browser hooks.
 * @returns the issued key, or `undefined` when the loopback port could not be bound (use the device flow).
 */
export async function browserLogin(base: string, io: LoginIo): Promise<IssuedKey | undefined> {
  const site = new URL(base).origin
  const { verifier, challenge } = pkcePair()
  const state = base64url(randomBytes(16))
  let settle: { resolve: (code: string) => void; reject: (error: Error) => void } | undefined
  const callback = new Promise<string>((resolve, reject) => { settle = { resolve, reject } })
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method !== 'GET' || url.pathname !== '/callback' || url.searchParams.get('state') !== state) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found')
      return
    }
    const code = url.searchParams.get('code')
    const error = url.searchParams.get('error')
    const ok = code !== null && error === null
    res.writeHead(302, { location: ok ? `${site}/connect/done` : `${site}/connect/done?result=cancelled`, 'cache-control': 'no-store' }).end()
    if (ok) settle?.resolve(code)
    else settle?.reject(new LoginError(error === 'access_denied' ? 'Cancelled in the browser.' : `The browser sign-in failed (${error ?? 'no code'}).`))
  })
  let port: number
  try {
    port = await listenLoopback(server)
  } catch (_bindFailed) {
    server.close()
    return undefined
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const started = await post<{ method: string; authorize_url?: string; expires_in?: number } & DeviceStart>(base, '/auth/start', {
      client_name: hostname(), redirect_port: port, code_challenge: challenge, state,
    }, io)
    if (started.method !== 'browser' || typeof started.authorize_url !== 'string') {
      server.close()
      return await pollDevice(base, started, io)
    }
    // Only ever open a page of the site we are signing in to.
    if (!isSitePage(started.authorize_url, base)) throw new LoginError(`Refusing to open an unexpected sign-in address (it is not on ${new URL(base).host}).`)
    const authorizeUrl = new URL(started.authorize_url).href
    const opened = await io.openBrowser(authorizeUrl)
    io.say(opened ? 'Opened your browser to sign in to Zerobounds.' : 'Could not open a browser.')
    io.say(`If your browser didn't open: ${authorizeUrl}`)
    io.say('Waiting for you to approve the sign-in…')
    const seconds = expiresInSeconds(started.expires_in)
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => { reject(new LoginError(`Timed out after ${Math.round(seconds / 60)} minutes waiting for the browser. Run zb login again.`)) }, seconds * 1000)
    })
    const code = await Promise.race([callback, timeout, aborted(io.signal)])
    return issued(await post<TokenResponse>(base, '/auth/token', { grant_type: 'authorization_code', code, code_verifier: verifier }, io))
  } catch (error) {
    throw toLoginError(error)
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    server.close()
    server.closeAllConnections()
  }
}

interface DeviceStart {
  method: string
  device_code?: string
  user_code?: string
  verification_uri?: string
  expires_in?: number
  interval?: number
}

function toLoginError(error: unknown): Error {
  if (error instanceof LoginError) return error
  if (error instanceof AuthHttpError) {
    switch (error.code) {
      case 'access_denied': return new LoginError('Cancelled in the browser.')
      case 'expired_token': return new LoginError('Timed out, run zb login again.')
      case 'too_many_keys': return new LoginError(error.message)
      case 'invalid_grant': return new LoginError(error.message)
      default: return new LoginError(`Sign-in failed: ${error.message}`)
    }
  }
  return error instanceof Error ? error : new Error(String(error))
}

async function pollDevice(base: string, started: DeviceStart, io: LoginIo): Promise<IssuedKey> {
  if (started.method !== 'device' || !started.device_code || !started.user_code || !started.verification_uri) {
    throw new LoginError('The sign-in service returned an unexpected answer. Run zb login again, or use zb login --key.')
  }
  // Only ever show a page of the site we are signing in to; the code itself is printed, so it must be plain text.
  if (!isSitePage(started.verification_uri, base)) {
    throw new LoginError(`Refusing to show an unexpected sign-in address (it is not on ${new URL(base).host}). Run zb login again, or use zb login --key.`)
  }
  if (!/^[A-Za-z0-9-]{1,32}$/u.test(started.user_code)) {
    throw new LoginError('The sign-in service returned an unexpected code. Run zb login again, or use zb login --key.')
  }
  const verificationUri = new URL(started.verification_uri).href
  io.say(`Open ${verificationUri} and enter ${started.user_code}`)
  io.say('Waiting for you to approve the sign-in…')
  io.showDeviceCode?.(started.user_code, verificationUri)
  let interval = Math.min(60, Math.max(1, typeof started.interval === 'number' && Number.isFinite(started.interval) ? started.interval : 5)) * 1000
  const deadline = Date.now() + expiresInSeconds(started.expires_in) * 1000
  while (Date.now() < deadline) {
    await Promise.race([io.sleep(interval), aborted(io.signal)])
    try {
      return issued(await post<TokenResponse>(base, '/auth/token', { grant_type: 'device_code', device_code: started.device_code }, io))
    } catch (error) {
      if (error instanceof AuthHttpError && error.code === 'authorization_pending') continue
      if (error instanceof AuthHttpError && error.code === 'slow_down') { interval += 5000; continue }
      throw toLoginError(error)
    }
  }
  throw new LoginError('Timed out, run zb login again.')
}

/**
 * Device sign-in: print the short code and poll until it is approved.
 * @param base - API root.
 * @param io - output hooks.
 * @returns the issued key.
 */
export async function deviceLogin(base: string, io: LoginIo): Promise<IssuedKey> {
  try {
    return await pollDevice(base, await post<DeviceStart>(base, '/auth/start', { client_name: hostname() }, io), io)
  } catch (error) {
    throw toLoginError(error)
  }
}
