import { readInstallerLocales, renderInstallerStrings } from './installer-locales.mjs'
import { officePackageDirectories } from '../../../scripts/libreoffice-packages.mjs'
import { checkKeyRoles, parseKeyList } from '../../../scripts/release/update-keys.mjs'
import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import {
  resolveDesktopAppId,
  resolveMacOSNotarizationEnvironment,
  resolveMacOSSigningEnvironment,
} from './desktop-release-environment.mjs'
import { notarizeMacOSDiskImageArtifact } from './notarize-macos-disk-images.mjs'
import { verifyMacOSDiskImageSignature, verifyMacOSSignatureAfterSign } from './verify-macos-signature.mjs'
import {
  createWindowsTokenSigner,
  installWindowsNsisBootstrapSigner,
  resolveWindowsUpdatePublisher,
  scrubWindowsSigningEnvironment,
} from './windows-sign.mjs'
import { resolveDesktopUpdateChannel } from '@deepseek-ai/dsh-desktop-publisher/desktop-auto-update-environment.mjs'
import { resolveDesktopBuildCommit } from './desktop-build-commit.mjs'
import { resolveDesktopBuildVersion } from './desktop-build-version.mjs'
import { desktopArtifactOutput, desktopTargetBuildPaths, resolveDesktopBuildTarget } from './desktop-build-paths.mjs'
import { installWindowsDirectoryInstaller } from './windows-directory-installer.mjs'
import { preserveWindowsRuntimeSignature, signWindowsCode } from './windows-runtime-signature.mjs'
import { prepareWindowsAsarUnpack, verifyWindowsAsarUnpack } from './windows-asar-unpack.mjs'
import { recordPackagingEvent } from './packaging-run.mjs'
import {
  resolveMacOSAppUpdateFeed,
  verifyMacOSAppUpdateConfig,
  writeMacOSAppUpdateConfig,
} from './macos-app-update-config.mjs'

/**
 * Resolve the optional Zerobounds update feed sealed into a build.
 * @param {NodeJS.ProcessEnv} env - Packaging environment.
 * @returns {string | undefined} HTTPS feed URL with a trailing slash, or undefined (updates off).
 */
export function resolveZeroboundsUpdateFeed(env) {
  const value = env.ZB_DESKTOP_UPDATE_URL?.trim() ?? ''
  if (value === '') return undefined
  let url
  try { url = new URL(value) } catch { throw new Error('desktop package: ZB_DESKTOP_UPDATE_URL must be an absolute HTTPS URL') }
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('desktop package: ZB_DESKTOP_UPDATE_URL must be an HTTPS URL without credentials, query, or fragment')
  }
  return url.href.endsWith('/') ? url.href : `${url.href}/`
}

/**
 * Resolve the Ed25519 public keys sealed next to the update feed. A feed without keys is refused:
 * the app never enables updates it cannot verify.
 * @param {NodeJS.ProcessEnv} env - Packaging environment.
 * @param {string | undefined} feed - Resolved feed, if any.
 * @returns {string[]} base64 raw 32-byte keys.
 */
export function resolveZeroboundsUpdateKeys(env, feed) {
  const keys = parseKeyList(env.ZB_UPDATE_PUBLIC_KEYS, 'desktop package: ZB_UPDATE_PUBLIC_KEYS')
  if (feed !== undefined && keys.length === 0) {
    throw new Error('desktop package: ZB_DESKTOP_UPDATE_URL needs ZB_UPDATE_PUBLIC_KEYS (the release signing public key)')
  }
  return feed === undefined ? [] : keys
}

/**
 * Resolve the rest of the sealed update trust: the update service's timestamp keys, the key-set
 * serial and rotation threshold, and the build floor (feeds older than it are refused).
 * @param {NodeJS.ProcessEnv} env - Packaging environment.
 * @param {string | undefined} feed - Resolved feed, if any.
 * @param {string[]} releaseKeys - Resolved release keys.
 * @returns {{ timestampKeys: string[], keySerial: number, keyThreshold: number, floor: { serial: number, created_at: string } } | undefined} sealed values, or undefined without a feed.
 */
export function resolveZeroboundsUpdateTrust(env, feed, releaseKeys) {
  if (feed === undefined) return undefined
  const timestampKeys = parseKeyList(env.ZB_UPDATE_TIMESTAMP_KEYS, 'desktop package: ZB_UPDATE_TIMESTAMP_KEYS')
  if (timestampKeys.length === 0) throw new Error('desktop package: ZB_DESKTOP_UPDATE_URL needs ZB_UPDATE_TIMESTAMP_KEYS (the update service\'s timestamp public key)')
  const keyThreshold = checkKeyRoles(releaseKeys, timestampKeys, env.ZB_UPDATE_KEY_THRESHOLD?.trim())
  const keySerial = Number(env.ZB_UPDATE_KEY_SERIAL?.trim() || '0')
  const floorSerial = Number(env.ZB_UPDATE_FLOOR_SERIAL?.trim() || '0')
  const createdAt = env.ZB_UPDATE_FLOOR_CREATED_AT?.trim() || new Date().toISOString().replace(/\.\d{3}Z$/u, 'Z')
  if (!Number.isSafeInteger(keySerial) || keySerial < 0) throw new Error('desktop package: ZB_UPDATE_KEY_SERIAL must be a non-negative integer')
  if (!Number.isSafeInteger(floorSerial) || floorSerial < 0) throw new Error('desktop package: ZB_UPDATE_FLOOR_SERIAL must be a non-negative integer')
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(createdAt) || Number.isNaN(Date.parse(createdAt))) {
    throw new Error('desktop package: ZB_UPDATE_FLOOR_CREATED_AT must be YYYY-MM-DDTHH:MM:SSZ')
  }
  return { timestampKeys, keySerial, keyThreshold, floor: { serial: floorSerial, created_at: createdAt } }
}

/**
 * Whether this is a test build that may be driven over Chromium remote debugging (desktop e2e only).
 * @param {NodeJS.ProcessEnv} env - Packaging environment.
 * @returns {boolean} true only for ZB_DESKTOP_TEST_ALLOW_REMOTE_DEBUGGING=1.
 */
export function resolveTestRemoteDebugging(env) {
  const value = env.ZB_DESKTOP_TEST_ALLOW_REMOTE_DEBUGGING
  if (value !== undefined && value !== '' && value !== '0' && value !== '1') throw new Error('desktop package: ZB_DESKTOP_TEST_ALLOW_REMOTE_DEBUGGING must be 0 or 1')
  return value === '1'
}

/**
 * Product slug the update service's signed feeds name (`ZB_UPDATE_PRODUCT`, default vantage).
 * @param {NodeJS.ProcessEnv} env - Packaging environment.
 * @returns {string} the slug.
 */
export function resolveZeroboundsUpdateProduct(env) {
  const value = env.ZB_UPDATE_PRODUCT?.trim() || 'vantage'
  if (!/^[a-z][a-z0-9-]{0,39}$/u.test(value)) throw new Error('desktop package: ZB_UPDATE_PRODUCT must be lowercase letters, digits and dashes')
  return value
}

/**
 * Create electron-builder configuration from one release environment.
 * @param {NodeJS.ProcessEnv} env - Packaging environment.
 * @param {NodeJS.Platform} hostPlatform - Build-host platform used when no explicit target is present.
 * @param {string} hostArch - Build-host architecture used when no explicit target is present.
 * @param {string | undefined} preparedRuntime - Verified private dsh tree for installed-update qualification; ordinary releases use the target tree.
 * @param {string | undefined} preparedRuntimeVersion - Version that private tree declares, which qualification rewrites away from the product version.
 * @returns {object} electron-builder configuration.
 */
export function createElectronBuilderConfig(
  env = process.env,
  hostPlatform = process.platform,
  hostArch = process.arch,
  preparedRuntime = undefined,
  preparedRuntimeVersion = undefined,
) {
  const appId = resolveDesktopAppId(env)
  const targetPlatform = env.DSH_DESKTOP_TARGET_PLATFORM
  const resolvedPlatform = targetPlatform ?? hostPlatform
  const resolvedArch = env.DSH_DESKTOP_TARGET_ARCH ?? hostArch
  if (env.DSH_DESKTOP_UNSIGNED !== undefined && !['0', '1'].includes(env.DSH_DESKTOP_UNSIGNED)) {
    throw new Error('desktop package: DSH_DESKTOP_UNSIGNED must be 0 or 1')
  }
  const unsigned = env.DSH_DESKTOP_UNSIGNED === '1'
  const skipNotarization = env.DSH_DESKTOP_MACOS_SKIP_NOTARIZATION === '1'
  if (env.DSH_DESKTOP_MACOS_SKIP_NOTARIZATION !== undefined && !['0', '1'].includes(env.DSH_DESKTOP_MACOS_SKIP_NOTARIZATION)) {
    throw new Error('desktop package: DSH_DESKTOP_MACOS_SKIP_NOTARIZATION must be 0 or 1')
  }
  if (skipNotarization && (unsigned || resolvedPlatform !== 'darwin')) throw new Error('Skipping notarization requires a signed macOS build')
  const packagesMacOS = targetPlatform === 'darwin' || (targetPlatform === undefined && hostPlatform === 'darwin')
  const packagesWindows = resolvedPlatform === 'win32'
  const packagesLinux = resolvedPlatform === 'linux'
  // Zerobounds Harness has no mandatory-update policy service; DeepSeek's is never configured.
  const policy = undefined
  if (resolvedPlatform === 'win32') installWindowsDirectoryInstaller()
  const macOSSigning = packagesMacOS && !unsigned ? resolveMacOSSigningEnvironment(env) : undefined
  if (packagesMacOS && !unsigned && !skipNotarization) resolveMacOSNotarizationEnvironment(env)
  const buildPaths = desktopTargetBuildPaths(resolveDesktopBuildTarget(env, hostPlatform, hostArch), env)
  const output = desktopArtifactOutput(buildPaths, { unsigned, skipNotarization })
  let primaryRuntimeDestination
  let dshDestination
  let windowsCode = []
  const unpack = ['**/*.{node,dylib,dll,so,exe}', '**/*.so.*', '**/spawn-helper', '**/@vscode/ripgrep-*/bin/rg',
    `**/node_modules/@deepseek-ai/libreoffice-kit-${resolvedPlatform}-${resolvedArch}/**/*`,
    // LaunchServices opens the Computer Use helper as an application, so every file of its bundles stays on disk.
    // Both architectures ship: they form one notarized payload whose manifest staging verifies as a whole.
    '**/node_modules/@deepseek-ai/dsh-cua-macos/native/bin/**/*']
  const windowsSigner = packagesWindows && !unsigned
    ? createWindowsTokenSigner({
        certificateFile: env.DSH_DESKTOP_WINDOWS_CER_FILE,
        signTool: env.DSH_DESKTOP_WINDOWS_SIGNTOOL,
        tokenPin: env.DSH_DESKTOP_WINDOWS_TOKEN_PIN,
        keyContainer: env.DSH_DESKTOP_WINDOWS_KEY_CONTAINER,
        preserveSignature: async path => {
          for (const [sourceRoot, destinationRoot] of [[join(buildPaths.runtime, 'primary-runtime'), primaryRuntimeDestination], [buildPaths.dsh, dshDestination]]) {
            if (destinationRoot !== undefined && await preserveWindowsRuntimeSignature(path, {
              sourceRoot, destinationRoot, runDirectory: env.DSH_DESKTOP_PACKAGING_RUN_DIR,
            })) return true
          }
          return false
        },
      })
    : undefined
  if (windowsSigner !== undefined) {
    installWindowsNsisBootstrapSigner({ sign: windowsSigner })
  }
  // Automatic updates are off unless ZB_DESKTOP_UPDATE_URL names a generic electron-updater feed.
  // The feed is sealed into the manifest; an empty value (the default) keeps updates off.
  const updateFeed = resolveZeroboundsUpdateFeed(env)
  const updateKeys = resolveZeroboundsUpdateKeys(env, updateFeed)
  const updateTrust = resolveZeroboundsUpdateTrust(env, updateFeed, updateKeys)
  const allowRemoteDebugging = resolveTestRemoteDebugging(env)
  const update = updateFeed === undefined ? undefined : { publicUrl: updateFeed, channel: resolveDesktopUpdateChannel(env) }
  if (preparedRuntime !== undefined) buildPaths.dsh = preparedRuntime
  // electron-builder merges extraMetadata into the packaged manifest, so a build version here reaches
  // the artifact names, the update feed, and the installed app.getVersion() the updater compares against.
  const productVersion = JSON.parse(readFileSync(fileURLToPath(new URL('../package.json', import.meta.url)), 'utf8')).version
  const buildVersion = resolveDesktopBuildVersion(env, productVersion)
  const packaged = resolveDesktopBuildCommit(env)
  return {
    appId,
    protocols: [{ name: 'Zerobounds Harness', schemes: ['zb-harness'] }],
    extraMetadata: {
      name: 'zerobounds-harness',
      productName: 'Zerobounds Harness',
      description: 'Zerobounds Harness: an agent workspace for the Zerobounds models (based on DeepSeek Harness, MIT)',
      author: { name: 'Zerobounds', email: 'support@zerobounds.org' },
      homepage: 'https://chat.zerobounds.org',
      // Electron reports this as the Wayland app_id, so the window joins its launcher entry.
      desktopName: 'zerobounds-harness.desktop',
      dshDesktopAppId: appId,
      dshDesktopUpdateChannel: resolveDesktopUpdateChannel(env),
      zbDesktopUpdateFeedUrl: update?.publicUrl ?? '',
      zbDesktopUpdatePublicKeys: updateKeys,
      zbUpdateProduct: resolveZeroboundsUpdateProduct(env),
      ...updateTrust === undefined ? {} : {
        zbUpdateTimestampKeys: updateTrust.timestampKeys, zbUpdateKeySerial: updateTrust.keySerial,
        zbUpdateKeyThreshold: updateTrust.keyThreshold, zbUpdateFloor: updateTrust.floor,
      },
      // Test builds only (desktop update e2e): the packaged app otherwise refuses --remote-debugging-port.
      ...allowRemoteDebugging ? { zbAllowRemoteDebugging: true } : {},
      ...(policy === undefined ? {} : { dshMandatoryUpdatePolicy: policy }),
      ...buildVersion === productVersion ? {} : { version: buildVersion },
      ...packaged === undefined ? {} : { dshBuildCommit: packaged.commit, dshBuildDirty: packaged.dirty },
    },
    productName: 'Zerobounds Harness',
    // The default copyright uses author.name; this line names the product and keeps the upstream notice.
    copyright: `Copyright © ${new Date().getFullYear()} Zerobounds. Based on DeepSeek Harness (MIT), © DeepSeek.`,
    // Unsigned builds carry their own suffix so a shared file can never pass for a release artifact.
    artifactName: `zerobounds-harness-\${version}-\${os}-\${arch}${output.suffix}.\${ext}`,
    directories: { output: output.directory },
    asar: true,
    electronDist: buildPaths.electron,
    // RunAsNode stays on: the Host (macOS, Windows) and the `zb` command run Electron as Node. Everything else that
    // lets the environment or the command line change what the app runs is off. Electron validates the ASAR's
    // embedded integrity on macOS and Windows only; Linux has no support for it.
    electronFuses: {
      runAsNode: true,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      grantFileProtocolExtraPrivileges: false,
      onlyLoadAppFromAsar: true,
      enableEmbeddedAsarIntegrityValidation: resolvedPlatform === 'darwin' || resolvedPlatform === 'win32',
    },
    beforeBuild: async () => {
      if (resolvedPlatform !== 'win32') return true
      await promisify(execFile)('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
        fileURLToPath(new URL('./prepare-windows-installer.ps1', import.meta.url)),
        '-OutputDirectory', join(buildPaths.root, 'installer-ui')], {
        env: scrubWindowsSigningEnvironment(env), windowsHide: true,
      })
      await writeFile(join(buildPaths.root, 'installer-ui', 'strings.nsh'), renderInstallerStrings(readInstallerLocales()), 'utf8')
      if (windowsSigner !== undefined) {
        await windowsSigner({ path: join(buildPaths.root, 'installer-ui', 'window-frame.dll'), hash: 'sha256', isNest: false })
      }
      // A falsy result tells electron-builder to omit its production node_modules collection.
      return true
    },
    files: [
      'lib/main.js',
      'lib/operation-report-worker.js',
      'lib/welcome/**/*',
      'lib/preload-app.cjs',
      'lib/preload-mandatory.cjs',
      'lib/preload-platform-account.cjs',
      'lib/preload-update-dialog.cjs',
      'lib/preload-welcome.cjs',
      'renderer/**/*',
      'package.json',
      '!node_modules/**/*.{js,cjs,mjs,ts,cts,mts,css}.map',
      '!node_modules/**/*.tsbuildinfo',
      // Linux runs the Host under the bundled standalone Node, which cannot read ASAR archives, so the
      // dsh tree ships as a plain resources/dsh directory there (extraResources below).
      ...(packagesLinux ? [] : [
        { from: buildPaths.dsh, to: 'dsh', filter: ['**/*'] },
        // electron-builder excludes a source directory's root node_modules.
        { from: join(buildPaths.dsh, 'node_modules'), to: 'dsh/node_modules', filter: ['**/*'] },
      ]),
    ],
    asarUnpack: unpack,
    extraResources: [
      { from: buildPaths.runtime, to: 'runtime' },
      ...(packagesLinux ? [
        { from: buildPaths.dsh, to: 'dsh', filter: ['**/*'] },
        { from: join(buildPaths.dsh, 'node_modules'), to: 'dsh/node_modules', filter: ['**/*'] },
      ] : []),
      { from: fileURLToPath(new URL('../resources/icon-windows.png', import.meta.url)), to: 'icon.png' },
      // Windows tray bitmaps; macOS keeps the Dock and ships no menu bar icon.
      ...(packagesWindows ? [{ from: fileURLToPath(new URL('../resources/tray-windows.ico', import.meta.url)), to: 'tray.ico' }] : []),
    ],
    mac: {
      icon: fileURLToPath(new URL('../resources/icon-macos.png', import.meta.url)),
      category: 'public.app-category.developer-tools',
      // macOS matches the application locale against this bundle, not Electron Framework resources.
      extendInfo: {
        CFBundleLocalizations: ['en', 'zh_CN', 'ja', 'es', 'fr', 'de', 'ru', 'pt'],
        NSMicrophoneUsageDescription: 'Zerobounds Harness uses your microphone to transcribe speech into message drafts.',
      },
      // Ad-hoc signing keeps the modified Electron executable runnable without a Developer ID.
      identity: unsigned ? '-' : macOSSigning?.signingIdentity,
      forceCodeSigning: !unsigned,
      hardenedRuntime: true,
      entitlements: fileURLToPath(new URL('./macos-entitlements.plist', import.meta.url)),
      entitlementsInherit: fileURLToPath(new URL('./macos-entitlements.plist', import.meta.url)),
      // Prepared runtime files retain their signatures; PAK resources are sealed by their enclosing bundle.
      signIgnore: ['/Contents/Resources/app\\.asar\\.unpacked/dsh(?:/|$)', '/Contents/Resources/runtime/primary-runtime(?:/|$)', '\\.pak$'],
      notarize: !unsigned && !skipNotarization,
      target: unsigned ? ['dmg'] : ['dmg', 'zip'],
    },
    dmg: {
      format: 'ULMO',
      sign: !unsigned,
      writeUpdateInfo: false,
    },
    beforePack: async context => {
      const office = await officePackageDirectories(buildPaths.dsh, { platform: resolvedPlatform, arch: resolvedArch })
      const patterns = office.map(directory => `**/${relative(buildPaths.dsh, directory).split(sep).join('/')}/**/*`)
      const existing = context.packager.config.asarUnpack ?? []
      context.packager.config.asarUnpack = [...(typeof existing === 'string' ? [existing] : existing), ...patterns]
      if (packagesWindows) windowsCode = await prepareWindowsAsarUnpack(context, buildPaths.dsh)
      if (windowsSigner !== undefined) {
        primaryRuntimeDestination = join(context.appOutDir, 'resources', 'runtime', 'primary-runtime')
        dshDestination = join(context.appOutDir, 'resources', 'app.asar.unpacked', 'dsh')
      }
    },
    afterPack: async context => {
      const { verifyDesktopRuntime } = await import('../lib/types/runtime-tree.js')
      const resourcesDir = context.packager.getResourcesDir(context.appOutDir)
      // electron-builder removes Electron's own default app only from a downloaded dist, not from electronDist.
      if (packagesLinux) await rm(join(resourcesDir, 'default_app.asar'), { force: true })
      if (resolvedPlatform === 'darwin' && update !== undefined) {
        await writeMacOSAppUpdateConfig(resourcesDir, resolveMacOSAppUpdateFeed(context.packager.config.publish),
          context.packager.appInfo.updaterCacheDirName)
      }
      // The bundled runtime declares whichever version prepared it: the product version for an ordinary
      // release, and a rewritten one for installed-update qualification.
      await verifyDesktopRuntime(buildPaths.dsh,
        preparedRuntimeVersion ?? productVersion, { platform: resolvedPlatform, arch: resolvedArch })
      // Unsigned Windows builds skip electron-builder's afterSign hook.
      if (packagesWindows && unsigned) await verifyWindowsAsarUnpack(buildPaths.dsh, resourcesDir, windowsCode)
    },
    afterSign: async context => {
      if (windowsSigner !== undefined) {
        await signWindowsCode(context.appOutDir, {
          thumbprint: new X509Certificate(await readFile(env.DSH_DESKTOP_WINDOWS_CER_FILE)).fingerprint.replaceAll(':', ''),
          sign: windowsSigner,
          record: event => recordPackagingEvent(env.DSH_DESKTOP_PACKAGING_RUN_DIR, event),
        })
        await verifyWindowsAsarUnpack(buildPaths.dsh, context.packager.getResourcesDir(context.appOutDir), windowsCode)
      }
      if (context.electronPlatformName !== 'darwin' || unsigned) return
      const appPath = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`)
      if (update !== undefined) {
        await verifyMacOSAppUpdateConfig(appPath, resolveMacOSAppUpdateFeed(context.packager.config.publish),
          context.packager.appInfo.updaterCacheDirName)
      }
      verifyMacOSSignatureAfterSign(context, macOSSigning ?? resolveMacOSSigningEnvironment(env))
    },
    artifactBuildCompleted: artifact => {
      if (unsigned || !artifact.file.endsWith('.dmg')) return
      if (skipNotarization) {
        verifyMacOSDiskImageSignature(artifact.file, macOSSigning ?? resolveMacOSSigningEnvironment(env))
        return
      }
      return notarizeMacOSDiskImageArtifact(
        artifact,
        env,
        macOSSigning ?? resolveMacOSSigningEnvironment(env),
      )
    },
    win: {
      icon: fileURLToPath(new URL('../resources/icon-windows.png', import.meta.url)),
      forceCodeSigning: !unsigned,
      signtoolOptions: {
        sign: windowsSigner,
        publisherName: windowsSigner === undefined ? undefined : resolveWindowsUpdatePublisher(env.DSH_DESKTOP_WINDOWS_CER_FILE),
        signingHashAlgorithms: ['sha256'],
      },
      target: ['nsis'],
    },
    linux: {
      icon: fileURLToPath(new URL('../resources/icon.png', import.meta.url)),
      category: 'Development',
      executableName: 'zerobounds-harness',
      synopsis: 'Agent workspace for the Zerobounds models',
      description: 'Zerobounds Harness: an agent workspace for the Zerobounds models. Based on DeepSeek Harness (MIT), © DeepSeek.',
      maintainer: 'Zerobounds <support@zerobounds.org>',
      vendor: 'Zerobounds',
      // AppImage and tar.gz build without root and without system packaging tools.
      target: ['AppImage', 'tar.gz'],
      desktop: {
        entry: {
          Name: 'Zerobounds Harness',
          GenericName: 'Agent workspace',
          Comment: 'Agent workspace for the Zerobounds models',
          StartupWMClass: 'Zerobounds Harness',
          Keywords: 'AI;Agent;Zerobounds;',
        },
      },
    },
    appImage: {
      // No `--no-sandbox` in the desktop entry; the AppRun launcher stops with the fix when the sandbox is unavailable.
      executableArgs: [],
      artifactName: `zerobounds-harness-\${version}-linux-\${arch}${output.suffix}.AppImage`,
    },
    nsis: {
      uninstallDisplayName: '${productName}',
      installerSidebar: join(buildPaths.root, 'installer-ui', 'uninstaller-sidebar.bmp'),
      uninstallerSidebar: join(buildPaths.root, 'installer-ui', 'uninstaller-sidebar.bmp'),
      include: fileURLToPath(new URL('./installer.nsh', import.meta.url)),
      oneClick: false,
      perMachine: false,
      allowElevation: false,
      allowToChangeInstallationDirectory: false,
      installerLanguages: readInstallerLocales().map(locale => locale.id),
      differentialPackage: true,
    },
    detectUpdateChannel: false,
    publish: update === undefined ? null : [{ provider: 'generic', url: update.publicUrl, channel: update.channel }],
  }
}
