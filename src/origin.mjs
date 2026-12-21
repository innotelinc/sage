/**
 * Is this write from the page's own origin?
 *
 * Comparing an `Origin` header with `url.origin` looks right and is wrong behind a
 * proxy: the request line arrives as `http://localhost`, while the browser sent
 * `https://sage.innotel.tech`. Every save from the live site was answered 403 for
 * that reason — the app showed "HTTP 403" on a workspace it had just written — and
 * the same check sat in three handlers.
 *
 * The address the browser dialled is in `Host`, which the proxy preserves (or in
 * `x-forwarded-host` when it does not), so that is what the Origin is compared
 * with. `APP_ORIGIN` names the site outright for a setup that rewrites both.
 */

// Keep the native shells' CORS and write policies in agreement.
export const NATIVE_ORIGINS = new Set(['capacitor://localhost', 'ionic://localhost', 'https://app.sage.local']);

/** The host the caller dialled, as the proxy chain reports it. */
export function addressOf(request, url) {
  return String(request.headers.get('x-forwarded-host') || request.headers.get('host') || (url ? url.host : '') || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
}

/** True when the write may proceed: same host, or the configured site. */
export function writeIsSameOrigin(request, url, env = {}) {
  const origin = String(request.headers.get('origin') || '').trim();
  // A native shell sends no Origin at all, and another page cannot make it send one.
  if (!origin) return true;
  if (NATIVE_ORIGINS.has(origin)) {
    return !request.headers.has('cookie') && Boolean(request.headers.get('x-sage-sync')?.trim());
  }
  let from;
  try {
    from = new URL(origin);
  } catch {
    return false;
  }
  if (from.host.toLowerCase() === addressOf(request, url)) return true;
  const configured = String(env.APP_ORIGIN || '').trim().replace(/\/+$/, '').toLowerCase();
  return Boolean(configured) && origin.replace(/\/+$/, '').toLowerCase() === configured;
}
