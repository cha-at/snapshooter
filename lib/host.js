/**
 * Host / cookie-domain helpers. Cookie domains are case-insensitive and may
 * carry a leading dot; hosts never do. Both are normalised to the bare name.
 */

export function normalizeHost(host) {
  return String(host ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/^\.+|\.+$/g, '');
}

export function normalizeCookieDomain(domain) {
  return normalizeHost(domain);
}

export function normalizePath(path) {
  const raw = String(path ?? '').trim();
  if (!raw) return '/';
  return raw.startsWith('/') ? raw : `/${raw}`;
}

export function domainMatchesHost(domain, host) {
  const d = normalizeCookieDomain(domain);
  const h = normalizeHost(host);
  if (!d || !h) return false;
  return h === d || h.endsWith(`.${d}`);
}

/**
 * Whether the browser would send this cookie to the given host.
 * Host-only cookies are only valid for their exact host; domain cookies are
 * valid for the domain and all of its subdomains.
 */
export function cookieAppliesToHost(cookie, host) {
  if (!cookie) return false;
  const d = normalizeCookieDomain(cookie.domain);
  const h = normalizeHost(host);
  if (!d || !h) return false;
  if (cookie.hostOnly === true) return h === d;
  return h === d || h.endsWith(`.${d}`);
}

export function hostFromUrl(url) {
  try {
    return normalizeHost(new URL(String(url)).hostname);
  } catch {
    return '';
  }
}

export function displayHost(host) {
  return normalizeHost(host) || '未知站点';
}

export function hostInitial(host) {
  const normalized = normalizeHost(host);
  const match = normalized.match(/[a-z0-9\u4e00-\u9fa5]/);
  return match ? match[0].toUpperCase() : '?';
}
