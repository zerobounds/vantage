/**
 * The sidebar foot's account launcher, as on chat.zerobounds.org: avatar,
 * name, "Account and settings", and a menu with Account, Settings, the API
 * keys page and Sign out. It occupies `settings.launcher`, so it is also the
 * way into Settings.
 */
import { useRef, useState } from 'react'
import {
  ICON_REGULAR_STROKE, IconChevronsUpDownOutlineRegular, IconLinkOutlineRegular, IconSettingsOutlineRegular, IconUserOutlineRegular,
  Menu, Tooltip, type MenuEntry,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type { ZeroboundsAccount, ZeroboundsUsageSnapshot } from '@deepseek-ai/dsh-zerobounds/types'
import { Avatar } from './parts.tsx'
import css from './AccountLauncher.module.css'

/** Owner share of `settings.launcher` plus this plugin's hooks and actions. */
export interface AccountLauncherProps {
  wide: boolean
  settingsShortcut?: { readonly keys: readonly string[]; readonly aria?: string | undefined }
  openSettings: (sectionId?: string) => void
  useZbAccount: SnapshotSelectorHook<ZeroboundsAccount | null>
  useZbUsage: SnapshotSelectorHook<ZeroboundsUsageSnapshot | null>
  signOut: () => Promise<void>
  /** Opens a link in a new tab, or the system browser on Desktop. */
  openLink: (url: string) => void
  /**
   * After Sign out, open the Account page's sign-in choices (the Web UI). Desktop returns to its
   * welcome window instead, so it leaves Settings closed.
   */
  signInAfterSignOut: boolean
}

/** Account page id in the Settings dialog. */
export const ACCOUNT_SECTION = 'zerobounds-account'

function SignOutIcon() {
  return <svg width="14" height="14" viewBox="-.5 -.5 17 17" fill="none" aria-hidden="true" strokeWidth={ICON_REGULAR_STROKE}>
    <path vectorEffect="non-scaling-stroke" d="M5.5 1.5H3C2.17 1.5 1.5 2.17 1.5 3V13C1.5 13.83 2.17 14.5 3 14.5H5.5M5 8H14.5M10.5 4L14.5 8L10.5 12" stroke="currentColor" strokeLinejoin="round" />
  </svg>
}

/**
 * Render the launcher row (wide) or avatar (rail) and its menu.
 * @param props - see {@link AccountLauncherProps}.
 * @returns the launcher.
 */
export function AccountLauncher(props: AccountLauncherProps) {
  const { wide, settingsShortcut, openSettings, useZbAccount, useZbUsage, signOut, openLink, signInAfterSignOut } = props
  const account = useZbAccount(value => value)
  const configured = useZbUsage(value => value?.configured ?? null)
  const site = useZbUsage(value => value?.siteUrl ?? 'https://chat.zerobounds.org')
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const signedOut = configured === false
  const label = account !== null ? account.name ?? account.email : signedOut ? 'Sign in' : configured === true ? 'API key' : 'Account'
  const sublabel = account !== null && account.name !== null ? account.email : 'Account and settings'
  const items: MenuEntry[] = [
    ...(!wide && account !== null ? [{ type: 'label' as const, id: 'who', text: account.email }] : []),
    { id: 'account', label: signedOut ? 'Sign in' : 'Account', icon: <IconUserOutlineRegular size={14} /> },
    { id: 'settings', label: 'Settings', icon: <IconSettingsOutlineRegular size={14} />, ...(settingsShortcut === undefined ? {} : { shortcut: settingsShortcut }) },
    { id: 'keys', label: 'Manage API keys', icon: <IconLinkOutlineRegular size={14} /> },
    ...(signedOut ? [] : [
      { type: 'separator' as const, id: 'sep' },
      { id: 'sign-out', label: 'Sign out', icon: <SignOutIcon />, disabled: busy },
    ]),
  ]
  const accessible = account !== null ? `Account and settings for ${account.name ?? account.email}` : 'Account and settings'
  const button = (
    <button
      ref={trigger} type="button" className={css.trigger} data-collapsed={!wide} data-zerobounds-launcher=""
      aria-label={accessible} aria-haspopup="menu" aria-expanded={open} onClick={() => { setOpen(value => !value) }}
    >
      {account !== null
        ? <Avatar account={account} size={wide ? 28 : 26} />
        : <span className={css.blank} aria-hidden="true"><IconUserOutlineRegular size={14} /></span>}
      {wide && (
        <>
          <span className={css.text}>
            <span className={css.name}>{label}</span>
            <span className={css.sub}>{sublabel}</span>
          </span>
          <span className={css.chevron} aria-hidden="true"><IconChevronsUpDownOutlineRegular size={14} /></span>
        </>
      )}
    </button>
  )
  return (
    <div className={css.root}>
      <Menu
        open={open} side="top" portal autoFocus className={css.anchor} listClassName={css.menu}
        anchor={wide ? button : <Tooltip label={accessible} side="right" disabled={open}>{button}</Tooltip>}
        items={items}
        onClose={() => { setOpen(false) }}
        onSelect={(id) => {
          setOpen(false)
          if (id === 'account') { trigger.current?.focus(); openSettings(ACCOUNT_SECTION) }
          else if (id === 'settings') { trigger.current?.focus(); openSettings() }
          else if (id === 'keys') openLink(`${site}/keys`)
          else if (id === 'sign-out') {
            setBusy(true)
            // Signed out, the Account page shows the sign-in choices, as the site returns to its sign-in page.
            void signOut().finally(() => {
              setBusy(false)
              if (signInAfterSignOut) openSettings(ACCOUNT_SECTION)
              else trigger.current?.focus()
            })
          }
        }}
      />
    </div>
  )
}
