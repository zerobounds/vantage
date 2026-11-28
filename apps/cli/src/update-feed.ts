/**
 * Signed release feeds from the update service, shared by `zb update` and the desktop app.
 *
 * The service serves a signed-v1 document per channel (`/v1/channels/<channel>/feed`): a header
 * of Ed25519 signatures (`sig <keyid> <base64>`) over a JSON payload listing the offered
 * releases, newest first, each with a rollout percentage and the SHA-256/SHA-512 of every
 * artifact. Signatures come from an offline key; this module accepts a document only when a
 * pinned public key signed it, only for the expected product and channel, and never one older
 * than the newest serial it has seen. Rollout is decided here, from a random install id that never
 * leaves the computer.
 * @module @zerobounds/zb/update-feed
 */

import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

/** Channels the update service serves; `beta` also offers stable releases. */
export type FeedChannel = 'stable' | 'beta'

/** One downloadable file of a release, as the signed feed describes it. */
export interface FeedArtifact {
  readonly id: string
  readonly kind: string
  readonly os: string
  readonly arch: string
  readonly format: string
  readonly name: string
  readonly size: number
  readonly sha256: string
  /** Base64, as electron-updater metadata carries it. */
  readonly sha512: string
  readonly blockmap_size?: number
}

/** One offered release. */
export interface FeedRelease {
  readonly version: string
  readonly rollout: number
  readonly rollback: boolean
  readonly published_at: string
  readonly notes_url: string
  readonly artifacts: readonly FeedArtifact[]
}

/** A verified feed payload. */
export interface Feed {
  readonly product: string
  readonly channel: FeedChannel
  readonly serial: number
  readonly issued_at: string
  readonly pulled: readonly string[]
  readonly releases: readonly FeedRelease[]
}

/** The release this install should move to, with the file for its platform. */
export interface FeedSelection {
  readonly release: FeedRelease
  readonly artifact: FeedArtifact
  /** The selection is an older version, allowed only because the current one was pulled. */
  readonly rollback: boolean
}

/** A feed or download failed verification; never retried silently with weaker checks. */
export class UpdateVerificationError extends Error {
  override name = 'UpdateVerificationError'
}

const IDENTIFIER = String.raw`(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)`
const SEMVER = new RegExp(String.raw`^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(${IDENTIFIER}(?:\.${IDENTIFIER})*))?(?:\+[0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*)?$`, 'u')

/**
 * Whether a string is a semantic version.
 * @param version - candidate.
 * @returns true for SemVer 2.0.0 versions.
 */
export function isVersion(version: string): boolean {
  return version.length <= 64 && SEMVER.test(version)
}

/**
 * SemVer 2.0.0 precedence (build metadata ignored).
 * @param a - first version.
 * @param b - second version.
 * @returns negative, zero or positive.
 */
export function compareVersions(a: string, b: string): number {
  const pa = SEMVER.exec(a)
  const pb = SEMVER.exec(b)
  if (pa === null || pb === null) throw new Error(`update: not a semantic version: ${pa === null ? a : b}`)
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i])
    if (d !== 0) return Math.sign(d)
  }
  const xa = pa[4]?.split('.') ?? []
  const xb = pb[4]?.split('.') ?? []
  if (xa.length === 0 || xb.length === 0) return (xa.length === 0 ? 1 : 0) - (xb.length === 0 ? 1 : 0)
  for (let i = 0; i < Math.min(xa.length, xb.length); i++) {
    const x = xa[i] as string
    const y = xb[i] as string
    const nx = /^\d+$/u.test(x)
    const ny = /^\d+$/u.test(y)
    if (nx && ny && Number(x) !== Number(y)) return Math.sign(Number(x) - Number(y))
    if (nx !== ny) return nx ? -1 : 1
    if (!nx && x !== y) return x < y ? -1 : 1
  }
  return Math.sign(xa.length - xb.length)
}

const HEX64 = /^[0-9a-f]{64}$/u
const SHA512_B64 = /^[A-Za-z0-9+/]{86}==$/u
const NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/u

/**
 * Parse pinned public keys (base64 raw 32-byte Ed25519 keys, comma- or space-separated).
 * @param text - configured keys.
 * @returns decoded keys; throws on any malformed key.
 */
export function parsePublicKeys(text: string | readonly string[]): Buffer[] {
  const parts = (typeof text === 'string' ? text.split(/[\s,]+/u) : [...text]).map(part => part.trim()).filter(part => part !== '')
  return parts.map((part) => {
    const raw = Buffer.from(part, 'base64')
    if (raw.length !== 32 || raw.toString('base64') !== part) throw new Error('update: a pinned public key is not a base64 Ed25519 key')
    return raw
  })
}

/**
 * Key id used in signature lines: the first 16 hex digits of SHA-256 over the raw key.
 * @param raw - 32-byte public key.
 * @returns hex key id.
 */
export function keyId(raw: Buffer): string {
  return createHash('sha256').update(raw).digest('hex').slice(0, 16)
}

/**
 * Return the payload of a signed-v1 document when a pinned key signed it.
 * @param document - the document bytes.
 * @param keys - pinned raw public keys.
 * @returns the payload bytes; throws {@link UpdateVerificationError} otherwise.
 */
export function verifySignedDocument(document: Uint8Array, keys: readonly Buffer[]): Buffer {
  const bytes = Buffer.from(document)
  const split = bytes.indexOf('\n\n')
  if (split < 0 || bytes.length > 4 * 1024 * 1024) throw new UpdateVerificationError('update: not a signed document')
  const header = bytes.subarray(0, split).toString('ascii').split('\n')
  const payload = bytes.subarray(split + 2)
  if (header[0] !== 'signed-v1') throw new UpdateVerificationError('update: not a signed-v1 document')
  const pinned = new Map(keys.map(raw => [keyId(raw), raw]))
  for (const line of header.slice(1)) {
    const [word, id, signature, ...rest] = line.split(' ')
    if (word !== 'sig' || id === undefined || signature === undefined || rest.length > 0) throw new UpdateVerificationError('update: malformed signature line')
    const raw = pinned.get(id)
    if (raw === undefined) continue
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' })
    const sig = Buffer.from(signature, 'base64')
    if (sig.length === 64 && verify(null, payload, key, sig)) return payload
  }
  throw new UpdateVerificationError('update: the feed is not signed by a pinned key')
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new UpdateVerificationError(`update: ${what} is not an object`)
  return value as Record<string, unknown>
}

function artifactOf(value: unknown): FeedArtifact {
  const a = record(value, 'artifact')
  const { id, kind, os, arch, format, name, size, sha256, sha512 } = a
  if (typeof id !== 'string' || typeof kind !== 'string' || typeof os !== 'string' || typeof arch !== 'string' || typeof format !== 'string'
    || typeof name !== 'string' || !NAME.test(name) || typeof size !== 'number' || !Number.isSafeInteger(size) || size <= 0
    || typeof sha256 !== 'string' || !HEX64.test(sha256) || typeof sha512 !== 'string' || !SHA512_B64.test(sha512)) {
    throw new UpdateVerificationError('update: malformed artifact in the feed')
  }
  const blockmap = a.blockmap_size
  if (blockmap !== undefined && (typeof blockmap !== 'number' || !Number.isSafeInteger(blockmap) || blockmap <= 0 || blockmap >= size)) {
    throw new UpdateVerificationError('update: malformed blockmap size in the feed')
  }
  return { id, kind, os, arch, format, name, size, sha256, sha512, ...(blockmap === undefined ? {} : { blockmap_size: blockmap }) }
}

/**
 * Validate a verified feed payload for the expected product and channel.
 * @param payload - verified payload bytes.
 * @param expected - product slug and channel this client asked for.
 * @returns the feed.
 */
export function parseFeed(payload: Uint8Array, expected: { product: string; channel: FeedChannel }): Feed {
  let data: Record<string, unknown>
  try { data = record(JSON.parse(Buffer.from(payload).toString('utf8')), 'feed') } catch (error) {
    if (error instanceof UpdateVerificationError) throw error
    throw new UpdateVerificationError('update: the feed is not JSON')
  }
  if (data.type !== 'feed' || data.format !== 1) throw new UpdateVerificationError('update: not a format-1 feed')
  if (data.product !== expected.product || data.channel !== expected.channel) {
    throw new UpdateVerificationError(`update: the feed is for ${String(data.product)} ${String(data.channel)}, not ${expected.product} ${expected.channel}`)
  }
  const { serial, issued_at: issuedAt, pulled, releases } = data
  if (typeof serial !== 'number' || !Number.isSafeInteger(serial) || serial < 0 || typeof issuedAt !== 'string'
    || !Array.isArray(pulled) || !pulled.every(v => typeof v === 'string') || !Array.isArray(releases)) {
    throw new UpdateVerificationError('update: malformed feed')
  }
  return {
    product: expected.product, channel: expected.channel, serial, issued_at: issuedAt, pulled: pulled as string[],
    releases: releases.map((value): FeedRelease => {
      const r = record(value, 'release')
      const { version, rollout, rollback, published_at: publishedAt, notes_url: notesUrl, artifacts } = r
      if (typeof version !== 'string' || !isVersion(version) || typeof rollout !== 'number' || !Number.isInteger(rollout)
        || rollout < 0 || rollout > 100 || typeof rollback !== 'boolean' || typeof publishedAt !== 'string' || typeof notesUrl !== 'string'
        || !Array.isArray(artifacts)) {
        throw new UpdateVerificationError('update: malformed release in the feed')
      }
      return { version, rollout, rollback, published_at: publishedAt, notes_url: notesUrl, artifacts: artifacts.map(artifactOf) }
    }),
  }
}

/**
 * Whether an install takes part in a release's rollout. Deterministic per (install, version), so a
 * rising percentage only adds installs: bucket = first 32 bits of SHA-256("rollout:<id>:<version>").
 * @param installId - random per-install id (32 hex digits).
 * @param version - release version.
 * @param rollout - percentage 0..100.
 * @returns whether this install is offered the release.
 */
export function inRollout(installId: string, version: string, rollout: number): boolean {
  if (rollout >= 100) return true
  if (rollout <= 0) return false
  const bucket = createHash('sha256').update(`rollout:${installId}:${version}`).digest().readUInt32BE(0)
  return BigInt(bucket) * 100n < BigInt(rollout) * 4294967296n
}

/**
 * Choose the release for this install: the newest one in its rollout that is newer than the current
 * version, or an older one marked as a rollback target when the current version was pulled.
 * Downgrades are refused otherwise.
 * @param feed - verified feed.
 * @param options - current version, install id and the artifact id for this platform.
 * @returns the selection, or undefined when this install is up to date.
 */
export function selectRelease(feed: Feed, options: { current: string; installId: string; artifactId: string }): FeedSelection | undefined {
  const currentPulled = feed.pulled.includes(options.current)
  for (const release of feed.releases) {
    if (!inRollout(options.installId, release.version, release.rollout)) continue
    const order = compareVersions(release.version, options.current)
    const rollback = order < 0 && release.rollback && currentPulled
    if (order <= 0 && !rollback) continue
    const artifact = release.artifacts.find(a => a.id === options.artifactId)
    if (artifact === undefined) continue
    return { release, artifact, rollback }
  }
  return undefined
}

/**
 * Artifact id for this platform, e.g. `cli-linux-x64` or `desktop-windows-x64`.
 * @param kind - `cli` or `desktop`.
 * @param platform - Node platform.
 * @param arch - Node architecture.
 * @returns the id, or undefined on an unsupported platform.
 */
export function artifactIdFor(kind: 'cli' | 'desktop', platform: NodeJS.Platform = process.platform, arch: string = process.arch): string | undefined {
  const os = platform === 'linux' ? 'linux' : platform === 'darwin' ? 'darwin' : platform === 'win32' ? 'windows' : undefined
  if (os === undefined || (arch !== 'x64' && arch !== 'arm64')) return undefined
  return `${kind}-${os}-${arch}`
}

/**
 * Read or create the random per-install id (128 bits, hex). It is used only locally, for rollouts.
 * @param file - where it is kept.
 * @returns the id.
 */
export function readInstallId(file: string): string {
  try {
    const id = readFileSync(file, 'utf8').trim()
    if (/^[0-9a-f]{32}$/u.test(id)) return id
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
  const id = randomBytes(16).toString('hex')
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, id, { mode: 0o600 })
  renameSync(temporary, file)
  return id
}

/** Fetch implementation; the desktop app passes Electron's `net.fetch`. */
export type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>

/**
 * Download, verify and parse a channel's feed, refusing a serial older than one already seen.
 * @param options - service URL, channel, product, pinned keys, user agent, last seen serial.
 * @returns the feed.
 */
export async function fetchFeed(options: {
  baseUrl: string
  channel: FeedChannel
  product: string
  keys: readonly Buffer[]
  userAgent: string
  minimumSerial?: number
  fetch?: FetchLike
  timeoutMs?: number
}): Promise<Feed> {
  const url = new URL(`v1/channels/${options.channel}/feed`, options.baseUrl.endsWith('/') ? options.baseUrl : `${options.baseUrl}/`)
  let response: Response
  try {
    response = await (options.fetch ?? fetch)(url.href, {
      headers: { 'User-Agent': options.userAgent, Accept: 'text/plain' },
      signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    })
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : ''
    throw new Error(`update: could not reach ${url.host}${cause}`, { cause: error })
  }
  if (!response.ok) throw new Error(`update: ${url.host} answered ${response.status}`)
  const feed = parseFeed(verifySignedDocument(new Uint8Array(await response.arrayBuffer()), options.keys),
    { product: options.product, channel: options.channel })
  if (options.minimumSerial !== undefined && feed.serial < options.minimumSerial) {
    throw new UpdateVerificationError(`update: the feed is older (serial ${feed.serial}) than one already seen (${options.minimumSerial})`)
  }
  return feed
}

/**
 * Remembered newest feed serial per channel, so an older signed feed cannot be replayed.
 * @param file - JSON file.
 * @returns accessors.
 */
export function serialStore(file: string): { get(channel: FeedChannel): number; set(channel: FeedChannel, serial: number): void } {
  const read = (): Record<string, number> => {
    try { return record(JSON.parse(readFileSync(file, 'utf8')), 'serials') as Record<string, number> } catch { return {} }
  }
  return {
    get: (channel) => { const value = read()[channel]; return typeof value === 'number' ? value : 0 },
    set: (channel, serial) => {
      const all = read()
      if ((all[channel] ?? 0) >= serial) return
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
      const temporary = `${file}.${process.pid}.tmp`
      writeFileSync(temporary, `${JSON.stringify({ ...all, [channel]: serial })}\n`, { mode: 0o600 })
      renameSync(temporary, file)
    },
  }
}

/**
 * The service path of a release file (it answers with a redirect to GitHub).
 * @param baseUrl - update service root.
 * @param version - release version.
 * @param name - artifact file name.
 * @returns absolute URL.
 */
export function downloadUrl(baseUrl: string, version: string, name: string): string {
  return new URL(`download/${encodeURIComponent(version)}/${encodeURIComponent(name)}`, baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`).href
}
