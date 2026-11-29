/**
 * Recognizes credentials in note text so they are refused before they reach a
 * note file, the note index, or a later model request. The formats follow the
 * Web client's credential masking (provider key prefixes, private key blocks,
 * addresses with a password) plus Zerobounds `zbt_` keys and `.env`-style
 * assignments to secret-named variables. A match is reported by kind and line
 * only; the matched text is never echoed.
 * @module @deepseek-ai/dsh-memory/secrets
 */

/** One recognized credential: what kind it is and where. */
export interface SecretFinding {
  /** Human-readable kind, e.g. `Zerobounds API key`. */
  readonly kind: string
  /** 1-based line of the match. */
  readonly line: number
}

interface SecretPattern {
  readonly kind: string
  readonly pattern: RegExp
  /** Extra check on the whole match; omission accepts it. */
  readonly accept?: (match: RegExpExecArray) => boolean
}

const hasDigit = (text: string): boolean => /\d/u.test(text)

/** Values that only name or describe a secret rather than holding one. */
function isPlaceholder(value: string): boolean {
  const v = value.trim().replace(/^['"]|['"]$/gu, '')
  if (v.length < 8) return true
  if (/^[$<{%[(]/u.test(v)) return true
  if (/^(?:x+|\*+|\.+|-+|_+|0+)$/iu.test(v)) return true
  if (/\.\.\.|…|your[-_ ]?|example|placeholder|changeme|redacted|xxxx/iu.test(v)) return true
  if (/^(?:true|false|null|none|undefined|required|optional|string|number)$/iu.test(v)) return true
  // A value with no digit and no symbol is almost always a word or a variable name.
  return !/[\d+/=_-]/u.test(v)
}

const SECRET_NAME = String.raw`[A-Za-z0-9_.-]*(?:api[_.-]?key|apikey|secret|token|passw(?:or)?d|passwd|pwd|private[_.-]?key|access[_.-]?key|credential|auth)[A-Za-z0-9_.-]*`

const PATTERNS: readonly SecretPattern[] = [
  { kind: 'Zerobounds API key', pattern: /\bzbt_[A-Za-z0-9_-]{8,}/gu },
  { kind: 'private key', pattern: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/gu },
  { kind: 'API key', pattern: /\bsk-(?:ant-|proj-|live-)?[A-Za-z0-9_-]{20,}/gu, accept: m => hasDigit(m[0]) },
  { kind: 'Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/gu },
  { kind: 'GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})/gu },
  { kind: 'GitLab token', pattern: /\bglpat-[A-Za-z0-9_-]{20,}/gu },
  { kind: 'npm token', pattern: /\bnpm_[A-Za-z0-9]{36,}/gu },
  { kind: 'Hugging Face token', pattern: /\bhf_[A-Za-z0-9]{30,}/gu },
  { kind: 'cloud access key', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\bLTAI[A-Za-z0-9]{12,20}\b|\bAKID[A-Za-z0-9]{28,36}\b/gu },
  { kind: 'Slack token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}/gu },
  { kind: 'payment key', pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|\bwhsec_[A-Za-z0-9]{24,}/gu },
  { kind: 'JSON web token', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu },
  {
    kind: 'password in an address',
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:([^\s/@]+)@/giu,
    accept: (m) => {
      const password = m[1] ?? ''
      return password.length >= 3 && !/^[$<{]/u.test(password) && !/^(?:password|passwd|pass|secret|pwd|\*+|x+)$/iu.test(password)
    },
  },
  {
    kind: 'secret assignment',
    // `NAME=value`, `NAME: value`, `"name": "value"` where the name says it holds a secret.
    pattern: new RegExp(String.raw`(?:^|[\s"'{,;(])(?:export\s+)?["']?(${SECRET_NAME})["']?\s*[:=]\s*["']?([^\s"',;)}]+)`, 'giu'),
    accept: m => !isPlaceholder(m[2] ?? ''),
  },
]

function lineOf(text: string, index: number): number {
  let line = 1
  for (let i = 0; i < index; i++) if (text.charCodeAt(i) === 10) line++
  return line
}

/**
 * Find credentials in a text.
 * @param text - note title, summary, tag or body.
 * @returns every finding, in text order, at most one per kind and line.
 */
export function findSecrets(text: string): SecretFinding[] {
  const findings: (SecretFinding & { index: number })[] = []
  const seen = new Set<string>()
  for (const { kind, pattern, accept } of PATTERNS) {
    pattern.lastIndex = 0
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
      if (match[0].length === 0) { pattern.lastIndex++; continue }
      if (accept !== undefined && !accept(match)) continue
      const line = lineOf(text, match.index)
      const key = `${kind}:${line}`
      if (seen.has(key)) continue
      seen.add(key)
      findings.push({ kind, line, index: match.index })
    }
  }
  return findings.sort((a, b) => a.index - b.index).map(({ kind, line }) => ({ kind, line }))
}

/**
 * Replace every recognized credential with `[redacted]`, for text that reaches
 * the model without passing a save check (a note edited by hand).
 * @param text - text that may contain a credential.
 * @returns the text with each credential replaced.
 */
export function redactSecrets(text: string): string {
  const spans: { start: number; end: number }[] = []
  for (const { pattern, accept } of PATTERNS) {
    pattern.lastIndex = 0
    for (let match = pattern.exec(text); match !== null; match = pattern.exec(text)) {
      if (match[0].length === 0) { pattern.lastIndex++; continue }
      if (accept === undefined || accept(match)) spans.push({ start: match.index, end: match.index + match[0].length })
    }
  }
  if (spans.length === 0) return text
  spans.sort((a, b) => a.start - b.start)
  let out = ''
  let at = 0
  for (const span of spans) {
    if (span.end <= at) continue
    out += `${text.slice(at, Math.max(at, span.start))}[redacted]`
    at = span.end
  }
  return out + text.slice(at)
}

/**
 * Describe findings in one sentence for an error message.
 * @param findings - non-empty findings from {@link findSecrets}.
 * @param field - which part of the note they were found in.
 * @returns e.g. `a Zerobounds API key on line 3 of the body`.
 */
export function describeSecrets(findings: readonly SecretFinding[], field: string): string {
  const parts = findings.slice(0, 3).map(f => `${/^[aeiou]/iu.test(f.kind) ? 'an' : 'a'} ${f.kind} on line ${f.line} of the ${field}`)
  const more = findings.length > 3 ? ` and ${findings.length - 3} more` : ''
  return `${parts.join(', ')}${more}`
}
