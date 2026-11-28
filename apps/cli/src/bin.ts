#!/usr/bin/env node
/**
 * Command-line entry for zb (Zerobounds Harness, based on DeepSeek Harness).
 * @module @zerobounds/zb/bin
 */

/* v8 ignore file -- built-bin acceptance exercises this self-executing dispatch. */

import { getDshRuntimeVersion, loadLayeredEnv, StartupError } from '@deepseek-ai/dsh-app-boot'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { parseDshArgs } from './args.ts'
import { reportStartupFailure } from './startup-diagnostics.ts'
import type { RunProfileOptions } from './profile-boot.ts'

/** Installation-owned dependencies supplied by a packaged CLI launcher. */
export type RunCliOptions = Pick<RunProfileOptions, 'packageManager'> & {
  /** Permit plugin commands for Desktop's existing profile; reserved for its installed carrier. */
  manageDesktopProfile?: boolean
}

/**
 * Run the public zb command-line interface.
 * @param options - Package runtime and Desktop profile access supplied by the installation.
 * @returns a promise that settles when the selected command mode finishes.
 */
export async function runCli(options: RunCliOptions = {}): Promise<void> {
  const version = getDshRuntimeVersion()
  const { manageDesktopProfile, ...profileOptions } = options
  const [command, ...rest] = process.argv.slice(2)
  if (command === 'update') {
    const { runUpdate } = await import('./update.ts')
    process.exit(await runUpdate(rest))
  }
  await showUpdateNotice()
  const { ACCOUNT_COMMANDS } = await import('./account.ts')
  if ((ACCOUNT_COMMANDS as readonly string[]).includes(command ?? '')) {
    const { runAccount } = await import('./account.ts')
    process.exit(await runAccount(command as typeof ACCOUNT_COMMANDS[number], rest))
  }
  const invocation = parseDshArgs(process.argv.slice(2), version, manageDesktopProfile)

  switch (invocation.mode) {
    case 'profile': {
      const { runProfile } = await import('./profile-boot.ts')
      try {
        await runProfile({
          environment: loadLayeredEnv('zb'),
          profile: invocation.profile,
          fromDefaultProfile: invocation.fromDefaultProfile,
          patchFiles: invocation.patches,
          args: invocation.args,
          ...profileOptions,
        })
      } catch (error) {
        if (!(error instanceof StartupError)) throw error
        await reportStartupFailure(error, { home: resolveDshHome(), version, profile: invocation.profile })
        process.exit(1)
      }
      break
    }
    case 'plugin': {
      const { runPlugin } = await import('./plugin.ts')
      process.exit(await runPlugin(invocation.profile, invocation.args, options.packageManager))
      break
    }
    case 'dump-config': {
      const { runDumpConfig } = await import('./dump-config.ts')
      runDumpConfig(
        invocation.profile,
        invocation.defaultOnly,
        invocation.patches,
        invocation.fromDefaultProfile,
      )
      break
    }
    case 'dump-config-schema': {
      const { runDumpConfigSchema } = await import('./dump-config-schema.ts')
      await runDumpConfigSchema(invocation.profile, invocation.patches, invocation.fromDefaultProfile)
      break
    }
    default:
      invocation satisfies never
      throw new Error(`zb: unhandled invocation mode ${JSON.stringify(invocation)}`)
  }
}

/** The daily "update available" line; reads a cache file only and never waits on the network. */
async function showUpdateNotice(): Promise<void> {
  try {
    const [{ resolveCliUpdateConfig }, { startBackgroundCheck, updateNotice }] = await Promise.all([import('./update-config.ts'), import('./update-notice.ts')])
    const entry = process.argv[1]
    updateNotice(resolveCliUpdateConfig(), {
      env: process.env, isTTY: process.stderr.isTTY === true, now: Date.now(),
      write: (line) => { process.stderr.write(`${line}\n`) },
      startCheck: () => { if (entry !== undefined) startBackgroundCheck(entry) },
    })
  } catch {
    // A misconfigured update setting must not stop the command; `update` reports it.
  }
}

if (import.meta.main) {
  await runCli()
}
