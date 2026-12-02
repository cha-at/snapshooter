import {
  applySnapshot as applySnapshotToTab,
  collectSnapshot,
  onAgentProgress,
  probeTab,
} from '../lib/agent-client.js';
import {
  applyCookiePlan,
  filterCookiesForHost,
  planCookieChanges,
  sortCookies,
  toExportCookie,
} from '../lib/cookies.js';
import { SnapshotError, errorMessage, toSnapshotError } from '../lib/errors.js';
import {
  buildBackupFilename,
  buildSnapshotFilename,
  formatBytes,
  saveTextFile,
} from '../lib/files.js';
import { displayHost, hostInitial, normalizeHost } from '../lib/host.js';
import {
  MAX_IMPORT_BYTES,
  SECTION_LABELS,
  WARN_IMPORT_BYTES,
  emptySectionWarning,
  parseSnapshotText,
} from '../lib/snapshot-format.js';

const ALL_SECTIONS = ['localStorage', 'sessionStorage', 'indexedDB', 'cookies'];

const DEFAULT_PREFS = {
  export: {
    localStorage: true,
    sessionStorage: false,
    indexedDB: true,
    cookies: true,
  },
  import: {
    mode: 'replace',
    backup: true,
    reload: true,
  },
};

const dom = {
  siteCard: document.getElementById('site-card'),
  siteAvatar: document.getElementById('site-avatar'),
  siteHost: document.getElementById('site-host'),
  siteTitle: document.getElementById('site-title'),
  siteState: document.getElementById('site-state'),
  refreshBtn: document.getElementById('refresh-site'),
  tabExport: document.getElementById('tab-export'),
  tabImport: document.getElementById('tab-import'),
  viewExport: document.getElementById('view-export'),
  viewImport: document.getElementById('view-import'),
  probeSummary: document.getElementById('probe-summary'),
  exportBtn: document.getElementById('export-btn'),
  exportResult: document.getElementById('export-result'),
  exportInputs: new Map(
    [...document.querySelectorAll('[data-export-section]')].map((input) => [
      input.dataset.exportSection,
      input,
    ]),
  ),
  countEls: {
    localStorage: document.getElementById('count-localStorage'),
    sessionStorage: document.getElementById('count-sessionStorage'),
    indexedDB: document.getElementById('count-indexedDB'),
    cookies: document.getElementById('count-cookies'),
  },
  dropZone: document.getElementById('drop-zone'),
  importFile: document.getElementById('import-file'),
  fileError: document.getElementById('file-error'),
  preview: document.getElementById('preview'),
  previewFile: document.getElementById('preview-file'),
  previewMeta: document.getElementById('preview-meta'),
  previewWarnings: document.getElementById('preview-warnings'),
  importSections: document.getElementById('import-sections'),
  modeInputs: [...document.querySelectorAll('input[name="import-mode"]')],
  backupInput: document.getElementById('import-backup'),
  reloadInput: document.getElementById('import-reload'),
  crossOrigin: document.getElementById('cross-origin'),
  crossOriginText: document.getElementById('cross-origin-text'),
  crossAck: document.getElementById('cross-origin-ack'),
  clearFile: document.getElementById('clear-file'),
  restoreBtn: document.getElementById('restore-btn'),
  report: document.getElementById('import-report'),
  reportBody: document.getElementById('report-body'),
  retryBtn: document.getElementById('retry-btn'),
  reloadTabBtn: document.getElementById('reload-tab-btn'),
  reportClose: document.getElementById('report-close'),
  status: document.getElementById('status'),
  dialog: document.getElementById('confirm-dialog'),
  dialogTitle: document.getElementById('confirm-title'),
  dialogBody: document.getElementById('confirm-body'),
  dialogConfirm: document.getElementById('confirm-restore'),
  dialogCancel: document.getElementById('confirm-cancel'),
  version: document.getElementById('version'),
};

const state = {
  target: null,
  targetWindowId: null,
  probe: null,
  cookieCount: null,
  dbCountOverride: null,
  preview: null,
  report: null,
  lastImport: null,
  lastExport: null,
  busy: false,
  probing: false,
  pageLoading: false,
  pendingRefresh: false,
  probeSeq: 0,
  prefTimer: null,
  crossOrigin: false,
  view: 'export',
  prefs: structuredClone(DEFAULT_PREFS),
  progressCleanup: null,
  reportRun: 0,
  siteError: false,
};

// ---------------------------------------------------------------------------
// Small DOM and formatting helpers
// ---------------------------------------------------------------------------

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function metaItem(label, value) {
  const wrapper = el('div');
  const dt = el('dt', '', label);
  const dd = el('dd', '', value);
  wrapper.append(dt, dd);
  return wrapper;
}

function formatDateTime(iso) {
  if (!iso) return '未知';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '未知';
  try {
    return new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(date);
  } catch {
    return date.toLocaleString();
  }
}

function countLabel(value, unit) {
  return Number.isFinite(value) ? `${value} ${unit}` : '—';
}

function warningText(warning) {
  if (typeof warning === 'string') return warning;
  if (!warning || typeof warning !== 'object') return String(warning);
  const parts = [];
  if (warning.section) parts.push(warning.section);
  if (warning.database) parts.push(warning.database);
  if (warning.store) parts.push(warning.store);
  if (warning.key !== undefined && warning.key !== '') parts.push(`键 ${warning.key}`);
  const reason = warning.reason || warning.error || '';
  return `${parts.length ? `${parts.join(' / ')}：` : ''}${reason || '未知问题'}`;
}

function describeCounts(counts = {}) {
  const parts = [];
  if (counts.localStorage !== undefined) parts.push(`LocalStorage ${counts.localStorage} 项`);
  if (counts.sessionStorage !== undefined) parts.push(`SessionStorage ${counts.sessionStorage} 项`);
  if (counts.indexedDB) {
    parts.push(
      `IndexedDB ${counts.indexedDB.databases} 库 / ${counts.indexedDB.records} 条`,
    );
  }
  if (counts.cookies !== undefined) parts.push(`Cookie ${counts.cookies} 个`);
  return parts.join(' · ') || '—';
}

function buildWarningDetails(warnings, title = '警告', limit = 20) {
  const details = el('details');
  details.append(el('summary', '', `${title}（${warnings.length}）`));
  const list = el('ul');
  for (const warning of warnings.slice(0, limit)) list.append(el('li', '', warning));
  details.append(list);
  if (warnings.length > limit) {
    details.append(el('p', 'muted', `还有 ${warnings.length - limit} 条未显示。`));
  }
  return details;
}

function nextFrame() {
  // requestAnimationFrame is paused in background tabs (and in the E2E panel
  // tab), so pair it with a timeout instead of waiting on it forever.
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    requestAnimationFrame(() => setTimeout(finish, 0));
    setTimeout(finish, 60);
  });
}

// ---------------------------------------------------------------------------
// Status / busy / views
// ---------------------------------------------------------------------------

function setState(name) {
  document.body.dataset.state = name;
}

function setStatus(message, tone = 'info') {
  if (!message) {
    dom.status.hidden = true;
    dom.status.textContent = '';
    dom.status.dataset.tone = '';
    return;
  }
  dom.status.hidden = false;
  dom.status.textContent = message;
  dom.status.dataset.tone = tone;
}

function setBusy(value) {
  state.busy = value;
  document.body.dataset.busy = String(value);
  updateButtons();
  if (!value && state.pendingRefresh) {
    state.pendingRefresh = false;
    setTimeout(() => refreshSite('queued'), 200);
  }
}

function updateButtons() {
  const hasTarget = Boolean(state.target && state.probe);
  const locked = state.busy || state.probing || state.pageLoading;
  const exportSelected = Object.values(exportSelection()).some(Boolean);
  dom.exportBtn.disabled = locked || !hasTarget || !exportSelected;
  dom.refreshBtn.disabled = state.busy || state.pageLoading;
  dom.importFile.disabled = locked;

  const importSelected = checkedImportSections().length > 0;
  const crossOk = !state.crossOrigin || dom.crossAck.checked;
  dom.restoreBtn.disabled =
    locked || !hasTarget || !state.preview || !importSelected || !crossOk;
}

function switchView(view) {
  const showExport = view === 'export';
  state.view = view;
  dom.tabExport.classList.toggle('is-active', showExport);
  dom.tabImport.classList.toggle('is-active', !showExport);
  dom.tabExport.setAttribute('aria-pressed', String(showExport));
  dom.tabImport.setAttribute('aria-pressed', String(!showExport));
  dom.viewExport.hidden = !showExport;
  dom.viewImport.hidden = showExport;
}

// ---------------------------------------------------------------------------
// Preferences
// ---------------------------------------------------------------------------

async function loadPrefs() {
  try {
    const stored = await chrome.storage.local.get('prefs');
    const prefs = stored?.prefs;
    if (prefs && typeof prefs === 'object') {
      state.prefs = {
        export: { ...DEFAULT_PREFS.export, ...(prefs.export || {}) },
        import: { ...DEFAULT_PREFS.import, ...(prefs.import || {}) },
      };
    }
  } catch {
    /* preferences are optional */
  }
}

function savePrefs() {
  clearTimeout(state.prefTimer);
  state.prefTimer = setTimeout(() => {
    chrome.storage.local.set({ prefs: state.prefs }).catch(() => {});
  }, 150);
}

function applyPrefsToUi() {
  for (const [key, input] of dom.exportInputs) {
    input.checked = state.prefs.export[key] !== false;
  }
  dom.backupInput.checked = state.prefs.import.backup !== false;
  dom.reloadInput.checked = state.prefs.import.reload !== false;
  const mode = state.prefs.import.mode === 'merge' ? 'merge' : 'replace';
  for (const input of dom.modeInputs) input.checked = input.value === mode;
}

// ---------------------------------------------------------------------------
// Target tab and probing
// ---------------------------------------------------------------------------

async function resolveTarget() {
  const override = new URLSearchParams(location.search).get('tabId');
  if (override !== null) {
    const tabId = Number(override);
    if (!Number.isInteger(tabId) || tabId <= 0) {
      throw new SnapshotError('测试参数 tabId 无效。', { code: 'bad-target' });
    }
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      throw new SnapshotError('测试目标标签页不存在。', { code: 'bad-target' });
    }
    return { tabId: tab.id, windowId: tab.windowId, pinned: true };
  }

  let tab;
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = tabs[0];
  } catch {
    tab = undefined;
  }

  if (!tab) {
    let windowId;
    try {
      windowId = (await chrome.windows.getCurrent()).id;
    } catch {
      windowId = undefined;
    }
    if (windowId !== undefined) {
      const tabs = await chrome.tabs.query({ active: true, windowId });
      tab = tabs[0];
    }
  }

  if (!tab) {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    tab = tabs[0];
  }

  if (!tab) return null;
  return { tabId: tab.id, windowId: tab.windowId, pinned: false };
}

function setSitePending() {
  dom.siteAvatar.textContent = '…';
  dom.siteHost.textContent = '正在检测…';
  dom.siteHost.title = '';
  dom.siteTitle.textContent = '';
  dom.siteTitle.title = '';
  setSiteState('检测中', 'neutral');
  dom.probeSummary.textContent = '正在读取页面数据…';
  for (const element of Object.values(dom.countEls)) element.textContent = '—';
}

function setSiteState(text, tone) {
  dom.siteState.textContent = text;
  dom.siteState.dataset.tone = tone;
}

function renderNoTarget() {
  dom.siteAvatar.textContent = '—';
  dom.siteHost.textContent = '未找到可操作的标签页';
  dom.siteHost.title = '';
  dom.siteTitle.textContent = '打开一个网页后再试';
  dom.siteTitle.title = '';
  setSiteState('无目标', 'warn');
  dom.probeSummary.textContent = '打开一个普通网页后会自动检测。';
  for (const element of Object.values(dom.countEls)) element.textContent = '—';
}

function renderSiteError(message) {
  dom.siteAvatar.textContent = '!';
  dom.siteHost.textContent = '无法访问当前页面';
  dom.siteHost.title = '';
  dom.siteTitle.textContent = message;
  dom.siteTitle.title = message;
  setSiteState('受限', 'error');
  dom.probeSummary.textContent = '切换到一个普通网页后会自动检测。';
  for (const element of Object.values(dom.countEls)) element.textContent = '—';
}

function renderSite(probe) {
  const source = probe.source || {};
  const host = source.host || '';
  const counts = probe.counts || {};
  const listedDatabases = Array.isArray(counts.databases) ? counts.databases : null;
  const databaseCount = Number.isFinite(state.dbCountOverride)
    ? state.dbCountOverride
    : listedDatabases
      ? listedDatabases.length
      : null;

  dom.siteAvatar.textContent = hostInitial(host);
  dom.siteHost.textContent = displayHost(host);
  dom.siteHost.title = source.url || host;
  dom.siteTitle.textContent = source.title || source.url || '';
  dom.siteTitle.title = source.title || '';
  setSiteState('可读取', 'ok');

  dom.countEls.localStorage.textContent = counts.localStorageError
    ? '不可用'
    : countLabel(counts.localStorage, '项');
  dom.countEls.sessionStorage.textContent = counts.sessionStorageError
    ? '不可用'
    : countLabel(counts.sessionStorage, '项');
  dom.countEls.indexedDB.textContent = counts.indexedDBError
    ? '不可用'
    : databaseCount !== null
      ? `${databaseCount} 库`
      : '—';
  dom.countEls.cookies.textContent =
    state.cookieCount === null ? '—' : `${state.cookieCount} 个`;

  const parts = [
    `LocalStorage ${counts.localStorageError ? '不可用' : countLabel(counts.localStorage, '项')}`,
    `SessionStorage ${counts.sessionStorageError ? '不可用' : countLabel(counts.sessionStorage, '项')}`,
    `IndexedDB ${
      counts.indexedDBError ? '不可用' : databaseCount !== null ? `${databaseCount} 个数据库` : '—'
    }`,
    `Cookie ${state.cookieCount === null ? '—' : `${state.cookieCount} 个`}`,
  ];
  dom.probeSummary.textContent = parts.join(' · ');
}

async function refreshSite(reason = 'manual') {
  if (dom.dialog.open) {
    state.pendingRefresh = true;
    return;
  }
  if (state.busy) {
    state.pendingRefresh = true;
    return;
  }

  const sequence = ++state.probeSeq;
  state.probing = true;
  setState('loading');
  setSitePending();
  updateButtons();

  try {
    const target = await resolveTarget();
    if (sequence !== state.probeSeq) return;

    if (!target) {
      state.target = null;
      state.targetWindowId = null;
      state.probe = null;
      state.cookieCount = null;
      renderNoTarget();
      setState('no-target');
      updateButtons();
      return;
    }

    const previousTabId = state.target?.tabId;
    if (previousTabId !== undefined && previousTabId !== target.tabId) {
      dom.exportResult.hidden = true;
      state.lastExport = null;
    }
    state.target = target;
    state.targetWindowId = target.windowId;

    const [probe, allCookies] = await Promise.all([
      probeTab(target.tabId),
      chrome.cookies.getAll({}).catch(() => null),
    ]);
    if (sequence !== state.probeSeq) return;

    state.probe = probe;
    state.cookieCount = Array.isArray(allCookies)
      ? filterCookiesForHost(allCookies, probe.source?.host).length
      : null;
    state.dbCountOverride = null;
    state.pageLoading = false;
    if (state.siteError) {
      state.siteError = false;
      setStatus('');
    }
    renderSite(probe);
    setState('ready');
    if (state.preview && !state.preview.targetHost) {
      state.preview.targetHost = probe.source?.host || '';
      updateCrossOrigin();
      renderPreviewWarnings();
    }
    updateButtons();

    if (state.preview) {
      const currentHost = normalizeHost(probe.source?.host);
      const previewTargetHost = normalizeHost(state.preview.targetHost);
      if (
        previousTabId !== target.tabId ||
        (previewTargetHost && currentHost && previewTargetHost !== currentHost)
      ) {
        clearPreview({ silent: true });
        setStatus('目标页面已变化，请重新选择快照文件。', 'info');
      }
    }
  } catch (error) {
    if (sequence !== state.probeSeq) return;
    const snapshotError = toSnapshotError(error, '无法检测当前页面。');
    const unsupported = ['unsupported-page', 'file-access'].includes(snapshotError.code);
    state.probe = null;
    state.cookieCount = null;
    state.pendingRefresh = false;
    renderSiteError(snapshotError.message);
    setState(unsupported ? 'unsupported' : 'error');
    updateButtons();
    if (['init', 'manual', 'tab'].includes(reason)) {
      state.siteError = true;
      setStatus(snapshotError.message, unsupported ? 'warn' : 'error');
    }
  } finally {
    if (sequence === state.probeSeq) {
      state.probing = false;
      updateButtons();
    }
  }
}

function bindTargetEvents() {
  chrome.tabs.onActivated.addListener(({ windowId }) => {
    if (state.target?.pinned) return;
    if (state.target && state.targetWindowId !== undefined && windowId !== state.targetWindowId) {
      return;
    }
    if (state.busy) {
      state.pendingRefresh = true;
      return;
    }
    state.pageLoading = false;
    refreshSite('tab');
  });

  chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
    if (state.target?.pinned) return;
    if (!state.target || tabId !== state.target.tabId) return;
    if (changeInfo.status === 'loading') {
      state.pageLoading = true;
      setSiteState('加载中', 'neutral');
      updateButtons();
      return;
    }
    if (changeInfo.status === 'complete') {
      state.pageLoading = false;
      if (state.busy) state.pendingRefresh = true;
      else refreshSite('tab');
    }
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    if (state.target && tabId === state.target.tabId) {
      state.target = null;
      state.probe = null;
      state.cookieCount = null;
      state.pageLoading = false;
      renderNoTarget();
      setState('no-target');
      updateButtons();
      setStatus('目标标签页已关闭。', 'info');
      setTimeout(() => refreshSite('tab'), 200);
    }
  });
}

// ---------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------

function exportSelection() {
  return Object.fromEntries(
    ALL_SECTIONS.map((key) => [key, Boolean(dom.exportInputs.get(key)?.checked)]),
  );
}

async function handleExport() {
  if (state.busy || state.probing || state.pageLoading) return;
  if (!state.target || !state.probe) {
    setStatus('当前页面不可操作，请切换到普通网页。', 'warn');
    return;
  }

  const selection = exportSelection();
  if (!Object.values(selection).some(Boolean)) {
    setStatus('请至少选择一个要导出的区块。', 'warn');
    return;
  }

  setBusy(true);
  setStatus('正在读取页面数据…', 'busy');
  dom.exportResult.hidden = true;

  try {
    let cookies = [];
    if (selection.cookies) {
      const allCookies = await chrome.cookies.getAll({});
      cookies = sortCookies(filterCookiesForHost(allCookies, state.probe.source?.host)).map(
        toExportCookie,
      );
    }

    const result = await collectSnapshot(state.target.tabId, {
      sections: selection,
      cookies,
      appVersion: chrome.runtime.getManifest().version,
    });

    const filename = buildSnapshotFilename(result.source?.host || state.probe.source?.host || '');
    const saved = await saveTextFile(filename, result.text);
    state.lastExport = { text: result.text, filename: saved.filename };

    // Update the visible counts immediately; the probe would otherwise keep
    // showing the values from before the export.
    if (state.probe) {
      const counts = state.probe.counts || (state.probe.counts = {});
      if (Number.isFinite(result.counts?.localStorage)) {
        counts.localStorage = result.counts.localStorage;
        delete counts.localStorageError;
      }
      if (Number.isFinite(result.counts?.sessionStorage)) {
        counts.sessionStorage = result.counts.sessionStorage;
        delete counts.sessionStorageError;
      }
      if (Number.isFinite(result.counts?.indexedDB?.databases)) {
        state.dbCountOverride = result.counts.indexedDB.databases;
        delete counts.indexedDBError;
      }
      if (Number.isFinite(result.counts?.cookies)) state.cookieCount = result.counts.cookies;
      renderSite(state.probe);
    }

    renderExportResult(result, saved);
    setStatus(`快照已导出（${formatBytes(new Blob([result.text]).size)}）。`, 'success');
  } catch (error) {
    const snapshotError = toSnapshotError(error, '导出失败，请重试。');
    setStatus(snapshotError.message, 'error');
  } finally {
    setBusy(false);
  }
}

function renderExportResult(result, saved) {
  dom.exportResult.hidden = false;
  dom.exportResult.replaceChildren();

  const card = el('div', 'result-card');
  card.append(el('span', 'result-icon', '✓'));
  const info = el('div', 'result-info');
  info.append(
    el('p', 'result-title', '快照已导出'),
    el(
      'p',
      'result-sub',
      `${saved.filename} · ${formatBytes(new Blob([result.text]).size)}`,
    ),
  );
  card.append(info);
  dom.exportResult.append(card);

  dom.exportResult.append(el('p', 'result-summary', describeCounts(result.counts)));

  if (result.warnings?.length) {
    dom.exportResult.append(buildWarningDetails(result.warnings, '导出警告', 20));
  }

  const actions = el('div', 'actions');
  const again = el('button', 'button button-secondary', '重新下载');
  again.type = 'button';
  again.addEventListener('click', async () => {
    if (!state.lastExport) return;
    again.disabled = true;
    try {
      await saveTextFile(state.lastExport.filename, state.lastExport.text);
      setStatus('已重新开始下载。', 'success');
    } catch (error) {
      setStatus(errorMessage(error), 'error');
    } finally {
      again.disabled = false;
    }
  });
  actions.append(again);
  dom.exportResult.append(actions);
}

// ---------------------------------------------------------------------------
// Import: file and preview
// ---------------------------------------------------------------------------

function showFileError(message) {
  dom.fileError.hidden = false;
  dom.fileError.textContent = message;
}

function clearPreview({ silent = false } = {}) {
  state.preview = null;
  state.report = null;
  state.lastImport = null;
  state.crossOrigin = false;
  dom.preview.hidden = true;
  dom.report.hidden = true;
  dom.fileError.hidden = true;
  dom.fileError.textContent = '';
  dom.importFile.value = '';
  dom.previewMeta.replaceChildren();
  dom.previewWarnings.hidden = true;
  dom.previewWarnings.replaceChildren();
  dom.importSections.replaceChildren();
  dom.crossOrigin.hidden = true;
  dom.crossAck.checked = false;
  dom.retryBtn.hidden = true;
  dom.reloadTabBtn.hidden = true;
  if (state.probe) setState('ready');
  updateButtons();
  if (!silent) setStatus('已移除快照文件。', 'info');
}

async function handleFile(file) {
  if (state.busy || state.probing || !file) return;

  if (!/\.json$/i.test(file.name) && file.type !== 'application/json') {
    showFileError('请选择本扩展导出的 .json 快照文件。');
    return;
  }
  if (file.size > MAX_IMPORT_BYTES) {
    showFileError(`文件过大（${formatBytes(file.size)}），无法导入。`);
    return;
  }

  clearPreview({ silent: true });
  setBusy(true);
  setStatus(`正在解析 ${file.name}…`, 'busy');

  try {
    await nextFrame();
    const text = await file.text();
    const parsed = parseSnapshotText(text);
    if (!parsed.ok) {
      showFileError(parsed.errors.join(' '));
      setStatus('快照文件无法读取。', 'error');
      return;
    }

    state.preview = {
      fileName: file.name,
      fileSize: file.size,
      text,
      parsed,
      targetHost: state.probe?.source?.host || '',
    };
    renderPreview();
    setStatus('快照已读取，请选择恢复选项。', 'success');
  } catch (error) {
    showFileError(errorMessage(error));
    setStatus('读取文件失败。', 'error');
  } finally {
    setBusy(false);
    dom.importFile.value = '';
  }
}

function renderPreview() {
  if (!state.preview) return;
  const { parsed, fileName, fileSize } = state.preview;
  const summary = parsed.summary;

  dom.preview.hidden = false;
  dom.previewFile.textContent = `${fileName} · ${formatBytes(fileSize)}`;
  dom.previewMeta.replaceChildren(
    metaItem('来源站点', summary.sourceHost || '未知'),
    metaItem('创建时间', formatDateTime(summary.createdAt)),
    metaItem('快照版本', `v${parsed.snapshot.formatVersion}`),
    metaItem('可恢复区块', summary.presentSections.length ? String(summary.presentSections.length) : '无'),
  );

  dom.importSections.replaceChildren();
  for (const key of summary.presentSections) {
    const section = summary.sections[key];
    const label = el('label', 'option');
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = true;
    input.dataset.importSection = key;

    const text = el('span', 'option-text');
    text.append(
      el('span', 'option-title', SECTION_LABELS[key] || key),
      el('span', 'option-hint', sectionHint(key, section)),
    );

    label.append(input, text, el('span', 'option-count', sectionCount(key, section)));
    dom.importSections.append(label);
  }

  updateCrossOrigin();
  renderPreviewWarnings();
  updateButtons();
  dom.preview.focus({ preventScroll: false });
  dom.preview.scrollIntoView({ block: 'nearest' });
}

function sectionHint(key, section) {
  switch (key) {
    case 'localStorage':
      return '网站本地键值数据';
    case 'sessionStorage':
      return '当前标签页的会话数据';
    case 'indexedDB':
      return `${section.databases} 个数据库 · ${section.stores} 个对象存储`;
    case 'cookies':
      return '包含 HttpOnly 与域名 Cookie';
    default:
      return '';
  }
}

function sectionCount(key, section) {
  if (key === 'indexedDB') return `${section.databases} 库 · ${section.records} 条`;
  if (key === 'cookies') return `${section.count} 个`;
  return `${section.count} 项`;
}

function checkedImportSections() {
  return [...document.querySelectorAll('[data-import-section]')]
    .filter((input) => input.checked)
    .map((input) => input.dataset.importSection);
}

function currentMode() {
  const checked = dom.modeInputs.find((input) => input.checked);
  return checked?.value === 'merge' ? 'merge' : 'replace';
}

function updateCrossOrigin() {
  if (!state.preview) return;
  const source = state.preview.parsed.summary.sourceHost || '';
  const target = state.probe?.source?.host || '';
  state.crossOrigin = Boolean(source && target && normalizeHost(source) !== normalizeHost(target));
  dom.crossOrigin.hidden = !state.crossOrigin;
  dom.crossAck.checked = false;
  if (state.crossOrigin) {
    dom.crossOriginText.textContent =
      `快照来自 ${displayHost(source)}，当前站点是 ${displayHost(target)}。` +
      'LocalStorage 与 IndexedDB 会写入当前站点；域名不匹配的 Cookie 会被跳过。';
  }
}

function renderPreviewWarnings() {
  if (!state.preview) {
    dom.previewWarnings.hidden = true;
    dom.previewWarnings.replaceChildren();
    return;
  }

  const { parsed, fileSize } = state.preview;
  const warnings = [];

  for (const warning of parsed.warnings) {
    if (warning && !warnings.includes(warning)) warnings.push(warning);
  }
  if (Array.isArray(parsed.snapshot.meta?.warnings)) {
    for (const item of parsed.snapshot.meta.warnings.slice(0, 20)) {
      const text = warningText(item);
      if (text && !warnings.includes(text)) warnings.push(text);
    }
  }
  if (fileSize > WARN_IMPORT_BYTES) {
    warnings.push(`文件较大（${formatBytes(fileSize)}），恢复可能需要较长时间。`);
  }
  if (parsed.summary.unsupportedCount > 0) {
    warnings.push(
      `快照中有 ${parsed.summary.unsupportedCount} 个无法恢复的值，导入时会跳过对应记录。`,
    );
  }
  if (currentMode() === 'replace') {
    for (const key of checkedImportSections()) {
      const message = emptySectionWarning(key, parsed.summary);
      if (message && !warnings.includes(message)) warnings.push(message);
    }
  }

  if (warnings.length === 0) {
    dom.previewWarnings.hidden = true;
    dom.previewWarnings.replaceChildren();
    return;
  }

  dom.previewWarnings.hidden = false;
  dom.previewWarnings.replaceChildren();
  dom.previewWarnings.append(el('p', 'warnings-title', '导入前请注意'));
  const list = el('ul');
  const shown = warnings.slice(0, 20);
  for (const warning of shown) list.append(el('li', '', warning));
  if (warnings.length > shown.length) {
    list.append(el('li', '', `还有 ${warnings.length - shown.length} 条警告未显示。`));
  }
  dom.previewWarnings.append(list);
}

// ---------------------------------------------------------------------------
// Import: restore
// ---------------------------------------------------------------------------

function askConfirm({ title, lines, confirmLabel }) {
  if (dom.dialog.open) return Promise.resolve(false);
  dom.dialogTitle.textContent = title;
  dom.dialogBody.replaceChildren(...lines.map((line) => el('p', '', line)));
  dom.dialogConfirm.textContent = confirmLabel;
  dom.dialog.returnValue = '';

  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      dom.dialogConfirm.removeEventListener('click', onConfirm);
      dom.dialogCancel.removeEventListener('click', onCancel);
      dom.dialog.removeEventListener('close', onClose);
      dom.dialog.removeEventListener('cancel', onCancelEvent);
    };
    const finish = (confirmed) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (dom.dialog.open) dom.dialog.close(confirmed ? 'confirm' : 'cancel');
      resolve(confirmed);
    };
    const onConfirm = () => finish(true);
    const onCancel = () => finish(false);
    const onClose = () => finish(dom.dialog.returnValue === 'confirm');
    const onCancelEvent = () => finish(false);

    dom.dialogConfirm.addEventListener('click', onConfirm);
    dom.dialogCancel.addEventListener('click', onCancel);
    dom.dialog.addEventListener('close', onClose);
    dom.dialog.addEventListener('cancel', onCancelEvent);
    dom.dialog.showModal();
  });
}

async function createBackup(tabId, host) {
  const allCookies = await chrome.cookies.getAll({});
  const cookies = sortCookies(filterCookiesForHost(allCookies, host)).map(toExportCookie);
  const result = await collectSnapshot(tabId, {
    sections: Object.fromEntries(ALL_SECTIONS.map((key) => [key, true])),
    cookies,
    appVersion: chrome.runtime.getManifest().version,
  });
  const filename = buildBackupFilename(result.source?.host || host);
  const saved = await saveTextFile(filename, result.text);
  return { filename: saved.filename, size: new Blob([result.text]).size };
}

async function restoreCookies(preview, mode, host) {
  const snapshotCookies = preview.parsed.snapshot?.data?.cookies || [];
  const existing = await chrome.cookies.getAll({});
  const plan = planCookieChanges({
    existing,
    snapshot: snapshotCookies,
    mode,
    targetHost: host,
  });
  return applyCookiePlan(plan);
}

async function handleRestore() {
  if (state.busy || state.probing || state.pageLoading) return;
  if (!state.target || !state.probe || !state.preview) return;

  const preview = state.preview;
  const target = state.target;
  const sections = checkedImportSections();
  if (sections.length === 0) {
    setStatus('请至少选择一个要恢复的区块。', 'warn');
    return;
  }
  if (state.crossOrigin && !dom.crossAck.checked) {
    setStatus('请先确认跨站点导入。', 'warn');
    return;
  }

  const mode = currentMode();
  const backup = dom.backupInput.checked;
  const reload = dom.reloadInput.checked;
  const summary = preview.parsed.summary;

  const lines = [
    `目标站点：${displayHost(state.probe.source?.host)}`,
    `快照来源：${summary.sourceHost ? displayHost(summary.sourceHost) : '未知'}`,
    `恢复区块：${sections.map((key) => SECTION_LABELS[key] || key).join('、')}`,
    `恢复方式：${mode === 'replace' ? '覆盖（删除所选区块中快照之外的数据）' : '合并（保留其他数据）'}`,
  ];
  if (backup) lines.push('恢复前会先下载当前数据备份。');
  else lines.push('未启用恢复前备份，此操作不可撤销。');
  if (reload) lines.push('恢复完成后会自动刷新页面。');

  dom.restoreBtn.disabled = true;
  let confirmed = false;
  try {
    confirmed = await askConfirm({
      title: mode === 'replace' ? '确认覆盖恢复？' : '确认合并恢复？',
      lines,
      confirmLabel: mode === 'replace' ? '覆盖并恢复' : '合并并恢复',
    });
  } catch (error) {
    updateButtons();
    throw error;
  }
  if (!confirmed) {
    updateButtons();
    return;
  }

  const storageSections = sections.filter((key) => key !== 'cookies');
  state.lastImport = {
    tabId: target.tabId,
    text: preview.text,
    options: { mode, sections: storageSections },
  };

  setBusy(true);
  try {
    let backupInfo = null;
    let cookieReport = null;
    let storageReport = null;

    if (backup) {
      setStatus('正在创建恢复前备份…', 'busy');
      backupInfo = await createBackup(target.tabId, state.probe.source?.host || '');
    }

    if (sections.includes('cookies')) {
      setStatus('正在恢复 Cookie…', 'busy');
      cookieReport = await restoreCookies(preview, mode, state.probe.source?.host || '');
    }

    if (storageSections.length > 0) {
      setStatus('正在写入页面存储与 IndexedDB…', 'busy');
      storageReport = await applySnapshotToTab(target.tabId, preview.text, {
        mode,
        sections: storageSections,
      });
    }

    const report = {
      mode,
      backup: backupInfo,
      cookies: cookieReport,
      storage: storageReport,
      targetHost: state.probe.source?.host || '',
      at: new Date().toISOString(),
      reloaded: false,
    };
    report.changes = reportHasChanges(report);

    if (reload && report.changes) {
      setStatus('正在刷新页面…', 'busy');
      try {
        await chrome.tabs.reload(target.tabId);
        report.reloaded = true;
      } catch {
        report.reloaded = false;
      }
    }

    state.report = report;
    renderReport(report);
    setState('done');

    if (reportHasBlocked(report)) {
      setStatus('部分数据库被页面占用，未能完成结构升级。可刷新页面后重试。', 'warn');
    } else if (report.changes) {
      setStatus(report.reloaded ? '恢复完成，页面已刷新。' : '恢复完成。', 'success');
    } else {
      setStatus('没有写入任何数据，请检查快照与所选区块。', 'warn');
    }

    if (!report.reloaded) refreshSite('after-import');
  } catch (error) {
    const snapshotError = toSnapshotError(error, '恢复失败，请重试。');
    setStatus(snapshotError.message, 'error');
    renderReportError(snapshotError);
  } finally {
    setBusy(false);
  }
}

function reportHasBlocked(report) {
  const databases = report?.storage?.indexedDB?.databases || [];
  return databases.some((database) => database.status === 'blocked');
}

function reportHasChanges(report) {
  const storage = report?.storage;
  if (storage) {
    for (const key of ['localStorage', 'sessionStorage']) {
      const section = storage[key];
      if (section && section.status !== 'skipped' && (section.applied > 0 || section.cleared)) {
        return true;
      }
    }
    const indexedDB = storage.indexedDB;
    if (indexedDB?.databases?.some((database) => database.status === 'ok' || database.status === 'partial')) {
      return true;
    }
  }
  const cookies = report?.cookies;
  if (cookies && (cookies.set > 0 || cookies.removed > 0)) return true;
  return false;
}

function computeReportStatus(report) {
  const statuses = [];
  if (report.cookies) statuses.push(report.cookies.failedCount > 0 ? 'partial' : 'ok');
  if (report.storage) {
    for (const key of ['localStorage', 'sessionStorage']) {
      const section = report.storage[key];
      if (section && section.status !== 'skipped') statuses.push(section.status);
    }
    for (const database of report.storage.indexedDB?.databases || []) statuses.push(database.status);
  }
  if (statuses.includes('blocked')) return 'blocked';
  if (statuses.includes('error')) return 'error';
  if (statuses.includes('partial')) return 'partial';
  if (statuses.length === 0) return 'skipped';
  return 'ok';
}

function reportHeadline(status) {
  switch (status) {
    case 'blocked':
      return '部分数据库被页面占用';
    case 'error':
      return '部分数据恢复失败';
    case 'partial':
      return '恢复完成，但有部分问题';
    case 'skipped':
      return '没有可恢复的数据';
    default:
      return '恢复完成';
  }
}

function reportItem(label, detail, status) {
  const item = el('div', 'report-item');
  const dot = el('span', `report-dot ${status === 'blocked' ? 'partial' : status || 'ok'}`);
  const body = el('div', 'report-item-text');
  body.append(el('p', 'report-item-label', label), el('p', 'report-item-detail', detail));
  item.append(dot, body);
  return item;
}

function storageDetail(section) {
  if (section.status === 'skipped') return section.reason || '未写入';
  if (section.status === 'error') return section.error || '写入失败';
  const parts = [];
  if (section.cleared) parts.push('已清空旧数据');
  parts.push(`写入 ${section.applied ?? 0} 项`);
  if (section.failed) parts.push(`失败 ${section.failed} 项`);
  if (section.skipped) parts.push(`跳过 ${section.skipped} 项`);
  return parts.join(' · ');
}

function indexedDbDetail(database) {
  if (database.status === 'blocked') return database.error || '被页面占用，无法升级结构';
  if (database.status === 'error') return database.error || '写入失败';
  const parts = [`写入 ${database.records ?? 0} 条`];
  if (database.created) parts.push(`新建数据库 v${database.version}`);
  else if (database.upgraded) parts.push(`结构升级到 v${database.version}`);
  if (database.extraStores?.length) parts.push(`保留 ${database.extraStores.length} 个额外存储`);
  if (database.requestedVersion && database.requestedVersion > database.version) {
    parts.push(`快照版本 v${database.requestedVersion}`);
  }
  return parts.join(' · ');
}

function collectReportWarnings(report) {
  const warnings = [];
  const push = (item) => {
    const text = warningText(item);
    if (text && !warnings.includes(text)) warnings.push(text);
  };

  for (const item of report.storage?.warnings || []) push(item);
  for (const item of report.storage?.indexedDB?.warnings || []) push(item);
  for (const database of report.storage?.indexedDB?.databases || []) {
    for (const item of database.warnings || []) push(item);
    for (const store of database.stores || []) {
      if (store.status === 'error' && store.error) {
        push(`${database.name} / ${store.name}：${store.error}`);
      }
      for (const item of store.warnings || []) push(item);
      for (const item of store.failures || []) push(item);
    }
  }
  for (const item of report.cookies?.skipped || []) {
    push(`Cookie ${item.name}：${item.reason}`);
  }
  for (const item of report.cookies?.failures || []) {
    push(`Cookie ${item.name} ${item.action === 'remove' ? '删除' : '写入'}失败：${item.reason}`);
  }
  return warnings.slice(0, 80);
}

function renderReport(report) {
  state.reportRun += 1;
  dom.report.dataset.run = String(state.reportRun);
  dom.report.hidden = false;
  dom.reportBody.replaceChildren();

  const status = computeReportStatus(report);
  const headline = el('div', 'report-headline');
  headline.append(
    el('span', `report-dot ${status === 'blocked' ? 'partial' : status === 'skipped' ? 'skipped' : status}`),
    el('p', 'report-title', reportHeadline(status)),
  );
  dom.reportBody.append(headline);

  const list = el('div', 'report-list');

  if (report.backup) {
    list.append(
      reportItem(
        '恢复前备份',
        `已下载 ${report.backup.filename}（${formatBytes(report.backup.size)}）`,
        'ok',
      ),
    );
  }

  if (report.cookies) {
    const parts = [`写入 ${report.cookies.set}`, `删除 ${report.cookies.removed}`];
    if (report.cookies.failedCount) parts.push(`失败 ${report.cookies.failedCount}`);
    if (report.cookies.skipped?.length) parts.push(`跳过 ${report.cookies.skipped.length}`);
    list.append(
      reportItem('Cookie', parts.join(' · '), report.cookies.failedCount ? 'partial' : 'ok'),
    );
  }

  if (report.storage) {
    for (const key of ['localStorage', 'sessionStorage']) {
      const section = report.storage[key];
      if (!section || section.status === 'skipped') continue;
      list.append(reportItem(SECTION_LABELS[key] || key, storageDetail(section), section.status));
    }

    const indexedDB = report.storage.indexedDB;
    for (const database of indexedDB?.databases || []) {
      list.append(
        reportItem(
          `IndexedDB · ${database.name}`,
          indexedDbDetail(database),
          database.status,
        ),
      );
    }
    if (indexedDB?.extraDatabases?.length) {
      list.append(
        reportItem(
          '保留的数据库',
          `${indexedDB.extraDatabases.length} 个快照中不存在的数据库：${indexedDB.extraDatabases.join('、')}`,
          'skipped',
        ),
      );
    }
  }

  dom.reportBody.append(list);

  if (!report.changes) {
    dom.reportBody.append(el('p', 'muted', '本次没有写入任何数据。'));
  }

  const warnings = collectReportWarnings(report);
  if (warnings.length) {
    dom.reportBody.append(buildWarningDetails(warnings, '问题与警告', 40));
  }

  if (reportHasBlocked(report)) {
    dom.reportBody.append(
      el(
        'p',
        'muted',
        '数据库结构升级被页面占用。可点“刷新页面后重试”，或关闭占用该数据库的标签页后重试。',
      ),
    );
  }

  dom.retryBtn.hidden = !reportHasBlocked(report);
  dom.reloadTabBtn.hidden = !(report.changes && !report.reloaded);
  dom.report.scrollIntoView({ block: 'nearest' });
  try {
    dom.report.focus({ preventScroll: true });
  } catch {
    /* focus may be refused while the dialog is closing */
  }
}

function renderReportError(error) {
  dom.report.hidden = false;
  dom.reportBody.replaceChildren();
  const headline = el('div', 'report-headline');
  headline.append(el('span', 'report-dot error'), el('p', 'report-title', '恢复未完成'));
  dom.reportBody.append(headline);
  dom.reportBody.append(el('p', 'report-item-detail', error.message));
  dom.reportBody.append(
    el('p', 'muted', '如果已写入部分数据，可使用恢复前备份文件重新导入，或刷新页面后重试。'),
  );
  dom.retryBtn.hidden = true;
  dom.reloadTabBtn.hidden = true;
  dom.report.scrollIntoView({ block: 'nearest' });
}

// ---------------------------------------------------------------------------
// Retry / manual reload
// ---------------------------------------------------------------------------

function waitForTabReady(tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => finish(new Error('等待页面加载超时。')), timeoutMs);
    const onUpdated = (updatedTabId, changeInfo) => {
      if (updatedTabId === tabId && changeInfo.status === 'complete') finish();
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      if (error) reject(error);
      else resolve();
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.get(tabId).then(
      (tab) => {
        if (tab.status === 'complete') finish();
      },
      (error) => finish(error),
    );
  });
}

async function handleRetry() {
  if (state.busy || !state.lastImport || !state.target) return;
  const { tabId, text, options } = state.lastImport;

  setBusy(true);
  setStatus('正在刷新页面…', 'busy');
  try {
    await chrome.tabs.reload(tabId);
    // tabs.reload resolves before the new document commits; give the browser a
    // moment so waitForTabReady cannot observe the old, still-complete tab.
    await new Promise((resolve) => setTimeout(resolve, 350));
    await waitForTabReady(tabId, 30000);
    setStatus('正在重试写入 IndexedDB…', 'busy');
    const storage = await applySnapshotToTab(tabId, text, options);
    if (state.report) {
      state.report.storage = storage;
      state.report.changes = reportHasChanges(state.report);
      state.report.reloaded = false;
      // The page was reloaded before the write to release database
      // connections; reload again afterwards so it reads the new data.
      if (dom.reloadInput.checked) {
        try {
          await chrome.tabs.reload(tabId);
          state.report.reloaded = true;
        } catch {
          state.report.reloaded = false;
        }
      }
      renderReport(state.report);
    }
    if (reportHasBlocked(state.report)) {
      setStatus('数据库仍被页面占用，请关闭其他使用该数据库的标签页后重试。', 'warn');
    } else {
      setStatus(
        state.report?.reloaded ? '重试完成，页面已刷新。' : '重试完成，请刷新页面查看数据。',
        'success',
      );
    }
  } catch (error) {
    setStatus(errorMessage(error), 'error');
  } finally {
    setBusy(false);
  }
}

async function handleReloadTab() {
  if (!state.target) return;
  try {
    await chrome.tabs.reload(state.target.tabId);
    setStatus('页面已刷新。', 'success');
  } catch (error) {
    setStatus(errorMessage(error), 'error');
  }
}

// ---------------------------------------------------------------------------
// Events and boot
// ---------------------------------------------------------------------------

function handleProgress(message, sender) {
  if (!state.busy || !state.target) return;
  if (sender?.tab?.id !== state.target.tabId) return;
  if (typeof message.detail === 'string' && message.detail) {
    setStatus(message.detail, 'busy');
  }
}

function bindEvents() {
  dom.refreshBtn.addEventListener('click', () => refreshSite('manual'));
  dom.tabExport.addEventListener('click', () => switchView('export'));
  dom.tabImport.addEventListener('click', () => switchView('import'));

  for (const [key, input] of dom.exportInputs) {
    input.addEventListener('change', () => {
      state.prefs.export[key] = input.checked;
      savePrefs();
      updateButtons();
    });
  }

  dom.exportBtn.addEventListener('click', () => {
    handleExport().catch((error) => setStatus(errorMessage(error), 'error'));
  });

  dom.importFile.addEventListener('change', () => {
    const file = dom.importFile.files?.[0];
    if (file) handleFile(file);
  });

  dom.dropZone.addEventListener('dragover', (event) => {
    event.preventDefault();
    dom.dropZone.classList.add('is-dragover');
  });
  dom.dropZone.addEventListener('dragleave', () => {
    dom.dropZone.classList.remove('is-dragover');
  });
  dom.dropZone.addEventListener('drop', (event) => {
    event.preventDefault();
    dom.dropZone.classList.remove('is-dragover');
    const file = event.dataTransfer?.files?.[0];
    if (file) handleFile(file);
  });

  window.addEventListener('dragover', (event) => event.preventDefault());
  window.addEventListener('drop', (event) => event.preventDefault());

  dom.clearFile.addEventListener('click', () => clearPreview());

  for (const input of dom.modeInputs) {
    input.addEventListener('change', () => {
      state.prefs.import.mode = currentMode();
      savePrefs();
      renderPreviewWarnings();
      updateButtons();
    });
  }

  dom.importSections.addEventListener('change', () => {
    renderPreviewWarnings();
    updateButtons();
  });

  dom.backupInput.addEventListener('change', () => {
    state.prefs.import.backup = dom.backupInput.checked;
    savePrefs();
  });

  dom.reloadInput.addEventListener('change', () => {
    state.prefs.import.reload = dom.reloadInput.checked;
    savePrefs();
  });

  dom.crossAck.addEventListener('change', updateButtons);

  dom.restoreBtn.addEventListener('click', () => {
    handleRestore().catch((error) => setStatus(errorMessage(error), 'error'));
  });

  dom.retryBtn.addEventListener('click', () => {
    handleRetry().catch((error) => setStatus(errorMessage(error), 'error'));
  });

  dom.reloadTabBtn.addEventListener('click', handleReloadTab);

  dom.reportClose.addEventListener('click', () => {
    dom.report.hidden = true;
    setStatus('已关闭恢复结果。', 'info');
  });

  bindTargetEvents();

  window.addEventListener(
    'pagehide',
    () => {
      state.progressCleanup?.();
    },
    { once: true },
  );
}

async function main() {
  dom.version.textContent = `v${chrome.runtime.getManifest().version}`;
  await loadPrefs();
  applyPrefsToUi();
  bindEvents();
  state.progressCleanup = onAgentProgress(handleProgress);
  await refreshSite('init');
  updateButtons();
}

main().catch((error) => {
  state.target = null;
  state.probe = null;
  setState('error');
  setStatus(errorMessage(error), 'error');
  updateButtons();
});
