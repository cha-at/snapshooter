import {
  cookieAppliesToHost,
  normalizeCookieDomain,
  normalizeHost,
  normalizePath,
} from './host.js';
import { MAX_PREVIEW_WARNINGS } from './snapshot-format.js';

const SAME_SITE_VALUES = new Set(['no_restriction', 'lax', 'strict', 'unspecified']);
const MAX_FAILURES = 50;

export function normalizeSameSite(value) {
  return SAME_SITE_VALUES.has(value) ? value : 'unspecified';
}

export function filterCookiesForHost(cookies, host) {
  if (!Array.isArray(cookies)) return [];
  const normalizedHost = normalizeHost(host);
  if (!normalizedHost) return [];
  return cookies.filter(
    (cookie) => cookie && typeof cookie.name === 'string' && cookieAppliesToHost(cookie, normalizedHost),
  );
}

export function sortCookies(cookies) {
  return [...cookies].sort((left, right) => {
    const domain = normalizeCookieDomain(left.domain).localeCompare(normalizeCookieDomain(right.domain));
    if (domain !== 0) return domain;
    const path = normalizePath(left.path).localeCompare(normalizePath(right.path));
    if (path !== 0) return path;
    return String(left.name).localeCompare(String(right.name));
  });
}

export function toExportCookie(cookie) {
  const session = Boolean(cookie.session) || !Number.isFinite(cookie.expirationDate);
  const exported = {
    name: String(cookie.name),
    value: String(cookie.value ?? ''),
    domain: String(cookie.domain || ''),
    path: normalizePath(cookie.path),
    secure: Boolean(cookie.secure),
    httpOnly: Boolean(cookie.httpOnly),
    sameSite: normalizeSameSite(cookie.sameSite),
    session,
    hostOnly: Boolean(cookie.hostOnly),
  };
  if (!session && Number.isFinite(cookie.expirationDate)) {
    exported.expirationDate = cookie.expirationDate;
  }
  return exported;
}

export function cookieKey(cookie) {
  return [
    String(cookie.name ?? ''),
    normalizeCookieDomain(cookie.domain),
    normalizePath(cookie.path),
  ].join('\u0000');
}

export function cookieRemoveUrl(cookie) {
  const domain = normalizeCookieDomain(cookie.domain);
  const path = normalizePath(cookie.path);
  // No request is made; the scheme only has to be a valid cookie URL.
  return `https://${domain}${path}`;
}

/**
 * Build the argument for chrome.cookies.set, or an error explaining why this
 * cookie cannot be restored on the current site.
 */
export function buildSetDetails(cookie, targetHost) {
  if (!cookie || typeof cookie.name !== 'string' || !cookie.name) {
    return { error: 'Cookie 名无效' };
  }
  if (cookie.partitionKey) return { error: '暂不支持分区 Cookie' };
  if (!cookieAppliesToHost(cookie, targetHost)) {
    return { error: `域名 ${cookie.domain || '(空)'} 与当前站点不匹配` };
  }
  if (
    !cookie.session &&
    Number.isFinite(cookie.expirationDate) &&
    cookie.expirationDate * 1000 <= Date.now()
  ) {
    return { error: 'Cookie 已过期' };
  }

  const secure = Boolean(cookie.secure);
  const sameSite = normalizeSameSite(cookie.sameSite);
  if (sameSite === 'no_restriction' && !secure) {
    return { error: 'SameSite=None 的 Cookie 必须为 Secure' };
  }

  const domain = normalizeCookieDomain(cookie.domain);
  if (!domain) return { error: 'Cookie 域名无效' };
  const path = normalizePath(cookie.path);
  const details = {
    url: `https://${domain}${path}`,
    name: cookie.name,
    value: String(cookie.value ?? ''),
    path,
    secure,
    httpOnly: Boolean(cookie.httpOnly),
    sameSite,
  };

  if (!cookie.hostOnly) {
    const rawDomain = String(cookie.domain || '');
    details.domain = rawDomain.startsWith('.') ? rawDomain : `.${domain}`;
  }
  if (!cookie.session && Number.isFinite(cookie.expirationDate)) {
    details.expirationDate = cookie.expirationDate;
  }

  return { details, cookie };
}

/**
 * Pure planning step: decide which existing cookies to remove and which
 * snapshot cookies to set. The API calls live in applyCookiePlan.
 */
export function planCookieChanges({ existing = [], snapshot = [], mode = 'replace', targetHost } = {}) {
  const snapshotCookies = sortCookies(
    (Array.isArray(snapshot) ? snapshot : []).filter(
      (cookie) =>
        cookie &&
        typeof cookie.name === 'string' &&
        cookie.name &&
        typeof cookie.value === 'string' &&
        typeof cookie.domain === 'string' &&
        cookie.domain,
    ),
  );

  const sets = [];
  const warnings = [];
  const applicable = [];

  for (const cookie of snapshotCookies) {
    const built = buildSetDetails(cookie, targetHost);
    if (built.error) {
      if (warnings.length < MAX_PREVIEW_WARNINGS) {
        warnings.push({ name: cookie.name, reason: built.error });
      }
      continue;
    }
    applicable.push(cookie);
    sets.push(built.details);
  }

  let removes = [];
  if (mode === 'replace') {
    const keep = new Set(applicable.map(cookieKey));
    removes = filterCookiesForHost(existing, targetHost).filter(
      (cookie) => !keep.has(cookieKey(cookie)),
    );
  }

  return {
    removes,
    sets,
    warnings,
    snapshotTotal: snapshotCookies.length,
    applicable: applicable.length,
  };
}

export async function applyCookiePlan(plan) {
  const report = {
    removed: 0,
    set: 0,
    failedCount: 0,
    failures: [],
    skipped: plan.warnings.slice(0, MAX_PREVIEW_WARNINGS),
  };

  const fail = (item) => {
    report.failedCount += 1;
    if (report.failures.length < MAX_FAILURES) report.failures.push(item);
  };

  for (const cookie of plan.removes) {
    try {
      const result = await chrome.cookies.remove({
        url: cookieRemoveUrl(cookie),
        name: cookie.name,
      });
      if (result) report.removed += 1;
    } catch (error) {
      fail({ name: cookie.name, action: 'remove', reason: error?.message || String(error) });
    }
  }

  for (const details of plan.sets) {
    try {
      const result = await chrome.cookies.set(details);
      if (result) report.set += 1;
      else fail({ name: details.name, action: 'set', reason: '浏览器拒绝了该 Cookie' });
    } catch (error) {
      fail({ name: details.name, action: 'set', reason: error?.message || String(error) });
    }
  }

  return report;
}
