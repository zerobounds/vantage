import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { browserLogin, deviceLogin, LoginError, pkcePair, type LoginIo } from '../src/login.ts'

const KEY = 'zbt_login_test_key'
const mocks: ChildProcess[] = []

async function startMock(env: Record<string, string>): Promise<{ base: string; root: string }> {
  const child = spawn(process.execPath, [join(import.meta.dirname, '../../../tools/zerobounds-mock/server.mjs'), '--port', '0', '--key', KEY], {
    stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...env },
  })
  mocks.push(child)
  const base = await new Promise<string>((resolve) => {
    child.stdout!.on('data', (data: Buffer) => { const m = /listening on (\S+)/u.exec(String(data)); if (m) resolve(m[1]!) })
  })
  return { base, root: base.replace('/api/v1', '') }
}

let fast: { base: string; root: string }
let strict: { base: string; root: string }
beforeAll(async () => {
  fast = await startMock({ ZB_MOCK_LOGIN_INTERVAL: '1' })
  strict = await startMock({ ZB_MOCK_LOGIN_INTERVAL: '2' })
})
afterAll(() => { for (const child of mocks) child.kill() })

const post = (root: string, path: string, body: unknown) => fetch(`${root}${path}`, { method: 'POST', body: JSON.stringify(body) })
const requests = async (root: string) => (await (await fetch(`${root}/__mock/requests`)).json() as { requests: { path: string; body: Record<string, unknown> }[] }).requests

/** Terminal output plus a device approver that reads the printed code like a person would. */
function io(root: string, onCode?: (code: string) => Promise<void>, sleepScale = 0.05) {
  const lines: string[] = []
  const sleeps: number[] = []
  let answered = false
  const hooks: LoginIo = {
    say: (line) => {
      lines.push(line)
      const code = /enter ([A-Z]{4}-[A-Z]{4})$/u.exec(line)?.[1]
      if (code !== undefined && onCode !== undefined && !answered) { answered = true; void onCode(code) }
    },
    openBrowser: async () => false,
    sleep: async (ms) => { sleeps.push(ms); await new Promise(resolve => setTimeout(resolve, ms * sleepScale)) },
  }
  return { hooks, lines, sleeps, root }
}

/** A browser that answers the authorize page like the fake-browser script does. */
function browser(decision: 'approve' | 'deny', tamperState = false): LoginIo['openBrowser'] {
  return async (url) => {
    void (async () => {
      const first = await fetch(`${url}?decision=${decision}`, { redirect: 'manual' })
      const callback = new URL(first.headers.get('location')!)
      if (tamperState) {
        const forged = new URL(callback)
        forged.searchParams.set('state', 'forged')
        expect((await fetch(forged, { redirect: 'manual' })).status).toBe(404)
      }
      const back = await fetch(callback, { redirect: 'manual' })
      lastRedirect = back.headers.get('location')
    })()
    return true
  }
}
let lastRedirect: string | null = null

describe('zb login flows against the mock', () => {
  it('makes a 43-character S256 PKCE pair', () => {
    const { verifier, challenge } = pkcePair()
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/u)
    expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/u)
    expect(createHash('sha256').update(verifier).digest('base64url')).toBe(challenge)
  })

  it('browser flow: loopback callback, state check, PKCE exchange', async () => {
    const out = io(fast.root)
    const key = await browserLogin(fast.base, { ...out.hooks, openBrowser: browser('approve', true) })
    expect(key?.apiKey).toMatch(/^zbt_signin_/u)
    expect(key?.name).toMatch(/^Harness on /u)
    expect(lastRedirect).toBe(`${fast.root}/connect/done`)
    expect(out.lines.some(line => line.startsWith("If your browser didn't open: http://"))).toBe(true)
    expect(out.lines.join('\n')).not.toContain(key!.apiKey)
    const start = (await requests(fast.root)).filter(r => r.path === '/api/v1/auth/start').at(-1)!.body
    expect(start.redirect_port).toBeGreaterThanOrEqual(1024)
    expect(start.redirect_port).toBeLessThanOrEqual(65535)
    expect(start.code_challenge).toMatch(/^[A-Za-z0-9_-]{43}$/u)
    expect(typeof start.state).toBe('string')
    expect(typeof start.client_name).toBe('string')
  })

  it('browser flow: a denial redirects to the cancelled page and stops', async () => {
    const out = io(fast.root)
    await expect(browserLogin(fast.base, { ...out.hooks, openBrowser: browser('deny') })).rejects.toThrow('Cancelled in the browser.')
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(lastRedirect).toBe(`${fast.root}/connect/done?result=cancelled`)
  })

  it('device flow: prints the code, waits through authorization_pending, then gets the key', async () => {
    const out = io(fast.root, async (code) => {
      await new Promise(resolve => setTimeout(resolve, 150))
      await post(fast.root, '/__mock/device', { user_code: code, decision: 'approve' })
    })
    const key = await deviceLogin(fast.base, out.hooks)
    expect(key.apiKey).toMatch(/^zbt_signin_/u)
    expect(out.lines[0]).toMatch(/^Open http:\/\/127\.0\.0\.1:\d+\/connect and enter [A-Z]{4}-[A-Z]{4}$/u)
    expect(out.lines[0]).not.toContain('?')
    expect(out.sleeps.length).toBeGreaterThan(1)
  })

  it('device flow: slow_down adds 5 seconds to the interval', async () => {
    // sleepScale 0.05 makes each wait far shorter than the mock's 2-second interval, so the second poll is too soon.
    const out = io(strict.root, async (code) => {
      await new Promise(resolve => setTimeout(resolve, 300))
      await post(strict.root, '/__mock/device', { user_code: code, decision: 'approve' })
    }, 0.05)
    // The first poll is pending, the next is too soon; the client must back off before succeeding.
    const key = await deviceLogin(strict.base, { ...out.hooks, sleep: async (ms) => { out.sleeps.push(ms); await new Promise(r => setTimeout(r, out.sleeps.length >= 3 ? 1100 : 20)) } })
    expect(key.apiKey).toMatch(/^zbt_signin_/u)
    expect(out.sleeps.slice(0, 3)).toEqual([2000, 2000, 7000])
  })

  it('device flow: denial, expiry and too_many_keys stop with clear messages', async () => {
    const denied = io(fast.root, async (code) => { await post(fast.root, '/__mock/device', { user_code: code, decision: 'deny' }) })
    await expect(deviceLogin(fast.base, denied.hooks)).rejects.toThrow('Cancelled in the browser.')
    const expired = io(fast.root, async (code) => { await post(fast.root, '/__mock/device', { user_code: code, decision: 'expire' }) })
    await expect(deviceLogin(fast.base, expired.hooks)).rejects.toThrow('Timed out, run zb login again.')
    await post(fast.root, '/__mock/state', { tooManyKeys: true })
    const full = io(fast.root, async (code) => { await post(fast.root, '/__mock/device', { user_code: code, decision: 'approve' }) })
    const error = await deviceLogin(fast.base, full.hooks).catch((e: unknown) => e)
    await post(fast.root, '/__mock/state', { tooManyKeys: false })
    expect(error).toBeInstanceOf(LoginError)
    expect((error as Error).message).toContain('Revoke one on the API keys page')
  })
})

describe('choosing the sign-in flow', () => {
  it('uses the device flow over SSH and without a display, the browser flow when forced', async () => {
    const { canOpenBrowser } = await import('../src/login.ts')
    expect(canOpenBrowser({ SSH_CONNECTION: '10.0.0.1 22 10.0.0.2 5000', DISPLAY: ':0' })).toBe(false)
    expect(canOpenBrowser({ SSH_TTY: '/dev/pts/1' })).toBe(false)
    if (process.platform === 'linux') expect(canOpenBrowser({})).toBe(false)
    expect(canOpenBrowser({ ZB_BROWSER: '/usr/bin/true', SSH_TTY: '/dev/pts/1' })).toBe(true)
  })
})
