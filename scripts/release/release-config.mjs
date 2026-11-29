/**
 * Release configuration: product names, the releases repository, the update service and its keys.
 * Defaults come from scripts/release/product.json; the environment overrides each one:
 * RELEASE_PRODUCT_NAME, RELEASE_PRODUCT, RELEASE_COMMAND, RELEASE_REPO, ZB_DESKTOP_UPDATE_URL,
 * ZB_UPDATE_PUBLIC_KEYS (release keys: primary and cold backup), ZB_UPDATE_TIMESTAMP_KEYS (the update
 * service's online timestamp keys), ZB_UPDATE_KEY_THRESHOLD and ZB_UPDATE_KEY_SERIAL (key rotation).
 */
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { accessSync, constants, readFileSync, statSync } from 'node:fs'
import { delimiter, isAbsolute, join, resolve } from 'node:path'
import { checkKeyRoles, parseKeyList } from './update-keys.mjs'

/**
 * @typedef {{ productName: string, product: string, command: string, releaseRepo: string, updateUrl: string, publicKeys: string[],
 *   timestampKeys: string[], keyThreshold: number, keySerial: number }} ReleaseConfig
 */

/**
 * @param {NodeJS.ProcessEnv} env - environment.
 * @returns {ReleaseConfig} validated configuration.
 */
export function releaseConfig(env = process.env) {
  const base = JSON.parse(readFileSync(new URL('./product.json', import.meta.url), 'utf8'))
  const pick = (name, fallback) => (env[name]?.trim() || fallback)
  const keys = (name, fallback) => parseKeyList(env[name]?.trim() ? env[name] : (fallback ?? []), `release: ${name}`)
  const config = {
    productName: pick('RELEASE_PRODUCT_NAME', base.productName),
    product: pick('RELEASE_PRODUCT', base.product),
    command: pick('RELEASE_COMMAND', base.command),
    releaseRepo: pick('RELEASE_REPO', base.releaseRepo),
    updateUrl: pick('ZB_DESKTOP_UPDATE_URL', base.updateUrl),
    publicKeys: keys('ZB_UPDATE_PUBLIC_KEYS', base.publicKeys),
    timestampKeys: keys('ZB_UPDATE_TIMESTAMP_KEYS', base.timestampKeys),
    keyThreshold: 1,
    keySerial: Number(pick('ZB_UPDATE_KEY_SERIAL', String(base.keySerial ?? 0))),
  }
  if (!/^[a-z][a-z0-9-]{0,39}$/u.test(config.product) || !/^[a-z][a-z0-9-]{0,39}$/u.test(config.command)) {
    throw new Error('release: product and command must be lowercase letters, digits and dashes')
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(config.releaseRepo)) throw new Error('release: RELEASE_REPO must be owner/name')
  if (!Number.isSafeInteger(config.keySerial) || config.keySerial < 0) throw new Error('release: ZB_UPDATE_KEY_SERIAL must be a non-negative integer')
  if (config.updateUrl !== '') {
    const url = new URL(config.updateUrl)
    if (url.protocol !== 'https:' || url.search || url.hash || url.username) throw new Error('release: the update URL must be HTTPS')
    if (!config.updateUrl.endsWith('/')) config.updateUrl += '/'
    if (config.publicKeys.length === 0) throw new Error('release: an update URL needs ZB_UPDATE_PUBLIC_KEYS (the release public keys, primary and backup)')
    if (config.timestampKeys.length === 0) throw new Error('release: an update URL needs ZB_UPDATE_TIMESTAMP_KEYS (the update service\'s timestamp public key)')
  }
  config.keyThreshold = checkKeyRoles(config.publicKeys, config.timestampKeys, pick('ZB_UPDATE_KEY_THRESHOLD', base.keyThreshold === undefined ? '' : String(base.keyThreshold)))
  return config
}

/**
 * Load the offline signing key, refusing one other users can read.
 * @param {string} path - PKCS#8 PEM file from `updater keygen`.
 * @returns {{ key: import('node:crypto').KeyObject, raw: Buffer }} the key and its raw public key.
 */
export function loadSigningKey(path) {
  if ((statSync(path).mode & 0o077) !== 0) throw new Error(`release: ${path} is readable by other users; chmod 600 it`)
  const key = createPrivateKey(readFileSync(path))
  if (key.asymmetricKeyType !== 'ed25519') throw new Error(`release: ${path} is not an Ed25519 key`)
  const raw = Buffer.from(createPublicKey(key).export({ format: 'jwk' }).x, 'base64url')
  return { key, raw }
}

/**
 * @param {Buffer} raw - raw public key.
 * @returns {string} signed-v1 key id.
 */
export const keyIdOf = raw => createHash('sha256').update(raw).digest('hex').slice(0, 16)

/**
 * Wrap a payload in a signed-v1 document (the update service's format).
 * @param {Buffer} payload - bytes to sign.
 * @param {{ key: import('node:crypto').KeyObject, raw: Buffer }} signer - signing key.
 * @returns {Buffer} the document.
 */
export function signDocument(payload, signer) {
  return Buffer.concat([Buffer.from(`signed-v1\nsig ${keyIdOf(signer.raw)} ${sign(null, payload, signer.key).toString('base64')}\n\n`), payload])
}

/**
 * Verify a signed-v1 document strictly (the update service's rules) against base64 public keys.
 * @param {Buffer} document - document bytes.
 * @param {readonly string[]} keys - pinned base64 keys.
 * @returns {Buffer} the payload; throws when no pinned key signed it or the container is malformed.
 */
export function verifyDocument(document, keys) {
  const split = document.indexOf('\n\n')
  if (split < 0) throw new Error('release: not a signed document')
  const header = document.subarray(0, split)
  if (header.some(byte => byte !== 0x0a && (byte < 0x20 || byte > 0x7e))) throw new Error('release: malformed signature header')
  const [magic, ...lines] = header.toString('latin1').split('\n')
  if (magic !== 'signed-v1' || lines.length === 0 || lines.length > 16) throw new Error('release: not a signed-v1 document')
  const payload = document.subarray(split + 2)
  const pinned = new Map(keys.map(key => [keyIdOf(Buffer.from(key, 'base64')), key]))
  let valid = false
  for (const line of lines) {
    const match = /^sig ([0-9a-f]{16}) ([A-Za-z0-9+/]{86}==)$/u.exec(line)
    if (match === null) throw new Error('release: malformed signature line')
    const key = pinned.get(match[1])
    if (key === undefined || valid) continue
    const publicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: Buffer.from(key, 'base64').toString('base64url') }, format: 'jwk' })
    valid = verify(null, payload, publicKey, Buffer.from(match[2], 'base64'))
  }
  if (!valid) throw new Error('release: the document is not signed by a pinned key')
  return payload
}

/**
 * An external tool by absolute path: the first absolute PATH entry (never the current directory or
 * a relative entry) that holds an executable file of that name.
 * @param {string} name - tool name (git, gh, tar, gzip, zip, pnpm).
 * @param {NodeJS.ProcessEnv} env - environment.
 * @returns {string} absolute path.
 */
export function resolveTool(name, env = process.env) {
  const here = resolve(process.cwd())
  const names = process.platform === 'win32' ? [`${name}.exe`, `${name}.cmd`] : [name]
  for (const entry of (env.PATH ?? '').split(delimiter)) {
    if (entry === '' || !isAbsolute(entry) || resolve(entry) === here) continue
    for (const file of names) {
      const candidate = join(entry, file)
      try {
        if (!statSync(candidate).isFile()) continue
        if (process.platform !== 'win32') accessSync(candidate, constants.X_OK)
        return candidate
      } catch { /* next */ }
    }
  }
  throw new Error(`release: ${name} was not found in an absolute PATH directory`)
}
