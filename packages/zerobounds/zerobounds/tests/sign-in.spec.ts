/** In-app sign-in, pasted keys and banked resets through the `zerobounds` Remote, against the local mock. */
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import LocalCredentialProvider, { CREDENTIALS_FILENAME, writeStoredRef } from '@deepseek-ai/dsh-credentials-local'
import * as Zerobounds from '../src/index.ts'
import type { ZeroboundsSignInView } from '../src/types.ts'

const PASTED = 'zbt_sign_in_test_pasted_key'
let server: ChildProcess
let root = ''
let mockRoot = ''
let home = ''

beforeAll(async () => {
  server = spawn(process.execPath, [join(import.meta.dirname, '../../../../tools/zerobounds-mock/server.mjs'), '--port', '0', '--key', PASTED], {
    stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ZB_MOCK_LOGIN_INTERVAL: '1' },
  })
  root = await new Promise<string>((resolve, reject) => {
    server.once('error', reject)
    server.stdout!.on('data', (data: Buffer) => {
      const match = /listening on (\S+)/u.exec(data.toString())
      if (match) resolve(match[1]!)
    })
  })
  mockRoot = root.replace('/api/v1', '')
})
/** Store a key as `zb login` does: with the origin that issued it (the mock's). */
async function storeKey(file: string, key: string): Promise<void> {
  await writeStoredRef(file, 'ZEROBOUNDS_API_KEY_ORIGIN', new URL(root).origin)
  await writeStoredRef(file, 'ZEROBOUNDS_API_KEY', key)
}

afterAll(() => { server.kill() })
beforeEach(async () => {
  await fetch(`${mockRoot}/__mock/reset`, { method: 'POST' })
  home = mkdtempSync(join(tmpdir(), 'zb-sign-in-home-'))
  vi.stubEnv('DSH_HOME', home)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

async function service(withStore = false): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  if (withStore) await ctx.plugin(LocalCredentialProvider, { path: join(home, CREDENTIALS_FILENAME), dshHome: home, watch: false })
  await ctx.plugin(Zerobounds, Object.assign(Zerobounds.Config(), { baseURL: root }))
  return ctx
}

async function settle(zb: Zerobounds.ZeroboundsService, until: (view: ZeroboundsSignInView) => boolean): Promise<ZeroboundsSignInView> {
  for (let i = 0; i < 100; i++) {
    const view = await zb.signInState()
    if (view !== null && until(view)) return view
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error('sign-in did not settle')
}

const stored = () => { try { return readFileSync(join(home, CREDENTIALS_FILENAME), 'utf8') } catch { return '' } }
const requests = async () => (await (await fetch(`${mockRoot}/__mock/requests`)).json() as { requests: { path: string; body?: Record<string, unknown> }[] }).requests

describe('in-app sign-in', () => {
  it('browser: returns the approval page, runs the loopback callback, stores the key, never shows it', async () => {
    const ctx = await service()
    const zb = ctx.zerobounds
    const started = await zb.signIn('browser')
    expect(started).toMatchObject({ method: 'browser', phase: 'waiting', userCode: null })
    expect(started.authorizeUrl).toMatch(new RegExp(`^${mockRoot}/connect/`, 'u'))
    // The person approves on the website, whose page redirects the browser to this Host's 127.0.0.1 callback.
    let next = `${started.authorizeUrl!}?decision=approve`
    for (let hop = 0; hop < 3 && next !== ''; hop++) {
      const response = await fetch(next, { redirect: 'manual' })
      next = response.headers.get('location') ?? ''
      if (next !== '' && hop === 0) expect(new URL(next).hostname).toBe('127.0.0.1')
    }
    const done = await settle(zb, view => view.phase === 'done')
    const key = /ZEROBOUNDS_API_KEY:\s*['"]?(zbt_signin_[\w-]+)/u.exec(stored())?.[1]
    expect(key).toBeDefined()
    expect(JSON.stringify(done)).not.toContain(key!)
    expect(done).toMatchObject({ authorizeUrl: null, userCode: null, error: null })
    expect((await zb.snapshot()).configured).toBe(true)
    expect((await zb.account())?.key.name).toMatch(/^Harness on /u)
    const start = (await requests()).find(request => request.path === '/api/v1/auth/start')
    expect(start?.body?.redirect_port).toEqual(expect.any(Number))
  })

  it('device: shows the code, stores the key once approved, through the credential store', async () => {
    const ctx = await service(true)
    const zb = ctx.zerobounds
    const started = await zb.signIn('device')
    expect(started).toMatchObject({ method: 'device', phase: 'waiting', authorizeUrl: null })
    expect(started.userCode).toMatch(/^[A-Z]{4}-[A-Z]{4}$/u)
    expect(started.verificationUri).toBe(`${mockRoot}/connect`)
    // Asking again while it runs returns the same attempt.
    expect((await zb.signIn('device')).id).toBe(started.id)
    await fetch(`${mockRoot}/__mock/device`, { method: 'POST', body: JSON.stringify({ user_code: started.userCode, decision: 'approve' }) })
    await settle(zb, view => view.phase === 'done')
    expect((await ctx.credentials.describe(credentialRef('ZEROBOUNDS_API_KEY'))).configured).toBe(true)
    expect((await zb.snapshot()).configured).toBe(true)
  })

  it('reports a denied sign-in in words for the app, not the terminal', async () => {
    const zb = (await service()).zerobounds
    const started = await zb.signIn('device')
    await fetch(`${mockRoot}/__mock/device`, { method: 'POST', body: JSON.stringify({ user_code: started.userCode, decision: 'deny' }) })
    const failed = await settle(zb, view => view.phase === 'failed')
    expect(failed.error).toBe('Sign-in was cancelled in the browser.')
    expect(stored()).not.toContain('ZEROBOUNDS_API_KEY')
  })

  it('cancels a running sign-in and closes its loopback port', async () => {
    const zb = (await service()).zerobounds
    const started = await zb.signIn('browser')
    const port = (await requests()).find(request => request.path === '/api/v1/auth/start')?.body?.redirect_port as number
    const cancelled = await zb.cancelSignIn()
    expect(cancelled).toMatchObject({ id: started.id, phase: 'cancelled', authorizeUrl: null })
    await new Promise(resolve => setTimeout(resolve, 100))
    await expect(fetch(`http://127.0.0.1:${port}/callback`)).rejects.toThrow()
    expect(await zb.signInState()).toMatchObject({ phase: 'cancelled' })
  })

  it('switching to a code replaces the browser attempt', async () => {
    const zb = (await service()).zerobounds
    const browser = await zb.signIn('browser')
    const device = await zb.signIn('device')
    expect(device.id).not.toBe(browser.id)
    expect(device.userCode).not.toBeNull()
    await zb.cancelSignIn()
  })

  it('rewords flow messages that point at the terminal', () => {
    expect(Zerobounds.inAppSignInMessage('Timed out, run zb login again.')).toBe('The sign-in timed out. Try again.')
    expect(Zerobounds.inAppSignInMessage('You have 10 active API keys. Revoke one on the API keys page, then run zb login again.'))
      .toBe('You have 10 active API keys. Revoke one on the API keys page. Then try again.')
    expect(Zerobounds.inAppSignInMessage('Could not reach http://x: refused')).toBe("Couldn't reach Zerobounds. Check your connection and try again.")
  })
})

describe('pasted keys and resets from the Web UI', () => {
  it('saves a working key and refuses one the API rejects', async () => {
    const zb = (await service()).zerobounds
    const bad = await zb.saveKey('zbt_not_a_real_key')
    expect(bad).toMatchObject({ ok: false, error: expect.stringContaining("didn't work") })
    expect(stored()).not.toContain('ZEROBOUNDS_API_KEY')
    expect((await zb.saveKey('two words')).ok).toBe(false)
    const good = await zb.saveKey(`  ${PASTED}\n`)
    expect(good).toMatchObject({ ok: true, error: null, usage: { configured: true } })
    expect(stored()).toContain(PASTED)
    expect(JSON.stringify(good)).not.toContain(PASTED)
    // A pasted key has no profile.
    expect(await zb.account()).toBeNull()
  })

  it('spends a banked reset, then says when none are left', async () => {
    await storeKey(join(home, CREDENTIALS_FILENAME), PASTED)
    const zb = (await service()).zerobounds
    expect((await zb.refresh()).resetCredits).toBe(1)
    const spent = await zb.useReset()
    expect(spent).toMatchObject({ ok: true, usage: { resetCredits: 0 } })
    expect(await zb.useReset()).toMatchObject({ ok: false, error: "You don't have any banked resets." })
  })

  it('notices a key stored or removed elsewhere without waiting for the usage cache', async () => {
    const file = join(home, CREDENTIALS_FILENAME)
    const zb = (await service()).zerobounds
    expect((await zb.snapshot()).configured).toBe(false)
    await storeKey(file, PASTED)
    expect((await zb.snapshot()).configured).toBe(true)
    await writeStoredRef(file, 'ZEROBOUNDS_API_KEY', undefined)
    expect((await zb.snapshot()).configured).toBe(false)
  })

  it('links to the website the API belongs to', async () => {
    const zb = (await service()).zerobounds
    expect((await zb.refresh()).siteUrl).toBe(mockRoot)
  })
})
