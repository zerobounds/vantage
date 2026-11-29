/** Desktop sign-in runs the `zb login` flows against the local Zerobounds mock and stores the key through the Host. */
import { spawn, type ChildProcess } from 'node:child_process'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  isTrustedSignInUrl, zeroboundsAccountBackend, ZEROBOUNDS_KEY_ORIGIN_REF, ZEROBOUNDS_KEY_REF, type HostInvoke, type ZeroboundsAccountView,
} from '../src/zerobounds-account.ts'

const KEY = 'zbt_desktop_signin_key'
const mocks: ChildProcess[] = []

async function startMock(): Promise<{ base: string; root: string }> {
  const child = spawn(process.execPath, [join(import.meta.dirname, '../../../tools/zerobounds-mock/server.mjs'), '--port', '0', '--key', KEY], {
    stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ZB_MOCK_LOGIN_INTERVAL: '1' },
  })
  mocks.push(child)
  const base = await new Promise<string>((resolve) => {
    child.stdout.on('data', (data: Buffer) => { const m = /listening on (\S+)/u.exec(String(data)); if (m) resolve(m[1]!) })
  })
  return { base, root: base.replace('/api/v1', '') }
}

let mock: { base: string; root: string }
beforeAll(async () => { mock = await startMock() })
afterAll(() => { for (const child of mocks) child.kill() })

/** In-memory Host credential RPC. */
function host() {
  const keys = new Map<string, string>()
  const calls: string[] = []
  const invoke: HostInvoke = async ({ namespace, method, args }) => {
    calls.push(`${namespace}/${method}`)
    if (method === 'describe') return Object.fromEntries((args.refs as string[]).map(ref => [ref, { configured: keys.has(ref), writable: true }]))
    if (method === 'set') { keys.set(args.ref as string, args.value as string); return undefined }
    if (method === 'unset') { keys.delete(args.ref as string); return undefined }
    if (namespace === 'zerobounds' && method === 'signOut') {
      // The Host's sign-out revokes the key on the server, then removes the key and its origin.
      const removed = keys.delete(ZEROBOUNDS_KEY_REF)
      keys.delete(ZEROBOUNDS_KEY_ORIGIN_REF)
      return { removed, stillConfigured: false, revocation: 'revoked', message: null }
    }
    throw new Error(`unexpected ${namespace}/${method}`)
  }
  return { keys, calls, invoke }
}

/** Approve the mock's authorize page like a person in a browser would. */
async function approve(url: string, decision: 'approve' | 'deny' = 'approve'): Promise<void> {
  const first = await fetch(`${url}?decision=${decision}`, { redirect: 'manual' })
  const callback = first.headers.get('location')!
  await fetch(callback, { redirect: 'manual' })
}

function waitFor(states: ZeroboundsAccountView[], predicate: (state: ZeroboundsAccountView) => boolean): Promise<ZeroboundsAccountView> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 10_000
    const tick = (): void => {
      const found = states.find(predicate)
      if (found !== undefined) { resolve(found); return }
      if (Date.now() > deadline) { reject(new Error(`timed out; phases: ${states.map(s => s.attempt?.phase).join(',')}`)); return }
      setTimeout(tick, 20)
    }
    tick()
  })
}

describe('desktop Zerobounds sign-in', () => {
  it('opens the system browser, completes the PKCE loopback flow and stores the key as ZEROBOUNDS_API_KEY', async () => {
    const credentials = host()
    const opened: string[] = []
    const backend = zeroboundsAccountBackend(credentials.invoke, {
      baseURL: () => mock.base, userAgent: 'test', pollMs: 50,
      openExternal: async (url) => { opened.push(url); void approve(url) },
    })
    const states: ZeroboundsAccountView[] = []
    const stop = backend.watch((state) => { states.push(state) }, () => {}, () => {})
    try {
      const started = await backend.start({} as never)
      expect(started.attempt?.phase).toBe('initializing')
      const done = await waitFor(states, state => state.attempt?.phase === 'succeeded')
      expect(done.status).toBe('credential-stored')
      const issued = credentials.keys.get(ZEROBOUNDS_KEY_REF)
      expect(issued).toMatch(/^zbt_signin_/u)
      expect(credentials.keys.get(ZEROBOUNDS_KEY_ORIGIN_REF)).toBe(new URL(mock.base).origin)
      expect(opened).toHaveLength(1)
      expect(new URL(opened[0]!).origin).toBe(new URL(mock.root).origin)
      // No state handed to the renderer ever carries the key.
      expect(JSON.stringify(states)).not.toContain(issued!)
      expect(states.some(state => state.attempt?.phase === 'waiting-browser' && state.attempt.authorizeUrl === opened[0])).toBe(true)
      // Sign out elsewhere (the Web UI removes the key): the finished attempt is dropped with it.
      const before = states.length
      credentials.keys.delete(ZEROBOUNDS_KEY_REF)
      const signedOut = await waitFor(states, state => states.indexOf(state) >= before && state.status === 'signed-out')
      expect(signedOut.attempt).toBeNull()
    } finally { stop() }
  })

  it('cancels a waiting sign-in without storing anything', async () => {
    const credentials = host()
    const backend = zeroboundsAccountBackend(credentials.invoke, {
      baseURL: () => mock.base, userAgent: 'test', pollMs: 50, openExternal: async () => {},
    })
    const states: ZeroboundsAccountView[] = []
    const stop = backend.watch((state) => { states.push(state) }, () => {}, () => {})
    try {
      const started = await backend.start({} as never)
      await waitFor(states, state => state.attempt?.phase === 'waiting-browser')
      const cancelled = await backend.cancel(started.attempt!.id)
      expect(cancelled.attempt?.phase).toBe('cancelled')
      expect(credentials.keys.size).toBe(0)
    } finally { stop() }
  })

  it('reports a denied browser approval as a failed attempt', async () => {
    const credentials = host()
    const backend = zeroboundsAccountBackend(credentials.invoke, {
      baseURL: () => mock.base, userAgent: 'test', pollMs: 50, openExternal: async (url) => { void approve(url, 'deny') },
    })
    const states: ZeroboundsAccountView[] = []
    const stop = backend.watch((state) => { states.push(state) }, () => {}, () => {})
    try {
      await backend.start({} as never)
      const failed = await waitFor(states, state => state.attempt?.phase === 'failed' || state.attempt?.phase === 'cancelled')
      expect(failed.status).toBe('signed-out')
      expect(credentials.keys.size).toBe(0)
    } finally { stop() }
  })

  it('falls back to the device code when no loopback callback can be used, and shows the code', async () => {
    const credentials = host()
    const backend = zeroboundsAccountBackend(credentials.invoke, {
      baseURL: () => mock.base, userAgent: 'test', pollMs: 50, openExternal: async () => {},
      // The loopback port could not be bound: the CLI's browserLogin answers undefined.
      browserLogin: async () => undefined,
    })
    const states: ZeroboundsAccountView[] = []
    const stop = backend.watch((state) => { states.push(state) }, () => {}, () => {})
    try {
      await backend.start({} as never)
      const waiting = await waitFor(states, state => state.attempt?.userCode !== undefined)
      expect(waiting.attempt?.verificationUri).toBe(`${mock.root}/connect`)
      const code = waiting.attempt!.userCode!
      await fetch(`${mock.root}/__mock/device`, { method: 'POST', body: JSON.stringify({ user_code: code, decision: 'approve' }) })
      await waitFor(states, state => state.attempt?.phase === 'succeeded')
      expect(credentials.keys.get(ZEROBOUNDS_KEY_REF)).toMatch(/^zbt_signin_/u)
    } finally { stop() }
  })

  it('notices a key removed elsewhere (Sign out in the Web UI) and signs out through the credential store', async () => {
    const credentials = host()
    credentials.keys.set(ZEROBOUNDS_KEY_REF, KEY)
    const backend = zeroboundsAccountBackend(credentials.invoke, {
      baseURL: () => mock.base, userAgent: 'test', pollMs: 20, openExternal: async () => {},
    })
    const states: ZeroboundsAccountView[] = []
    const stop = backend.watch((state) => { states.push(state) }, () => {}, () => {})
    try {
      await waitFor(states, state => state.status === 'credential-stored')
      credentials.keys.delete(ZEROBOUNDS_KEY_REF)
      await waitFor(states, state => state.status === 'signed-out')
      credentials.keys.set(ZEROBOUNDS_KEY_REF, KEY)
      credentials.keys.set(ZEROBOUNDS_KEY_ORIGIN_REF, new URL(mock.base).origin)
      expect((await backend.signOut({} as never)).status).toBe('signed-out')
      // Sign-out goes through the Host, which revokes the key before removing it and its origin.
      expect(credentials.calls).toContain('zerobounds/signOut')
      expect(credentials.calls).not.toContain('credentials/unset')
      expect(credentials.keys.size).toBe(0)
    } finally { stop() }
  })

  it('still removes the key and its origin when the Host cannot sign out', async () => {
    const credentials = host()
    credentials.keys.set(ZEROBOUNDS_KEY_REF, KEY)
    credentials.keys.set(ZEROBOUNDS_KEY_ORIGIN_REF, new URL(mock.base).origin)
    const invoke: HostInvoke = async (request) => {
      if (request.namespace === 'zerobounds') throw new Error('desktop welcome: Web RPC failed')
      return credentials.invoke(request)
    }
    const backend = zeroboundsAccountBackend(invoke, { baseURL: () => mock.base, userAgent: 'test', openExternal: async () => {} })
    const stop = backend.watch(() => {}, () => {}, () => {})
    try {
      expect((await backend.signOut({} as never)).status).toBe('signed-out')
      expect(credentials.keys.size).toBe(0)
    } finally { stop() }
  })

  it('refuses a sign-in address outside the API site and shows nothing from it', async () => {
    for (const uri of [
      'javascript://chat.zerobounds.org/connect?%0aalert(1)', 'https://evil.example/connect', 'file:///etc/passwd',
      'http://evil.example/connect', 'data:text/html,x',
    ]) {
      const credentials = host()
      const backend = zeroboundsAccountBackend(credentials.invoke, {
        baseURL: () => mock.base, userAgent: 'test', pollMs: 50, openExternal: async () => {},
        browserLogin: async () => undefined,
        deviceLogin: async (_base, io) => {
          io.showDeviceCode?.('WXYZ-1234', uri)
          return new Promise(() => {})
        },
      })
      const states: ZeroboundsAccountView[] = []
      const stop = backend.watch((state) => { states.push(state) }, () => {}, () => {})
      try {
        await backend.start({} as never)
        const failed = await waitFor(states, state => state.attempt?.phase === 'failed')
        expect(failed.attempt?.errorCode).toBe('protocol')
        expect(JSON.stringify(states)).not.toContain(uri)
        expect(JSON.stringify(states)).not.toContain('WXYZ-1234')
      } finally { stop() }
    }
  })
})

it('trusts only https addresses on the API origin, or http on a loopback API', () => {
  expect(isTrustedSignInUrl('https://chat.zerobounds.org/connect', 'https://chat.zerobounds.org/api/v1')).toBe(true)
  expect(isTrustedSignInUrl('http://chat.zerobounds.org/connect', 'https://chat.zerobounds.org/api/v1')).toBe(false)
  expect(isTrustedSignInUrl('https://chat.zerobounds.org.evil.example/connect', 'https://chat.zerobounds.org/api/v1')).toBe(false)
  expect(isTrustedSignInUrl('https://user@chat.zerobounds.org/connect', 'https://chat.zerobounds.org/api/v1')).toBe(false)
  expect(isTrustedSignInUrl('javascript://chat.zerobounds.org/%0aalert(1)', 'https://chat.zerobounds.org/api/v1')).toBe(false)
  expect(isTrustedSignInUrl('http://127.0.0.1:4319/connect', 'http://127.0.0.1:4319/api/v1')).toBe(true)
  expect(isTrustedSignInUrl('http://[::1]:4319/connect', 'http://[::1]:4319/api/v1')).toBe(true)
  expect(isTrustedSignInUrl('http://127.0.0.1:4320/connect', 'http://127.0.0.1:4319/api/v1')).toBe(false)
  expect(isTrustedSignInUrl('http://example.test/connect', 'http://example.test/api/v1')).toBe(false)
  expect(isTrustedSignInUrl('not a url', 'https://chat.zerobounds.org/api/v1')).toBe(false)
})
