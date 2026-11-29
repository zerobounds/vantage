/**
 * The note file format: a YAML front-matter block (`title`, `summary`, `tags`,
 * `created`, `updated`) followed by the Markdown body. Files are meant to be
 * read and edited by hand, so parsing is lenient: a file without front matter
 * is all body, and its title comes from its first heading or its file name.
 * @module @deepseek-ai/dsh-memory/front-matter
 */

import { parse, stringify } from 'yaml'

/** The fields a note file carries. */
export interface NoteFields {
  title: string
  summary: string | null
  tags: string[]
  created: string
  updated: string
  body: string
}

const FENCE = '---'

function stringField(value: unknown): string | null {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString()
  return null
}

function tagsField(value: unknown): string[] {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []
  return raw.flatMap((tag) => {
    const text = stringField(tag)?.trim()
    return text === undefined || text === '' ? [] : [text]
  })
}

/**
 * Split a note file into its fields.
 * @param text - the file's content.
 * @param fallbackTitle - title for a file that names none (its id).
 * @param fallbackTime - ISO time for a file that records none (its modification time).
 * @returns the fields; never throws for malformed front matter, which is read as body.
 */
export function parseNote(text: string, fallbackTitle: string, fallbackTime: string): NoteFields {
  const normalized = text.replace(/^﻿/u, '').replaceAll('\r\n', '\n')
  let meta: Record<string, unknown> = {}
  let body = normalized
  if (normalized.startsWith(`${FENCE}\n`)) {
    const end = normalized.indexOf(`\n${FENCE}`, FENCE.length)
    const after = end < 0 ? -1 : end + FENCE.length + 1
    if (end >= 0 && (after === normalized.length || normalized[after] === '\n')) {
      try {
        const parsed: unknown = parse(normalized.slice(FENCE.length + 1, end), { maxAliasCount: 0 })
        if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
          meta = Object.fromEntries(Object.entries(parsed))
          body = normalized.slice(after + 1).replace(/^\n/u, '')
        }
      } catch (_malformedFrontMatter) {
        // Keep the whole file as body so a hand edit that broke the YAML stays readable.
        meta = {}
      }
    }
  }
  const heading = /^#{1,6}\s+(.+)$/mu.exec(body)?.[1]?.trim()
  const title = stringField(meta.title)?.trim() || heading || fallbackTitle
  const summary = stringField(meta.summary)?.trim() || null
  return {
    title,
    summary,
    tags: tagsField(meta.tags),
    created: stringField(meta.created) ?? stringField(meta.updated) ?? fallbackTime,
    updated: stringField(meta.updated) ?? stringField(meta.created) ?? fallbackTime,
    body: body.replace(/\s+$/u, ''),
  }
}

/**
 * Render a note file.
 * @param fields - the note.
 * @returns the complete file content, ending in one newline.
 */
export function serializeNote(fields: NoteFields): string {
  const meta: Record<string, unknown> = { title: fields.title }
  if (fields.summary !== null && fields.summary !== '') meta.summary = fields.summary
  if (fields.tags.length > 0) meta.tags = fields.tags
  meta.created = fields.created
  meta.updated = fields.updated
  const head = stringify(meta, { lineWidth: 0 }).replace(/\n$/u, '')
  const body = fields.body.replace(/\s+$/u, '')
  return `${FENCE}\n${head}\n${FENCE}\n\n${body}\n`
}

/**
 * The first non-empty line of a body without Markdown heading or list markers.
 * @param body - Markdown body.
 * @returns that line, or the empty string.
 */
export function firstLine(body: string): string {
  for (const line of body.split('\n')) {
    const text = line.replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|>\s*)/u, '').trim()
    if (text !== '' && !/^(?:```|~~~|---)/u.test(text)) return text
  }
  return ''
}
