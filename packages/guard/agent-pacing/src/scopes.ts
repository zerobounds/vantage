/**
 * Decide whether two delegated areas are the same area.
 *
 * The `subagent` tool's required `description` ("a short (3-5 word)
 * description of the delegated task") is the only scope label the harness
 * already has, and it is the one a lead writes naturally — "netdev drivers",
 * "audit the display path". Comparison is therefore on words, not strings:
 * "netdev subsystem" and "audit netdev drivers" name one area, and a fleet
 * that spawns both re-covers it. Exact-string matching would catch neither.
 * @module @deepseek-ai/dsh-agent-pacing/scopes
 */

/**
 * Words that carry no area information in a task label. They are the verbs and
 * articles a lead wraps around the noun that matters, so they are dropped
 * before comparison — otherwise "audit X" and "audit Y" would overlap on
 * "audit" alone.
 */
const IGNORED = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'for', 'in', 'on', 'to', 'at', 'by', 'with', 'from',
  'audit', 'auditing', 'review', 'reviewing', 'check', 'checking', 'inspect', 'inspecting',
  'examine', 'examining', 'investigate', 'investigating', 'analyse', 'analyze', 'analysis',
  'scan', 'scanning', 'search', 'searching', 'look', 'find', 'verify', 'verifying',
  'code', 'subsystem', 'subsystems', 'module', 'modules', 'path', 'paths', 'area', 'areas',
  'task', 'tasks', 'bug', 'bugs', 'issue', 'issues', 'part', 'parts',
])

/**
 * The comparable words of one area label: lower-cased, punctuation dropped,
 * filler removed. A label made only of filler keeps its words rather than
 * becoming empty, because an empty key would silently match every other
 * empty one.
 * @param scope - the label as the lead wrote it.
 * @returns its significant words.
 */
export function scopeWords(scope: string): Set<string> {
  const words = scope.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word.length > 1)
  const significant = words.filter(word => !IGNORED.has(word))
  return new Set(significant.length > 0 ? significant : words)
}

/**
 * How much two area labels overlap, as the share of the smaller label's words
 * found in the larger. The smaller side is the denominator on purpose: a
 * three-word label that is wholly contained in a six-word one names the same
 * area, and Jaccard over the union would score that pair only 0.5.
 * @param left - one label's words.
 * @param right - the other's.
 * @returns 0 through 1.
 */
export function overlap(left: Set<string>, right: Set<string>): number {
  if (left.size === 0 || right.size === 0) return 0
  let shared = 0
  for (const word of left) if (right.has(word)) shared += 1
  return shared / Math.min(left.size, right.size)
}

/** One area a sub-agent has been given, and whether it is still working on it. */
export interface Claim {
  /** The label the lead wrote, verbatim, for the table and the refusal. */
  readonly scope: string
  /** Its comparable words, computed once at claim time. */
  readonly words: Set<string>
  /** The sub-agent's name, once the activation has returned one. */
  agent: string
  /** Cleared when the child finishes, so the table can say so. */
  running: boolean
}

/**
 * The claim this label would duplicate, if any.
 * @param claims - every claim made in this turn, in order.
 * @param words - the new label's words.
 * @param threshold - overlap at or above which two labels are one area.
 * @returns the first matching claim, or undefined.
 */
export function findDuplicate(claims: readonly Claim[], words: Set<string>, threshold: number): Claim | undefined {
  return claims.find(claim => overlap(claim.words, words) >= threshold)
}
