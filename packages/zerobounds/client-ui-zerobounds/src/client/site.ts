/**
 * Whether a sign-in page the Host passed on belongs to the Zerobounds site,
 * so it is safe to show as a link or open: an `http(s)` address on the site's
 * own origin (the Host already limits the site to `https:` or loopback `http:`).
 * A browser-side copy of the Host's `isSitePage`, since client bundles import
 * no Host code.
 * @param url - the address the server returned.
 * @param site - the site origin (`siteUrl`), or any URL on it.
 * @returns true for an address on the site.
 */
export function isSitePage(url: string, site: string): boolean {
  try {
    const page = new URL(url)
    return (page.protocol === 'https:' || page.protocol === 'http:') && page.origin === new URL(site).origin
  } catch (_invalid) {
    return false
  }
}
