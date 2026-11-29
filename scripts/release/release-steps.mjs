/**
 * The release steps behind scripts/release/release.mjs, kept free of process-wide side effects so
 * they can be tested: what `build` refuses, how `sign` re-checks the built files, and what `upload`
 * verifies before anything leaves the computer.
 */
import { createHash } from 'node:crypto'
import { accessSync, closeSync, constants, createReadStream, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { keyIdOf, loadSigningKey, signDocument, verifyDocument } from './release-config.mjs'

/** Variables that may name the signing key; `build` refuses to run while such a key file is readable. */
export const SIGNING_KEY_VARIABLES = ['UPDATER_SIGNING_KEY', 'RELEASE_SIGNING_KEY']

/**
 * Refuse a build environment in which the signing key is reachable or a test-only switch is set.
 * @param {NodeJS.ProcessEnv} env - environment.
 * @param {{ key?: string }} values - parsed options.
 */
export function checkBuildEnvironment(env, values) {
  if (values.key !== undefined) throw new Error('release build: never pass --key to build; sign is a separate step (release.mjs sign)')
  for (const name of SIGNING_KEY_VARIABLES) {
    const path = env[name]?.trim()
    if (!path) continue
    let readable = false
    try { accessSync(path, constants.R_OK); readable = true } catch { /* unreadable or absent: fine */ }
    if (readable) throw new Error(`release build: the signing key ${name}=${path} is readable while building; unmount or move it and unset ${name}, then sign afterwards`)
  }
  if (env.ZB_DESKTOP_TEST_ALLOW_REMOTE_DEBUGGING && env.ZB_DESKTOP_TEST_ALLOW_REMOTE_DEBUGGING !== '0') {
    throw new Error('release build: ZB_DESKTOP_TEST_ALLOW_REMOTE_DEBUGGING is for test builds only; unset it')
  }
}

/**
 * The environment the packaging (pnpm) runs with: no variable that names a signing key or holds an admin token.
 * @param {NodeJS.ProcessEnv} env - environment.
 * @returns {NodeJS.ProcessEnv} a copy without them.
 */
export function scrubBuildEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/SIGNING_KEY|ADMIN_TOKEN|_KEY_FILE$/iu.test(name)))
}

/**
 * @param {string} file - file path.
 * @param {string} algorithm - hash algorithm.
 * @param {'hex' | 'base64'} encoding - digest encoding.
 * @returns {Promise<string>} digest.
 */
export function hashFile(file, algorithm, encoding) {
  return new Promise((resolveHash, reject) => {
    const hash = createHash(algorithm)
    createReadStream(file).on('data', chunk => hash.update(chunk)).on('error', reject).on('end', () => { resolveHash(hash.digest(encoding)) })
  })
}

/**
 * electron-builder appends the AppImage's block map with its length in the last 4 bytes.
 * @param {string} file - AppImage.
 * @returns {number} block map size.
 */
export function appImageBlockMapSize(file) {
  const fd = openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(4)
    readSync(fd, buffer, 0, 4, statSync(file).size - 4)
    return buffer.readUInt32BE(0)
  } finally { closeSync(fd) }
}

/**
 * Describe one built file as the manifest lists it.
 * @param {string} file - path.
 * @param {object} entry - id, kind, os, arch, format, name.
 * @returns {Promise<object>} artifact entry with size and digests (and the AppImage block map size).
 */
export async function describeArtifact(file, entry) {
  const artifact = { ...entry, size: statSync(file).size, sha256: await hashFile(file, 'sha256', 'hex'), sha512: await hashFile(file, 'sha512', 'base64') }
  if (entry.kind === 'desktop' && entry.format === 'AppImage') artifact.blockmap_size = appImageBlockMapSize(file)
  return artifact
}

/**
 * Re-hash every artifact of a built release and compare with its manifest and SHA256SUMS.
 * @param {string} out - release directory.
 * @param {{ artifacts: object[] }} manifest - unsigned manifest.
 */
export async function verifyBuiltFiles(out, manifest) {
  if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length === 0) throw new Error('release: the manifest lists no artifacts')
  const sums = readFileSync(join(out, 'SHA256SUMS'), 'utf8')
  const expected = manifest.artifacts.map(a => `${a.sha256}  ${a.name}\n`).join('')
  if (sums !== expected) throw new Error('release: SHA256SUMS does not match release-manifest.json')
  for (const artifact of manifest.artifacts) {
    if (typeof artifact.name !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,199}$/u.test(artifact.name)) throw new Error('release: bad artifact name in the manifest')
    const file = join(out, artifact.name)
    if (!existsSync(file)) throw new Error(`release: ${artifact.name} is missing from ${out}`)
    const actual = await describeArtifact(file, artifact)
    for (const field of ['size', 'sha256', 'sha512', 'blockmap_size']) {
      if (actual[field] !== artifact[field]) throw new Error(`release: ${artifact.name} changed since it was built (${field}); build again`)
    }
  }
}

/**
 * The release keys a manifest may be signed with: those sealed into its builds.
 * @param {{ sealed?: { public_keys?: string[] } }} manifest - manifest.
 * @param {string[]} configured - keys from product.json / ZB_UPDATE_PUBLIC_KEYS (used when the builds have updates off).
 * @returns {string[]} base64 keys.
 */
export function manifestKeys(manifest, configured) {
  const sealed = manifest.sealed?.public_keys ?? []
  return sealed.length > 0 ? sealed : configured
}

/**
 * The bytes the release key signs.
 * @param {object} manifest - unsigned manifest.
 * @returns {Buffer} canonical payload.
 */
export const manifestPayload = manifest => Buffer.from(`${JSON.stringify(manifest)}\n`)

/**
 * `sign`: re-hash the built files, check the key is pinned in the builds, and write release-manifest.signed.
 * Runs no child process.
 * @param {string} out - release directory.
 * @param {string} keyPath - signing key.
 * @param {string[]} configuredKeys - fallback pinned keys (builds with updates off).
 * @returns {Promise<string>} key id used.
 */
export async function signRelease(out, keyPath, configuredKeys) {
  const manifest = JSON.parse(readFileSync(join(out, 'release-manifest.json'), 'utf8'))
  if (manifest.type !== 'release-manifest' || manifest.format !== 1) throw new Error('release: release-manifest.json is not a format-1 release manifest')
  await verifyBuiltFiles(out, manifest)
  const signer = loadSigningKey(keyPath)
  const pinned = manifestKeys(manifest, configuredKeys)
  if (!pinned.includes(signer.raw.toString('base64'))) throw new Error('release: this key is not among the release keys sealed into the builds; clients would refuse the release')
  const document = signDocument(manifestPayload(manifest), signer)
  verifyDocument(document, pinned)
  writeFileSync(join(out, 'release-manifest.signed'), document)
  return keyIdOf(signer.raw)
}

/**
 * `upload` (before gh): the signed manifest verifies against the sealed keys and matches the
 * unsigned manifest and the files.
 * @param {string} out - release directory.
 * @param {string[]} configuredKeys - fallback pinned keys.
 * @returns {Promise<object>} the manifest.
 */
export async function checkSignedRelease(out, configuredKeys) {
  const manifest = JSON.parse(readFileSync(join(out, 'release-manifest.json'), 'utf8'))
  const signed = join(out, 'release-manifest.signed')
  if (!existsSync(signed)) throw new Error(`release: ${signed} is missing; run release.mjs sign first`)
  const payload = verifyDocument(readFileSync(signed), manifestKeys(manifest, configuredKeys))
  if (!payload.equals(manifestPayload(manifest))) throw new Error('release: release-manifest.signed does not match release-manifest.json')
  await verifyBuiltFiles(out, manifest)
  return manifest
}
