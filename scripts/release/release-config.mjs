/**
 * Release configuration: product names, the releases repository, the update service and its public keys.
 * Defaults come from scripts/release/product.json; the environment overrides each one:
 * RELEASE_PRODUCT_NAME, RELEASE_PRODUCT, RELEASE_COMMAND, RELEASE_REPO, ZB_DESKTOP_UPDATE_URL, ZB_UPDATE_PUBLIC_KEYS.
 */
import { createHash, createPrivateKey, createPublicKey, sign } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'

/**
 * @typedef {{ productName: string, product: string, command: string, releaseRepo: string, updateUrl: string, publicKeys: string[] }} ReleaseConfig
 */

/**
 * @param {NodeJS.ProcessEnv} env - environment.
 * @returns {ReleaseConfig} validated configuration.
 */
export function releaseConfig(env = process.env) {
  const base = JSON.parse(readFileSync(new URL('./product.json', import.meta.url), 'utf8'))
  const pick = (name, fallback) => (env[name]?.trim() || fallback)
  const config = {
    productName: pick('RELEASE_PRODUCT_NAME', base.productName),
    product: pick('RELEASE_PRODUCT', base.product),
    command: pick('RELEASE_COMMAND', base.command),
    releaseRepo: pick('RELEASE_REPO', base.releaseRepo),
    updateUrl: pick('ZB_DESKTOP_UPDATE_URL', base.updateUrl),
    publicKeys: (env.ZB_UPDATE_PUBLIC_KEYS?.trim() ? env.ZB_UPDATE_PUBLIC_KEYS.split(/[\s,]+/u) : base.publicKeys).filter(Boolean),
  }
  if (!/^[a-z][a-z0-9-]{0,39}$/u.test(config.product) || !/^[a-z][a-z0-9-]{0,39}$/u.test(config.command)) {
    throw new Error('release: product and command must be lowercase letters, digits and dashes')
  }
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(config.releaseRepo)) throw new Error('release: RELEASE_REPO must be owner/name')
  if (config.updateUrl !== '') {
    const url = new URL(config.updateUrl)
    if (url.protocol !== 'https:' || url.search || url.hash || url.username) throw new Error('release: the update URL must be HTTPS')
    if (!config.updateUrl.endsWith('/')) config.updateUrl += '/'
    if (config.publicKeys.length === 0) throw new Error('release: an update URL needs ZB_UPDATE_PUBLIC_KEYS')
  }
  for (const key of config.publicKeys) {
    if (Buffer.from(key, 'base64').length !== 32) throw new Error('release: ZB_UPDATE_PUBLIC_KEYS must be base64 Ed25519 public keys')
  }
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
 * Wrap a payload in a signed-v1 document (the update service's format).
 * @param {Buffer} payload - bytes to sign.
 * @param {{ key: import('node:crypto').KeyObject, raw: Buffer }} signer - signing key.
 * @returns {Buffer} the document.
 */
export function signDocument(payload, signer) {
  const keyid = createHash('sha256').update(signer.raw).digest('hex').slice(0, 16)
  return Buffer.concat([Buffer.from(`signed-v1\nsig ${keyid} ${sign(null, payload, signer.key).toString('base64')}\n\n`), payload])
}
