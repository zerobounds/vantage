/**
 * Recognise a bash command that is only reading one file, so the guard can
 * send it to the `read` tool instead.
 *
 * The test is deliberately narrow, because the cost of a false positive is a
 * refused legitimate command. It fires only when the WHOLE command is a
 * pipeline of plain readers over exactly one file path — `cat f`, `cat -n f`,
 * `sed -n 40,80p f`, and the `cat -n f | sed -n 40,80p` form that produced the
 * megabytes of output this guard exists for. Anything that filters,
 * aggregates, redirects, chains, substitutes or globs is left alone: that is
 * work the `read` tool cannot do, and bash is the right tool for it.
 * @module @deepseek-ai/dsh-agent-pacing/bash-reads
 */

/** Shell syntax that means the command is doing more than reading one file. */
const DISQUALIFYING = /[;&><`$(){}*?[\]\n]|\|\|/u

/** Commands that only reproduce a file's bytes. */
const READERS = new Set(['cat', 'head', 'tail', 'nl'])

/**
 * `sed` scripts that only select lines to print, e.g. `40,80p` or `12p`.
 * `40,$p` is deliberately absent: `$` has to disqualify a command outright,
 * because `cat $HOME/x` must not be read as a literal path, and a sed range
 * is not worth making that check conditional. Such a command stays with bash.
 */
const SED_RANGE = /^\d+(?:,\d+)?p$/u

/** A flag that makes an otherwise-plain reader something else. */
const STREAMING_FLAGS = new Set(['-f', '--follow', '-F'])

/**
 * The single file a bash command is reading, if that is all it does.
 * @param command - the `bash` tool's `command` argument.
 * @returns the file path, or undefined when the command is not a plain single-file read.
 */
export function plainFileRead(command: string): string | undefined {
  const trimmed = command.trim()
  if (trimmed === '' || DISQUALIFYING.test(trimmed)) return undefined
  const segments = trimmed.split('|').map(segment => segment.trim())
  if (segments.some(segment => segment === '')) return undefined
  const paths = new Set<string>()
  for (const segment of segments) {
    const operands = readerOperands(segment)
    if (operands === undefined) return undefined
    for (const operand of operands) paths.add(operand)
  }
  // Exactly one file, named once: two paths is a concatenation the read tool
  // cannot reproduce in one call, and zero is a read of stdin or of nothing.
  if (paths.size !== 1) return undefined
  const [path] = paths
  return path
}

/** Search commands: they name a file but show only the lines that matched. */
const SEARCHERS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ripgrep'])

/** Search flags that consume the token after them, so it is not the pattern. */
const SEARCH_VALUE_FLAGS = new Set(['-e', '-f', '-m', '-A', '-B', '-C', '--include', '--exclude', '--glob', '-g'])

/**
 * The single file a search command read, when there is exactly one.
 *
 * A search is not a read: it names the file but returns only matching lines,
 * so the agent has seen the hits and not the file. Deliberately as narrow as
 * {@link plainFileRead} — anything that is not the flat one-file case returns
 * undefined rather than a guess.
 * @param command - one shell command.
 * @returns the file searched, or undefined.
 */
export function searchedFile(command: string): string | undefined {
  const trimmed = command.trim()
  if (trimmed === '' || DISQUALIFYING.test(trimmed)) return undefined
  const tokens = tokenize(trimmed)
  if (tokens === undefined || tokens.length === 0) return undefined
  const [name, ...rest] = tokens
  if (name === undefined || !SEARCHERS.has(name)) return undefined
  const operands: string[] = []
  let patternTaken = false
  for (let index = 0; index < rest.length; index += 1) {
    // oxlint-disable-next-line typescript/no-non-null-assertion -- index stays within rest
    const token = rest[index]!
    if (token === '--') { operands.push(...rest.slice(index + 1)); break }
    if (token.startsWith('-')) {
      if (SEARCH_VALUE_FLAGS.has(token)) {
        // `-e PATTERN` supplies the pattern, so the next operand is a file.
        if (token === '-e' || token === '-f') patternTaken = true
        index += 1
      }
      continue
    }
    if (!patternTaken) { patternTaken = true; continue }
    operands.push(token)
  }
  return operands.length === 1 ? operands[0] : undefined
}

/**
 * The file operands of one pipeline segment, or undefined when the segment is
 * not a plain reader.
 * @param segment - one `|`-separated command.
 * @returns its file operands (possibly none, for a segment reading the pipe).
 */
function readerOperands(segment: string): string[] | undefined {
  const tokens = tokenize(segment)
  if (tokens === undefined || tokens.length === 0) return undefined
  const [name, ...rest] = tokens
  if (name === undefined) return undefined
  if (name === 'sed') return sedOperands(rest)
  if (!READERS.has(name)) return undefined
  const operands: string[] = []
  for (let index = 0; index < rest.length; index += 1) {
    // oxlint-disable-next-line typescript/no-non-null-assertion -- index stays within rest
    const token = rest[index]!
    if (STREAMING_FLAGS.has(token)) return undefined
    if (token === '--') {
      operands.push(...rest.slice(index + 1))
      break
    }
    if (!token.startsWith('-')) {
      operands.push(token)
      continue
    }
    // `-n 50` and `-c 200` take a separate count; `-n50` carries its own.
    if ((token === '-n' || token === '-c') && rest[index + 1] !== undefined && /^\d+$/u.test(rest[index + 1] ?? '')) {
      index += 1
    }
  }
  return operands
}

/**
 * The file operands of a `sed` segment, accepted only when the script just
 * prints a line range under `-n`. A substituting or deleting script is a
 * transformation, not a read.
 * @param rest - the tokens after `sed`.
 * @returns its file operands, or undefined when the script does more than print.
 */
function sedOperands(rest: readonly string[]): string[] | undefined {
  let quiet = false
  let script: string | undefined
  const operands: string[] = []
  for (const token of rest) {
    if (token === '-n' || token === '--quiet' || token === '--silent') { quiet = true; continue }
    if (token === '-ne') { quiet = true; continue }
    if (token.startsWith('-')) return undefined
    if (script === undefined) { script = token; continue }
    operands.push(token)
  }
  if (!quiet || script === undefined || !SED_RANGE.test(script)) return undefined
  return operands
}

/**
 * Split one segment into tokens, honouring single and double quotes and
 * rejecting anything left unterminated. Escapes are rejected rather than
 * interpreted: a command needing them is not the flat case this guard claims.
 * @param segment - one command without pipes.
 * @returns its tokens, or undefined when the quoting is not flat.
 */
function tokenize(segment: string): string[] | undefined {
  const tokens: string[] = []
  let current = ''
  let quote: '"' | '\'' | undefined
  let started = false
  for (const character of segment) {
    if (character === '\\') return undefined
    if (quote !== undefined) {
      if (character === quote) { quote = undefined; continue }
      current += character
      continue
    }
    if (character === '"' || character === '\'') { quote = character; started = true; continue }
    if (character === ' ' || character === '\t') {
      if (started) { tokens.push(current); current = ''; started = false }
      continue
    }
    current += character
    started = true
  }
  if (quote !== undefined) return undefined
  if (started) tokens.push(current)
  return tokens
}
