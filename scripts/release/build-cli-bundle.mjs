#!/usr/bin/env node
/**
 * Assemble the standalone CLI release archive install.sh / install.ps1 and `zb update` install:
 *
 *   <product>-cli-<version>-<os>-<arch>/
 *     bin/<command>          launcher (bin/<command>.cmd on Windows)
 *     runtime/node, runtime/pnpm   the bundled Node and pnpm the desktop packaging prepared
 *     dsh/                   the packaged runtime tree (node_modules with @zerobounds/zb)
 *     release.json           product, version, platform, the update service and its pinned keys
 *
 * It reuses the trees `pnpm run package:desktop:<target>` prepares under
 * apps/desktop/.desktop-build/targets/<target>/, so run that first (release.mjs does).
 *
 *   node scripts/release/build-cli-bundle.mjs --version <v> --out <dir> [--target linux-x64] [--dry-run]
 */
import { execFileSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { releaseConfig } from './release-config.mjs'

const ROOT = resolve(import.meta.dirname, '../..')
const TARGETS = { 'linux-x64': ['linux', 'x64'], 'linux-arm64': ['linux', 'arm64'], 'darwin-arm64': ['darwin', 'arm64'],
  'darwin-x64': ['darwin', 'x64'], 'win-x64': ['windows', 'x64'] }

const POSIX_LAUNCHER = `#!/bin/sh
# Run the bundled CLI. Resolves symlinks (~/.local/bin/<command> -> .../current/bin/<command>).
set -e
self=$0
while [ -L "$self" ]; do
  dir=$(CDPATH= cd -- "$(dirname -- "$self")" && pwd -P)
  target=$(readlink "$self")
  case "$target" in /*) self=$target ;; *) self=$dir/$target ;; esac
done
root=$(CDPATH= cd -- "$(dirname -- "$self")/.." && pwd -P)
exec "$root/runtime/node/bin/node" --expose-internals "$root/dsh/node_modules/@zerobounds/zb/lib/bin.js" "$@"
`
const WINDOWS_LAUNCHER = '@echo off\r\n"%~dp0..\\runtime\\node\\node.exe" --expose-internals "%~dp0..\\dsh\\node_modules\\@zerobounds\\zb\\lib\\bin.js" %*\r\n'

/**
 * @param {{ version: string, out: string, target: string, dryRun: boolean, log?: (line: string) => void }} options
 * @returns {string} path of the archive.
 */
export function buildCliBundle({ version, out, target, dryRun, log = console.log }) {
  const platform = TARGETS[target]
  if (platform === undefined) throw new Error(`release: unknown target ${target}`)
  const [os, arch] = platform
  const config = releaseConfig()
  const build = join(ROOT, 'apps/desktop/.desktop-build/targets', target)
  const dsh = join(build, 'dsh')
  const runtime = join(build, 'runtime/primary-runtime/dependencies')
  for (const path of [join(dsh, 'node_modules/@zerobounds/zb/lib/bin.js'), join(runtime, 'node')]) {
    if (!existsSync(path)) throw new Error(`release: ${path} is missing; run the desktop packaging for ${target} first`)
  }
  const name = `${config.product}-cli-${version}-${os}-${arch}`
  const archive = join(out, `${name}.${os === 'windows' ? 'zip' : 'tar.gz'}`)
  log(`cli bundle: ${archive} from ${build}`)
  const stage = join(out, '.stage', name)
  rmSync(join(out, '.stage'), { recursive: true, force: true })
  mkdirSync(join(stage, 'bin'), { recursive: true })
  cpSync(dsh, join(stage, 'dsh'), { recursive: true, verbatimSymlinks: true })
  cpSync(join(runtime, 'node'), join(stage, 'runtime/node'), { recursive: true, verbatimSymlinks: true })
  if (existsSync(join(runtime, 'pnpm'))) cpSync(join(runtime, 'pnpm'), join(stage, 'runtime/pnpm'), { recursive: true, verbatimSymlinks: true })
  if (os === 'windows') writeFileSync(join(stage, 'bin', `${config.command}.cmd`), WINDOWS_LAUNCHER)
  else {
    writeFileSync(join(stage, 'bin', config.command), POSIX_LAUNCHER)
    chmodSync(join(stage, 'bin', config.command), 0o755)
  }
  writeFileSync(join(stage, 'release.json'), `${JSON.stringify({
    type: 'cli-bundle', format: 1, product: config.product, productName: config.productName, command: config.command,
    version, os, arch, updateUrl: config.updateUrl, publicKeys: config.publicKeys,
  }, null, 2)}\n`)
  if (dryRun) log('cli bundle: --dry-run still builds the archive locally; nothing is uploaded')
  rmSync(archive, { force: true })
  if (os === 'windows') execFileSync('zip', ['-qr', archive, name], { cwd: join(out, '.stage') })
  else execFileSync('tar', ['--owner=0', '--group=0', '--numeric-owner', '-czf', archive, '-C', join(out, '.stage'), name])
  rmSync(join(out, '.stage'), { recursive: true, force: true })
  return archive
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { version: { type: 'string' }, out: { type: 'string' }, target: { type: 'string', default: 'linux-x64' },
    'dry-run': { type: 'boolean', default: false } } })
  if (!values.version || !values.out) throw new Error('usage: build-cli-bundle.mjs --version <v> --out <dir> [--target linux-x64] [--dry-run]')
  mkdirSync(values.out, { recursive: true })
  buildCliBundle({ version: values.version, out: resolve(values.out), target: values.target, dryRun: values['dry-run'] })
}
