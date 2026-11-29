/**
 * Keep a sub-agent's finding from dying in its closing message.
 *
 * The failure this exists for: a fleet of ten agents found one real bug, the
 * bug was stated in one child's last message, and the lead ended its turn with
 * an empty answer. Nothing in the harness noticed — the only non-emptiness
 * checks on an assistant message are on the CHILD's output, never on the
 * lead's own.
 *
 * A report counts as carried when the lead's answer names something the report
 * named: a path, a symbol, a constant. That is a deliberately mechanical test.
 * It cannot tell a good synthesis from a bad one, and it is not trying to —
 * judging synthesis quality is the model's job. It can tell that a finding was
 * stated and then never referred to again, which is the case that cost a
 * thousand tool calls.
 * @module @deepseek-ai/dsh-agent-pacing/findings
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'

/** Longest opening of a report quoted back to the lead. */
const OPENING_CHARS = 160

/** Evidence tokens kept per report; a finding names few things, and quoting more only dilutes the note. */
const MAX_EVIDENCE = 12

/** Shortest token worth treating as evidence: below this, collisions are noise. */
const MIN_EVIDENCE_CHARS = 4

/**
 * Things a real finding names. Each pattern matches a kind of token that is
 * specific enough that its presence in the lead's answer means the lead is
 * talking about this report, and whose absence means it is not.
 */
const EVIDENCE_PATTERNS: readonly RegExp[] = [
  // A path with a file extension, with or without a line number: drivers/net/foo.c:214
  /\b[\w-]+(?:\/[\w.-]+)+(?::\d+)?\b/gu,
  /\b[\w-]+\.(?:[cho]|ts|tsx|js|py|rs|go|java|sh|md|json|yml|yaml)(?::\d+)?\b/gu,
  // snake_case, camelCase and PascalCase identifiers
  /\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\b/gu,
  /\b[a-z][a-z0-9]*(?:[A-Z][a-z0-9]+)+\b/gu,
  /\b[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]+)+\b/gu,
  // SCREAMING_CASE constants. An underscore or a digit is required, because
  // without one the pattern matches shouted English: a child closing with
  // "NOTHING FOUND" would otherwise be tracked as having found something, and
  // the lead would be forced to keep working over a negative result. The cost
  // is that a bare `ENOMEM` is not evidence on its own, which is tolerable —
  // a report naming one also names the file or function it is in.
  /\b[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+\b/gu,
  /\b[A-Z][A-Z]*\d[A-Z0-9]*\b/gu,
  // Anything the report put in backticks
  /`([^`\n]{3,60})`/gu,
]

/** One sub-agent's closing report, as tracked against the lead that spawned it. */
export interface Report {
  /** The area the child was given, for the note. */
  readonly label: string
  /** The child's name, when it is known. */
  readonly agent: string
  /** The first line or so of its closing message. */
  readonly opening: string
  /** Tokens whose presence in the lead's answer means the report was carried. */
  readonly evidence: readonly string[]
}

/**
 * Flatten a child's closing blocks to the text a lead would have read. Non-text
 * blocks are dropped, matching what the settlement notice itself carries to the
 * parent — the lead never saw them either.
 * @param content - the child's final assistant blocks.
 * @returns the joined text.
 */
export function reportText(content: readonly ContentBlock[]): string {
  return content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
}

/**
 * Build a trackable report, or undefined when there is nothing in it to lose.
 *
 * A child that names nothing — "NOTHING FOUND", an empty message, prose with no
 * path or symbol in it — yields no report, so the guard never forces a lead to
 * keep working over a negative result. That is the intended asymmetry: a
 * negative is cheap to drop and a finding is not.
 * @param label - the area the child was given.
 * @param agent - the child's name.
 * @param content - its closing blocks.
 * @returns the report, or undefined when it carries no evidence.
 */
export function buildReport(label: string, agent: string, content: readonly ContentBlock[]): Report | undefined {
  const text = reportText(content)
  if (text === '') return undefined
  const evidence = extractEvidence(text)
  if (evidence.length === 0) return undefined
  const firstLine = text.split('\n').find(line => line.trim() !== '') ?? text
  const opening = firstLine.length > OPENING_CHARS ? `${firstLine.slice(0, OPENING_CHARS - 1)}…` : firstLine
  return { label, agent, opening, evidence }
}

/**
 * The distinctive tokens one report names.
 * @param text - the report's text.
 * @returns up to {@link MAX_EVIDENCE} lower-cased tokens, longest first.
 */
export function extractEvidence(text: string): string[] {
  const found = new Set<string>()
  for (const pattern of EVIDENCE_PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      // A backtick pattern carries its content in group 1; the rest match whole.
      const token = (match[1] ?? match[0]).trim()
      if (token.length >= MIN_EVIDENCE_CHARS) found.add(token.toLowerCase())
    }
  }
  // Longest first: a path beats the identifier inside it, and a lead that
  // mentions the path has carried the report either way.
  return [...found].sort((left, right) => right.length - left.length).slice(0, MAX_EVIDENCE)
}

/**
 * Whether the lead's answer carries this report.
 * @param answer - the lead's final assistant text for the turn.
 * @param report - one tracked report.
 * @returns true when the answer names the child or anything the report named.
 */
export function carries(answer: string, report: Report): boolean {
  const haystack = answer.toLowerCase()
  if (report.agent !== '' && haystack.includes(report.agent.toLowerCase())) return true
  return report.evidence.some(token => haystack.includes(token))
}

/**
 * The reports the lead's answer dropped.
 * @param answer - the lead's final assistant text for the turn.
 * @param reports - every report tracked for this lead this turn.
 * @returns the unmentioned ones, in the order they arrived.
 */
export function unreported(answer: string, reports: readonly Report[]): Report[] {
  return reports.filter(report => !carries(answer, report))
}
