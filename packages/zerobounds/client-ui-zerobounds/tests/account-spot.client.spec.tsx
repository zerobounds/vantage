// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ZeroboundsAccount } from '@deepseek-ai/dsh-zerobounds/types'
import { AccountSpot } from '../src/client/AccountSpot.tsx'

afterEach(cleanup)

const ACCOUNT: ZeroboundsAccount = {
  name: 'Ada Lovelace', email: 'ada@example.com', key: { name: 'Harness on laptop', prefix: 'zbt_signin_a', expiresAt: null },
}
const hook = (value: ZeroboundsAccount | null) => <T,>(select: (v: ZeroboundsAccount | null) => T): T => select(value)

describe('Zerobounds account spot', () => {
  it('shows the name, the email and Sign out when wide', async () => {
    const signOut = vi.fn(async () => {})
    const view = render(<AccountSpot wide useZbAccount={hook(ACCOUNT)} signOut={signOut} />)
    const group = view.getByRole('group', { name: 'Signed in to Zerobounds as Ada Lovelace (ada@example.com)' })
    expect(group.textContent).toContain('Ada Lovelace')
    expect(group.textContent).toContain('ada@example.com')
    fireEvent.click(view.getByRole('button', { name: 'Sign out' }))
    await waitFor(() => { expect(signOut).toHaveBeenCalledTimes(1) })
  })

  it('uses the email as the label when there is no name', () => {
    const view = render(<AccountSpot wide useZbAccount={hook({ ...ACCOUNT, name: null })} signOut={async () => {}} />)
    const group = view.getByRole('group', { name: 'Signed in to Zerobounds as ada@example.com' })
    expect(group.textContent?.match(/ada@example\.com/gu)).toHaveLength(1)
  })

  it('shows only an avatar in the rail', () => {
    const view = render(<AccountSpot wide={false} useZbAccount={hook(ACCOUNT)} signOut={async () => {}} />)
    expect(view.getByRole('img', { name: /Ada Lovelace/u }).textContent).toBe('A')
    expect(view.queryByRole('button', { name: 'Sign out' })).toBeNull()
  })

  it('renders nothing without an account (pasted or environment key)', () => {
    const view = render(<AccountSpot wide useZbAccount={hook(null)} signOut={async () => {}} />)
    expect(view.container.innerHTML).toBe('')
  })
})
