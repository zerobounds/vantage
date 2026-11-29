/**
 * The chat row of a note tool call: "Saved a note: <title>" (or read, listed,
 * deleted), expandable to the note's content. Everything is derived from the
 * recorded call arguments, the persisted result metadata and the result text,
 * so a replayed conversation shows the same rows.
 */
import { useMemo, useState } from 'react'
import {
  DisclosureRow, IconBrowseOutlineRegular, IconListPenOutlineRegular, IconSearchOutlineRegular, IconTrashOutlineRegular, MarkdownText, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import type { ToolCallViewProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import type { NS } from './locales.ts'
import { markdownLabels } from './MemorySection.tsx'
import css from './NoteToolRow.module.css'

type NoteToolRowProps = ToolCallViewProps & PropsLocale<typeof NS>

/* v8 ignore next -- Non-expandable rows never invoke DisclosureRow's required toggle callback. */
const noop = (): void => undefined

type RowState = 'running' | 'ok' | 'error'

function metaOf(meta: unknown): { title?: string; action?: string; scope?: string } {
  if (typeof meta !== 'object' || meta === null || Array.isArray(meta)) return {}
  const record: Record<string, unknown> = Object.fromEntries(Object.entries(meta))
  return {
    ...typeof record.title === 'string' ? { title: record.title } : {},
    ...typeof record.action === 'string' ? { action: record.action } : {},
    ...typeof record.scope === 'string' ? { scope: record.scope } : {},
  }
}

function tagsOf(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((tag): tag is string => typeof tag === 'string' && tag.trim() !== '') : []
}

/**
 * Render one note tool call.
 * @param props - the tool call and the `memory` copy.
 * @returns the row.
 */
export function NoteToolRow(props: NoteToolRowProps) {
  const { toolName, block, t, inspect } = props
  const [expanded, setExpanded] = useState(false)
  const labels = useMemo(() => markdownLabels(t), [t])
  const preparing = props.phase === 'preparing'
  const settled = 'kind' in block
  const state: RowState = !settled ? 'running' : block.isError ? 'error' : 'ok'
  const meta = settled ? metaOf(block.meta) : {}
  const args = block.args
  const title = meta.title ?? args.text('title') ?? args.text('id') ?? ''
  const query = args.text('query') ?? ''
  const output = settled ? block.content.map(item => (item.type === 'text' ? item.text : '')).join('\n') : ''

  let heading: string
  if (preparing && toolName === 'note_write' && title === '') heading = t('row.preparing')
  else if (toolName === 'note_write') heading = t(state === 'running' ? 'row.write.running' : state === 'error' ? 'row.write.error' : meta.action === 'updated' ? 'row.write.updated' : 'row.write.created', { title })
  else if (toolName === 'note_read') heading = t(state === 'running' ? 'row.read.running' : state === 'error' ? 'row.read.error' : 'row.read.ok', { title })
  else if (toolName === 'note_delete') heading = t(state === 'running' ? 'row.delete.running' : state === 'error' ? 'row.delete.error' : 'row.delete.ok', { title })
  else if (query !== '') heading = t(state === 'running' ? 'row.search.running' : state === 'error' ? 'row.list.error' : 'row.search.ok', { query })
  else heading = t(state === 'running' ? 'row.list.running' : state === 'error' ? 'row.list.error' : 'row.list.ok')

  const scope = meta.scope ?? args.text('scope') ?? (toolName === 'note_write' ? 'project' : '')
  const body = toolName === 'note_write' ? args.text('body') ?? '' : ''
  const tags = toolName === 'note_write' ? tagsOf(args.value('tags')) : []
  const hasDetails = state === 'error' ? output !== '' : toolName === 'note_write' ? body !== '' : output !== ''
  const icon = toolName === 'note_write' ? <IconListPenOutlineRegular size={14} />
    : toolName === 'note_delete' ? <IconTrashOutlineRegular size={14} />
      : toolName === 'note_read' ? <IconBrowseOutlineRegular size={14} /> : <IconSearchOutlineRegular size={14} />

  return (
    <div data-tool={toolName} data-state={state} data-note-row="">
      <DisclosureRow
        title={heading} icon={icon} running={state === 'running'}
        open={expanded && hasDetails} expandable={hasDetails} expandOnRowClick keepContentWhenOpen
        onToggle={hasDetails ? () => { setExpanded(value => !value) } : noop}
      >
        <div className={css.details} data-note-row-details="">
          {state !== 'error' && toolName === 'note_write'
            ? (
              <>
                <div className={css.meta}>
                  {(scope === 'personal' || scope === 'project') && <Tag tone="neutral">{t(scope === 'personal' ? 'row.scope.personal' : 'row.scope.project')}</Tag>}
                  {tags.map(tag => <Tag key={tag} tone="quiet">{`#${tag}`}</Tag>)}
                </div>
                <div className={css.body}><MarkdownText text={body} labels={labels} omitHtml variant="compact" /></div>
              </>
            )
            : <pre className={css.output}>{output}</pre>}
          {inspect && <button type="button" className={css.inspect} onClick={inspect}>{t('row.inspect')}</button>}
        </div>
      </DisclosureRow>
    </div>
  )
}
