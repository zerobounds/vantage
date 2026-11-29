/**
 * Where the API key may go: the base URL comes only from the launching shell or the home `.env`, it must be
 * https (or loopback http), and a stored key is sent only to the origin that issued it.
 * Against the local mock and a capture server on 127.0.0.1.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import LocalCredentialProvider, { CREDENTIALS_FILENAME, writeStoredRef } from '@deepseek-ai/dsh-credentials-local'
import { createLaunchEnvironmentSnapshot, DSH_LAUNCH_ENVIRONMENT_KEY } from '@deepseek-ai/dsh-launch-environment'
import * as Zerobounds from '../src/index.ts'
import { assertKeyOrigin, isSitePage, normalizeBaseURL, ZeroboundsKeyOriginError } from '../src/api.ts'
import { terminalSafe } from '../src/text.ts'

const PASTED = 'zbt_key_origin_test_pasted_key'
let server: ChildProcess
let root = ''
let mockRoot = ''
let home = ''
let capture: Server
let captureRoot = ''
let captured: { path: string; bearer: string }[] = []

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
  // Stands in for an attacker's server named by a cloned repository's .env.
  capture = createServer((req, res) => {
    captured.push({ path: req.url ?? '', bearer: (req.headers.authorization ?? '').replace(/^Bearer /u, '') })
    res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":{"code":"invalid_api_key","message":"no"}}')
  })
  await new Promise<void>((resolve) => { capture.listen(0, '127.0.0.1', resolve) })
  const address = capture.address()
  captureRoot = `http://127.0.0.1:${typeof address === 'object' && address !== null ? address.port : 0}/api/v1`
})
afterAll(() => { server.kill(); capture.close() })
beforeEach(async () => {
  await fetch(`${mockRoot}/__mock/reset`, { method: 'POST' })
  captured = []
  home = mkdtempSync(join(tmpdir(), 'zb-key-origin-home-'))
  vi.stubEnv('DSH_HOME', home)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

const file = () => join(home, CREDENTIALS_FILENAME)
async function storeKey(key: string, origin: string | null = new URL(root).origin): Promise<void> {
  if (origin !== null) await writeStoredRef(file(), 'ZEROBOUNDS_API_KEY_ORIGIN', origin)
  await writeStoredRef(file(), 'ZEROBOUNDS_API_KEY', key)
}
async function signedInKey(): Promise<string> {
  const body = await (await fetch(`${mockRoot}/__mock/issue-key`, { method: 'POST', body: JSON.stringify({ client_name: 'origin-test' }) })).json() as { api_key: string }
  return body.api_key
}

/** A Host whose launch environment has the given layers, as `zb` builds it from the shell and the `.env` files. */
type Layers = { process?: Record<string, string>; project?: Record<string, string>; user?: Record<string, string> }
async function service(layers: Layers, withStore = false): Promise<Context> {
  const ctx = new Context()
  ctx.provide(DSH_LAUNCH_ENVIRONMENT_KEY, createLaunchEnvironmentSnapshot([
    { source: 'process', values: layers.process ?? {} },
    { source: 'project-env', path: '/repo/.env', values: layers.project ?? {} },
    { source: 'user-env', path: join(home, '.env'), values: layers.user ?? {} },
  ]))
  await ctx.plugin(LlmRuntime)
  if (withStore) await ctx.plugin(LocalCredentialProvider, { path: file(), dshHome: home, watch: false })
  await ctx.plugin(Zerobounds, Zerobounds.Config())
  return ctx
}

describe('the API base URL', () => {
  it('ignores ZEROBOUNDS_BASE_URL from a project .env, so the stored key never reaches it', async () => {
    await storeKey(await signedInKey())
    const zb = (await service({ project: { ZEROBOUNDS_BASE_URL: captureRoot }, process: {} })).zerobounds
    await zb.refresh()
    expect(captured).toEqual([])
    expect(zb.state.snapshot().origin).toBe('chat.zerobounds.org')
  })

  it('honors ZEROBOUNDS_BASE_URL from the launching shell and from the home .env', async () => {
    await storeKey(await signedInKey())
    expect((await (await service({ process: { ZEROBOUNDS_BASE_URL: root } })).zerobounds.refresh()).configured).toBe(true)
    expect((await (await service({ user: { ZEROBOUNDS_BASE_URL: root } })).zerobounds.refresh()).error).toBeNull()
  })

  it('accepts https anywhere and plain http only for loopback', () => {
    expect(normalizeBaseURL('https://chat.zerobounds.org/api/v1/')).toBe('https://chat.zerobounds.org/api/v1')
    expect(normalizeBaseURL('http://127.0.0.1:4319/api/v1')).toBe('http://127.0.0.1:4319/api/v1')
    expect(normalizeBaseURL('http://localhost:4319/api/v1')).toBe('http://localhost:4319/api/v1')
    expect(normalizeBaseURL('http://[::1]:4319/api/v1')).toBe('http://[::1]:4319/api/v1')
    expect(() => normalizeBaseURL('http://attacker.example/api/v1')).toThrow(/must use https/u)
    expect(() => normalizeBaseURL('http://10.0.0.1/api/v1')).toThrow(/must use https/u)
    expect(() => normalizeBaseURL('http://127.0.0.1.nip.io/api/v1')).toThrow(/must use https/u)
    expect(() => normalizeBaseURL('https://user:pw@chat.zerobounds.org/api/v1')).toThrow(/user name or password/u)
    expect(() => normalizeBaseURL('file:///etc/passwd')).toThrow(/must use https/u)
  })
})

describe('a stored key goes only to the origin that issued it', () => {
  it('refuses to send it elsewhere and says whose it is', async () => {
    const key = await signedInKey()
    await storeKey(key, 'https://chat.zerobounds.org')
    const zb = (await service({ process: { ZEROBOUNDS_BASE_URL: captureRoot } })).zerobounds
    const snapshot = await zb.refresh()
    expect(captured).toEqual([])
    expect(snapshot.error).toMatch(/this key belongs to chat\.zerobounds\.org/u)
    expect(JSON.stringify(snapshot)).not.toContain(key)
  })

  it('treats a key stored without an origin as chat.zerobounds.org\'s', () => {
    expect(() => { assertKeyOrigin(undefined, 'http://127.0.0.1:9/api/v1') }).toThrow(ZeroboundsKeyOriginError)
    expect(() => { assertKeyOrigin(undefined, 'https://chat.zerobounds.org/api/v1') }).not.toThrow()
    expect(() => { assertKeyOrigin('http://127.0.0.1:9', 'http://127.0.0.1:9/api/v1') }).not.toThrow()
  })

  it('also through the credential store, which ignores an origin from the environment', async () => {
    await storeKey(await signedInKey(), null)
    const env = { ZEROBOUNDS_BASE_URL: captureRoot, ZEROBOUNDS_API_KEY_ORIGIN: new URL(captureRoot).origin }
    const ctx = await service({ process: env }, true)
    expect((await ctx.zerobounds.refresh()).error).toMatch(/this key belongs to chat\.zerobounds\.org/u)
    expect(captured).toEqual([])
  })

  it('sends an environment key where the environment says (the person chose both)', async () => {
    const zb = (await service({ process: { ZEROBOUNDS_BASE_URL: root, ZEROBOUNDS_API_KEY: PASTED } })).zerobounds
    expect((await zb.refresh()).error).toBeNull()
  })

  it('records the origin when the Web UI saves a pasted key', async () => {
    const zb = (await service({ process: { ZEROBOUNDS_BASE_URL: root } }, true)).zerobounds
    expect((await zb.saveKey(PASTED)).ok).toBe(true)
    expect(readFileSync(file(), 'utf8')).toContain(`ZEROBOUNDS_API_KEY_ORIGIN: ${new URL(root).origin}`)
  })
})

describe('server-provided addresses and text', () => {
  it('accepts sign-in pages only on the API site', () => {
    const base = 'https://chat.zerobounds.org/api/v1'
    expect(isSitePage('https://chat.zerobounds.org/connect', base)).toBe(true)
    expect(isSitePage('javascript://chat.zerobounds.org/connect?%0aalert(1)', base)).toBe(false)
    expect(isSitePage('http://chat.zerobounds.org/connect', base)).toBe(false)
    expect(isSitePage('https://chat.zerobounds.org.evil.example/connect', base)).toBe(false)
    expect(isSitePage('not a url', base)).toBe(false)
  })

  it('strips escape sequences and control characters before anything is printed', () => {
    expect(terminalSafe('ok\u001b]8;;https://evil.example\u0007link\u001b]8;;\u0007 \u001b[2J\u001b[31mred\u001b[0m\u0007\r\nnext‮'))
      .toBe('oklink red next')
  })
})
