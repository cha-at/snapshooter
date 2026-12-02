(() => {
  'use strict';

  const DB_NAME = 'snapshot-fixture';
  const DB_VERSION = 2;
  const PREFIX = 'snap:';
  const scopedCookiePath = location.pathname.startsWith('/test/fixture')
    ? '/test/fixture'
    : location.pathname.startsWith('/fixture')
      ? '/fixture'
      : '/';

  const stateEl = document.getElementById('state');

  function requestResult(request) {
    return new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function transactionDone(transaction) {
    return new Promise((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error || new Error('transaction aborted'));
    });
  }

  function deleteDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(DB_NAME);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('deleteDatabase blocked'));
    });
  }

  function openNewDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
        if (!db.objectStoreNames.contains('notes')) {
          const notes = db.createObjectStore('notes', { keyPath: 'id', autoIncrement: true });
          notes.createIndex('byTitle', 'title', { unique: false });
        }
        if (!db.objectStoreNames.contains('types')) {
          db.createObjectStore('types', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('date-keys')) db.createObjectStore('date-keys');
        if (!db.objectStoreNames.contains('empty-store')) {
          db.createObjectStore('empty-store', { keyPath: 'id' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function openExistingDatabase() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function buildTypesValue() {
    const shared = { marker: 'shared' };
    const cycle = { name: 'cycle' };
    cycle.self = cycle;
    const viewBuffer = new Uint8Array([9, 8, 7, 6, 5, 4]).buffer;

    return {
      id: 1,
      date: new Date('2024-05-06T07:08:09.000Z'),
      invalidDate: new Date(NaN),
      regex: /ab+c/gi,
      big: 12345678901234567890n,
      map: new Map([
        [{ kind: 'key' }, 'value'],
        ['x', new Set([1, 2])],
      ]),
      set: new Set([1, 'two', { three: 3 }]),
      bytes: new Uint8Array([1, 2, 3, 4, 5]),
      view: new Uint8Array(viewBuffer, 2, 3),
      blob: new Blob(['blob-data'], { type: 'text/plain' }),
      file: new File(['file-data'], 'file.txt', {
        type: 'text/plain',
        lastModified: 1700000000000,
      }),
      cycle,
      sharedA: shared,
      sharedB: shared,
      undefinedValue: undefined,
      nan: NaN,
      infinity: Infinity,
      negativeZero: -0,
      nested: { list: [1, { deep: true }], empty: {} },
    };
  }

  function setCookies() {
    document.cookie = 'fixture_cookie=hello; path=/; SameSite=Lax';
    document.cookie = `fixture_path=scoped; path=${scopedCookiePath}; SameSite=Lax`;
  }

  function clearCookies() {
    document.cookie = 'fixture_cookie=; path=/; max-age=0; SameSite=Lax';
    document.cookie = `fixture_path=; path=${scopedCookiePath}; max-age=0; SameSite=Lax`;
  }

  async function seed() {
    localStorage.clear();
    sessionStorage.clear();
    clearCookies();
    await deleteDatabase();

    localStorage.setItem(`${PREFIX}plain`, 'hello');
    localStorage.setItem(`${PREFIX}unicode`, '中文快照 😀');
    localStorage.setItem(`${PREFIX}empty`, '');
    localStorage.setItem(`${PREFIX}json`, JSON.stringify({ answer: 42, list: [1, 2, 3] }));
    sessionStorage.setItem(`${PREFIX}session`, 'session-value');

    const db = await openNewDatabase();
    try {
      const transaction = db.transaction(
        ['kv', 'notes', 'types', 'date-keys'],
        'readwrite',
      );
      const kv = transaction.objectStore('kv');
      kv.put({ name: 'Alpha' }, 'alpha');
      kv.put(42, 'beta');
      kv.put([1, 2, 3], 'gamma');

      const notes = transaction.objectStore('notes');
      notes.add({
        title: 'first',
        tags: ['a', 'b'],
        createdAt: new Date('2024-01-02T03:04:05.000Z'),
      });
      notes.add({ title: 'second', tags: [], createdAt: new Date('2024-02-03T04:05:06.000Z') });

      transaction.objectStore('types').put(buildTypesValue());

      const dateKeys = transaction.objectStore('date-keys');
      dateKeys.put('date-value', new Date('2025-06-07T08:09:10.000Z'));
      dateKeys.put('array-value', [1, 'two']);

      await transactionDone(transaction);
    } finally {
      db.close();
    }

    setCookies();
    return summarize();
  }

  async function clearAll() {
    localStorage.clear();
    sessionStorage.clear();
    clearCookies();
    await deleteDatabase();
    return summarize();
  }

  async function loadTypesRecord() {
    const databases = await indexedDB.databases();
    if (!databases.some((database) => database.name === DB_NAME)) {
      return { exists: false };
    }
    const db = await openExistingDatabase();
    try {
      if (!db.objectStoreNames.contains('types')) return { exists: true, hasTypes: false };
      const transaction = db.transaction(['types', 'date-keys', 'kv', 'notes'], 'readonly');
      const typesRequest = transaction.objectStore('types').get(1);
      const dateKeysRequest = transaction.objectStore('date-keys').getAllKeys();
      const kvRequest = transaction.objectStore('kv').getAllKeys();
      const notesRequest = transaction.objectStore('notes').getAllKeys();
      await transactionDone(transaction);

      return {
        exists: true,
        hasTypes: Boolean(typesRequest.result),
        types: typesRequest.result,
        dateKeys: dateKeysRequest.result,
        kvKeys: kvRequest.result,
        noteKeys: notesRequest.result,
      };
    } finally {
      db.close();
    }
  }

  async function summarize() {
    const localStorageEntries = Object.fromEntries(
      Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)]),
    );
    const sessionStorageEntries = Object.fromEntries(
      Object.keys(sessionStorage).map((key) => [key, sessionStorage.getItem(key)]),
    );

    const database = await loadTypesRecord();
    const checks = {};

    if (database.hasTypes) {
      const value = database.types;
      checks.date = value.date instanceof Date && value.date.toISOString() === '2024-05-06T07:08:09.000Z';
      checks.invalidDate =
        value.invalidDate instanceof Date && Number.isNaN(value.invalidDate.getTime());
      checks.regex = value.regex instanceof RegExp && value.regex.source === 'ab+c' && value.regex.flags === 'gi';
      checks.big = typeof value.big === 'bigint' && value.big === 12345678901234567890n;
      checks.map =
        value.map instanceof Map &&
        value.map.size === 2 &&
        value.map.get('x') instanceof Set &&
        value.map.get('x').size === 2 &&
        [...value.map.keys()].some((key) => key && key.kind === 'key');
      checks.set =
        value.set instanceof Set &&
        value.set.size === 3 &&
        value.set.has(1) &&
        value.set.has('two') &&
        [...value.set].some((item) => item && item.three === 3);
      checks.bytes =
        value.bytes instanceof Uint8Array && Array.from(value.bytes).join(',') === '1,2,3,4,5';
      checks.view =
        value.view instanceof Uint8Array && Array.from(value.view).join(',') === '7,6,5';
      checks.blob =
        value.blob instanceof Blob &&
        value.blob.type === 'text/plain' &&
        (await value.blob.text()) === 'blob-data';
      checks.file =
        value.file instanceof File &&
        value.file.name === 'file.txt' &&
        value.file.type === 'text/plain' &&
        value.file.lastModified === 1700000000000 &&
        (await value.file.text()) === 'file-data';
      checks.cycle = value.cycle && value.cycle.self === value.cycle;
      checks.shared = value.sharedA === value.sharedB;
      checks.undefinedValue =
        Object.prototype.hasOwnProperty.call(value, 'undefinedValue') &&
        value.undefinedValue === undefined;
      checks.nan = Number.isNaN(value.nan);
      checks.infinity = value.infinity === Infinity;
      checks.negativeZero = Object.is(value.negativeZero, -0);
      checks.nested =
        JSON.stringify(value.nested) === JSON.stringify({ list: [1, { deep: true }], empty: {} });
    }

    const dateKeys = database.dateKeys || [];
    const dateKey = dateKeys.find((key) => key instanceof Date);
    const arrayKey = dateKeys.find((key) => Array.isArray(key));

    return {
      localStorage: localStorageEntries,
      sessionStorage: sessionStorageEntries,
      database: {
        exists: Boolean(database.exists),
        kvKeys: database.kvKeys || [],
        noteKeys: database.noteKeys || [],
        checks,
        dateKey: dateKey ? dateKey.toISOString() : null,
        arrayKey: arrayKey || null,
      },
      cookie: document.cookie,
      cookiePath: scopedCookiePath,
    };
  }

  async function refresh() {
    try {
      const summary = await summarize();
      stateEl.textContent = JSON.stringify(summary, null, 2);
    } catch (error) {
      stateEl.textContent = `读取状态失败：${error.message}`;
    }
  }

  document.getElementById('seed').addEventListener('click', async () => {
    try {
      await seed();
      await refresh();
    } catch (error) {
      stateEl.textContent = `写入测试数据失败：${error.message}`;
    }
  });
  document.getElementById('clear').addEventListener('click', async () => {
    try {
      await clearAll();
      await refresh();
    } catch (error) {
      stateEl.textContent = `清空失败：${error.message}`;
    }
  });
  document.getElementById('read').addEventListener('click', refresh);

  window.Fixture = { seed, clearAll, summarize, refresh, ready: true };
  window.__fixtureReady = true;
  refresh();
})();
