/**
 * Zerobounds Web UI plugin, node half. The empty apply gives Loader a Host
 * row; the browser half ships through `exports["./client"]` and reads usage
 * from the `zerobounds` Remote namespace served by `dsh-zerobounds`.
 */

/** Host plugin body — this package contributes browser presentation only. */
export function apply(): void {}
