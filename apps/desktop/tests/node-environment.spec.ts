import { delimiter } from 'node:path'
import { expect, it } from 'vitest'
import { desktopNodeEnvironment } from '../src/node-environment.ts'

it('keeps private Desktop launchers out of the Host environment inherited by PTC', () => {
  const environment = { PATH: '/user/bin', HOME: '/user' }
  expect(desktopNodeEnvironment('/desktop/electron', undefined, environment, true)).toEqual({
    ...environment, ELECTRON_RUN_AS_NODE: '1',
  })
  expect(environment).toEqual({ PATH: '/user/bin', HOME: '/user' })
})

it('provides private launchers only to package installation processes', () => {
  expect(desktopNodeEnvironment('/desktop/electron', '/desktop/bin', { PATH: '/user/bin' }, true)).toEqual({
    ELECTRON_RUN_AS_NODE: '1',
    DSH_DESKTOP_NODE_EXECUTABLE: '/desktop/electron',
    PATH: `/desktop/bin${delimiter}/user/bin`,
  })
})

it('gives a standalone Node no Electron Node mode, so the Host\'s children do not inherit it', () => {
  const environment = { PATH: '/user/bin', ELECTRON_RUN_AS_NODE: '1' }
  expect(desktopNodeEnvironment('/runtime/node/bin/node', undefined, environment)).toEqual({ PATH: '/user/bin' })
  expect(desktopNodeEnvironment(process.execPath, undefined, { PATH: '/user/bin' })).toEqual({ PATH: '/user/bin', ELECTRON_RUN_AS_NODE: '1' })
})

it('gives an Electron executable started from a Node process its Node mode', () => {
  expect(desktopNodeEnvironment('/target/linux-unpacked/zerobounds-harness', undefined, { PATH: '/user/bin' }))
    .toEqual({ PATH: '/user/bin', ELECTRON_RUN_AS_NODE: '1' })
})
