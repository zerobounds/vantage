/** Test-only builders for the update service's signed documents (the formats in update-feed.ts). */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { keyId } from '../src/update-feed.ts'

/** An Ed25519 key pair with its raw public key. */
export interface Signer { readonly key: KeyObject; readonly raw: Buffer; readonly b64: string }

/**
 * A fresh key pair.
 * @returns signer.
 */
export function keypair(): Signer {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url')
  return { key: privateKey, raw, b64: raw.toString('base64') }
}

/**
 * A signed-v1 document.
 * @param payload - bytes to sign.
 * @param signers - one signature line each, in order.
 * @returns the document.
 */
export function signed(payload: Buffer | string, ...signers: Signer[]): Buffer {
  const body = Buffer.from(payload)
  const lines = signers.map(s => `sig ${keyId(s.raw)} ${sign(null, body, s.key).toString('base64')}\n`).join('')
  return Buffer.concat([Buffer.from(`signed-v1\n${lines}\n`), body])
}

/** Fixed clock for tests: 2026-12-01. */
export const NOW = Date.parse('2026-12-01T00:00:00Z')
export const ISSUED = '2026-11-28T00:00:00Z'
export const SNAPSHOT_EXPIRES = '2027-02-26T00:00:00Z'
export const TIMESTAMP_EXPIRES = '2026-12-12T00:00:00Z'

/** Fields of a format-2 snapshot payload. */
export interface SnapshotSpec {
  readonly product?: string
  readonly channel?: string
  readonly serial?: number
  readonly issued_at?: string
  readonly expires?: string
  readonly pulled?: readonly string[]
  readonly releases: readonly object[]
}

/**
 * Canonical feed snapshot payload.
 * @param spec - fields.
 * @returns payload text.
 */
export function snapshot(spec: SnapshotSpec): string {
  const value = { type: 'feed', format: 2, product: spec.product ?? 'vantage', channel: spec.channel ?? 'stable', serial: spec.serial ?? 1,
    issued_at: spec.issued_at ?? ISSUED, expires: spec.expires ?? SNAPSHOT_EXPIRES, pulled: spec.pulled ?? [], releases: spec.releases }
  return `${JSON.stringify(sortKeys(value))}\n`
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, sortKeys(v)]))
}

/** Timestamp header fields. */
export interface TimestampSpec {
  readonly product?: string
  readonly channel?: string
  readonly document?: string
  readonly snapshot: number
  readonly keys?: number
  readonly issued?: string
  readonly expires?: string
}

/**
 * The served document: the timestamp envelope around a signed snapshot.
 * @param inner - signed snapshot document.
 * @param spec - header fields.
 * @param timestamp - timestamp key(s).
 * @returns envelope.
 */
export function envelope(inner: Buffer, spec: TimestampSpec, ...timestamp: Signer[]): Buffer {
  const header = ['type timestamp', 'format 1', `product ${spec.product ?? 'vantage'}`, `channel ${spec.channel ?? 'stable'}`,
    `document ${spec.document ?? 'feed'}`, `snapshot ${spec.snapshot}`, `keys ${spec.keys ?? 0}`, `issued ${spec.issued ?? ISSUED}`,
    `expires ${spec.expires ?? TIMESTAMP_EXPIRES}`].join('\n')
  return signed(Buffer.concat([Buffer.from(`${header}\n\n`), inner]), ...timestamp)
}

/**
 * A key-rotation document.
 * @param spec - serial, threshold and the new keys.
 * @param spec.serial - document serial.
 * @param spec.threshold - new threshold.
 * @param spec.release - new release keys.
 * @param spec.timestamp - new timestamp keys.
 * @param spec.product - product slug.
 * @param signers - signing keys (old and new release keys).
 * @returns document.
 */
export function keysDocument(
  spec: { serial: number; threshold: number; release: Signer[]; timestamp: Signer[]; product?: string }, ...signers: Signer[]
): Buffer {
  const lines = ['type keys', 'format 1', `product ${spec.product ?? 'vantage'}`, `serial ${spec.serial}`, `issued ${ISSUED}`, `threshold ${spec.threshold}`,
    ...spec.release.map(k => `release ${k.b64}`), ...spec.timestamp.map(k => `timestamp ${k.b64}`)]
  return signed(`${lines.join('\n')}\n`, ...signers)
}
