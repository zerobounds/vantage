import { generateKeyPairSync } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { verifyDocument } from './release-config.mjs'
import { checkBuildEnvironment, checkSignedRelease, describeArtifact, manifestPayload, scrubBuildEnvironment, signRelease } from './release-steps.mjs'
import { isWeakPublicKey, parseKeyList } from './update-keys.mjs'

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function temporary(): string {
  const dir = mkdtempSync(join(tmpdir(), 'zb-release-steps-'))
  dirs.push(dir)
  return dir
}

/** A throwaway signing key in a temporary directory. */
function key(dir: string): { path: string; b64: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const path = join(dir, 'release-signing.key')
  writeFileSync(path, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 })
  return { path, b64: Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url').toString('base64') }
}

async function built(sealedKeys: string[]): Promise<string> {
  const out = temporary()
  writeFileSync(join(out, 'vantage-cli-1.0.0-linux-x64.tar.gz'), 'cli bytes')
  writeFileSync(join(out, 'vantage-icon-1.0.0.png'), 'icon bytes')
  const artifacts = [
    await describeArtifact(join(out, 'vantage-cli-1.0.0-linux-x64.tar.gz'), { id: 'cli-linux-x64', kind: 'cli', os: 'linux', arch: 'x64', format: 'tar.gz', name: 'vantage-cli-1.0.0-linux-x64.tar.gz' }),
    await describeArtifact(join(out, 'vantage-icon-1.0.0.png'), { id: 'icon-linux-x64', kind: 'icon', os: 'linux', arch: 'x64', format: 'png', name: 'vantage-icon-1.0.0.png' }),
  ]
  const manifest = { type: 'release-manifest', format: 1, product: 'vantage', version: '1.0.0', tag: 'v1.0.0', commit: '0'.repeat(40), dirty: false, allow_dirty: false,
    sealed: { update_url: 'https://u.example/', public_keys: sealedKeys, timestamp_keys: [] }, artifacts }
  writeFileSync(join(out, 'release-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  writeFileSync(join(out, 'SHA256SUMS'), artifacts.map(a => `${a.sha256}  ${a.name}\n`).join(''))
  return out
}

describe('release build', () => {
  it('refuses to build while the signing key is readable, with --key, or as a test build', () => {
    const k = key(temporary())
    expect(() => { checkBuildEnvironment({ UPDATER_SIGNING_KEY: k.path }, {}) }).toThrow(/readable while building/u)
    expect(() => { checkBuildEnvironment({ RELEASE_SIGNING_KEY: k.path }, {}) }).toThrow(/readable while building/u)
    expect(() => { checkBuildEnvironment({}, { key: k.path }) }).toThrow(/never pass --key/u)
    expect(() => { checkBuildEnvironment({ ZB_DESKTOP_TEST_ALLOW_REMOTE_DEBUGGING: '1' }, {}) }).toThrow(/test builds only/u)
    expect(() => { checkBuildEnvironment({ UPDATER_SIGNING_KEY: join(temporary(), 'unmounted.key') }, {}) }).not.toThrow()
    expect(scrubBuildEnvironment({ UPDATER_SIGNING_KEY: 'x', release_signing_key: 'y', UPDATER_ADMIN_TOKEN: 'z', PATH: '/usr/bin', ZB_UPDATE_PUBLIC_KEYS: 'k' }))
      .toEqual({ PATH: '/usr/bin', ZB_UPDATE_PUBLIC_KEYS: 'k' })
  })

  it('refuses weak or repeated pinned keys', () => {
    expect(isWeakPublicKey(Buffer.from('AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'base64'))).toBe(true)
    expect(() => parseKeyList('AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', 'K')).toThrow(/small order/u)
    const k = key(temporary()).b64
    expect(parseKeyList(`${k}, `, 'K')).toEqual([k])
    expect(() => parseKeyList([k, k], 'K')).toThrow(/twice/u)
  })
})

describe('release sign and upload', () => {
  it('signs only after re-hashing every built file, with a key the builds pin', async () => {
    const dir = temporary()
    const k = key(dir)
    const out = await built([k.b64])
    await signRelease(out, k.path, [])
    const manifest = JSON.parse(readFileSync(join(out, 'release-manifest.json'), 'utf8')) as object
    expect(verifyDocument(readFileSync(join(out, 'release-manifest.signed')), [k.b64]).equals(manifestPayload(manifest))).toBe(true)
    await expect(checkSignedRelease(out, [])).resolves.toMatchObject({ version: '1.0.0' })
    // A file swapped after the build is refused by sign and by upload.
    writeFileSync(join(out, 'vantage-cli-1.0.0-linux-x64.tar.gz'), 'cli byteZ')
    await expect(signRelease(out, k.path, [])).rejects.toThrow(/changed since it was built/u)
    await expect(checkSignedRelease(out, [])).rejects.toThrow(/changed since it was built/u)
  })

  it('refuses a key the builds do not pin, a world-readable key, a stale SHA256SUMS, and an edited manifest', async () => {
    const dir = temporary()
    const pinned = key(dir)
    const other = key(temporary())
    const out = await built([pinned.b64])
    await expect(signRelease(out, other.path, [])).rejects.toThrow(/not among the release keys sealed/u)
    chmodSync(pinned.path, 0o644)
    await expect(signRelease(out, pinned.path, [])).rejects.toThrow(/readable by other users/u)
    chmodSync(pinned.path, 0o600)
    writeFileSync(join(out, 'SHA256SUMS'), `${'0'.repeat(64)}  vantage-cli-1.0.0-linux-x64.tar.gz\n`)
    await expect(signRelease(out, pinned.path, [])).rejects.toThrow(/SHA256SUMS/u)
    const fresh = await built([pinned.b64])
    await signRelease(fresh, pinned.path, [])
    const manifest = JSON.parse(readFileSync(join(fresh, 'release-manifest.json'), 'utf8')) as Record<string, unknown>
    writeFileSync(join(fresh, 'release-manifest.json'), JSON.stringify({ ...manifest, tag: 'v9.9.9' }))
    await expect(checkSignedRelease(fresh, [])).rejects.toThrow(/does not match/u)
  })
})
