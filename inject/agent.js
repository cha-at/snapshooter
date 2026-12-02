/**
 * Page-side agent. Injected on demand into the isolated world of the target
 * tab (same origin as the page, so localStorage / IndexedDB are the site's
 * storage). The side panel talks to it with chrome.tabs.sendMessage.
 *
 * Classic IIFE on purpose: content scripts injected with `files` cannot use
 * ES modules, and re-injection must not throw redeclaration errors.
 */
(() => {
  'use strict';

  if (globalThis.__siteSnapshotAgentV1) return;
  globalThis.__siteSnapshotAgentV1 = true;

  const AGENT_VERSION = 1;
  const CHUNK_MAX = 4 * 1024 * 1024;
  const MAX_WARNINGS = 50;
  const MAX_FAILURES = 10;
  const INSERT_BATCH = 500;
  const OPEN_TIMEOUT_MS = 4000;
  const BLOCKED_TIMEOUT_MS = 3000;
  const READ_TIMEOUT_MS = 20000;
  const JOBS_LIMIT = 2;
  const MAX_TRANSFER_CHUNKS = 512;
  const MAX_SNAPSHOT_CHARS = 512 * 1024 * 1024;

  const codec = globalThis.SnapCodec || null;
  const jobs = new Map();

  // ---------------------------------------------------------------------
  // Small helpers
  // ---------------------------------------------------------------------

  function errorMessage(error) {
    if (error instanceof Error) return error.message;
    return String(error);
  }

  function makeId() {
    try {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
      }
    } catch {
      /* fall through */
    }
    return `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function normalizeKeyPath(keyPath) {
    if (Array.isArray(keyPath)) return keyPath.map((part) => String(part));
    if (typeof keyPath === 'string') return keyPath;
    return null;
  }

  function sameKeyPath(left, right) {
    const a = normalizeKeyPath(left);
    const b = normalizeKeyPath(right);
    if (a === null || b === null) return a === b;
    if (Array.isArray(a) || Array.isArray(b)) {
      return (
        Array.isArray(a) &&
        Array.isArray(b) &&
        a.length === b.length &&
        a.every((part, index) => part === b[index])
      );
    }
    return a === b;
  }

  function safeKeyPreview(key) {
    try {
      if (typeof key === 'string') return key.length > 80 ? `${key.slice(0, 80)}…` : key;
      if (typeof key === 'number' || typeof key === 'boolean' || typeof key === 'bigint') return String(key);
      if (key instanceof Date) return key.toISOString();
      if (Array.isArray(key)) return `[${key.map(safeKeyPreview).join(', ')}]`;
      return '(binary key)';
    } catch {
      return '(key)';
    }
  }

  function readSource() {
    const source = {
      url: String(location.href || ''),
      origin: String(location.origin || 'null'),
      host: String(location.hostname || ''),
      title: String(document.title || '').slice(0, 300),
    };
    try {
      const parsed = new URL(location.href);
      source.url =
        parsed.origin === 'null'
          ? parsed.href.slice(0, 1000)
          : `${parsed.origin}${parsed.pathname}`.slice(0, 1000);
      source.origin = parsed.origin;
      source.host = parsed.hostname;
    } catch {
      /* keep raw values */
    }
    return source;
  }

  function normalizeSections(input) {
    const result = {
      localStorage: false,
      sessionStorage: false,
      indexedDB: false,
      cookies: false,
    };
    if (Array.isArray(input)) {
      for (const key of input) {
        if (Object.prototype.hasOwnProperty.call(result, key)) result[key] = true;
      }
    } else if (input && typeof input === 'object') {
      for (const key of Object.keys(result)) result[key] = input[key] === true;
    }
    return result;
  }

  function normalizeMode(mode) {
    return mode === 'merge' ? 'merge' : 'replace';
  }

  function progress(phase, detail) {
    try {
      const pending = chrome.runtime.sendMessage({ type: 'SNAP_PROGRESS', phase, detail });
      if (pending && typeof pending.catch === 'function') pending.catch(() => {});
    } catch {
      /* no listener is fine */
    }
  }

  function addWarning(warnings, warning) {
    if (warnings.length < MAX_WARNINGS) warnings.push(warning);
  }

  function trimJobs() {
    while (jobs.size > JOBS_LIMIT) {
      const oldest = jobs.keys().next().value;
      jobs.delete(oldest);
    }
  }

  // ---------------------------------------------------------------------
  // Generic IndexedDB helpers
  // ---------------------------------------------------------------------

  function describeStore(store) {
    const indexes = [];
    for (const name of Array.from(store.indexNames)) {
      const index = store.index(name);
      indexes.push({
        name,
        keyPath: normalizeKeyPath(index.keyPath),
        unique: Boolean(index.unique),
        multiEntry: Boolean(index.multiEntry),
      });
    }
    return {
      name: store.name,
      keyPath: normalizeKeyPath(store.keyPath),
      autoIncrement: Boolean(store.autoIncrement),
      indexes,
    };
  }

  function openExistingDatabase(name, version) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('打开数据库超时（可能正被页面占用）'));
      }, OPEN_TIMEOUT_MS);

      const finish = (error, db) => {
        if (settled) {
          if (db) {
            try {
              db.close();
            } catch {
              /* ignore */
            }
          }
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(db);
      };

      const attempt = (useVersion) => {
        let request;
        try {
          request =
            Number.isInteger(useVersion) && useVersion > 0
              ? indexedDB.open(name, useVersion)
              : indexedDB.open(name);
        } catch (error) {
          finish(error);
          return;
        }

        request.onupgradeneeded = () => {
          // A read-only open must never create or upgrade a database.
          try {
            request.transaction.abort();
          } catch {
            /* ignore */
          }
          finish(new Error('数据库在读取时被创建或升级，已中止'));
        };
        request.onsuccess = () => finish(null, request.result);
        request.onerror = () => {
          const error = request.error;
          if (useVersion && error && error.name === 'VersionError') {
            attempt(null);
            return;
          }
          finish(error || new Error('打开数据库失败'));
        };
      };

      attempt(version);
    });
  }

  function openForUpgrade(name, version, setup) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let blockedTimer = null;
      let request;

      const timer = setTimeout(() => {
        fail(new Error('打开数据库超时（可能正被页面占用）'));
      }, OPEN_TIMEOUT_MS + BLOCKED_TIMEOUT_MS);

      const clearTimers = () => {
        clearTimeout(timer);
        if (blockedTimer) clearTimeout(blockedTimer);
      };

      const fail = (error) => {
        if (settled) return;
        settled = true;
        clearTimers();
        reject(error);
      };

      try {
        request = indexedDB.open(name, version);
      } catch (error) {
        fail(error);
        return;
      }

      request.onupgradeneeded = (event) => {
        try {
          setup(request.result, request.transaction, event.oldVersion);
        } catch (error) {
          try {
            request.transaction.abort();
          } catch {
            /* ignore */
          }
          fail(error);
        }
      };

      request.onblocked = () => {
        if (blockedTimer) return;
        blockedTimer = setTimeout(() => {
          const error = new Error(
            '数据库正被页面占用，无法升级结构。请刷新页面后重试。',
          );
          error.code = 'blocked';
          error.database = name;
          try {
            request.result?.close?.();
          } catch {
            /* ignore */
          }
          fail(error);
        }, BLOCKED_TIMEOUT_MS);
      };

      request.onsuccess = () => {
        clearTimers();
        if (settled) {
          try {
            request.result.close();
          } catch {
            /* ignore */
          }
          return;
        }
        settled = true;
        resolve(request.result);
      };

      request.onerror = () => fail(request.error || new Error('打开数据库失败'));
    });
  }

  function clearStore(db, storeName) {
    return new Promise((resolve, reject) => {
      let transaction;
      try {
        transaction = db.transaction(storeName, 'readwrite');
      } catch (error) {
        reject(error);
        return;
      }
      transaction.objectStore(storeName).clear();
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('清空存储失败'));
      transaction.onabort = () => reject(transaction.error || new Error('清空存储被中止'));
    });
  }

  function putBatch(db, storeName, records, useKey) {
    return new Promise((resolve, reject) => {
      let transaction;
      try {
        transaction = db.transaction(storeName, 'readwrite');
      } catch (error) {
        reject(error);
        return;
      }
      const store = transaction.objectStore(storeName);
      try {
        for (const record of records) {
          if (useKey) {
            if (record.key === undefined) throw new Error('记录缺少主键');
            store.put(record.value, record.key);
          } else {
            store.put(record.value);
          }
        }
      } catch (error) {
        try {
          transaction.abort();
        } catch {
          /* ignore */
        }
        reject(error);
        return;
      }
      transaction.oncomplete = () => resolve(records.length);
      transaction.onerror = () => reject(transaction.error || new Error('写入失败'));
      transaction.onabort = () => reject(transaction.error || new Error('写入被中止'));
    });
  }

  function readStoreValues(db, storeName) {
    return new Promise((resolve, reject) => {
      let transaction;
      try {
        transaction = db.transaction(storeName, 'readonly');
      } catch (error) {
        reject(error);
        return;
      }
      const store = transaction.objectStore(storeName);
      const schema = describeStore(store);
      const keysRequest = store.getAllKeys();
      const valuesRequest = store.getAll();
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          transaction.abort();
        } catch {
          /* ignore */
        }
        reject(new Error('读取对象存储超时'));
      }, READ_TIMEOUT_MS);

      transaction.oncomplete = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          schema,
          keys: keysRequest.result,
          values: valuesRequest.result,
        });
      };
      transaction.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(transaction.error || new Error('读取对象存储失败'));
      };
      transaction.onabort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(transaction.error || new Error('读取对象存储被中止'));
      };
    });
  }

  async function readDatabaseSchema(name, version) {
    const db = await openExistingDatabase(name, version);
    try {
      const stores = [];
      for (const storeName of Array.from(db.objectStoreNames)) {
        const transaction = db.transaction(storeName, 'readonly');
        stores.push(describeStore(transaction.objectStore(storeName)));
        try {
          transaction.abort();
        } catch {
          /* ignore */
        }
      }
      return { name, version: db.version, stores };
    } finally {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
  }

  // ---------------------------------------------------------------------
  // Collection
  // ---------------------------------------------------------------------

  function readStorage(kind) {
    const store = globalThis[kind];
    if (!store) throw new Error(`${kind} 不可用`);
    const entries = [];
    for (let index = 0; index < store.length; index += 1) {
      const key = store.key(index);
      if (key === null) continue;
      const value = store.getItem(key);
      entries.push([key, value === null ? '' : value]);
    }
    return entries;
  }

  async function encodeForSnapshot(value, context, warnings) {
    if (!codec) throw new Error('页面脚本未初始化完成');
    try {
      const result = await codec.encode(value);
      for (const warning of result.warnings) {
        addWarning(warnings, {
          ...context,
          reason: `${warning.reason}（${warning.path}）`,
          ...(warning.ctor ? { ctor: warning.ctor } : {}),
        });
      }
      return result.encoded;
    } catch (error) {
      addWarning(warnings, { ...context, reason: errorMessage(error) });
      return { $type: 'Unsupported', $ctor: 'CodecError' };
    }
  }

  async function collectDatabases(warnings) {
    if (!indexedDB || typeof indexedDB.databases !== 'function') {
      throw new Error('当前浏览器不支持列出 IndexedDB 数据库');
    }
    const listed = await indexedDB.databases();
    const databases = [];
    let storesCount = 0;
    let recordsCount = 0;
    const entries = listed.filter((entry) => entry && typeof entry.name === 'string' && entry.name);

    for (let index = 0; index < entries.length; index += 1) {
      const info = entries[index];
      progress('collect', `正在读取数据库 ${info.name}（${index + 1}/${entries.length}）`);
      let db = null;
      try {
        db = await openExistingDatabase(info.name, info.version);
        const stores = [];
        for (const storeName of Array.from(db.objectStoreNames)) {
          const { schema, keys, values } = await readStoreValues(db, storeName);
          const records = [];
          for (let recordIndex = 0; recordIndex < values.length; recordIndex += 1) {
            const key = recordIndex < keys.length ? keys[recordIndex] : undefined;
            const encodedKey = await encodeForSnapshot(
              key,
              { section: 'indexedDB', database: info.name, store: storeName, key: safeKeyPreview(key) },
              warnings,
            );
            const encodedValue = await encodeForSnapshot(
              values[recordIndex],
              { section: 'indexedDB', database: info.name, store: storeName, key: safeKeyPreview(key) },
              warnings,
            );
            records.push({ key: encodedKey, value: encodedValue });
          }
          stores.push({
            name: schema.name,
            keyPath: schema.keyPath,
            autoIncrement: schema.autoIncrement,
            indexes: schema.indexes,
            records,
          });
          storesCount += 1;
          recordsCount += records.length;
        }
        databases.push({ name: info.name, version: db.version, stores });
      } catch (error) {
        addWarning(warnings, {
          section: 'indexedDB',
          database: info.name,
          reason: errorMessage(error),
        });
      } finally {
        if (db) {
          try {
            db.close();
          } catch {
            /* ignore */
          }
        }
      }
    }

    return {
      databases,
      stores: storesCount,
      records: recordsCount,
    };
  }

  async function collect(message) {
    if (!codec) throw new Error('页面脚本未初始化完成');
    const sections = normalizeSections(message.sections);
    const source = readSource();
    const data = {};
    const counts = {};
    const warnings = [];
    const usedSections = [];

    if (sections.localStorage) {
      try {
        const entries = readStorage('localStorage');
        data.localStorage = { entries };
        counts.localStorage = entries.length;
        usedSections.push('localStorage');
      } catch (error) {
        addWarning(warnings, { section: 'localStorage', reason: errorMessage(error) });
      }
    }

    if (sections.sessionStorage) {
      try {
        const entries = readStorage('sessionStorage');
        data.sessionStorage = { entries };
        counts.sessionStorage = entries.length;
        usedSections.push('sessionStorage');
      } catch (error) {
        addWarning(warnings, { section: 'sessionStorage', reason: errorMessage(error) });
      }
    }

    if (sections.indexedDB) {
      try {
        progress('collect', '正在读取 IndexedDB…');
        const result = await collectDatabases(warnings);
        data.indexedDB = { databases: result.databases };
        counts.indexedDB = {
          databases: result.databases.length,
          stores: result.stores,
          records: result.records,
        };
        usedSections.push('indexedDB');
      } catch (error) {
        addWarning(warnings, { section: 'indexedDB', reason: errorMessage(error) });
      }
    }

    if (sections.cookies) {
      const cookies = Array.isArray(message.cookies) ? message.cookies : [];
      data.cookies = cookies;
      counts.cookies = cookies.length;
      usedSections.push('cookies');
    }

    if (usedSections.length === 0) {
      return {
        ok: false,
        error: warnings.length ? `未能读取任何数据：${warnings[0].reason}` : '没有选择任何数据区块',
        warnings,
      };
    }

    const snapshot = {
      format: 'snapshooter',
      formatVersion: 1,
      createdAt: new Date().toISOString(),
      generator: {
        name: 'snapshooter',
        version: String(message.appVersion || '1.0.0'),
      },
      source,
      data,
      meta: {
        sections: usedSections,
        counts,
        warnings,
      },
    };

    let compact;
    try {
      compact = JSON.stringify(snapshot);
    } catch (error) {
      throw new Error(`生成快照失败：${errorMessage(error)}`);
    }
    const text = compact.length <= 1024 * 1024 ? JSON.stringify(snapshot, null, 2) : compact;

    const jobId = makeId();
    jobs.set(jobId, { kind: 'export', text, createdAt: Date.now() });
    trimJobs();

    return {
      ok: true,
      jobId,
      size: text.length,
      counts,
      warnings,
      source,
      sections: usedSections,
    };
  }

  // ---------------------------------------------------------------------
  // Apply: Web Storage
  // ---------------------------------------------------------------------

  function applyStorage(kind, section, mode) {
    if (!section || !Array.isArray(section.entries)) {
      return { status: 'skipped', reason: '快照中没有该区块' };
    }
    const store = globalThis[kind];
    if (!store) return { status: 'error', error: `${kind} 不可用` };

    let skipped = 0;
    const entries = [];
    for (const entry of section.entries) {
      if (
        !Array.isArray(entry) ||
        entry.length < 2 ||
        typeof entry[0] !== 'string' ||
        typeof entry[1] !== 'string'
      ) {
        skipped += 1;
        continue;
      }
      entries.push([entry[0], entry[1]]);
    }

    if (mode === 'replace') {
      try {
        store.clear();
      } catch (error) {
        return { status: 'error', error: errorMessage(error) };
      }
    }

    let applied = 0;
    let failed = 0;
    const failures = [];
    for (const [key, value] of entries) {
      try {
        store.setItem(key, value);
        applied += 1;
      } catch (error) {
        failed += 1;
        if (failures.length < MAX_FAILURES) {
          failures.push({ key: safeKeyPreview(key), reason: errorMessage(error) });
        }
      }
    }

    return {
      status: failed > 0 ? 'partial' : 'ok',
      applied,
      failed,
      total: entries.length,
      skipped,
      cleared: mode === 'replace',
      failures,
    };
  }

  // ---------------------------------------------------------------------
  // Apply: IndexedDB schema
  // ---------------------------------------------------------------------

  function createStoreWithIndexes(db, spec, warnings) {
    if (!spec || typeof spec.name !== 'string' || !spec.name) return null;
    if (db.objectStoreNames.contains(spec.name)) return null;

    const options = {};
    if (spec.keyPath !== null && spec.keyPath !== undefined) options.keyPath = spec.keyPath;
    if (spec.autoIncrement) options.autoIncrement = true;
    const store = db.createObjectStore(spec.name, options);

    for (const index of Array.isArray(spec.indexes) ? spec.indexes : []) {
      if (!index || typeof index.name !== 'string' || !index.name) continue;
      try {
        if (index.keyPath === null || index.keyPath === undefined) {
          addWarning(warnings, `索引 ${spec.name}/${index.name} 缺少 keyPath，已跳过`);
          continue;
        }
        store.createIndex(index.name, index.keyPath, {
          unique: Boolean(index.unique),
          multiEntry: Boolean(index.multiEntry),
        });
      } catch (error) {
        addWarning(warnings, `索引 ${spec.name}/${index.name} 创建失败：${errorMessage(error)}`);
      }
    }
    return store;
  }

  function planSchema(snapshotStores, schema, mode) {
    const existingByName = new Map(schema.stores.map((store) => [store.name, store]));
    const creates = [];
    const recreates = [];
    const incompatible = [];
    const rawIndexOps = [];

    for (const spec of snapshotStores) {
      if (!spec || typeof spec.name !== 'string' || !spec.name) continue;
      const existing = existingByName.get(spec.name);

      if (!existing) {
        creates.push(spec);
        continue;
      }

      if (
        !sameKeyPath(existing.keyPath, spec.keyPath) ||
        Boolean(existing.autoIncrement) !== Boolean(spec.autoIncrement)
      ) {
        if (mode === 'replace') recreates.push(spec);
        else {
          incompatible.push({
            store: spec.name,
            reason: 'keyPath 或 autoIncrement 与现有对象存储不一致',
          });
        }
        continue;
      }

      for (const index of Array.isArray(spec.indexes) ? spec.indexes : []) {
        if (!index || typeof index.name !== 'string' || !index.name) continue;
        const found = existing.indexes.find((candidate) => candidate.name === index.name);
        if (!found) {
          rawIndexOps.push({ store: spec.name, action: 'create', index });
        } else if (
          !sameKeyPath(found.keyPath, index.keyPath) ||
          Boolean(found.unique) !== Boolean(index.unique) ||
          Boolean(found.multiEntry) !== Boolean(index.multiEntry)
        ) {
          rawIndexOps.push({ store: spec.name, action: 'recreate', index });
        }
      }
    }

    const createdNames = new Set([...creates, ...recreates].map((spec) => spec.name));
    const indexOps = rawIndexOps.filter((op) => !createdNames.has(op.store));

    return { creates, recreates, incompatible, indexOps };
  }

  function applySchemaPlan(db, transaction, plan, warnings) {
    for (const spec of plan.creates) createStoreWithIndexes(db, spec, warnings);
    for (const spec of plan.recreates) {
      if (db.objectStoreNames.contains(spec.name)) db.deleteObjectStore(spec.name);
      createStoreWithIndexes(db, spec, warnings);
    }
    for (const operation of plan.indexOps) {
      try {
        const store = transaction.objectStore(operation.store);
        if (operation.action === 'recreate') store.deleteIndex(operation.index.name);
        store.createIndex(operation.index.name, operation.index.keyPath, {
          unique: Boolean(operation.index.unique),
          multiEntry: Boolean(operation.index.multiEntry),
        });
      } catch (error) {
        addWarning(
          warnings,
          `索引 ${operation.store}/${operation.index.name} 更新失败：${errorMessage(error)}`,
        );
      }
    }
  }

  async function writeStore(db, spec, mode, warnings) {
    const storeName = spec.name;
    const outOfLine = normalizeKeyPath(spec.keyPath) === null;
    const records = Array.isArray(spec.records) ? spec.records : [];
    const prepared = [];
    let skipped = 0;

    for (const record of records) {
      if (!record || typeof record !== 'object' || record.value === undefined) {
        skipped += 1;
        continue;
      }
      try {
        let key;
        if (outOfLine) {
          if (record.key === undefined) {
            skipped += 1;
            continue;
          }
          key = codec.decode(record.key);
        }
        const value = codec.decode(record.value);
        prepared.push({ key, value });
      } catch (error) {
        skipped += 1;
        addWarning(warnings, {
          store: storeName,
          key: safeKeyPreview(record.key),
          reason: errorMessage(error),
        });
      }
    }

    if (mode === 'replace') {
      try {
        await clearStore(db, storeName);
      } catch (error) {
        return {
          name: storeName,
          status: 'error',
          error: `清空对象存储失败：${errorMessage(error)}`,
          records: 0,
          skipped,
          warnings: [],
        };
      }
    }

    let applied = 0;
    let failed = 0;
    const failures = [];
    for (let offset = 0; offset < prepared.length; offset += INSERT_BATCH) {
      const batch = prepared.slice(offset, offset + INSERT_BATCH);
      try {
        await putBatch(db, storeName, batch, outOfLine);
        applied += batch.length;
      } catch {
        // A single bad record aborts the whole transaction. Retry one by one
        // so the rest of the batch still lands.
        for (const record of batch) {
          try {
            await putBatch(db, storeName, [record], outOfLine);
            applied += 1;
          } catch (error) {
            failed += 1;
            if (failures.length < MAX_FAILURES) {
              failures.push({ key: safeKeyPreview(record.key), reason: errorMessage(error) });
            }
          }
        }
      }
    }

    return {
      name: storeName,
      status: failed > 0 ? 'partial' : 'ok',
      records: applied,
      failed,
      skipped,
      total: records.length,
      cleared: mode === 'replace',
      failures,
      warnings: [],
    };
  }

  async function applyOneDatabase(entry, mode, existingVersions) {
    const name = entry.name;
    const snapshotVersion =
      Number.isInteger(entry.version) && entry.version > 0 ? entry.version : 1;
    const snapshotStores = Array.isArray(entry.stores) ? entry.stores : [];
    const warnings = [];

    let schema = null;
    if (existingVersions.has(name)) {
      schema = await readDatabaseSchema(name, existingVersions.get(name));
    }

    let db;
    let created = false;
    let upgraded = false;
    let plan = null;

    if (!schema) {
      const version = Math.max(1, snapshotVersion);
      db = await openForUpgrade(name, version, (upgradeDb) => {
        for (const spec of snapshotStores) createStoreWithIndexes(upgradeDb, spec, warnings);
      });
      created = true;
    } else {
      plan = planSchema(snapshotStores, schema, mode);
      for (const item of plan.incompatible) {
        addWarning(warnings, `对象存储 ${item.store} 未写入：${item.reason}`);
      }

      // Only ever upgrade up to the snapshot's own version. Bumping beyond it
      // (e.g. current version + 1) would make the page's own
      // indexedDB.open(name, expectedVersion) fail with VersionError and break
      // the app. If the local database is already at or above the snapshot
      // version, missing structure is skipped instead.
      let needsUpgrade =
        plan.creates.length > 0 || plan.recreates.length > 0 || plan.indexOps.length > 0;
      if (needsUpgrade && snapshotVersion <= schema.version) {
        addWarning(
          warnings,
          `当前数据库版本 ${schema.version} 不低于快照版本 ${snapshotVersion}，未改动结构；缺少的对象存储或索引已跳过。`,
        );
        for (const spec of plan.recreates) {
          plan.incompatible.push({
            store: spec.name,
            reason: '对象存储结构不一致，且数据库版本不允许升级',
          });
        }
        plan.creates = [];
        plan.recreates = [];
        plan.indexOps = [];
        needsUpgrade = false;
      }

      if (needsUpgrade) {
        db = await openForUpgrade(name, snapshotVersion, (upgradeDb, transaction) => {
          applySchemaPlan(upgradeDb, transaction, plan, warnings);
        });
        upgraded = true;
      } else {
        db = await openExistingDatabase(name, schema.version);
      }
    }

    try {
      const storeResults = [];
      const incompatibleStores = new Set((plan?.incompatible || []).map((item) => item.store));
      for (const spec of snapshotStores) {
        if (!spec || typeof spec.name !== 'string' || !spec.name) {
          storeResults.push({ name: '(无效)', status: 'error', error: '对象存储名无效', records: 0 });
          continue;
        }
        if (!db.objectStoreNames.contains(spec.name) || incompatibleStores.has(spec.name)) {
          storeResults.push({
            name: spec.name,
            status: 'error',
            error: '对象存储结构不兼容，已跳过该存储的数据',
            records: 0,
            skipped: Array.isArray(spec.records) ? spec.records.length : 0,
          });
          continue;
        }
        progress('apply', `写入对象存储 ${name}/${spec.name}`);
        const result = await writeStore(db, spec, mode, warnings);
        storeResults.push(result);
      }

      const snapshotNames = new Set(snapshotStores.map((spec) => spec.name));
      const extraStores = Array.from(db.objectStoreNames).filter(
        (storeName) => !snapshotNames.has(storeName),
      );
      const anyFailed = storeResults.some(
        (result) => result.status === 'error' || result.status === 'partial',
      );

      return {
        name,
        status: anyFailed ? 'partial' : 'ok',
        records: storeResults.reduce((sum, result) => sum + (result.records || 0), 0),
        version: db.version,
        requestedVersion: snapshotVersion,
        created,
        upgraded,
        extraStores,
        stores: storeResults,
        warnings,
      };
    } finally {
      try {
        db.close();
      } catch {
        /* ignore */
      }
    }
  }

  async function applyDatabases(section, mode) {
    if (!section || !Array.isArray(section.databases)) {
      return {
        status: 'skipped',
        reason: '快照中没有 IndexedDB 数据',
        databases: [],
        warnings: [],
      };
    }

    const existingVersions = new Map();
    const warnings = [];
    try {
      const listed = await indexedDB.databases();
      for (const info of listed) {
        if (info && typeof info.name === 'string') {
          existingVersions.set(info.name, Number.isInteger(info.version) ? info.version : null);
        }
      }
    } catch (error) {
      addWarning(warnings, `无法列出已有数据库：${errorMessage(error)}`);
    }

    const results = [];
    const snapshotNames = new Set();

    for (let index = 0; index < section.databases.length; index += 1) {
      const entry = section.databases[index];
      const name = entry && typeof entry.name === 'string' ? entry.name : '';
      if (!name) {
        results.push({ name: '(无效)', status: 'error', error: '数据库名无效', records: 0 });
        continue;
      }
      snapshotNames.add(name);
      progress('apply', `写入数据库 ${name}（${index + 1}/${section.databases.length}）`);
      try {
        results.push(await applyOneDatabase(entry, mode, existingVersions));
      } catch (error) {
        results.push({
          name,
          status: error && error.code === 'blocked' ? 'blocked' : 'error',
          error: errorMessage(error),
          records: 0,
        });
      }
    }

    const extraDatabases = Array.from(existingVersions.keys()).filter(
      (name) => !snapshotNames.has(name),
    );
    const anyBlocked = results.some((result) => result.status === 'blocked');
    const anyFailed = results.some(
      (result) => result.status === 'error' || result.status === 'partial',
    );

    return {
      status: anyBlocked || anyFailed ? 'partial' : 'ok',
      databases: results,
      extraDatabases,
      warnings,
    };
  }

  async function applySnapshot(snapshot, options) {
    const mode = normalizeMode(options.mode);
    const sections = normalizeSections(options.sections);
    const report = {
      mode,
      warnings: [],
      localStorage: { status: 'skipped' },
      sessionStorage: { status: 'skipped' },
      indexedDB: { status: 'skipped', databases: [], warnings: [] },
    };

    if (sections.localStorage) {
      report.localStorage = applyStorage('localStorage', snapshot.data.localStorage, mode);
    }
    if (sections.sessionStorage) {
      report.sessionStorage = applyStorage('sessionStorage', snapshot.data.sessionStorage, mode);
    }
    if (sections.indexedDB) {
      report.indexedDB = await applyDatabases(snapshot.data.indexedDB, mode);
    }
    return report;
  }

  function assertSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') throw new Error('快照内容不是对象');
    // Keep this list in sync with LEGACY_SNAPSHOT_FORMATS in lib/snapshot-format.js.
    if (snapshot.format !== 'snapshooter' && snapshot.format !== 'site-snapshot') {
      throw new Error('这不是 Snapshooter 快照文件');
    }
    if (!Number.isInteger(snapshot.formatVersion) || snapshot.formatVersion < 1) {
      throw new Error('快照格式版本无效');
    }
    if (snapshot.formatVersion > 1) throw new Error('快照版本较新，请升级扩展后再导入');
    if (!snapshot.data || typeof snapshot.data !== 'object') throw new Error('快照缺少 data 字段');
  }

  // ---------------------------------------------------------------------
  // Message protocol
  // ---------------------------------------------------------------------

  async function handleMessage(message) {
    switch (message.type) {
      case 'SNAP_PING':
        return { ok: true, version: AGENT_VERSION, codec: Boolean(codec) };

      case 'SNAP_PROBE':
        return probe();

      case 'SNAP_COLLECT':
        return collect(message);

      case 'SNAP_READ': {
        const job = jobs.get(message.jobId);
        if (!job || job.kind !== 'export') throw new Error('导出任务不存在或已过期');
        const offset = Number.isInteger(message.offset) ? Math.max(0, message.offset) : 0;
        const requested = Number.isInteger(message.length) ? message.length : CHUNK_MAX;
        const length = Math.max(1, Math.min(CHUNK_MAX, requested));
        const chunk = job.text.slice(offset, offset + length);
        return {
          ok: true,
          chunk,
          offset,
          eof: offset + chunk.length >= job.text.length,
        };
      }

      case 'SNAP_RELEASE': {
        jobs.delete(message.jobId);
        return { ok: true };
      }

      case 'SNAP_IMPORT_BEGIN': {
        const chunkCount = Number(message.chunkCount);
        if (
          !Number.isInteger(chunkCount) ||
          chunkCount <= 0 ||
          chunkCount > MAX_TRANSFER_CHUNKS
        ) {
          throw new Error('分块数量无效');
        }
        const totalLength = Number.isInteger(message.totalLength) ? message.totalLength : null;
        if (totalLength !== null && (totalLength < 0 || totalLength > MAX_SNAPSHOT_CHARS)) {
          throw new Error('快照长度超出限制');
        }
        const transferId = makeId();
        jobs.set(transferId, {
          kind: 'import',
          chunks: new Array(chunkCount),
          chunkCount,
          received: 0,
          totalLength,
          createdAt: Date.now(),
        });
        trimJobs();
        return { ok: true, transferId };
      }

      case 'SNAP_IMPORT_CHUNK': {
        const job = jobs.get(message.transferId);
        if (!job || job.kind !== 'import') throw new Error('导入任务不存在或已过期');
        const index = Number(message.index);
        if (!Number.isInteger(index) || index < 0 || index >= job.chunkCount) {
          throw new Error('分块序号无效');
        }
        if (typeof message.data !== 'string' || message.data.length > CHUNK_MAX) {
          throw new Error('分块内容无效');
        }
        if (job.chunks[index] === undefined) job.received += 1;
        job.chunks[index] = message.data;
        return { ok: true, received: job.received };
      }

      case 'SNAP_IMPORT_COMMIT': {
        const job = jobs.get(message.transferId);
        if (!job || job.kind !== 'import') throw new Error('导入任务不存在或已过期');
        try {
          if (job.received !== job.chunkCount) {
            throw new Error(`快照传输不完整（${job.received}/${job.chunkCount}）`);
          }
          const text = job.chunks.join('');
          if (job.totalLength !== null && text.length !== job.totalLength) {
            throw new Error('快照传输长度不一致');
          }
          let snapshot;
          try {
            snapshot = JSON.parse(text);
          } catch (error) {
            throw new Error(`快照 JSON 解析失败：${errorMessage(error)}`);
          }
          assertSnapshot(snapshot);
          progress('apply', '正在写入页面数据…');
          const report = await applySnapshot(snapshot, message.options || {});
          return { ok: true, report };
        } finally {
          jobs.delete(message.transferId);
        }
      }

      case 'SNAP_IMPORT_ABORT': {
        jobs.delete(message.transferId);
        return { ok: true };
      }

      default:
        throw new Error(`未知的指令：${String(message.type)}`);
    }
  }

  async function probe() {
    if (!codec) throw new Error('页面脚本未初始化完成');
    const counts = {
      localStorage: 0,
      sessionStorage: 0,
      databases: [],
      cookies: null,
    };

    try {
      counts.localStorage = globalThis.localStorage.length;
    } catch (error) {
      counts.localStorageError = errorMessage(error);
    }
    try {
      counts.sessionStorage = globalThis.sessionStorage.length;
    } catch (error) {
      counts.sessionStorageError = errorMessage(error);
    }
    try {
      if (typeof indexedDB.databases === 'function') {
        const listed = await indexedDB.databases();
        counts.databases = listed
          .filter((info) => info && typeof info.name === 'string')
          .map((info) => ({
            name: info.name,
            version: Number.isInteger(info.version) ? info.version : null,
          }));
      } else {
        counts.indexedDBError = '当前浏览器不支持列出 IndexedDB 数据库';
      }
    } catch (error) {
      counts.indexedDBError = errorMessage(error);
    }

    return {
      ok: true,
      version: AGENT_VERSION,
      source: readSource(),
      counts,
    };
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== 'string' || !message.type.startsWith('SNAP_')) {
      return false;
    }
    (async () => {
      try {
        sendResponse(await handleMessage(message));
      } catch (error) {
        const response = { ok: false, error: errorMessage(error) };
        if (error && typeof error.code === 'string') response.code = error.code;
        sendResponse(response);
      }
    })();
    return true;
  });
})();
