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
import { accountLabel, fetchAccount } from '../src/api.ts'

const PASTED = 'zbt_account_test_pasted_key'
let server: ChildProcess
let root = ''
let mockRoot = ''
let home = ''

beforeAll(async () => {
  server = spawn(process.execPath, [join(import.meta.dirname, '../../../../tools/zerobounds-mock/server.mjs'), '--port', '0', '--key', PASTED], {
    stdio: ['ignore', 'pipe', 'inherit'],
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
  home = mkdtempSync(join(tmpdir(), 'zb-account-home-'))
  vi.stubEnv('DSH_HOME', home)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

/** A key the mock issued through sign-in, as `zb login` would have stored it. */
async function signedInKey(): Promise<string> {
  const body = await (await fetch(`${mockRoot}/__mock/issue-key`, { method: 'POST', body: JSON.stringify({ client_name: 'test' }) })).json() as { api_key: string }
  return body.api_key
}

async function service(): Promise<Zerobounds.ZeroboundsService> {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(Zerobounds, Object.assign(Zerobounds.Config(), { baseURL: root }))
  return ctx.zerobounds
}

describe('GET /me', () => {
  it('returns the account for a signed-in key and null for a pasted key', async () => {
    const key = await signedInKey()
    const account = await fetchAccount({ baseURL: root, apiKey: async () => key })
    expect(account).toMatchObject({ name: 'Mock User', email: 'mock.user@example.com', key: { name: 'Harness on test', prefix: key.slice(0, 12) } })
    expect(typeof account?.key.expiresAt).toBe('string')
    expect(accountLabel(account!)).toBe('Mock User')
    expect(await fetchAccount({ baseURL: root, apiKey: async () => PASTED })).toBeNull()
  })

  it('falls back to the email when the account has no name', async () => {
    await fetch(`${mockRoot}/__mock/state`, { method: 'POST', body: JSON.stringify({ meName: null }) })
    const key = await signedInKey()
    const account = await fetchAccount({ baseURL: root, apiKey: async () => key })
    expect(account?.name).toBeNull()
    expect(accountLabel(account!)).toBe('mock.user@example.com')
  })

  it('throws for an unknown key (401), unlike the 403 of a pasted key', async () => {
    await expect(fetchAccount({ baseURL: root, apiKey: async () => 'zbt_unknown' })).rejects.toMatchObject({ status: 401 })
  })
})

it('keeps a long chat running by default while metering every request and reply', async () => {
  const zb = await service()
  for (let i = 0; i < 1501; i++) {
    const release = await zb.budgets.admit('chat', undefined)
    zb.budgets.record('chat', { promptTokens: 20_000, completionTokens: 100 })
    release()
  }
  expect((await zb.session('chat')).meter).toMatchObject({
    requests: 1501, promptTokens: 30_020_000, completionTokens: 150_100, running: 0, limitText: null,
  })
})

describe('ZeroboundsService account and signOut', () => {
  it('reads the account of the stored key, caches it, and never exposes the key', async () => {
    const key = await signedInKey()
    await storeKey(join(home, CREDENTIALS_FILENAME), key)
    const zb = await service()
    const account = await zb.account()
    expect(account?.email).toBe('mock.user@example.com')
    expect(JSON.stringify(account)).not.toContain(key)
    await zb.account()
    const requests = (await (await fetch(`${mockRoot}/__mock/requests`)).json() as { requests: { path: string }[] }).requests
    expect(requests.filter(r => r.path === '/api/v1/me')).toHaveLength(1)
  })

  it('shows no account for a pasted key or no key', async () => {
    const zb = await service()
    expect(await zb.account()).toBeNull()
    await storeKey(join(home, CREDENTIALS_FILENAME), PASTED)
    expect(await zb.account()).toBeNull()
  })

  it('reads again when the key changes', async () => {
    const file = join(home, CREDENTIALS_FILENAME)
    await storeKey(file, PASTED)
    const zb = await service()
    expect(await zb.account()).toBeNull()
    await storeKey(file, await signedInKey())
    expect((await zb.account())?.name).toBe('Mock User')
  })

  it('signs out: removes the stored key, forgets the account, and reports usage as not configured', async () => {
    const file = join(home, CREDENTIALS_FILENAME)
    const key = await signedInKey()
    await storeKey(file, key)
    const zb = await service()
    expect((await zb.refresh()).configured).toBe(true)
    expect(await zb.account()).not.toBeNull()
    const result = await zb.signOut()
    expect(result.removed).toBe(true)
    expect(result.stillConfigured).toBe(false)
    expect(result.usage.configured).toBe(false)
    expect(readFileSync(file, 'utf8')).not.toContain(key)
    expect(await zb.account()).toBeNull()
  })

  it('signs out through a mounted credential store', async () => {
    const file = join(home, CREDENTIALS_FILENAME)
    const key = await signedInKey()
    await storeKey(file, key)
    const ctx = new Context()
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(LocalCredentialProvider, { path: file, dshHome: home, watch: false })
    await ctx.plugin(Zerobounds, Object.assign(Zerobounds.Config(), { baseURL: root }))
    expect((await ctx.zerobounds.account())?.email).toBe('mock.user@example.com')
    const result = await ctx.zerobounds.signOut()
    expect(result).toMatchObject({ removed: true, stillConfigured: false })
    expect((await ctx.credentials.describe(credentialRef('ZEROBOUNDS_API_KEY'))).configured).toBe(false)
    expect(readFileSync(file, 'utf8')).not.toContain(key)
    expect(await ctx.zerobounds.account()).toBeNull()
  })
})
