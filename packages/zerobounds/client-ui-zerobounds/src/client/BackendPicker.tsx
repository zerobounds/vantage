/**
 * Staff backend choice in the model menu, under Model and Effort: a
 * "Backend · Auto" row that opens a pane with Auto, GPU and Tinker.
 */
import { useState } from 'react'
import { IconCheckOutlineRegular, IconChevronRightOutlineRegular, StateDot } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsRuntime, SnapshotSelectorHook } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type {} from '@deepseek-ai/dsh-agent'
import type { ZeroboundsAccount, ZeroboundsBackend, ZeroboundsModelBackends, ZeroboundsSessionView } from '@deepseek-ai/dsh-zerobounds/types'
import css from './BackendPicker.module.css'

/** Model-menu detail pane key. */
export const BACKEND_PANE = 'zerobounds-backend'

/** What both entries receive from the registration. */
export interface BackendPickerInjected {
  useZbAccount: SnapshotSelectorHook<ZeroboundsAccount | null>
  useZbChat: SnapshotSelectorHook<ZeroboundsSessionView | null>
  useZbModelBackends: SnapshotSelectorHook<ZeroboundsModelBackends | null>
  /** The Zerobounds provider route id. */
  provider: string
  /** Read the chat's backend and the model list once the menu opens. */
  read: () => void
  /** Save the choice; null when saved, else why not. */
  choose: (backend: ZeroboundsBackend) => Promise<string | null>
}

/** Full props of the root-menu row. */
export type BackendRowProps = PropsRuntime<'conversation.input.model.options'> & BackendPickerInjected

/** Full props of the pane. */
export type BackendPaneProps = PropsRuntime<'conversation.input.model.pane'> & BackendPickerInjected

const NAMES: Record<ZeroboundsBackend, string> = { auto: 'Auto', gpu: 'GPU', tinker: 'Tinker' }

/**
 * Whether this Session can pick a backend: a staff account, a top-level chat, on Zerobounds.
 * @param props - Session hooks and the injected stores.
 * @returns the model the chat uses (undefined while unknown), or null when the picker is hidden.
 */
function useEligible(props: BackendRowProps | BackendPaneProps): { model: string | undefined } | null {
  const staff = props.useZbAccount(account => account?.staff === true)
  const child = props.useSession(snapshot => snapshot.subagent !== null)
  const selection = props.useProjection('modelSelection')
  const current = selection?.next ?? selection?.lastUsed ?? null
  if (!staff || child) return null
  if (current !== null && current.provider !== props.provider) return null
  return { model: current?.model }
}

/**
 * The root-menu row: "Backend" with the current choice.
 * @param props - Session projection, pane navigation and the injected stores.
 * @returns the row for staff accounts, else nothing.
 */
export function BackendRow(props: BackendRowProps) {
  const eligible = useEligible(props)
  const backend = props.useZbChat(view => view?.backend ?? 'auto')
  if (eligible === null) return null
  return (
    <button
      type="button"
      role="menuitem"
      className={css.summary}
      data-model-menu-pane={BACKEND_PANE}
      disabled={props.locked}
      onClick={() => { props.read(); props.openPane({ key: BACKEND_PANE, title: 'Backend' }) }}
    >
      <span className={css.summaryLabel}>Backend</span>
      <span className={css.state}>{NAMES[backend]}</span>
      <IconChevronRightOutlineRegular className={css.chevron} aria-hidden="true" />
    </button>
  )
}

/**
 * The pane: Auto, GPU and Tinker. GPU is off when the chat's model is not on our GPUs.
 * @param props - Session projection, menu controls and the injected stores.
 * @returns the choices for staff accounts, else nothing.
 */
export function BackendPane(props: BackendPaneProps) {
  const eligible = useEligible(props)
  const backend = props.useZbChat(view => view?.backend ?? 'auto')
  const backends = props.useZbModelBackends(value => value)
  const [pending, setPending] = useState<ZeroboundsBackend | null>(null)
  if (eligible === null) return null
  const modelBackends = eligible.model === undefined ? undefined : backends?.[eligible.model]
  const noGpu = modelBackends !== undefined && !modelBackends.includes('gpu')
  const pick = (next: ZeroboundsBackend): void => {
    if (next === backend) { props.dismiss(); return }
    setPending(next)
    void props.choose(next).then((failure) => {
      if (failure !== null) props.reportFailure(failure)
    }).finally(() => { setPending(null) })
  }
  return (
    <div className={css.pane} role="menu" aria-label="Backend">
      {(['auto', 'gpu', 'tinker'] as const).map((option, index) => {
        const disabled = props.locked || pending !== null || (option === 'gpu' && noGpu)
        return (
          <button
            key={option}
            type="button"
            role="menuitemradio"
            aria-checked={backend === option}
            className={backend === option ? `${css.option} ${css.selected}` : css.option}
            disabled={disabled}
            autoFocus={index === 0}
            onClick={() => { pick(option) }}
          >
            <span className={css.optionCopy}>
              <span className={css.optionName}>{NAMES[option]}</span>
              {option === 'gpu' && noGpu && <span className={css.optionNote}>This model isn&apos;t on our GPUs</span>}
            </span>
            <span className={css.check}>
              {pending === option ? <StateDot state="ongoing" /> : backend === option ? <IconCheckOutlineRegular /> : null}
            </span>
          </button>
        )
      })}
      <p className={css.description}>Auto uses our GPUs when they&apos;re up and Tinker otherwise.</p>
    </div>
  )
}
