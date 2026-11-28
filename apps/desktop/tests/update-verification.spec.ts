import { createHash, generateKeyPairSync, sign } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { UpdateInfo } from 'electron-updater'
import { keyId } from '@zerobounds/zb/update-feed'
import { resolveDesktopUpdateSource } from '../src/update-feed.ts'
import { createDesktopUpdateVerifier, feedChannelOf } from '../src/update-verification.ts'

const { privateKey, publicKey } = generateKeyPairSync('ed25519')
const RAW = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url')
const KEY = RAW.toString('base64')
const FILE = Buffer.from('new AppImage bytes')
const NAME = 'vantage-desktop-1.1.0-linux-x86_64.AppImage'

function document(releases: object[], serial = 3, channel = 'beta', pulled: string[] = []): Buffer {
  const payload = Buffer.from(JSON.stringify({ type: 'feed', format: 1, product: 'vantage', channel, serial, issued_at: '2026-11-28T00:00:00Z', pulled, releases }))
  return Buffer.concat([Buffer.from(`signed-v1\nsig ${keyId(RAW)} ${sign(null, payload, privateKey).toString('base64')}\n\n`), payload])
}

function release(version: string, rollback = false) {
  return { version, rollout: 100, rollback, published_at: '2026-11-28T00:00:00Z', notes_url: '', artifacts: [{
    id: 'desktop-linux-x64', kind: 'desktop', os: 'linux', arch: 'x64', format: 'AppImage', name: NAME.replace('1.1.0', version), size: FILE.length,
    sha256: createHash('sha256').update(FILE).digest('hex'), sha512: createHash('sha512').update(FILE).digest('base64'), blockmap_size: 4,
  }] }
}

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function verifier(feed: Buffer, requests: string[] = []) {
  const stateDirectory = mkdtempSync(join(tmpdir(), 'zb-desktop-verify-'))
  dirs.push(stateDirectory)
  return {
    stateDirectory,
    gate: createDesktopUpdateVerifier({
      baseUrl: 'https://updates.example/', publicKeys: [KEY], product: 'vantage', stateDirectory, platform: 'linux', arch: 'x64',
      fetch: async (url) => { requests.push(url); return new Response(new Uint8Array(feed)) },
    }),
  }
}

describe('desktop update source', () => {
  it('uses only the sealed feed and keys in packaged builds', () => {
    const env = { ZB_DESKTOP_UPDATE_URL: 'https://evil.example/', ZB_UPDATE_PUBLIC_KEYS: KEY }
    expect(resolveDesktopUpdateSource({}, env, true)).toBeUndefined()
    expect(resolveDesktopUpdateSource({ zbDesktopUpdateFeedUrl: 'https://updates.example', zbDesktopUpdatePublicKeys: [KEY] }, env, true))
      .toEqual({ url: 'https://updates.example/', publicKeys: [KEY] })
    expect(() => resolveDesktopUpdateSource({ zbDesktopUpdateFeedUrl: 'https://updates.example' }, env, true)).toThrow(/without pinned public keys/u)
    expect(() => resolveDesktopUpdateSource({ zbDesktopUpdateFeedUrl: 'http://127.0.0.1:8443/', zbDesktopUpdatePublicKeys: [KEY] }, {}, true)).toThrow(/HTTPS/u)
  })

  it('reads the environment only in development builds, where loopback HTTP is allowed', () => {
    expect(resolveDesktopUpdateSource({}, { ZB_DESKTOP_UPDATE_URL: 'http://127.0.0.1:9/', ZB_UPDATE_PUBLIC_KEYS: KEY }, false))
      .toEqual({ url: 'http://127.0.0.1:9/', publicKeys: [KEY] })
    expect(() => resolveDesktopUpdateSource({}, { ZB_DESKTOP_UPDATE_URL: 'http://updates.example/', ZB_UPDATE_PUBLIC_KEYS: KEY }, false)).toThrow(/HTTPS/u)
    expect(() => resolveDesktopUpdateSource({}, { ZB_DESKTOP_UPDATE_URL: 'https://updates.example/' }, false)).toThrow(/public keys/u)
    expect(resolveDesktopUpdateSource({}, {}, false)).toBeUndefined()
  })
})

describe('desktop signature gate', () => {
  it('selects the signed target and pins electron-updater to it', async () => {
    const requests: string[] = []
    const { gate } = verifier(document([release('1.1.0')]), requests)
    const target = await gate.select('1.0.0', 'nightly')
    expect(requests).toEqual(['https://updates.example/v1/channels/beta/feed'])
    expect(target).toMatchObject({ version: '1.1.0', feedChannel: 'beta', rollback: false, feedUrl: 'https://updates.example/desktop/v/1.1.0/' })
    expect(feedChannelOf('stable')).toBe('stable')
    const info = { version: '1.1.0', files: [{ url: `https://updates.example/download/1.1.0/${NAME}`, sha512: release('1.1.0').artifacts[0]!.sha512, size: FILE.length, blockMapSize: 4 }] }
    expect(() => { gate.checkInfo(info as UpdateInfo, target!) }).not.toThrow()
    expect(() => { gate.checkInfo({ ...info, version: '1.2.0' } as UpdateInfo, target!) }).toThrow(/signed feed/u)
    expect(() => { gate.checkInfo({ ...info, files: [{ ...info.files[0]!, sha512: 'A'.repeat(86) + '==' }] } as UpdateInfo, target!) }).toThrow(/does not match/u)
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

  it('refuses unsigned feeds, replays of older feeds, and downgrades that are not signed rollbacks', async () => {
    const forged = Buffer.from(document([release('1.1.0')]).toString().replace(/sig \S+ \S+/u, `sig ${keyId(RAW)} ${'A'.repeat(86)}==`))
    await expect(verifier(forged).gate.select('1.0.0', 'nightly')).rejects.toThrow(/not signed by a pinned key/u)

    const { gate, stateDirectory } = verifier(document([release('1.1.0')], 7))
    await gate.select('1.0.0', 'nightly')
    const replay = createDesktopUpdateVerifier({ baseUrl: 'https://updates.example/', publicKeys: [KEY], product: 'vantage', stateDirectory,
      platform: 'linux', arch: 'x64', fetch: async () => new Response(new Uint8Array(document([release('1.1.0')], 6))) })
    await expect(replay.select('1.0.0', 'nightly')).rejects.toThrow(/older/u)

    expect(await verifier(document([release('1.0.0')])).gate.select('1.1.0', 'nightly')).toBeUndefined()
    expect(await verifier(document([release('1.0.0', true)], 3, 'beta', ['1.1.0'])).gate.select('1.1.0', 'nightly'))
      .toMatchObject({ version: '1.0.0', rollback: true })
  })
})
