#!/usr/bin/env node
/**
 * The release version a CI build publishes, printed on stdout.
 *
 * Every build of one product version needs a larger version, or installs will not update to it.
 * The packager only accepts the product version itself (apps/desktop/package.json) or one that
 * extends its prerelease fields, e.g. 0.2.3-alpha.2.20261129.41.1 for 0.2.3-alpha.2; plain releases
 * extend with `test` the same way. In order of precedence:
 *
 *   RELEASE_VERSION=<v>       an explicit version (workflow input), validated the same way
 *   GITHUB_REF_TYPE=tag       the tag name without its leading "v" (tag push v0.2.3-alpha.2.20261129.1)
 *   otherwise                 <product version>.<UTC date>.<GITHUB_RUN_NUMBER>.<GITHUB_RUN_ATTEMPT>
 *
 *   node scripts/release/ci-version.mjs
 */
import { readFileSync } from 'node:fs'
import { desktopCiVersion } from '../../apps/desktop/scripts/desktop-ci-version.mjs'

/**
 * @param {NodeJS.ProcessEnv} env - CI environment.
 * @param {string} productVersion - version the manifests declare.
 * @param {Date} [now] - build time.
 * @returns {string} the validated release version.
 */
export function releaseCiVersion(env, productVersion, now = new Date()) {
  const explicit = env.RELEASE_VERSION?.trim()
  const tag = env.GITHUB_REF_TYPE === 'tag' ? env.GITHUB_REF_NAME?.trim().replace(/^v/u, '') : undefined
  const requested = explicit || tag
  if (requested) {
    if (requested === productVersion) return productVersion
    return desktopCiVersion({ PACKAGE_VERSION_MODE: 'manual', PACKAGE_BUILD_VERSION: requested }, productVersion, now)
  }
  return desktopCiVersion({ ...env, PACKAGE_VERSION_MODE: 'build-number' }, productVersion, now)
}

if (import.meta.main) {
  const product = JSON.parse(readFileSync(new URL('../../apps/desktop/package.json', import.meta.url), 'utf8')).version
  const root = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version
  if (product !== root) throw new Error(`release: apps/desktop is ${product} but the workspace is ${root}`)
  process.stdout.write(`${releaseCiVersion(process.env, product)}\n`)
}
