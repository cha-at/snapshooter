import test from 'node:test';
import assert from 'node:assert/strict';

import {
  cookieAppliesToHost,
  displayHost,
  domainMatchesHost,
  hostFromUrl,
  hostInitial,
  normalizeCookieDomain,
  normalizeHost,
  normalizePath,
} from '../lib/host.js';

test('normalizes hosts and cookie domains', () => {
  assert.equal(normalizeHost('  Example.COM. '), 'example.com');
  assert.equal(normalizeHost('.example.com'), 'example.com');
  assert.equal(normalizeHost('[::1]'), '::1');
  assert.equal(normalizeCookieDomain('.Example.com'), 'example.com');
  assert.equal(normalizePath(''), '/');
  assert.equal(normalizePath('app'), '/app');
});

test('domain matching includes subdomains but not siblings', () => {
  assert.ok(domainMatchesHost('.example.com', 'app.example.com'));
  assert.ok(domainMatchesHost('example.com', 'example.com'));
  assert.ok(!domainMatchesHost('.example.com', 'notexample.com'));
  assert.ok(!domainMatchesHost('.other.com', 'example.com'));
  assert.ok(!domainMatchesHost('', 'example.com'));
  assert.ok(domainMatchesHost('[::1]', '::1'));
});

test('host-only cookies are limited to the exact host', () => {
  const hostOnly = { name: 'a', domain: 'example.com', hostOnly: true };
  const domainCookie = { name: 'b', domain: '.example.com', hostOnly: false };
  assert.ok(cookieAppliesToHost(hostOnly, 'example.com'));
  assert.ok(!cookieAppliesToHost(hostOnly, 'app.example.com'));
  assert.ok(cookieAppliesToHost(domainCookie, 'app.example.com'));
  assert.ok(cookieAppliesToHost(domainCookie, 'example.com'));
  assert.ok(!cookieAppliesToHost(domainCookie, 'other.com'));
});

test('hostFromUrl and display helpers', () => {
  assert.equal(hostFromUrl('https://App.Example.com:443/path?q=1'), 'app.example.com');
  assert.equal(hostFromUrl('not a url'), '');
  assert.equal(displayHost(''), '未知站点');
  assert.equal(hostInitial('example.com'), 'E');
  assert.equal(hostInitial(''), '?');
});
