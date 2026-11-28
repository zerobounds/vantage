/**
 * `zb login` sign-in flows. The flows live in the provider
 * (`@deepseek-ai/dsh-zerobounds/login`) so the Host can run them for the Web
 * UI too; this module re-exports them with the CLI's `User-Agent`.
 * @module @zerobounds/zb/login
 */

import { getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import * as flows from '@deepseek-ai/dsh-zerobounds/login'
import type { IssuedKey, LoginIo } from '@deepseek-ai/dsh-zerobounds/login'

export * from '@deepseek-ai/dsh-zerobounds/login'

const userAgent = (): string => `zerobounds-harness/${getDshRuntimeVersion()} (+https://chat.zerobounds.org) zb-login`

/**
 * Browser sign-in with a PKCE-protected loopback redirect, as `zb login` sends it.
 * @param base - API root.
 * @param io - output and browser hooks; `userAgent` defaults to the CLI's.
 * @returns the issued key, or `undefined` when no loopback port could be bound.
 */
export function browserLogin(base: string, io: LoginIo): Promise<IssuedKey | undefined> {
  return flows.browserLogin(base, { userAgent: userAgent(), ...io })
}

/**
 * Device sign-in, as `zb login` sends it.
 * @param base - API root.
 * @param io - output hooks; `userAgent` defaults to the CLI's.
 * @returns the issued key.
 */
export function deviceLogin(base: string, io: LoginIo): Promise<IssuedKey> {
  return flows.deviceLogin(base, { userAgent: userAgent(), ...io })
}
