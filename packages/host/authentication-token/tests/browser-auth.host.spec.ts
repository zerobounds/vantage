/** Browser launch-token and process-bound cookie behavior. */

import { createHmac } from 'node:crypto'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials'
import type { PeerId } from '@deepseek-ai/dsh-typert-protocol'
import { BrowserAuth, internals } from '../src/browser-auth.ts'
import type { ConnectionIndexRequest, ConnectionIndexResponse } from '../src/types.ts'
import { RecordCredentials } from './browser-credentials.ts'

function signedCookie(owner: object, name: string, payload: unknown): string {
  const body = typeof payload === 'string'
    ? Buffer.from(payload, 'utf8').toString('base64url')
    : Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return signedBodyCookie(owner, name, body)
}

/** Sign with the process owner's in-memory secret, as only code inside the Host process can. */
function signedBodyCookie(owner: object, name: string, body: string): string {
  const signature = createHmac('sha256', internals.stateOf(owner).secret).update(body).digest('base64url')
  return `${name}=v1.${body}.${signature}`
}

interface ResponseState {
  status?: number
  headers?: Readonly<Record<string, string | string[]>>
  body?: string
}

function setCookies(state: ResponseState): string[] {
  return [state.headers?.['set-cookie'] ?? []].flat()
}

function response(): { value: ConnectionIndexResponse; state: ResponseState } {
  const state: ResponseState = {}
  return {
    value: {
      writeHead(status, headers) {
        state.status = status
        if (headers !== undefined) state.headers = headers
      },
      end(body) {
        if (body !== undefined) state.body = body
      },
    },
    state,
  }
}

function credentials(store: RecordCredentials): CredentialProvider {
  return store
}

function createAuth(
  store: RecordCredentials,
  maxAgeDays = 30,
  processOwner: object = {},
): Promise<BrowserAuth> {
  return BrowserAuth.create(processOwner, credentials(store), maxAgeDays)
}

function request(url: string, authority = '127.0.0.1:3080', init?: {
  cookie?: string
  method?: string
}): ConnectionIndexRequest {
  return {
    method: init?.method ?? 'GET',
    url,
    headers: {
      host: authority,
      ...init?.cookie === undefined ? {} : { cookie: init.cookie },
    },
  }
}

function exchange(
  auth: BrowserAuth,
  authority = '127.0.0.1:3080',
  secure = false,
  cookie?: string,
): { cookie: string; launchUrl: string; state: ResponseState } {
  const launchUrl = auth.authenticatedUrl(`http://${authority}`)
  const target = new URL(launchUrl)
  const res = response()
  const init = cookie === undefined ? {} : { cookie }
  expect(auth.authorizeIndex(request(`${target.pathname}${target.search}`, authority, init), res.value, secure)).toBe(false)
  const setCookie = setCookies(res.state)[0]
  if (setCookie === undefined) throw new Error('token exchange did not set a cookie')
  return { cookie: setCookie.split(';', 1)[0]!, launchUrl, state: res.state }
}

/** One sign-in per port, issued one second apart from `startPort` upward. */
function signedInPorts(auth: BrowserAuth, startPort: number, count: number): string[] {
  return Array.from({ length: count }, (_, index) => {
    vi.advanceTimersByTime(1000)
    return exchange(auth, `127.0.0.1:${String(startPort + index)}`).cookie
  })
}

function cookieNameOf(pair: string): string {
  return pair.slice(0, pair.indexOf('='))
}

function expired(pair: string, secure = false): string {
  return `${cookieNameOf(pair)}=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`
}

afterEach(() => {
  vi.useRealTimers()
})

describe('API credentials', () => {
  it('refuses a request without a URL before publishing an API operator', async () => {
    const auth = await createAuth(new RecordCredentials())
    const publish = vi.fn(() => 'api-operator' as PeerId)
    const res = response()

    auth.authorizeConnect({ method: 'GET', headers: { host: 'localhost' } }, res.value, false, publish)

    expect(res.state).toEqual({
      status: 401,
      headers: { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' },
      body: 'zb web authentication required; reopen the URL printed by zb web.\n',
    })
    expect(publish).not.toHaveBeenCalled()
  })

  it('signs the published id and rejects browser confusion, tampering, audience mismatch, another launch, and expiry', async () => {
    vi.useFakeTimers()
    const store = new RecordCredentials()
    const owner = {}
    const auth = await createAuth(store, 30, owner)
    const launch = internals.stateOf(owner).launchId
    const authority = '127.0.0.1:3080'
    const id = 'api-operator' as PeerId
    const issuedAt = Date.now()
    const publish = vi.fn(() => id)
    const res = response()
    auth.authorizeConnect(request(auth.authenticatedUrl(`http://${authority}/connect`)), {
      ...res.value,
      writeHead(status, headers) {
        expect(publish).toHaveBeenCalledExactlyOnceWith('none')
        return res.value.writeHead(status, headers)
      },
    }, false, publish)
    const cookie = setCookies(res.state)[0]?.split(';', 1)[0]
    if (cookie === undefined) throw new Error('API connect did not set a cookie')
    const [name, value] = cookie.split('=') as [string, string]
    const payload = { version: 2, authority, id, issuedAt, expiresAt: issuedAt + 30 * 86_400_000, launch }
    expect(JSON.parse(Buffer.from(value.split('.')[1]!, 'base64url').toString('utf8'))).toEqual(payload)
    expect(auth.authenticateApi(request('/', authority, { cookie }))).toBe(id)
    expect(auth.isAuthenticated(request('/', authority, { cookie }))).toBe(false)
    expect(auth.authenticateApi(request('/', authority, { cookie: exchange(auth).cookie }))).toBeUndefined()
    expect(auth.isAuthenticated(request('/', authority, { cookie: cookie.replace('=v2.', '=v1.') }))).toBe(false)
    expect(auth.authenticateApi(request('/', authority, { cookie: `${cookie.slice(0, -1)}!` }))).toBeUndefined()
    expect(auth.authenticateApi(request('/', 'localhost:3080', { cookie }))).toBeUndefined()
    expect(auth.authenticateApi(request('/', '127.0.0.1:3081', { cookie }))).toBeUndefined()
    expect(auth.authenticateApi(request('/', authority, { cookie }), true)).toBeUndefined()
    for (const invalid of [
      { ...payload, version: 3 },
      { ...payload, authority: 'localhost:3080' },
      { ...payload, id: '' },
      { ...payload, id: 42 },
      { ...payload, id: undefined },
      { ...payload, issuedAt: issuedAt + 1 },
      { ...payload, issuedAt: 0.5 },
      { ...payload, expiresAt: 'later' },
      { ...payload, expiresAt: issuedAt - 1 },
      { ...payload, launch: 'another-launch' },
      { ...payload, launch: undefined },
    ]) {
      const invalidCookie = signedCookie(owner, name, invalid).replace('=v1.', '=v2.')
      expect(auth.authenticateApi(request('/', authority, { cookie: invalidCookie }))).toBeUndefined()
      expect(auth.isAuthenticated(request('/', authority, { cookie: invalidCookie }))).toBe(false)
    }
    const shorter = await createAuth(store, 1, owner)
    expect(shorter.authenticateApi(request('/', authority, { cookie }))).toBeUndefined()
    vi.setSystemTime(payload.expiresAt)
    expect(auth.authenticateApi(request('/', authority, { cookie }))).toBeUndefined()
  })

  it('spends the launch token: a second connect with it is refused', async () => {
    const auth = await createAuth(new RecordCredentials())
    const url = auth.authenticatedUrl('http://127.0.0.1:3080/connect')
    const first = response()
    auth.authorizeConnect(request(url), first.value, false, () => 'one' as PeerId)
    expect(first.state.status).toBe(302)
    const second = response()
    const publish = vi.fn(() => 'two' as PeerId)
    auth.authorizeConnect(request(url), second.value, false, publish)
    expect(second.state.status).toBe(401)
    expect(publish).not.toHaveBeenCalled()
  })
})

describe('BrowserAuth', () => {
  it('mints single-use launch tokens and a cookie bound to this process', async () => {
    const store = new RecordCredentials()
    const processOwner = {}
    const first = await createAuth(store, 30, processOwner)
    const login = exchange(first)

    expect(login.state).toMatchObject({
      status: 303,
      headers: {
        'cache-control': 'no-store',
        'location': './',
        'referrer-policy': 'no-referrer',
      },
    })
    expect(login.state.headers?.['set-cookie']).toMatch(/; Max-Age=2592000; Path=\/; Expires=.*; HttpOnly; SameSite=Strict$/u)
    expect(login.state.headers?.['set-cookie']).not.toContain('Secure')
    expect(first.isAuthenticated(request('/', '127.0.0.1:3080', { cookie: login.cookie }))).toBe(true)
    expect(first.isAuthenticated({
      headers: new Headers({ host: '127.0.0.1:3080', cookie: login.cookie }),
    })).toBe(true)
    expect(first.isAuthenticated({ headers: new Headers() })).toBe(false)
    expect(first.isAuthenticated(request('/', 'localhost:3080', { cookie: login.cookie }))).toBe(false)
    expect(first.isAuthenticated(request('/', '127.0.0.1:3081', { cookie: login.cookie }))).toBe(false)

    // The token was spent: the same URL without the cookie is refused, with it the browser goes to the clean URL.
    const usedUrl = new URL(login.launchUrl)
    const reused = response()
    expect(first.authorizeIndex(request(`${usedUrl.pathname}${usedUrl.search}`), reused.value)).toBe(false)
    expect(reused.state.status).toBe(401)
    const redirected = response()
    expect(first.authorizeIndex(request(`${usedUrl.pathname}${usedUrl.search}`, '127.0.0.1:3080', { cookie: login.cookie }), redirected.value)).toBe(false)
    expect(redirected.state).toEqual({
      status: 303,
      headers: {
        'cache-control': 'no-store',
        'location': './',
        'referrer-policy': 'no-referrer',
      },
    })

    // A Token plugin reload keeps the process state; a new process (another owner) knows neither the token nor the cookie.
    const reloaded = await createAuth(store, 30, processOwner)
    expect(reloaded.isAuthenticated(request('/', '127.0.0.1:3080', { cookie: login.cookie }))).toBe(true)
    const pending = reloaded.authenticatedUrl('http://127.0.0.1:3080')
    expect(pending).not.toBe(login.launchUrl)
    const restarted = await createAuth(store)
    expect(restarted.isAuthenticated(request('/', '127.0.0.1:3080', { cookie: login.cookie }))).toBe(false)
    const foreign = response()
    expect(restarted.authorizeIndex(request(new URL(pending).search === '' ? '/' : `/${new URL(pending).search}`), foreign.value)).toBe(false)
    expect(foreign.state.status).toBe(401)
  })

  it('a launch token expires after its lifetime', async () => {
    vi.useFakeTimers()
    const auth = await BrowserAuth.create({}, new RecordCredentials(), 30, 15)
    const url = new URL(auth.authenticatedUrl('http://127.0.0.1:3080'))
    vi.advanceTimersByTime(15 * 60_000)
    const late = response()
    expect(auth.authorizeIndex(request(`/${url.search}`), late.value)).toBe(false)
    expect(late.state.status).toBe(401)
  })

  it('keeps HTTPS port 443 distinct from HTTP port 80 with one signing secret', async () => {
    const auth = await createAuth(new RecordCredentials())
    const plain = exchange(auth, 'harness.example')
    const tls = exchange(auth, 'harness.example', true)
    expect(auth.isAuthenticated(request('/', 'harness.example', { cookie: plain.cookie }), true)).toBe(false)
    expect(auth.isAuthenticated(request('/', 'harness.example', { cookie: tls.cookie }), true)).toBe(true)
    expect(auth.isAuthenticated(request('/', 'harness.example:443', { cookie: tls.cookie }), true)).toBe(true)
    expect(auth.isAuthenticated(request('/', 'harness.example', { cookie: tls.cookie }))).toBe(false)
  })

  it('rejects HTTP cookie replay after enabling TLS on the same authority', async () => {
    const store = new RecordCredentials()
    const authority = 'harness.example:3080'
    const plain = exchange(await createAuth(store), authority)
    const restarted = await createAuth(store)
    const denied = response()
    expect(restarted.authorizeIndex(request('/', authority, { cookie: plain.cookie }), denied.value, true)).toBe(false)
    expect(denied.state.status).toBe(401)

    const tls = exchange(restarted, authority, true)
    expect(tls.state.headers?.['set-cookie']).toContain('; Secure')
    expect(restarted.isAuthenticated(request('/', authority, { cookie: tls.cookie }), true)).toBe(true)
    expect(restarted.isAuthenticated(request('/', authority, { cookie: tls.cookie }))).toBe(false)
    const tlsName = tls.cookie.slice(0, tls.cookie.indexOf('='))
    const plainValue = plain.cookie.slice(plain.cookie.indexOf('=') + 1)
    expect(restarted.isAuthenticated(request('/', authority, { cookie: `${tlsName}=${plainValue}` }), true)).toBe(false)
  })

  it('preserves the caller authority and mount while adding only a launch token', async () => {
    const auth = await createAuth(new RecordCredentials())
    const mounted = new URL(auth.authenticatedUrl('https://gateway.example/tools/dsh/'))
    expect(mounted.origin).toBe('https://gateway.example')
    expect(mounted.pathname).toBe('/tools/dsh/')
    expect([...mounted.searchParams.keys()]).toEqual(['token'])

    const loopback = new URL(auth.authenticatedUrl('http://127.0.0.1:3080/'))
    expect(loopback.origin).toBe('http://127.0.0.1:3080')
    expect(loopback.pathname).toBe('/')
    // Each URL carries its own single-use token.
    expect(loopback.searchParams.get('token')).not.toBe(mounted.searchParams.get('token'))

    // The proxy preserves the browser-facing Host and strips the mount.
    const token = mounted.searchParams.get('token')
    const exchanged = response()
    expect(auth.authorizeIndex(request(`/?token=${String(token)}`, 'gateway.example'), exchanged.value)).toBe(false)
    const setCookie = setCookies(exchanged.state)[0]
    if (setCookie === undefined) throw new Error('mount exchange did not set a cookie')
    expect(auth.isAuthenticated(request(
      '/', 'gateway.example', { cookie: setCookie.split(';', 1)[0]! },
    ))).toBe(true)
  })

  it('accepts the cookie for index serving and gives every unauthenticated request one response', async () => {
    const auth = await createAuth(new RecordCredentials())
    const { cookie } = exchange(auth)
    const allowed = response()
    expect(auth.authorizeIndex(request('/index.html', '127.0.0.1:3080', { cookie }), allowed.value)).toBe(true)
    expect(allowed.state).toEqual({})

    for (const candidate of [
      request('/'),
      request('/?token=wrong'),
      request('/?token=wrong&token=again'),
      request('/index.html?token=wrong'),
      request(auth.authenticatedUrl('http://127.0.0.1:3080'), '127.0.0.1:3080', { method: 'HEAD' }),
    ]) {
      const denied = response()
      expect(auth.authorizeIndex(candidate, denied.value)).toBe(false)
      expect(denied.state.status).toBe(401)
      expect(denied.state.headers).toEqual({
        'cache-control': 'no-store',
        'content-type': 'text/plain; charset=utf-8',
      })
      expect(denied.state.body).toBe(candidate.method === 'HEAD'
        ? undefined
        : 'zb web authentication required; reopen the URL printed by zb web.\n')
    }
  })

  it('rejects tampering, expiry, future issuance, and a longer lifetime than configured', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-08-24T00:00:00.000Z'))
    const store = new RecordCredentials()
    const owner = {}
    const auth = await createAuth(store, 30, owner)
    const { cookie } = exchange(auth)
    const [name, value] = cookie.split('=') as [string, string]

    expect(auth.isAuthenticated(request('/', '127.0.0.1:3080', { cookie: `${name}=broken` }))).toBe(false)
    expect(auth.isAuthenticated(request('/', '127.0.0.1:3080', { cookie: `${name}=${value.slice(0, -1)}x` }))).toBe(false)
    expect(auth.isAuthenticated(request('/', '127.0.0.1:3080', { cookie: `${name}=%` }))).toBe(false)
    expect(auth.isAuthenticated(request('/', '127.0.0.1:3080', {
      cookie: signedBodyCookie(owner, name, 'a'),
    }))).toBe(false)
    expect(auth.isAuthenticated({ headers: {} })).toBe(false)
    expect(auth.isAuthenticated({ headers: { host: 'bad host', cookie } })).toBe(false)
    expect(auth.isAuthenticated({ headers: { host: '127.0.0.1:3080' } })).toBe(false)

    const invalidPayloads: unknown[] = [
      'not json',
      null,
      { version: 2, authority: '127.0.0.1:3080', issuedAt: Date.now(), expiresAt: Date.now() + 1000 },
      { version: 1, authority: 42, issuedAt: Date.now(), expiresAt: Date.now() + 1000 },
      { version: 1, authority: '127.0.0.1:3080', issuedAt: 'now', expiresAt: Date.now() + 1000 },
      { version: 1, authority: '127.0.0.1:3080', issuedAt: Date.now(), expiresAt: 'later' },
      // Correctly signed, but not issued by this launch (the audit's forged cookie carries no launch at all).
      { version: 1, authority: '127.0.0.1:3080', issuedAt: Date.now(), expiresAt: Date.now() + 1000 },
      { version: 1, authority: '127.0.0.1:3080', issuedAt: Date.now(), expiresAt: Date.now() + 1000, launch: 'another' },
    ]
    for (const payload of invalidPayloads) {
      expect(auth.isAuthenticated(request('/', '127.0.0.1:3080', {
        cookie: signedCookie(owner, name, payload),
      }))).toBe(false)
    }

    const shorter = await createAuth(store, 1, owner)
    expect(shorter.isAuthenticated(request('/', '127.0.0.1:3080', { cookie }))).toBe(false)
    vi.setSystemTime(new Date('2026-09-24T00:00:00.000Z'))
    expect(auth.isAuthenticated(request('/', '127.0.0.1:3080', { cookie }))).toBe(false)
    vi.setSystemTime(new Date('2026-08-23T00:00:00.000Z'))
    expect(auth.isAuthenticated(request('/', '127.0.0.1:3080', { cookie }))).toBe(false)
  })

  it('expires all but the 16 most recently issued cookies of other ports when it signs in', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-20T00:00:00.000Z'))
    const auth = await createAuth(new RecordCredentials())
    const previous = exchange(auth).cookie
    const others = signedInPorts(auth, 40_000, 19)
    vi.advanceTimersByTime(1000)

    const within = exchange(auth, '127.0.0.1:3080', false, [previous, ...others.slice(3)].join('; '))
    expect(within.state.headers?.['set-cookie']).toBeTypeOf('string')

    // Request order is unrelated to issue order; the three earliest sign-ins go.
    const crowded = exchange(auth, '127.0.0.1:3080', false, [
      'theme=dark', ...[...others].reverse(), previous, 'dsh-auth-fixture=signed', 'flag',
    ].join('; '))
    expect(setCookies(crowded.state)).toEqual([
      expect.stringMatching(new RegExp(`^${cookieNameOf(previous)}=v1\\..*; Max-Age=2592000; Path=/; `, 'u')),
      expired(others[2]!), expired(others[1]!), expired(others[0]!),
    ])
    expect(auth.isAuthenticated(request('/', '127.0.0.1:3080', { cookie: crowded.cookie }))).toBe(true)

    const tls = exchange(auth, '127.0.0.1:3080', true, others.slice(0, 17).join('; '))
    expect(setCookies(tls.state).slice(1)).toEqual([expired(others[0]!, true)])
  })

  it('orders other ports by the issue time their cookies claim, unreadable values first', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-20T00:00:00.000Z'))
    // Another Harness home signs with a secret this process cannot verify.
    const elsewhere = signedInPorts(await createAuth(new RecordCredentials()), 41_000, 16)
    const auth = await createAuth(new RecordCredentials())
    const claim = (payload: unknown): string => `v1.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}.unverified`
    const unreadable = [
      'broken',
      'v1.%.unverified',
      `v1.${Buffer.from('not json', 'utf8').toString('base64url')}.unverified`,
      claim(null),
      claim({ issuedAt: 'now' }),
      claim({ issuedAt: Date.now() + 0.5 }),
    ].map((value, index) => `${cookieNameOf(exchange(auth, `127.0.0.1:${String(42_000 + index)}`).cookie)}=${value}`)
    const repeated = `${cookieNameOf(elsewhere[0]!)}=${claim({ issuedAt: Date.now() + 60_000 })}`

    const signedIn = exchange(auth, '127.0.0.1:3080', false, [...unreadable, ...elsewhere].join('; '))
    expect(setCookies(signedIn.state).slice(1)).toEqual(unreadable.map(pair => expired(pair)))

    // A name that appears twice counts once.
    const repeatedName = exchange(auth, '127.0.0.1:3080', false, [unreadable[0]!, ...elsewhere, repeated].join('; '))
    expect(setCookies(repeatedName.state).slice(1)).toEqual([expired(unreadable[0]!)])
  })

  it('keeps the signing secret out of the credential store and removes one an earlier version stored', async () => {
    const store = new RecordCredentials()
    store.record = { kind: 'grant', payload: { version: 1, secret: Buffer.alloc(32, 7).toString('base64url') } }
    const auth = await createAuth(store)
    expect(store.record).toBeUndefined()
    expect(store).toMatchObject({ modifies: 0, deletes: 1 })
    // A cookie signed with the old stored secret no longer works.
    const name = cookieNameOf(exchange(auth).cookie)
    const body = Buffer.from(JSON.stringify({ version: 1, authority: '127.0.0.1:3080', issuedAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 })).toString('base64url')
    const forged = `${name}=v1.${body}.${createHmac('sha256', Buffer.alloc(32, 7)).update(body).digest('base64url')}`
    expect(auth.isAuthenticated(request('/', '127.0.0.1:3080', { cookie: forged }))).toBe(false)
  })

  it('fails loud on a cookie lifetime past the safe timestamp range', async () => {
    await expect(createAuth(new RecordCredentials(), Number.MAX_SAFE_INTEGER))
      .rejects.toThrow('host-authentication-token: cookieMaxAgeDays exceeds the safe timestamp range')
  })
})
