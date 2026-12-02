import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomBytes } from 'node:crypto';

const source = readFileSync(new URL('../inject/codec.js', import.meta.url), 'utf8');
vm.runInThisContext(source, { filename: 'inject/codec.js' });

const codec = globalThis.SnapCodec;

if (typeof File === 'undefined') {
  globalThis.File = class File extends Blob {
    constructor(parts, name, options = {}) {
      super(parts, options);
      this.name = name;
      this.lastModified = options.lastModified ?? Date.now();
    }
  };
}

async function roundTrip(value) {
  const encoded = await codec.encode(value);
  const throughJson = JSON.parse(JSON.stringify(encoded.encoded));
  return { decoded: codec.decode(throughJson), warnings: encoded.warnings, encoded: throughJson };
}

function fail(path, message) {
  throw new assert.AssertionError({ message: `${path}: ${message}` });
}

function bytesOf(value) {
  if (value instanceof ArrayBuffer) return Buffer.from(new Uint8Array(value));
  return Buffer.from(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
}

async function assertEquivalent(actual, expected, seen = new Map(), path = '$') {
  if (Object.is(actual, expected)) return;

  if (expected === null || typeof expected !== 'object') {
    fail(path, `expected ${String(expected)}, got ${String(actual)}`);
  }
  if (actual === null || typeof actual !== 'object') {
    fail(path, `expected an object, got ${String(actual)}`);
  }

  if (seen.has(expected)) {
    if (actual !== seen.get(expected)) fail(path, 'shared reference identity was not preserved');
    return;
  }
  seen.set(expected, actual);

  if (expected instanceof Date) {
    if (!(actual instanceof Date)) fail(path, 'expected a Date');
    assert.ok(Object.is(actual.getTime(), expected.getTime()), `${path}: Date time differs`);
    return;
  }

  if (expected instanceof RegExp) {
    if (!(actual instanceof RegExp)) fail(path, 'expected a RegExp');
    assert.equal(actual.source, expected.source, `${path}: RegExp source differs`);
    assert.equal(actual.flags, expected.flags, `${path}: RegExp flags differ`);
    return;
  }

  if (typeof Blob !== 'undefined' && expected instanceof Blob) {
    if (!(actual instanceof Blob)) fail(path, 'expected a Blob');
    assert.equal(actual.type, expected.type, `${path}: Blob type differs`);
    if (expected instanceof File) {
      assert.ok(actual instanceof File, `${path}: expected a File`);
      assert.equal(actual.name, expected.name, `${path}: File name differs`);
      assert.equal(actual.lastModified, expected.lastModified, `${path}: File lastModified differs`);
    }
    const a = Buffer.from(await actual.arrayBuffer());
    const b = Buffer.from(await expected.arrayBuffer());
    assert.ok(a.equals(b), `${path}: Blob bytes differ`);
    return;
  }

  if (expected instanceof ArrayBuffer) {
    if (!(actual instanceof ArrayBuffer)) fail(path, 'expected an ArrayBuffer');
    assert.ok(bytesOf(actual).equals(bytesOf(expected)), `${path}: ArrayBuffer bytes differ`);
    return;
  }

  if (ArrayBuffer.isView(expected)) {
    if (!ArrayBuffer.isView(actual)) fail(path, 'expected an ArrayBuffer view');
    assert.equal(actual.constructor.name, expected.constructor.name, `${path}: view type differs`);
    assert.ok(bytesOf(actual).equals(bytesOf(expected)), `${path}: view bytes differ`);
    return;
  }

  if (expected instanceof Map) {
    if (!(actual instanceof Map)) fail(path, 'expected a Map');
    assert.equal(actual.size, expected.size, `${path}: Map size differs`);
    const expectedEntries = [...expected.entries()];
    const actualEntries = [...actual.entries()];
    for (let i = 0; i < expectedEntries.length; i += 1) {
      await assertEquivalent(actualEntries[i][0], expectedEntries[i][0], seen, `${path}.<key:${i}>`);
      await assertEquivalent(actualEntries[i][1], expectedEntries[i][1], seen, `${path}.<value:${i}>`);
    }
    return;
  }

  if (expected instanceof Set) {
    if (!(actual instanceof Set)) fail(path, 'expected a Set');
    assert.equal(actual.size, expected.size, `${path}: Set size differs`);
    const expectedItems = [...expected];
    const actualItems = [...actual];
    for (let i = 0; i < expectedItems.length; i += 1) {
      await assertEquivalent(actualItems[i], expectedItems[i], seen, `${path}.<${i}>`);
    }
    return;
  }

  if (Array.isArray(expected)) {
    if (!Array.isArray(actual)) fail(path, 'expected an Array');
    assert.equal(actual.length, expected.length, `${path}: array length differs`);
    for (let i = 0; i < expected.length; i += 1) {
      await assertEquivalent(actual[i], expected[i], seen, `${path}[${i}]`);
    }
    return;
  }

  if (expected instanceof Error) {
    if (!(actual instanceof Error)) fail(path, 'expected an Error');
    assert.equal(actual.name, expected.name, `${path}: error name differs`);
    assert.equal(actual.message, expected.message, `${path}: error message differs`);
    return;
  }

  assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), `${path}: object keys differ`);
  for (const key of Object.keys(expected)) {
    await assertEquivalent(actual[key], expected[key], seen, `${path}.${key}`);
  }
}

test('primitives and special numbers survive a JSON round trip', async () => {
  const values = [null, true, false, 0, 1.5, -3, 'text', '中文 😀', NaN, Infinity, -Infinity, -0];
  for (const value of values) {
    const { decoded } = await roundTrip(value);
    assert.ok(Object.is(decoded, value), `value ${String(value)} did not round trip`);
  }
});

test('undefined, bigint, date, regexp and errors round trip', async () => {
  const { decoded } = await roundTrip({
    nothing: undefined,
    big: 9007199254740993n,
    date: new Date('2026-12-02T03:04:05.678Z'),
    invalidDate: new Date(NaN),
    regexp: /a+b?/giu,
    error: Object.assign(new Error('boom'), { name: 'CustomError' }),
  });
  assert.equal(decoded.nothing, undefined);
  assert.ok(Object.hasOwn(decoded, 'nothing'));
  assert.equal(decoded.big, 9007199254740993n);
  assert.ok(decoded.invalidDate instanceof Date && Number.isNaN(decoded.invalidDate.getTime()));
  assert.equal(decoded.regexp.source, 'a+b?');
  assert.equal(decoded.regexp.flags, 'giu');
  assert.equal(decoded.error.name, 'CustomError');
  assert.equal(decoded.error.message, 'boom');
});

test('nested arrays and objects with __proto__ keys are safe', async () => {
  const input = JSON.parse('{"plain":{"a":1},"__proto__":{"polluted":true},"list":[1,"x",null]}');
  const { decoded } = await roundTrip(input);
  await assertEquivalent(decoded, input);
  assert.equal({}.polluted, undefined);
  assert.ok(Object.hasOwn(decoded, '__proto__'));
  assert.equal(Object.getPrototypeOf(decoded), Object.prototype);
});

test('binary data preserves bytes and view type', async () => {
  const buffer = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]).buffer;
  const input = {
    buffer,
    u8: new Uint8Array(buffer, 2, 5),
    dv: new DataView(buffer, 1, 4),
    i32: new Int32Array([-1, 2, 3]),
    big: new BigUint64Array([1n, 2n]),
  };
  const { decoded } = await roundTrip(input);
  await assertEquivalent(decoded, input);
});

test('blobs and files round trip including type and metadata', async () => {
  const blob = new Blob(['hello 世界'], { type: 'text/plain' });
  const file = new File(['file-bytes'], 'notes.txt', { type: 'text/plain', lastModified: 1700000000000 });
  const { decoded } = await roundTrip({ blob, file });
  await assertEquivalent(decoded.blob, blob);
  await assertEquivalent(decoded.file, file);
});

test('map and set keys/values round trip', async () => {
  const input = {
    map: new Map([
      [{ id: 1 }, { v: 'a' }],
      ['x', new Set([1, 2, 3])],
    ]),
    set: new Set(['a', { b: 2 }, 3n]),
  };
  const { decoded } = await roundTrip(input);
  await assertEquivalent(decoded, input);
});

test('cycles and shared references are preserved', async () => {
  const shared = { x: 1 };
  const root = { name: 'root', sharedA: shared, sharedB: shared };
  root.self = root;
  root.list = [root, shared];
  root.map = new Map([['self', root]]);

  const { decoded } = await roundTrip(root);
  assert.equal(decoded.self, decoded);
  assert.equal(decoded.list[0], decoded);
  assert.equal(decoded.sharedA, decoded.sharedB);
  assert.equal(decoded.list[1], decoded.sharedA);
  assert.equal(decoded.map.get('self'), decoded);
});

test('shared Date identity is preserved', async () => {
  const date = new Date('2020-01-01T00:00:00.000Z');
  const { decoded } = await roundTrip({ a: date, b: date });
  assert.equal(decoded.a, decoded.b);
});

test('a user object with a $type key is still a plain object', async () => {
  const input = { $type: 'Date', $v: 'not really', extra: 1 };
  const { decoded } = await roundTrip(input);
  assert.equal(decoded.$type, 'Date');
  assert.equal(decoded.$v, 'not really');
  assert.equal(decoded.extra, 1);
});

test('1 MB of random bytes survives base64 encoding', async () => {
  const bytes = randomBytes(1024 * 1024);
  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const { decoded } = await roundTrip(arrayBuffer);
  assert.ok(Buffer.from(decoded).equals(bytes));
});

test('plain JSON without tags decodes as data', () => {
  const input = JSON.parse('{"a":1,"b":[true,null],"c":{"d":"x"}}');
  assert.deepEqual(codec.decode(input), input);
});

test('unsupported values produce a tag and a warning', async () => {
  const { encoded, warnings } = await codec.encode({
    fn() {},
    symbol: Symbol('x'),
  });
  const json = JSON.stringify(encoded);
  assert.match(json, /"Unsupported"/);
  assert.ok(warnings.length >= 2);
  assert.throws(() => codec.decode(JSON.parse(json)), /无法恢复/);
});

test('opaque built-ins are reported as unsupported instead of losing data', async (t) => {
  if (!globalThis.crypto?.subtle) {
    t.skip('Web Crypto is unavailable');
    return;
  }
  const key = await crypto.subtle.generateKey(
    { name: 'HMAC', hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  );
  const { encoded, warnings } = await codec.encode({ key });
  assert.match(JSON.stringify(encoded), /"Unsupported"/);
  assert.ok(warnings.some((warning) => warning.ctor === 'CryptoKey'));
  assert.throws(() => codec.decode(JSON.parse(JSON.stringify(encoded))), /无法恢复/);
});

test('unknown tags and invalid references are rejected', () => {
  assert.throws(() => codec.decode({ $type: 'Nope' }), /未知的类型标签/);
  assert.throws(() => codec.decode({ $type: 'Ref', $id: 99 }), /无效的循环引用/);
  assert.throws(() => codec.decode({ $type: 'Unsupported' }), /无法恢复/);
  assert.throws(() => codec.decode({ $type: 'Number', $v: 'wat' }), /特殊数字/);
});

test('decode refuses excessive nesting', () => {
  let node = { $type: 'Array', $v: [] };
  for (let i = 0; i < 220; i += 1) node = { $type: 'Array', $v: [node] };
  assert.throws(() => codec.decode(node), /嵌套/);
});

test('encode refuses excessive nesting', async () => {
  let value = { leaf: true };
  for (let i = 0; i < 220; i += 1) value = { child: value };
  await assert.rejects(() => codec.encode(value), /嵌套/);
});
