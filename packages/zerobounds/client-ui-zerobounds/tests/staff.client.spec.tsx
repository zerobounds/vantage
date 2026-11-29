// @vitest-environment jsdom
/** This chat's meter pill, the per-reply backend tag and the staff backend choice. */
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ZeroboundsAccount, ZeroboundsModelBackends, ZeroboundsSessionView } from '@deepseek-ai/dsh-zerobounds/types'
import { BackendPane, BackendRow, type BackendPaneProps, type BackendRowProps } from '../src/client/BackendPicker.tsx'
import { ChatMeterPill, chatMeterDetail } from '../src/client/ChatMeterPill.tsx'
import { ZeroboundsController, type ZeroboundsRemote } from '../src/client/controller.ts'
import { ReplyBackend, type ReplyBackendProps } from '../src/client/ReplyBackend.tsx'

afterEach(cleanup)

const hook = <V,>(value: V) => <T,>(select: (v: V) => T): T => select(value)
const VIEW: ZeroboundsSessionView = {
  backend: 'auto',
  meter: {
    sessionId: 's1', requests: 34, promptTokens: 1_190_000, completionTokens: 10_000, servedBy: { 'gpu:dedicated': 30, 'tinker': 4 },
    running: 2, queued: 1, paused: false, limits: { promptTokens: 20_000_000, requests: 1500, concurrent: 6 },
    line: '1.2M tokens in 34 requests (GPU 30, Tinker 4)', limitText: '20M tokens or 1,500 requests',
  },
}
const STAFF: ZeroboundsAccount = { name: 'Ada', email: 'ada@example.com', key: { name: 'k', prefix: 'zbt_', expiresAt: null }, staff: true }
const replies = (value: Record<string, string>) => ((_key: string, select: (v: unknown) => unknown) => select(value)) as unknown as ReplyBackendProps['useProjection']

describe('chat meter pill', () => {
  it('shows the chat total and the details as its tooltip, and reads the Host while shown', () => {
    const read = vi.fn()
    const view = render(<ChatMeterPill useZbChat={hook<ZeroboundsSessionView | null>(VIEW)} read={read} />)
    const pill = view.getByRole('button')
    expect(pill.textContent).toBe('Chat 1.2M tokens')
    expect(pill.getAttribute('title')).toBe(
      'This chat: 1.2M tokens in 34 requests (GPU 30, Tinker 4)\nPauses at 20M tokens or 1,500 requests\n2 running, 1 waiting',
    )
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('says when the chat is paused at its limit, and hides before the first request', () => {
    const pausedView = { ...VIEW, meter: { ...VIEW.meter, paused: true } }
    const paused = render(<ChatMeterPill useZbChat={hook<ZeroboundsSessionView | null>(pausedView)} read={() => {}} />)
    expect(paused.getByRole('button').textContent).toBe('Paused at limit')
    expect(paused.getByRole('button').getAttribute('data-level')).toBe('warn')
    cleanup()
    const fresh = { ...VIEW, meter: { ...VIEW.meter, requests: 0 } }
    const empty = render(<ChatMeterPill useZbChat={hook<ZeroboundsSessionView | null>(fresh)} read={() => {}} />)
    expect(empty.container.textContent).toBe('')
    const idle = { ...VIEW, meter: { ...VIEW.meter, running: 0, queued: 0, limitText: null } }
    expect(chatMeterDetail(idle)).toBe('This chat: 1.2M tokens in 34 requests (GPU 30, Tinker 4)')
  })
})

describe('reply backend tag', () => {
  it('names the backend quietly, warns on the GPU-to-Tinker fallback, and shows nothing when unknown', () => {
    const map = { m1: 'gpu:serverless', m2: 'tinker', m3: 'tinker:fallback' }
    const gpu = render(<ReplyBackend messageId="m1" useProjection={replies(map)} />)
    expect(gpu.container.textContent).toBe('GPU')
    cleanup()
    expect(render(<ReplyBackend messageId="m2" useProjection={replies(map)} />).container.textContent).toBe('Tinker')
    cleanup()
    const fallback = render(<ReplyBackend messageId="m3" useProjection={replies(map)} />)
    expect(fallback.container.textContent).toBe('Answered on Tinker (GPUs unavailable)')
    expect(fallback.container.querySelector('[data-tone="warning"]')).not.toBeNull()
    cleanup()
    expect(render(<ReplyBackend messageId="m4" useProjection={replies(map)} />).container.textContent).toBe('')
  })
})

function pickerProps(overrides: Record<string, unknown> = {}) {
  const selection = { next: { provider: 'zerobounds', model: 'calamari-quiet-acorn' }, lastUsed: null }
  return {
    useZbAccount: hook<ZeroboundsAccount | null>(STAFF),
    useZbChat: hook<ZeroboundsSessionView | null>(VIEW),
    useZbModelBackends: hook<ZeroboundsModelBackends | null>({ 'calamari-quiet-acorn': ['tinker'], 'latest': ['tinker', 'gpu'] }),
    provider: 'zerobounds',
    read: vi.fn(),
    choose: vi.fn(async () => null),
    useSession: hook({ subagent: null }),
    useProjection: (() => selection) as unknown,
    locked: false, dismiss: vi.fn(), reportFailure: vi.fn(), openPane: vi.fn(),
    ...overrides,
  }
}

describe('backend choice', () => {
  it('shows a Backend row for staff only', () => {
    const props = pickerProps()
    const row = render(<BackendRow {...props as unknown as BackendRowProps} />)
    expect(row.getByRole('menuitem').textContent).toBe('BackendAuto')
    fireEvent.click(row.getByRole('menuitem'))
    expect(props.openPane).toHaveBeenCalledWith({ key: 'zerobounds-backend', title: 'Backend' })
    cleanup()
    const notStaff = pickerProps({ useZbAccount: hook<ZeroboundsAccount | null>({ ...STAFF, staff: false }) })
    const plain = render(<BackendRow {...notStaff as unknown as BackendRowProps} />)
    expect(plain.container.textContent).toBe('')
  })

  it('offers Auto, GPU and Tinker, with GPU off for a model that is not on our GPUs', async () => {
    const props = pickerProps()
    const pane = render(<BackendPane {...props as unknown as BackendPaneProps} />)
    const [auto, gpu, tinker] = pane.getAllByRole('menuitemradio')
    expect(auto!.getAttribute('aria-checked')).toBe('true')
    expect((gpu as HTMLButtonElement).disabled).toBe(true)
    expect(gpu!.textContent).toBe("GPUThis model isn't on our GPUs")
    await act(async () => { fireEvent.click(tinker!) })
    expect(props.choose).toHaveBeenCalledWith('tinker')
  })

  it('sends the choice through the Host and keeps the chat view it answers', async () => {
    const setBackend = vi.fn(async () => ({ ok: true as const, value: { ...VIEW, backend: 'gpu' as const } }))
    const zb = new ZeroboundsController({ setBackend } as unknown as ZeroboundsRemote,
      { desktop: false, open: () => null, setTimeout: () => 0, clearTimeout: () => {} })
    expect(await zb.setBackend('s1', 'gpu')).toBeNull()
    expect(setBackend).toHaveBeenCalledWith('s1', 'gpu')
    expect(zb.chat('s1').getSnapshot()?.backend).toBe('gpu')
  })
})
