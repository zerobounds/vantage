/**
 * The Host runs from the app's own runtime, so nothing in the launch environment may change what
 * it executes. Electron's fuses refuse NODE_OPTIONS and inspector arguments for the app itself; the
 * Host is a separate Node process (the standalone Node on Linux, Electron in Node mode elsewhere)
 * that would honor them, so they are removed from its environment here. Its inspector is reachable
 * only in development (DSH_DESKTOP_HOST_INSPECT_PORT). Commands the Host runs inherit this
 * environment, so a user's own NODE_OPTIONS does not reach them either.
 */

/** Variables that make Node load code or open an inspector before the Host's own entry runs. */
const NODE_CODE_VARIABLES = ['NODE_OPTIONS', 'NODE_INSPECT_RESUME_ON_START', 'NODE_REPL_EXTERNAL_MODULE']

/**
 * The Host environment without Node's code-loading variables.
 * @param environment - environment prepared for the Host.
 * @returns a copy without them.
 */
export function withoutNodeCodeVariables(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(environment).filter(([name]) => !NODE_CODE_VARIABLES.includes(name.toUpperCase())))
}
