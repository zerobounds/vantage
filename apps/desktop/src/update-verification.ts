/**
 * Signature gate for desktop updates. electron-updater's own checks (HTTPS and the sha512 in an
 * unsigned yml) do not stop a compromised update server; this gate does:
 *
 * 1. Before a check, it downloads the channel's signed feed, verifies the update service's timestamp
 *    and the offline release signature against the pinned Ed25519 keys, refuses an expired feed and
 *    one older than the floor (the newest serial seen on any channel, and the floor sealed into the
 *    build), and decides locally (from a random install id that is never sent) which release this
 *    install is offered, refusing downgrades unless the current version was pulled and the target
 *    is marked as a rollback.
 * 2. electron-updater is then pointed at metadata for exactly that version; every file it lists
 *    must be a service download URL of that version, and the one for this platform must have the
 *    signed file name, size, sha512 and blockmap size before a download starts.
 * 3. After the download, the file's SHA-512 and SHA-256 are computed here and must equal the
 *    signed feed's before installation is allowed.
 */

import { createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { UpdateInfo } from 'electron-updater'
import {
  artifactIdFor, fetchFeed, readInstallId, selectRelease, serialFloor, UpdateVerificationError,
  type FeedChannel, type FeedSelection, type FetchLike, type KeySet, type UpdateFloor,
} from '@zerobounds/zb/update-feed'
import type { DesktopUpdateChannel } from './update-channel.ts'

/** The verified target of one check. */
export interface DesktopUpdateTarget {
  readonly version: string
  /** electron-updater generic feed URL pinned to this version. */
  readonly feedUrl: string
  /** Channel name electron-updater uses for the metadata file name (`<channel>-linux.yml`). */
  readonly feedChannel: FeedChannel
  readonly rollback: boolean
  readonly selection: FeedSelection
}

/** What the update coordinator needs from the signature gate. */
export interface DesktopUpdateVerifier {
  /**
   * Fetch and verify the signed feed and choose this install's target.
   * @param currentVersion - installed version.
   * @param channel - selected channel (`nightly` is served as `beta`).
   * @returns the target, or undefined when up to date.
   */
  select(currentVersion: string, channel: DesktopUpdateChannel): Promise<DesktopUpdateTarget | undefined>
  /**
   * Compare electron-updater's metadata with the signed target.
   * @param info - metadata electron-updater read.
   * @param target - the verified target.
   */
  checkInfo(info: UpdateInfo, target: DesktopUpdateTarget): void
  /**
   * Hash a downloaded file and compare it with the signed target.
   * @param file - downloaded update file.
   * @param target - the verified target.
   */
  checkFile(file: string, target: DesktopUpdateTarget): Promise<void>
}

/**
 * Feed channel for a desktop channel.
 * @param channel - desktop channel setting.
 * @returns the update service channel.
 */
export function feedChannelOf(channel: DesktopUpdateChannel): FeedChannel {
  return channel === 'stable' ? 'stable' : 'beta'
}

/** Options for {@link createDesktopUpdateVerifier}. */
export interface DesktopUpdateVerifierOptions {
  readonly baseUrl: string
  /** Pinned key set sealed into the build (see update-feed.ts). */
  readonly keys: KeySet
  /** Floor sealed into the build, if any. */
  readonly floor?: UpdateFloor | undefined
  readonly product: string
  /** Directory for the install id, the serial floor and rotated keys (userData). */
  readonly stateDirectory: string
  readonly fetch: FetchLike
  /** User-Agent of the feed request (default `<product>-desktop/<version>`). */
  readonly userAgent?: (currentVersion: string) => string
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  /** Epoch milliseconds, for expiry checks. */
  readonly now?: () => number
}

/**
 * Create the signature gate.
 * @param options - service root, pinned keys, product slug, state directory and fetch.
 * @returns the verifier.
 */
export function createDesktopUpdateVerifier(options: DesktopUpdateVerifierOptions): DesktopUpdateVerifier {
  if (options.keys.release.length === 0 || options.keys.timestamp.length === 0) throw new Error('desktop update: no pinned public keys')
  const platform = options.platform ?? process.platform
  const artifactId = artifactIdFor('desktop', platform, options.arch)
  // One floor for every channel (the service's serial is global); the old per-channel file is folded in.
  const floor = serialFloor(join(options.stateDirectory, 'update-floor.json'), {
    build: options.floor, legacy: [join(options.stateDirectory, 'update-feed-serials.json')],
  })
  const base = options.baseUrl.endsWith('/') ? options.baseUrl : `${options.baseUrl}/`
  const downloadPath = (version: string) => new URL(`download/${encodeURIComponent(version)}/`, base).href
  return {
    async select(currentVersion, channel) {
      if (artifactId === undefined) return undefined
      const feedChannel = feedChannelOf(channel)
      const feed = await fetchFeed({
        baseUrl: base, channel: feedChannel, product: options.product, fetch: options.fetch,
        trust: { keys: options.keys, keysFile: join(options.stateDirectory, 'update-keys.json'), floor, buildFloor: options.floor,
          ...(options.now ? { now: options.now } : {}) },
        userAgent: options.userAgent?.(currentVersion) ?? `${options.product}-desktop/${currentVersion}`,
      })
      const installId = readInstallId(join(options.stateDirectory, 'update-install-id'))
      const selection = selectRelease(feed, { current: currentVersion, installId, artifactId })
      if (selection === undefined) return undefined
      return {
        version: selection.release.version, rollback: selection.rollback, feedChannel, selection,
        feedUrl: new URL(`desktop/v/${encodeURIComponent(selection.release.version)}/`, base).href,
      }
    },
    checkInfo(info, target) {
      const expected = target.selection.artifact
      if (info.version !== target.version) throw new UpdateVerificationError(`desktop update: metadata names ${info.version}, the signed feed ${target.version}`)
      const prefix = downloadPath(target.version)
      const signedFiles = new Map(target.selection.release.artifacts.filter(a => a.kind === 'desktop').map(a => [a.name, a]))
      let matched = 0
      for (const file of info.files) {
        // Every file must be this service's download URL for exactly this version (no other host, path, query).
        let url: URL
        try { url = new URL(file.url, base) } catch { throw new UpdateVerificationError('desktop update: metadata lists an invalid file URL') }
        const name = url.href.startsWith(prefix) ? decodeURIComponent(url.href.slice(prefix.length)) : ''
        if (name === '' || name.includes('/') || url.search !== '' || url.hash !== '' || `${prefix}${encodeURIComponent(name)}` !== url.href) {
          throw new UpdateVerificationError('desktop update: metadata lists a file outside the update service')
        }
        if (name === expected.name) {
          const blockMapSize = file.blockMapSize ?? undefined
          if (file.sha512 !== expected.sha512 || file.size !== expected.size || blockMapSize !== expected.blockmap_size) {
            throw new UpdateVerificationError('desktop update: metadata does not match the signed feed')
          }
          matched++
          continue
        }
        // macOS metadata names both architectures; the other one must be a signed file of the same release.
        const other = signedFiles.get(name)
        if (platform !== 'darwin' || other === undefined || other.os !== 'darwin' || file.sha512 !== other.sha512 || file.size !== other.size) {
          throw new UpdateVerificationError('desktop update: metadata lists files the signed feed does not')
        }
      }
      if (matched !== 1) throw new UpdateVerificationError('desktop update: metadata lists files the signed feed does not')
    },
    async checkFile(file, target) {
      const expected = target.selection.artifact
      const sha512 = createHash('sha512')
      const sha256 = createHash('sha256')
      let size = 0
      for await (const chunk of createReadStream(file)) {
        const bytes = chunk as Buffer
        size += bytes.length
        sha512.update(bytes)
        sha256.update(bytes)
      }
      if (size !== expected.size || sha512.digest('base64') !== expected.sha512 || sha256.digest('hex') !== expected.sha256) {
        throw new UpdateVerificationError('desktop update: the downloaded file does not match the signed feed')
      }
    },
  }
}
