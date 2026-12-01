/**
 * Mechanisms that make a long agent run stop and think, and that keep a
 * fleet's findings from being dropped.
 *
 * Five guards, each answering one observed failure in a real ten-agent audit
 * run (~1,000 tool calls, one bug found, that bug lost):
 *
 * 1. An interim-synthesis checkpoint every N tool calls, because turns ended
 *    on the budget and never on a conclusion.
 * 2. A read budget that asks for a synthesis and then refuses more reading,
 *    because nothing gave an agent a working notion of "I have read enough".
 * 3. A refusal of bash commands that only read a file, because `cat -n | sed`
 *    was the reader in 145 of one agent's 146 calls and its output is
 *    tail-truncated without saying how much was dropped.
 * 4. An ownership table over delegated areas, because two areas were each
 *    swept twice for ~570 wasted calls.
 * 5. A check that the lead's answer carries what its sub-agents reported,
 *    because the one real bug was found by a child and dropped by the lead.
 *
 * Why mechanisms and not prompt text: this repository has already measured the
 * prose route twice. The `read`-not-`cat` sentence has shipped since
 * `.agents/notes/implemented/bug-fix/2026-10-26-read-guidance-line-ranges.md`
 * and was measured at roughly neutral, and a separate training round tried
 * exploration rules twice for no change. The one thing that did move the
 * numbers was a note injected at a counted tool-call boundary, which is what
 * guard 1 is.
 * @module @deepseek-ai/dsh-agent-pacing
 */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, ContextFormed, MessageSource } from '@deepseek-ai/dsh-llm'
import type { Session, SessionId, UserMessage } from '@deepseek-ai/dsh-session'
import type { PostToolDecision, PreToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
// Type-only: pulls in the `subagent/start` and `subagent/end` lifecycle event
// declarations. Nothing here runs when no subagent provider is composed — the
// events simply never fire.
import type {} from '@deepseek-ai/dsh-subagent'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'agent-pacing': { kind: 'agent-pacing' } & ContextFormed
  }
}

import { PacingMeter } from './meter.ts'
import type { MeterLimits } from './meter.ts'
import { plainFileRead } from './bash-reads.ts'
import { SampledFiles, touchOf } from './sampled-files.ts'
import { findDuplicate, scopeWords } from './scopes.ts'
import type { Claim } from './scopes.ts'
import { buildReport, unreported } from './findings.ts'
import type { Report } from './findings.ts'
import {
  bashReadDenial, bashReadNote, checkpointNote, churnRecipe, duplicateScopeDenial, duplicateScopeNote, sampledFilesNote,
  emptyFinalMessageNote, readBudgetDenial, readBudgetNote, renderOwnership, unreportedFindingsNote,
} from './text.ts'

export const name = 'agent-pacing'

/** How firmly a guard acts on what it detects. */
export type Enforcement = 'deny' | 'warn' | 'off'

/**
 * Plugin config. Every guard has an off switch, and every count of 0 turns its
 * guard off, matching how the per-chat spend meter reads its own limits.
 */
export interface Config {
  /** Model-direct tool calls between interim-synthesis checkpoints (default 15; 0 off). */
  checkpointEveryCalls?: number
  /** Estimated tokens of tool output an agent may take in before it must summarise (default 120000; 0 off). */
  readBudgetTokens?: number
  /** Share of the model's context window at which it must summarise (default 0.7; 0 off). */
  contextFractionBudget?: number
  /** Bytes of tool output counted as one token (default 4). */
  bytesPerToken?: number
  /** Consecutive read refusals before the guard gives way rather than deadlock (default 2). */
  maxConsecutiveDenials?: number
  /** Characters of assistant text accepted as a synthesis (default 200). */
  synthesisMinChars?: number
  /** Tool-name patterns the read budget refuses once it is over (default the readers). */
  readTools?: string[]
  /** Tool-name patterns whose `command` argument is checked for file reads (default `bash`). */
  bashTools?: string[]
  /** What to do with a bash command that only reads one file (default `deny`). */
  bashFileReads?: Enforcement
  /** Tool-name patterns that start a sub-agent (default `subagent`, `subagent_fork`). */
  subagentTools?: string[]
  /** What to do when a delegated area is already owned (default `deny`). */
  duplicateScopes?: Enforcement
  /** Word overlap at or above which two area labels name one area (default 0.5). */
  scopeOverlap?: number
  /** Check that a lead's answer carries what its sub-agents reported (default true). */
  relayFindings?: boolean
  /** Show the recent-churn recipe at a lead's first delegation (default true). */
  churnRouting?: boolean
  /** Extra steps a lead may be forced into per turn to collect dropped findings (default 1). */
  maxForcedContinuations?: number
  /**
   * Require a file the agent only sampled — grep hits, line ranges — to be read
   * in full before it may conclude (default true). Measured: 1 whole-file read
   * in 341 file-touching commands, while the same model handed a whole file
   * found a verified defect 3 times in 3.
   */
  wholeFileBeforeConcluding?: boolean
}

const enforcement = (): z<Enforcement> => z.union([z.const('deny'), z.const('warn'), z.const('off')])

export const Config: z<Config> = z.object({
  checkpointEveryCalls: z.natural().default(15),
  readBudgetTokens: z.natural().default(120_000),
  contextFractionBudget: z.number().min(0).max(1).default(0.7),
  bytesPerToken: z.natural().min(1).default(4),
  maxConsecutiveDenials: z.natural().default(2),
  synthesisMinChars: z.natural().default(200),
  readTools: z.array(z.string()).default(['read', 'bash', 'grep', 'glob', 'read_image']),
  bashTools: z.array(z.string()).default(['bash']),
  bashFileReads: enforcement().default('deny'),
  subagentTools: z.array(z.string()).default(['subagent', 'subagent_fork']),
  duplicateScopes: enforcement().default('deny'),
  scopeOverlap: z.number().min(0).max(1).default(0.5),
  relayFindings: z.boolean().default(true),
  churnRouting: z.boolean().default(true),
  maxForcedContinuations: z.natural().default(1),
  wholeFileBeforeConcluding: z.boolean().default(true),
})

/**
 * The producer label stamped on every note this plugin injects. It is
 * load-bearing: an unlabelled context renders as a user prompt in derived
 * history, so the model would read a guard note as an instruction from the
 * person.
 */
const PACING_SOURCE = { kind: 'agent-pacing' } as const satisfies Pick<MessageSource, 'kind'>

/** One agent's live pacing state. Advisory only, so none of it is persisted. */
interface State {
  readonly meter: PacingMeter
  /** Areas this agent has delegated this turn. */
  readonly claims: Claim[]
  /** Claims whose child session is not yet known, oldest first. */
  readonly unbound: Claim[]
  /** Children of this agent that reported a finding, by child session. */
  readonly reports: Map<SessionId, Report>
  readonly files: SampledFiles
  /** Text of the last assistant message in the open turn. */
  answer: string
  /** Forced continuations spent on the open turn. */
  forced: number
}

/** Compile one `*`-wildcard tool-name pattern to an anchored RegExp. */
function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[|\\{}()[\]^$+?.]/g, String.raw`\$&`)
  return new RegExp(`^${escaped.replaceAll('*', '.*')}$`)
}

/** Note text wrapped as a labelled context the loop can admit. */
function note(text: string, summary: string): UserMessage {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { ...PACING_SOURCE, form: 'notice', summary },
  })
}

/** Prepend one note while preserving every downstream context's source and metadata. */
function prependContext(ours: UserMessage, theirs: UserMessage[] | undefined): UserMessage[] {
  return [ours, ...theirs ?? []]
}

/** The `command` argument of a shell tool call, when it has one. */
function commandOf(args: unknown): string | undefined {
  if (args === null || typeof args !== 'object') return undefined
  const command = (args as { command?: unknown }).command
  return typeof command === 'string' ? command : undefined
}

/** The `description` argument of a delegation call, which is its area label. */
function descriptionOf(args: unknown): string | undefined {
  if (args === null || typeof args !== 'object') return undefined
  const description = (args as { description?: unknown }).description
  return typeof description === 'string' && description.trim() !== '' ? description.trim() : undefined
}

/** The child name a successful delegation returned. */
function activationName(result: ToolExecutionResult): string | undefined {
  if (result.isError || result.value === null || typeof result.value !== 'object') return undefined
  const named = (result.value as { name?: unknown }).name
  return typeof named === 'string' ? named : undefined
}

/** The joined text of an assistant message's text blocks. */
function textOf(content: readonly ContentBlock[]): string {
  return content.filter(block => block.type === 'text').map(block => block.text).join('\n')
}

/**
 * Install the guards.
 * @param ctx - plugin context; every listener is scoped to it and disposed with it.
 * @param config - validated {@link Config}, re-checked fail-loud here.
 */
export function apply(ctx: Context, config: Config): void {
  const limits = validatedLimits(config)
  const synthesisMinChars = natural(config.synthesisMinChars, 'synthesisMinChars')
  const scopeOverlap = config.scopeOverlap as number
  if (!(scopeOverlap > 0 && scopeOverlap <= 1)) {
    throw new Error(`agent-pacing: invalid scopeOverlap ${scopeOverlap} — must be greater than 0 and at most 1`)
  }
  const maxForcedContinuations = natural(config.maxForcedContinuations, 'maxForcedContinuations')
  const wholeFileBeforeConcluding = config.wholeFileBeforeConcluding !== false
  const readTools = (config.readTools as string[]).map(wildcardToRegExp)
  const bashTools = (config.bashTools as string[]).map(wildcardToRegExp)
  const subagentTools = (config.subagentTools as string[]).map(wildcardToRegExp)
  const bashFileReads = config.bashFileReads as Enforcement
  const duplicateScopes = config.duplicateScopes as Enforcement
  const relayFindings = config.relayFindings as boolean
  const churnRouting = config.churnRouting as boolean

  const states = new WeakMap<Agent, State>()
  const matches = (patterns: readonly RegExp[], toolName: string): boolean =>
    patterns.some(pattern => pattern.test(toolName))

  function stateOf(agent: Agent): State {
    let state = states.get(agent)
    if (state === undefined) {
      state = { meter: new PacingMeter(limits), claims: [], unbound: [], reports: new Map(), files: new SampledFiles(), answer: '', forced: 0 }
      states.set(agent, state)
    }
    return state
  }

  /** The Agent driving one session, when it is still live. */
  const agentOf = (session: Session): Agent | undefined => ctx.get('agents')?.get(session.id)

  // --- Guards 2 and 3: refuse at the pre-dispatch boundary. ---------------
  ctx.on('tools/pre-execute', async (exec, next): Promise<PreToolDecision> => {
    const agent = exec.agent
    if (agent === undefined || exec.parent !== undefined) return next()

    // A bash command that only reads one file has a strictly better call
    // available, so naming that call is more use than allowing the read.
    if (bashFileReads === 'deny' && matches(bashTools, exec.name)) {
      const command = commandOf(exec.arguments)
      const path = command === undefined ? undefined : plainFileRead(command)
      if (path !== undefined) {
        return { kind: 'deny', reason: bashReadDenial(path), info: { name: 'AgentPacingError', code: 'PACING_USE_READ_TOOL' } }
      }
    }

    // Two sub-agents on one area is the most expensive mistake a lead makes,
    // and it is the one it cannot see: the areas it already gave out are
    // thirty tool calls back in its own history.
    if (duplicateScopes !== 'off' && matches(subagentTools, exec.name)) {
      const scope = descriptionOf(exec.arguments)
      const state = stateOf(agent)
      const duplicate = scope === undefined ? undefined : findDuplicate(state.claims, scopeWords(scope), scopeOverlap)
      if (duplicate !== undefined && scope !== undefined && duplicateScopes === 'deny') {
        return {
          kind: 'deny',
          reason: duplicateScopeDenial(scope, duplicate.agent, state.claims),
          info: { name: 'AgentPacingError', code: 'PACING_DUPLICATE_SCOPE' },
        }
      }
    }

    // The read budget refuses last, so a call that one of the sharper guards
    // above would have redirected is redirected rather than merely delayed.
    if (matches(readTools, exec.name)) {
      const state = stateOf(agent)
      if (state.meter.shouldRefuse()) {
        state.meter.refused()
        return {
          kind: 'deny',
          reason: readBudgetDenial(state.meter.tokens()),
          info: { name: 'AgentPacingError', code: 'PACING_READ_BUDGET' },
        }
      }
    }
    return next()
  })

  // --- Guards 1, 2 and 4: count, then attach a note to the result. --------
  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    const notes = observe(exec, result)
    const downstream = await next()
    if (notes.length === 0) return downstream
    let decision = downstream
    // Oldest note first, so a spawn's ownership table precedes a checkpoint.
    for (const entry of [...notes].reverse()) {
      decision = { ...decision, additionalContexts: prependContext(entry, decision.additionalContexts) }
    }
    return decision
  })

  /**
   * Advance the calling agent's meter for one model-direct call and return the
   * notes its result should carry. Counting happens in post-execute because a
   * denied call reaches this waterfall too, and output the agent was refused
   * still cost it a step.
   */
  function observe(exec: Readonly<ToolExecution>, result: Readonly<ToolExecutionResult>): UserMessage[] {
    const agent = exec.agent
    if (agent === undefined || exec.parent !== undefined) return []
    const state = stateOf(agent)
    const notes: UserMessage[] = []

    // Which files it has only sampled. Recorded for every call, because the
    // guard's question at the end is what it committed to, not what it ran.
    if (wholeFileBeforeConcluding) {
      const touch = touchOf(exec.name, exec.arguments)
      if (touch !== undefined) state.files.record(touch.path, touch.touch)
    }

    // A delegation that started: record the area, and show the lead the table.
    if (matches(subagentTools, exec.name)) {
      const scope = descriptionOf(exec.arguments)
      const child = activationName(result)
      if (scope !== undefined && child !== undefined) {
        const existing = findDuplicate(state.claims, scopeWords(scope), scopeOverlap)
        const claim: Claim = { scope, words: scopeWords(scope), agent: child, running: true }
        state.claims.push(claim)
        state.unbound.push(claim)
        if (existing !== undefined && duplicateScopes === 'warn') {
          notes.push(note(duplicateScopeNote(scope, existing.agent, state.claims), `${scope} overlaps ${existing.agent}`))
        } else if (state.claims.length === 1) {
          // The first spawn is the one moment churn routing can still change
          // which areas the lead picks.
          if (churnRouting) notes.push(note(churnRecipe(), 'route by recent churn'))
        } else {
          notes.push(note(renderOwnership(state.claims), `${state.claims.length} areas claimed`))
        }
      }
    }

    // An advisory bash file read, when the guard is set to warn rather than deny.
    if (bashFileReads === 'warn' && matches(bashTools, exec.name)) {
      const command = commandOf(exec.arguments)
      const path = command === undefined ? undefined : plainFileRead(command)
      if (path !== undefined) notes.push(note(bashReadNote(path), `read ${path} through bash`))
    }

    const verdict = state.meter.record(result.content)
    if (verdict.kind === 'checkpoint') {
      notes.push(note(checkpointNote(verdict.calls), `checkpoint at ${verdict.calls} calls`))
    } else if (verdict.kind === 'read-budget') {
      notes.push(note(readBudgetNote(verdict.tokens, verdict.budget), `read budget at ${verdict.tokens} tokens`))
    }
    return notes
  }

  // --- Meter inputs and the synthesis that clears a read block. -----------
  ctx.on('session/event', (session, event) => {
    if (event.type === 'turn/start') {
      const agent = agentOf(session)
      if (agent !== undefined) {
        const state = stateOf(agent)
        state.answer = ''
        state.forced = 0
      }
      return
    }
    if (event.type !== 'assistant/message') return
    const agent = agentOf(session)
    if (agent === undefined) return
    const state = stateOf(agent)
    const { message, usage } = event.data
    const text = textOf(message.content)
    state.answer = text
    if (usage !== undefined) {
      const promptTokens = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
      state.meter.observeUsage(promptTokens, session.requestContext()?.contextWindow ?? 0)
    }
    // A step that wrote a real paragraph and called no reader is the
    // summarise-and-continue the budget asked for; it buys another block.
    if (state.meter.blocked && text.trim().length >= synthesisMinChars) {
      const readsAgain = message.content.some(block => block.type === 'tool-call' && matches(readTools, block.name))
      if (!readsAgain) state.meter.synthesised()
    }
  })

  // --- Guard 5: a lead may not end a turn having dropped a child's finding. ---
  if (relayFindings) {
    ctx.on('subagent/end', (info) => {
      const parent = ctx.get('agents')?.get(info.parentSessionId)
      if (parent === undefined) return
      const state = stateOf(parent)
      const claim = state.unbound.shift()
      if (claim !== undefined) claim.running = false
      const report = buildReport(claim?.scope ?? 'delegated area', claim?.agent ?? '', info.lastAssistantMessage ?? [])
      if (report !== undefined) state.reports.set(info.id, report)
    })

    ctx.on('agent/turn-stopping', ({ agent }) => {
      const state = states.get(agent)
      if (state === undefined || state.reports.size === 0) return
      if (state.forced >= maxForcedContinuations) return
      const reports = [...state.reports.values()]
      const answer = state.answer.trim()
      // An empty answer loses every report at once, and is the exact shape of
      // the failure this guard exists for.
      const missing = answer === '' ? reports : unreported(answer, reports)
      if (missing.length === 0) return
      state.forced += 1
      const text = answer === ''
        ? emptyFinalMessageNote(reports.length)
        : unreportedFindingsNote(missing.map(report => ({ agent: report.label, opening: report.opening })))
      agent.steer(note(text, `${missing.length} unreported ${missing.length === 1 ? 'finding' : 'findings'}`))
    })
  }

  if (wholeFileBeforeConcluding) {
    // It picks the right file and then never reads it: 1 whole-file read in 341
    // file-touching commands. A tendency cannot be trained into that, so this
    // requires the read instead.
    ctx.on('agent/turn-stopping', ({ agent }) => {
      const state = states.get(agent)
      if (state === undefined) return
      if (state.forced >= maxForcedContinuations) return
      const sampled = state.files.sampled()
      if (sampled.length === 0) return
      state.forced += 1
      state.files.clear()
      agent.steer(note(sampledFilesNote(sampled), `${sampled.length} sampled, not read`))
    })
  }

  // A new instruction is a new run: the checkpoint count, the read budget and
  // the ownership table all belong to the work the agent was last asked to do.
  ctx.on('agent/pre-step', ({ agent, messages }, next): Promise<PreStepDecision> => {
    if (messages.some(message => message.source.kind === 'user')) states.delete(agent)
    return next()
  })
}

/** Validate one count fail-loud, the way the repeat-tool guard validates its thresholds. */
function natural(value: number | undefined, field: string): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new Error(`agent-pacing: invalid ${field} ${String(value)} — must be an integer >= 0`)
  }
  return value as number
}

/** Validate the meter's limits fail-loud; misconfiguration never silently falls back. */
function validatedLimits(config: Config): MeterLimits {
  const bytesPerToken = config.bytesPerToken as number
  if (!Number.isInteger(bytesPerToken) || bytesPerToken < 1) {
    throw new Error(`agent-pacing: invalid bytesPerToken ${bytesPerToken} — must be an integer >= 1`)
  }
  const contextFractionBudget = config.contextFractionBudget as number
  if (contextFractionBudget < 0 || contextFractionBudget > 1) {
    throw new Error(`agent-pacing: invalid contextFractionBudget ${contextFractionBudget} — must be between 0 and 1`)
  }
  return {
    checkpointEveryCalls: natural(config.checkpointEveryCalls, 'checkpointEveryCalls'),
    readBudgetTokens: natural(config.readBudgetTokens, 'readBudgetTokens'),
    contextFractionBudget,
    bytesPerToken,
    maxConsecutiveDenials: natural(config.maxConsecutiveDenials, 'maxConsecutiveDenials'),
  }
}
