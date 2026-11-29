/**
 * Update settings for the CLI: product names, the update service and its pinned public keys.
 *
 * A CLI installed by install.sh / install.ps1 runs from a release bundle whose `release.json`
 * (written by `scripts/release/build-cli-bundle.mjs`) seals these values; an installed CLI uses only
 * them, so the environment cannot point it at another service or replace the keys. A source
 * checkout has no bundle and reads `ZB_UPDATE_URL`, `ZB_UPDATE_PUBLIC_KEYS`, `ZB_UPDATE_TIMESTAMP_KEYS`,
 * `ZB_UPDATE_KEY_THRESHOLD`, `ZB_UPDATE_FLOOR_SERIAL` and `ZB_UPDATE_PRODUCT` instead (development
 * and tests); without them, updates are off.
 * @module @zerobounds/zb/update-config
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { isTimestamp, isVersion, keySetOf, type KeySet, type UpdateFloor } from './update-feed.ts'

/** `release.json` at the root of a CLI release bundle. */
export interface CliBundleManifest {
  readonly type: 'cli-bundle'
  readonly format: 1
  /** Feed product slug, e.g. `vantage`. */
  readonly product: string
  /** Name shown to people, e.g. `Vantage`. */
  readonly productName: string
  /** The command on PATH, e.g. `zb`. */
  readonly command: string
  readonly version: string
  readonly os: string
  readonly arch: string
  /** Update service root (HTTPS), or empty when updates are off in this build. */
  readonly updateUrl: string
  /** Pinned release (offline) keys, base64. */
  readonly publicKeys: readonly string[]
  /** Pinned timestamp (online, update service) keys, base64. */
  readonly timestampKeys?: readonly string[]
  /** Serial of the key document the sealed keys come from (0: none). */
  readonly keySerial?: number
  /** Distinct release-key signatures a key rotation needs. */
  readonly keyThreshold?: number
  /** Feeds older than this serial, or issued before created_at, are refused. */
  readonly updateFloor?: UpdateFloor
}

/** Resolved update configuration for this process. */
export interface CliUpdateConfig {
  readonly productName: string
  readonly product: string
  readonly command: string
  readonly version: string
  /** Service root with a trailing slash, or undefined when updates are off. */
  readonly updateUrl: string | undefined
  /** Pinned key set (release and timestamp keys); empty release keys when updates are off. */
  readonly keys: KeySet
  /** Floor sealed into this build, if any. */
  readonly floor: UpdateFloor | undefined
  /** The installed bundle, when this CLI runs from one. */
  readonly bundle: { readonly root: string; readonly manifest: CliBundleManifest } | undefined
  /** `$DSH_HOME/update`: install id, check cache, serial floor (also written by the installer), rotated keys. */
  readonly stateDir: string
  /** Environment variable that turns the update notice off. */
  readonly disableEnv: string
}

const SLUG = /^[a-z][a-z0-9-]{0,39}$/u
const NO_KEYS: KeySet = { serial: 0, threshold: 1, release: [], timestamp: [] }

function parseBundleManifest(text: string): CliBundleManifest | undefined {
  let data: unknown
  try { data = JSON.parse(text) } catch { return undefined }
  if (typeof data !== 'object' || data === null) return undefined
  const m = data as Record<string, unknown>
  if (m.type !== 'cli-bundle' || m.format !== 1 || typeof m.product !== 'string' || !SLUG.test(m.product)
    || typeof m.command !== 'string' || !SLUG.test(m.command) || typeof m.version !== 'string' || !isVersion(m.version)
    || typeof m.productName !== 'string' || typeof m.os !== 'string' || typeof m.arch !== 'string'
    || typeof m.updateUrl !== 'string' || !Array.isArray(m.publicKeys)
    || (m.timestampKeys !== undefined && !Array.isArray(m.timestampKeys))
    || (m.keySerial !== undefined && (typeof m.keySerial !== 'number' || !Number.isSafeInteger(m.keySerial) || m.keySerial < 0))
    || (m.keyThreshold !== undefined && (typeof m.keyThreshold !== 'number' || !Number.isSafeInteger(m.keyThreshold)))
    || (m.updateFloor !== undefined && floorOf(m.updateFloor) === undefined)) return undefined
  return data as CliBundleManifest
}

function floorOf(value: unknown): UpdateFloor | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { serial, created_at: createdAt } = value as Record<string, unknown>
  if (typeof serial !== 'number' || !Number.isSafeInteger(serial) || serial < 0 || !isTimestamp(createdAt)) return undefined
  return { serial, created_at: createdAt }
}

/**
 * Find the release bundle this module runs from (`<root>/dsh/node_modules/@zerobounds/zb/lib/*.js`).
 * @param from - directory of the running module.
 * @returns the bundle root and manifest, or undefined for a source checkout.
 */
export function findCliBundle(from: string = import.meta.dirname): CliUpdateConfig['bundle'] {
  let directory = resolve(from)
  for (let depth = 0; depth < 7; depth++) {
    const file = join(directory, 'release.json')
    if (existsSync(file)) {
      const manifest = parseBundleManifest(readFileSync(file, 'utf8'))
      if (manifest !== undefined && existsSync(join(directory, 'dsh'))) return { root: directory, manifest }
    }
    const parent = dirname(directory)
    if (parent === directory) break
    directory = parent
  }
  return undefined
}

function serviceUrl(value: string, allowLoopbackHttp: boolean): string | undefined {
  if (value.trim() === '') return undefined
  const url = new URL(value.trim())
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== ''
    || !(url.protocol === 'https:' || (allowLoopbackHttp && loopback && url.protocol === 'http:'))) {
    throw new Error('update: the update service must be an HTTPS URL without credentials, query or fragment')
  }
  return url.href.endsWith('/') ? url.href : `${url.href}/`
}

/**
 * Resolve the update configuration.
 * @param env - process environment (used only without a bundle, apart from DSH_HOME).
 * @param bundle - the installed bundle, if any.
 * @returns the configuration; `updateUrl` is undefined when updates are off.
 */
export function resolveCliUpdateConfig(env: NodeJS.ProcessEnv = process.env, bundle = findCliBundle()): CliUpdateConfig {
  const stateDir = join(resolveDshHome(), 'update')
  if (bundle !== undefined) {
    const m = bundle.manifest
    const updateUrl = serviceUrl(m.updateUrl, false)
    // A bundle with an update service but without both key roles has updates off: nothing unverifiable is ever applied.
    const keys = updateUrl === undefined || m.publicKeys.length === 0 || (m.timestampKeys ?? []).length === 0
      ? undefined
      : keySetOf({ release: m.publicKeys, timestamp: m.timestampKeys ?? [], ...(m.keySerial === undefined ? {} : { serial: m.keySerial }),
        ...(m.keyThreshold === undefined ? {} : { threshold: m.keyThreshold }) })
    return {
      productName: m.productName, product: m.product, command: m.command, version: m.version, bundle, stateDir,
      updateUrl: keys === undefined ? undefined : updateUrl, keys: keys ?? NO_KEYS,
      floor: m.updateFloor === undefined ? undefined : floorOf(m.updateFloor),
      disableEnv: `${m.command.toUpperCase().replaceAll('-', '_')}_NO_UPDATE_CHECK`,
    }
  }
  const product = env.ZB_UPDATE_PRODUCT?.trim() || 'vantage'
  if (!SLUG.test(product)) throw new Error('update: ZB_UPDATE_PRODUCT must be lowercase letters, digits and dashes')
  const updateUrl = serviceUrl(env.ZB_UPDATE_URL ?? '', true)
  let keys = NO_KEYS
  if (updateUrl !== undefined) {
    if (!env.ZB_UPDATE_PUBLIC_KEYS?.trim() || !env.ZB_UPDATE_TIMESTAMP_KEYS?.trim()) {
      throw new Error('update: ZB_UPDATE_URL needs ZB_UPDATE_PUBLIC_KEYS and ZB_UPDATE_TIMESTAMP_KEYS')
    }
    const split = (value: string) => value.split(/[\s,]+/u).filter(Boolean)
    keys = keySetOf({ release: split(env.ZB_UPDATE_PUBLIC_KEYS), timestamp: split(env.ZB_UPDATE_TIMESTAMP_KEYS),
      ...(env.ZB_UPDATE_KEY_THRESHOLD?.trim() ? { threshold: Number(env.ZB_UPDATE_KEY_THRESHOLD) } : {}) })
  }
  const floorSerial = env.ZB_UPDATE_FLOOR_SERIAL?.trim()
  return {
    productName: env.ZB_UPDATE_PRODUCT_NAME?.trim() || 'Vantage', product, command: 'zb', version: getDshRuntimeVersion(),
    updateUrl, keys, bundle: undefined, stateDir, disableEnv: 'ZB_NO_UPDATE_CHECK',
    floor: floorSerial ? floorOf({ serial: Number(floorSerial), created_at: '1970-01-01T00:00:00Z' }) : undefined,
  }
}
