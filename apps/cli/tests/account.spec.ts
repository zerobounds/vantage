import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { CREDENTIALS_FILENAME, writeStoredRef } from '@deepseek-ai/dsh-credentials-local'
import { runAccount } from '../src/account.ts'

const PASTED = 'zbt_cli_account_pasted_key'
const MOCK_DIR = join(import.meta.dirname, '../../../tools/zerobounds-mock')
let mock: ChildProcess
let base = ''
let root = ''
let home = ''

beforeAll(async () => {
  mock = spawn(process.execPath, [join(MOCK_DIR, 'server.mjs'), '--port', '0', '--key', PASTED], {
    stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ZB_MOCK_LOGIN_INTERVAL: '1' },
  })
  base = await new Promise<string>((resolve) => {
    mock.stdout!.on('data', (data: Buffer) => { const m = /listening on (\S+)/u.exec(String(data)); if (m) resolve(m[1]!) })
  })
  root = base.replace('/api/v1', '')
})
afterAll(() => { mock.kill() })

let stdout: string[] = []
let stderr: string[] = []
beforeEach(async () => {
  await fetch(`${root}/__mock/reset`, { method: 'POST' })
  home = mkdtempSync(join(tmpdir(), 'zb-cli-account-'))
  vi.stubEnv('DSH_HOME', home)
  vi.stubEnv('ZEROBOUNDS_BASE_URL', base)
  vi.stubEnv('ZEROBOUNDS_API_KEY', '')
  stdout = []
  stderr = []
  vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => { stdout.push(String(chunk)); return true })
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => { stderr.push(String(chunk)); return true })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

const issue = async (): Promise<string> =>
  ((await (await fetch(`${root}/__mock/issue-key`, { method: 'POST', body: '{}' })).json()) as { api_key: string }).api_key
const store = async (key: string) => {
  await writeStoredRef(join(home, CREDENTIALS_FILENAME), 'ZEROBOUNDS_API_KEY_ORIGIN', new URL(base).origin)
  await writeStoredRef(join(home, CREDENTIALS_FILENAME), 'ZEROBOUNDS_API_KEY', key)
}

describe('zb login and zb usage show the signed-in account', () => {
  it('zb login (browser) prints "Signed in as <name>." after storing the new key', async () => {
    vi.stubEnv('ZB_BROWSER', join(MOCK_DIR, 'fake-browser.mjs'))
    vi.stubEnv('ZB_FAKE_BROWSER_DECISION', 'approve')
    expect(await runAccount('login', [])).toBe(0)
    const out = stdout.join('')
    expect(out).toMatch(/^Signed in\. Created API key "Harness on /u)
    expect(out).toContain('Signed in as Mock User.\n')
    expect(out + stderr.join('')).not.toMatch(/zbt_signin_/u)
  })

  it('zb login --device names the account by email when it has no name', async () => {
    await fetch(`${root}/__mock/state`, { method: 'POST', body: JSON.stringify({ meName: null }) })
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      const code = /enter ([A-Z]{4}-[A-Z]{4})/u.exec(String(chunk))?.[1]
      if (code !== undefined) void fetch(`${root}/__mock/device`, { method: 'POST', body: JSON.stringify({ user_code: code, decision: 'approve' }) })
      return true
    })
    expect(await runAccount('login', ['--device'])).toBe(0)
    expect(stdout.join('')).toContain('Signed in as mock.user@example.com.\n')
  }, 20_000)

  it('zb login --key (pasted) prints no account line', async () => {
    const { Readable } = await import('node:stream')
    const input = Readable.from([Buffer.from(PASTED)])
    vi.spyOn(process, 'stdin', 'get').mockReturnValue(input as unknown as typeof process.stdin)
    expect(await runAccount('login', ['--key-stdin'])).toBe(0)
    expect(stdout.join('')).not.toContain('Signed in as')
  })

  it('zb usage prints a "Signed in as" header for a signed-in key and includes account in --json', async () => {
    await store(await issue())
    expect(await runAccount('usage', [])).toBe(0)
    expect(stdout.join('')).toMatch(/^Signed in as Mock User\n\n/u)
    stdout = []
    expect(await runAccount('usage', ['--json'])).toBe(0)
    const parsed = JSON.parse(stdout.join('')) as { account: { name: string; email: string } | null; configured: boolean }
    expect(parsed.configured).toBe(true)
    expect(parsed.account).toMatchObject({ name: 'Mock User', email: 'mock.user@example.com' })
  })

  it('zb usage with a pasted key shows no header and account: null', async () => {
    await store(PASTED)
    expect(await runAccount('usage', [])).toBe(0)
    expect(stdout.join('')).not.toContain('Signed in as')
    stdout = []
    expect(await runAccount('usage', ['--json'])).toBe(0)
    expect((JSON.parse(stdout.join('')) as { account: unknown }).account).toBeNull()
  })
})

describe('zb logout revokes the key it removes', () => {
  const revoked = async () => ((await (await fetch(`${root}/__mock/revoked`)).json()) as { byRequest: number }).byRequest

  it('revokes a signed-in key on the server, then removes it', async () => {
    const key = await issue()
    await store(key)
    expect(await runAccount('logout', [])).toBe(0)
    expect(stdout.join('')).toBe('Signed out. The key was revoked and removed from this computer.\n')
    expect(await revoked()).toBe(1)
    expect((await fetch(`${base}/usage`, { headers: { authorization: `Bearer ${key}` } })).status).toBe(401)
  })

  it('removes a pasted key and says it stays active', async () => {
    await store(PASTED)
    expect(await runAccount('logout', [])).toBe(0)
    expect(stdout.join('')).toContain('Removed the key from this computer. Pasted keys stay active until you revoke them on the API keys page.')
    expect(await revoked()).toBe(0)
  })

  it('still removes the key when the server cannot be reached', async () => {
    await store(await issue())
    vi.stubEnv('ZEROBOUNDS_BASE_URL', 'http://127.0.0.1:9/api/v1')
    await writeStoredRef(join(home, CREDENTIALS_FILENAME), 'ZEROBOUNDS_API_KEY_ORIGIN', 'http://127.0.0.1:9')
    expect(await runAccount('logout', [])).toBe(0)
    expect(stdout.join('')).toContain("Signed out on this computer. The key couldn't be revoked; revoke it on the API keys page.")
    stdout = []
    expect(await runAccount('logout', [])).toBe(0)
    expect(stdout.join('')).toBe('No stored Zerobounds API key.\n')
  })
})
