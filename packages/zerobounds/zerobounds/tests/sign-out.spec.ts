/**
 * Sign-out asks the server to revoke the stored key (`DELETE /auth/key`) before deleting it locally, and never
 * sends it to another origin to do so. Against the local mock and a capture server on 127.0.0.1.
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

describe('sign-out revokes the key first', () => {
  const revokedCount = async () => (await (await fetch(`${mockRoot}/__mock/revoked`)).json() as { byRequest: number }).byRequest

  it('revokes a signed-in key, then removes it and its origin', async () => {
    const key = await signedInKey()
    await storeKey(key)
    const zb = (await service({ process: { ZEROBOUNDS_BASE_URL: root } }, true)).zerobounds
    const result = await zb.signOut()
    expect(result).toMatchObject({ removed: true, revocation: 'revoked', message: null })
    expect(await revokedCount()).toBe(1)
    expect(readFileSync(file(), 'utf8')).not.toContain('ZEROBOUNDS_API_KEY')
    // The key no longer works on the server.
    expect((await fetch(`${root}/usage`, { headers: { authorization: `Bearer ${key}` } })).status).toBe(401)
  })

  it('removes a pasted key and says it stays active', async () => {
    await storeKey(PASTED)
    const result = await (await service({ process: { ZEROBOUNDS_BASE_URL: root } })).zerobounds.signOut()
    expect(result).toMatchObject({ removed: true, revocation: 'pasted' })
    expect(result.message).toBe('Removed the key from this computer. Pasted keys stay active until you revoke them on the API keys page.')
    expect(readFileSync(file(), 'utf8')).not.toContain(PASTED)
  })

  it('still signs out locally when the server cannot be reached', async () => {
    const dead = 'http://127.0.0.1:9/api/v1'
    await storeKey(await signedInKey(), new URL(dead).origin)
    const result = await (await service({ process: { ZEROBOUNDS_BASE_URL: dead } })).zerobounds.signOut()
    expect(result).toMatchObject({ removed: true, revocation: 'failed' })
    expect(result.message).toBe("Signed out on this computer. The key couldn't be revoked; revoke it on the API keys page.")
  })

  it('never sends the key to another origin to revoke it', async () => {
    await storeKey(await signedInKey(), 'https://chat.zerobounds.org')
    const result = await (await service({ process: { ZEROBOUNDS_BASE_URL: captureRoot } })).zerobounds.signOut()
    expect(result).toMatchObject({ removed: true, revocation: 'failed' })
    expect(captured).toEqual([])
  })
})
