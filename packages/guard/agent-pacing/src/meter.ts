/**
 * Per-agent pacing meter: how many model-direct tool calls an agent has made
 * since its last instruction, and how much it has taken in.
 *
 * The allowance design is lifted from the per-chat spend meter in
 * `@deepseek-ai/dsh-zerobounds`'s `budget.ts`: one allowance per subject,
 * `over()` as the only predicate, and a `continue` that grows the allowance by
 * exactly one configured block rather than clearing it. That meter counts
 * billed tokens per top-level session and asks the person at the limit, so it
 * cannot answer "has THIS agent read enough" — it has no per-agent or
 * per-tool-output axis, and a sub-agent shares its parent's row. This one adds
 * that axis and asks the model, not the person. Where an authoritative token
 * figure already exists it is read rather than recomputed: `contextTokens`
 * comes from the `usage` the agent loop logs on each assistant message, which
 * is the same input the spend meter consumes.
 * @module @deepseek-ai/dsh-agent-pacing/meter
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'

/** The limits one meter enforces; 0 turns a limit off, exactly as the spend meter reads them. */
export interface MeterLimits {
  /** Model-direct tool calls between interim-synthesis checkpoints. */
  readonly checkpointEveryCalls: number
  /** Estimated tokens of tool output an agent may take in before it must summarise. */
  readonly readBudgetTokens: number
  /** Fraction of the model's context window at which it must summarise. */
  readonly contextFractionBudget: number
  /** Bytes of tool output treated as one token. */
  readonly bytesPerToken: number
  /** Consecutive read refusals after which the meter gives way rather than deadlock. */
  readonly maxConsecutiveDenials: number
}

/** What a meter wants done at the end of one tool call. */
export type MeterVerdict =
  /** Nothing is due. */
  | { kind: 'none' }
  /** The checkpoint boundary was crossed on this call. */
  | { kind: 'checkpoint'; calls: number }
  /** Intake crossed a budget on this call; the agent is asked to summarise. */
  | { kind: 'read-budget'; tokens: number; budget: number }

/**
 * One agent's counts. Nothing here is persisted: a meter is advisory state
 * about a live run, and a resumed session re-earns its checkpoints.
 */
export class PacingMeter {
  /** Model-direct tool calls since the last user instruction. */
  calls = 0
  /** Estimated tokens of tool output taken in since the last user instruction. */
  intake = 0
  /** Prompt tokens the last model call actually billed, when the adapter reported usage. */
  contextTokens = 0
  /** The model's context window, when the request context named one. */
  contextWindow = 0
  /** Calls at which the next checkpoint is due; null once checkpoints are off. */
  private nextCheckpoint: number | null
  /** Current intake allowance; null once the read budget is off. Grows one block per synthesis. */
  private allowance: number | null
  /** Consecutive read refusals issued without an intervening synthesis. */
  denials = 0
  /** Set once the budget is crossed, cleared by a synthesis; only a blocked meter refuses reads. */
  blocked = false

  constructor(private readonly limits: MeterLimits) {
    this.nextCheckpoint = limits.checkpointEveryCalls > 0 ? limits.checkpointEveryCalls : null
    this.allowance = limits.readBudgetTokens > 0 ? limits.readBudgetTokens : null
  }

  /**
   * Whether intake has passed its allowance, on either axis. The context-window
   * axis uses the authoritative billed figure and is skipped until a request
   * context has named a window, so a provider that reports neither leaves the
   * estimate in charge.
   * @returns true while the agent owes a synthesis.
   */
  over(): boolean {
    if (this.allowance !== null && this.intake >= this.allowance) return true
    const fraction = this.limits.contextFractionBudget
    return fraction > 0 && this.contextWindow > 0
      && this.contextTokens >= this.contextWindow * fraction
  }

  /** The allowance the agent has just passed, for the note's wording. */
  budget(): number {
    if (this.allowance !== null && this.intake >= this.allowance) return this.allowance
    return Math.round(this.contextWindow * this.limits.contextFractionBudget)
  }

  /** The figure the note quotes: whichever axis tripped. */
  tokens(): number {
    if (this.allowance !== null && this.intake >= this.allowance) return this.intake
    return this.contextTokens
  }

  /**
   * Count one finished model-direct tool call and its output.
   * @param content - the call's model-facing blocks, whose size is the intake.
   * @returns what is now due.
   */
  record(content: readonly ContentBlock[]): MeterVerdict {
    this.calls += 1
    this.intake += Math.ceil(blockBytes(content) / this.limits.bytesPerToken)
    // The read budget outranks the checkpoint when both land on one call: the
    // budget note already asks for the synthesis the checkpoint would ask for,
    // and two notes on one result read as nagging.
    if (this.over() && !this.blocked) {
      this.blocked = true
      const verdict: MeterVerdict = { kind: 'read-budget', tokens: this.tokens(), budget: this.budget() }
      this.passCheckpoint()
      return verdict
    }
    if (this.nextCheckpoint !== null && this.calls >= this.nextCheckpoint) {
      this.nextCheckpoint = this.calls + this.limits.checkpointEveryCalls
      return { kind: 'checkpoint', calls: this.calls }
    }
    return { kind: 'none' }
  }

  /** Move the checkpoint past the current call without firing it. */
  private passCheckpoint(): void {
    if (this.nextCheckpoint !== null && this.calls >= this.nextCheckpoint) {
      this.nextCheckpoint = this.calls + this.limits.checkpointEveryCalls
    }
  }

  /**
   * Whether a read should be refused now. A meter gives way after
   * `maxConsecutiveDenials` so a model that will not summarise still makes
   * progress — an uncapped refusal is a deadlock, not a guard.
   * @returns true to refuse this call.
   */
  shouldRefuse(): boolean {
    return this.blocked && this.denials < this.limits.maxConsecutiveDenials
  }

  /**
   * Whether the meter is over budget but has already given way, so this call
   * is passing only because an uncapped refusal would be a deadlock. Another
   * guard that blocks it now would undo that, and the agent would be held at
   * the same point by a second hand.
   * @returns true when the give-way is what let this call through.
   */
  gaveWay(): boolean {
    return this.blocked && this.denials >= this.limits.maxConsecutiveDenials
  }

  /** Count one refusal issued. */
  refused(): void {
    this.denials += 1
  }

  /**
   * Accept a synthesis: clear the block and grow the allowance by one block,
   * the same "keep going" arithmetic the spend meter applies at its limit.
   */
  synthesised(): void {
    this.blocked = false
    this.denials = 0
    if (this.allowance !== null && this.intake >= this.allowance) {
      this.allowance = this.intake + this.limits.readBudgetTokens
    }
    if (this.limits.contextFractionBudget > 0 && this.contextWindow > 0) {
      // The context axis cannot be grown by a block — the window does not move
      // — so a synthesis buys one clear step and the axis re-trips after it.
      this.contextTokens = 0
    }
  }

  /** Note the billed prompt size of the last model call. */
  observeUsage(promptTokens: number, contextWindow: number): void {
    this.contextTokens = promptTokens
    if (contextWindow > 0) this.contextWindow = contextWindow
  }
}

/**
 * Model-facing byte size of one tool result. Text blocks count their own
 * length; anything else counts its JSON form, which is what the request
 * carries for it.
 * @param content - the result's blocks.
 * @returns total bytes.
 */
export function blockBytes(content: readonly ContentBlock[]): number {
  let bytes = 0
  for (const block of content) {
    bytes += block.type === 'text' ? Buffer.byteLength(block.text, 'utf8') : JSON.stringify(block).length
  }
  return bytes
}
