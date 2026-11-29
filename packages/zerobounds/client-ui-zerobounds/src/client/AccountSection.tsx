/**
 * Settings > Account: who is signed in, the account's limits with exact
 * numbers, banked resets, this computer's key and Sign out. Pasted keys have
 * no profile (`GET /me` answers 403) but still show usage. Signed out, the
 * page offers the in-app sign-in.
 */
import { useEffect, useRef, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type { ZeroboundsAccount, ZeroboundsSignInView, ZeroboundsUsageSnapshot } from '@deepseek-ai/dsh-zerobounds/types'
import type { ZeroboundsController } from './controller.ts'
import { dateLabel, leftPercent } from './format.ts'
import { Avatar, UsageMeters } from './parts.tsx'
import { SignInPanel } from './SignInPanel.tsx'
import css from './AccountSection.module.css'

/** Hooks and actions the registration supplies. */
export interface AccountSectionProps {
  zb: ZeroboundsController
  useZbUsage: SnapshotSelectorHook<ZeroboundsUsageSnapshot | null>
  useZbAccount: SnapshotSelectorHook<ZeroboundsAccount | null>
  useZbAccountKnown: SnapshotSelectorHook<boolean>
  useZbSignIn: SnapshotSelectorHook<ZeroboundsSignInView | null>
  useZbPageBlocked: SnapshotSelectorHook<boolean>
  /** What the last sign-out said about the key, shown on the signed-out page. */
  useZbSignOutNote: SnapshotSelectorHook<string | null>
  /** Opens a link in a new tab, or the system browser on Desktop. */
  openLink: (url: string) => void
}

/**
 * Render the Account page.
 * @param props - see {@link AccountSectionProps}.
 * @returns the page.
 */
export function AccountSection(props: AccountSectionProps) {
  const { zb, useZbUsage, useZbAccount, useZbAccountKnown, useZbSignIn, useZbPageBlocked, useZbSignOutNote, openLink } = props
  const usage = useZbUsage(value => value)
  const account = useZbAccount(value => value)
  const accountKnown = useZbAccountKnown(value => value)
  const signIn = useZbSignIn(value => value)
  const signOutNote = useZbSignOutNote(value => value)
  const [confirming, setConfirming] = useState(false)
  const [resetBusy, setResetBusy] = useState(false)
  const [resetNote, setResetNote] = useState<{ ok: boolean; text: string } | null>(null)
  const [signingOut, setSigningOut] = useState(false)
  const resetButton = useRef<HTMLButtonElement>(null)
  const page = useRef<HTMLDivElement>(null)
  const configured = usage?.configured ?? null

  // Re-read usage and the profile whenever the page opens.
  useEffect(() => { zb.poll(true); zb.readAccount() }, [zb])
  // After signing in or out, the page's content changes under the pointer: give focus to its first heading.
  const wasConfigured = useRef(configured)
  useEffect(() => {
    if (wasConfigured.current !== null && configured !== null && wasConfigured.current !== configured) {
      page.current?.querySelector<HTMLElement>('h2, h3')?.focus()
    }
    wasConfigured.current = configured
  }, [configured])

  if (usage === null) {
    return <div className={css.page} ref={page}><p className={css.muted}>Loading your account…</p></div>
  }
  const site = usage.siteUrl
  const panel = <SignInPanel variant="section" zb={zb} useZbSignIn={useZbSignIn} useZbPageBlocked={useZbPageBlocked} useZbUsage={useZbUsage} />
  if (!usage.configured) {
    return (
      <div className={css.page} ref={page} data-zerobounds-account-page="signed-out">
        {signOutNote !== null && <p className={css.hint} role="status" data-zerobounds-sign-out-note="">{signOutNote}</p>}
        {panel}
      </div>
    )
  }

  const credits = usage.resetCredits ?? 0
  const tightest = Math.min(...[usage.session, usage.weekly].flatMap(w => (w === null ? [] : [leftPercent(w) ?? 100])), 100)
  const hasLimit = !usage.unlimited && (usage.session?.limit != null || usage.weekly?.limit != null)
  const spend = async () => {
    setResetBusy(true)
    const error = await zb.useReset()
    setResetBusy(false)
    setConfirming(false)
    setResetNote(error === null ? { ok: true, text: 'Reset used. Your 5-hour and weekly limits start over with your next message.' } : { ok: false, text: error })
    resetButton.current?.focus()
  }

  return (
    <div className={css.page} ref={page} data-zerobounds-account-page={account === null ? 'api-key' : 'signed-in'}>
      <header className={css.profile}>
        {account !== null
          ? (
            <>
              <Avatar account={account} size={44} />
              <div className={css.who}>
                <h2 className={css.name} tabIndex={-1} title={account.name ?? account.email}>{account.name ?? account.email}</h2>
                {account.name !== null && <p className={css.email} title={account.email}>{account.email}</p>}
              </div>
            </>
          )
          : (
            <div className={css.who}>
              <h2 className={css.name} tabIndex={-1}>API key</h2>
              <p className={css.email}>
                {accountKnown ? 'Signed in with an API key. Sign in with Zerobounds to see your profile.' : 'Loading your profile…'}
              </p>
            </div>
          )}
        {account === null && accountKnown && signIn === null && (
          <Button variant="outline" size="sm" className={css.action} onClick={() => { void zb.signInWithBrowser() }}>Sign in with Zerobounds</Button>
        )}
      </header>
      {account === null && signIn !== null && signIn.phase !== 'cancelled' && <div className={css.inlinePanel}>{panel}</div>}

      <section className={css.group} aria-labelledby="zb-account-usage">
        <h3 className={css.groupTitle} id="zb-account-usage">Usage</h3>
        {usage.error !== null && <p className={css.errorNote} role="alert">{usage.error}</p>}
        <div className={css.card}>
          <UsageMeters usage={usage} />
        </div>
        {usage.setBy !== null && <p className={css.hint}>{usage.setBy === 'site default' ? 'These are the standard limits for everyone.' : `Limits set by ${usage.setBy}.`}</p>}
      </section>

      <section className={css.group} aria-labelledby="zb-account-resets">
        <div className={css.row}>
          <div className={css.rowText}>
            <h3 className={css.rowTitle} id="zb-account-resets">Banked resets</h3>
            <p className={css.rowHint}>
              {credits === 0 ? 'No resets banked.' : `${credits} banked reset${credits === 1 ? '' : 's'}. Each one starts your 5-hour and weekly limits over.`}
            </p>
          </div>
          <Button
            ref={resetButton} variant="outline" size="sm" className={css.action}
            disabled={credits === 0 || !hasLimit || resetBusy}
            title={!hasLimit ? "You don't have a limit right now, so there's nothing to reset." : undefined}
            onClick={() => { setResetNote(null); setConfirming(true) }}
          >
            Use a reset
          </Button>
        </div>
        {resetNote !== null && <p className={resetNote.ok ? css.okNote : css.errorNote} role="status">{resetNote.text}</p>}
      </section>

      <section className={css.group} aria-labelledby="zb-account-computer">
        <h3 className={css.groupTitle} id="zb-account-computer">This computer</h3>
        <div className={css.row}>
          <div className={css.rowText}>
            <p className={css.rowTitle}>{account?.key.name || 'API key'}</p>
            <p className={css.rowHint}>
              {account === null
                ? 'A key you added yourself.'
                : [account.key.prefix === '' ? null : `${account.key.prefix}…`, account.key.expiresAt === null ? 'Never expires' : `Expires ${dateLabel(account.key.expiresAt) ?? account.key.expiresAt}`]
                  .filter(Boolean).join(' · ')}
            </p>
          </div>
          <Button variant="outline" size="sm" className={css.action} onClick={() => { openLink(`${site}/keys`) }}>Manage keys</Button>
        </div>
        <div className={css.row}>
          <div className={css.rowText}>
            <p className={css.rowTitle}>Sign out</p>
            <p className={css.rowHint}>
              Revokes the key and removes it from this computer. A key you added yourself is only removed; revoke it on the API keys page.
            </p>
          </div>
          <Button
            variant="outline" size="sm" className={css.action} disabled={signingOut} data-zerobounds-sign-out=""
            onClick={() => { setSigningOut(true); void zb.signOut().finally(() => { setSigningOut(false) }) }}
          >
            {signingOut ? 'Signing out…' : 'Sign out'}
          </Button>
        </div>
      </section>

      <Modal
        open={confirming}
        onClose={() => { if (!resetBusy) { setConfirming(false); resetButton.current?.focus() } }}
        title="Use a reset?"
        closeLabel="Close"
        description={`${tightest < 100 ? `Your 5-hour and weekly limits go back to 100%. Right now you have ${tightest}% left on the tighter one.` : 'Your 5-hour and weekly limits start fresh.'} You'll have ${Math.max(0, credits - 1)} reset${credits - 1 === 1 ? '' : 's'} left.`}
        footer={(
          <>
            <Button variant="ghost" disabled={resetBusy} onClick={() => { setConfirming(false); resetButton.current?.focus() }}>Cancel</Button>
            <Button variant="primary" disabled={resetBusy} data-modal-autofocus="" onClick={() => { void spend() }}>{resetBusy ? 'Working…' : 'Use reset'}</Button>
          </>
        )}
      />
    </div>
  )
}
