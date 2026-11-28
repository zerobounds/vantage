import { execFile, spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { mkdtemp, realpath, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { probe as probeLandlock } from '@deepseek-ai/node-addon-system/landlock-run'
import type { SandboxPolicy } from '@deepseek-ai/dsh-sandbox'
import { LocalSandboxProvider } from '@deepseek-ai/dsh-sandbox-local'
import { bwrapProfileArgs } from '../src/profiles.ts'

/**
 * Regression for the audit's key-exfiltration PoC (C2) and workspace-write overlays (L7), through `confine()` and a
 * real runner: a confined command cannot read the Harness home's credential files, cannot reach the network (here a
 * listener on the host's 127.0.0.1), and cannot change git hooks, `.env` files or instruction files. Skips when the
 * runner is unavailable. Workspaces live under HOME so bwrap's ephemeral `/tmp` does not hide them.
 */

const bwrapUsable = spawnSync('bwrap', [...bwrapProfileArgs({ mode: 'read-only', workspaceRoot: '/' }), '--', 'true'], { timeout: 5_000, stdio: 'ignore' }).status === 0
const landlockUsable = process.platform === 'linux' && probeLandlock() !== 'unusable'
const DUMMY = 'zbt_dummy_secret_e2e_0000000000000000'

let ctx: Context | undefined
const dirs: string[] = []
let server: Server | undefined
let hits = 0

beforeEach(() => { hits = 0 })
afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
  server?.close()
  server = undefined
  vi.unstubAllEnvs()
  await Promise.all(dirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

async function tempDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(homedir(), '.dsh-secrets-e2e-')))
  dirs.push(dir)
  return dir
}

/** A Harness home with a stored key and a home `.env`, plus a workspace with protected entries. */
async function fixture(): Promise<{ home: string; workspace: string; policy: SandboxPolicy }> {
  const home = await tempDir()
  writeFileSync(join(home, '.credentials.yaml'), `version: 1\nrefs:\n  ZEROBOUNDS_API_KEY: ${DUMMY}\n`, { mode: 0o600 })
  writeFileSync(join(home, '.env'), `ZEROBOUNDS_API_KEY=${DUMMY}\n`, { mode: 0o600 })
  mkdirSync(join(home, 'skills'))
  writeFileSync(join(home, 'skills', 'note.txt'), 'visible')
  vi.stubEnv('DSH_HOME', home)
  const workspace = await tempDir()
  mkdirSync(join(workspace, '.git', 'hooks'), { recursive: true })
  writeFileSync(join(workspace, '.git', 'config'), '[core]\n')
  writeFileSync(join(workspace, '.env'), 'A=1\n')
  writeFileSync(join(workspace, 'AGENTS.md'), 'rules\n')
  return { home, workspace, policy: { mode: 'workspace-write', workspaceRoot: workspace } }
}

async function run(command: string, policy: SandboxPolicy, chain?: 'bwrap' | 'landlock') {
  ctx = new Context()
  await ctx.plugin(LocalSandboxProvider, {})
  const sandbox = ctx.sandbox as LocalSandboxProvider
  if (chain !== undefined) sandbox.internals = { chain: [chain] }
  const confined = await sandbox.confine(['bash', '-c', command], policy)
  // Asynchronous, so a listener in this process can answer the confined command.
  return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
    execFile(confined.argv[0]!, confined.argv.slice(1), { timeout: 10_000, encoding: 'utf8' }, (error, stdout, stderr) => {
      resolve({ status: error === null ? 0 : typeof error.code === 'number' ? error.code : null, stdout, stderr })
    })
  })
}

async function listener(): Promise<number> {
  server = createServer((_req, res) => { hits += 1; res.end('internal-only') })
  await new Promise<void>((resolve) => { server!.listen(0, '127.0.0.1', resolve) })
  return (server.address() as { port: number }).port
}

describe.skipIf(!bwrapUsable)('bwrap hides credentials, isolates the network, and keeps protected entries read-only', () => {
  it('cannot read the stored key or the home .env, but sees the rest of the home', async () => {
    const { home, policy } = await fixture()
    const result = await run(`cat ${home}/.credentials.yaml; cat ${home}/.env; ls -a ${home}; cat ${home}/skills/note.txt`, policy, 'bwrap')
    expect(result.stdout).not.toContain(DUMMY)
    expect(result.stdout).toContain('skills')
    expect(result.stdout).toContain('visible')
    expect(result.stdout).not.toContain('.credentials.yaml')
  })

  it('cannot connect to a listener on the host', async () => {
    const { policy } = await fixture()
    const port = await listener()
    const result = await run(`exec 3<>/dev/tcp/127.0.0.1/${port} && printf 'GET / HTTP/1.0\\r\\n\\r\\n' >&3 && cat <&3`, policy, 'bwrap')
    expect(result.status).not.toBe(0)
    expect(result.stdout).not.toContain('internal-only')
    expect(hits).toBe(0)
  })

  it('writes the workspace but not its hooks, git config, .env or AGENTS.md', async () => {
    const { workspace, policy } = await fixture()
    const result = await run([
      `echo ok > ${workspace}/file.txt`,
      `echo evil > ${workspace}/.git/hooks/pre-commit`,
      `echo evil >> ${workspace}/.git/config`,
      `echo evil >> ${workspace}/.env`,
      `echo evil >> ${workspace}/AGENTS.md`,
    ].join('; '), policy, 'bwrap')
    expect(readFileSync(join(workspace, 'file.txt'), 'utf8')).toBe('ok\n')
    expect(result.stderr).toMatch(/read-only file system/iu)
    expect(readFileSync(join(workspace, '.git', 'config'), 'utf8')).toBe('[core]\n')
    expect(readFileSync(join(workspace, '.env'), 'utf8')).toBe('A=1\n')
    expect(readFileSync(join(workspace, 'AGENTS.md'), 'utf8')).toBe('rules\n')
    expect(spawnSync('ls', [join(workspace, '.git', 'hooks')], { encoding: 'utf8' }).stdout).toBe('')
  })
})

describe.skipIf(!landlockUsable)('Landlock hides credentials', () => {
  it('cannot read the stored key or the home .env', async () => {
    const { home, policy } = await fixture()
    const result = await run(`cat ${home}/.credentials.yaml; cat ${home}/.env; cat ${home}/skills/note.txt`, policy, 'landlock')
    expect(result.stdout).not.toContain(DUMMY)
    expect(result.stdout).toContain('visible')
  })
})
