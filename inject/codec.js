/**
 * SnapCodec — a JSON-safe serialisation format for values stored in
 * IndexedDB (structured-clone data). It is loaded as a classic content
 * script, so this file must stay a self-contained IIFE: no imports, no
 * top-level declarations that could collide when injected twice.
 *
 * Encoded values are ordinary JSON. Containers and reference-able objects
 * carry an `$id`, and repeated objects become `{"$type":"Ref","$id":n}`,
 * which preserves cycles and shared references. Everything else is tagged
 * with `$type`.
 */
(() => {
  'use strict';

  const CODEC_VERSION = 1;
  const MAX_DEPTH = 200;
  const MAX_WARNINGS = 200;
  const BASE64_CHUNK = 0x8000;

  // Structured-cloneable built-ins whose state is internal (not enumerable).
  // Encoding them as plain objects would silently lose the value, so they are
  // reported as unsupported instead.
  const OPAQUE_BUILTINS = new Set([
    'CryptoKey',
    'ImageData',
    'ImageBitmap',
    'DOMRect',
    'DOMRectReadOnly',
    'DOMPoint',
    'DOMPointReadOnly',
    'DOMMatrix',
    'DOMMatrixReadOnly',
    'DOMQuad',
    'FileSystemHandle',
    'FileSystemFileHandle',
    'FileSystemDirectoryHandle',
    'RTCCertificate',
    'VideoFrame',
    'AudioData',
    'EncodedVideoChunk',
    'EncodedAudioChunk',
    'MediaStream',
    'MediaStreamTrack',
  ]);

  const TYPED_ARRAYS = new Set([
    'Int8Array',
    'Uint8Array',
    'Uint8ClampedArray',
    'Int16Array',
    'Uint16Array',
    'Int32Array',
    'Uint32Array',
    'Float16Array',
    'Float32Array',
    'Float64Array',
    'BigInt64Array',
    'BigUint64Array',
    'DataView',
  ]);

  class CodecError extends Error {
    constructor(message) {
      super(message);
      this.name = 'CodecError';
    }
  }

  class CodecUnsupportedError extends CodecError {
    constructor(message) {
      super(message);
      this.name = 'CodecUnsupportedError';
    }
  }

  function createEncodeContext() {
    return {
      seen: new WeakMap(),
      nextId: 1,
      warnings: [],
      depth: 0,
      maxDepth: MAX_DEPTH,
    };
  }

  function pushWarning(ctx, path, reason, ctor) {
    if (ctx.warnings.length >= MAX_WARNINGS) return;
    const warning = { path, reason };
    if (ctor) warning.ctor = ctor;
    ctx.warnings.push(warning);
  }

  function defineValue(target, key, value) {
    // Assignment would invoke the __proto__ setter for that particular key.
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }

  function constructorName(value) {
    try {
      return (value.constructor && value.constructor.name) || 'Object';
    } catch {
      return 'Object';
    }
  }

  function bytesToBase64(bytes) {
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += BASE64_CHUNK) {
      const slice = bytes.subarray(offset, offset + BASE64_CHUNK);
      binary += String.fromCharCode.apply(null, slice);
    }
    return btoa(binary);
  }

  function base64ToBytes(base64) {
    if (typeof base64 !== 'string') throw new CodecError('二进制数据不是 base64 字符串');
    let binary;
    try {
      binary = atob(base64);
    } catch {
      throw new CodecError('二进制数据的 base64 无效');
    }
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function encodedNumber(value) {
    if (Number.isNaN(value)) return { $type: 'Number', $v: 'NaN' };
    if (value === Infinity) return { $type: 'Number', $v: 'Infinity' };
    if (value === -Infinity) return { $type: 'Number', $v: '-Infinity' };
    if (Object.is(value, -0)) return { $type: 'Number', $v: '-0' };
    return value;
  }

  function registerObject(ctx, value) {
    const id = ctx.nextId;
    ctx.nextId += 1;
    ctx.seen.set(value, id);
    return id;
  }

  function unsupported(ctx, path, ctor) {
    pushWarning(ctx, path, '该类型无法序列化，导入时会跳过', ctor);
    return { $type: 'Unsupported', $ctor: ctor || 'Unknown' };
  }

  async function encodeBlob(value, ctx, path) {
    let buffer;
    try {
      buffer = await value.arrayBuffer();
    } catch {
      return unsupported(ctx, path, constructorName(value));
    }
    const id = registerObject(ctx, value);
    const isFile = typeof File !== 'undefined' && value instanceof File;
    const encoded = {
      $type: isFile ? 'File' : 'Blob',
      $id: id,
      $mime: typeof value.type === 'string' ? value.type : '',
      $v: bytesToBase64(new Uint8Array(buffer)),
    };
    if (isFile) {
      encoded.$name = typeof value.name === 'string' ? value.name : '';
      encoded.$lastModified = Number.isFinite(value.lastModified) ? value.lastModified : Date.now();
    }
    return encoded;
  }

  async function encodeValue(value, ctx, path) {
    if (value === null) return null;

    const type = typeof value;
    if (type === 'string' || type === 'boolean') return value;
    if (type === 'number') return encodedNumber(value);
    if (type === 'undefined') return { $type: 'Undefined' };
    if (type === 'bigint') return { $type: 'BigInt', $v: value.toString() };
    if (type === 'symbol') return unsupported(ctx, path, 'Symbol');
    if (type === 'function') return unsupported(ctx, path, 'Function');

    const seenId = ctx.seen.get(value);
    if (seenId !== undefined) return { $type: 'Ref', $id: seenId };

    if (ctx.depth >= ctx.maxDepth) {
      throw new CodecError(`数据结构嵌套超过 ${ctx.maxDepth} 层，无法序列化`);
    }

    if (value instanceof Date) {
      const id = registerObject(ctx, value);
      const time = value.getTime();
      return { $type: 'Date', $id: id, $v: Number.isNaN(time) ? null : new Date(time).toISOString() };
    }

    if (value instanceof RegExp) {
      const id = registerObject(ctx, value);
      return { $type: 'RegExp', $id: id, $v: { source: value.source, flags: value.flags } };
    }

    if (typeof Blob !== 'undefined' && value instanceof Blob) {
      return encodeBlob(value, ctx, path);
    }

    if (value instanceof ArrayBuffer) {
      let base64;
      try {
        base64 = bytesToBase64(new Uint8Array(value));
      } catch {
        return unsupported(ctx, path, 'ArrayBuffer');
      }
      const id = registerObject(ctx, value);
      return { $type: 'ArrayBuffer', $id: id, $v: base64 };
    }

    if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) {
      return unsupported(ctx, path, 'SharedArrayBuffer');
    }

    if (ArrayBuffer.isView(value)) {
      const ctor = constructorName(value);
      if (!TYPED_ARRAYS.has(ctor)) return unsupported(ctx, path, ctor);
      let base64;
      try {
        const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        base64 = bytesToBase64(bytes);
      } catch {
        return unsupported(ctx, path, ctor);
      }
      const id = registerObject(ctx, value);
      return { $type: 'View', $id: id, $ctor: ctor, $v: base64 };
    }

    if (value instanceof Map) {
      const id = registerObject(ctx, value);
      ctx.depth += 1;
      try {
        const entries = [];
        let index = 0;
        for (const [key, item] of value) {
          entries.push([
            await encodeValue(key, ctx, `${path}.<key:${index}>`),
            await encodeValue(item, ctx, `${path}.<value:${index}>`),
          ]);
          index += 1;
        }
        return { $type: 'Map', $id: id, $v: entries };
      } finally {
        ctx.depth -= 1;
      }
    }

    if (value instanceof Set) {
      const id = registerObject(ctx, value);
      ctx.depth += 1;
      try {
        const items = [];
        let index = 0;
        for (const item of value) {
          items.push(await encodeValue(item, ctx, `${path}.<${index}>`));
          index += 1;
        }
        return { $type: 'Set', $id: id, $v: items };
      } finally {
        ctx.depth -= 1;
      }
    }

    if (Array.isArray(value)) {
      const id = registerObject(ctx, value);
      ctx.depth += 1;
      try {
        const items = new Array(value.length);
        for (let i = 0; i < value.length; i += 1) {
          if (!(i in value)) {
            items[i] = { $type: 'Undefined' };
          } else {
            items[i] = await encodeValue(value[i], ctx, `${path}[${i}]`);
          }
        }
        return { $type: 'Array', $id: id, $v: items };
      } finally {
        ctx.depth -= 1;
      }
    }

    if (value instanceof Error) {
      const id = registerObject(ctx, value);
      return {
        $type: 'Error',
        $id: id,
        $v: {
          name: typeof value.name === 'string' ? value.name : 'Error',
          message: typeof value.message === 'string' ? value.message : '',
          stack: typeof value.stack === 'string' ? value.stack : '',
        },
      };
    }

    if (value instanceof Promise) return unsupported(ctx, path, 'Promise');
    if (typeof Node !== 'undefined' && value instanceof Node) {
      return unsupported(ctx, path, value.nodeName || 'Node');
    }
    if (OPAQUE_BUILTINS.has(constructorName(value))) {
      return unsupported(ctx, path, constructorName(value));
    }

    const id = registerObject(ctx, value);
    ctx.depth += 1;
    try {
      const out = {};
      for (const key of Object.keys(value)) {
        let child;
        try {
          child = value[key];
        } catch {
          defineValue(out, key, unsupported(ctx, `${path}.${key}`, 'getter'));
          continue;
        }
        defineValue(out, key, await encodeValue(child, ctx, `${path}.${key}`));
      }
      return { $type: 'Object', $id: id, $v: out };
    } finally {
      ctx.depth -= 1;
    }
  }

  async function encode(value, options = {}) {
    const ctx = createEncodeContext();
    if (options && Number.isInteger(options.maxDepth) && options.maxDepth > 0) {
      ctx.maxDepth = options.maxDepth;
    }
    const encoded = await encodeValue(value, ctx, '$');
    return { version: CODEC_VERSION, encoded, warnings: ctx.warnings };
  }

  function decodeSpecialNumber(raw) {
    switch (raw) {
      case 'NaN':
        return NaN;
      case 'Infinity':
        return Infinity;
      case '-Infinity':
        return -Infinity;
      case '-0':
        return -0;
      default:
        throw new CodecError(`未知的特殊数字：${String(raw)}`);
    }
  }

  function decodeBase64Buffer(raw) {
    const bytes = base64ToBytes(raw);
    return bytes.buffer;
  }

  function registerDecoded(ctx, id, target) {
    if (Number.isInteger(id) && id > 0) ctx.refs.set(id, target);
  }

  function decodeValue(node, ctx, path) {
    if (node === null) return null;

    const type = typeof node;
    if (type === 'string' || type === 'boolean' || type === 'number') return node;
    if (type === 'undefined') return undefined;
    if (type !== 'object') throw new CodecError(`无法解码的值（${path}）`);

    if (ctx.depth >= ctx.maxDepth) {
      throw new CodecError(`数据结构嵌套超过 ${ctx.maxDepth} 层，拒绝解码`);
    }

    if (Array.isArray(node)) {
      ctx.depth += 1;
      try {
        const out = [];
        for (let i = 0; i < node.length; i += 1) out.push(decodeValue(node[i], ctx, `${path}[${i}]`));
        return out;
      } finally {
        ctx.depth -= 1;
      }
    }

    const tag = node.$type;
    if (typeof tag !== 'string') {
      ctx.depth += 1;
      try {
        const out = {};
        for (const key of Object.keys(node)) defineValue(out, key, decodeValue(node[key], ctx, `${path}.${key}`));
        return out;
      } finally {
        ctx.depth -= 1;
      }
    }

    switch (tag) {
      case 'Undefined':
        return undefined;
      case 'Number':
        return decodeSpecialNumber(node.$v);
      case 'BigInt':
        try {
          return BigInt(node.$v);
        } catch {
          throw new CodecError(`BigInt 值无效（${path}）`);
        }
      case 'Ref': {
        const target = ctx.refs.get(node.$id);
        if (target === undefined) throw new CodecError(`无效的循环引用（${path}）`);
        return target;
      }
      case 'Date': {
        let date;
        if (node.$v === null) {
          date = new Date(NaN);
        } else {
          const time = Date.parse(node.$v);
          if (Number.isNaN(time)) throw new CodecError(`日期值无效（${path}）`);
          date = new Date(time);
        }
        registerDecoded(ctx, node.$id, date);
        return date;
      }
      case 'RegExp': {
        const spec = node.$v;
        if (!spec || typeof spec.source !== 'string' || typeof spec.flags !== 'string') {
          throw new CodecError(`正则表达式格式无效（${path}）`);
        }
        let regexp;
        try {
          regexp = new RegExp(spec.source, spec.flags);
        } catch {
          throw new CodecError(`正则表达式无法重建（${path}）`);
        }
        registerDecoded(ctx, node.$id, regexp);
        return regexp;
      }
      case 'ArrayBuffer': {
        const buffer = decodeBase64Buffer(node.$v);
        registerDecoded(ctx, node.$id, buffer);
        return buffer;
      }
      case 'View': {
        const ctor = node.$ctor;
        if (!TYPED_ARRAYS.has(ctor)) throw new CodecError(`不支持的二进制视图：${String(ctor)}`);
        const bytes = base64ToBytes(node.$v);
        let view;
        try {
          if (ctor === 'DataView') {
            view = new DataView(bytes.buffer);
          } else {
            view = new globalThis[ctor](bytes.buffer);
          }
        } catch {
          throw new CodecError(`二进制视图无法重建（${path}）`);
        }
        registerDecoded(ctx, node.$id, view);
        return view;
      }
      case 'Blob':
      case 'File': {
        const bytes = base64ToBytes(node.$v);
        const mime = typeof node.$mime === 'string' ? node.$mime : '';
        let blob;
        if (tag === 'File') {
          if (typeof File === 'undefined') throw new CodecError('当前环境不支持 File');
          const name = typeof node.$name === 'string' && node.$name ? node.$name : 'blob';
          const lastModified = Number.isFinite(node.$lastModified) ? node.$lastModified : Date.now();
          blob = new File([bytes], name, { type: mime, lastModified });
        } else {
          blob = new Blob([bytes], { type: mime });
        }
        registerDecoded(ctx, node.$id, blob);
        return blob;
      }
      case 'Map': {
        const entries = node.$v;
        if (!Array.isArray(entries)) throw new CodecError(`Map 格式无效（${path}）`);
        const map = new Map();
        registerDecoded(ctx, node.$id, map);
        ctx.depth += 1;
        try {
          for (const pair of entries) {
            if (!Array.isArray(pair) || pair.length !== 2) throw new CodecError(`Map 条目无效（${path}）`);
            map.set(decodeValue(pair[0], ctx, `${path}.<key>`), decodeValue(pair[1], ctx, `${path}.<value>`));
          }
        } finally {
          ctx.depth -= 1;
        }
        return map;
      }
      case 'Set': {
        const items = node.$v;
        if (!Array.isArray(items)) throw new CodecError(`Set 格式无效（${path}）`);
        const set = new Set();
        registerDecoded(ctx, node.$id, set);
        ctx.depth += 1;
        try {
          for (const item of items) set.add(decodeValue(item, ctx, `${path}.<item>`));
        } finally {
          ctx.depth -= 1;
        }
        return set;
      }
      case 'Array': {
        const items = node.$v;
        if (!Array.isArray(items)) throw new CodecError(`数组格式无效（${path}）`);
        const out = [];
        registerDecoded(ctx, node.$id, out);
        ctx.depth += 1;
        try {
          for (let i = 0; i < items.length; i += 1) out.push(decodeValue(items[i], ctx, `${path}[${i}]`));
        } finally {
          ctx.depth -= 1;
        }
        return out;
      }
      case 'Object': {
        const entries = node.$v;
        if (!entries || typeof entries !== 'object' || Array.isArray(entries)) {
          throw new CodecError(`对象格式无效（${path}）`);
        }
        const out = {};
        registerDecoded(ctx, node.$id, out);
        ctx.depth += 1;
        try {
          for (const key of Object.keys(entries)) defineValue(out, key, decodeValue(entries[key], ctx, `${path}.${key}`));
        } finally {
          ctx.depth -= 1;
        }
        return out;
      }
      case 'Error': {
        const spec = node.$v || {};
        const error = new Error(typeof spec.message === 'string' ? spec.message : '');
        if (typeof spec.name === 'string' && spec.name) error.name = spec.name;
        if (typeof spec.stack === 'string' && spec.stack) {
          try {
            error.stack = spec.stack;
          } catch {
            /* ignore non-writable stacks */
          }
        }
        registerDecoded(ctx, node.$id, error);
        return error;
      }
      case 'Unsupported':
        throw new CodecUnsupportedError(`快照包含无法恢复的值：${String(node.$ctor || 'Unknown')}（${path}）`);
      default:
        throw new CodecError(`未知的类型标签：${String(tag)}（${path}）`);
    }
  }

  function decode(encoded, options = {}) {
    const ctx = {
      refs: new Map(),
      depth: 0,
      maxDepth: Number.isInteger(options.maxDepth) && options.maxDepth > 0 ? options.maxDepth : MAX_DEPTH,
    };
    return decodeValue(encoded, ctx, '$');
  }

  globalThis.SnapCodec = {
    version: CODEC_VERSION,
    encode,
    decode,
    CodecError,
    CodecUnsupportedError,
  };
})();
