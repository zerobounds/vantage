/**
 * Signature gate for desktop updates. electron-updater's own checks (HTTPS and the sha512 in an
 * unsigned yml) do not stop a compromised update server; this gate does:
 *
 * 1. Before a check, it downloads the channel's signed feed, verifies it against the pinned
 *    Ed25519 keys, refuses an older serial than one already seen, and decides locally (from a random
 *    install id that is never sent) which release this install is offered, refusing downgrades
 *    unless the current version was pulled and the target is marked as a rollback.
 * 2. electron-updater is then pointed at metadata for exactly that version; its version, file name,
 *    size and sha512 must equal the signed feed's before a download starts.
 * 3. After the download, the file's SHA-512 and SHA-256 are computed here and must equal the
 *    signed feed's before installation is allowed.
 */

import { createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import type { UpdateInfo } from 'electron-updater'
import {
  artifactIdFor, fetchFeed, parsePublicKeys, readInstallId, selectRelease, serialStore, UpdateVerificationError,
  type FeedChannel, type FeedSelection, type FetchLike,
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
  readonly publicKeys: readonly string[]
  readonly product: string
  /** Directory for the install id and the last seen feed serials (userData). */
  readonly stateDirectory: string
  readonly fetch: FetchLike
  readonly platform?: NodeJS.Platform
  readonly arch?: string
}

/**
 * Create the signature gate.
 * @param options - service root, pinned keys, product slug, state directory and fetch.
 * @returns the verifier.
 */
export function createDesktopUpdateVerifier(options: DesktopUpdateVerifierOptions): DesktopUpdateVerifier {
  const keys = parsePublicKeys(options.publicKeys)
  if (keys.length === 0) throw new Error('desktop update: no pinned public keys')
  const artifactId = artifactIdFor('desktop', options.platform, options.arch)
  const serials = serialStore(join(options.stateDirectory, 'update-feed-serials.json'))
  const base = options.baseUrl.endsWith('/') ? options.baseUrl : `${options.baseUrl}/`
  return {
    async select(currentVersion, channel) {
      if (artifactId === undefined) return undefined
      const feedChannel = feedChannelOf(channel)
      const feed = await fetchFeed({
        baseUrl: base, channel: feedChannel, product: options.product, keys, fetch: options.fetch,
        userAgent: `${options.product}-desktop/${currentVersion}`, minimumSerial: serials.get(feedChannel),
      })
      serials.set(feedChannel, feed.serial)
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
      const files = info.files.filter(file => decodeURIComponent(new URL(file.url, base).pathname.split('/').at(-1) ?? '') === expected.name)
      if (files.length !== 1 || info.files.length !== 1) throw new UpdateVerificationError('desktop update: metadata lists files the signed feed does not')
      const [file] = files
      if (file?.sha512 !== expected.sha512 || file.size !== expected.size || (file.blockMapSize ?? undefined) !== expected.blockmap_size) {
        throw new UpdateVerificationError('desktop update: metadata does not match the signed feed')
      }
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
