/**
 * Sign in without a terminal: "Sign in with Zerobounds" (approve in the
 * browser), "Use a code instead" (device code), or "Add an API key". Shown on
 * the signed-out home and on the Account page. The Host runs the flow and
 * stores the key; this panel only shows where it is.
 */
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { BrandWordmark, Button, writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import { isSitePage } from '@deepseek-ai/dsh-zerobounds/site'
import type { ZeroboundsSignInView, ZeroboundsUsageSnapshot } from '@deepseek-ai/dsh-zerobounds/types'
import type { ZeroboundsController } from './controller.ts'
import css from './SignInPanel.module.css'

/** Panel props: hooks from the registration plus where it is shown. */
export interface SignInPanelProps {
  /** `home`: a centered card on the signed-out home. `section`: a block inside the Account page. */
  variant: 'home' | 'section'
  zb: Pick<ZeroboundsController, 'signInWithBrowser' | 'signInWithCode' | 'cancelSignIn' | 'dismissSignIn' | 'openApprovalPage' | 'saveKey'>
  useZbSignIn: SnapshotSelectorHook<ZeroboundsSignInView | null>
  useZbPageBlocked: SnapshotSelectorHook<boolean>
  useZbUsage: SnapshotSelectorHook<ZeroboundsUsageSnapshot | null>
  /** Home only: hide the panel for now. */
  onDismiss?: () => void
}

const ACTIVE = new Set(['starting', 'waiting', 'saving'])

/** Text of a host link, e.g. chat.zerobounds.org/connect. */
function shortUrl(url: string): string {
  try {
    const parsed = new URL(url)
    return `${parsed.host}${parsed.pathname === '/' ? '' : parsed.pathname}`
  } catch (_invalid) {
    return url
  }
}

/**
 * Render the sign-in choices, the attempt in progress, or the API key form.
 * @param props - see {@link SignInPanelProps}.
 * @returns the panel.
 */
export function SignInPanel({ variant, zb, useZbSignIn, useZbPageBlocked, useZbUsage, onDismiss }: SignInPanelProps) {
  const view = useZbSignIn(value => value)
  const blocked = useZbPageBlocked(value => value)
  const site = useZbUsage(value => value?.siteUrl ?? 'https://chat.zerobounds.org')
  const [mode, setMode] = useState<'choose' | 'key'>('choose')
  const [draft, setDraft] = useState('')
  const [keyError, setKeyError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [copied, setCopied] = useState(false)
  const heading = useRef<HTMLHeadingElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const id = useId()
  const stage = mode === 'key' ? 'key'
    : view === null ? 'choose'
      : ACTIVE.has(view.phase) ? (view.userCode !== null ? 'code' : view.phase === 'saving' ? 'saving' : 'browser')
        : view.phase === 'done' ? 'done' : view.phase === 'cancelled' ? 'choose' : 'failed'
  const firstStage = useRef(true)

  // Move focus to the new heading when the step changes, so the change is announced
  // (the key form focuses its field instead).
  useEffect(() => {
    if (firstStage.current) { firstStage.current = false; return }
    if (stage === 'key') input.current?.focus()
    else heading.current?.focus()
  }, [stage])

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => { setCopied(false) }, 2000)
    return () => { clearTimeout(timer) }
  }, [copied])

  const saveKey = async (event: FormEvent) => {
    event.preventDefault()
    if (busy) return
    if (draft.trim() === '') { setKeyError('Paste your API key first.'); input.current?.focus(); return }
    setBusy(true)
    setKeyError(null)
    const error = await zb.saveKey(draft)
    setBusy(false)
    if (error === null) { setDraft(''); setMode('choose'); return }
    setKeyError(error)
    input.current?.focus()
  }

  const keysPage = <a className={css.link} href={`${site}/keys`} target="_blank" rel="noopener noreferrer">API keys page</a>
  // The home card is the page's main heading; on the Account page it sits under the section.
  const Heading = variant === 'home' ? 'h1' : 'h2'
  const title = (text: string) => (
    <Heading ref={heading} tabIndex={-1} className={css.title} id={`${id}-title`}>{text}</Heading>
  )
  let body: ReactNode
  if (stage === 'key') {
    body = (
      <form className={css.form} noValidate onSubmit={(event) => { void saveKey(event) }} aria-busy={busy}>
        {title('Add an API key')}
        <p className={css.lead}>Paste a key from the {keysPage} on Zerobounds.</p>
        <div className={css.field}>
          <label className={css.label} htmlFor={`${id}-key`}>API key</label>
          <input
            ref={input} id={`${id}-key`} className={css.input} type="password" autoComplete="off" autoCapitalize="off" spellCheck={false}
            value={draft} disabled={busy} aria-invalid={keyError !== null} aria-describedby={keyError === null ? undefined : `${id}-key-error`}
            onChange={(event) => { setDraft(event.target.value); setKeyError(null) }}
          />
          {keyError !== null && <p id={`${id}-key-error`} className={css.error} role="alert">{keyError}</p>}
        </div>
        <div className={css.actions}>
          <Button variant="primary" type="submit" className={css.primary} disabled={busy || draft.trim() === ''}>{busy ? 'Checking…' : 'Save key'}</Button>
          <Button variant="ghost" className={css.quiet} disabled={busy} onClick={() => { setDraft(''); setKeyError(null); setMode('choose') }}>Back</Button>
        </div>
      </form>
    )
  } else if (stage === 'browser' && view !== null) {
    // Only a page of the site this Harness signs in to becomes a link.
    const url = view.authorizeUrl !== null && isSitePage(view.authorizeUrl, site) ? view.authorizeUrl : null
    body = (
      <>
        {title('Continue in your browser')}
        <p className={css.lead}>Approve the sign-in on the Zerobounds page that opened. This page updates when you&apos;re done.</p>
        {blocked && url !== null && (
          <p className={css.status} role="status">Your browser blocked the new tab. Open the sign-in page to continue.</p>
        )}
        <div className={css.actions}>
          {url !== null && (blocked
            ? <a className={`${css.button} ${css.buttonPrimary}`} href={url} target="_blank" rel="noopener noreferrer">Open the sign-in page</a>
            : <Button variant="outline" className={css.primary} onClick={() => { zb.openApprovalPage(url) }}>Open the sign-in page again</Button>)}
          <Button variant="ghost" className={css.quiet} onClick={() => { void zb.signInWithCode() }}>Use a code instead</Button>
          <Button variant="ghost" className={css.quiet} onClick={() => { void zb.cancelSignIn() }}>Cancel</Button>
        </div>
      </>
    )
  } else if (stage === 'code' && view !== null) {
    const uri = view.verificationUri !== null && isSitePage(view.verificationUri, site) ? view.verificationUri : `${site}/connect`
    body = (
      <>
        {title('Enter this code')}
        <p className={css.lead}>
          Go to <a className={css.link} href={uri} target="_blank" rel="noopener noreferrer">{shortUrl(uri)}</a> and enter the code. This page updates when you&apos;re done.
        </p>
        <p className={css.code} aria-label={`Code ${view.userCode ?? ''}`}>{view.userCode}</p>
        <div className={css.actions}>
          <Button variant="outline" className={css.primary} onClick={() => {
            void writeClipboard(view.userCode ?? '').then(() => { setCopied(true) }, () => { setCopied(false) })
          }}>{copied ? 'Copied' : 'Copy code'}</Button>
          <Button variant="ghost" className={css.quiet} onClick={() => { void zb.cancelSignIn() }}>Cancel</Button>
        </div>
      </>
    )
  } else if (stage === 'saving') {
    body = (
      <>
        {title('Signing in…')}
        <p className={css.lead}>Saving the key on this computer.</p>
      </>
    )
  } else if (stage === 'done') {
    body = (
      <>
        {title('You’re signed in')}
        <p className={css.lead}>Harness has a key for this computer. You can manage it on the {keysPage}.</p>
        {variant === 'section' && (
          <div className={css.actions}><Button variant="outline" className={css.primary} onClick={() => { zb.dismissSignIn() }}>Done</Button></div>
        )}
      </>
    )
  } else if (stage === 'failed' && view !== null) {
    body = (
      <>
        {title(view.phase === 'expired' ? 'The sign-in timed out' : 'Sign-in didn’t finish')}
        <p className={css.errorBox} role="alert">{view.error ?? 'Something went wrong. Try again.'}</p>
        <div className={css.actions}>
          <Button variant="primary" className={css.primary} onClick={() => { void zb.signInWithBrowser() }}>Try again</Button>
          <Button variant="ghost" className={css.quiet} onClick={() => { void zb.signInWithCode() }}>Use a code instead</Button>
          <Button variant="ghost" className={css.quiet} onClick={() => { zb.dismissSignIn(); setMode('key') }}>Add an API key</Button>
        </div>
      </>
    )
  } else {
    body = (
      <>
        {title(variant === 'home' ? 'Sign in to Harness' : 'Sign in')}
        <p className={css.lead}>Use your Zerobounds account. Harness gets its own API key for this computer.</p>
        <div className={css.actions}>
          <Button variant="primary" className={css.primary} data-zerobounds-sign-in="" onClick={() => { void zb.signInWithBrowser() }}>Sign in with Zerobounds</Button>
          <Button variant="ghost" className={css.quiet} onClick={() => { void zb.signInWithCode() }}>Use a code instead</Button>
          <Button variant="ghost" className={css.quiet} onClick={() => { setMode('key') }}>Add an API key</Button>
        </div>
      </>
    )
  }

  if (variant === 'section') {
    return <section className={css.section} aria-labelledby={`${id}-title`} aria-live="polite" data-zerobounds-sign-in-panel="section">{body}</section>
  }
  return (
    <div className={css.home} data-zerobounds-sign-in-panel="home">
      <section className={css.card} aria-labelledby={`${id}-title`} aria-live="polite">
        <div className={css.brand}><BrandWordmark size={26} /></div>
        {body}
      </section>
      {onDismiss !== undefined && stage === 'choose' && (
        <button type="button" className={css.later} onClick={onDismiss}>Not now</button>
      )}
    </div>
  )
}
