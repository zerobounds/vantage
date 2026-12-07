/**
 * Track which files an agent has only *sampled* rather than read.
 *
 * Measured on this project's own model over 13 real-scale audit sessions: of
 * 341 file-touching commands, exactly one was a whole-file read — 0.3%. The
 * model picks the right file (it opened with a structural probe in 13 of 13
 * sessions, and the defective file ranked 3rd to 5th of 8 against a chance
 * mean of 4.5), then greps it, samples three or four narrow windows covering
 * 2-23% of the area, and moves on. Handed the same file whole it produced a
 * verified defect in 3 of 3 hand-adjudicated cases.
 *
 * So the gap is not choosing where to look and not reading: it is committing
 * to what it chose. Rejection sampling cannot close it, because the behaviour
 * occurs once in 341 commands and there is nothing to harvest. A policy can:
 * a file opened as a candidate is read in full before the agent may conclude.
 *
 * @module @deepseek-ai/dsh-agent-pacing/sampled-files
 */
import { plainFileRead, searchedFile } from './bash-reads.ts'

/** How a file was last touched. */
export type Touch = 'sampled' | 'whole'

/** A grep, or a read bounded to a line range, is a sample and not a read. */
const RANGE_FLAG = /(?:^|\s)(?:-n\s*\d|--lines?=|\boffset\b|\blimit\b|\bstart_line\b|\bend_line\b)/u
const SEARCH_TOOL = /grep|search|ripgrep|\brg\b/iu
/** A shell command that searches by pattern. `find` counts: it is structure-first, not a file read. */
const SEARCH_COMMAND = /(?:^|[|;&\s])(?:grep|egrep|fgrep|rg|ag|ack|find|awk)\b/u

/**
 * Whether a read tool's arguments bound it to part of a file.
 * @param args - the tool call's arguments.
 * @returns true when the call asked for a range rather than the file.
 */
export function isBoundedRead(args: unknown): boolean {
  if (args === null || typeof args !== 'object') return false
  const record = args as Record<string, unknown>
  for (const key of ['offset', 'limit', 'start_line', 'end_line', 'lines', 'head', 'tail', 'range']) {
    if (record[key] !== undefined && record[key] !== null) return true
  }
  return false
}

/**
 * The file a tool call touched, and whether it saw the whole of it.
 *
 * `undefined` means the call was not a single-file touch — a listing, a
 * multi-file search, a write — and so says nothing about commitment.
 * @param tool - the tool's name.
 * @param args - the tool call's arguments.
 * @returns the path and how it was touched, or undefined.
 */
export function touchOf(tool: string, args: unknown): { path: string; touch: Touch } | undefined {
  const record = (args ?? {}) as Record<string, unknown>
  const command = typeof record.command === 'string' ? record.command : undefined
  if (command !== undefined) {
    // A search names its file but shows only matching lines, so it is a sample
    // however much of the file it scanned.
    const searched = searchedFile(command)
    if (searched !== undefined) return { path: searched, touch: 'sampled' }
    const path = plainFileRead(command)
    if (path === undefined) return undefined
    return { path, touch: RANGE_FLAG.test(command) ? 'sampled' : 'whole' }
  }
  const path = typeof record.path === 'string' ? record.path
    : typeof record.file_path === 'string' ? record.file_path
      : typeof record.file === 'string' ? record.file : undefined
  if (path === undefined || path.trim() === '') return undefined
  if (SEARCH_TOOL.test(tool)) return { path, touch: 'sampled' }
  return { path, touch: isBoundedRead(args) ? 'sampled' : 'whole' }
}

/**
 * Whether a call is a search: it looks for a pattern rather than opening a
 * named file, so it is what forms a hypothesis about where to read.
 *
 * A single-file grep counts — it is still pattern-first — and so does a
 * tree-wide one with no path at all.
 * @param tool - the tool's name.
 * @param args - the tool call's arguments.
 * @returns true when the call searched.
 */
export function isSearch(tool: string, args: unknown): boolean {
  const record = (args ?? {}) as Record<string, unknown>
  const command = typeof record.command === 'string' ? record.command : undefined
  if (command !== undefined) return SEARCH_COMMAND.test(command)
  if (SEARCH_TOOL.test(tool)) return true
  // A read tool given a pattern instead of a path is a search by another name.
  return typeof record.pattern === 'string' || typeof record.query === 'string'
}

/** Files an agent has touched, and the most complete way it touched each. */
export class SampledFiles {
  private readonly touched = new Map<string, Touch>()

  /**
   * Record one file touch. A whole-file read is never downgraded by a later
   * sample: once the agent has seen the file, it has seen it.
   * @param path - the file touched.
   * @param touch - how it was touched.
   */
  record(path: string, touch: Touch): void {
    if (touch === 'whole' || !this.touched.has(path)) this.touched.set(path, touch)
    if (touch === 'whole') this.touched.set(path, 'whole')
  }

  /**
   * The files seen only in part.
   * @returns their paths, in the order they were first touched.
   */
  sampled(): string[] {
    return [...this.touched].filter(([, touch]) => touch === 'sampled').map(([path]) => path)
  }

  /**
   * How many distinct files have been touched at all.
   * @returns the count.
   */
  touchedCount(): number {
    return this.touched.size
  }

  /** Forget everything, for a new instruction. */
  clear(): void {
    this.touched.clear()
  }
}
