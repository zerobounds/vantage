/**
 * Memory Web UI plugin, node half. The empty apply gives Loader a Host row;
 * the browser half ships through `exports["./client"]` and reads notes from
 * the `memory` Remote namespace served by `dsh-memory`.
 */

/** Host plugin body — this package contributes browser presentation only. */
export function apply(): void {}
