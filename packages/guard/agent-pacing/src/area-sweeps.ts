/**
 * Make an agent search an area before it pages through the files in it.
 *
 * Measured on this project's own model, hunting blind in unfamiliar trees:
 *
 * ```
 * hw/i2c    (11k lines)   48 turns   47 reads    1 grep   0 findings
 * hw/scsi   (200 cap)    200 turns  199 reads    1 grep   0 findings, no verdict
 * whole tree (300 cap)   300 turns  271 reads   47 greps  0 findings
 * ```
 *
 * A model that does find bugs blind inverts that ratio — 91 searches to 30
 * reads, and a verified live bug. The difference is not stamina, it is order:
 * reading before searching means never forming the hypothesis that would say
 * what to look for, so each file is read on its name alone and nothing in one
 * file changes what is opened next.
 *
 * So this guard constrains order, not volume. The first file in an area is
 * free — one read is how you learn what the area is. Opening a *second* file
 * in the same area requires a search since entering it: grep for the sink,
 * then read the function that contains it.
 *
 * @module @deepseek-ai/dsh-agent-pacing/area-sweeps
 */

/** Where a path sits, for grouping reads: its directory. */
export function areaOf(path: string): string {
  const cut = path.replace(/\/+$/u, '').lastIndexOf('/')
  return cut <= 0 ? '/' : path.slice(0, cut)
}

/**
 * Per-agent record of which areas have been read in, and whether a search has
 * happened since. A search clears every area, because a tree-wide grep informs
 * the whole sweep and the guard should not make the agent re-search per folder.
 */
export class AreaSweeps {
  private readonly readsSinceSearch = new Map<string, number>()

  /**
   * Record a search. Every area starts fresh: the agent now has a signal to
   * read against, wherever it chooses to read next.
   */
  searched(): void {
    this.readsSinceSearch.clear()
  }

  /**
   * Record a file read in its area.
   * @param path - the file read.
   */
  read(path: string): void {
    const area = areaOf(path)
    this.readsSinceSearch.set(area, (this.readsSinceSearch.get(area) ?? 0) + 1)
  }

  /**
   * Whether reading this file would be a further unguided read of its area.
   *
   * False for the first read of an area, and false right after any search.
   * @param path - the file about to be read.
   * @param allowance - unguided reads permitted per area (the default, 1, frees
   * the first and guards the second).
   * @returns true when a search should come first.
   */
  needsSearch(path: string, allowance: number): boolean {
    return (this.readsSinceSearch.get(areaOf(path)) ?? 0) >= allowance
  }

  /**
   * How many files have been read in an area since the last search, for the
   * denial text.
   * @param path - a file in the area.
   * @returns the count.
   */
  countIn(path: string): number {
    return this.readsSinceSearch.get(areaOf(path)) ?? 0
  }

  /** Forget everything, for a new instruction. */
  clear(): void {
    this.readsSinceSearch.clear()
  }
}
