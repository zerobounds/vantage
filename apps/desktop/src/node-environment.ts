/** Electron Node-mode startup, with private shell launchers scoped to package installation. */

import { basename, delimiter } from 'node:path'

/**
 * Select Electron's Node mode and the shell launcher used by package scripts. Electron's Node mode is requested only
 * for the Electron executable: a standalone Node (the Linux Host) gets no `ELECTRON_RUN_AS_NODE`, so the Host's
 * own children (shell commands, other Electron applications they start) never inherit it.
 * @param executable - Executable the child runs: Electron in Node mode, or a standalone Node.
 * @param bin - Directory containing the node shell launcher.
 * @param environment - Caller environment preserved for plugin execution.
 * @param electron - Whether `executable` is Electron; defaults to whether it is this process's own executable or
 *   any executable not named `node` (the packaging smoke starts the target's Electron from a Node process).
 * @returns Environment for the child process.
 */
export function desktopNodeEnvironment(
  executable: string, bin: string | undefined, environment: NodeJS.ProcessEnv,
  electron = executable === process.execPath || !/^node(?:\.exe)?$/iu.test(basename(executable)),
): NodeJS.ProcessEnv {
  const { ELECTRON_RUN_AS_NODE: _inherited, ...rest } = environment
  return {
    ...rest,
    ...electron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
    ...(bin === undefined ? {} : { DSH_DESKTOP_NODE_EXECUTABLE: executable, PATH: `${bin}${delimiter}${environment.PATH ?? ''}` }),
  }
}
