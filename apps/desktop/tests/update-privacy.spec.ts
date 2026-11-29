import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AppUpdater } from 'electron-updater/out/AppUpdater.js'
import { applyUpdaterPrivacy, desktopUpdateUserAgent, minimalUpdateHeaders, restrictUpdateSession, ZERO_STAGING_ID } from '../src/update-privacy.ts'
import { ALLOW_REMOTE_DEBUGGING_FIELD, manifestAllowsRemoteDebugging, refusedDebugSwitch } from '../src/debug-switches.ts'

vi.mock('electron', () => ({ app: { isPackaged: true } }))

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

function realUpdater(): { updater: AppUpdater; userData: string } {
  const userData = mkdtempSync(join(tmpdir(), 'zb-update-privacy-'))
  dirs.push(userData)
  const app = { version: '1.2.0', name: 'zerobounds-harness', isPackaged: true, userDataPath: userData, baseCachePath: userData,
    appUpdateConfigPath: join(userData, 'app-update.yml'), whenReady: async () => {}, quit: () => {}, relaunch: () => {}, onQuit: () => {} }
  // The real electron-updater class with a test app adapter: its own header merging and staging-id code run here.
  return { updater: new (AppUpdater as unknown as new (options: null, app: object) => AppUpdater)(null, app), userData }
}

describe('desktop update request privacy', () => {
  it('sends the zero staging id and the product User-Agent, and never creates .updaterId', async () => {
    const { updater, userData } = realUpdater()
    const agent = desktopUpdateUserAgent('vantage', '1.2.0')
    expect(agent).toBe('vantage-desktop/1.2.0')
    applyUpdaterPrivacy(updater as never, agent)
    const internal = updater as unknown as {
      stagingUserIdPromise: { value: Promise<string> }
      computeFinalHeaders(h: object): Record<string, string>
      computeRequestHeaders(provider: object): Record<string, string>
      isStagingMatch(info: object): Promise<boolean>
    }
    // What electron-updater sends with a check: computeFinalHeaders({ 'x-user-staging-id': <its staging id> }).
    const id = await internal.stagingUserIdPromise.value
    expect(internal.computeFinalHeaders({ 'x-user-staging-id': id })).toEqual({ 'x-user-staging-id': ZERO_STAGING_ID, 'User-Agent': agent })
    expect(internal.computeRequestHeaders({})).toEqual({ accept: '*/*', 'x-user-staging-id': ZERO_STAGING_ID, 'User-Agent': agent })
    // Pinned metadata has no stagingPercentage, so the staging id decides nothing.
    expect(await internal.isStagingMatch({ version: '1.3.0' })).toBe(true)
    expect(existsSync(join(userData, '.updaterId'))).toBe(false)
  })

  it('strips Accept-Language and pins the User-Agent on the updater session', () => {
    expect(minimalUpdateHeaders({ 'Accept-Language': 'de-DE,de', 'User-Agent': 'Electron/44 Chrome', accept: '*/*', 'X-User-Staging-Id': 'abc' }, 'vantage-desktop/1.2.0'))
      .toEqual({ accept: '*/*', 'User-Agent': 'vantage-desktop/1.2.0', 'x-user-staging-id': ZERO_STAGING_ID })
    type Headers = { requestHeaders: Record<string, string> }
    let listener: ((details: Headers, callback: (r: Headers) => void) => void) | undefined
    const setUserAgent = vi.fn()
    restrictUpdateSession({ setUserAgent, webRequest: { onBeforeSendHeaders: (l) => { listener = l } } }, 'vantage-desktop/1.2.0')
    expect(setUserAgent).toHaveBeenCalledWith('vantage-desktop/1.2.0')
    const sent = vi.fn()
    listener?.({ requestHeaders: { 'accept-language': 'fr', Range: 'bytes=0-1' } }, sent)
    expect(sent).toHaveBeenCalledWith({ requestHeaders: { Range: 'bytes=0-1', 'User-Agent': 'vantage-desktop/1.2.0' } })
  })
})

describe('packaged debugging switches', () => {
  const none = () => false
  it('refuses remote debugging and Node inspector switches', () => {
    for (const argv of [['app', '--remote-debugging-port=0'], ['app', '--remote-debugging-pipe'], ['app', '--inspect'], ['app', '--inspect-brk=9229'],
      ['app', '--inspect-port', '1'], ['app', '--debug'], ['app', '-inspect']]) {
      expect(refusedDebugSwitch(argv, none), argv.join(' ')).toBeDefined()
    }
    expect(refusedDebugSwitch(['app'], name => name === 'remote-debugging-port')).toBe('remote-debugging-port')
    expect(refusedDebugSwitch(['app', '--user-data-dir=/tmp/x', 'zb-harness://open', '--updated'], none)).toBeUndefined()
  })

  it('allows only remote debugging, and only in test builds that sealed it', () => {
    expect(manifestAllowsRemoteDebugging({ [ALLOW_REMOTE_DEBUGGING_FIELD]: true })).toBe(true)
    expect(manifestAllowsRemoteDebugging({ [ALLOW_REMOTE_DEBUGGING_FIELD]: 'true' })).toBe(false)
    expect(manifestAllowsRemoteDebugging({})).toBe(false)
    expect(refusedDebugSwitch(['app', '--remote-debugging-port=0'], none, true)).toBeUndefined()
    expect(refusedDebugSwitch(['app', '--remote-debugging-port=0', '--inspect'], none, true)).toBe('inspect')
  })
})

describe('Host environment', () => {
  it('drops NODE_OPTIONS and other code-loading variables, keeping everything else', async () => {
    const { withoutNodeCodeVariables } = await import('../src/host-environment.ts')
    expect(withoutNodeCodeVariables({ NODE_OPTIONS: '--require /tmp/evil.js', node_options: '--inspect', PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' }))
      .toEqual({ PATH: '/usr/bin', ELECTRON_RUN_AS_NODE: '1' })
  })
})
