import { readFileSync, existsSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function read(relativePath) {
  return readFileSync(path.join(ROOT, relativePath), 'utf8');
}

function exists(relativePath) {
  const target = path.join(ROOT, relativePath);
  return existsSync(target) && statSync(target).isFile();
}

function pngSize(relativePath) {
  const buffer = readFileSync(path.join(ROOT, relativePath));
  assert.equal(buffer.subarray(1, 4).toString('ascii'), 'PNG', `${relativePath} is not a PNG`);
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

const manifest = JSON.parse(read('manifest.json'));

test('manifest is a valid MV3 extension', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(typeof manifest.name, 'string');
  assert.equal(typeof manifest.version, 'string');
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(manifest.description.length > 0);
  assert.ok(Number(manifest.minimum_chrome_version) >= 114);
  assert.equal(manifest.background?.service_worker, 'background/service-worker.js');
  assert.equal(manifest.side_panel?.default_path, 'sidepanel/panel.html');
  assert.ok(manifest.action && typeof manifest.action === 'object');
  assert.equal(manifest.action.default_popup, undefined);
});

test('manifest avoids Manifest V2 keys', () => {
  assert.equal(manifest.browser_action, undefined);
  assert.equal(manifest.page_action, undefined);
  assert.equal(manifest.background?.scripts, undefined);
  assert.equal(manifest.background?.page, undefined);
  assert.equal(manifest.content_scripts, undefined);
  assert.equal(manifest.web_accessible_resources, undefined);
});

test('brand is Snapshooter and the old product name is gone', () => {
  assert.equal(manifest.name, 'Snapshooter');
  const branded = [
    'manifest.json',
    'package.json',
    'sidepanel/panel.html',
    'README.md',
    'PRIVACY.md',
    'CHROMEWEBSTORE.md',
    'test/fixture/index.html',
    'tools/pack.ps1',
  ];
  for (const file of branded) {
    assert.doesNotMatch(read(file), /站点快照|Site Snapshot/, `${file} still uses the old brand`);
  }
  assert.match(read('sidepanel/panel.html'), /<h1 class="brand-title">Snapshooter<\/h1>/);
});

test('panel style stays monochrome, flat and square-cornered', () => {
  const css = read('sidepanel/panel.css');
  assert.match(css, /--radius:\s*0;/);
  assert.match(css, /--shadow:\s*none;/);
  assert.doesNotMatch(css, /border-radius:\s*(?:[1-9]\d*px|50%|999px)/);
  assert.doesNotMatch(css, /box-shadow/);
  for (const match of css.matchAll(/#([0-9a-f]{6})/gi)) {
    const hex = match[1];
    assert.equal(hex.slice(0, 2), hex.slice(2, 4), `${match[0]} is not monochrome`);
    assert.equal(hex.slice(2, 4), hex.slice(4, 6), `${match[0]} is not monochrome`);
  }
});

test('permissions are exactly the reviewed set', () => {
  assert.deepEqual(
    [...manifest.permissions].sort(),
    ['cookies', 'downloads', 'scripting', 'sidePanel', 'storage'],
  );
  assert.deepEqual(manifest.host_permissions, ['<all_urls>']);
  assert.equal(manifest.permissions.includes('tabs'), false);
  assert.equal(manifest.permissions.includes('activeTab'), false);
});

test('every referenced manifest file exists', () => {
  assert.ok(exists(manifest.background.service_worker));
  assert.ok(exists(manifest.side_panel.default_path));
  for (const file of Object.values(manifest.icons)) {
    assert.ok(exists(file), `missing icon ${file}`);
  }
});

test('icons have the declared pixel dimensions', () => {
  const expected = { 16: 16, 32: 32, 48: 48, 128: 128 };
  for (const [size, file] of Object.entries(manifest.icons)) {
    const actual = pngSize(file);
    assert.equal(actual.width, expected[size], `${file} width`);
    assert.equal(actual.height, expected[size], `${file} height`);
  }
});

test('side panel HTML has no inline scripts or event handlers', () => {
  const html = read('sidepanel/panel.html');
  assert.match(html, /<html lang="zh-CN">/);
  assert.doesNotMatch(html, /<script\b(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(html, /<[a-z][^>]*\son[a-z]+\s*=/i);
  assert.match(html, /<script type="module" src="panel\.js"><\/script>/);
  assert.match(html, /<link rel="stylesheet" href="panel\.css"/);

  for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    const value = match[1];
    if (/^(https?:|data:|#|mailto:)/.test(value)) continue;
    assert.ok(exists(path.join('sidepanel', value)), `missing HTML resource ${value}`);
  }
});

test('panel module imports all resolve to real files', () => {
  const source = read('sidepanel/panel.js');
  const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((match) => match[1]);
  assert.ok(imports.length > 0);
  for (const specifier of imports) {
    assert.match(specifier, /^\.\.?\//, `unexpected bare import ${specifier}`);
    const resolved = path.resolve(ROOT, 'sidepanel', specifier);
    assert.ok(existsSync(resolved), `missing import ${specifier}`);
  }
});

test('injected scripts are self-contained classic IIFEs', () => {
  for (const file of ['inject/codec.js', 'inject/agent.js']) {
    const source = read(file);
    const withoutHeader = source.replace(/^\s*\/\*[\s\S]*?\*\//, '');
    assert.match(withoutHeader.trimStart(), /^\(\(\)\s*=>\s*\{/, `${file} must start with an IIFE`);
    assert.match(source.trimEnd(), /\}\)\(\);\s*$/, `${file} must end with the IIFE call`);
    assert.doesNotMatch(source, /^\s*(?:import|export)\s/m, `${file} must not use ESM syntax`);
    assert.doesNotMatch(source, /\beval\s*\(/);
    assert.doesNotMatch(source, /\bnew\s+Function\s*\(/);
  }
});

test('service worker uses the correct side panel property', () => {
  const source = read('background/service-worker.js');
  assert.match(source, /setPanelBehavior/);
  assert.match(source, /openPanelOnActionClick/);
  assert.doesNotMatch(source, /openPanelOnActionIconClick/);
});

test('extension code avoids eval, new Function and innerHTML', () => {
  const files = [
    'background/service-worker.js',
    'inject/agent.js',
    'inject/codec.js',
    'lib/agent-client.js',
    'lib/cookies.js',
    'lib/errors.js',
    'lib/files.js',
    'lib/host.js',
    'lib/snapshot-format.js',
    'sidepanel/panel.js',
  ];
  for (const file of files) {
    const source = read(file);
    assert.doesNotMatch(source, /\beval\s*\(/, `${file} uses eval`);
    assert.doesNotMatch(source, /\bnew\s+Function\s*\(/, `${file} uses new Function`);
    assert.doesNotMatch(source, /\.innerHTML\b/, `${file} uses innerHTML`);
  }
});

test('agent injection list and required library files exist', () => {
  const client = read('lib/agent-client.js');
  assert.match(client, /'inject\/codec\.js'/);
  assert.match(client, /'inject\/agent\.js'/);
  for (const file of [
    'lib/agent-client.js',
    'lib/cookies.js',
    'lib/errors.js',
    'lib/files.js',
    'lib/host.js',
    'lib/snapshot-format.js',
    'sidepanel/panel.css',
    'sidepanel/panel.js',
  ]) {
    assert.ok(exists(file), `missing ${file}`);
  }
});
