import { hostFromUrl, normalizeHost } from './host.js';

export const SNAPSHOT_FORMAT = 'snapshooter';
export const LEGACY_SNAPSHOT_FORMATS = Object.freeze(['site-snapshot']);
export const SNAPSHOT_FORMAT_VERSION = 1;
export const MAX_IMPORT_BYTES = 300 * 1024 * 1024;
export const WARN_IMPORT_BYTES = 100 * 1024 * 1024;
export const MAX_PREVIEW_WARNINGS = 30;

export const SECTION_LABELS = {
  localStorage: 'LocalStorage',
  sessionStorage: 'SessionStorage',
  indexedDB: 'IndexedDB',
  cookies: 'Cookie',
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isAcceptedSnapshotFormat(format) {
  return format === SNAPSHOT_FORMAT || LEGACY_SNAPSHOT_FORMATS.includes(format);
}

function failure(message) {
  return { ok: false, errors: [message], warnings: [], snapshot: null, summary: null };
}

function readEntries(section) {
  if (!isPlainObject(section) || !Array.isArray(section.entries)) return null;
  let count = 0;
  let skipped = 0;
  for (const entry of section.entries) {
    if (
      Array.isArray(entry) &&
      entry.length >= 2 &&
      typeof entry[0] === 'string' &&
      typeof entry[1] === 'string'
    ) {
      count += 1;
    } else {
      skipped += 1;
    }
  }
  return { count, skipped };
}

function readIndexedDB(section) {
  if (!isPlainObject(section) || !Array.isArray(section.databases)) return null;
  let databases = 0;
  let stores = 0;
  let records = 0;
  let skipped = 0;
  let invalid = 0;

  for (const database of section.databases) {
    if (!isPlainObject(database) || typeof database.name !== 'string' || !database.name) {
      invalid += 1;
      continue;
    }
    databases += 1;
    if (!Array.isArray(database.stores)) {
      invalid += 1;
      continue;
    }
    for (const store of database.stores) {
      if (!isPlainObject(store) || typeof store.name !== 'string' || !store.name) {
        invalid += 1;
        continue;
      }
      stores += 1;
      if (!Array.isArray(store.records)) {
        invalid += 1;
        continue;
      }
      if (store.indexes !== undefined && !Array.isArray(store.indexes)) invalid += 1;
      for (const record of store.records) {
        if (!isPlainObject(record) || !Object.prototype.hasOwnProperty.call(record, 'value')) {
          skipped += 1;
          continue;
        }
        records += 1;
      }
    }
  }

  return { databases, stores, records, skipped, invalid };
}

function readCookies(section) {
  if (!Array.isArray(section)) return null;
  let count = 0;
  let skipped = 0;
  for (const cookie of section) {
    if (
      isPlainObject(cookie) &&
      typeof cookie.name === 'string' &&
      cookie.name &&
      typeof cookie.value === 'string' &&
      typeof cookie.domain === 'string' &&
      cookie.domain
    ) {
      count += 1;
    } else {
      skipped += 1;
    }
  }
  return { count, skipped };
}

function countUnsupported(text) {
  if (!text) return 0;
  // Ignore escaped quotes inside string values; only real tag keys count.
  const matches = text.match(/(?<!\\)"\$type"\s*:\s*"Unsupported"/g);
  return matches ? matches.length : 0;
}

function parseDate(value) {
  if (typeof value !== 'string') return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function parseSnapshotText(text) {
  if (typeof text !== 'string' || !text.trim()) return failure('文件内容为空');
  let snapshot;
  try {
    snapshot = JSON.parse(text);
  } catch (error) {
    return failure(`快照不是有效的 JSON：${error.message}`);
  }
  return validateSnapshot(snapshot, { text });
}

export function validateSnapshot(snapshot, options = {}) {
  const text = typeof options.text === 'string' ? options.text : '';
  const errors = [];
  const warnings = [];

  if (!isPlainObject(snapshot)) return failure('快照文件的内容必须是一个对象');
  if (!isAcceptedSnapshotFormat(snapshot.format)) {
    return failure('这不是 Snapshooter 快照文件（format 不匹配）');
  }

  const version = snapshot.formatVersion;
  if (!Number.isInteger(version) || version < 1) return failure('快照格式版本无效');
  if (version > SNAPSHOT_FORMAT_VERSION) {
    return failure(`快照版本较新（v${version}），请升级扩展后再导入。`);
  }
  if (!isPlainObject(snapshot.data)) return failure('快照缺少 data 字段');

  const sections = {
    localStorage: { present: false, count: 0, skipped: 0 },
    sessionStorage: { present: false, count: 0, skipped: 0 },
    indexedDB: { present: false, databases: 0, stores: 0, records: 0, skipped: 0, invalid: 0 },
    cookies: { present: false, count: 0, skipped: 0 },
  };
  const presentSections = [];

  if (snapshot.data.localStorage !== undefined) {
    const parsed = readEntries(snapshot.data.localStorage);
    if (parsed) {
      sections.localStorage = { present: true, ...parsed };
      presentSections.push('localStorage');
      if (parsed.skipped > 0) {
        warnings.push(`LocalStorage 中有 ${parsed.skipped} 项格式不正确，导入时会跳过。`);
      }
    } else {
      warnings.push('LocalStorage 区块格式异常，已忽略。');
    }
  }

  if (snapshot.data.sessionStorage !== undefined) {
    const parsed = readEntries(snapshot.data.sessionStorage);
    if (parsed) {
      sections.sessionStorage = { present: true, ...parsed };
      presentSections.push('sessionStorage');
      if (parsed.skipped > 0) {
        warnings.push(`SessionStorage 中有 ${parsed.skipped} 项格式不正确，导入时会跳过。`);
      }
    } else {
      warnings.push('SessionStorage 区块格式异常，已忽略。');
    }
  }

  if (snapshot.data.indexedDB !== undefined) {
    const parsed = readIndexedDB(snapshot.data.indexedDB);
    if (parsed) {
      sections.indexedDB = { present: true, ...parsed };
      presentSections.push('indexedDB');
      if (parsed.skipped > 0) {
        warnings.push(`IndexedDB 中有 ${parsed.skipped} 条记录结构不完整，导入时会跳过。`);
      }
      if (parsed.invalid > 0) {
        warnings.push(`IndexedDB 中有 ${parsed.invalid} 处结构异常，导入时可能跳过部分数据库或存储。`);
      }
    } else {
      warnings.push('IndexedDB 区块格式异常，已忽略。');
    }
  }

  if (snapshot.data.cookies !== undefined) {
    const parsed = readCookies(snapshot.data.cookies);
    if (parsed) {
      sections.cookies = { present: true, ...parsed };
      presentSections.push('cookies');
      if (parsed.skipped > 0) {
        warnings.push(`Cookie 中有 ${parsed.skipped} 条格式不正确，导入时会跳过。`);
      }
    } else {
      warnings.push('Cookie 区块格式异常，已忽略。');
    }
  }

  if (presentSections.length === 0) {
    return failure('快照中没有任何可导入的数据区块。');
  }

  const source = isPlainObject(snapshot.source) ? snapshot.source : {};
  const summary = {
    createdAt: parseDate(snapshot.createdAt),
    sourceUrl: typeof source.url === 'string' ? source.url : '',
    sourceHost: normalizeHost(source.host) || hostFromUrl(source.url),
    sourceTitle: typeof source.title === 'string' ? source.title : '',
    sections,
    presentSections,
    unsupportedCount: countUnsupported(text),
    sizeChars: text.length,
    warnings: warnings.slice(0, MAX_PREVIEW_WARNINGS),
  };

  return {
    ok: true,
    snapshot,
    summary,
    errors,
    warnings: warnings.slice(0, MAX_PREVIEW_WARNINGS),
  };
}

export function emptySectionWarning(sectionKey, summary) {
  const section = summary?.sections?.[sectionKey];
  if (!section?.present) return '';
  if (sectionKey === 'localStorage' || sectionKey === 'sessionStorage' || sectionKey === 'cookies') {
    if (section.count > 0) return '';
    return {
      localStorage: '快照中的 LocalStorage 为空，覆盖模式会清空当前站点的 LocalStorage。',
      sessionStorage: '快照中的 SessionStorage 为空，覆盖模式会清空当前标签页的 SessionStorage。',
      cookies: '快照中的 Cookie 为空，覆盖模式会清除当前站点可访问的 Cookie。',
    }[sectionKey];
  }
  return '';
}
