/** Who answered one reply (GPU or Tinker), next to the reply's actions. Staff only: others get no data. */
import { Tag } from '@deepseek-ai/dsh-client-ui-primitives'
import type { UseProjection } from '@deepseek-ai/dsh-api-session-controller/client'
import type {} from '@deepseek-ai/dsh-zerobounds/types'
import { replyBackendLabel } from './format.ts'
import css from './ReplyBackend.module.css'

/** Props of the assistant-actions entry. */
export interface ReplyBackendProps {
  messageId: string
  useProjection: UseProjection
}

/**
 * A quiet `GPU` / `Tinker` tag, or a warning tag when our GPUs failed and Tinker answered.
 * @param props - the reply and the Session projection hook.
 * @returns the tag, or nothing when the server did not say.
 */
export function ReplyBackend({ messageId, useProjection }: ReplyBackendProps) {
  const servedBy = useProjection('zeroboundsReplies', replies => replies?.[messageId])
  if (servedBy === undefined) return null
  const label = replyBackendLabel(servedBy)
  return (
    <span className={css.root} data-reply-backend={servedBy}>
      <Tag tone={label.fallback ? 'warning' : 'quiet'}>{label.text}</Tag>
    </span>
  )
}
