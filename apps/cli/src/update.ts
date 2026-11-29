/**
 * `zb update`: check the signed release feed and install a newer CLI over an install.sh /
 * install.ps1 installation. Nothing is installed unless the feed verifies against a pinned key and
 * the download matches the feed's size and SHA-256. Downgrades are refused unless the installed
 * version was pulled and the feed marks an older release as its rollback target.
 *
 * Installation layout (made by install.sh): `<data>/cli/<version>/` per version, `<data>/cli/current`
 * a symlink to the active one, `<data>/cli/install.json`, and `~/.local/bin/<command>` linking to
 * `current/bin/<command>`. On Windows `current.txt` and the `<data>\bin\<command>.cmd` shim take the
 * symlink's place.
 * @module @zerobounds/zb/update
 */

import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { accessSync, constants, createWriteStream, existsSync, readFileSync, statSync } from 'node:fs'
import { mkdir, open, readdir, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { promisify } from 'node:util'
import { resolveCliUpdateConfig, type CliUpdateConfig } from './update-config.ts'
import {
  artifactIdFor, compareVersions, downloadUrl, fetchFeed, readInstallId, selectRelease, serialFloor, UpdateVerificationError,
  type FeedChannel, type FeedSelection, type FetchLike,
} from './update-feed.ts'

/** Cached result of the last check, read at startup for the notice. */
export interface UpdateCheckState {
  /** Epoch ms of the last attempted check. */
  lastCheck?: number
  /** Newest version offered to this install at the last check, if newer than the installed one. */
  latest?: string | null
  channel?: FeedChannel
  /** Epoch ms the notice was last printed. */
  noticeShownAt?: number
}

/**
 * Read the check cache; a missing or damaged file reads as empty.
 * @param stateDir - `$DSH_HOME/update`.
 * @returns the cached state.
 */
export function readCheckState(stateDir: string): UpdateCheckState {
  try {
    const value: unknown = JSON.parse(readFileSync(join(stateDir, 'check.json'), 'utf8'))
    return typeof value === 'object' && value !== null ? value as UpdateCheckState : {}
  } catch { return {} }
}

/**
 * Write the check cache atomically.
 * @param stateDir - `$DSH_HOME/update`.
 * @param state - new state (merged over the current one).
 */
export async function writeCheckState(stateDir: string, state: UpdateCheckState): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 })
  const file = join(stateDir, 'check.json')
  const temporary = `${file}.${process.pid}.tmp`
  await writeFile(temporary, `${JSON.stringify({ ...readCheckState(stateDir), ...state })}\n`, { mode: 0o600 })
  await rename(temporary, file)
}

interface Installation {
  readonly cliRoot: string
  readonly channel: FeedChannel
}

/**
 * The installer-managed installation this bundle belongs to, if any.
 * @param config - resolved configuration.
 * @returns the installation, or undefined for a source checkout or a hand-copied bundle.
 */
export function managedInstallation(config: CliUpdateConfig): Installation | undefined {
  if (config.bundle === undefined) return undefined
  const cliRoot = dirname(config.bundle.root)
  try {
    const info = JSON.parse(readFileSync(join(cliRoot, 'install.json'), 'utf8')) as Record<string, unknown>
    if (info.format !== 1 || (info.channel !== 'stable' && info.channel !== 'beta')) return undefined
    return { cliRoot, channel: info.channel }
  } catch { return undefined }
}

/** Dependencies replaceable in tests. */
export interface UpdateDependencies {
  readonly fetch?: FetchLike
  readonly out?: (line: string) => void
  readonly err?: (line: string) => void
  readonly now?: () => number
}

interface CheckOutcome {
  readonly channel: FeedChannel
  readonly selection: FeedSelection | undefined
}

/**
 * Check the feed for this install and remember the result for the startup notice.
 * @param config - resolved configuration (updates must be configured).
 * @param channel - channel to check.
 * @param deps - fetch and clock.
 * @returns the selection, or undefined when up to date.
 */
export async function checkForUpdate(config: CliUpdateConfig, channel: FeedChannel, deps: UpdateDependencies = {}): Promise<CheckOutcome> {
  if (config.updateUrl === undefined) throw new Error('update: updates are not configured in this build')
  const artifactId = artifactIdFor('cli')
  if (artifactId === undefined) throw new Error(`update: no ${config.productName} builds for ${process.platform}-${process.arch}`)
  // One floor for every channel: the service's serial is global. install.sh / install.ps1 write the same file.
  const floor = serialFloor(join(config.stateDir, 'floor.json'), { build: config.floor, legacy: [join(config.stateDir, 'serials.json')] })
  const feed = await fetchFeed({
    baseUrl: config.updateUrl, channel, product: config.product,
    trust: { keys: config.keys, keysFile: join(config.stateDir, 'keys.json'), floor, buildFloor: config.floor, ...(deps.now ? { now: deps.now } : {}) },
    userAgent: `${config.product}-cli/${config.version} (${process.platform}; ${process.arch})`, ...(deps.fetch ? { fetch: deps.fetch } : {}),
  })
  const installId = readInstallId(join(config.stateDir, 'install-id'))
  const selection = selectRelease(feed, { current: config.version, installId, artifactId })
  await writeCheckState(config.stateDir, { lastCheck: (deps.now ?? Date.now)(), latest: selection?.release.version ?? null, channel })
  return { channel, selection }
}

async function download(
  url: string, file: string, expected: { size: number; sha256: string }, fetcher: FetchLike, agent: string,
): Promise<void> {
  const response = await fetcher(url, { headers: { 'User-Agent': agent }, signal: AbortSignal.timeout(30 * 60_000) })
  if (!response.ok || response.body === null) throw new Error(`update: download failed (${response.status})`)
  const hash = createHash('sha256')
  let size = 0
  const counted = Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>).map((chunk: Buffer) => {
    size += chunk.length
    if (size > expected.size) throw new UpdateVerificationError('update: the download is larger than the signed release list says')
    hash.update(chunk)
    return chunk
  })
  await pipeline(counted, createWriteStream(file, { mode: 0o600 }))
  if (size !== expected.size || hash.digest('hex') !== expected.sha256) {
    throw new UpdateVerificationError('update: the download does not match the signed release list (size or SHA-256)')
  }
}

function executableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    if (process.platform !== 'win32') accessSync(path, constants.X_OK)
    return true
  } catch { return false }
}

/**
 * The tar to unpack updates with, never one found through the current directory or a relative PATH
 * entry: `%SystemRoot%\System32\tar.exe` on Windows (shipped since Windows 10 1803), `/usr/bin/tar`
 * or `/bin/tar` elsewhere, and otherwise the first absolute PATH entry (other than the current
 * directory) holding an executable `tar`.
 * @param platform - Node platform.
 * @param env - environment (SystemRoot / windir, PATH).
 * @param cwd - current directory, never searched.
 * @returns absolute path of tar.
 */
export function trustedTar(
  platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd(),
): string {
  if (platform === 'win32') {
    const root = env.SystemRoot ?? env.SYSTEMROOT ?? env.windir ?? env.WINDIR ?? ''
    const tar = win32.join(root, 'System32', 'tar.exe')
    if (/^[A-Za-z]:\\/u.test(root) && win32.isAbsolute(root) && executableFile(tar)) return tar
    throw new Error('update: %SystemRoot%\\System32\\tar.exe was not found')
  }
  for (const candidate of ['/usr/bin/tar', '/bin/tar']) if (executableFile(candidate)) return candidate
  const here = resolve(cwd)
  for (const entry of (env.PATH ?? '').split(':')) {
    if (entry === '' || !isAbsolute(entry) || resolve(entry) === here) continue
    const candidate = join(entry, 'tar')
    if (executableFile(candidate)) return candidate
  }
  throw new Error('update: no tar found in /usr/bin, /bin or an absolute PATH entry')
}

async function withLock<T>(cliRoot: string, work: () => Promise<T>): Promise<T> {
  const lock = join(cliRoot, '.update.lock')
  let handle
  try { handle = await open(lock, 'wx') } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      const age = Date.now() - Number((await readFile(lock, 'utf8').catch(() => '0')).trim() || 0)
      if (age < 10 * 60_000) throw new Error('update: another update is running')
      await unlink(lock)
      handle = await open(lock, 'wx')
    } else throw error
  }
  try {
    await handle.writeFile(String(Date.now()))
    await handle.close()
    return await work()
  } finally { await rm(lock, { force: true }) }
}

/**
 * Download, verify and activate the selected release.
 * @param config - resolved configuration.
 * @param installation - the managed installation.
 * @param selection - verified selection.
 * @param deps - fetch and output.
 * @returns the activated version directory.
 */
export async function applyUpdate(
  config: CliUpdateConfig, installation: Installation, selection: FeedSelection, deps: UpdateDependencies = {},
): Promise<string> {
  const { release, artifact } = selection
  const say = deps.out ?? ((line: string) => { process.stdout.write(`${line}\n`) })
  return withLock(installation.cliRoot, async () => {
    const temporary = join(installation.cliRoot, `.download-${process.pid}-${artifact.name}`)
    const stage = join(installation.cliRoot, `.staging-${process.pid}`)
    try {
      say(`Downloading ${artifact.name} (${(artifact.size / 1e6).toFixed(1)} MB)`)
      await download(downloadUrl(config.updateUrl as string, release.version, artifact.name), temporary, artifact, deps.fetch ?? fetch,
        `${config.product}-cli/${config.version} (${process.platform}; ${process.arch})`)
      await rm(stage, { recursive: true, force: true })
      await mkdir(stage, { recursive: true })
      await promisify(execFile)(trustedTar(), ['--no-same-owner', artifact.name.endsWith('.zip') ? '-xf' : '-xzf', temporary, '-C', stage], { windowsHide: true })
      const entries = await readdir(stage)
      const top = entries.length === 1 ? join(stage, entries[0] as string) : undefined
      const launcher = process.platform === 'win32' ? `${config.command}.cmd` : config.command
      if (top === undefined || !existsSync(join(top, 'bin', launcher))) throw new UpdateVerificationError(`update: the archive does not contain bin/${launcher}`)
      const manifest = JSON.parse(await readFile(join(top, 'release.json'), 'utf8')) as Record<string, unknown>
      if (manifest.version !== release.version || manifest.product !== config.product) {
        throw new UpdateVerificationError('update: the archive is for another product or version')
      }
      const target = join(installation.cliRoot, release.version)
      await rm(target, { recursive: true, force: true })
      await rename(top, target)
      if (process.platform === 'win32') {
        await writeFile(join(installation.cliRoot, 'current.txt'), release.version)
        const shim = join(dirname(installation.cliRoot), 'bin', `${config.command}.cmd`)
        await mkdir(dirname(shim), { recursive: true })
        await writeFile(shim, `@echo off\r\n"${join(target, 'bin', launcher)}" %*\r\n`)
      } else {
        const link = join(installation.cliRoot, `.current-${process.pid}`)
        await rm(link, { force: true })
        await symlink(release.version, link)
        await rename(link, join(installation.cliRoot, 'current'))
      }
      // Keep the new version and the one it replaced; older versions go.
      const keep = new Set([release.version, config.version])
      for (const name of await readdir(installation.cliRoot)) {
        if (name.startsWith('.') || keep.has(name) || !/^\d+\.\d+\.\d+/u.test(name)) continue
        await rm(join(installation.cliRoot, name), { recursive: true, force: true })
      }
      return target
    } finally {
      await rm(temporary, { force: true })
      await rm(stage, { recursive: true, force: true })
    }
  })
}

const HELP = (command: string) => `Usage:
  ${command} update [--check] [--channel stable|beta] [--yes]

Checks the signed release list and installs a newer ${command} (installs made by install.sh or
install.ps1 only). --check only reports. --channel switches channels and remembers the choice.
Set ${command.toUpperCase().replaceAll('-', '_')}_NO_UPDATE_CHECK=1 to turn off the daily "update available" notice.`

/**
 * Run `zb update`.
 * @param args - arguments after `update`.
 * @param deps - fetch, output and clock.
 * @param config - resolved configuration.
 * @returns process exit code.
 */
export async function runUpdate(
  args: readonly string[], deps: UpdateDependencies = {}, config: CliUpdateConfig = resolveCliUpdateConfig(),
): Promise<number> {
  const out = deps.out ?? ((line: string) => { process.stdout.write(`${line}\n`) })
  const err = deps.err ?? ((line: string) => { process.stderr.write(`${line}\n`) })
  const cmd = config.command
  if (args.includes('-h') || args.includes('--help')) { out(HELP(cmd)); return 0 }
  const background = args.includes('--background-check')
  const channelArg = args.includes('--channel') ? args[args.indexOf('--channel') + 1] : undefined
  const unknown = args.filter((a, i) => !['--check', '--yes', '-y', '--channel', '--background-check'].includes(a) && args[i - 1] !== '--channel')
  if (unknown.length > 0 || (channelArg !== undefined && channelArg !== 'stable' && channelArg !== 'beta')) {
    err(`${cmd}: unknown update option ${unknown[0] ?? channelArg ?? ''}\n${HELP(cmd)}`)
    return 2
  }
  if (config.updateUrl === undefined) {
    if (!background) out(`Updates are not configured in this build of ${cmd} (${config.version}).`)
    return background ? 0 : 1
  }
  const installation = managedInstallation(config)
  const channel = (channelArg ?? installation?.channel ?? 'stable') as FeedChannel
  let outcome: CheckOutcome
  try {
    outcome = await checkForUpdate(config, channel, deps)
  } catch (error) {
    if (background) {
      // Try again in an hour rather than tomorrow.
      await writeCheckState(config.stateDir, { lastCheck: (deps.now ?? Date.now)() - 23 * 3_600_000 }).catch(() => undefined)
      return 0
    }
    err(`${cmd}: ${error instanceof UpdateVerificationError ? 'refusing the update: ' : ''}${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  if (background) return 0
  const { selection } = outcome
  if (selection === undefined) {
    out(`${config.productName} ${config.version} is up to date (${channel}).`)
    if (installation !== undefined && channelArg !== undefined && channelArg !== installation.channel) {
      await rememberChannel(installation, channelArg)
    }
    return 0
  }
  const verb = selection.rollback ? `rolls back to ${selection.release.version} (${config.version} was withdrawn)` : `${selection.release.version} is available`
  if (args.includes('--check')) {
    out(`${config.productName} ${config.version} (${channel}): ${verb}. Run "${cmd} update" to install it.`)
    return 0
  }
  if (installation === undefined) {
    out(`${config.productName} ${selection.release.version} is available (you have ${config.version}).`)
    out(`This copy of ${cmd} was not installed by the installer, so it cannot replace itself. Install the new version with:`)
    out(process.platform === 'win32' ? `  irm ${config.updateUrl}install.ps1 | iex` : `  curl -fsSL ${config.updateUrl}install.sh | sh`)
    return 1
  }
  try {
    await applyUpdate(config, installation, selection, deps)
  } catch (error) {
    err(`${cmd}: ${error instanceof UpdateVerificationError ? 'refusing the update: ' : 'update failed: '}${error instanceof Error ? error.message : String(error)}`)
    return 1
  }
  if (channelArg !== undefined && channelArg !== installation.channel) await rememberChannel(installation, channelArg)
  await writeCheckState(config.stateDir, { latest: null })
  out(`Updated ${cmd} ${config.version} -> ${selection.release.version}${selection.rollback ? ' (rollback)' : ''}.`)
  return 0
}

async function rememberChannel(installation: Installation, channel: FeedChannel): Promise<void> {
  const file = join(installation.cliRoot, 'install.json')
  const info = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>
  await writeFile(file, `${JSON.stringify({ ...info, channel })}\n`)
}

/**
 * Whether a version sorts after another.
 * @param candidate - offered version.
 * @param current - installed version.
 * @returns true when candidate is newer.
 */
export const isNewer = (candidate: string, current: string): boolean => compareVersions(candidate, current) > 0
