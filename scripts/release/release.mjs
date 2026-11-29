#!/usr/bin/env node
/**
 * Cut a release: build and package, write checksums, sign the release manifest with the offline
 * key, and upload everything as one GitHub release with `gh`. Offering it to users is a separate
 * step on the update service (`updater publish`, see ~/Documents/Updater/README.md).
 *
 *   node scripts/release/release.mjs --version <v> --key <release-signing.key> [--dry-run]
 *        [--skip-build] [--targets linux-x64] [--repo owner/name] [--out dist/release/<v>] [--notes <text>]
 *
 * --dry-run does everything locally (build, package, checksums, signature) and prints the `gh`
 * commands instead of running them: nothing leaves this computer. --skip-build reuses the last
 * packaging output under apps/desktop/.desktop-build (its version must match).
 *
 * Sealed into the builds: ZB_DESKTOP_UPDATE_URL (the update service) and ZB_UPDATE_PUBLIC_KEYS (the
 * public half of --key is added when they are not set). Product names: scripts/release/product.json.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readFileSync, readSync, closeSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { buildCliBundle } from './build-cli-bundle.mjs'
import { loadSigningKey, releaseConfig, signDocument } from './release-config.mjs'

const ROOT = resolve(import.meta.dirname, '../..')
const { values } = parseArgs({ options: {
  version: { type: 'string' }, key: { type: 'string' }, 'dry-run': { type: 'boolean', default: false },
  'skip-build': { type: 'boolean', default: false }, targets: { type: 'string', default: 'linux-x64' },
  repo: { type: 'string' }, out: { type: 'string' }, notes: { type: 'string' },
} })
if (!values.version || !values.key) {
  console.error('usage: release.mjs --version <v> --key <release-signing.key> [--dry-run] [--skip-build] [--targets linux-x64] [--repo owner/name]')
  process.exit(2)
}
const dryRun = values['dry-run']
const version = values.version
const say = (line) => { console.log(`${dryRun ? '[dry-run] ' : ''}${line}`) }
const signer = loadSigningKey(values.key)
const publicKey = signer.raw.toString('base64')
const env = { ...process.env, ZB_UPDATE_PUBLIC_KEYS: process.env.ZB_UPDATE_PUBLIC_KEYS || publicKey }
for (const [name, value] of Object.entries(env)) if (name.startsWith('ZB_') || name.startsWith('RELEASE_')) process.env[name] = value
const config = releaseConfig(env)
if (!config.publicKeys.includes(publicKey)) throw new Error('release: the signing key is not among ZB_UPDATE_PUBLIC_KEYS; clients would refuse this release')
if (config.updateUrl === '') say('warning: no ZB_DESKTOP_UPDATE_URL; these builds will have updates turned off')
const repo = values.repo ?? config.releaseRepo
const tag = `v${version}`
const out = resolve(values.out ?? join(ROOT, 'dist/release', version))
mkdirSync(out, { recursive: true })
const desktopVersion = JSON.parse(readFileSync(join(ROOT, 'apps/desktop/package.json'), 'utf8')).version

/** electron-builder's own copy of @electron/asar, to read the packaged manifest. */
function asar() {
  const pnpmDir = join(ROOT, 'node_modules/.pnpm')
  const entry = readdirSync(pnpmDir).filter(name => name.startsWith('@electron+asar@')).sort().at(-1)
  if (entry === undefined) throw new Error('release: @electron/asar is not installed; run pnpm install')
  return createRequire(import.meta.url)(join(pnpmDir, entry, 'node_modules/@electron/asar'))
}

function sha(file, algorithm, encoding) {
  return new Promise((resolveHash, reject) => {
    const hash = createHash(algorithm)
    createReadStream(file).on('data', chunk => hash.update(chunk)).on('error', reject).on('end', () => { resolveHash(hash.digest(encoding)) })
  })
}

/** electron-builder appends the AppImage's block map with its length in the last 4 bytes. */
function appImageBlockMapSize(file) {
  const fd = openSync(file, 'r')
  try {
    const buffer = Buffer.alloc(4)
    readSync(fd, buffer, 0, 4, statSync(file).size - 4)
    return buffer.readUInt32BE(0)
  } finally { closeSync(fd) }
}

const artifacts = []
async function addArtifact(source, entry) {
  const file = join(out, entry.name)
  if (resolve(source) !== file) copyFileSync(source, file)
  artifacts.push({ ...entry, size: statSync(file).size, sha256: await sha(file, 'sha256', 'hex'), sha512: await sha(file, 'sha512', 'base64') })
  say(`artifact ${entry.id}: ${entry.name}`)
}

for (const target of values.targets.split(',')) {
  if (target !== 'linux-x64') {
    say(`target ${target}: designed in (Windows NSIS, macOS zip feeds), but not built by this script yet; skipped`)
    continue
  }
  if (!values['skip-build']) {
    say(`building and packaging ${target} (about 10 minutes)`)
    const args = ['run', `package:desktop:linux:x64`, ...(version === desktopVersion ? [] : ['--build-version', version])]
    const result = spawnSync('pnpm', args, { cwd: ROOT, env, stdio: 'inherit' })
    if (result.status !== 0) throw new Error(`release: packaging ${target} failed`)
  }
  const dir = join(ROOT, 'apps/desktop/.desktop-build/targets', target, 'unsigned-artifacts')
  const appImage = readdirSync(dir).find(name => name === `zerobounds-harness-${version}-linux-x86_64-unsigned.AppImage`)
  if (appImage === undefined) throw new Error(`release: no ${version} AppImage in ${dir}; build it first or drop --skip-build`)
  const sealed = JSON.parse(asar().extractFile(join(dir, 'linux-unpacked/resources/app.asar'), 'package.json').toString('utf8'))
  if (sealed.version !== version) throw new Error(`release: the packaged app is ${sealed.version}, not ${version}`)
  if ((sealed.zbDesktopUpdateFeedUrl ?? '') !== config.updateUrl || JSON.stringify(sealed.zbDesktopUpdatePublicKeys ?? []) !== JSON.stringify(config.updateUrl ? config.publicKeys : [])) {
    throw new Error('release: the packaged app seals a different update URL or keys than this release; rebuild without --skip-build')
  }
  const desktopName = `${config.product}-desktop-${version}-linux-x86_64.AppImage`
  await addArtifact(join(dir, appImage), { id: 'desktop-linux-x64', kind: 'desktop', os: 'linux', arch: 'x64', format: 'AppImage', name: desktopName })
  artifacts.at(-1).blockmap_size = appImageBlockMapSize(join(out, desktopName))
  const bundle = buildCliBundle({ version, out, target, dryRun, log: say })
  await addArtifact(bundle, { id: 'cli-linux-x64', kind: 'cli', os: 'linux', arch: 'x64', format: 'tar.gz', name: bundle.split('/').at(-1) })
  await addArtifact(join(ROOT, 'apps/desktop/resources/icon.png'), { id: 'icon-linux-x64', kind: 'icon', os: 'linux', arch: 'x64', format: 'png',
    name: `${config.product}-icon-${version}.png` })
}
if (artifacts.length === 0) throw new Error('release: nothing to release')

const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
const manifest = { type: 'release-manifest', format: 1, product: config.product, version, tag, commit,
  created_at: new Date().toISOString().replace(/\.\d{3}Z$/u, 'Z'), artifacts }
writeFileSync(join(out, 'release-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
writeFileSync(join(out, 'release-manifest.signed'), signDocument(Buffer.from(`${JSON.stringify(manifest)}\n`), signer))
writeFileSync(join(out, 'SHA256SUMS'), artifacts.map(a => `${a.sha256}  ${a.name}\n`).join(''))
say(`signed release-manifest.signed with key ${createHash('sha256').update(signer.raw).digest('hex').slice(0, 16)}; SHA256SUMS written`)

const files = [...artifacts.map(a => a.name), 'SHA256SUMS', 'release-manifest.signed'].map(name => join(out, name))
const notes = values.notes ?? `${config.productName} ${version}`
const gh = ['release', 'create', tag, '--repo', repo, '--title', `${config.productName} ${version}`, '--notes', notes,
  ...(version.includes('-') ? ['--prerelease'] : []), ...files]
if (dryRun) {
  say(`would run: gh ${gh.map(arg => (/\s/u.test(arg) ? JSON.stringify(arg) : arg)).join(' ')}`)
  say(`then, on the update service: updater publish ${version} --channel beta --rollout 10 --manifest ${join(out, 'release-manifest.signed')}`)
} else {
  if (existsSync(join(out, '.uploaded'))) throw new Error(`release: ${tag} was already uploaded from ${out}`)
  execFileSync('gh', gh, { stdio: 'inherit' })
  writeFileSync(join(out, '.uploaded'), `${new Date().toISOString()}\n`)
  say(`uploaded ${tag} to ${repo}. Offer it with: updater publish ${version} --channel beta --rollout 10 --manifest ${join(out, 'release-manifest.signed')}`)
}
