import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { desktopCiVersion } from '../scripts/desktop-ci-version.mjs'
import { desktopBuildVersionPrefix } from '../scripts/desktop-build-version.mjs'
import { createElectronBuilderConfig } from '../scripts/electron-builder-config.mjs'

it.each(['nightly', 'stable'] as const)('resolves every CI version mode independently of %s', (channel) => {
  const now = new Date('2026-11-03T00:00:00Z')
  for (const version of ['1.2.3', '1.2.3-alpha.1', '1.2.3-rc.1']) {
    const env = { DSH_DESKTOP_UPDATE_CHANNEL: channel, GITHUB_RUN_NUMBER: '7', GITHUB_RUN_ATTEMPT: '2' }
    const generated = `${desktopBuildVersionPrefix(version)}20261103.7.2`
    expect(desktopCiVersion({ ...env, PACKAGE_VERSION_MODE: 'follow-dsh' }, version, now)).toBe(version)
    for (const preset of ['test', 'production']) {
      expect(desktopCiVersion({ ...env, DSH_PACKAGING_PRESET: preset, PACKAGE_VERSION_MODE: 'build-number' }, version, now)).toBe(generated)
    }
    expect(desktopCiVersion({ ...env, PACKAGE_VERSION_MODE: 'product' }, version, now)).toBe(version)
    expect(desktopCiVersion({ ...env, PACKAGE_VERSION_MODE: 'auto' }, version, now)).toBe(generated)
    expect(desktopCiVersion({ ...env, PACKAGE_VERSION_MODE: 'manual', PACKAGE_BUILD_VERSION: generated }, version, now)).toBe(generated)
    expect(desktopCiVersion({ ...env, PACKAGE_VERSION_MODE: 'default', DSH_PACKAGING_PRESET: 'production' }, version, now)).toBe(version)
    expect(desktopCiVersion({ ...env, PACKAGE_VERSION_MODE: 'default', DSH_PACKAGING_PRESET: 'test' }, version, now)).toBe(generated)
    expect(() => desktopCiVersion({ ...env, PACKAGE_VERSION_MODE: 'manual', PACKAGE_BUILD_VERSION: 'invalid' }, version, now)).toThrow('Invalid build version')
  }
})

const publicKey = () => Buffer.from(generateKeyPairSync('ed25519').publicKey.export({ format: 'jwk' }).x as string, 'base64url').toString('base64')
const TEST_KEY = publicKey()
const TIMESTAMP_KEY = publicKey()

it.each(['arm64', 'x64'] as const)('embeds stable in a prerelease macOS %s package and provider', (arch) => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
  const version = `${desktopBuildVersionPrefix(manifest.version)}20261103.1`
  const config = createElectronBuilderConfig({
    DSH_DESKTOP_APP_ID: 'com.example.channel-test',
    DSH_DESKTOP_AUTO_UPDATE_ENV: 'production',
    DSH_DESKTOP_UPDATE_CHANNEL: 'stable',
    DSH_DESKTOP_BUILD_VERSION: version,
    ZB_DESKTOP_UPDATE_URL: `https://updates.example.com/zb/mac-${arch}`,
    ZB_UPDATE_PUBLIC_KEYS: TEST_KEY,
    ZB_UPDATE_TIMESTAMP_KEYS: TIMESTAMP_KEY,
    DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'Example Company (TEAMID1234)',
    DSH_DESKTOP_MACOS_TEAM_ID: 'TEAMID1234',
    APPLE_KEYCHAIN_PROFILE: 'channel-test',
  }, 'darwin', arch)
  expect(config.extraMetadata).toMatchObject({ version, dshDesktopUpdateChannel: 'stable' })
  expect(config.extraMetadata).toMatchObject({ zbDesktopUpdateFeedUrl: `https://updates.example.com/zb/mac-${arch}/`, zbDesktopUpdatePublicKeys: [TEST_KEY] })
  expect(config.publish).toEqual([{ provider: 'generic', url: `https://updates.example.com/zb/mac-${arch}/`, channel: 'stable' }])
})

it('accepts a stable prerelease in an unsigned Windows x64 configuration', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
  const version = `${desktopBuildVersionPrefix(manifest.version)}20261103.1`
  const config = createElectronBuilderConfig({
    DSH_DESKTOP_APP_ID: 'com.example.channel-test',
    DSH_DESKTOP_AUTO_UPDATE_ENV: 'production',
    DSH_DESKTOP_UPDATE_CHANNEL: 'stable',
    DSH_DESKTOP_BUILD_VERSION: version,
    DSH_DESKTOP_MANDATORY_UPDATE_PROD_ORIGIN: 'https://policy.example.com',
    DSH_DESKTOP_UNSIGNED: '1',
  }, 'win32', 'x64')
  expect(config.extraMetadata).toMatchObject({ version })
  expect(config.publish).toBeNull()
})

it('builds Linux packages branded, unsigned, with updates off and the dsh tree unpacked for the bundled Node', () => {
  const config = createElectronBuilderConfig({ DSH_DESKTOP_UNSIGNED: '1' }, 'linux', 'x64')
  expect(config).toMatchObject({
    appId: 'org.zerobounds.harness',
    productName: 'Zerobounds Harness',
    protocols: [{ name: 'Zerobounds Harness', schemes: ['zb-harness'] }],
    publish: null,
    linux: { target: ['AppImage', 'tar.gz'], executableName: 'zerobounds-harness', category: 'Development' },
  })
  expect(config.copyright).toContain('Based on DeepSeek Harness (MIT), © DeepSeek')
  expect(config.artifactName).toMatch(/^zerobounds-harness-/u)
  expect(config.extraMetadata).toMatchObject({ zbDesktopUpdateFeedUrl: '', dshDesktopUpdateChannel: 'nightly' })
  expect(config.extraMetadata).not.toHaveProperty('dshMandatoryUpdatePolicy')
  expect(config.extraResources).toEqual(expect.arrayContaining([expect.objectContaining({ to: 'dsh' }), expect.objectContaining({ to: 'dsh/node_modules' })]))
  expect(config.files).not.toEqual(expect.arrayContaining([expect.objectContaining({ to: 'dsh' })]))
  expect(() => createElectronBuilderConfig({ DSH_DESKTOP_UNSIGNED: '1', ZB_DESKTOP_UPDATE_URL: 'http://updates.example.com/' }, 'linux', 'x64'))
    .toThrow('ZB_DESKTOP_UPDATE_URL')
})

it('refuses an update feed without pinned public keys and seals both together', () => {
  expect(() => createElectronBuilderConfig({ DSH_DESKTOP_UNSIGNED: '1', ZB_DESKTOP_UPDATE_URL: 'https://updates.example.com/' }, 'linux', 'x64'))
    .toThrow('ZB_UPDATE_PUBLIC_KEYS')
  expect(() => createElectronBuilderConfig({ DSH_DESKTOP_UNSIGNED: '1', ZB_DESKTOP_UPDATE_URL: 'https://updates.example.com/', ZB_UPDATE_PUBLIC_KEYS: 'short' }, 'linux', 'x64'))
    .toThrow('ZB_UPDATE_PUBLIC_KEYS')
  const base = { DSH_DESKTOP_UNSIGNED: '1', ZB_DESKTOP_UPDATE_URL: 'https://updates.example.com', ZB_UPDATE_PUBLIC_KEYS: TEST_KEY }
  expect(() => createElectronBuilderConfig(base, 'linux', 'x64')).toThrow('ZB_UPDATE_TIMESTAMP_KEYS')
  expect(() => createElectronBuilderConfig({ ...base, ZB_UPDATE_TIMESTAMP_KEYS: TEST_KEY }, 'linux', 'x64')).toThrow(/both as a release key/u)
  // A small-order point is not a usable key.
  expect(() => createElectronBuilderConfig({ ...base, ZB_UPDATE_PUBLIC_KEYS: 'AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=', ZB_UPDATE_TIMESTAMP_KEYS: TIMESTAMP_KEY }, 'linux', 'x64'))
    .toThrow(/small order/u)
  const config = createElectronBuilderConfig({ ...base, ZB_UPDATE_TIMESTAMP_KEYS: TIMESTAMP_KEY, ZB_UPDATE_PRODUCT: 'vantage',
    ZB_UPDATE_FLOOR_SERIAL: '12', ZB_UPDATE_FLOOR_CREATED_AT: '2026-11-28T00:00:00Z' }, 'linux', 'x64')
  expect(config.extraMetadata).toMatchObject({ zbDesktopUpdateFeedUrl: 'https://updates.example.com/', zbDesktopUpdatePublicKeys: [TEST_KEY], zbUpdateProduct: 'vantage',
    zbUpdateTimestampKeys: [TIMESTAMP_KEY], zbUpdateKeySerial: 0, zbUpdateKeyThreshold: 1, zbUpdateFloor: { serial: 12, created_at: '2026-11-28T00:00:00Z' } })
  expect(config.extraMetadata).not.toHaveProperty('zbAllowRemoteDebugging')
  expect(createElectronBuilderConfig({ DSH_DESKTOP_UNSIGNED: '1' }, 'linux', 'x64').extraMetadata).toMatchObject({ zbDesktopUpdatePublicKeys: [] })
  expect(createElectronBuilderConfig({ ...base, ZB_UPDATE_TIMESTAMP_KEYS: TIMESTAMP_KEY, ZB_DESKTOP_TEST_ALLOW_REMOTE_DEBUGGING: '1' }, 'linux', 'x64').extraMetadata)
    .toMatchObject({ zbAllowRemoteDebugging: true })
})

it('turns off the Electron fuses that let the environment or command line change what runs', () => {
  expect(createElectronBuilderConfig({ DSH_DESKTOP_UNSIGNED: '1' }, 'linux', 'x64').electronFuses).toEqual({
    runAsNode: true, enableNodeOptionsEnvironmentVariable: false, enableNodeCliInspectArguments: false,
    grantFileProtocolExtraPrivileges: false, onlyLoadAppFromAsar: true, enableEmbeddedAsarIntegrityValidation: false,
  })
  // ASAR integrity is validated where Electron supports it: macOS and Windows.
  expect(createElectronBuilderConfig({ DSH_DESKTOP_UNSIGNED: '1' }, 'win32', 'x64').electronFuses).toMatchObject({ enableEmbeddedAsarIntegrityValidation: true })
})
