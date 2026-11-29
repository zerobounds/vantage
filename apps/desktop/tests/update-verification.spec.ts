import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { UpdateInfo } from 'electron-updater'
import { keyId, keySetOf, type UpdateFloor } from '@zerobounds/zb/update-feed'
import { resolveDesktopUpdateSource } from '../src/update-feed.ts'
import { createDesktopUpdateVerifier, feedChannelOf, type DesktopUpdateTarget } from '../src/update-verification.ts'

function keypair(): { key: KeyObject; raw: Buffer; b64: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url')
  return { key: privateKey, raw, b64: raw.toString('base64') }
}
const RELEASE = keypair()
const TIMESTAMP = keypair()
const KEYS = keySetOf({ release: [RELEASE.b64], timestamp: [TIMESTAMP.b64] })
const KEY = RELEASE.b64
const NOW = Date.parse('2026-12-01T00:00:00Z')
const FILE = Buffer.from('new AppImage bytes')
const NAME = 'vantage-desktop-1.1.0-linux-x86_64.AppImage'

function signed(payload: Buffer, signer: ReturnType<typeof keypair>): Buffer {
  return Buffer.concat([Buffer.from(`signed-v1\nsig ${keyId(signer.raw)} ${sign(null, payload, signer.key).toString('base64')}\n\n`), payload])
}

interface Doc {
  serial?: number
  channel?: string
  pulled?: string[]
  expires?: string
  tsExpires?: string
  releaseKey?: ReturnType<typeof keypair>
}

/** The served feed: a format-2 snapshot inside the timestamp envelope. */
function document(releases: object[], options: Doc = {}): Buffer {
  const serial = options.serial ?? 3
  const channel = options.channel ?? 'beta'
  const payload = Buffer.from(`${JSON.stringify({ channel, expires: options.expires ?? '2027-02-26T00:00:00Z', format: 2, issued_at: '2026-11-28T00:00:00Z',
    product: 'vantage', pulled: options.pulled ?? [], releases, serial, type: 'feed' })}\n`)
  const header = `type timestamp\nformat 1\nproduct vantage\nchannel ${channel}\ndocument feed\nsnapshot ${serial}\nkeys 0\nissued 2026-11-28T00:00:00Z\n`
    + `expires ${options.tsExpires ?? '2026-12-12T00:00:00Z'}\n\n`
  return signed(Buffer.concat([Buffer.from(header), signed(payload, options.releaseKey ?? RELEASE)]), TIMESTAMP)
}

function desktop(version: string, os = 'linux', arch = 'x64', data = FILE) {
  const name = os === 'darwin' ? `vantage-desktop-${version}-mac-${arch}.zip` : NAME.replace('1.1.0', version)
  return { id: `desktop-${os}-${arch}`, kind: 'desktop', os, arch, format: os === 'darwin' ? 'zip' : 'AppImage', name, size: data.length,
    sha256: createHash('sha256').update(data).digest('hex'), sha512: createHash('sha512').update(data).digest('base64'), ...(os === 'linux' ? { blockmap_size: 4 } : {}) }
}

function release(version: string, rollback = false, artifacts = [desktop(version)]) {
  return { version, rollout: 100, rollback, published_at: '2026-11-28T00:00:00Z', notes_url: '', artifacts }
}

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

interface VerifierOptions { stateDirectory?: string; platform?: NodeJS.Platform; arch?: string; floor?: UpdateFloor }
function verifier(feed: Buffer, requests: string[] = [], options: VerifierOptions = {}) {
  const stateDirectory = options.stateDirectory ?? mkdtempSync(join(tmpdir(), 'zb-desktop-verify-'))
  dirs.push(stateDirectory)
  const agents: string[] = []
  return {
    stateDirectory, agents,
    gate: createDesktopUpdateVerifier({
      baseUrl: 'https://updates.example/', keys: KEYS, product: 'vantage', stateDirectory, platform: options.platform ?? 'linux', arch: options.arch ?? 'x64',
      now: () => NOW, ...(options.floor ? { floor: options.floor } : {}),
      fetch: async (url, init) => { requests.push(url); agents.push(init.headers['User-Agent'] ?? ''); return new Response(new Uint8Array(feed)) },
    }),
  }
}

const SEALED = { zbDesktopUpdateFeedUrl: 'https://updates.example', zbDesktopUpdatePublicKeys: [KEY], zbUpdateTimestampKeys: [TIMESTAMP.b64] }

describe('desktop update source', () => {
  it('uses only the sealed feed and keys in packaged builds', () => {
    const env = { ZB_DESKTOP_UPDATE_URL: 'https://evil.example/', ZB_UPDATE_PUBLIC_KEYS: KEY, ZB_UPDATE_TIMESTAMP_KEYS: TIMESTAMP.b64 }
    expect(resolveDesktopUpdateSource({}, env, true)).toBeUndefined()
    expect(resolveDesktopUpdateSource(SEALED, env, true)).toMatchObject({ url: 'https://updates.example/', publicKeys: [KEY], keys: { serial: 0, threshold: 1 } })
    expect(resolveDesktopUpdateSource({ ...SEALED, zbUpdateFloor: { serial: 7, created_at: '2026-11-01T00:00:00Z' } }, env, true)?.floor)
      .toEqual({ serial: 7, created_at: '2026-11-01T00:00:00Z' })
    expect(() => resolveDesktopUpdateSource({ zbDesktopUpdateFeedUrl: 'https://updates.example' }, env, true)).toThrow(/without pinned public keys/u)
    expect(() => resolveDesktopUpdateSource({ ...SEALED, zbUpdateTimestampKeys: [] }, env, true)).toThrow(/timestamp keys/u)
    expect(() => resolveDesktopUpdateSource({ ...SEALED, zbUpdateTimestampKeys: [KEY] }, env, true)).toThrow(/both/u)
    expect(() => resolveDesktopUpdateSource({ ...SEALED, zbDesktopUpdatePublicKeys: ['AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='] }, env, true)).toThrow(/small order/u)
    expect(() => resolveDesktopUpdateSource({ ...SEALED, zbUpdateFloor: { serial: -1 } }, env, true)).toThrow(/floor/u)
    expect(() => resolveDesktopUpdateSource({ ...SEALED, zbDesktopUpdateFeedUrl: 'http://127.0.0.1:8443/' }, {}, true)).toThrow(/HTTPS/u)
  })

  it('reads the environment only in development builds, where loopback HTTP is allowed', () => {
    expect(resolveDesktopUpdateSource({}, { ZB_DESKTOP_UPDATE_URL: 'http://127.0.0.1:9/', ZB_UPDATE_PUBLIC_KEYS: KEY, ZB_UPDATE_TIMESTAMP_KEYS: TIMESTAMP.b64 }, false))
      .toMatchObject({ url: 'http://127.0.0.1:9/', publicKeys: [KEY] })
    expect(() => resolveDesktopUpdateSource({}, { ZB_DESKTOP_UPDATE_URL: 'http://updates.example/', ZB_UPDATE_PUBLIC_KEYS: KEY }, false)).toThrow(/HTTPS/u)
    expect(() => resolveDesktopUpdateSource({}, { ZB_DESKTOP_UPDATE_URL: 'https://updates.example/' }, false)).toThrow(/public keys/u)
    expect(() => resolveDesktopUpdateSource({}, { ZB_DESKTOP_UPDATE_URL: 'https://updates.example/', ZB_UPDATE_PUBLIC_KEYS: KEY }, false)).toThrow(/timestamp keys/u)
    expect(resolveDesktopUpdateSource({}, {}, false)).toBeUndefined()
  })
})

describe('desktop signature gate', () => {
  it('selects the signed target and pins electron-updater to it', async () => {
    const requests: string[] = []
    const { gate, agents } = verifier(document([release('1.1.0')]), requests)
    const target = await gate.select('1.0.0', 'nightly')
    expect(requests).toEqual(['https://updates.example/v1/channels/beta/feed'])
    expect(agents).toEqual(['vantage-desktop/1.0.0'])
    expect(target).toMatchObject({ version: '1.1.0', feedChannel: 'beta', rollback: false, feedUrl: 'https://updates.example/desktop/v/1.1.0/' })
    expect(feedChannelOf('stable')).toBe('stable')
    const info = { version: '1.1.0', files: [{ url: `https://updates.example/download/1.1.0/${NAME}`, sha512: release('1.1.0').artifacts[0]!.sha512, size: FILE.length, blockMapSize: 4 }] }
    expect(() => { gate.checkInfo(info as UpdateInfo, target!) }).not.toThrow()
    expect(() => { gate.checkInfo({ ...info, version: '1.2.0' } as UpdateInfo, target!) }).toThrow(/signed feed/u)
    expect(() => { gate.checkInfo({ ...info, files: [{ ...info.files[0]!, sha512: 'A'.repeat(86) + '==' }] } as UpdateInfo, target!) }).toThrow(/does not match/u)
    const withFile = (file: object) => ({ ...info, files: [{ ...info.files[0]!, ...file }] }) as UpdateInfo
    expect(() => { gate.checkInfo(withFile({ blockMapSize: 5 }), target!) }).toThrow(/does not match/u)
    expect(() => { gate.checkInfo(withFile({ size: FILE.length + 1 }), target!) }).toThrow(/does not match/u)
    expect(() => { gate.checkInfo({ ...info, files: [] } as unknown as UpdateInfo, target!) }).toThrow(/files the signed feed does not/u)
  })

  it('refuses yml file URLs outside the service download path of the signed version', async () => {
    const { gate } = verifier(document([release('1.1.0')]))
    const target = (await gate.select('1.0.0', 'nightly'))!
    const file = { sha512: release('1.1.0').artifacts[0]!.sha512, size: FILE.length, blockMapSize: 4 }
    for (const url of [`https://evil.example/download/1.1.0/${NAME}`, `https://evil.example/anything/${NAME}`, `https://updates.example/download/1.0.0/${NAME}`,
      `https://updates.example/download/1.1.0/${NAME}?x=1`, `https://updates.example/other/1.1.0/${NAME}`, `http://updates.example/download/1.1.0/${NAME}`]) {
      expect(() => { gate.checkInfo({ version: '1.1.0', files: [{ ...file, url }] } as unknown as UpdateInfo, target) }, url).toThrow(/outside the update service/u)
    }
    // A second Linux file is refused even when it is well formed.
    expect(() => {
      gate.checkInfo({ version: '1.1.0', files: [{ ...file, url: `https://updates.example/download/1.1.0/${NAME}` },
        { ...file, url: 'https://updates.example/download/1.1.0/vantage-desktop-1.1.0-linux-arm64.AppImage' }] } as unknown as UpdateInfo, target)
    }).toThrow(/files the signed feed does not/u)
  })

  // Audit PoC mac.mts: macOS metadata lists both architectures.
  it('accepts two-architecture macOS metadata only when the other file is a signed file of the same release', async () => {
    const arm = desktop('1.2.0', 'darwin', 'arm64', Buffer.from('arm build'))
    const x64 = desktop('1.2.0', 'darwin', 'x64', Buffer.from('x64 build'))
    const yml = (entries: { name: string; sha512: string; size: number }[]) => ({ version: '1.2.0', files: entries.map(a => ({
      url: `https://updates.example/download/1.2.0/${a.name}`, sha512: a.sha512, size: a.size })) }) as unknown as UpdateInfo
    const both = verifier(document([release('1.2.0', false, [arm, x64])]), [], { platform: 'darwin', arch: 'arm64' })
    const target = (await both.gate.select('1.0.0', 'nightly')) as DesktopUpdateTarget
    expect(target.selection.artifact.name).toBe(arm.name)
    expect(() => { both.gate.checkInfo(yml([arm, x64]), target) }).not.toThrow()
    expect(() => { both.gate.checkInfo(yml([arm, { ...x64, sha512: arm.sha512 }]), target) }).toThrow(/files the signed feed does not/u)
    expect(() => { both.gate.checkInfo(yml([x64]), target) }).toThrow(/files the signed feed does not/u)
    // Only arm64 was signed: an unsigned x64 entry is refused.
    const one = verifier(document([release('1.2.0', false, [arm])]), [], { platform: 'darwin', arch: 'arm64' })
    const oneTarget = (await one.gate.select('1.0.0', 'nightly'))!
    expect(() => { one.gate.checkInfo(yml([arm]), oneTarget) }).not.toThrow()
    expect(() => { one.gate.checkInfo(yml([arm, x64]), oneTarget) }).toThrow(/files the signed feed does not/u)
  })

  it('checks the downloaded file against the signed hashes', async () => {
    const { gate, stateDirectory } = verifier(document([release('1.1.0')]))
    const target = (await gate.select('1.0.0', 'nightly'))!
    const good = join(stateDirectory, 'good.AppImage')
    const bad = join(stateDirectory, 'bad.AppImage')
    writeFileSync(good, FILE)
    writeFileSync(bad, Buffer.from('new AppImage byteZ'))
    await expect(gate.checkFile(good, target)).resolves.toBeUndefined()
    await expect(gate.checkFile(bad, target)).rejects.toThrow(/does not match the signed feed/u)
  })

  it('refuses unsigned feeds, expired feeds, replays of older feeds on any channel, and downgrades that are not signed rollbacks', async () => {
    await expect(verifier(document([release('1.1.0')], { releaseKey: keypair() })).gate.select('1.0.0', 'nightly')).rejects.toThrow(/not signed by a pinned key/u)
    await expect(verifier(document([release('1.1.0')], { tsExpires: '2026-11-30T00:00:00Z' })).gate.select('1.0.0', 'nightly')).rejects.toThrow(/expired/u)
    await expect(verifier(document([release('1.1.0')], { expires: '2026-11-30T00:00:00Z' })).gate.select('1.0.0', 'nightly')).rejects.toThrow(/expired/u)

    const { gate, stateDirectory } = verifier(document([release('1.1.0')], { serial: 7 }))
    await gate.select('1.0.0', 'nightly')
    await expect(verifier(document([release('1.1.0')], { serial: 6 }), [], { stateDirectory }).gate.select('1.0.0', 'nightly')).rejects.toThrow(/older/u)
    // The floor is global: stable at serial 6 is refused after beta 7 was seen.
    await expect(verifier(document([release('1.1.0')], { serial: 6, channel: 'stable' }), [], { stateDirectory }).gate.select('1.0.0', 'stable'))
      .rejects.toThrow(/older/u)
    // The build floor protects a fresh install.
    await expect(verifier(document([release('1.1.0')], { serial: 2 }), [], { floor: { serial: 3, created_at: '2026-11-01T00:00:00Z' } }).gate.select('1.0.0', 'nightly'))
      .rejects.toThrow(/older/u)

    expect(await verifier(document([release('1.0.0')])).gate.select('1.1.0', 'nightly')).toBeUndefined()
    expect(await verifier(document([release('1.0.0', true)], { pulled: ['1.1.0'] })).gate.select('1.1.0', 'nightly'))
      .toMatchObject({ version: '1.0.0', rollback: true })
    // A forced rollback by replaying an old pull is refused once a newer feed was seen.
    const seen = verifier(document([release('1.1.0')], { serial: 9 }))
    await seen.gate.select('1.1.0', 'nightly')
    await expect(verifier(document([release('1.0.0', true)], { serial: 8, pulled: ['1.1.0'] }), [], { stateDirectory: seen.stateDirectory }).gate.select('1.1.0', 'nightly'))
      .rejects.toThrow(/older/u)
  })
})
