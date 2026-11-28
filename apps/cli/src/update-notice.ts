/**
 * The quiet "update available" line at CLI startup.
 *
 * Startup only reads a small cache file (`$DSH_HOME/update/check.json`) and never waits on the
 * network. When the last check is more than a day old, it records the attempt and starts a detached
 * background `update --background-check` that refreshes the cache for next time. The notice is one
 * line on stderr, at most once a day, only on a terminal, never in CI, and never when
 * `<COMMAND>_NO_UPDATE_CHECK` (e.g. `ZB_NO_UPDATE_CHECK=1`) or `NO_UPDATE_NOTIFIER` is set.
 * @module @zerobounds/zb/update-notice
 */

import { spawn } from 'node:child_process'
import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { CliUpdateConfig } from './update-config.ts'
import { isNewer, readCheckState, type UpdateCheckState } from './update.ts'

const DAY = 24 * 3_600_000

/** Everything the notice touches, replaceable in tests. */
export interface NoticeDependencies {
  readonly env: NodeJS.ProcessEnv
  readonly isTTY: boolean
  readonly now: number
  readonly write: (line: string) => void
  readonly startCheck: () => void
}

function saveState(stateDir: string, state: UpdateCheckState): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const file = join(stateDir, 'check.json')
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify({ ...readCheckState(stateDir), ...state })}\n`, { mode: 0o600 })
  renameSync(temporary, file)
}

/**
 * Whether the notice and the background check are off.
 * @param config - resolved update configuration.
 * @param env - process environment.
 * @returns true when off.
 */
export function noticeDisabled(config: CliUpdateConfig, env: NodeJS.ProcessEnv): boolean {
  const off = (name: string) => { const value = env[name]?.trim().toLowerCase(); return value !== undefined && value !== '' && value !== '0' && value !== 'false' }
  return config.updateUrl === undefined || off(config.disableEnv) || off('NO_UPDATE_NOTIFIER') || off('CI')
}

/**
 * Print the notice when due and start a background check when the cache is stale. Never throws.
 * @param config - resolved update configuration.
 * @param deps - environment, terminal, clock, output and the background starter.
 */
export function updateNotice(config: CliUpdateConfig, deps: NoticeDependencies): void {
  try {
    if (noticeDisabled(config, deps.env) || !deps.isTTY) return
    const state = readCheckState(config.stateDir)
    if (typeof state.latest === 'string' && isNewer(state.latest, config.version)
      && (typeof state.noticeShownAt !== 'number' || deps.now - state.noticeShownAt >= DAY)) {
      deps.write(`${config.productName} ${state.latest} is available (you have ${config.version}). Run "${config.command} update" to install it.`)
      saveState(config.stateDir, { noticeShownAt: deps.now })
    }
    if (typeof state.lastCheck !== 'number' || deps.now - state.lastCheck >= DAY || state.lastCheck > deps.now) {
      saveState(config.stateDir, { lastCheck: deps.now })
      deps.startCheck()
    }
  } catch {
    // The notice is a convenience; a damaged cache or a failed spawn must not affect the command.
  }
}

/**
 * Start `<bin> update --background-check` detached, with no terminal output.
 * @param entry - path of the running CLI entry script.
 */
export function startBackgroundCheck(entry: string): void {
  const child = spawn(process.execPath, [...process.execArgv, entry, 'update', '--background-check'], {
    detached: true, stdio: 'ignore', windowsHide: true,
  })
  child.on('error', () => { /* best effort */ })
  child.unref()
}
