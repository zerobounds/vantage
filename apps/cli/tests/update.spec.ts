import { execFileSync } from 'node:child_process'
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CliUpdateConfig } from '../src/update-config.ts'
import {
  compareVersions, fetchFeed, inRollout, keyId, parseFeed, selectRelease, verifySignedDocument, UpdateVerificationError,
  type Feed, type FetchLike,
} from '../src/update-feed.ts'
import { runUpdate } from '../src/update.ts'
import { updateNotice } from '../src/update-notice.ts'

function keypair(): { key: KeyObject; raw: Buffer } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  return { key: privateKey, raw: Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url') }
}

function signed(payload: Buffer | string, signer: { key: KeyObject; raw: Buffer }): Buffer {
  const body = Buffer.from(payload)
  return Buffer.concat([Buffer.from(`signed-v1\nsig ${keyId(signer.raw)} ${sign(null, body, signer.key).toString('base64')}\n\n`), body])
}

function artifact(version: string, data: Buffer, id = `cli-${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`) {
  const [kind, os, arch] = id.split('-') as [string, string, string]
  return {
    id, kind, os, arch, format: 'tar.gz', name: `vantage-cli-${version}-${os}-${arch}.tar.gz`, size: data.length,
    sha256: createHash('sha256').update(data).digest('hex'), sha512: createHash('sha512').update(data).digest('base64'),
  }
}

interface ReleaseSpec { version: string; rollout?: number; rollback?: boolean; data?: Buffer }

function feedPayload(releases: ReleaseSpec[], extra: Partial<Feed> & { serial?: number } = {}) {
  return JSON.stringify({
    type: 'feed', format: 1, product: 'vantage', channel: 'stable', serial: extra.serial ?? 1, issued_at: '2026-11-28T00:00:00Z',
    pulled: extra.pulled ?? [],
    releases: releases.map(r => ({ version: r.version, rollout: r.rollout ?? 100, rollback: r.rollback ?? false, published_at: '2026-11-28T00:00:00Z',
      notes_url: '', artifacts: [artifact(r.version, r.data ?? Buffer.from(r.version))] })),
  })
}

const ID_IN = 'a'.repeat(32)
const artifactId = `cli-${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`

describe('signed feeds', () => {
  const signer = keypair()

  it('accepts only documents signed by a pinned key', () => {
    const doc = signed('hello\n', signer)
    expect(verifySignedDocument(doc, [signer.raw]).toString()).toBe('hello\n')
    expect(() => verifySignedDocument(doc, [keypair().raw])).toThrow(UpdateVerificationError)
    const tampered = Buffer.from(doc)
    tampered[tampered.length - 2] = (tampered[tampered.length - 2] ?? 0) ^ 1
    expect(() => verifySignedDocument(tampered, [signer.raw])).toThrow(UpdateVerificationError)
    expect(() => verifySignedDocument(Buffer.from('signed-v1\n\nhello'), [signer.raw])).toThrow(UpdateVerificationError)
  })

  it('checks the product and channel the client asked for', () => {
    const payload = Buffer.from(feedPayload([{ version: '1.0.0' }]))
    expect(parseFeed(payload, { product: 'vantage', channel: 'stable' }).releases[0]?.version).toBe('1.0.0')
    expect(() => parseFeed(payload, { product: 'vantage', channel: 'beta' })).toThrow(/not vantage beta/u)
    expect(() => parseFeed(payload, { product: 'other', channel: 'stable' })).toThrow(UpdateVerificationError)
  })

  it('refuses a feed older than one already seen', async () => {
    const doc = signed(feedPayload([{ version: '1.0.0' }], { serial: 4 }), signer)
    const fetch: FetchLike = async () => new Response(new Uint8Array(doc))
    const options = { baseUrl: 'https://u.example/', channel: 'stable' as const, product: 'vantage', keys: [signer.raw], userAgent: 't', fetch }
    expect((await fetchFeed({ ...options, minimumSerial: 4 })).serial).toBe(4)
    await expect(fetchFeed({ ...options, minimumSerial: 5 })).rejects.toThrow(/older/u)
  })
})

describe('release selection', () => {
  it('uses the same rollout buckets as the update service and install scripts', () => {
    const bucket = createHash('sha256').update(`rollout:${ID_IN}:1.1.0`).digest().readUInt32BE(0)
    for (const rollout of [1, 10, 50, 99]) expect(inRollout(ID_IN, '1.1.0', rollout)).toBe(bucket * 100 < rollout * 2 ** 32)
    expect(inRollout(ID_IN, '1.1.0', 0)).toBe(false)
    expect(inRollout(ID_IN, '1.1.0', 100)).toBe(true)
  })

  it('offers the newest release in the rollout, falls back to the previous one, and refuses downgrades', () => {
    const parse = (text: string) => parseFeed(Buffer.from(text), { product: 'vantage', channel: 'stable' })
    const feed = parse(feedPayload([{ version: '1.2.0', rollout: 0 }, { version: '1.1.0' }]))
    expect(selectRelease(feed, { current: '1.0.0', installId: ID_IN, artifactId })?.release.version).toBe('1.1.0')
    expect(selectRelease(parse(feedPayload([{ version: '1.2.0', rollout: 100 }])), { current: '1.0.0', installId: ID_IN, artifactId })?.release.version).toBe('1.2.0')
    expect(selectRelease(feed, { current: '1.1.0', installId: ID_IN, artifactId })).toBeUndefined()
    expect(selectRelease(feed, { current: '1.3.0', installId: ID_IN, artifactId })).toBeUndefined()
    expect(selectRelease(feed, { current: '1.0.0', installId: ID_IN, artifactId: 'cli-plan9-x64' })).toBeUndefined()
    // An older release marked as a rollback is offered only to installs on a pulled version.
    const rollback = parse(feedPayload([{ version: '1.1.0', rollback: true }], { pulled: ['1.2.0'] }))
    expect(selectRelease(rollback, { current: '1.2.0', installId: ID_IN, artifactId })).toMatchObject({ rollback: true, release: { version: '1.1.0' } })
    expect(selectRelease(rollback, { current: '1.3.0', installId: ID_IN, artifactId })).toBeUndefined()
  })

  it('orders versions by SemVer precedence', () => {
    const ordered = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-beta', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1', '1.10.0']
    expect([...ordered].reverse().sort(compareVersions)).toEqual(ordered)
  })
})

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })

function installation(version: string): { root: string; config: CliUpdateConfig; cliRoot: string; signer: ReturnType<typeof keypair> } {
  const root = mkdtempSync(join(tmpdir(), 'zb-update-test-'))
  roots.push(root)
  const cliRoot = join(root, 'data', 'cli')
  const bundle = join(cliRoot, version)
  mkdirSync(join(bundle, 'dsh'), { recursive: true })
  writeFileSync(join(cliRoot, 'install.json'), JSON.stringify({ installer: 'install.sh', channel: 'stable', command: 'zb', format: 1 }))
  symlinkSync(version, join(cliRoot, 'current'))
  const signer = keypair()
  const manifest = { type: 'cli-bundle' as const, format: 1 as const, product: 'vantage', productName: 'Vantage', command: 'zb', version,
    os: process.platform, arch: process.arch, updateUrl: 'https://updates.example/', publicKeys: [signer.raw.toString('base64')] }
  return {
    root, cliRoot, signer,
    config: { productName: 'Vantage', product: 'vantage', command: 'zb', version, updateUrl: 'https://updates.example/', publicKeys: [signer.raw],
      bundle: { root: bundle, manifest }, stateDir: join(root, 'home', 'update'), disableEnv: 'ZB_NO_UPDATE_CHECK' },
  }
}

function bundleTarball(root: string, version: string): Buffer {
  const top = join(root, 'build', `vantage-cli-${version}`)
  mkdirSync(join(top, 'bin'), { recursive: true })
  writeFileSync(join(top, 'bin', 'zb'), `#!/bin/sh\necho ${version}\n`, { mode: 0o755 })
  writeFileSync(join(top, 'release.json'), JSON.stringify({ type: 'cli-bundle', format: 1, product: 'vantage', version }))
  const file = join(root, 'build', 'bundle.tar.gz')
  execFileSync('tar', ['-czf', file, '-C', join(root, 'build'), `vantage-cli-${version}`])
  return readFileSync(file)
}

describe.skipIf(process.platform === 'win32')('zb update', () => {
  function serve(feed: Buffer, files: Record<string, Buffer>): FetchLike {
    return async (url) => {
      if (url.endsWith('/v1/channels/stable/feed')) return new Response(new Uint8Array(feed))
      const name = decodeURIComponent(url.split('/').at(-1) ?? '')
      const body = files[name]
      return body === undefined ? new Response('missing', { status: 404 }) : new Response(new Uint8Array(body))
    }
  }

  it('installs a newer verified release and flips the current link', async () => {
    const t = installation('1.0.0')
    const tarball = bundleTarball(t.root, '1.1.0')
    const out: string[] = []
    const code = await runUpdate([], { fetch: serve(signed(feedPayload([{ version: '1.1.0', data: tarball }]), t.signer), { [artifact('1.1.0', tarball).name]: tarball }), out: (line) => { out.push(line) }, err: (line) => { out.push(line) } }, t.config)
    expect(code, out.join('\n')).toBe(0)
    expect(readlinkSync(join(t.cliRoot, 'current'))).toBe('1.1.0')
    expect(execFileSync(join(t.cliRoot, 'current', 'bin', 'zb')).toString().trim()).toBe('1.1.0')
    expect(out.at(-1)).toBe('Updated zb 1.0.0 -> 1.1.0.')
    expect(existsSync(join(t.cliRoot, '1.0.0')), 'the previous version stays for a manual rollback').toBe(true)
  })

  it('refuses a download that does not match the signed checksum', async () => {
    const t = installation('1.0.0')
    const tarball = bundleTarball(t.root, '1.1.0')
    const evil = Buffer.from(tarball)
    evil[evil.length - 1] = (evil[evil.length - 1] ?? 0) ^ 1
    const err: string[] = []
    const code = await runUpdate([], { fetch: serve(signed(feedPayload([{ version: '1.1.0', data: tarball }]), t.signer), { [artifact('1.1.0', tarball).name]: evil }), out: () => {}, err: (line) => { err.push(line) } }, t.config)
    expect(code).toBe(1)
    expect(err.join('\n')).toMatch(/refusing the update: .*SHA-256/u)
    expect(readlinkSync(join(t.cliRoot, 'current'))).toBe('1.0.0')
  })

  it('refuses a feed signed by another key', async () => {
    const t = installation('1.0.0')
    const tarball = bundleTarball(t.root, '1.1.0')
    const err: string[] = []
    const code = await runUpdate(['--check'], { fetch: serve(signed(feedPayload([{ version: '1.1.0', data: tarball }]), keypair()), {}), out: () => {}, err: (line) => { err.push(line) } }, t.config)
    expect(code).toBe(1)
    expect(err.join('\n')).toMatch(/refusing the update: update: the feed is not signed by a pinned key/u)
  })
})

describe('update notice', () => {
  function notice(t: ReturnType<typeof installation>, overrides: { env?: NodeJS.ProcessEnv; isTTY?: boolean; now?: number } = {}) {
    const lines: string[] = []
    const startCheck = vi.fn()
    updateNotice(t.config, { env: overrides.env ?? {}, isTTY: overrides.isTTY ?? true, now: overrides.now ?? 1_000_000_000_000,
      write: (line) => { lines.push(line) }, startCheck })
    return { lines, startCheck }
  }

  it('starts at most one background check a day and prints the cached result at most once a day', () => {
    const t = installation('1.0.0')
    const day = 24 * 3_600_000
    const first = notice(t)
    expect(first.startCheck).toHaveBeenCalledTimes(1)
    expect(first.lines).toEqual([])
    expect(notice(t).startCheck).not.toHaveBeenCalled()
    mkdirSync(t.config.stateDir, { recursive: true })
    const state = JSON.parse(readFileSync(join(t.config.stateDir, 'check.json'), 'utf8')) as Record<string, unknown>
    writeFileSync(join(t.config.stateDir, 'check.json'), JSON.stringify({ ...state, latest: '1.1.0' }))
    expect(notice(t).lines).toEqual(['Vantage 1.1.0 is available (you have 1.0.0). Run "zb update" to install it.'])
    expect(notice(t, { now: 1_000_000_000_000 + day - 1 }).lines).toEqual([])
    const later = notice(t, { now: 1_000_000_000_000 + day })
    expect(later.lines).toHaveLength(1)
    expect(later.startCheck).toHaveBeenCalledTimes(1)
  })

  it('stays quiet when turned off, off a terminal, in CI, or with a damaged cache', () => {
    const t = installation('1.0.0')
    mkdirSync(t.config.stateDir, { recursive: true })
    writeFileSync(join(t.config.stateDir, 'check.json'), JSON.stringify({ latest: '9.9.9', lastCheck: 0 }))
    for (const overrides of [{ env: { ZB_NO_UPDATE_CHECK: '1' } }, { isTTY: false }, { env: { CI: 'true' } }, { env: { NO_UPDATE_NOTIFIER: '1' } }]) {
      const result = notice(t, overrides)
      expect(result.lines).toEqual([])
      expect(result.startCheck).not.toHaveBeenCalled()
    }
    writeFileSync(join(t.config.stateDir, 'check.json'), '{not json')
    expect(() => notice(t)).not.toThrow()
    expect(notice({ ...t, config: { ...t.config, updateUrl: undefined } }).startCheck).not.toHaveBeenCalled()
  })
})
