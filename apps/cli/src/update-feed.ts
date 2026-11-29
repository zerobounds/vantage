/**
 * Signed release feeds from the update service, shared by `zb update` and the desktop app.
 *
 * Every feed the service serves is two signed-v1 documents, one inside the other:
 *
 * - the snapshot (`type feed`, format 2), signed offline by a release key: the offered releases,
 *   newest first, each with a rollout percentage and the SHA-256/SHA-512 of every artifact, a
 *   global serial, and an expiry;
 * - around it a timestamp envelope (`type timestamp`), signed by the service's online timestamp
 *   key, which only restates the snapshot's serial with a short expiry. The service re-signs it
 *   every day, so a feed stays fresh without the offline key, and a server that stops (or is made
 *   to stop) re-signing cannot keep serving an old feed for longer than the envelope's expiry.
 *
 * A feed is accepted only when both signatures verify against pinned keys, it is for the expected
 * product and channel, neither expiry has passed, and its serial is not below the floor: the
 * newest serial this install has seen on any channel, the serial the installer saw, and the floor
 * sealed into the build. The pinned keys can be rotated by `type keys` documents signed by a
 * threshold of the current and of the new release keys. Rollout is decided here, from a random
 * install id that never leaves the computer.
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

/** A verified feed payload (the snapshot). */
export interface Feed {
  readonly product: string
  readonly channel: FeedChannel
  readonly serial: number
  readonly issued_at: string
  readonly expires: string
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

/** Pinned keys: release keys sign snapshots and key rotations, timestamp keys sign envelopes. */
export interface KeySet {
  /** Serial of the last key document applied (0: the set sealed into the build). */
  readonly serial: number
  /** Distinct release-key signatures a key document needs. */
  readonly threshold: number
  readonly release: readonly Buffer[]
  readonly timestamp: readonly Buffer[]
}

/** Floor sealed into a build: feeds older than this are refused even on a fresh install. */
export interface UpdateFloor {
  readonly serial: number
  readonly created_at: string
}

/** A feed or download failed verification; never retried silently with weaker checks. */
export class UpdateVerificationError extends Error {
  override name = 'UpdateVerificationError'
  /**
   * @param message - what failed.
   * @param code - machine-readable reason for the failures that trigger a key refresh.
   */
  constructor(message: string, readonly code?: 'unpinned' | 'unpinned-timestamp' | 'keys-behind') {
    super(message)
  }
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

const signOf = (value: bigint): number => (value > 0n ? 1 : value < 0n ? -1 : 0)

/**
 * SemVer 2.0.0 precedence (build metadata ignored). Numeric parts compare as integers of any size.
 * @param a - first version.
 * @param b - second version.
 * @returns -1, 0 or 1.
 */
export function compareVersions(a: string, b: string): number {
  const pa = SEMVER.exec(a)
  const pb = SEMVER.exec(b)
  if (pa === null || pb === null) throw new Error(`update: not a semantic version: ${pa === null ? a : b}`)
  for (let i = 1; i <= 3; i++) {
    const d = signOf(BigInt(pa[i] as string) - BigInt(pb[i] as string))
    if (d !== 0) return d
  }
  const xa = pa[4]?.split('.') ?? []
  const xb = pb[4]?.split('.') ?? []
  if (xa.length === 0 || xb.length === 0) return (xa.length === 0 ? 1 : 0) - (xb.length === 0 ? 1 : 0)
  for (let i = 0; i < Math.min(xa.length, xb.length); i++) {
    const x = xa[i] as string
    const y = xb[i] as string
    const nx = /^\d+$/u.test(x)
    const ny = /^\d+$/u.test(y)
    if (nx && ny) {
      const d = signOf(BigInt(x) - BigInt(y))
      if (d !== 0) return d
    } else if (nx !== ny) return nx ? -1 : 1
    else if (x !== y) return x < y ? -1 : 1
  }
  return Math.sign(xa.length - xb.length)
}

const HEX64 = /^[0-9a-f]{64}$/u
const SHA512_B64 = /^[A-Za-z0-9+/]{86}==$/u
const NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/u
const KEY_B64 = /^[A-Za-z0-9+/]{43}=$/u
const SIG_LINE = /^sig ([0-9a-f]{16}) ([A-Za-z0-9+/]{86}==)$/u
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u
const SLUG = /^[a-z][a-z0-9-]{0,39}$/u
const SERIAL = /^(?:0|[1-9]\d{0,14})$/u
const MAX_DOCUMENT = 4 * 1024 * 1024

/**
 * Whether a string is an ISO-8601 UTC timestamp in the service's form (`YYYY-MM-DDTHH:MM:SSZ`).
 * @param value - candidate.
 * @returns true when valid.
 */
export function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && ISO.test(value) && !Number.isNaN(Date.parse(value))
}

// ---- Ed25519 public-key sanity (RFC 8032 point decoding, small-order and torsion checks) ----

const P = 2n ** 255n - 19n
const L = 2n ** 252n + 27742317777372353535851937790883648493n
const mod = (a: bigint): bigint => ((a % P) + P) % P
function power(base: bigint, exponent: bigint): bigint {
  let result = 1n
  let b = mod(base)
  for (let e = exponent; e > 0n; e >>= 1n) {
    if (e & 1n) result = (result * b) % P
    b = (b * b) % P
  }
  return result
}
const D = mod(-121665n * power(121666n, P - 2n))
const SQRT_M1 = power(2n, (P - 1n) / 4n)
type Point = readonly [bigint, bigint, bigint, bigint]
function add([x1, y1, z1, t1]: Point, [x2, y2, z2, t2]: Point): Point {
  const a = mod((y1 - x1) * (y2 - x2))
  const b = mod((y1 + x1) * (y2 + x2))
  const c = mod(t1 * 2n * D * t2)
  const d = mod(z1 * 2n * z2)
  const e = b - a
  const f = d - c
  const g = d + c
  const h = b + a
  return [mod(e * f), mod(g * h), mod(f * g), mod(e * h)]
}
function multiply(point: Point, scalar: bigint): Point {
  let result: Point = [0n, 1n, 1n, 0n]
  let addend = point
  for (let s = scalar; s > 0n; s >>= 1n) {
    if (s & 1n) result = add(result, addend)
    addend = add(addend, addend)
  }
  return result
}
const isIdentity = ([x, y, z]: Point): boolean => mod(x) === 0n && mod(y - z) === 0n
function decodePoint(raw: Buffer): Point | undefined {
  if (raw.length !== 32) return undefined
  const value = BigInt(`0x${Buffer.from(raw).reverse().toString('hex')}`)
  const sign = value >> 255n
  const y = value & ((1n << 255n) - 1n)
  if (y >= P) return undefined
  const u = mod(y * y - 1n)
  const v = mod(D * y * y + 1n)
  let x = mod(u * power(v, 3n) * power(u * power(v, 7n), (P - 5n) / 8n))
  if (mod(v * x * x) !== u) {
    if (mod(v * x * x) !== mod(-u)) return undefined
    x = mod(x * SQRT_M1)
  }
  if (x === 0n && sign === 1n) return undefined
  if ((x & 1n) !== sign) x = P - x
  return [x, y, 1n, mod(x * y)]
}

/**
 * Whether a raw 32-byte Ed25519 public key is unusable as a pinned key: not a valid point
 * encoding, of small order, or with a torsion component.
 * @param raw - public key bytes.
 * @returns true when the key must be refused.
 */
export function isWeakPublicKey(raw: Buffer): boolean {
  const point = decodePoint(raw)
  return point === undefined || isIdentity(multiply(point, 8n)) || !isIdentity(multiply(point, L))
}

/**
 * Parse pinned public keys (base64 raw 32-byte Ed25519 keys, comma- or space-separated).
 * @param text - configured keys.
 * @returns decoded keys; throws on a malformed, weak or repeated key.
 */
export function parsePublicKeys(text: string | readonly string[]): Buffer[] {
  const parts = (typeof text === 'string' ? text.split(/[\s,]+/u) : [...text]).map(part => part.trim()).filter(part => part !== '')
  const keys = parts.map((part) => {
    const raw = Buffer.from(part, 'base64')
    if (!KEY_B64.test(part) || raw.length !== 32 || raw.toString('base64') !== part) throw new Error('update: a pinned public key is not a base64 Ed25519 key')
    if (isWeakPublicKey(raw)) throw new Error('update: a pinned public key is not a valid Ed25519 key (malformed or small order)')
    return raw
  })
  if (new Set(keys.map(key => key.toString('hex'))).size !== keys.length) throw new Error('update: a pinned public key is listed twice')
  return keys
}

/**
 * Build and check a key set: release and timestamp keys present, distinct, disjoint, threshold in range.
 * @param value - keys (base64 strings or raw buffers), serial (default 0) and threshold (default 1 for one release key, else 2).
 * @param value.release - release (offline) keys.
 * @param value.timestamp - timestamp (online) keys.
 * @param value.serial - key document serial the set comes from.
 * @param value.threshold - distinct signatures a rotation needs.
 * @returns the key set.
 */
export function keySetOf(value: {
  release: readonly (string | Buffer)[]
  timestamp: readonly (string | Buffer)[]
  serial?: number
  threshold?: number
}): KeySet {
  const asKeys = (keys: readonly (string | Buffer)[]) => parsePublicKeys(keys.map(key => (typeof key === 'string' ? key : key.toString('base64'))))
  const release = asKeys(value.release)
  const timestamp = asKeys(value.timestamp)
  if (release.length === 0 || release.length > 8 || timestamp.length === 0 || timestamp.length > 8) {
    throw new Error('update: a key set needs 1 to 8 release keys and 1 to 8 timestamp keys')
  }
  const releaseIds = new Set(release.map(key => key.toString('hex')))
  if (timestamp.some(key => releaseIds.has(key.toString('hex')))) throw new Error('update: a key is pinned both as a release key and as a timestamp key')
  const serial = value.serial ?? 0
  const threshold = value.threshold ?? (release.length === 1 ? 1 : 2)
  if (!Number.isSafeInteger(serial) || serial < 0) throw new Error('update: the key serial must be a non-negative integer')
  if (!Number.isSafeInteger(threshold) || threshold < 1 || threshold > release.length) {
    throw new Error('update: the key threshold must be between 1 and the number of release keys')
  }
  return { serial, threshold, release, timestamp }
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
 * Split a signed-v1 document strictly, by the same rules as the update service's signing.py: a
 * printable-ASCII header, `signed-v1`, then 1 to 16 lines of exactly `sig <16 hex> <base64 of 64 bytes>`.
 * @param document - the document bytes.
 * @returns signature lines and the payload; throws {@link UpdateVerificationError} on any deviation.
 */
function splitSignedDocument(document: Uint8Array): { signatures: { id: string; signature: Buffer }[]; payload: Buffer } {
  const bytes = Buffer.from(document)
  if (bytes.length > MAX_DOCUMENT) throw new UpdateVerificationError('update: the signed document is too large')
  const split = bytes.indexOf('\n\n')
  if (split < 0) throw new UpdateVerificationError('update: not a signed document')
  const headerBytes = bytes.subarray(0, split)
  if (headerBytes.some(byte => byte !== 0x0a && (byte < 0x20 || byte > 0x7e))) throw new UpdateVerificationError('update: malformed signature header')
  const [magic, ...lines] = headerBytes.toString('latin1').split('\n')
  if (magic !== 'signed-v1') throw new UpdateVerificationError('update: not a signed-v1 document')
  if (lines.length === 0 || lines.length > 16) throw new UpdateVerificationError('update: malformed signature header')
  const signatures = lines.map((line) => {
    const match = SIG_LINE.exec(line)
    const signature = Buffer.from(match?.[2] ?? '', 'base64')
    if (match === null || signature.length !== 64 || signature.toString('base64') !== match[2]) throw new UpdateVerificationError('update: malformed signature line')
    return { id: match[1] as string, signature }
  })
  return { signatures, payload: bytes.subarray(split + 2) }
}

function validSigners(signatures: readonly { id: string; signature: Buffer }[], payload: Buffer, keys: readonly Buffer[]): Set<string> {
  const pinned = new Map(keys.map(raw => [keyId(raw), raw]))
  const signers = new Set<string>()
  for (const { id, signature } of signatures) {
    const raw = pinned.get(id)
    if (raw === undefined || signers.has(id)) continue
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' })
    if (verify(null, payload, key, signature)) signers.add(id)
  }
  return signers
}

/**
 * Return the payload of a signed-v1 document when at least `threshold` distinct pinned keys signed it.
 * @param document - the document bytes.
 * @param keys - pinned raw public keys.
 * @param threshold - distinct valid signatures required (at least 1).
 * @param what - what the document is, for the error message.
 * @returns the payload bytes; throws {@link UpdateVerificationError} otherwise.
 */
export function verifyThreshold(document: Uint8Array, keys: readonly Buffer[], threshold: number, what = 'the document'): Buffer {
  if (!Number.isSafeInteger(threshold) || threshold < 1) throw new Error('update: the signature threshold must be at least 1')
  const { signatures, payload } = splitSignedDocument(document)
  const signers = validSigners(signatures, payload, keys)
  if (signers.size >= threshold) return payload
  throw new UpdateVerificationError(threshold === 1 ? `update: ${what} is not signed by a pinned key`
    : `update: ${what} is signed by ${signers.size} of the ${threshold} pinned keys it needs`, signers.size === 0 ? 'unpinned' : undefined)
}

/**
 * Return the payload of a signed-v1 document when a pinned key signed it.
 * @param document - the document bytes.
 * @param keys - pinned raw public keys.
 * @param what - what the document is, for the error message.
 * @returns the payload bytes; throws {@link UpdateVerificationError} otherwise.
 */
export function verifySignedDocument(document: Uint8Array, keys: readonly Buffer[], what = 'the feed'): Buffer {
  return verifyThreshold(document, keys, 1, what)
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
 * Validate a verified feed (snapshot) payload for the expected product and channel.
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
  if (data.type !== 'feed' || data.format !== 2) throw new UpdateVerificationError('update: not a format-2 feed')
  if (data.product !== expected.product || data.channel !== expected.channel) {
    throw new UpdateVerificationError(`update: the feed is for ${String(data.product)} ${String(data.channel)}, not ${expected.product} ${expected.channel}`)
  }
  const { serial, issued_at: issuedAt, expires, pulled, releases } = data
  if (typeof serial !== 'number' || !Number.isSafeInteger(serial) || serial < 0 || !isTimestamp(issuedAt) || !isTimestamp(expires)
    || !Array.isArray(pulled) || !pulled.every(v => typeof v === 'string') || !Array.isArray(releases)) {
    throw new UpdateVerificationError('update: malformed feed')
  }
  return {
    product: expected.product, channel: expected.channel, serial, issued_at: issuedAt, expires, pulled,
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

/** The timestamp envelope's header. */
export interface TimestampHeader {
  readonly product: string
  readonly channel: FeedChannel
  readonly document: 'feed' | 'install'
  readonly snapshot: number
  readonly keys: number
  readonly issued: string
  readonly expires: string
}

const TIMESTAMP_FIELDS = ['type', 'format', 'product', 'channel', 'document', 'snapshot', 'keys', 'issued', 'expires'] as const
type TimestampLines = readonly [string, string, string, string, string, string, string, string, string]

/**
 * Split a verified timestamp payload into its header (exactly nine lines) and the inner snapshot document.
 * @param payload - payload of the timestamp-signed envelope.
 * @returns header and the inner signed-v1 document.
 */
export function parseTimestamp(payload: Uint8Array): { header: TimestampHeader; inner: Buffer } {
  const bytes = Buffer.from(payload)
  const split = bytes.indexOf('\n\n')
  if (split < 0) throw new UpdateVerificationError('update: malformed timestamp')
  const lines = bytes.subarray(0, split).toString('latin1').split('\n')
  if (lines.length !== TIMESTAMP_FIELDS.length) throw new UpdateVerificationError('update: malformed timestamp')
  const values = lines.map((line, i) => {
    const field = TIMESTAMP_FIELDS[i] as string
    const value = line.slice(field.length + 1)
    if (!line.startsWith(`${field} `) || !/^[\x21-\x7e]+$/u.test(value)) throw new UpdateVerificationError('update: malformed timestamp')
    return value
  })
  const [type, format, product, channel, document, snapshot, keys, issued, expires] = values as unknown as TimestampLines
  if (type !== 'timestamp' || format !== '1' || !SLUG.test(product) || (channel !== 'stable' && channel !== 'beta')
    || (document !== 'feed' && document !== 'install') || !SERIAL.test(snapshot) || !SERIAL.test(keys) || !isTimestamp(issued) || !isTimestamp(expires)) {
    throw new UpdateVerificationError('update: malformed timestamp')
  }
  const header = { product, channel, document, snapshot: Number(snapshot), keys: Number(keys), issued, expires } as const
  return { header, inner: bytes.subarray(split + 2) }
}

/** A parsed key-rotation document. */
export interface KeyDocument extends KeySet {
  readonly product: string
  readonly issued: string
}

/**
 * Parse a key-rotation payload (`type keys`). Signatures are checked by {@link applyKeyDocuments}.
 * @param payload - payload bytes.
 * @returns the document.
 */
export function parseKeyDocument(payload: Uint8Array): KeyDocument {
  const text = Buffer.from(payload).toString('latin1')
  const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : []
  if (lines[0] !== 'type keys' || lines[1] !== 'format 1') throw new UpdateVerificationError('update: not a format-1 key document')
  const field = (index: number, name: string, valid: (value: string) => boolean): string => {
    const line = lines[index] ?? ''
    const value = line.slice(name.length + 1)
    if (!line.startsWith(`${name} `) || !valid(value)) throw new UpdateVerificationError('update: malformed key document')
    return value
  }
  const product = field(2, 'product', value => SLUG.test(value))
  const serial = Number(field(3, 'serial', value => SERIAL.test(value)))
  const issued = field(4, 'issued', isTimestamp)
  const threshold = Number(field(5, 'threshold', value => /^[1-8]$/u.test(value)))
  const rest = lines.slice(6)
  const release = rest.filter(line => line.startsWith('release ')).map(line => line.slice('release '.length))
  const timestamp = rest.filter(line => line.startsWith('timestamp ')).map(line => line.slice('timestamp '.length))
  if (rest.length !== release.length + timestamp.length || rest.slice(0, release.length).some(line => !line.startsWith('release '))) {
    throw new UpdateVerificationError('update: malformed key document')
  }
  let set: KeySet
  try { set = keySetOf({ release, timestamp, serial, threshold }) } catch (error) {
    throw new UpdateVerificationError(`update: invalid key document: ${error instanceof Error ? error.message : String(error)}`)
  }
  return { ...set, product, issued }
}

/**
 * Apply key-rotation documents newer than the current set, in order. Each must have the next serial
 * and be signed by the current threshold of current release keys and by its own threshold of its new ones.
 * @param current - the trusted key set.
 * @param documents - signed key documents, oldest first (ones the set already includes are skipped).
 * @param product - product slug they must name.
 * @returns the resulting key set (the current one when nothing is newer).
 */
export function applyKeyDocuments(current: KeySet, documents: readonly Uint8Array[], product: string): KeySet {
  let trusted = current
  for (const document of documents) {
    const unverified = parseKeyDocument(splitSignedDocument(document).payload)
    if (unverified.serial <= trusted.serial) continue
    if (unverified.serial !== trusted.serial + 1) throw new UpdateVerificationError(`update: key document ${unverified.serial} does not follow ${trusted.serial}`)
    if (unverified.product !== product) throw new UpdateVerificationError(`update: the key document is for ${unverified.product}, not ${product}`)
    verifyThreshold(document, trusted.release, trusted.threshold, 'the key document')
    verifyThreshold(document, unverified.release, unverified.threshold, 'the key document (by its new keys)')
    trusted = { serial: unverified.serial, threshold: unverified.threshold, release: unverified.release, timestamp: unverified.timestamp }
  }
  return trusted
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

function writeAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, text, { mode: 0o600 })
  renameSync(temporary, file)
}

function readJson(file: string): unknown {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined }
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
  writeAtomic(file, id)
  return id
}

/** The persisted global serial floor (the update service's serial is global, so one value covers every channel). */
export interface SerialFloor {
  /** The highest serial seen here or by the installer, and never below the build floor. */
  get(): number
  /** Raise the floor; a lower value is ignored. */
  raise(serial: number): void
}

/**
 * The global serial floor: `{"serial": N}` in `file` (install.sh and install.ps1 write the same file),
 * the highest value of any legacy per-channel file, and the build floor.
 * @param file - JSON file.
 * @param options - build floor and legacy files to fold in.
 * @param options.build - floor sealed into this build.
 * @param options.legacy - older `{"stable": N, "beta": M}` files.
 * @returns accessors.
 */
export function serialFloor(file: string, options: { build?: UpdateFloor | undefined; legacy?: readonly string[] } = {}): SerialFloor {
  const stored = (): number => {
    let highest = 0
    for (const path of [file, ...(options.legacy ?? [])]) {
      const value = readJson(path)
      if (typeof value !== 'object' || value === null) continue
      for (const n of Object.values(value as Record<string, unknown>)) {
        if (typeof n === 'number' && Number.isSafeInteger(n) && n > highest) highest = n
      }
    }
    return highest
  }
  return {
    get: () => Math.max(stored(), options.build?.serial ?? 0),
    raise: (serial) => {
      if (stored() >= serial) return
      writeAtomic(file, `${JSON.stringify({ serial })}\n`)
    },
  }
}

/** The trusted key set: the sealed one, or a newer one from a verified rotation. */
export interface KeyStore {
  get(): KeySet
  set(keys: KeySet): void
}

/**
 * Key set store: the sealed set unless `file` holds a valid set with a higher serial.
 * @param file - JSON file, or undefined to keep rotations in memory only.
 * @param sealed - key set sealed into the build.
 * @returns accessors.
 */
export function keyStore(file: string | undefined, sealed: KeySet): KeyStore {
  let memory = sealed
  const read = (): KeySet => {
    if (file === undefined) return memory
    const value = readJson(file)
    if (typeof value !== 'object' || value === null) return sealed
    const v = value as Record<string, unknown>
    if (!Array.isArray(v.release) || !Array.isArray(v.timestamp) || typeof v.serial !== 'number' || typeof v.threshold !== 'number') return sealed
    try {
      const stored = keySetOf({ release: v.release as unknown[] as string[], timestamp: v.timestamp as unknown[] as string[],
        serial: v.serial, threshold: v.threshold })
      return stored.serial > sealed.serial ? stored : sealed
    } catch { return sealed }
  }
  return {
    get: read,
    set: (keys) => {
      memory = keys
      if (file === undefined) return
      writeAtomic(file, `${JSON.stringify({ serial: keys.serial, threshold: keys.threshold,
        release: keys.release.map(k => k.toString('base64')), timestamp: keys.timestamp.map(k => k.toString('base64')) })}\n`)
    },
  }
}

/** Fetch implementation; the desktop app passes Electron's `net.fetch`. */
export type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>

/** What a client trusts: pinned keys (sealed, possibly rotated since), the floors and the clock. */
export interface FeedTrust {
  /** Key set sealed into the build. */
  readonly keys: KeySet
  /** Where rotated keys are kept (undefined: in memory only). */
  readonly keysFile?: string | undefined
  /** The global floor; raised after each accepted feed. */
  readonly floor: SerialFloor
  /** Floor sealed into the build: its serial is part of `floor`, its created_at is checked here. */
  readonly buildFloor?: UpdateFloor | undefined
  /** Epoch milliseconds. */
  readonly now?: () => number
}

/**
 * Open a served feed: timestamp envelope, inner snapshot, expiries and floors. Fetches nothing.
 * @param document - served document bytes.
 * @param expected - product and channel requested.
 * @param expected.product - product slug.
 * @param expected.channel - channel.
 * @param keys - trusted key set.
 * @param trust - floors and clock.
 * @returns the timestamp header and the feed.
 */
export function openFeed(
  document: Uint8Array, expected: { product: string; channel: FeedChannel }, keys: KeySet,
  trust: Pick<FeedTrust, 'floor' | 'buildFloor' | 'now'>,
): { header: TimestampHeader; feed: Feed } {
  let envelope: Buffer
  try { envelope = verifySignedDocument(document, keys.timestamp, 'the feed\'s timestamp') } catch (error) {
    if (error instanceof UpdateVerificationError && error.code === 'unpinned') throw new UpdateVerificationError(error.message, 'unpinned-timestamp')
    throw error
  }
  const { header, inner } = parseTimestamp(envelope)
  if (header.product !== expected.product || header.channel !== expected.channel || header.document !== 'feed') {
    throw new UpdateVerificationError(`update: the timestamp is for ${header.product} ${header.channel} ${header.document}, not ${expected.product} ${expected.channel} feed`)
  }
  // A newer key set first: the snapshot inside may already be signed by a rotated-in release key.
  if (header.keys > keys.serial) {
    throw new UpdateVerificationError(`update: the feed announces key set ${header.keys}, but this computer knows only ${keys.serial}`, 'keys-behind')
  }
  const feed = parseFeed(verifySignedDocument(inner, keys.release), expected)
  if (feed.serial !== header.snapshot) throw new UpdateVerificationError(`update: the timestamp names serial ${header.snapshot}, but the feed is serial ${feed.serial}`)
  const now = (trust.now ?? Date.now)()
  const expired = [header.expires, feed.expires].find(value => now >= Date.parse(value))
  if (expired !== undefined) throw new UpdateVerificationError(`update: the feed expired at ${expired}; the update service has not re-signed it`)
  const floor = trust.floor.get()
  if (feed.serial < floor) throw new UpdateVerificationError(`update: the feed is older (serial ${feed.serial}) than one already seen (${floor})`)
  if (trust.buildFloor !== undefined && Date.parse(feed.issued_at) < Date.parse(trust.buildFloor.created_at)) {
    throw new UpdateVerificationError(`update: the feed was issued (${feed.issued_at}) before this build was made (${trust.buildFloor.created_at})`)
  }
  return { header, feed }
}

async function get(fetcher: FetchLike, url: URL, userAgent: string, timeoutMs: number): Promise<Uint8Array> {
  let response: Response
  try {
    response = await fetcher(url.href, { headers: { 'User-Agent': userAgent, Accept: 'text/plain' }, signal: AbortSignal.timeout(timeoutMs) })
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : ''
    throw new Error(`update: could not reach ${url.host}${cause}`, { cause: error })
  }
  if (!response.ok) throw new Error(`update: ${url.host} answered ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

/**
 * Download, verify and parse a channel's feed, fetching key-rotation documents (`/v1/keys`) when the
 * feed announces a newer key set or its timestamp key is not pinned. Raises the global floor on success.
 * @param options - service URL, channel, product, trust, user agent and fetch.
 * @returns the feed.
 */
export async function fetchFeed(options: {
  baseUrl: string
  channel: FeedChannel
  product: string
  trust: FeedTrust
  userAgent: string
  fetch?: FetchLike
  timeoutMs?: number
}): Promise<Feed> {
  const base = options.baseUrl.endsWith('/') ? options.baseUrl : `${options.baseUrl}/`
  const fetcher = options.fetch ?? fetch
  const timeout = options.timeoutMs ?? 15_000
  const store = keyStore(options.trust.keysFile, options.trust.keys)
  let keys = store.get()
  const document = await get(fetcher, new URL(`v1/channels/${options.channel}/feed`, base), options.userAgent, timeout)
  let refreshed = false
  const refresh = async (): Promise<boolean> => {
    if (refreshed) return false
    refreshed = true
    let list: Record<string, unknown>
    try { list = record(JSON.parse(Buffer.from(await get(fetcher, new URL('v1/keys', base), options.userAgent, timeout)).toString('utf8')), 'key list') } catch (error) {
      if (error instanceof SyntaxError) throw new UpdateVerificationError('update: the key list is not JSON')
      throw error
    }
    if (!Array.isArray(list.keys) || !list.keys.every(item => typeof item === 'string' && /^[A-Za-z0-9+/]*={0,2}$/u.test(item))) {
      throw new UpdateVerificationError('update: malformed key list')
    }
    const next = applyKeyDocuments(keys, (list.keys as string[]).map(item => Buffer.from(item, 'base64')), options.product)
    if (next.serial === keys.serial) return false
    store.set(next)
    keys = next
    return true
  }
  for (;;) {
    let opened
    try {
      opened = openFeed(document, options, keys, options.trust)
    } catch (error) {
      const code = error instanceof UpdateVerificationError ? error.code : undefined
      if ((code === 'unpinned-timestamp' || code === 'keys-behind') && await refresh()) continue
      throw error
    }
    options.trust.floor.raise(opened.feed.serial)
    return opened.feed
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
