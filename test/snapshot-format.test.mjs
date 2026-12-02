import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MAX_PREVIEW_WARNINGS,
  SNAPSHOT_FORMAT,
  emptySectionWarning,
  parseSnapshotText,
  validateSnapshot,
} from '../lib/snapshot-format.js';

function makeSnapshot() {
  return {
    format: SNAPSHOT_FORMAT,
    formatVersion: 1,
    createdAt: '2026-12-02T00:00:00.000Z',
    generator: { name: 'snapshooter', version: '1.0.0' },
    source: {
      url: 'https://example.com/app?token=secret#fragment',
      origin: 'https://example.com',
      host: 'example.com',
      title: 'Example',
    },
    data: {
      localStorage: { entries: [['a', '1'], ['b', '2']] },
      sessionStorage: { entries: [] },
      indexedDB: {
        databases: [
          {
            name: 'game',
            version: 2,
            stores: [
              {
                name: 'saves',
                keyPath: 'id',
                autoIncrement: false,
                indexes: [{ name: 'byDate', keyPath: 'updatedAt', unique: false, multiEntry: false }],
                records: [{ key: { $type: 'Undefined' }, value: { $type: 'Undefined' } }],
              },
            ],
          },
        ],
      },
      cookies: [
        {
          name: 'sid',
          value: 'secret',
          domain: '.example.com',
          path: '/',
          secure: true,
          httpOnly: true,
          sameSite: 'lax',
          session: false,
          expirationDate: 1767225600,
          hostOnly: false,
        },
      ],
    },
    meta: { sections: ['localStorage', 'sessionStorage', 'indexedDB', 'cookies'], counts: {}, warnings: [] },
  };
}

test('parses a valid snapshot and counts every section', () => {
  const result = parseSnapshotText(JSON.stringify(makeSnapshot()));
  assert.equal(result.ok, true);
  assert.equal(result.errors.length, 0);
  assert.deepEqual(result.summary.presentSections, [
    'localStorage',
    'sessionStorage',
    'indexedDB',
    'cookies',
  ]);
  assert.equal(result.summary.sections.localStorage.count, 2);
  assert.equal(result.summary.sections.sessionStorage.count, 0);
  assert.equal(result.summary.sections.indexedDB.databases, 1);
  assert.equal(result.summary.sections.indexedDB.stores, 1);
  assert.equal(result.summary.sections.indexedDB.records, 1);
  assert.equal(result.summary.sections.cookies.count, 1);
  assert.equal(result.summary.sourceHost, 'example.com');
  assert.equal(result.summary.createdAt, '2026-12-02T00:00:00.000Z');
});

test('rejects wrong formats and newer versions', () => {
  const wrong = makeSnapshot();
  wrong.format = 'something-else';
  assert.equal(validateSnapshot(wrong).ok, false);
  assert.match(validateSnapshot(wrong).errors[0], /Snapshooter/);

  const newer = makeSnapshot();
  newer.formatVersion = 99;
  assert.equal(validateSnapshot(newer).ok, false);
  assert.match(validateSnapshot(newer).errors[0], /升级/);

  const broken = makeSnapshot();
  delete broken.data;
  assert.equal(validateSnapshot(broken).ok, false);
});

test('still accepts snapshots written with the legacy format id', () => {
  const legacy = makeSnapshot();
  legacy.format = 'site-snapshot';
  legacy.generator = { name: 'site-snapshot', version: '1.0.0' };
  const result = validateSnapshot(legacy);
  assert.equal(result.ok, true);
  assert.equal(result.summary.sourceHost, 'example.com');
});

test('rejects invalid JSON and empty input', () => {
  assert.equal(parseSnapshotText('').ok, false);
  assert.equal(parseSnapshotText('{oops').ok, false);
  assert.match(parseSnapshotText('{oops').errors[0], /JSON/);
});

test('ignores a malformed section but keeps the rest', () => {
  const snapshot = makeSnapshot();
  snapshot.data.localStorage = { entries: 'nope' };
  const result = validateSnapshot(snapshot);
  assert.equal(result.ok, true);
  assert.ok(!result.summary.presentSections.includes('localStorage'));
  assert.ok(result.warnings.some((warning) => warning.includes('LocalStorage')));
  assert.ok(result.summary.presentSections.includes('cookies'));
});

test('counts malformed entries as skipped', () => {
  const snapshot = makeSnapshot();
  snapshot.data.localStorage.entries.push(['only-key'], ['a', 2], ['ok', 'yes']);
  const result = validateSnapshot(snapshot);
  assert.equal(result.ok, true);
  assert.equal(result.summary.sections.localStorage.count, 3);
  assert.equal(result.summary.sections.localStorage.skipped, 2);
});

test('reports unsupported encoded values without decoding them', () => {
  const snapshot = makeSnapshot();
  snapshot.data.indexedDB.databases[0].stores[0].records[0].value = { $type: 'Unsupported', $ctor: 'CryptoKey' };
  snapshot.data.indexedDB.databases[0].stores[0].records.push({
    key: { $type: 'Undefined' },
    value: { $type: 'Unsupported', $ctor: 'CryptoKey' },
  });
  const result = validateSnapshot(snapshot, { text: JSON.stringify(snapshot) });
  assert.equal(result.ok, true);
  assert.equal(result.summary.unsupportedCount, 2);
});

test('requires at least one valid section', () => {
  const snapshot = makeSnapshot();
  snapshot.data = { localStorage: { entries: 'bad' } };
  const result = validateSnapshot(snapshot);
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /没有任何可导入/);
});

test('warns before clearing empty sections in replace mode', () => {
  const snapshot = makeSnapshot();
  snapshot.data.localStorage.entries = [];
  const result = validateSnapshot(snapshot);
  assert.ok(result.ok);
  assert.match(emptySectionWarning('localStorage', result.summary), /清空/);
  assert.match(emptySectionWarning('sessionStorage', result.summary), /清空/);
  assert.equal(emptySectionWarning('indexedDB', result.summary), '');
  assert.equal(emptySectionWarning('localStorage', { sections: { localStorage: { present: true, count: 3 } } }), '');
});

test('does not count escaped Unsupported markers inside string values', () => {
  const snapshot = makeSnapshot();
  snapshot.data.localStorage.entries.push(['quoted', '"$type":"Unsupported"']);
  const result = validateSnapshot(snapshot, { text: JSON.stringify(snapshot) });
  assert.equal(result.ok, true);
  assert.equal(result.summary.unsupportedCount, 0);
});

test('keeps preview warnings bounded', () => {
  const snapshot = makeSnapshot();
  snapshot.data.localStorage.entries = [];
  for (let i = 0; i < MAX_PREVIEW_WARNINGS + 5; i += 1) {
    snapshot.data.cookies.push({ name: '', value: '', domain: '' });
  }
  const result = validateSnapshot(snapshot);
  assert.ok(result.ok);
  assert.ok(result.warnings.length <= MAX_PREVIEW_WARNINGS);
});
