#!/usr/bin/env node
/**
 * Best-effort end-to-end smoke test.
 *
 * Launches Chrome with the unpacked extension, serves test/fixture, and drives
 * the side panel page as a regular extension tab (the side panel UI itself is
 * not scriptable in headless Chrome). The panel supports `?tabId=` so it can
 * be pointed at the fixture tab when it is not the active tab.
 *
 *   node test/e2e.mjs
 *   E2E_HEADED=1 node test/e2e.mjs
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIXTURE_DIR = path.join(ROOT, 'test', 'fixture');
const ARTIFACT_DIR = path.join(ROOT, 'docs');
const HEADLESS = process.env.E2E_HEADED !== '1';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function log(message) {
  process.stdout.write(`${message}\n`);
}

function step(message) {
  log(`\n▶ ${message}`);
}

function startFixtureServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((request, response) => {
      try {
        const url = new URL(request.url || '/', 'http://127.0.0.1');
        if (url.pathname === '/favicon.ico') {
          response.writeHead(204);
          response.end();
          return;
        }
        let relative;
        if (url.pathname === '/fixture' || url.pathname === '/fixture/') {
          relative = 'index.html';
        } else if (url.pathname.startsWith('/fixture/')) {
          relative = decodeURIComponent(url.pathname.slice('/fixture/'.length));
        } else {
          response.writeHead(404);
          response.end('not found');
          return;
        }
        const target = path.resolve(FIXTURE_DIR, relative);
        if (!target.startsWith(`${path.resolve(FIXTURE_DIR)}${path.sep}`)) {
          response.writeHead(403);
          response.end('forbidden');
          return;
        }
        const data = fs.readFileSync(target);
        response.writeHead(200, {
          'content-type': MIME[path.extname(target)] || 'application/octet-stream',
          'cache-control': 'no-store',
        });
        response.end(data);
      } catch {
        response.writeHead(404);
        response.end('not found');
      }
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(os.homedir(), 'AppData', 'Local', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error('Chrome not found. Set CHROME_PATH.');
}

async function waitForEndpoint(port, child, getStderr, timeout = 20000) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Chrome exited early (code ${child.exitCode}).\n${getStderr().slice(-2000)}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return response.json();
    } catch (error) {
      lastError = error;
    }
    await sleep(200);
  }
  throw new Error(`Chrome DevTools endpoint did not start: ${lastError?.message || 'timeout'}`);
}

class CDP {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    socket.addEventListener('message', (event) => this.handleMessage(event));
    socket.addEventListener('close', () => {
      for (const { reject } of this.pending.values()) {
        reject(new Error('CDP socket closed'));
      }
      this.pending.clear();
    });
  }

  static async connect(url) {
    const socket = new WebSocket(url);
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true });
      socket.addEventListener('error', () => reject(new Error(`Cannot connect to ${url}`)), {
        once: true,
      });
    });
    return new CDP(socket);
  }

  handleMessage(event) {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!message.id) return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    this.pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      pending.reject(new Error(`${pending.method}: ${message.error.message}`));
    } else {
      pending.resolve(message.result);
    }
  }

  send(method, params = {}, sessionId, timeoutMs = 45000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method}: CDP timeout`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.socket.send(
        JSON.stringify({
          id,
          method,
          params,
          ...(sessionId ? { sessionId } : {}),
        }),
      );
    });
  }

  close() {
    try {
      this.socket.close();
    } catch {
      /* ignore */
    }
  }
}

async function attach(cdp, targetId) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const { sessionId } = await cdp.send('Target.attachToTarget', {
        targetId,
        flatten: true,
      });
      return sessionId;
    } catch {
      await sleep(150);
    }
  }
  throw new Error(`Unable to attach to target ${targetId}`);
}

async function evaluate(cdp, sessionId, expression, options = {}) {
  const response = await cdp.send(
    'Runtime.evaluate',
    {
      expression,
      awaitPromise: Boolean(options.awaitPromise),
      returnByValue: true,
      userGesture: true,
    },
    sessionId,
  );
  if (response.exceptionDetails) {
    const detail =
      response.exceptionDetails.exception?.description ||
      response.exceptionDetails.exception?.value ||
      response.exceptionDetails.text;
    throw new Error(`Evaluation failed: ${detail}`);
  }
  return response.result?.value;
}

async function click(cdp, sessionId, selector) {
  const expression = `(() => {
    const element = document.querySelector(${JSON.stringify(selector)});
    if (!element) throw new Error('missing element: ' + ${JSON.stringify(selector)});
    element.click();
    return true;
  })()`;
  await evaluate(cdp, sessionId, expression);
}

async function waitFor(label, condition, timeout = 20000, interval = 150) {
  const deadline = Date.now() + timeout;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const result = await condition();
      if (result) return result;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ''}`);
}

async function waitForJsonDownload(directory, timeout = 45000) {
  const deadline = Date.now() + timeout;
  let lastSize = -1;
  let stable = 0;
  while (Date.now() < deadline) {
    const files = fs.readdirSync(directory).filter((file) => file.endsWith('.json'));
    if (files.length > 0) {
      const file = path.join(directory, files[0]);
      const { size } = fs.statSync(file);
      if (size > 0 && size === lastSize) {
        stable += 1;
        if (stable >= 2) return file;
      } else {
        lastSize = size;
        stable = 0;
      }
    }
    await sleep(200);
  }
  throw new Error('Timed out waiting for the downloaded snapshot.');
}

async function setFileInput(cdp, sessionId, filePath) {
  const { root } = await cdp.send('DOM.getDocument', { depth: -1 }, sessionId);
  const { nodeId } = await cdp.send(
    'DOM.querySelector',
    { nodeId: root.nodeId, selector: '#import-file' },
    sessionId,
  );
  if (!nodeId) throw new Error('File input not found');
  await cdp.send('DOM.setFileInputFiles', { files: [filePath], nodeId }, sessionId);
}

async function screenshot(cdp, sessionId, filename) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const { data } = await cdp.send(
        'Page.captureScreenshot',
        { format: 'png', fromSurface: true, captureBeyondViewport: false },
        sessionId,
        20000,
      );
      fs.writeFileSync(path.join(ARTIFACT_DIR, filename), Buffer.from(data, 'base64'));
      log(`   saved docs/${filename}`);
      return;
    } catch (error) {
      lastError = error;
      await sleep(500);
    }
  }
  log(`   screenshot skipped after 3 attempts (${filename}): ${lastError.message}`);
}

function cookiePairs(cookieString) {
  return String(cookieString || '')
    .split(';')
    .map((part) => part.trim())
    .filter(Boolean)
    .sort();
}

async function main() {
  fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
  const server = await startFixtureServer();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const debugPort = await getFreePort();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshooter-e2e-'));
  const downloadsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshooter-downloads-'));
  const chromePath = findChrome();
  let stderr = '';
  let cdp = null;
  let child = null;
  let panelDebugSession = null;

  const args = [
    ...(HEADLESS ? ['--headless=new'] : []),
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-sync',
    '--metrics-recording-only',
    '--no-pings',
    '--password-store=basic',
    '--use-mock-keychain',
    '--disable-search-engine-choice-screen',
    '--disable-features=Translate,MediaRouter,OptimizationHints',
    '--disable-background-timer-throttling',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--enable-unsafe-extension-debugging',
    `--user-data-dir=${profileDir}`,
    `--remote-debugging-port=${debugPort}`,
    '--window-size=1280,1000',
    'about:blank',
  ];

  try {
    step(`Starting Chrome${HEADLESS ? ' (headless)' : ''}…`);
    child = spawn(chromePath, args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
      if (stderr.length > 20000) stderr = stderr.slice(-20000);
    });

    const version = await waitForEndpoint(debugPort, child, () => stderr);
    cdp = await CDP.connect(version.webSocketDebuggerUrl);

    step('Loading the unpacked extension…');
    // Chrome 137+ ignores --load-extension; Extensions.loadUnpacked needs
    // --enable-unsafe-extension-debugging.
    const loaded = await cdp.send('Extensions.loadUnpacked', { path: ROOT });
    const extensionId = loaded.id;
    log(`   extension id: ${extensionId}`);

    await cdp.send('Browser.setDownloadBehavior', {
      behavior: 'allow',
      downloadPath: downloadsDir,
      eventsEnabled: true,
    });

    step('Opening the side panel page and the fixture tab…');
    const panelPage = await cdp.send('Target.createTarget', {
      url: `chrome-extension://${extensionId}/sidepanel/panel.html`,
    });
    const panelSession = await attach(cdp, panelPage.targetId);
    panelDebugSession = panelSession;
    await cdp.send('Target.activateTarget', { targetId: panelPage.targetId });
    await cdp.send('Page.enable', {}, panelSession);
    await cdp.send('Runtime.enable', {}, panelSession);
    await waitFor(
      'panel DOM',
      async () =>
        (await evaluate(
          cdp,
          panelSession,
          'document.readyState === "complete" && Boolean(document.getElementById("export-btn"))',
        )) === true,
    );

    const fixturePage = await cdp.send('Target.createTarget', { url: `${origin}/fixture/` });
    const fixtureSession = await attach(cdp, fixturePage.targetId);
    await cdp.send('Target.activateTarget', { targetId: fixturePage.targetId });
    await cdp.send('Page.enable', {}, fixtureSession);
    await waitFor(
      'fixture ready',
      async () =>
        (await evaluate(cdp, fixtureSession, 'window.__fixtureReady === true && Boolean(window.Fixture)')) ===
        true,
    );

    // The fixture tab is active, so the panel should follow it. If activation
    // did not reach the panel (headless focus quirks), fall back to ?tabId=.
    await sleep(400);
    let panelHost = await evaluate(cdp, panelSession, 'document.getElementById("site-host").textContent');
    if (panelHost !== '127.0.0.1') {
      log('   panel did not follow the tab automatically; using ?tabId= fallback');
      const tabId = await evaluate(
        cdp,
        panelSession,
        `chrome.tabs.query({ url: ${JSON.stringify(`${origin}/fixture/*`)} }).then((tabs) => tabs[0]?.id ?? null)`,
        { awaitPromise: true },
      );
      if (!tabId) throw new Error('Could not resolve the fixture tab id.');
      await evaluate(
        cdp,
        panelSession,
        `location.replace(${JSON.stringify(
          `chrome-extension://${extensionId}/sidepanel/panel.html?tabId=${tabId}`,
        )})`,
      );
      await waitFor(
        'panel reload',
        async () =>
          (await evaluate(
            cdp,
            panelSession,
            'document.readyState === "complete" && Boolean(document.getElementById("export-btn"))',
          )) === true,
      );
    }

    await waitFor(
      'panel target host',
      async () =>
        (await evaluate(cdp, panelSession, 'document.getElementById("site-host").textContent')) ===
        '127.0.0.1',
      20000,
    );
    await cdp.send(
      'Emulation.setDeviceMetricsOverride',
      { width: 420, height: 1200, deviceScaleFactor: 1, mobile: false },
      panelSession,
    );

    const sidePanelOptions = await evaluate(
      cdp,
      panelSession,
      `chrome.sidePanel.getOptions({}).then((options) => ({ path: options.path, enabled: options.enabled }))`,
      { awaitPromise: true },
    );
    assert.ok(sidePanelOptions.enabled !== false, 'side panel should be enabled');
    assert.match(sidePanelOptions.path || '', /panel\.html$/);
    log(`   side panel path: ${sidePanelOptions.path}`);

    step('Seeding fixture data and an HttpOnly cookie…');
    const before = await evaluate(cdp, fixtureSession, 'Fixture.seed()', { awaitPromise: true });
    assert.equal(before.localStorage['snap:plain'], 'hello');
    assert.equal(before.database.exists, true);
    assert.equal(before.database.checks.cycle, true);

    const httpOnlySet = await evaluate(
      cdp,
      panelSession,
      `chrome.cookies.set({ url: ${JSON.stringify(`${origin}/fixture/`)}, name: 'fixture_httponly', value: 'secret', path: '/', httpOnly: true, sameSite: 'lax' }).then(Boolean)`,
      { awaitPromise: true },
    );
    assert.equal(httpOnlySet, true);
    const fixtureCookieVisible = await evaluate(cdp, fixtureSession, 'document.cookie');
    assert.equal(fixtureCookieVisible.includes('fixture_httponly'), false);

    step('Exporting a snapshot…');
    await evaluate(
      cdp,
      panelSession,
      `(() => {
        const input = document.getElementById('export-sessionStorage');
        if (!input.checked) {
          input.checked = true;
          input.dispatchEvent(new Event('change', { bubbles: true }));
        }
        return true;
      })()`,
    );
    await click(cdp, panelSession, '#export-btn');
    await waitFor(
      'export result',
      async () => {
        const result = await evaluate(
          cdp,
          panelSession,
          `({
            hidden: document.getElementById('export-result').hidden,
            statusHidden: document.getElementById('status').hidden,
            status: document.getElementById('status').textContent
          })`,
        );
        if (!result.hidden) return true;
        if (!result.statusHidden && /失败|无法|错误/.test(result.status)) {
          throw new Error(result.status);
        }
        return false;
      },
      60000,
    );
    await screenshot(cdp, panelSession, 'panel-export.png');

    const snapshotPath = await waitForJsonDownload(downloadsDir);
    log(`   snapshot: ${path.basename(snapshotPath)}`);
    assert.match(
      path.basename(snapshotPath),
      /^snapshooter-/,
      'downloaded snapshot should use the Snapshooter file prefix',
    );
    const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
    assert.equal(snapshot.format, 'snapshooter');
    assert.equal(snapshot.formatVersion, 1);
    assert.ok(snapshot.meta.sections.includes('localStorage'));
    assert.ok(snapshot.meta.sections.includes('sessionStorage'));
    assert.ok(snapshot.meta.sections.includes('indexedDB'));
    assert.ok(snapshot.meta.sections.includes('cookies'));
    assert.ok(
      snapshot.data.sessionStorage.entries.some(
        ([key, value]) => key === 'snap:session' && value === 'session-value',
      ),
    );

    const database = snapshot.data.indexedDB.databases.find((item) => item.name === 'snapshot-fixture');
    assert.ok(database, 'fixture database missing from snapshot');
    assert.equal(database.stores.length, 5);
    const typesStore = database.stores.find((store) => store.name === 'types');
    const encodedTypes = typesStore.records[0].value;
    assert.equal(encodedTypes.$type, 'Object');
    assert.equal(encodedTypes.$v.date.$type, 'Date');
    assert.equal(encodedTypes.$v.blob.$type, 'Blob');
    assert.equal(encodedTypes.$v.file.$type, 'File');
    assert.equal(encodedTypes.$v.map.$type, 'Map');
    assert.equal(encodedTypes.$v.cycle.$v.self.$type, 'Ref');
    const httpOnlyCookie = snapshot.data.cookies.find((cookie) => cookie.name === 'fixture_httponly');
    assert.ok(httpOnlyCookie, 'HttpOnly cookie missing from snapshot');
    assert.equal(httpOnlyCookie.httpOnly, true);
    assert.ok(snapshot.data.cookies.some((cookie) => cookie.name === 'fixture_path'));

    // The merge round re-imports this copy to prove legacy files still load
    // through both the panel validator and the injected agent.
    const legacySnapshotPath = path.join(downloadsDir, 'legacy-site-snapshot.json');
    fs.writeFileSync(
      legacySnapshotPath,
      JSON.stringify({
        ...snapshot,
        format: 'site-snapshot',
        generator: { ...snapshot.generator, name: 'site-snapshot' },
      }),
    );

    step('Clearing the site data and cookies…');
    await evaluate(cdp, fixtureSession, 'Fixture.clearAll()', { awaitPromise: true });
    await evaluate(
      cdp,
      panelSession,
      `(async () => {
        const cookies = await chrome.cookies.getAll({ domain: '127.0.0.1' });
        for (const cookie of cookies) {
          const scheme = cookie.secure ? 'https' : 'http';
          await chrome.cookies.remove({ url: scheme + '://127.0.0.1' + cookie.path, name: cookie.name });
        }
        return cookies.length;
      })()`,
      { awaitPromise: true },
    );
    // Present at import time but absent from the snapshot: replace mode must
    // remove it.
    await evaluate(
      cdp,
      fixtureSession,
      `document.cookie = 'fixture_extra=remove-me; path=/; SameSite=Lax'; true`,
    );
    const cleared = await evaluate(cdp, fixtureSession, 'Fixture.summarize()', {
      awaitPromise: true,
    });
    assert.equal(Object.keys(cleared.localStorage).length, 0);
    assert.equal(cleared.database.exists, false);
    assert.equal(cleared.cookie.includes('fixture_cookie'), false);

    step('Importing the snapshot (replace mode)…');
    await click(cdp, panelSession, '#tab-import');
    await setFileInput(cdp, panelSession, snapshotPath);
    await waitFor(
      'import preview',
      async () => (await evaluate(cdp, panelSession, '!document.getElementById("preview").hidden')) === true,
    );
    await screenshot(cdp, panelSession, 'panel-import.png');
    // The panel runs as a background tab, where compositor transitions can
    // stall mid-theme-switch. Disable them so the light screenshot shows the
    // final palette instead of a blend.
    await evaluate(
      cdp,
      panelSession,
      `(() => {
        const style = document.createElement('style');
        style.textContent = '*,*::before,*::after{transition:none !important;}';
        document.head.append(style);
        return true;
      })()`,
    );
    await cdp.send(
      'Emulation.setEmulatedMedia',
      { features: [{ name: 'prefers-color-scheme', value: 'light' }] },
      panelSession,
    );
    await sleep(300);
    await screenshot(cdp, panelSession, 'panel-light.png');
    await cdp.send('Emulation.setEmulatedMedia', { features: [] }, panelSession);

    await click(cdp, panelSession, '#restore-btn');
    await waitFor(
      'confirm dialog',
      async () =>
        (await evaluate(cdp, panelSession, 'document.getElementById("confirm-dialog").open')) === true,
    );
    await click(cdp, panelSession, '#confirm-restore');
    await waitFor(
      'restore report',
      async () =>
        (await evaluate(
          cdp,
          panelSession,
          'Number(document.getElementById("import-report").dataset.run || 0)',
        )) >= 1,
      90000,
    );
    await sleep(700);
    const after = await waitFor(
      'restored fixture data',
      async () => {
        try {
          const summary = await evaluate(cdp, fixtureSession, 'Fixture.summarize()', {
            awaitPromise: true,
          });
          if (summary && Object.keys(summary.localStorage).length > 0) return summary;
        } catch {
          /* page is reloading */
        }
        return null;
      },
      30000,
    );
    await screenshot(cdp, panelSession, 'panel-report.png');

    step('Verifying the restored data…');
    assert.deepEqual(after.localStorage, before.localStorage);
    assert.deepEqual(after.sessionStorage, before.sessionStorage);
    assert.deepEqual(after.database.kvKeys, before.database.kvKeys);
    assert.deepEqual(after.database.noteKeys, before.database.noteKeys);
    assert.equal(after.database.dateKey, before.database.dateKey);
    assert.deepEqual(after.database.arrayKey, before.database.arrayKey);
    for (const [key, value] of Object.entries(before.database.checks)) {
      assert.equal(after.database.checks[key], true, `value type check failed: ${key}`);
      assert.equal(value, true);
    }
    assert.deepEqual(cookiePairs(after.cookie), cookiePairs(before.cookie));

    const cookiesAfter = await evaluate(
      cdp,
      panelSession,
      `chrome.cookies.getAll({ domain: '127.0.0.1' }).then((list) => list.map((cookie) => ({
        name: cookie.name, value: cookie.value, httpOnly: cookie.httpOnly,
        path: cookie.path, sameSite: cookie.sameSite
      })))`,
      { awaitPromise: true },
    );
    const httpOnlyAfter = cookiesAfter.find((cookie) => cookie.name === 'fixture_httponly');
    assert.ok(httpOnlyAfter, 'HttpOnly cookie was not restored');
    assert.equal(httpOnlyAfter.value, 'secret');
    assert.equal(httpOnlyAfter.httpOnly, true);
    assert.ok(cookiesAfter.some((cookie) => cookie.name === 'fixture_path' && cookie.path === '/fixture'));
    assert.ok(
      !cookiesAfter.some((cookie) => cookie.name === 'fixture_extra'),
      'replace mode should remove cookies that are not in the snapshot',
    );

    step('Testing merge mode (localStorage + IndexedDB)…');
    await evaluate(cdp, fixtureSession, `localStorage.setItem('snap:extra', 'keep-me'); true`);
    await evaluate(
      cdp,
      fixtureSession,
      `(async () => {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open('snapshot-fixture');
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
        await new Promise((resolve, reject) => {
          const transaction = db.transaction('notes', 'readwrite');
          transaction.objectStore('notes').add({ id: 99, title: 'extra', tags: [], createdAt: new Date() });
          transaction.oncomplete = resolve;
          transaction.onerror = () => reject(transaction.error);
        });
        db.close();
        return true;
      })()`,
      { awaitPromise: true },
    );
    await click(cdp, panelSession, '#clear-file');
    await waitFor(
      'cleared preview',
      async () => (await evaluate(cdp, panelSession, 'document.getElementById("preview").hidden')) === true,
    );
    log('   using a legacy site-snapshot copy for merge mode');
    await setFileInput(cdp, panelSession, legacySnapshotPath);
    await waitFor(
      'merge preview',
      async () => (await evaluate(cdp, panelSession, '!document.getElementById("preview").hidden')) === true,
    );
    await evaluate(
      cdp,
      panelSession,
      `(() => {
        for (const input of document.querySelectorAll('[data-import-section]')) {
          input.checked =
            input.dataset.importSection === 'localStorage' ||
            input.dataset.importSection === 'indexedDB';
          input.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const mode = document.querySelector('input[name="import-mode"][value="merge"]');
        mode.checked = true;
        mode.dispatchEvent(new Event('change', { bubbles: true }));
        const backup = document.getElementById('import-backup');
        backup.checked = false;
        backup.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`,
    );
    const runBeforeMerge = await evaluate(
      cdp,
      panelSession,
      'Number(document.getElementById("import-report").dataset.run || 0)',
    );
    await click(cdp, panelSession, '#restore-btn');
    await waitFor(
      'merge dialog',
      async () =>
        (await evaluate(cdp, panelSession, 'document.getElementById("confirm-dialog").open')) === true,
    );
    await click(cdp, panelSession, '#confirm-restore');
    await waitFor(
      'merge report',
      async () =>
        (await evaluate(
          cdp,
          panelSession,
          'Number(document.getElementById("import-report").dataset.run || 0)',
        )) > runBeforeMerge,
      60000,
    );
    await sleep(600);
    const merged = await waitFor(
      'merged fixture data',
      async () => {
        try {
          const summary = await evaluate(cdp, fixtureSession, 'Fixture.summarize()', {
            awaitPromise: true,
          });
          if (summary?.localStorage?.['snap:plain'] === 'hello') return summary;
        } catch {
          /* reloading */
        }
        return null;
      },
      30000,
    );
    assert.equal(merged.localStorage['snap:extra'], 'keep-me');
    assert.equal(merged.localStorage['snap:plain'], 'hello');
    assert.equal(merged.database.exists, true, 'merge must leave other sections untouched');
    assert.equal(merged.database.checks.date, true);
    assert.ok(merged.database.noteKeys.includes(99), 'merge should keep records not in the snapshot');
    assert.ok(merged.cookie.includes('fixture_cookie=hello'));
    assert.ok(merged.cookie.includes('fixture_path=scoped'));

    step('Testing replace mode on an existing IndexedDB…');
    await click(cdp, panelSession, '#clear-file');
    await waitFor(
      'cleared preview again',
      async () => (await evaluate(cdp, panelSession, 'document.getElementById("preview").hidden')) === true,
    );
    await setFileInput(cdp, panelSession, snapshotPath);
    await waitFor(
      'replace preview again',
      async () => (await evaluate(cdp, panelSession, '!document.getElementById("preview").hidden')) === true,
    );
    await evaluate(
      cdp,
      panelSession,
      `(() => {
        for (const input of document.querySelectorAll('[data-import-section]')) {
          input.checked = input.dataset.importSection === 'indexedDB';
          input.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const mode = document.querySelector('input[name="import-mode"][value="replace"]');
        mode.checked = true;
        mode.dispatchEvent(new Event('change', { bubbles: true }));
        const backup = document.getElementById('import-backup');
        backup.checked = false;
        backup.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`,
    );
    const runBeforeReplace = await evaluate(
      cdp,
      panelSession,
      'Number(document.getElementById("import-report").dataset.run || 0)',
    );
    await click(cdp, panelSession, '#restore-btn');
    await waitFor(
      'replace dialog',
      async () =>
        (await evaluate(cdp, panelSession, 'document.getElementById("confirm-dialog").open')) === true,
    );
    await click(cdp, panelSession, '#confirm-restore');
    await waitFor(
      'replace report',
      async () =>
        (await evaluate(
          cdp,
          panelSession,
          'Number(document.getElementById("import-report").dataset.run || 0)',
        )) > runBeforeReplace,
      60000,
    );
    await sleep(600);
    const replaced = await waitFor(
      'replaced fixture data',
      async () => {
        try {
          const summary = await evaluate(cdp, fixtureSession, 'Fixture.summarize()', {
            awaitPromise: true,
          });
          if (
            summary?.database?.exists &&
            !summary.database.noteKeys.includes(99) &&
            summary.database.checks.date
          ) {
            return summary;
          }
        } catch {
          /* reloading */
        }
        return null;
      },
      30000,
    );
    assert.deepEqual(replaced.database.noteKeys, before.database.noteKeys);
    assert.equal(replaced.database.checks.date, true);
    assert.deepEqual(replaced.database.kvKeys, before.database.kvKeys);

    log('\n✅ E2E PASS');
  } catch (error) {
    log(`\n❌ E2E FAILED: ${error.stack || error.message}`);
    if (stderr) log(`\nChrome stderr (tail):\n${stderr.slice(-4000)}`);
    if (cdp) {
      try {
        const { targetInfos } = await cdp.send('Target.getTargets');
        log(`\nTargets:\n${targetInfos.map((target) => `- ${target.type}: ${target.url}`).join('\n')}`);
      } catch {
        /* ignore */
      }
    }
    log(`\nProfile kept for debugging: ${profileDir}`);
    if (cdp && panelDebugSession) {
      try {
        const debug = await evaluate(
          cdp,
          panelDebugSession,
          `(async () => {
            const info = {
              href: location.href,
              readyState: document.readyState,
              state: document.body.dataset.state,
              host: document.getElementById('site-host')?.textContent,
              title: document.getElementById('site-title')?.textContent,
              status: document.getElementById('status')?.textContent,
              statusHidden: document.getElementById('status')?.hidden,
              probe: document.getElementById('probe-summary')?.textContent,
              exportDisabled: document.getElementById('export-btn')?.disabled,
              dialog: {
                open: document.getElementById('confirm-dialog')?.open,
                returnValue: document.getElementById('confirm-dialog')?.returnValue,
              },
              restoreDisabled: document.getElementById('restore-btn')?.disabled,
              previewHidden: document.getElementById('preview')?.hidden,
              busy: document.body.dataset.busy,
            };
            const override = new URLSearchParams(location.search).get('tabId');
            if (override) {
              const tabId = Number(override);
              try {
                const tab = await chrome.tabs.get(tabId);
                info.targetTab = { id: tab.id, url: tab.url, status: tab.status };
              } catch (error) {
                info.targetTabError = error.message;
              }
              try {
                const [injection] = await chrome.scripting.executeScript({
                  target: { tabId },
                  func: () => ({ href: location.href, title: document.title }),
                });
                info.injection = injection?.result;
              } catch (error) {
                info.injectionError = error.message;
              }
              try {
                const debugProbe = await chrome.tabs.sendMessage(tabId, { type: 'SNAP_PROBE' }, { frameId: 0 });
                info.probeResponse = debugProbe;
              } catch (error) {
                info.probeError = error.message;
              }
            }
            return info;
          })()`,
          { awaitPromise: true },
        );
        log(`\nPanel debug:\n${JSON.stringify(debug, null, 2)}`);
      } catch (debugError) {
        log(`Panel debug failed: ${debugError.message}`);
      }
    }
    process.exitCode = 1;
    return;
  } finally {
    try {
      cdp?.close();
    } catch {
      /* ignore */
    }
    if (child && child.exitCode === null) {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }
    await new Promise((resolve) => server.close(resolve));
    if (process.exitCode !== 1) {
      await sleep(500);
      for (const directory of [profileDir, downloadsDir]) {
        try {
          fs.rmSync(directory, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
