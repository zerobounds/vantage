/**
 * The signed-out home. Wraps the Conversation body (`conversation.hero.frame`)
 * and, on the blank home while no Zerobounds key is configured, covers it with
 * the sign-in card. The body stays mounted underneath (inert), so the composer
 * is ready the moment the key lands. "Not now" hides the card for this page.
 */
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type { ZeroboundsSignInView, ZeroboundsUsageSnapshot } from '@deepseek-ai/dsh-zerobounds/types'
import type { ZeroboundsController } from './controller.ts'
import { SignInPanel } from './SignInPanel.tsx'
import css from './SignInFrame.module.css'

const DISMISSED = 'zerobounds.sign-in.dismissed'

function readDismissed(): boolean {
  try { return sessionStorage.getItem(DISMISSED) === '1' } catch (_unavailable) { return false }
}

/** HOC owner share plus this plugin's hooks. */
export interface SignInFrameProps {
  hero: boolean
  children?: ReactNode
  zb: ZeroboundsController
  useZbUsage: SnapshotSelectorHook<ZeroboundsUsageSnapshot | null>
  useZbSignIn: SnapshotSelectorHook<ZeroboundsSignInView | null>
  useZbPageBlocked: SnapshotSelectorHook<boolean>
}

/**
 * Render the body, covered by the sign-in card when signed out on the home.
 * @param props - see {@link SignInFrameProps}.
 * @returns the wrapped body.
 */
export function SignInFrame({ hero, children, zb, useZbUsage, useZbSignIn, useZbPageBlocked }: SignInFrameProps) {
  const configured = useZbUsage(value => value?.configured ?? null)
  const [dismissed, setDismissed] = useState(readDismissed)
  const show = hero && configured === false && !dismissed
  const wrapper = useRef<HTMLDivElement>(null)
  const shown = useRef(show)
  // When the card goes away because the key landed, hand focus to the composer.
  useEffect(() => {
    if (shown.current && !show && configured === true) {
      wrapper.current?.querySelector<HTMLElement>('[data-composer-input][contenteditable="true"]')?.focus()
    }
    shown.current = show
  }, [show, configured])
  const inert = show ? { inert: '', 'aria-hidden': true } : {}
  return (
    <>
      {show && (
        <SignInPanel
          variant="home" zb={zb} useZbSignIn={useZbSignIn} useZbPageBlocked={useZbPageBlocked} useZbUsage={useZbUsage}
          onDismiss={() => {
            try { sessionStorage.setItem(DISMISSED, '1') } catch (_unavailable) { /* hidden for this render only */ }
            setDismissed(true)
          }}
        />
      )}
      <div ref={wrapper} className={css.passthrough} {...inert as Record<string, unknown>}>{children}</div>
    </>
  )
}
