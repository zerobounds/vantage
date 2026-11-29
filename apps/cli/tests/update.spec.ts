import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { CliUpdateConfig } from '../src/update-config.ts'
import {
  applyKeyDocuments, compareVersions, fetchFeed, inRollout, isWeakPublicKey, keySetOf, parseFeed, parsePublicKeys, selectRelease,
  serialFloor,
  verifySignedDocument, verifyThreshold, UpdateVerificationError, type FeedChannel, type FetchLike, type KeySet, type UpdateFloor,
} from '../src/update-feed.ts'
import { runUpdate, trustedTar } from '../src/update.ts'
import { updateNotice } from '../src/update-notice.ts'
import { envelope, ISSUED, keypair, keysDocument, NOW, signed, snapshot, type Signer } from './update-documents.ts'

function artifact(version: string, data: Buffer, id = `cli-${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`) {
  const [kind, os, arch] = id.split('-') as [string, string, string]
  return {
    id, kind, os, arch, format: 'tar.gz', name: `vantage-cli-${version}-${os}-${arch}.tar.gz`, size: data.length,
    sha256: createHash('sha256').update(data).digest('hex'), sha512: createHash('sha512').update(data).digest('base64'),
  }
}

interface ReleaseSpec { version: string; rollout?: number; rollback?: boolean; data?: Buffer }
interface FeedSpec {
  serial?: number
  pulled?: string[]
  channel?: FeedChannel
  issued_at?: string
  expires?: string
  tsExpires?: string
  keys?: number
}

const releasesOf = (releases: ReleaseSpec[]) => releases.map(r => ({
  version: r.version, rollout: r.rollout ?? 100, rollback: r.rollback ?? false, published_at: ISSUED, notes_url: '', artifacts: [artifact(r.version, r.data ?? Buffer.from(r.version))] }))

function feedPayload(releases: ReleaseSpec[], extra: FeedSpec = {}): string {
  return snapshot({ serial: extra.serial ?? 1, pulled: extra.pulled ?? [], channel: extra.channel ?? 'stable', releases: releasesOf(releases),
    ...(extra.issued_at ? { issued_at: extra.issued_at } : {}), ...(extra.expires ? { expires: extra.expires } : {}) })
}

/** Release and timestamp keys of one fake update service. */
interface Service { readonly release: Signer; readonly timestamp: Signer; readonly keys: KeySet }
function service(): Service {
  const release = keypair()
  const timestamp = keypair()
  return { release, timestamp, keys: keySetOf({ release: [release.b64], timestamp: [timestamp.b64] }) }
}

/** The document the service serves for a feed. */
function served(svc: Service, releases: ReleaseSpec[], extra: FeedSpec = {}): Buffer {
  const serial = extra.serial ?? 1
  return envelope(signed(feedPayload(releases, extra), svc.release), { snapshot: serial, channel: extra.channel ?? 'stable', keys: extra.keys ?? 0,
    ...(extra.tsExpires ? { expires: extra.tsExpires } : {}) }, svc.timestamp)
}

const ID_IN = 'a'.repeat(32)
const artifactId = `cli-${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`

const roots: string[] = []
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }) })
function temporary(): string {
  const root = mkdtempSync(join(tmpdir(), 'zb-update-test-'))
  roots.push(root)
  return root
}

/** fetchFeed against fixed documents: `feed` for any channel request, `keys` for /v1/keys. */
function client(svc: Service, root = temporary(), build?: UpdateFloor) {
  const floor = serialFloor(join(root, 'floor.json'), { build, legacy: [join(root, 'serials.json')] })
  const trust = { keys: svc.keys, keysFile: join(root, 'keys.json'), floor, buildFloor: build, now: () => NOW }
  const requests: string[] = []
  const read = (document: Buffer, channel: FeedChannel = 'stable', keys: Buffer[] = []) => fetchFeed({
    baseUrl: 'https://u.example/', channel, product: 'vantage', trust, userAgent: 't',
    fetch: async (url) => {
      requests.push(url)
      return url.endsWith('/v1/keys') ? Response.json({ keys: keys.map(k => k.toString('base64')) }) : new Response(new Uint8Array(document))
    },
  })
  return { read, floor, requests, root }
}

describe('signed-v1 documents', () => {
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

  // Audit PoC D: the TS parser must accept exactly what signing.py accepts.
  it('parses the container as strictly as the update service (D1-D7)', () => {
    const good = signed('payload\n', signer)
    const split = good.indexOf('\n\n')
    const header = good.subarray(0, split).toString()
    const body = good.subarray(split + 2)
    const [magic, line] = header.split('\n') as [string, string]
    const [, kid, sig] = line.split(' ') as [string, string, string]
    const make = (h: string | Buffer) => Buffer.concat([Buffer.from(h), Buffer.from('\n\n'), body])
    const refused = (document: Buffer) => { expect(() => verifySignedDocument(document, [signer.raw])).toThrow(UpdateVerificationError) }
    refused(make(`${header}\nsig zz !!!`)) // D1: a malformed line after a valid one
    refused(make(`${magic}\nsig ${kid} ${sig.slice(0, 10)}*.*${sig.slice(10)}`)) // D2: junk in base64
    refused(make(Buffer.concat([Buffer.from(`${magic}\n`), Buffer.from([0xf3, 0xe9, 0xe7]), Buffer.from(` ${kid} ${sig}`)]))) // D3: high-bit "sig"
    refused(make(`${magic}\r\nsig ${kid} ${sig}\r`)) // D4: CRLF header
    expect(verifySignedDocument(make(`${magic}\nsig 0000000000000000 ${sig}\nsig ${kid} ${sig}`), [signer.raw]).toString()).toBe('payload\n') // D5
    refused(make(magic)) // D6: no signature lines
    refused(Buffer.concat([good, Buffer.from(' ')])) // D7: appended bytes
    refused(make(`${magic}\nsig ${kid.toUpperCase()} ${sig}`)) // key ids are lowercase hex
    refused(make(`${magic}\nsig ${kid} ${sig.slice(0, -2)}`)) // short signature
    refused(make(`${magic}\n${Array.from({ length: 17 }, () => `sig ${kid} ${sig}`).join('\n')}`)) // too many lines
  })

  it('counts distinct pinned signers for a threshold', () => {
    const other = keypair()
    const both = signed('x\n', signer, other)
    expect(verifyThreshold(both, [signer.raw, other.raw], 2).toString()).toBe('x\n')
    expect(() => verifyThreshold(signed('x\n', signer, signer), [signer.raw, other.raw], 2)).toThrow(/1 of the 2/u)
    expect(() => verifyThreshold(both, [signer.raw], 2)).toThrow(UpdateVerificationError)
  })

  it('refuses weak, malformed, repeated and overlapping pinned keys', () => {
    const smallOrder = ['AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', '7P///////////////////////////////////////38=',
      'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAIA=', 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
      'xxdqcD1N2E+6PAt2DRBnDyogU/osOczGTsf9d5KsA3o=', 'JuiVj8KyJ7BFw/SJ8u+Y8NXfrAXTxjM5sTgCiG1T/AU=']
    for (const key of smallOrder) {
      expect(isWeakPublicKey(Buffer.from(key, 'base64')), key).toBe(true)
      expect(() => parsePublicKeys(key)).toThrow(/small order|not a base64/u)
    }
    // A valid key plus a small-order point (torsion component) is refused too.
    expect(isWeakPublicKey(Buffer.from('7P///////////////////////////////////////38=', 'base64'))).toBe(true)
    expect(isWeakPublicKey(signer.raw)).toBe(false)
    expect(() => parsePublicKeys(`${signer.b64.slice(0, -1)}A`)).toThrow()
    expect(() => parsePublicKeys(`${signer.b64},${signer.b64}`)).toThrow(/twice/u)
    expect(() => keySetOf({ release: [signer.b64], timestamp: [signer.b64] })).toThrow(/both/u)
    expect(() => keySetOf({ release: [signer.b64], timestamp: [] })).toThrow(/timestamp/u)
    expect(() => keySetOf({ release: [signer.b64], timestamp: [keypair().b64], threshold: 2 })).toThrow(/threshold/u)
  })
})

describe('signed feeds', () => {
  it('checks the product and channel the client asked for', () => {
    const payload = Buffer.from(feedPayload([{ version: '1.0.0' }]))
    expect(parseFeed(payload, { product: 'vantage', channel: 'stable' }).releases[0]?.version).toBe('1.0.0')
    expect(() => parseFeed(payload, { product: 'vantage', channel: 'beta' })).toThrow(/not vantage beta/u)
    expect(() => parseFeed(payload, { product: 'other', channel: 'stable' })).toThrow(UpdateVerificationError)
    const old = JSON.stringify({ ...JSON.parse(payload.toString()) as object, format: 1 })
    expect(() => parseFeed(Buffer.from(old), { product: 'vantage', channel: 'stable' })).toThrow(/format-2/u)
  })

  it('needs both the timestamp and the release signature', async () => {
    const svc = service()
    expect((await client(svc).read(served(svc, [{ version: '1.0.0' }], { serial: 4 }))).serial).toBe(4)
    const inner = signed(feedPayload([{ version: '1.0.0' }], { serial: 4 }), svc.release)
    // A snapshot alone, an envelope by an unpinned timestamp key, a snapshot by an unpinned release key.
    await expect(client(svc).read(inner)).rejects.toThrow(UpdateVerificationError)
    await expect(client(svc).read(envelope(inner, { snapshot: 4 }, keypair()))).rejects.toThrow(/timestamp is not signed by a pinned key/u)
    await expect(client(svc).read(envelope(signed(feedPayload([{ version: '1.0.0' }], { serial: 4 }), keypair()), { snapshot: 4 }, svc.timestamp)))
      .rejects.toThrow(/the feed is not signed by a pinned key/u)
    // The timestamp key cannot sign a snapshot, nor the release key an envelope.
    await expect(client(svc).read(envelope(signed(feedPayload([{ version: '1.0.0' }], { serial: 4 }), svc.timestamp), { snapshot: 4 }, svc.timestamp))).rejects.toThrow()
    await expect(client(svc).read(envelope(inner, { snapshot: 4 }, svc.release))).rejects.toThrow()
  })

  it('refuses a tampered or mismatched timestamp header', async () => {
    const svc = service()
    const inner = signed(feedPayload([{ version: '1.0.0' }], { serial: 4 }), svc.release)
    await expect(client(svc).read(envelope(inner, { snapshot: 3 }, svc.timestamp))).rejects.toThrow(/names serial 3/u)
    await expect(client(svc).read(envelope(inner, { snapshot: 4, channel: 'beta' }, svc.timestamp))).rejects.toThrow(/timestamp is for vantage beta/u)
    await expect(client(svc).read(envelope(inner, { snapshot: 4, document: 'install' }, svc.timestamp))).rejects.toThrow(/install/u)
    await expect(client(svc).read(envelope(inner, { snapshot: 4, product: 'other' }, svc.timestamp))).rejects.toThrow(UpdateVerificationError)
    const good = envelope(inner, { snapshot: 4 }, svc.timestamp)
    const forged = Buffer.from(good.toString('latin1').replace('snapshot 4', 'snapshot 5'), 'latin1')
    await expect(client(svc).read(forged)).rejects.toThrow(/timestamp is not signed/u)
    const extraLine = signed(Buffer.concat([Buffer.from('type timestamp\nformat 1\nproduct vantage\nchannel stable\ndocument feed\nsnapshot 4\nkeys 0\n'
      + `issued ${ISSUED}\nexpires 2026-12-12T00:00:00Z\nextra 1\n\n`), inner]), svc.timestamp)
    await expect(client(svc).read(extraLine)).rejects.toThrow(/malformed timestamp/u)
  })

  it('refuses an expired timestamp and an expired snapshot', async () => {
    const svc = service()
    await expect(client(svc).read(served(svc, [{ version: '1.0.0' }], { tsExpires: '2026-11-30T23:59:59Z' }))).rejects.toThrow(/expired at 2026-11-30/u)
    await expect(client(svc).read(served(svc, [{ version: '1.0.0' }], { expires: '2026-12-01T00:00:00Z' }))).rejects.toThrow(/expired at 2026-12-01/u)
  })

  it('keeps one floor over every channel and refuses older serials (PoC B, B2)', async () => {
    const svc = service()
    const c = client(svc)
    expect((await c.read(served(svc, [{ version: '1.1.0' }], { serial: 4 }))).serial).toBe(4)
    expect(c.floor.get()).toBe(4)
    await expect(c.read(served(svc, [{ version: '1.1.0' }], { serial: 3 }))).rejects.toThrow(/older \(serial 3\) than one already seen \(4\)/u)
    // Cross-channel: beta was never fetched, but its serial 3 is older than the stable serial 4 already seen.
    await expect(c.read(served(svc, [{ version: '1.1.0' }], { serial: 3, channel: 'beta' }), 'beta')).rejects.toThrow(/older/u)
    expect((await c.read(served(svc, [{ version: '1.1.0' }], { serial: 4, channel: 'beta' }), 'beta')).serial).toBe(4)
    // A legacy per-channel file is folded in.
    const legacy = client(svc)
    writeFileSync(join(legacy.root, 'serials.json'), JSON.stringify({ beta: 7 }))
    await expect(legacy.read(served(svc, [{ version: '1.1.0' }], { serial: 6 }))).rejects.toThrow(/already seen \(7\)/u)
  })

  it('refuses a feed older than the floor sealed into the build, or issued before the build', async () => {
    const svc = service()
    const build = { serial: 4, created_at: '2026-11-27T00:00:00Z' }
    await expect(client(svc, temporary(), build).read(served(svc, [{ version: '1.1.0' }], { serial: 3 }))).rejects.toThrow(/older \(serial 3\)/u)
    await expect(client(svc, temporary(), { serial: 0, created_at: '2026-11-29T00:00:00Z' }).read(served(svc, [{ version: '1.1.0' }], { serial: 5 })))
      .rejects.toThrow(/before this build/u)
    expect((await client(svc, temporary(), build).read(served(svc, [{ version: '1.1.0' }], { serial: 4 }))).serial).toBe(4)
  })

  // Audit PoC A: an undone pull (s3: 1.1.0 pulled, 1.0.0 rollback; s4: unpulled) replayed to an install of 1.1.0.
  it('refuses a replayed pull after it was undone, so no forced rollback (PoC A)', async () => {
    const svc = service()
    const s3 = served(svc, [{ version: '1.0.0', rollback: true }], { serial: 3, pulled: ['1.1.0'] })
    // Fresh install: install.sh verified serial 4 and wrote the floor file.
    const fresh = client(svc)
    writeFileSync(join(fresh.root, 'floor.json'), JSON.stringify({ serial: 4 }))
    await expect(fresh.read(s3)).rejects.toThrow(/older \(serial 3\)/u)
    // Without the installer's floor, the build floor (made after serial 3 was replaced) refuses it.
    await expect(client(svc, temporary(), { serial: 4, created_at: '2026-11-01T00:00:00Z' }).read(s3)).rejects.toThrow(/older/u)
    // And an old envelope expires: the service never re-signs a replaced snapshot.
    await expect(client(svc).read(served(svc, [{ version: '1.0.0', rollback: true }], { serial: 3, pulled: ['1.1.0'], tsExpires: '2026-11-20T00:00:00Z' })))
      .rejects.toThrow(/expired/u)
    // Before the fix the same document would have selected the rollback:
    const feed = parseFeed(Buffer.from(feedPayload([{ version: '1.0.0', rollback: true }], { serial: 3, pulled: ['1.1.0'] })), { product: 'vantage', channel: 'stable' })
    expect(selectRelease(feed, { current: '1.1.0', installId: ID_IN, artifactId })?.rollback).toBe(true)
  })

  // Audit PoC C: cross-document replay.
  it('refuses another channel\'s feed, an install list and a manifest served as a feed (PoC C)', async () => {
    const svc = service()
    await expect(client(svc).read(served(svc, [{ version: '1.0.0' }], { channel: 'beta' }), 'stable')).rejects.toThrow(/timestamp is for vantage beta/u)
    const install = signed('type install\nformat 2\nproduct vantage\nchannel stable\nserial 1\n', svc.release)
    await expect(client(svc).read(envelope(install, { snapshot: 1 }, svc.timestamp))).rejects.toThrow(/not JSON/u)
    const manifest = signed(JSON.stringify({ type: 'release-manifest', format: 1, product: 'vantage', version: '1.0.0', artifacts: [] }), svc.release)
    await expect(client(svc).read(envelope(manifest, { snapshot: 1 }, svc.timestamp))).rejects.toThrow(/format-2 feed/u)
  })
})

describe('key rotation', () => {
  it('applies key documents signed by the current and the new threshold, then trusts the new keys', async () => {
    const svc = service()
    const backup = keypair()
    const sealed = keySetOf({ release: [svc.release.b64, backup.b64], timestamp: [svc.timestamp.b64] })
    expect(sealed.threshold).toBe(2)
    const next = keypair()
    const nextTimestamp = keypair()
    const rotation = keysDocument({ serial: 1, threshold: 2, release: [backup, next], timestamp: [nextTimestamp] },
      svc.release, backup, next)
    const rotated = applyKeyDocuments(sealed, [rotation], 'vantage')
    expect(rotated.serial).toBe(1)
    expect(rotated.release.map(k => k.toString('base64'))).toEqual([backup.b64, next.b64])
    // The feed is now signed by the new keys and announces key set 1; the client fetches /v1/keys once and persists it.
    const rotatedService = { release: next, timestamp: nextTimestamp, keys: sealed }
    const c = client(rotatedService)
    const document = served(rotatedService, [{ version: '1.0.0' }], { serial: 9, keys: 1 })
    expect((await c.read(document, 'stable', [rotation])).serial).toBe(9)
    expect(c.requests.filter(url => url.endsWith('/v1/keys'))).toHaveLength(1)
    expect(JSON.parse(readFileSync(join(c.root, 'keys.json'), 'utf8'))).toMatchObject({ serial: 1, release: [backup.b64, next.b64] })
    // The revoked primary no longer verifies anything for this install.
    await expect(c.read(envelope(signed(feedPayload([{ version: '1.0.0' }], { serial: 9 }), svc.release), { snapshot: 9, keys: 1 }, nextTimestamp)))
      .rejects.toThrow(/not signed by a pinned key/u)
  })

  it('refuses key documents below the threshold, out of order, for another product or not signed by the new keys', () => {
    const svc = service()
    const backup = keypair()
    const sealed = keySetOf({ release: [svc.release.b64, backup.b64], timestamp: [svc.timestamp.b64] })
    const attacker = keypair()
    const ts = keypair()
    expect(() => applyKeyDocuments(sealed, [keysDocument({ serial: 1, threshold: 1, release: [attacker], timestamp: [ts] }, svc.release, attacker)], 'vantage'))
      .toThrow(/1 of the 2/u)
    expect(() => applyKeyDocuments(sealed, [keysDocument({ serial: 2, threshold: 1, release: [attacker], timestamp: [ts] }, svc.release, backup, attacker)], 'vantage'))
      .toThrow(/does not follow/u)
    expect(() => applyKeyDocuments(sealed, [keysDocument({ serial: 1, threshold: 1, release: [attacker], timestamp: [ts], product: 'other' }, svc.release, backup, attacker)], 'vantage'))
      .toThrow(/for other/u)
    expect(() => applyKeyDocuments(sealed, [keysDocument({ serial: 1, threshold: 1, release: [attacker], timestamp: [ts] }, svc.release, backup)], 'vantage'))
      .toThrow(/by its new keys/u)
    expect(applyKeyDocuments(sealed, [keysDocument({ serial: 1, threshold: 1, release: [attacker], timestamp: [ts] }, svc.release, backup, attacker)], 'vantage').serial).toBe(1)
  })

  it('fetches the new key set before checking a snapshot signed by a rotated-in release key (timestamp key unchanged)', async () => {
    const svc = service()
    const sealed = keySetOf({ release: [svc.release.b64], timestamp: [svc.timestamp.b64] })
    const next = keypair()
    const rotation = keysDocument({ serial: 1, threshold: 1, release: [next], timestamp: [svc.timestamp] }, svc.release, next)
    const rotatedService = { release: next, timestamp: svc.timestamp, keys: sealed }
    const c = client(rotatedService)
    expect((await c.read(served(rotatedService, [{ version: '1.0.0' }], { serial: 5, keys: 1 }), 'stable', [rotation])).serial).toBe(5)
    expect(c.requests.filter(url => url.endsWith('/v1/keys'))).toHaveLength(1)
  })

  it('refuses a feed announcing a key set the service does not provide', async () => {
    const svc = service()
    await expect(client(svc).read(served(svc, [{ version: '1.0.0' }], { keys: 2 }))).rejects.toThrow(/announces key set 2/u)
  })
})

describe('release selection', () => {
  it('uses the same rollout buckets as the update service and install scripts (PoC E)', () => {
    const bucket = createHash('sha256').update(`rollout:${ID_IN}:1.1.0`).digest().readUInt32BE(0)
    for (const rollout of [1, 10, 50, 99]) expect(inRollout(ID_IN, '1.1.0', rollout)).toBe(bucket * 100 < rollout * 2 ** 32)
    expect(inRollout(ID_IN, '1.1.0', 0)).toBe(false)
    expect(inRollout(ID_IN, '1.1.0', 100)).toBe(true)
    let hits = 0
    for (let i = 0; i < 20_000; i++) if (inRollout(i.toString(16).padStart(32, '0'), '1.2.0', 25)) hits++
    expect(Math.abs(hits / 20_000 - 0.25)).toBeLessThan(0.02)
  })

  it('offers the newest release in the rollout, falls back to the previous one, and refuses downgrades', () => {
    const parse = (text: string) => parseFeed(Buffer.from(text), { product: 'vantage', channel: 'stable' })
    const feed = parse(feedPayload([{ version: '1.2.0', rollout: 0 }, { version: '1.1.0' }]))
    expect(selectRelease(feed, { current: '1.0.0', installId: ID_IN, artifactId })?.release.version).toBe('1.1.0')
    expect(selectRelease(parse(feedPayload([{ version: '1.2.0', rollout: 100 }])), { current: '1.0.0', installId: ID_IN, artifactId })?.release.version).toBe('1.2.0')
    expect(selectRelease(feed, { current: '1.1.0', installId: ID_IN, artifactId })).toBeUndefined()
    expect(selectRelease(feed, { current: '1.3.0', installId: ID_IN, artifactId })).toBeUndefined()
    expect(selectRelease(feed, { current: '1.0.0', installId: ID_IN, artifactId: 'cli-plan9-x64' })).toBeUndefined()
    const rollback = parse(feedPayload([{ version: '1.1.0', rollback: true }], { pulled: ['1.2.0'] }))
    expect(selectRelease(rollback, { current: '1.2.0', installId: ID_IN, artifactId })).toMatchObject({ rollback: true, release: { version: '1.1.0' } })
    expect(selectRelease(rollback, { current: '1.3.0', installId: ID_IN, artifactId })).toBeUndefined()
  })

  it('orders versions by SemVer precedence, also beyond 2^53 (PoC F)', () => {
    const ordered = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-beta', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0', '1.0.1', '1.10.0']
    expect([...ordered].reverse().sort(compareVersions)).toEqual(ordered)
    expect(compareVersions('1.0.0-rc.1', '1.0.0')).toBe(-1)
    expect(compareVersions('9007199254740993.0.0', '9007199254740992.0.0')).toBe(1)
    expect(compareVersions('1.0.0-9007199254740993', '1.0.0-9007199254740992')).toBe(1)
    expect(compareVersions('1.0.0+a', '1.0.0+b')).toBe(0)
  })
})

describe('trusted tar', () => {
  it('uses an absolute system tar, never the current directory or a relative PATH entry', () => {
    const root = temporary()
    const fake = join(root, 'tar')
    writeFileSync(fake, '#!/bin/sh\n', { mode: 0o755 })
    chmodSync(fake, 0o755)
    if (existsSync('/usr/bin/tar') || existsSync('/bin/tar')) {
      expect(trustedTar('linux', { PATH: `.:${root}` }, root)).toMatch(/^\/(usr\/)?bin\/tar$/u)
    }
    expect(() => trustedTar('win32', { SystemRoot: 'Windows', PATH: root }, root)).toThrow(/System32/u)
    expect(() => trustedTar('win32', { PATH: root }, root)).toThrow(/System32/u)
  })
})

function installation(version: string): { root: string; config: CliUpdateConfig; cliRoot: string; svc: Service } {
  const root = temporary()
  const cliRoot = join(root, 'data', 'cli')
  const bundle = join(cliRoot, version)
  mkdirSync(join(bundle, 'dsh'), { recursive: true })
  writeFileSync(join(cliRoot, 'install.json'), JSON.stringify({ installer: 'install.sh', channel: 'stable', command: 'zb', format: 1 }))
  symlinkSync(version, join(cliRoot, 'current'))
  const svc = service()
  const manifest = { type: 'cli-bundle' as const, format: 1 as const, product: 'vantage', productName: 'Vantage', command: 'zb', version,
    os: process.platform, arch: process.arch, updateUrl: 'https://updates.example/', publicKeys: [svc.release.b64], timestampKeys: [svc.timestamp.b64] }
  return {
    root, cliRoot, svc,
    config: { productName: 'Vantage', product: 'vantage', command: 'zb', version, updateUrl: 'https://updates.example/', keys: svc.keys, floor: undefined,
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
    const code = await runUpdate([], { fetch: serve(served(t.svc, [{ version: '1.1.0', data: tarball }]), { [artifact('1.1.0', tarball).name]: tarball }), out: (line) => { out.push(line) }, err: (line) => { out.push(line) }, now: () => NOW }, t.config)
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
    const code = await runUpdate([], { fetch: serve(served(t.svc, [{ version: '1.1.0', data: tarball }]), { [artifact('1.1.0', tarball).name]: evil }), out: () => {}, err: (line) => { err.push(line) }, now: () => NOW }, t.config)
    expect(code).toBe(1)
    expect(err.join('\n')).toMatch(/refusing the update: .*SHA-256/u)
    expect(readlinkSync(join(t.cliRoot, 'current'))).toBe('1.0.0')
  })

  it('refuses a feed signed by another key', async () => {
    const t = installation('1.0.0')
    const tarball = bundleTarball(t.root, '1.1.0')
    const err: string[] = []
    const code = await runUpdate(['--check'], { fetch: serve(envelope(signed(feedPayload([{ version: '1.1.0', data: tarball }]), keypair()), { snapshot: 1 }, t.svc.timestamp), {}), out: () => {}, err: (line) => { err.push(line) }, now: () => NOW }, t.config)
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
