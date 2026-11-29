#!/usr/bin/env node
/**
 * Cut a release in three separate steps, so the offline signing key is never present while code
 * from the repository and its dependencies runs:
 *
 *   node scripts/release/release.mjs build  --version <v> [--floor-serial N] [--allow-dirty] [--skip-build] [--no-desktop]
 *        [--targets linux-x64] [--out dist/release/<v>]
 *   node scripts/release/release.mjs sign   --version <v> --key <release-signing.key> [--out ...]
 *   node scripts/release/release.mjs upload --version <v> [--repo owner/name] [--notes <text>] [--dry-run] [--out ...]
 *
 * build  never reads a key, and refuses to start while UPDATER_SIGNING_KEY / RELEASE_SIGNING_KEY
 *        name a readable file. It packages the apps (pnpm, with every *SIGNING_KEY* variable removed),
 *        assembles the CLI bundle, and writes the artifacts, SHA256SUMS and the unsigned
 *        release-manifest.json. It refuses a dirty git tree unless --allow-dirty (recorded in the
 *        manifest), and records the exact commit and the builder (Node, pnpm, OS, architecture, and
 *        RELEASE_BUILDER if set). It seals into both apps the update service (ZB_DESKTOP_UPDATE_URL),
 *        the release keys (ZB_UPDATE_PUBLIC_KEYS: primary and cold backup), the service's timestamp
 *        keys (ZB_UPDATE_TIMESTAMP_KEYS), and the floor: --floor-serial (the service's current serial,
 *        `updater ledger --serial`) and the build time; older feeds are refused even on a fresh install.
 *        --skip-build reuses apps/desktop/.desktop-build (its version and sealed values must match);
 *        --no-desktop releases only the CLI bundle and the icon.
 * sign   runs no child process: it re-hashes every built file against release-manifest.json and
 *        SHA256SUMS, checks that the key is one the builds pin, and writes release-manifest.signed.
 *        Run it on a separate (offline) computer with the release directory copied over, or with the
 *        key on removable media mounted only for this step; a hardware token that can sign Ed25519
 *        can replace the key file the same way.
 * upload verifies release-manifest.signed against the sealed keys and the files again, then runs one
 *        `gh release create`; --dry-run prints it instead. Offering the release is a separate step on
 *        the update service: `updater publish` (see ~/Documents/Updater/README.md).
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { buildCliBundle, sourceDateEpoch } from './build-cli-bundle.mjs'
import { releaseConfig, resolveTool } from './release-config.mjs'
import { checkBuildEnvironment, checkSignedRelease, describeArtifact, scrubBuildEnvironment, signRelease } from './release-steps.mjs'

const ROOT = resolve(import.meta.dirname, '../..')
const USAGE = `usage: release.mjs build --version <v> [--floor-serial N] [--allow-dirty] [--skip-build] [--no-desktop] [--targets linux-x64] [--out dir]
       release.mjs sign --version <v> --key <release-signing.key> [--out dir]
       release.mjs upload --version <v> [--repo owner/name] [--notes text] [--dry-run] [--out dir]`
const [step, ...rest] = process.argv.slice(2)
const { values } = parseArgs({ args: rest, options: {
  version: { type: 'string' }, key: { type: 'string' }, 'dry-run': { type: 'boolean', default: false },
  'skip-build': { type: 'boolean', default: false }, 'no-desktop': { type: 'boolean', default: false }, 'allow-dirty': { type: 'boolean', default: false },
  'floor-serial': { type: 'string' }, targets: { type: 'string', default: 'linux-x64' }, repo: { type: 'string' }, out: { type: 'string' }, notes: { type: 'string' },
} })
if (!['build', 'sign', 'upload'].includes(step ?? '') || !values.version) {
  console.error(USAGE)
  process.exit(2)
}
const version = values.version
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u.test(version)) throw new Error('release: --version must be a semantic version')
const out = resolve(values.out ?? join(ROOT, 'dist/release', version))
const say = (line) => { console.log(`[${step}] ${line}`) }
const isoNow = () => new Date().toISOString().replace(/\.\d{3}Z$/u, 'Z')

if (step === 'build') await build()
else if (step === 'sign') {
  if (!values.key) throw new Error('release sign: --key <release-signing.key> is required')
  const keyid = await signRelease(out, values.key, releaseConfig().publicKeys)
  say(`all files match release-manifest.json and SHA256SUMS; signed release-manifest.signed with key ${keyid}`)
  say(`next: node scripts/release/release.mjs upload --version ${version}`)
} else await upload()

async function build() {
  checkBuildEnvironment(process.env, values)
  const git = resolveTool('git')
  const commit = execFileSync(git, ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim()
  const dirty = execFileSync(git, ['status', '--porcelain', '--untracked-files=normal'], { cwd: ROOT, encoding: 'utf8' }).trim() !== ''
  if (dirty && !values['allow-dirty']) throw new Error('release build: the git tree has uncommitted changes; commit them, or pass --allow-dirty (recorded in the manifest)')
  const floorSerial = Number(values['floor-serial'] ?? '0')
  if (!Number.isSafeInteger(floorSerial) || floorSerial < 0) throw new Error('release build: --floor-serial must be a non-negative integer')
  const config = releaseConfig(process.env)
  if (config.updateUrl === '') say('warning: no ZB_DESKTOP_UPDATE_URL; these builds will have updates turned off')
  else if (values['floor-serial'] === undefined) say('warning: no --floor-serial; pass `updater ledger --serial` so a fresh install refuses feeds older than this release')
  let floor = { serial: floorSerial, created_at: isoNow() }
  const tag = `v${version}`
  mkdirSync(out, { recursive: true })
  rmSync(join(out, 'release-manifest.signed'), { force: true })
  const env = scrubBuildEnvironment({ ...process.env, ZB_DESKTOP_UPDATE_URL: config.updateUrl,
    ZB_UPDATE_PUBLIC_KEYS: config.publicKeys.join(','), ZB_UPDATE_TIMESTAMP_KEYS: config.timestampKeys.join(','),
    ZB_UPDATE_KEY_THRESHOLD: String(config.keyThreshold), ZB_UPDATE_KEY_SERIAL: String(config.keySerial), ZB_UPDATE_PRODUCT: config.product,
    ZB_UPDATE_FLOOR_SERIAL: String(floor.serial), ZB_UPDATE_FLOOR_CREATED_AT: floor.created_at })
  const desktopVersion = JSON.parse(readFileSync(join(ROOT, 'apps/desktop/package.json'), 'utf8')).version
  const pnpm = resolveTool('pnpm')
  const pnpmVersion = execFileSync(pnpm, ['--version'], { cwd: ROOT, encoding: 'utf8', env }).trim()

  const artifacts = []
  const addArtifact = async (source, entry) => {
    const file = join(out, entry.name)
    if (resolve(source) !== file) copyFileSync(source, file)
    artifacts.push(await describeArtifact(file, entry))
    say(`artifact ${entry.id}: ${entry.name}`)
  }
  for (const target of values.targets.split(',')) {
    if (target !== 'linux-x64') {
      say(`target ${target}: designed in (Windows NSIS, macOS zip feeds), but not built by this script yet; skipped`)
      continue
    }
    if (!values['skip-build']) {
      say(`building and packaging ${target} (about 10 minutes)`)
      const args = ['run', 'package:desktop:linux:x64', ...(version === desktopVersion ? [] : ['--build-version', version])]
      const result = spawnSync(pnpm, args, { cwd: ROOT, env, stdio: 'inherit' })
      if (result.status !== 0) throw new Error(`release: packaging ${target} failed`)
    }
    const dir = join(ROOT, 'apps/desktop/.desktop-build/targets', target, 'unsigned-artifacts')
    if (!values['no-desktop']) {
      const appImage = readdirSync(dir).find(name => name === `zerobounds-harness-${version}-linux-x86_64-unsigned.AppImage`)
      if (appImage === undefined) throw new Error(`release: no ${version} AppImage in ${dir}; build it first or drop --skip-build`)
      const sealed = JSON.parse(asar().extractFile(join(dir, 'linux-unpacked/resources/app.asar'), 'package.json').toString('utf8'))
      if (sealed.version !== version) throw new Error(`release: the packaged app is ${sealed.version}, not ${version}`)
      const same = (a, b) => JSON.stringify(a ?? []) === JSON.stringify(b)
      if ((sealed.zbDesktopUpdateFeedUrl ?? '') !== config.updateUrl || !same(sealed.zbDesktopUpdatePublicKeys, config.updateUrl ? config.publicKeys : [])
        || (config.updateUrl && !same(sealed.zbUpdateTimestampKeys, config.timestampKeys))) {
        throw new Error('release: the packaged app seals a different update URL or keys than this release; rebuild without --skip-build')
      }
      if (sealed.zbAllowRemoteDebugging === true) throw new Error('release: the packaged app is a test build (remote debugging allowed); rebuild without ZB_DESKTOP_TEST_ALLOW_REMOTE_DEBUGGING')
      // --skip-build: the floor sealed into the existing app is the release's floor, for the CLI too.
      if (sealed.zbUpdateFloor !== undefined) floor = sealed.zbUpdateFloor
      await addArtifact(join(dir, appImage), { id: 'desktop-linux-x64', kind: 'desktop', os: 'linux', arch: 'x64', format: 'AppImage',
        name: `${config.product}-desktop-${version}-linux-x86_64.AppImage` })
    }
    const bundle = buildCliBundle({ version, out, target, log: say, floor, epoch: sourceDateEpoch(ROOT) })
    await addArtifact(bundle, { id: 'cli-linux-x64', kind: 'cli', os: 'linux', arch: 'x64', format: 'tar.gz', name: bundle.split('/').at(-1) })
    await addArtifact(join(ROOT, 'apps/desktop/resources/icon.png'), { id: 'icon-linux-x64', kind: 'icon', os: 'linux', arch: 'x64', format: 'png',
      name: `${config.product}-icon-${version}.png` })
  }
  if (artifacts.length === 0) throw new Error('release: nothing to release')
  const manifest = { type: 'release-manifest', format: 1, product: config.product, version, tag, commit, dirty, allow_dirty: values['allow-dirty'],
    created_at: isoNow(),
    builder: { node: process.version, pnpm: pnpmVersion, os: process.platform, arch: process.arch, ...(process.env.RELEASE_BUILDER ? { label: process.env.RELEASE_BUILDER } : {}) },
    sealed: { update_url: config.updateUrl, public_keys: config.updateUrl ? config.publicKeys : [], timestamp_keys: config.updateUrl ? config.timestampKeys : [],
      key_serial: config.keySerial, key_threshold: config.keyThreshold, floor },
    artifacts }
  writeFileSync(join(out, 'release-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  writeFileSync(join(out, 'SHA256SUMS'), artifacts.map(a => `${a.sha256}  ${a.name}\n`).join(''))
  say(`wrote release-manifest.json (unsigned) and SHA256SUMS in ${out}`)
  say(`next, with the key: node scripts/release/release.mjs sign --version ${version} --key <release-signing.key>`)
}

async function upload() {
  const config = releaseConfig()
  const manifest = await checkSignedRelease(out, config.publicKeys)
  const repo = values.repo ?? config.releaseRepo
  const files = [...manifest.artifacts.map(a => a.name), 'SHA256SUMS', 'release-manifest.signed'].map(name => join(out, name))
  const notes = values.notes ?? `${config.productName} ${version}`
  const args = ['release', 'create', manifest.tag, '--repo', repo, '--title', `${config.productName} ${version}`, '--notes', notes,
    ...(version.includes('-') ? ['--prerelease'] : []), ...files]
  const publish = `updater publish ${version} --channel beta --rollout 10 --manifest ${join(out, 'release-manifest.signed')}`
  if (values['dry-run']) {
    say(`release-manifest.signed verifies; would run: gh ${args.map(arg => (/\s/u.test(arg) ? JSON.stringify(arg) : arg)).join(' ')}`)
    say(`then, on the update service: ${publish}`)
    return
  }
  if (existsSync(join(out, '.uploaded'))) throw new Error(`release: ${manifest.tag} was already uploaded from ${out}`)
  execFileSync(resolveTool('gh'), args, { stdio: 'inherit' })
  writeFileSync(join(out, '.uploaded'), `${isoNow()}\n`)
  say(`uploaded ${manifest.tag} to ${repo}. Offer it with: ${publish}`)
}

/** electron-builder's own copy of @electron/asar, to read the packaged manifest. */
function asar() {
  const pnpmDir = join(ROOT, 'node_modules/.pnpm')
  const entry = readdirSync(pnpmDir).filter(name => name.startsWith('@electron+asar@')).sort().at(-1)
  if (entry === undefined) throw new Error('release: @electron/asar is not installed; run pnpm install')
  return createRequire(import.meta.url)(join(pnpmDir, entry, 'node_modules/@electron/asar'))
}
