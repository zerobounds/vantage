/** Browser-session authentication for the Host Connection carrier. */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { PeerId } from '@deepseek-ai/dsh-typert-protocol'
import { CONNECT_PATH } from '@deepseek-ai/dsh-client-connection'
import type { ConnectionInteractions } from './types.ts'
import { credentialKey } from '@deepseek-ai/dsh-credentials'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type {
  ConnectionIndexRequest,
  ConnectionIndexResponse,
  ConnectionTrustRequest,
} from './types.ts'

const AUTH_RECORD_KEY = credentialKey('client-connection', 'browser-session')
const DAY_MILLISECONDS = 24 * 60 * 60 * 1000
const SECRET_BYTES = 32
const TOKEN_QUERY = 'token'
const COOKIE_PREFIX = 'dsh-auth-'
/** Exactly the names `cookieName` generates: the prefix and an unpadded base64url SHA-256 digest. */
const GENERATED_COOKIE_NAME = new RegExp(`^${COOKIE_PREFIX}[A-Za-z0-9_-]{43}$`, 'u')
/**
 * Other authorities' cookies a browser sign-in leaves in place. Browsers send one hostname's
 * cookies to every port, so each signed-in port adds a 226-character pair to every request, and
 * Node.js 24 answers 431 before any handler runs once request headers pass 16,384 bytes: measured
 * with Chromium 149, at about 70 cookies. Sixteen others keep the `Cookie` header near 3.9 KB and
 * leave room for about 50 sign-ins on Hosts that expire nothing. Raise it only while that room
 * remains and Node.js keeps this default limit.
 */
const RETAINED_OTHER_COOKIES = 16
const COOKIE_PAYLOAD_VERSION = 1
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/

/**
 * One process's authentication state, kept across Token plugin reloads: the cookie signing secret, which exists only
 * in this process's memory (a confined command can read files, never this), the launch id every cookie is bound to,
 * and the unused launch tokens with their expiry times. A token works once.
 */
interface ProcessAuthState {
  readonly secret: Buffer
  readonly launchId: string
  readonly tokens: Map<string, number>
}
const PROCESS_STATES = new WeakMap<object, ProcessAuthState>()

interface BrowserCookiePayload {
  readonly version: typeof COOKIE_PAYLOAD_VERSION
  readonly authority: string
  readonly issuedAt: number
  readonly expiresAt: number
  /** The launch the cookie was issued by; a cookie from another launch, however signed, is refused. */
  readonly launch: string
}

interface ApiCookiePayload extends Omit<BrowserCookiePayload, 'version'> {
  readonly version: 2
  readonly id: PeerId
}

type CookiePayload = BrowserCookiePayload | ApiCookiePayload

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function encodeBase64Url(value: Uint8Array): string {
  return Buffer.from(value).toString('base64')
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/u, '')
}

function decodeBase64Url(value: string): Buffer | undefined {
  if (!BASE64URL_PATTERN.test(value) || value.length % 4 === 1) return undefined
  const padding = '='.repeat((4 - value.length % 4) % 4)
  const decoded = Buffer.from(value.replaceAll('-', '+').replaceAll('_', '/') + padding, 'base64')
  return encodeBase64Url(decoded) === value ? decoded : undefined
}

/** Test hook: the in-memory state tests sign forged cookies with; production never reads it from outside. */
export const internals = {
  /**
   * @param owner - the process owner.
   * @returns that owner's signing secret and launch id.
   */
  stateOf: (owner: object): { readonly secret: Buffer; readonly launchId: string } => processState(owner),
}

function processState(owner: object): ProcessAuthState {
  const existing = PROCESS_STATES.get(owner)
  if (existing !== undefined) return existing
  const created = { secret: randomBytes(SECRET_BYTES), launchId: encodeBase64Url(randomBytes(16)), tokens: new Map<string, number>() }
  PROCESS_STATES.set(owner, created)
  return created
}

function header(
  headers: ConnectionTrustRequest['headers'],
  name: string,
): string | undefined {
  if (headers instanceof Headers) return headers.get(name) ?? undefined
  const value = headers[name]
  return typeof value === 'string' ? value : undefined
}

/** Protocol-scoped cookie audience; HTTP retains its existing authority-only spelling. */
function requestAudience(headers: ConnectionTrustRequest['headers'], secure: boolean): string | undefined {
  const host = header(headers, 'host')
  if (host === undefined) return undefined
  try {
    const url = new URL(`${secure ? 'https:' : 'http:'}//${host}`)
    return secure ? url.origin : url.host
  } catch {
    return undefined
  }
}

function tokenMatches(actual: string, expected: string): boolean {
  const actualBytes = Buffer.from(actual, 'utf8')
  const expectedBytes = Buffer.from(expected, 'utf8')
  return actualBytes.byteLength === expectedBytes.byteLength && timingSafeEqual(actualBytes, expectedBytes)
}

function cookieName(authority: string): string {
  return COOKIE_PREFIX + encodeBase64Url(createHash('sha256').update(authority).digest())
}

/** Split a Cookie header into name and value pairs without implementing general Cookie decoding. */
function cookiePairs(headerValue: string): [name: string, value: string][] {
  const pairs: [string, string][] = []
  for (const segment of headerValue.split(';')) {
    const at = segment.indexOf('=')
    if (at !== -1) pairs.push([segment.slice(0, at).trim(), segment.slice(at + 1).trim()])
  }
  return pairs
}

/** Read the exact generated cookie; the first pair of that name wins. */
function cookieValue(headerValue: string, name: string): string | undefined {
  return cookiePairs(headerValue).find(([candidate]) => candidate === name)?.[1]
}

/**
 * Issue time a cookie value claims, read without checking its signature: another Harness home
 * signs with a secret this process does not hold. The result only orders cookies for expiry and
 * never authenticates. An unreadable value counts as issued at time zero.
 */
function claimedIssuedAt(value: string): number {
  const body = decodeBase64Url(value.split('.')[1] ?? '')
  if (body === undefined) return 0
  try {
    const decoded: unknown = JSON.parse(body.toString('utf8'))
    return isRecord(decoded) && typeof decoded.issuedAt === 'number' && Number.isSafeInteger(decoded.issuedAt)
      ? decoded.issuedAt
      : 0
  } catch {
    return 0
  }
}

/**
 * Select the other authorities' cookies a sign-in expires: every generated-name cookie in the
 * request except `ownName` and the `RETAINED_OTHER_COOKIES` with the latest claimed issue time.
 * Equal times keep request order.
 */
function supersededCookieNames(headerValue: string | undefined, ownName: string): string[] {
  if (headerValue === undefined) return []
  const issued = new Map<string, number>()
  for (const [name, value] of cookiePairs(headerValue)) {
    if (name !== ownName && GENERATED_COOKIE_NAME.test(name)) issued.set(name, claimedIssuedAt(value))
  }
  return [...issued]
    .sort(([, left], [, right]) => right - left)
    .slice(RETAINED_OTHER_COOKIES)
    .map(([name]) => name)
}

/**
 * Serialize the fixed browser-session attributes; generated names and values are cookie-safe
 * base64url. An empty value with a zero lifetime makes the browser delete the cookie of that name.
 */
function sessionCookie(
  name: string,
  value: string,
  expiresAt: number,
  maxAgeSeconds: number,
  secure: boolean,
): string {
  const attributes = `${name}=${value}; Max-Age=${String(maxAgeSeconds)}; Path=/; Expires=${new Date(expiresAt).toUTCString()}; HttpOnly; SameSite=Strict`
  return secure ? `${attributes}; Secure` : attributes
}

function signature(secret: Buffer, body: string): Buffer {
  return createHmac('sha256', secret).update(body).digest()
}

function encodeCookie(payload: CookiePayload, secret: Buffer): string {
  const body = encodeBase64Url(Buffer.from(JSON.stringify(payload), 'utf8'))
  return `v${payload.version}.${body}.${encodeBase64Url(signature(secret, body))}`
}

function decodeCookie(value: string, secret: Buffer): CookiePayload | undefined {
  const parts = value.split('.')
  const [version, body, encodedSignature] = parts
  if (parts.length !== 3 || (version !== 'v1' && version !== 'v2') || body === undefined || encodedSignature === undefined) {
    return undefined
  }
  const actualSignature = decodeBase64Url(encodedSignature)
  if (actualSignature === undefined) return undefined
  const expectedSignature = signature(secret, body)
  if (actualSignature.byteLength !== expectedSignature.byteLength
    || !timingSafeEqual(actualSignature, expectedSignature)) return undefined
  let decoded: unknown
  try {
    const bodyBytes = decodeBase64Url(body)
    if (bodyBytes === undefined) return undefined
    decoded = JSON.parse(bodyBytes.toString('utf8'))
  } catch {
    return undefined
  }
  if (!isRecord(decoded)
    || (decoded.version !== COOKIE_PAYLOAD_VERSION && decoded.version !== 2)
    || version !== `v${decoded.version}`
    || typeof decoded.authority !== 'string'
    || typeof decoded.issuedAt !== 'number' || !Number.isSafeInteger(decoded.issuedAt)
    || typeof decoded.expiresAt !== 'number' || !Number.isSafeInteger(decoded.expiresAt)
    || typeof decoded.launch !== 'string') return undefined
  const payload = { authority: decoded.authority, issuedAt: decoded.issuedAt, expiresAt: decoded.expiresAt, launch: decoded.launch }
  if (decoded.version === COOKIE_PAYLOAD_VERSION) return { version: COOKIE_PAYLOAD_VERSION, ...payload }
  if (typeof decoded.id !== 'string' || decoded.id.length === 0) return undefined
  return { version: 2, ...payload, id: decoded.id as PeerId }
}

/**
 * Single-use launch-token exchange and signed-cookie verification. The
 * signing secret is generated in memory for this process and never written
 * down, so cookies last at most as long as the process, and every cookie is
 * bound to this launch.
 */
export class BrowserAuth {
  private readonly state: ProcessAuthState
  private readonly maxAgeMilliseconds: number
  private readonly tokenMaxAgeMilliseconds: number

  private constructor(
    processOwner: object,
    maxAgeDays: number,
    tokenMaxAgeMinutes: number,
  ) {
    this.state = processState(processOwner)
    this.tokenMaxAgeMilliseconds = tokenMaxAgeMinutes * 60_000
    this.maxAgeMilliseconds = maxAgeDays * DAY_MILLISECONDS
    if (!Number.isSafeInteger(this.maxAgeMilliseconds)
      || !Number.isSafeInteger(Date.now() + this.maxAgeMilliseconds)) {
      throw new Error('host-authentication-token: cookieMaxAgeDays exceeds the safe timestamp range')
    }
  }

  /**
   * Initialize browser authentication. The signing secret earlier versions
   * kept in the credential store, where confined commands could read it, is
   * deleted.
   * @param processOwner - root application context retaining the state across Token plugin reloads.
   * @param credentials - credential provider of the Web profile, for removing the old stored secret.
   * @param maxAgeDays - positive absolute browser-cookie lifetime in days (never past this process).
   * @param tokenMaxAgeMinutes - how long a launch token stays usable.
   * @returns initialized authentication owner sharing the process owner's state.
   */
  static async create(
    processOwner: object,
    credentials: CredentialProvider,
    maxAgeDays: number,
    tokenMaxAgeMinutes = 15,
  ): Promise<BrowserAuth> {
    try {
      if (await credentials.readRecord(AUTH_RECORD_KEY) !== undefined) await credentials.deleteRecord(AUTH_RECORD_KEY)
    } catch (error) {
      console.warn('[host-authentication-token] could not remove the stored browser-session secret:', error)
    }
    return new BrowserAuth(processOwner, maxAgeDays, tokenMaxAgeMinutes)
  }

  /**
   * Add a new launch token to the caller's application URL. Each call mints
   * its own token, which works once, within the token lifetime.
   * @param baseUrl - clean browser URL whose authority and mount are preserved.
   * @returns the same URL carrying the token as its sole authentication input.
   */
  authenticatedUrl(baseUrl: string): string {
    const url = new URL(baseUrl)
    const token = encodeBase64Url(randomBytes(SECRET_BYTES))
    this.prune()
    this.state.tokens.set(token, Date.now() + this.tokenMaxAgeMilliseconds)
    url.searchParams.set(TOKEN_QUERY, token)
    return url.href
  }

  /** Drop expired launch tokens. */
  private prune(): void {
    const now = Date.now()
    for (const [token, expiresAt] of this.state.tokens) if (expiresAt <= now) this.state.tokens.delete(token)
  }

  /**
   * Use up a launch token.
   * @param candidate - the token a request presented.
   * @returns true once for an unexpired token this process minted.
   */
  private consume(candidate: string): boolean {
    this.prune()
    for (const token of this.state.tokens.keys()) {
      if (tokenMatches(candidate, token)) {
        this.state.tokens.delete(token)
        return true
      }
    }
    return false
  }

  /** The signing secret of this process. */
  private get secret(): Buffer {
    return this.state.secret
  }

  /**
   * Authenticate an index request. A valid root query token mints the cookie
   * and redirects to the directory-relative clean `./`; a valid cookie lets
   * the caller serve the index; every other request receives the same minimal
   * 401 response. The minting response also expires the other authorities'
   * generated-name cookies its request carries, except the
   * `RETAINED_OTHER_COOKIES` with the latest claimed issue time, so one
   * browser's `Cookie` header stays bounded.
   * @param req - incoming root or configured-index request.
   * @param res - response owned when this method returns false.
   * @param secure - whether the listener receiving this request serves TLS; the
   * minted cookie carries `Secure` when it does. Only that listener's own
   * protocol decides, never a `publicUrl` announcement or a forwarded header:
   * those describe a hop this process does not terminate.
   * @returns true only when the caller may serve index.html.
   */
  authorizeIndex(req: ConnectionIndexRequest, res: ConnectionIndexResponse, secure = false): boolean {
    /* v8 ignore next -- node:http always supplies url on server requests. */
    const url = new URL(req.url ?? '/', 'http://dsh.invalid')
    const tokens = url.searchParams.getAll(TOKEN_QUERY)
    if (tokens.length > 0) {
      const authority = requestAudience(req.headers, secure)
      if (req.method === 'GET' && url.pathname === '/' && tokens.length === 1
        && authority !== undefined && this.consume(tokens.join(''))) {
        const issuedAt = Date.now()
        const expiresAt = issuedAt + this.maxAgeMilliseconds
        const value = encodeCookie({
          version: COOKIE_PAYLOAD_VERSION,
          authority,
          issuedAt,
          expiresAt,
          launch: this.state.launchId,
        }, this.secret)
        const name = cookieName(authority)
        const minted = sessionCookie(name, value, expiresAt, Math.floor(this.maxAgeMilliseconds / 1000), secure)
        const superseded = supersededCookieNames(header(req.headers, 'cookie'), name)
          .map(other => sessionCookie(other, '', 0, 0, secure))
        res.writeHead(303, {
          'cache-control': 'no-store',
          'location': './',
          'referrer-policy': 'no-referrer',
          // A lone cookie stays one string for callers that read a single Set-Cookie value.
          'set-cookie': superseded.length === 0 ? minted : [minted, ...superseded],
        })
        res.end()
        return false
      }
      if (req.method === 'GET' && url.pathname === '/' && this.isAuthenticated(req, secure)) {
        res.writeHead(303, {
          'cache-control': 'no-store',
          'location': './',
          'referrer-policy': 'no-referrer',
        })
        res.end()
        return false
      }
      this.writeUnauthorized(req, res)
      return false
    }
    if (this.isAuthenticated(req, secure)) return true
    this.writeUnauthorized(req, res)
    return false
  }

  /**
   * Exchange the launch token for an independent API operator; omitted interactions default to none.
   * @param req - trusted GET request on /connect with at most one interactions declaration.
   * @param res - response owned to completion, redirecting to the API mux on success.
   * @param secure - whether the receiving listener serves TLS.
   * @param publish - synchronously create the operator before exposing its signed credential.
   */
  authorizeConnect(
    req: ConnectionIndexRequest,
    res: ConnectionIndexResponse,
    secure: boolean,
    publish: (interactions: ConnectionInteractions) => PeerId,
  ): void {
    const url = new URL(req.url ?? '/', 'http://dsh.invalid')
    const declarations = url.searchParams.getAll('interactions')
    const interactions = declarations[0] ?? 'none'
    if (declarations.length > 1 || (interactions !== 'answer' && interactions !== 'none')) {
      res.writeHead(400, { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' })
      res.end('interactions must be declared once as answer or none\n')
      return
    }
    const tokens = url.searchParams.getAll(TOKEN_QUERY)
    const authority = requestAudience(req.headers, secure)
    if (req.method !== 'GET' || url.pathname !== CONNECT_PATH || tokens.length !== 1
      || authority === undefined || !this.consume(tokens.join(''))) {
      this.writeUnauthorized(req, res)
      return
    }
    const issuedAt = Date.now()
    const expiresAt = issuedAt + this.maxAgeMilliseconds
    const id = publish(interactions)
    const value = encodeCookie({ version: 2, authority, id, issuedAt, expiresAt, launch: this.state.launchId }, this.secret)
    res.writeHead(302, {
      'cache-control': 'no-store',
      'location': './api/remote.mux',
      'referrer-policy': 'no-referrer',
      'set-cookie': sessionCookie(
        cookieName(authority), value, expiresAt, Math.floor(this.maxAgeMilliseconds / 1000), secure,
      ),
    })
    res.end()
  }

  /**
   * Verify the authority-bound browser cookie on a Host request.
   * @param request - request headers carrying Host and Cookie.
   * @param secure - whether the receiving listener uses TLS, including its default port.
   * @returns true only for an unexpired cookie signed by this activation's loaded secret.
   */
  isAuthenticated(request: ConnectionTrustRequest, secure = false): boolean {
    return this.authenticate(request, secure)?.version === COOKIE_PAYLOAD_VERSION
  }

  /**
   * Verify an API credential without creating or reviving its operator.
   * @param request - request headers carrying Host and Cookie.
   * @param secure - whether the receiving listener uses TLS.
   * @returns the signed operator id, or undefined for invalid, expired, or browser cookies.
   */
  authenticateApi(request: ConnectionTrustRequest, secure = false): PeerId | undefined {
    const payload = this.authenticate(request, secure)
    return payload?.version === 2 ? payload.id : undefined
  }

  private authenticate(request: ConnectionTrustRequest, secure: boolean): CookiePayload | undefined {
    const authority = requestAudience(request.headers, secure)
    const rawCookie = header(request.headers, 'cookie')
    if (authority === undefined || rawCookie === undefined) return undefined
    const value = cookieValue(rawCookie, cookieName(authority))
    if (value === undefined) return undefined
    const payload = decodeCookie(value, this.secret)
    if (payload === undefined || payload.authority !== authority || !tokenMatches(payload.launch, this.state.launchId)) return undefined
    const now = Date.now()
    if (payload.issuedAt > now || payload.expiresAt <= now || payload.expiresAt <= payload.issuedAt
      || payload.expiresAt - payload.issuedAt > this.maxAgeMilliseconds) return undefined
    return payload
  }

  private writeUnauthorized(req: ConnectionIndexRequest, res: ConnectionIndexResponse): void {
    res.writeHead(401, {
      'cache-control': 'no-store',
      'content-type': 'text/plain; charset=utf-8',
    })
    res.end(req.method === 'HEAD'
      ? undefined
      : 'zb web authentication required; reopen the URL printed by zb web.\n')
  }
}
