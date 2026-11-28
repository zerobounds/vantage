/**
 * Sign-out's server half: revoke the key being removed (`DELETE /auth/key`)
 * and word the outcome for the person.
 * @module @deepseek-ai/dsh-zerobounds/revoke
 */

import { zbFetch, ZeroboundsApiError } from './api.ts'

/** Outcome of asking the server to revoke the key a sign-out removes. */
export type ZeroboundsRevocation = 'revoked' | 'pasted' | 'failed' | 'none'

/**
 * Revoke a key on the server (`DELETE /auth/key`), best effort, before the
 * caller deletes it locally. Only keys from the browser or device sign-in can
 * be revoked this way; a pasted key answers 403 `sign_in_required`. An unknown
 * key (401) already does not work and counts as revoked.
 * @param baseURL - the normalized API root the key belongs to.
 * @param key - the key to revoke; never logged.
 * @param timeoutMs - how long to wait for the server.
 * @returns `revoked`, `pasted` for a 403 `sign_in_required`, or `failed` for any other outcome.
 */
export async function revokeKey(baseURL: string, key: string, timeoutMs = 5000): Promise<ZeroboundsRevocation> {
  try {
    await zbFetch({ baseURL, apiKey: () => Promise.resolve(key) }, '/auth/key', { method: 'DELETE', signal: AbortSignal.timeout(timeoutMs) })
    return 'revoked'
  } catch (error) {
    if (error instanceof ZeroboundsApiError && error.status === 403 && error.code === 'sign_in_required') return 'pasted'
    if (error instanceof ZeroboundsApiError && error.status === 401) return 'revoked'
    return 'failed'
  }
}

/**
 * What a sign-out tells the person about the key it removed.
 * @param revocation - the {@link revokeKey} outcome.
 * @returns the line to show, or null when there is nothing beyond "signed out".
 */
export function signOutMessage(revocation: ZeroboundsRevocation): string | null {
  switch (revocation) {
    case 'failed': return "Signed out on this computer. The key couldn't be revoked; revoke it on the API keys page."
    case 'pasted': return 'Removed the key from this computer. Pasted keys stay active until you revoke them on the API keys page.'
    case 'revoked':
    case 'none': return null
    default: return revocation satisfies never
  }
}
