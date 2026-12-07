/**
 * Every model-facing string this plugin can inject or deny with, kept in one
 * module so the wording is reviewable in one place. The copy is deliberately
 * flat: it states the count, states the ask, and stops. Earlier attempts at
 * this behaviour used long system-prompt rules and measured no change, so
 * nothing here tries to persuade — the mechanism (a note at a counted
 * boundary, a refusal at a budget) is what does the work.
 * @module @deepseek-ai/dsh-agent-pacing/text
 */

/**
 * The interim-synthesis checkpoint, injected after every `checkpointEveryCalls`
 * model-direct tool calls.
 * @param calls - tool calls this agent has made since its last user instruction.
 * @returns the note text.
 */
export function checkpointNote(calls: number): string {
  return `${calls} tool calls so far. Before the next one, write a short interim note covering:\n`
    + '- what you have established\n'
    + '- what is still open\n'
    + '- whether the lead you are on is still worth following, or you should switch or stop\n'
    + 'A few lines is enough. Then carry on.'
}

/**
 * The soft note at the read budget: the agent may still read, but it is asked
 * to write its synthesis first.
 * @param tokens - approximate tokens of tool output taken in so far.
 * @param budget - the configured allowance that was just crossed.
 * @returns the note text.
 */
export function readBudgetNote(tokens: number, budget: number): string {
  return `You have taken in about ${approx(tokens)} tokens of tool output, past the ${approx(budget)} read budget. `
    + 'Write down what you have established from it before reading more, so the conclusion survives when this output falls out of context.'
}

/**
 * The refusal once a read call arrives after the budget note went unheeded.
 * It names the way out, because a denial the model cannot clear is a deadlock.
 * @param tokens - approximate tokens of tool output taken in so far.
 * @returns the denial reason.
 */
export function readBudgetDenial(tokens: number): string {
  return `Read budget reached: about ${approx(tokens)} tokens of tool output. `
    + 'Reply with what you have established so far — findings, not a list of files you opened — and the budget extends by another block for the step after that.'
}

/**
 * The refusal of a bash command that is only reading a file the read tool
 * serves better. It names the replacement call so the next step is obvious.
 * @param path - the file the command was reading.
 * @returns the denial reason.
 */
export function bashReadDenial(path: string): string {
  return `Use the \`read\` tool for file contents: read({ file_path: ${JSON.stringify(path)} }).\n`
    + 'It paginates, and it tells you the file\'s total length and the offset to continue from. '
    + 'By contrast, bash output is truncated to its last 64 KB without reporting how much was dropped, '
    + 'so a long `cat`/`head`/`sed -n` silently returns the end of what you asked for.\n'
    + 'Keep bash for commands whose output is not a file.'
}

/** The advisory form of {@link bashReadDenial}, used when `bashFileReads` is `warn`. */
export function bashReadNote(path: string): string {
  return `That was a file read through bash. \`read({ file_path: ${JSON.stringify(path)} })\` paginates and reports the total length; `
    + 'bash output is truncated without telling you how much was dropped.'
}

/**
 * The refusal of a second sub-agent for an area another sub-agent already
 * owns, listing the table so the lead can pick an unclaimed area.
 * @param scope - the duplicate area, as the lead described it.
 * @param owner - the sub-agent that already holds it.
 * @param table - every claim, in the order they were made.
 * @returns the denial reason.
 */
export function duplicateScopeDenial(scope: string, owner: string, table: readonly ScopeClaim[]): string {
  return `"${scope}" is already owned by ${owner}. Two sub-agents on one area re-cover the same ground.\n`
    + `${renderOwnership(table)}\n`
    + `Give this one an area nobody holds, or wait for ${owner} and read its report.`
}

/** The advisory form of {@link duplicateScopeDenial}, used when `duplicateScopes` is `warn`. */
export function duplicateScopeNote(scope: string, owner: string, table: readonly ScopeClaim[]): string {
  return `"${scope}" overlaps the area ${owner} already owns.\n${renderOwnership(table)}`
}

/** One area claimed by one sub-agent. */
export interface ScopeClaim {
  /** The area as the lead described it, verbatim. */
  readonly scope: string
  /** The sub-agent holding it. */
  readonly agent: string
}

/**
 * The churn recipe, shown once when a lead starts delegating.
 *
 * It arrives at the first spawn rather than standing in the system prompt,
 * because that is the one moment it can change a decision — the lead is about
 * to choose areas — and because a standing rule costs tokens on every request
 * for the many turns that delegate nothing.
 * @returns the note text.
 */
export function churnRecipe(): string {
  return 'Before you fill out the rest of the fleet, check what actually changed recently:\n'
    + '  git log --since=1.month --name-only --pretty=format: | sort -u\n'
    + 'Add `-- <path>` to scope it, or `--since=2.weeks` to narrow it. '
    + 'An area with no recent commits is the least likely to hold a new bug, so it is the last one worth an agent.'
}

/**
 * The ownership table, shown with every spawn so the lead sees what is already
 * claimed instead of having to remember it.
 * @param table - every claim, in the order they were made.
 * @returns a short rendered list, or a single line when nothing is claimed.
 */
export function renderOwnership(table: readonly ScopeClaim[]): string {
  if (table.length === 0) return 'Nothing is claimed yet.'
  return `Areas already claimed:\n${table.map(claim => `- ${claim.scope} — ${claim.agent}`).join('\n')}`
}

/**
 * The note that stops a lead from ending a turn having dropped what its
 * sub-agents reported. It quotes the openings so the lead can find them again
 * in its own history rather than re-reading the children's work.
 * @param missing - the unmentioned reports, child name first.
 * @returns the note text.
 */
export function unreportedFindingsNote(missing: readonly { agent: string; opening: string }[]): string {
  const plural = missing.length === 1 ? 'report is' : 'reports are'
  return `Your answer did not carry ${missing.length} sub-agent ${plural} it should have. Unmentioned:\n`
    + `${missing.map(entry => `- ${entry.agent}: ${entry.opening}`).join('\n')}\n`
    + 'Fold what they found into your answer, or say explicitly why it does not belong there.'
}

/** The note when a lead ends a turn with no answer at all after its fleet reported. */
export function emptyFinalMessageNote(children: number): string {
  const plural = children === 1 ? 'sub-agent' : 'sub-agents'
  return `You ended the turn without an answer, after ${children} ${plural} reported to you. `
    + 'Write the verdict: what was found, where, and what it means.'
}

/**
 * The note when an agent is about to conclude on files it only sampled.
 * @param paths - the files seen in part.
 * @returns the note.
 */
export function sampledFilesNote(paths: readonly string[]): string {
  const plural = paths.length === 1 ? 'this file' : 'these files'
  return `You are concluding having only sampled ${plural} — grep hits and line ranges, not the whole of it:\n`
    + `${paths.map(path => `- ${path}`).join('\n')}\n`
    + `Read ${paths.length === 1 ? 'it' : 'them'} in full before you answer, or say in your answer which part you did not read `
    + 'and what that leaves unchecked.'
}

/**
 * The denial when an agent would page on through an area it has not searched.
 * @param path - the file it tried to read.
 * @param area - the directory holding it.
 * @param read - how many files it has read there since its last search.
 * @returns the denial reason.
 */
export function areaSweepDenial(path: string, area: string, read: number): string {
  return `You have read ${read} file${read === 1 ? '' : 's'} in \`${area}\` without searching it, and `
    + `\`${path}\` would be the next.\n`
    + 'Search the area before reading further: grep for the thing you suspect — the sink, the free, '
    + 'the assert, the field — and then read the function that contains a hit.\n'
    + 'Reading files in the order you found them means nothing you read changes what you open next, '
    + 'so a lead never forms and never dies.'
}

/** The advisory form of {@link areaSweepDenial}, used when `areaSweeps` is `warn`. */
export function areaSweepNote(path: string, area: string, read: number): string {
  return `That is ${read} file${read === 1 ? '' : 's'} read in \`${area}\` with no search of it `
    + `(most recently \`${path}\`).\n`
    + 'Before opening another, grep the area for what you suspect and read where it hits — '
    + 'otherwise nothing you read changes what you open next.'
}

/**
 * The note when an agent concludes early, with most of its reading allowance
 * untouched. It states the numbers, because the shape of this failure is a
 * confident verdict whose narrowness is invisible in the answer.
 * @param files - distinct files opened.
 * @param used - tokens of tool output taken in.
 * @param budget - the read budget.
 * @returns the note.
 */
export function earlyStopNote(files: number, used: number, budget: number): string {
  const share = Math.max(1, Math.round((used / budget) * 100))
  return `You are concluding after ${files} file${files === 1 ? '' : 's'}, having used about `
    + `${share}% of your ${approx(budget)}-token reading allowance.\n`
    + 'If the work is genuinely finished, say what you covered and what you did not: how many of the '
    + 'candidate files you examined, and which areas you left unread.\n'
    + 'A negative verdict that does not state its coverage reads as "there is nothing here" when what '
    + 'it supports is "there is nothing in the part I looked at". If you are not finished, keep going — '
    + 'the allowance is there to be used.'
}

/** Round a token count to something readable at a glance, without false precision. */
function approx(tokens: number): string {
  if (tokens < 1_000) return String(tokens)
  if (tokens < 1_000_000) return `${Math.round(tokens / 1_000)}k`
  return `${(tokens / 1_000_000).toFixed(1)}M`
}
