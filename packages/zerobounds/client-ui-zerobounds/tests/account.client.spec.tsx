// @vitest-environment jsdom
/** The account launcher, Settings > Account, the sign-in panel and the browser-side controller. */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  ZeroboundsAccount, ZeroboundsSignInView, ZeroboundsUsageSnapshot, ZeroboundsUsageWindow,
} from '@deepseek-ai/dsh-zerobounds/types'
import { AccountLauncher } from '../src/client/AccountLauncher.tsx'
import { AccountSection } from '../src/client/AccountSection.tsx'
import { SignInPanel } from '../src/client/SignInPanel.tsx'
import { ZeroboundsController, type ControllerEnvironment, type OpenedWindow, type ZeroboundsRemote } from '../src/client/controller.ts'
import { formatTokens, initials, untilLabel } from '../src/client/format.ts'
import { pillLabel } from '../src/client/UsagePill.tsx'

afterEach(cleanup)

const ACCOUNT: ZeroboundsAccount = {
  name: 'Ada Lovelace', email: 'ada@example.com',
  key: { name: 'Harness on laptop', prefix: 'zbt_signin_a', expiresAt: '2027-11-28T12:00:00.000Z' },
  staff: false,
}
const hours = (n: number) => new Date(Date.now() + n * 3_600_000).toISOString()
const usageWindow = (limit: number, used: number, resetsAt: string | null): ZeroboundsUsageWindow => ({
  limit, used, remaining: limit - used, percentUsed: Math.round((used / limit) * 1000) / 10, resetsAt, period: 'day',
})
const USAGE: ZeroboundsUsageSnapshot = {
  configured: true, origin: 'chat.zerobounds.org', siteUrl: 'https://chat.zerobounds.org', setBy: 'site default', unlimited: false,
  session: usageWindow(1_000_000, 380_000, hours(4)),
  weekly: usageWindow(5_000_000, 600_000, hours(100)),
  apiKey: usageWindow(200_000, 50_000, hours(10)),
  resetCredits: 1, lastTurn: null, level: 'ok', warning: null, statusLine: '', report: 'report', updatedAt: null, error: null,
}
const SIGNED_OUT: ZeroboundsUsageSnapshot = { ...USAGE, configured: false, session: null, weekly: null, apiKey: null, resetCredits: null }
const hook = <V,>(value: V) => <T,>(select: (v: V) => T): T => select(value)
const ok = <T,>(value: T) => Promise.resolve({ ok: true as const, value })

function attempt(patch: Partial<ZeroboundsSignInView>): ZeroboundsSignInView {
  return { id: 'a1', method: 'browser', phase: 'waiting', authorizeUrl: 'https://chat.zerobounds.org/connect/t0k3n', userCode: null, verificationUri: null, error: null, ...patch }
}
function remote(overrides: Partial<ZeroboundsRemote> = {}): ZeroboundsRemote {
  return {
    snapshot: () => ok(USAGE), refresh: () => ok(USAGE), account: () => ok(ACCOUNT),
    signOut: () => ok({ removed: true, stillConfigured: false, usage: SIGNED_OUT, revocation: 'revoked', message: null }),
    signIn: () => ok(attempt({})), signInState: () => ok(null), cancelSignIn: () => ok(null),
    saveKey: () => ok({ ok: true, error: null, usage: USAGE }),
    useReset: () => ok({ ok: true, error: null, usage: { ...USAGE, resetCredits: 0 } }),
    session: () => Promise.resolve({ ok: false as const, error: new Error('old Host') }),
    setBackend: () => Promise.resolve({ ok: false as const, error: new Error('old Host') }),
    modelBackends: () => ok({}),
    ...overrides,
  }
}
function env(overrides: Partial<ControllerEnvironment> = {}): ControllerEnvironment {
  return { desktop: false, open: () => null, setTimeout: () => 0, clearTimeout: () => {}, ...overrides }
}

describe('format', () => {
  it('words numbers and times the way the chat site does', () => {
    expect(formatTokens(992_000)).toBe('992K')
    expect(formatTokens(1_000_000)).toBe('1M')
    expect(formatTokens(1_250_000)).toBe('1.3M')
    expect(untilLabel(new Date(Date.now() + (3 * 60 + 59) * 60_000 + 30_000).toISOString())).toBe('3h 59m')
    expect(untilLabel(new Date(Date.now() - 1000).toISOString())).toBeNull()
    expect(initials(ACCOUNT)).toBe('AL')
    expect(initials({ ...ACCOUNT, name: null, email: 'grace.hopper@example.com' })).toBe('GH')
  })

  it('labels the composer pill by what is left', () => {
    expect(pillLabel(USAGE)).toBe('5h 62% left · week 88% left')
    expect(pillLabel({ ...USAGE, apiKey: usageWindow(200_000, 190_000, null) })).toBe('5h 62% left · week 88% left · key 5% left')
    expect(pillLabel(SIGNED_OUT)).toBe('Not signed in')
  })
})

describe('account launcher', () => {
  it('shows who is signed in and opens Account, the keys page and Sign out', async () => {
    const openSettings = vi.fn()
    const openLink = vi.fn()
    const signOut = vi.fn(async () => {})
    const view = render(<AccountLauncher wide signInAfterSignOut openSettings={openSettings} openLink={openLink} signOut={signOut}
      useZbAccount={hook<ZeroboundsAccount | null>(ACCOUNT)} useZbUsage={hook<ZeroboundsUsageSnapshot | null>(USAGE)} />)
    const trigger = view.getByRole('button', { name: 'Account and settings for Ada Lovelace' })
    expect(trigger.textContent).toContain('Ada Lovelace')
    expect(trigger.textContent).toContain('ada@example.com')
    expect(trigger.textContent).toContain('AL')
    fireEvent.click(trigger)
    fireEvent.click(await view.findByRole('menuitem', { name: 'Account' }))
    expect(openSettings).toHaveBeenCalledWith('zerobounds-account')
    fireEvent.click(trigger)
    fireEvent.click(await view.findByRole('menuitem', { name: 'Manage API keys' }))
    expect(openLink).toHaveBeenCalledWith('https://chat.zerobounds.org/keys')
    fireEvent.click(trigger)
    fireEvent.click(await view.findByRole('menuitem', { name: 'Sign out' }))
    await waitFor(() => { expect(signOut).toHaveBeenCalledTimes(1) })
    // Signed out, the Account page offers to sign in again.
    await waitFor(() => { expect(openSettings).toHaveBeenLastCalledWith('zerobounds-account') })
  })

  it('leaves Settings closed after Sign out on Desktop, which returns to its welcome window', async () => {
    const openSettings = vi.fn()
    const signOut = vi.fn(async () => {})
    const view = render(<AccountLauncher wide signInAfterSignOut={false} openSettings={openSettings} openLink={() => {}} signOut={signOut}
      useZbAccount={hook<ZeroboundsAccount | null>(ACCOUNT)} useZbUsage={hook<ZeroboundsUsageSnapshot | null>(USAGE)} />)
    fireEvent.click(view.getByRole('button', { name: 'Account and settings for Ada Lovelace' }))
    fireEvent.click(await view.findByRole('menuitem', { name: 'Sign out' }))
    await waitFor(() => { expect(signOut).toHaveBeenCalledTimes(1) })
    expect(openSettings).not.toHaveBeenCalled()
  })

  it('offers Sign in when no key is configured', async () => {
    const openSettings = vi.fn()
    const view = render(<AccountLauncher wide signInAfterSignOut openSettings={openSettings} openLink={() => {}} signOut={async () => {}}
      useZbAccount={hook<ZeroboundsAccount | null>(null)} useZbUsage={hook<ZeroboundsUsageSnapshot | null>(SIGNED_OUT)} />)
    const trigger = view.getByRole('button', { name: 'Account and settings' })
    expect(trigger.textContent).toContain('Sign in')
    fireEvent.click(trigger)
    expect(view.queryByRole('menuitem', { name: 'Sign out' })).toBeNull()
    fireEvent.click(await view.findByRole('menuitem', { name: 'Sign in' }))
    expect(openSettings).toHaveBeenCalledWith('zerobounds-account')
  })
})

function section(zb: ZeroboundsController, usage: ZeroboundsUsageSnapshot | null, account: ZeroboundsAccount | null) {
  return <AccountSection zb={zb} openLink={() => {}}
    useZbUsage={hook(usage)} useZbAccount={hook(account)} useZbAccountKnown={hook(true)}
    useZbSignIn={hook<ZeroboundsSignInView | null>(null)} useZbPageBlocked={hook(false)} useZbSignOutNote={hook<string | null>(null)} />
}

describe('Settings > Account', () => {
  it('shows the profile, the limits with exact numbers, the key and Sign out', () => {
    const zb = new ZeroboundsController(remote(), env())
    const view = render(section(zb, USAGE, ACCOUNT))
    const text = view.container.textContent ?? ''
    expect(text).toContain('Ada Lovelace')
    expect(text).toContain('ada@example.com')
    expect(text).toMatch(/5-hour62% left/u)
    expect(text).toContain('620K of 1M tokens left · Resets in')
    expect(text).toContain('This key, today')
    expect(text).toContain('Harness on laptop')
    expect(text).toMatch(/Expires \w+/u)
    expect(view.getByRole('button', { name: 'Sign out' })).toBeTruthy()
    expect(view.getByRole('meter', { name: '5-hour limit left' }).getAttribute('aria-valuenow')).toBe('62')
  })

  it('says a pasted key has no profile and still shows usage', () => {
    const zb = new ZeroboundsController(remote(), env())
    const view = render(section(zb, USAGE, null))
    expect(view.container.textContent).toContain('Signed in with an API key. Sign in with Zerobounds to see your profile.')
    expect(view.container.textContent).toContain('Weekly')
    expect(view.getByRole('button', { name: 'Sign in with Zerobounds' })).toBeTruthy()
  })

  it('uses a banked reset only after confirming', async () => {
    const useReset = vi.fn(() => ok({ ok: true, error: null, usage: { ...USAGE, resetCredits: 0 } }))
    const zb = new ZeroboundsController(remote({ useReset }), env())
    const view = render(section(zb, USAGE, ACCOUNT))
    fireEvent.click(view.getByRole('button', { name: 'Use a reset' }))
    const dialog = await view.findByRole('dialog')
    expect(dialog.textContent).toContain("You'll have 0 resets left.")
    expect(useReset).not.toHaveBeenCalled()
    fireEvent.click(view.getByRole('button', { name: 'Use reset' }))
    await waitFor(() => { expect(useReset).toHaveBeenCalledTimes(1) })
    await view.findByText(/Reset used\./u)
  })

  it('disables Use a reset, visibly, when none are banked', () => {
    const zb = new ZeroboundsController(remote(), env())
    const view = render(section(zb, { ...USAGE, resetCredits: 0 }, ACCOUNT))
    expect((view.getByRole('button', { name: 'Use a reset' }) as HTMLButtonElement).disabled).toBe(true)
    expect(view.container.textContent).toContain('No resets banked.')
  })

  it('offers sign-in when signed out', () => {
    const zb = new ZeroboundsController(remote(), env())
    const view = render(section(zb, SIGNED_OUT, null))
    expect(view.getByRole('button', { name: 'Sign in with Zerobounds' })).toBeTruthy()
    expect(view.getByRole('button', { name: 'Use a code instead' })).toBeTruthy()
    expect(view.getByRole('button', { name: 'Add an API key' })).toBeTruthy()
  })
})

function panel(zb: ZeroboundsController, signIn: ZeroboundsSignInView | null, blocked = false) {
  return <SignInPanel variant="home" zb={zb} useZbSignIn={hook(signIn)} useZbPageBlocked={hook(blocked)}
    useZbUsage={hook<ZeroboundsUsageSnapshot | null>(SIGNED_OUT)} onDismiss={() => {}} />
}

describe('sign-in panel', () => {
  it('shows the device code and moves focus to the new heading', () => {
    const zb = new ZeroboundsController(remote(), env())
    const view = render(panel(zb, null))
    expect(view.getByRole('heading', { name: 'Sign in to Harness' })).toBeTruthy()
    view.rerender(panel(zb, attempt({ method: 'device', authorizeUrl: null, userCode: 'ABCD-EFGH', verificationUri: 'https://chat.zerobounds.org/connect' })))
    const heading = view.getByRole('heading', { name: 'Enter this code' })
    expect(document.activeElement).toBe(heading)
    expect(view.getByText('ABCD-EFGH')).toBeTruthy()
    expect(view.getByRole('link', { name: 'chat.zerobounds.org/connect' }).getAttribute('href')).toBe('https://chat.zerobounds.org/connect')
  })

  it('offers the sign-in page as a link when the pop-up was blocked', () => {
    const zb = new ZeroboundsController(remote(), env())
    const view = render(panel(zb, attempt({}), true))
    expect(view.getByRole('heading', { name: 'Continue in your browser' })).toBeTruthy()
    expect(view.getByRole('link', { name: 'Open the sign-in page' }).getAttribute('href')).toBe('https://chat.zerobounds.org/connect/t0k3n')
  })

  it('checks a pasted key on the Host and shows why it was refused', async () => {
    const saveKey = vi.fn(() => ok({ ok: false, error: "That key didn't work.", usage: SIGNED_OUT }))
    const zb = new ZeroboundsController(remote({ saveKey }), env())
    const view = render(panel(zb, null))
    fireEvent.click(view.getByRole('button', { name: 'Add an API key' }))
    const input = view.getByLabelText('API key')
    expect(document.activeElement).toBe(input)
    expect((view.getByRole('button', { name: 'Save key' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(input, { target: { value: 'zbt_wrong' } })
    fireEvent.click(view.getByRole('button', { name: 'Save key' }))
    expect((await view.findByRole('alert')).textContent).toBe("That key didn't work.")
    expect(saveKey).toHaveBeenCalledWith('zbt_wrong')
  })
})

describe('controller', () => {
  it('opens a blank tab during the click and sends it to the approval page', async () => {
    const replace = vi.fn()
    const tab: OpenedWindow = { closed: false, location: { replace }, close: vi.fn() }
    const open = vi.fn(() => tab)
    const zb = new ZeroboundsController(remote(), env({ open }))
    await zb.signInWithBrowser()
    expect(open).toHaveBeenCalledWith('')
    expect(replace).toHaveBeenCalledWith('https://chat.zerobounds.org/connect/t0k3n')
    expect(zb.pageBlocked.getSnapshot()).toBe(false)
  })

  it('reports a blocked pop-up, and on Desktop hands the page to the system browser', async () => {
    const blocked = new ZeroboundsController(remote(), env({ open: () => null }))
    await blocked.signInWithBrowser()
    expect(blocked.pageBlocked.getSnapshot()).toBe(true)
    const open = vi.fn((_url: string) => null)
    const desktop = new ZeroboundsController(remote(), env({ desktop: true, open }))
    await desktop.signInWithBrowser()
    expect(open).toHaveBeenCalledWith('https://chat.zerobounds.org/connect/t0k3n')
    expect(open).not.toHaveBeenCalledWith('')
    expect(desktop.pageBlocked.getSnapshot()).toBe(false)
  })

  it('uses a code when the Host is on another machine (its loopback callback is out of reach)', async () => {
    const signIn = vi.fn((method: 'browser' | 'device') => ok(attempt({ method, authorizeUrl: null, userCode: 'ABCD-EFGH' })))
    const open = vi.fn(() => null)
    const zb = new ZeroboundsController(remote({ signIn }), env({ remoteHost: true, open }))
    await zb.signInWithBrowser()
    expect(signIn).toHaveBeenCalledWith('device')
    expect(open).not.toHaveBeenCalled()
  })

  it('follows the attempt until the key lands, then reads usage and the profile', async () => {
    let tick: (() => void) | undefined
    const account = vi.fn(() => ok(ACCOUNT))
    const refresh = vi.fn(() => ok(USAGE))
    const signInState = vi.fn(() => ok(attempt({ phase: 'done', authorizeUrl: null })))
    const zb = new ZeroboundsController(remote({ account, refresh, signInState }),
      env({ desktop: true, open: () => null, setTimeout: (handler) => { tick = handler; return 1 } }))
    await zb.signInWithBrowser()
    expect(zb.signIn.getSnapshot()?.phase).toBe('waiting')
    await act(async () => { tick?.(); await Promise.resolve(); await Promise.resolve() })
    await waitFor(() => { expect(zb.signIn.getSnapshot()?.phase).toBe('done') })
    expect(refresh).toHaveBeenCalled()
    await waitFor(() => { expect(account).toHaveBeenCalled() })
  })

  it('signs out to the signed-out state', async () => {
    const zb = new ZeroboundsController(remote(), env())
    zb.poll()
    await waitFor(() => { expect(zb.usage.getSnapshot()?.configured).toBe(true) })
    await zb.signOut()
    expect(zb.usage.getSnapshot()?.configured).toBe(false)
    expect(zb.account.getSnapshot()).toBeNull()
    expect(zb.signOutNote.getSnapshot()).toBeNull()
  })

  it('shows what sign-out said about a key it could not revoke', async () => {
    const message = 'Removed the key from this computer. Pasted keys stay active until you revoke them on the API keys page.'
    const zb = new ZeroboundsController(remote({
      signOut: () => ok({ removed: true, stillConfigured: false, usage: SIGNED_OUT, revocation: 'pasted', message }),
    }), env())
    await zb.signOut()
    expect(zb.signOutNote.getSnapshot()).toBe(message)
    const view = render(<AccountSection zb={zb} openLink={() => {}}
      useZbUsage={hook(SIGNED_OUT)} useZbAccount={hook<ZeroboundsAccount | null>(null)} useZbAccountKnown={hook(true)}
      useZbSignIn={hook<ZeroboundsSignInView | null>(null)} useZbPageBlocked={hook(false)}
      useZbSignOutNote={hook<string | null>(message)} />)
    expect(view.getByRole('status').textContent).toBe(message)
  })

  it('does not open a sign-in page on another site', () => {
    const open = vi.fn(() => null)
    const zb = new ZeroboundsController(remote(), env({ open }))
    zb.usage.set(USAGE)
    zb.openApprovalPage('javascript://chat.zerobounds.org/connect?%0aalert(1)')
    expect(open).not.toHaveBeenCalled()
    zb.openApprovalPage(`${USAGE.siteUrl}/connect/abc`)
    expect(open).toHaveBeenCalledTimes(1)
  })
})
