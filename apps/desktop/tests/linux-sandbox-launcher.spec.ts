/** The Linux AppImage starts only with Chromium's sandbox, and the package carries no Electron default app. */
import { spawnSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { createElectronBuilderConfig } from '../scripts/electron-builder-config.mjs'

const require = createRequire(import.meta.url)
// The locked builder exports the AppRun generator without declarations.
const { generateAppRunScript } = require('app-builder-lib/out/targets/appimage/appImageUtil.js') as {
  generateAppRunScript: (config: Record<string, string>) => string
}

/** Run the generated AppRun with a stub executable that records its arguments, and a stub `unshare`. */
async function launch(userNamespaces: boolean, args: readonly string[] = [], exitCode = 0) {
  const appDir = await mkdtemp(join(tmpdir(), 'desktop-apprun-'))
  onTestFinished(() => rm(appDir, { recursive: true, force: true }))
  const script = generateAppRunScript({
    ProductName: 'Zerobounds Harness', ProductFilename: 'zerobounds-harness', ExecutableName: 'zerobounds-harness',
    DesktopFileName: 'zerobounds-harness.desktop',
  })
  await writeFile(join(appDir, 'AppRun'), script, { mode: 0o755 })
  await writeFile(join(appDir, 'zerobounds-harness'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${join(appDir, 'ran')}"\nexit ${exitCode}\n`, { mode: 0o755 })
  // AppRun puts its own directory first on PATH, so this `unshare` answers its user-namespace probe.
  await writeFile(join(appDir, 'unshare'), `#!/bin/sh\nexit ${userNamespaces ? 0 : 1}\n`, { mode: 0o755 })
  await chmod(join(appDir, 'AppRun'), 0o755)
  const result = spawnSync(join(appDir, 'AppRun'), args, {
    encoding: 'utf8', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: appDir, APPDIR: appDir }, timeout: 10_000,
  })
  const ran = await readFile(join(appDir, 'ran'), 'utf8').then(text => text.split('\n').filter(Boolean), () => undefined)
  return { status: result.status, stderr: result.stderr, ran }
}

it('starts the application without --no-sandbox when user namespaces are available', async () => {
  const run = await launch(true)
  expect(run.status).toBe(0)
  expect(run.ran).toEqual([])
})

it('never adds --no-sandbox when user namespaces are unavailable', async () => {
  const run = await launch(false)
  expect(run.status).toBe(0)
  expect(run.ran).toEqual([])
  expect(run.stderr).not.toContain('could not start its sandbox')
})

it('explains the fix when Chromium aborts for lack of a sandbox', async () => {
  // Chromium's "No usable sandbox" check aborts with SIGTRAP (status 133).
  const run = await launch(false, [], 133)
  expect(run.ran).toEqual([])
  expect(run.status).toBe(133)
  expect(run.stderr).toContain('could not start its sandbox')
  expect(run.stderr).toContain('kernel.apparmor_restrict_unprivileged_userns')
  expect(run.stderr).toContain('chmod 4755 chrome-sandbox')
})

it('honors an explicit --no-sandbox argument as the person\'s own choice', async () => {
  const run = await launch(false, ['--no-sandbox'])
  expect(run.status).toBe(0)
  expect(run.ran).toEqual(['--no-sandbox'])
})

it('writes no sandbox switch into the AppImage desktop entry', () => {
  const config = createElectronBuilderConfig({ DSH_DESKTOP_UNSIGNED: '1', DSH_DESKTOP_TARGET_PLATFORM: 'linux', DSH_DESKTOP_TARGET_ARCH: 'x64' }, 'linux', 'x64') as {
    appImage: { executableArgs?: string[] }
  }
  expect(config.appImage.executableArgs).toEqual([])
})

it('removes Electron\'s default app from the Linux package', async () => {
  const root = await mkdtemp(join(tmpdir(), 'desktop-default-app-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  await mkdir(join(root, 'resources'))
  await writeFile(join(root, 'resources', 'default_app.asar'), 'electron default app')
  const config = createElectronBuilderConfig({ DSH_DESKTOP_UNSIGNED: '1', DSH_DESKTOP_TARGET_PLATFORM: 'linux', DSH_DESKTOP_TARGET_ARCH: 'x64' }, 'linux', 'x64') as {
    afterPack: (context: object) => Promise<void>
  }
  // afterPack first verifies the prepared dsh tree; a fixture without one stops there.
  await config.afterPack({
    appOutDir: root,
    packager: { getResourcesDir: () => join(root, 'resources'), config: {}, appInfo: {} },
  }).catch(() => undefined)
  const remains = await readFile(join(root, 'resources', 'default_app.asar'), 'utf8').then(() => true, () => false)
  expect(remains).toBe(false)
})
