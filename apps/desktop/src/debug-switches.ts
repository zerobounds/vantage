/**
 * Packaged builds refuse command-line switches that hand a debugger the app: Chromium's remote
 * debugging (`--remote-debugging-port`, `--remote-debugging-pipe`) and Node's inspector
 * (`--inspect*`, `--debug*`). The fuses already turn Node's inspector arguments off; this check
 * also covers the Chromium switches and stops the app before any window or Host starts, instead of
 * running with a debugger port anyone on the computer could connect to.
 *
 * Remote debugging stays available only to test builds that sealed `zbAllowRemoteDebugging: true`
 * (packaging with ZB_DESKTOP_TEST_ALLOW_REMOTE_DEBUGGING=1, for the desktop update end-to-end test,
 * which drives the app over the DevTools protocol). The release script refuses to build with it.
 */

/** Manifest field a test build seals to allow Chromium remote debugging. */
export const ALLOW_REMOTE_DEBUGGING_FIELD = 'zbAllowRemoteDebugging'

const REMOTE = ['remote-debugging-port', 'remote-debugging-pipe', 'remote-debugging-address', 'remote-allow-origins']
const INSPECTOR = ['inspect', 'inspect-brk', 'inspect-port', 'inspect-publish-uid', 'inspect-wait', 'debug', 'debug-brk', 'debug-port']

/**
 * The first refused debugging switch, if any.
 * @param argv - process arguments (the executable first).
 * @param hasSwitch - Chromium's parsed command line (`app.commandLine.hasSwitch`).
 * @param allowRemoteDebugging - whether this build sealed {@link ALLOW_REMOTE_DEBUGGING_FIELD};
 *   called only when a remote-debugging switch is present.
 * @returns the switch name, or undefined when the command line is acceptable.
 */
export function refusedDebugSwitch(argv: readonly string[], hasSwitch: (name: string) => boolean,
  allowRemoteDebugging: boolean | (() => boolean) = false): string | undefined {
  const named = argv.slice(1).flatMap((argument) => {
    const match = /^--?([a-z-]+)(?:=.*)?$/u.exec(argument)
    return match === null ? [] : [match[1] as string]
  })
  const inspector = INSPECTOR.find(name => hasSwitch(name))
    ?? named.find(name => INSPECTOR.includes(name) || /^(?:inspect|debug)(?:-|$)/u.test(name))
  if (inspector !== undefined) return inspector
  const remote = REMOTE.find(name => hasSwitch(name)) ?? named.find(name => REMOTE.includes(name) || name.startsWith('remote-debugging'))
  if (remote === undefined) return undefined
  const allowed = typeof allowRemoteDebugging === 'function' ? allowRemoteDebugging() : allowRemoteDebugging
  return allowed ? undefined : remote
}

/**
 * Whether a parsed application manifest allows remote debugging (test builds only).
 * @param manifest - packaged package.json.
 * @returns true only for an explicit `true`.
 */
export function manifestAllowsRemoteDebugging(manifest: unknown): boolean {
  return typeof manifest === 'object' && manifest !== null && (manifest as Record<string, unknown>)[ALLOW_REMOTE_DEBUGGING_FIELD] === true
}
