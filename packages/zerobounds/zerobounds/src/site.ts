/**
 * Which addresses belong to the Zerobounds site a Harness talks to.
 * Dependency-free, so the sign-in flows and the Desktop main process can use it.
 * @module @deepseek-ai/dsh-zerobounds/site
 */

/**
 * Whether a hostname names this computer: `localhost`, 127.0.0.0/8 or `::1`.
 * @param hostname - a URL's `hostname` (IPv6 in brackets, as URL spells it).
 * @returns true for a loopback name.
 */
export function isLoopbackHostname(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'localhost' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/u.test(host)
}

/**
 * Whether a server-provided page address (the device flow's verification page,
 * the browser flow's approval page) belongs to the site the API is on, so it is
 * safe to show as a link or open: the same origin as the base URL, whose
 * scheme `normalizeBaseURL` already limited to `https:` or loopback `http:`.
 * @param url - the address the server returned.
 * @param baseURL - the normalized API root.
 * @returns true for an address on the API's own site.
 */
export function isSitePage(url: string, baseURL: string): boolean {
  try {
    const page = new URL(url)
    return (page.protocol === 'https:' || page.protocol === 'http:') && page.origin === new URL(baseURL).origin
  } catch (_invalid) {
    return false
  }
}
