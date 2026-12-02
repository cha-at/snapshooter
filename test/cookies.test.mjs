import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyCookiePlan,
  buildSetDetails,
  cookieKey,
  cookieRemoveUrl,
  filterCookiesForHost,
  normalizeSameSite,
  planCookieChanges,
  sortCookies,
  toExportCookie,
} from '../lib/cookies.js';

function cookie(overrides = {}) {
  return {
    name: 'c',
    value: 'v',
    domain: 'example.com',
    path: '/',
    secure: false,
    httpOnly: false,
    sameSite: 'lax',
    session: true,
    hostOnly: true,
    ...overrides,
  };
}

test('filters cookies the browser would send to a host', () => {
  const cookies = [
    cookie({ name: 'host', domain: 'app.example.com', hostOnly: true }),
    cookie({ name: 'parent-host-only', domain: 'example.com', hostOnly: true }),
    cookie({ name: 'domain', domain: '.example.com', hostOnly: false }),
    cookie({ name: 'other', domain: '.other.com', hostOnly: false }),
  ];
  const filtered = filterCookiesForHost(cookies, 'app.example.com');
  assert.deepEqual(filtered.map((item) => item.name).sort(), ['domain', 'host']);
});

test('exports session and persistent cookies faithfully', () => {
  const session = toExportCookie(cookie({ name: 'session', expirationDate: undefined }));
  assert.equal(session.session, true);
  assert.equal('expirationDate' in session, false);

  const persistent = toExportCookie(
    cookie({ name: 'keep', session: false, expirationDate: 1767225600.5, sameSite: 'weird' }),
  );
  assert.equal(persistent.session, false);
  assert.equal(persistent.expirationDate, 1767225600.5);
  assert.equal(persistent.sameSite, 'unspecified');
  assert.equal(normalizeSameSite('strict'), 'strict');
});

test('builds set details for host-only cookies', () => {
  const built = buildSetDetails(cookie({ name: 'sid', value: 'abc' }), 'example.com');
  assert.ok(built.details);
  assert.equal(built.details.url, 'https://example.com/');
  assert.equal(built.details.name, 'sid');
  assert.equal(built.details.value, 'abc');
  assert.equal('domain' in built.details, false);
  assert.equal(built.details.path, '/');
});

test('builds set details for domain cookies', () => {
  const built = buildSetDetails(
    cookie({ name: 'sid', domain: '.example.com', hostOnly: false, path: '/app' }),
    'app.example.com',
  );
  assert.ok(built.details);
  assert.equal(built.details.url, 'https://example.com/app');
  assert.equal(built.details.domain, '.example.com');
  assert.equal(built.details.path, '/app');

  const normalized = buildSetDetails(
    cookie({ name: 'sid', domain: 'example.com', hostOnly: false }),
    'example.com',
  );
  assert.equal(normalized.details.domain, '.example.com');
});

test('rejects cookies that cannot apply to the current site', () => {
  assert.match(buildSetDetails(cookie({ domain: 'example.com', hostOnly: true }), 'app.example.com').error, /不匹配/);
  assert.match(
    buildSetDetails(cookie({ secure: false, sameSite: 'no_restriction' }), 'example.com').error,
    /SameSite=None/,
  );
  assert.match(
    buildSetDetails(cookie({ session: false, expirationDate: 1 }), 'example.com').error,
    /过期/,
  );
  assert.match(
    buildSetDetails(cookie({ partitionKey: { topLevelSite: 'https://x.com' } }), 'example.com').error,
    /分区/,
  );
});

test('cookie identity ignores leading dots and normalizes paths', () => {
  const a = cookie({ domain: '.example.com', path: '/app' });
  const b = cookie({ domain: 'EXAMPLE.com', path: 'app' });
  assert.equal(cookieKey(a), cookieKey(b));
  assert.equal(cookieRemoveUrl(a), 'https://example.com/app');
});

test('replace mode removes cookies missing from the snapshot', () => {
  const snapshot = [toExportCookie(cookie({ name: 'keep', domain: '.example.com', hostOnly: false }))];
  const existing = [
    cookie({ name: 'keep', domain: '.example.com', hostOnly: false }),
    cookie({ name: 'extra', domain: '.example.com', hostOnly: false }),
  ];
  const plan = planCookieChanges({
    existing,
    snapshot,
    mode: 'replace',
    targetHost: 'app.example.com',
  });
  assert.equal(plan.sets.length, 1);
  assert.deepEqual(plan.removes.map((item) => item.name), ['extra']);
});

test('merge mode never removes cookies', () => {
  const plan = planCookieChanges({
    existing: [cookie({ name: 'extra' })],
    snapshot: [toExportCookie(cookie({ name: 'new' }))],
    mode: 'merge',
    targetHost: 'example.com',
  });
  assert.equal(plan.removes.length, 0);
  assert.equal(plan.sets.length, 1);
});

test('planning reports skipped cookies without dropping valid ones', () => {
  const snapshot = [
    toExportCookie(cookie({ name: 'ok' })),
    toExportCookie(cookie({ name: 'wrong-host', domain: 'other.com', hostOnly: true })),
  ];
  const plan = planCookieChanges({
    existing: [],
    snapshot,
    mode: 'replace',
    targetHost: 'example.com',
  });
  assert.equal(plan.sets.length, 1);
  assert.equal(plan.warnings.length, 1);
  assert.equal(plan.warnings[0].name, 'wrong-host');
});

test('sorts cookies by domain, path and name', () => {
  const sorted = sortCookies([
    cookie({ name: 'b', domain: '.example.com', path: '/app' }),
    cookie({ name: 'a', domain: '.example.com', path: '/app' }),
    cookie({ name: 'z', domain: 'example.com', path: '/' }),
  ]);
  assert.deepEqual(sorted.map((item) => item.name), ['z', 'a', 'b']);
});

test('applyCookiePlan counts removals, sets and failures', async () => {
  const calls = [];
  const originalChrome = globalThis.chrome;
  globalThis.chrome = {
    cookies: {
      remove: async (details) => {
        calls.push(['remove', details.name]);
        return details.name === 'extra' ? { name: 'extra' } : null;
      },
      set: async (details) => {
        calls.push(['set', details.name]);
        if (details.name === 'bad') throw new Error('nope');
        return { name: details.name };
      },
    },
  };
  try {
    const plan = {
      removes: [cookie({ name: 'extra' })],
      sets: [
        { name: 'good', url: 'https://example.com/' },
        { name: 'bad', url: 'https://example.com/' },
      ],
      warnings: [],
    };
    const report = await applyCookiePlan(plan);
    assert.equal(report.removed, 1);
    assert.equal(report.set, 1);
    assert.equal(report.failedCount, 1);
    assert.equal(report.failures[0].name, 'bad');
    assert.deepEqual(calls, [['remove', 'extra'], ['set', 'good'], ['set', 'bad']]);
  } finally {
    globalThis.chrome = originalChrome;
  }
});
