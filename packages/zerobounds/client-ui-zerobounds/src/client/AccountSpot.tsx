/** The signed-in Zerobounds account in the sidebar foot: name, email and "Sign out". */
import { memo, useState } from 'react'
import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type { ZeroboundsAccount } from '@deepseek-ai/dsh-zerobounds/types'
import css from './AccountSpot.module.css'

/** Props from the `sidebar.footer.action` owner and this plugin's registration. */
export interface AccountSpotProps {
  /** Whether the sidebar shows labels (false: the 56px rail). */
  wide: boolean
  useZbAccount: SnapshotSelectorHook<ZeroboundsAccount | null>
  /** Remove the stored key on this computer; resolves when the Host has signed out. */
  signOut: () => Promise<void>
}

/**
 * Render the account row, or nothing for a pasted or environment key (no profile).
 * @param props - owner width, account selector and sign-out action.
 * @returns the row, a rail avatar, or null.
 */
export const AccountSpot = memo(function AccountSpot({ wide, useZbAccount, signOut }: AccountSpotProps) {
  const account = useZbAccount(value => value)
  const [busy, setBusy] = useState(false)
  if (account === null) return null
  const label = account.name ?? account.email
  const initial = (label.trim()[0] ?? '?').toUpperCase()
  const signedIn = `Signed in to Zerobounds as ${label}${account.name === null ? '' : ` (${account.email})`}`
  if (!wide) {
    return (
      <Tooltip label={signedIn}>
        <span className={css.avatar} role="img" aria-label={signedIn} data-zerobounds-account="rail" tabIndex={0}>{initial}</span>
      </Tooltip>
    )
  }
  return (
    <div className={css.spot} data-zerobounds-account="wide" role="group" aria-label={signedIn}>
      <span className={css.avatar} aria-hidden="true">{initial}</span>
      <span className={css.text}>
        <span className={css.name} title={label}>{label}</span>
        {account.name !== null && <span className={css.email} title={account.email}>{account.email}</span>}
      </span>
      <Tooltip label="Remove the Zerobounds key from this computer" side="top">
        <button
          type="button"
          className={css.signOut}
          disabled={busy}
          aria-busy={busy}
          onClick={() => {
            setBusy(true)
            void signOut().finally(() => { setBusy(false) })
          }}
        >
          Sign out
        </button>
      </Tooltip>
    </div>
  )
})
