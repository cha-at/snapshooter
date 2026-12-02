import test from 'node:test';
import assert from 'node:assert/strict';

import { buildBackupFilename, buildSnapshotFilename, formatBytes, sanitizeHostSlug, timestampSlug } from '../lib/files.js';

test('formatBytes uses sensible units', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(1023), '1023 B');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(1024 * 1024), '1.0 MB');
  assert.equal(formatBytes(200 * 1024 * 1024), '200 MB');
  assert.equal(formatBytes(Number.NaN), '—');
});

test('sanitizeHostSlug keeps a readable file name', () => {
  assert.equal(sanitizeHostSlug('example.com'), 'example.com');
  assert.equal(sanitizeHostSlug('例子.测试'), 'site');
  assert.equal(sanitizeHostSlug(''), 'site');
  assert.ok(sanitizeHostSlug('a'.repeat(200)).length <= 60);
});

test('file names include host and local time', () => {
  const date = new Date(2026, 11, 2, 3, 4, 5);
  assert.equal(timestampSlug(date), '20261202-030405');
  assert.equal(buildSnapshotFilename('example.com', date), 'snapshooter-example.com-20261202-030405.json');
  assert.equal(buildBackupFilename('example.com', date), 'pre-restore-example.com-20261202-030405.json');
});
