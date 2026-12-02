export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return '—';
  if (value < 1024) return `${Math.round(value)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let scaled = value;
  let unit = -1;
  do {
    scaled /= 1024;
    unit += 1;
  } while (scaled >= 1024 && unit < units.length - 1);
  const digits = scaled >= 100 ? 0 : 1;
  return `${scaled.toFixed(digits)} ${units[unit]}`;
}

export function sanitizeHostSlug(host) {
  const slug = String(host ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9.-]+/g, '_')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 60);
  return slug || 'site';
}

function pad(value) {
  return String(value).padStart(2, '0');
}

export function timestampSlug(date = new Date()) {
  const value = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  return (
    `${value.getFullYear()}${pad(value.getMonth() + 1)}${pad(value.getDate())}` +
    `-${pad(value.getHours())}${pad(value.getMinutes())}${pad(value.getSeconds())}`
  );
}

export function buildSnapshotFilename(host, date = new Date()) {
  return `snapshooter-${sanitizeHostSlug(host)}-${timestampSlug(date)}.json`;
}

export function buildBackupFilename(host, date = new Date()) {
  return `pre-restore-${sanitizeHostSlug(host)}-${timestampSlug(date)}.json`;
}

function triggerAnchorDownload(url, filename) {
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.hidden = true;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

function waitForDownload(id, timeoutMs) {
  return new Promise((resolve, reject) => {
    let finished = false;
    const timer = setTimeout(() => finish(new Error('下载超时')), timeoutMs);
    const onChange = (delta) => {
      if (delta.id !== id) return;
      const state = delta.state?.current;
      if (state === 'complete') finish();
      else if (state === 'interrupted') finish(new Error('下载被浏览器中断'));
    };
    const finish = (error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      chrome.downloads.onChanged.removeListener(onChange);
      if (error) reject(error);
      else resolve();
    };
    chrome.downloads.onChanged.addListener(onChange);
    chrome.downloads
      .search({ id })
      .then((items) => {
        const item = Array.isArray(items) ? items[0] : null;
        if (item?.state === 'complete') finish();
        else if (item?.state === 'interrupted') finish(new Error('下载被浏览器中断'));
      })
      .catch(() => {});
  });
}

/**
 * Save a text file. The anchor path keeps the requested filename, which
 * DownloadOptions.filename does not guarantee for blob downloads; the
 * downloads API remains as a fallback when there is no document to click in.
 */
export async function saveTextFile(filename, text, mime = 'application/json') {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  let settled = false;
  try {
    // Chrome 158 can ignore DownloadOptions.filename for blob downloads and
    // save the file under the blob URL's UUID. The download attribute keeps
    // the requested Snapshooter name, so prefer it when a document exists.
    if (typeof document !== 'undefined') {
      triggerAnchorDownload(url, filename);
      settled = true;
      return { filename, method: 'anchor' };
    }

    if (typeof chrome !== 'undefined' && chrome.downloads?.download) {
      let downloadId;
      try {
        downloadId = await chrome.downloads.download({
          url,
          filename,
          saveAs: false,
          conflictAction: 'uniquify',
        });
      } catch {
        downloadId = undefined;
      }
      if (Number.isInteger(downloadId) && downloadId > 0) {
        await waitForDownload(downloadId, 120000);
        settled = true;
        return { filename, method: 'downloads', downloadId };
      }
    }

    throw new Error('当前环境无法保存文件。');
  } finally {
    // Revoking immediately can abort the download; keep it alive for a while.
    if (settled) setTimeout(() => URL.revokeObjectURL(url), 60000);
    else setTimeout(() => URL.revokeObjectURL(url), 300000);
  }
}
