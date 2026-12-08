/* Binary general/short index storage. No catalogue records or live query buffers
 * are transferred. This factory is shared by Blob workers and yielding fallback. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.BookCatalogIndexCodec = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function catalogIndexCodecFactory() {
  'use strict';
  const FORMAT = 'binary-search-v1', GZIP_FORMAT = 'gzip-binary-search-v1';
  const HEADER = 24, DEFAULT_LIMIT = 512 * 1024 * 1024, STEP = 65536;
  const yieldDeadlines = new WeakMap();
  const now = () => typeof performance === 'object' ? performance.now() : Date.now();
  const abortError = () => Object.assign(new Error('Index storage operation cancelled'), { name: 'AbortError' });
  const rebuildError = message => Object.assign(new Error(message), { code: 'catalog_index_rebuild_required', rebuildRequired: true });
  const fail = message => { throw new Error(`Invalid catalogue binary index: ${message}`); };
  const align = value => Math.ceil(value / 4) * 4;
  const varSize = value => value < 128 ? 1 : value < 16384 ? 2 : value < 2097152 ? 3 : value < 268435456 ? 4 : 5;
  const isU32 = value => Object.prototype.toString.call(value) === '[object Uint32Array]';
  const isU8 = value => Object.prototype.toString.call(value) === '[object Uint8Array]';
  const isBinary = record => record?.storageFormat === FORMAT || record?.storageFormat === GZIP_FORMAT;
  function check(options) { if (options.signal?.aborted || options.isCurrent?.() === false) throw abortError(); }
  async function checkpoint(options) {
    check(options);
    if (options.pause) await options.pause();
    else {
      const time = now(), deadline = yieldDeadlines.get(options);
      if (deadline === undefined) yieldDeadlines.set(options, time + 8);
      else if (time >= deadline) { await new Promise(resolve => setTimeout(resolve, 0)); yieldDeadlines.set(options, now() + 8); }
    }
    check(options);
  }
  function limit(options) { return options.maxBytes ?? DEFAULT_LIMIT; }

  // Walk with one frame per nesting level, never a stack proportional to the
  // catalogue/index size. Object keys are encoded as ordinary binary strings.
  async function walk(root, visit, options) {
    const stack = [{ array: [root], i: 0 }];
    let work = 0, deadline = now() + 8, nodes = 0;
    while (stack.length) {
      const frame = stack[stack.length - 1];
      let value;
      if (frame.array) {
        if (frame.i === frame.array.length) { stack.pop(); continue; }
        value = frame.array[frame.i++];
      } else {
        if (frame.i === frame.keys.length) { stack.pop(); continue; }
        const key = frame.keys[frame.i];
        if (!frame.keyWritten) { value = key; frame.keyWritten = true; }
        else { value = frame.object[key]; frame.i++; frame.keyWritten = false; }
      }
      if (++nodes > limit(options)) fail('too many values');
      const child = visit(value);
      if (child?.then) await child;
      if (Array.isArray(value)) stack.push({ array: value, i: 0 });
      else if (value && typeof value === 'object' && !isU32(value) && !isU8(value)) {
        if (Object.getPrototypeOf(value) !== null && Object.prototype.toString.call(value) !== '[object Object]') fail('unsupported object');
        stack.push({ object: value, keys: Object.keys(value), i: 0, keyWritten: false });
      }
      if (stack.length > 64) fail('nesting exceeds 64');
      if (++work >= 512 || now() >= deadline) { await checkpoint(options); work = 0; deadline = now() + 8; }
    }
    return nodes;
  }

  async function checksum(bytes, options) {
    let hash = 2166136261;
    for (let start = 0; start < bytes.length; start += STEP) {
      const end = Math.min(start + STEP, bytes.length);
      for (let i = start; i < end; i++) if (i < 16 || i >= 20) hash = Math.imul(hash ^ bytes[i], 16777619) >>> 0;
      if (end < bytes.length) await checkpoint(options);
    }
    return hash;
  }

  async function encode(record, options = {}) {
    check(options);
    const started = now(), typed = new Map();
    let size = HEADER, numericBytes = 0, inputNumericBytes = 0;
    const add = bytes => { size += bytes; if (!Number.isSafeInteger(size) || size > limit(options)) fail('encoded byte budget exceeded'); };
    const nodes = await walk(record, value => {
      if (value === null || value === undefined || typeof value === 'boolean') { add(1); return; }
      if (typeof value === 'number') { if (!Number.isFinite(value)) fail('nonfinite number'); add(9); return; }
      if (typeof value === 'string') { add(5 + value.length * 2); return; }
      if (Array.isArray(value)) { add(5); return; }
      if (isU32(value) || isU8(value)) {
        if (typed.has(value)) { add(5); return; }
        const meta = { id: typed.size, tag: isU32(value) ? 8 : 7, size: value.byteLength };
        typed.set(value, meta); numericBytes += align(value.byteLength); inputNumericBytes += value.byteLength;
        if (numericBytes > limit(options)) fail('decoded numeric byte budget exceeded');
        if (isU8(value)) { add(5 + value.length); return; }
        return (async () => {
          let previous = -1, packed = 0, sorted = true;
          for (let i = 0; i < value.length; i++) {
            if (value[i] < previous) { sorted = false; break; }
            packed += varSize(value[i] - previous); previous = value[i];
            if ((i & 8191) === 8191) await checkpoint(options);
          }
          if (sorted && packed + 4 < value.byteLength) { meta.tag = 9; meta.size = packed; }
          add(meta.tag === 9 ? 9 + meta.size : 5 + meta.size);
        })();
      }
      if (value && typeof value === 'object') { add(5); return; }
      fail('unsupported value');
    }, options);
    options.onAllocation?.(size, { stage: 'binary-encode', borrowedNumericBytes: inputNumericBytes });
    const bytes = new Uint8Array(size), view = new DataView(bytes.buffer), emitted = new Set();
    bytes.set([66, 67, 73, 49]); view.setUint32(4, size, true); view.setUint32(8, numericBytes, true); view.setUint32(12, nodes, true);
    let offset = HEADER;
    const u32 = value => { view.setUint32(offset, value, true); offset += 4; };
    await walk(record, value => {
      if (value === null) { bytes[offset++] = 0; return; }
      if (value === false) { bytes[offset++] = 1; return; }
      if (value === true) { bytes[offset++] = 2; return; }
      if (value === undefined) { bytes[offset++] = 10; return; }
      if (typeof value === 'number') { bytes[offset++] = 3; view.setFloat64(offset, value, true); offset += 8; return; }
      if (typeof value === 'string') {
        bytes[offset++] = 4; u32(value.length);
        return (async () => { for (let i = 0; i < value.length; i++) { view.setUint16(offset, value.charCodeAt(i), true); offset += 2; if ((i & 32767) === 32767) await checkpoint(options); } })();
      }
      if (Array.isArray(value)) { bytes[offset++] = 5; u32(value.length); return; }
      if (typed.has(value)) {
        const meta = typed.get(value);
        if (emitted.has(value)) { bytes[offset++] = 11; u32(meta.id); return; }
        emitted.add(value); bytes[offset++] = meta.tag; u32(value.length);
        if (meta.tag === 9) u32(meta.size);
        return (async () => {
          if (meta.tag === 7) {
            for (let start = 0; start < value.length; start += STEP) { const chunk = value.subarray(start, start + STEP); bytes.set(chunk, offset); offset += chunk.length; if (start + STEP < value.length) await checkpoint(options); }
          } else {
            let previous = -1;
            for (let i = 0; i < value.length; i++) {
              if (meta.tag === 8) u32(value[i]);
              else { let delta = value[i] - previous; previous = value[i]; while (delta >= 128) { bytes[offset++] = (delta & 127) | 128; delta = Math.floor(delta / 128); } bytes[offset++] = delta; }
              if ((i & 8191) === 8191) await checkpoint(options);
            }
          }
        })();
      }
      bytes[offset++] = 6; u32(Object.keys(value).length);
    }, options);
    if (offset !== size) fail('encode size changed');
    view.setUint32(16, await checksum(bytes, options), true);
    return { buffer: bytes.buffer, profile: { encodeMs: now() - started, binaryBytes: size, inputNumericBytes, numericArenaBytes: numericBytes, numericLists: typed.size, peakTrackedBufferBytes: size } };
  }

  async function decode(buffer, options = {}) {
    check(options);
    const started = now(), bytes = new Uint8Array(buffer), view = new DataView(buffer);
    if (bytes.length < HEADER || bytes[0] !== 66 || bytes[1] !== 67 || bytes[2] !== 73 || bytes[3] !== 49) fail('header');
    const numericBytes = view.getUint32(8, true), expectedNodes = view.getUint32(12, true);
    if (bytes.length !== view.getUint32(4, true) || bytes.length > limit(options) || numericBytes > limit(options) || expectedNodes > bytes.length - HEADER || view.getUint32(20, true)) fail('size');
    if (await checksum(bytes, options) !== view.getUint32(16, true)) fail('checksum');
    options.onAllocation?.(bytes.length + numericBytes, { stage: 'binary-decode', binaryBytes: bytes.length, numericArenaBytes: numericBytes });
    const arena = new ArrayBuffer(numericBytes), typed = [], stack = [], root = [], decodedSorted = new WeakSet();
    let offset = HEADER, arenaOffset = 0, nodes = 0, deadline = now() + 8;
    const need = count => { if (!Number.isSafeInteger(count) || count < 0 || count > bytes.length - offset) fail('truncated value'); };
    const u32 = () => { need(4); const result = view.getUint32(offset, true); offset += 4; return result; };
    const take = value => {
      const frame = stack[stack.length - 1];
      if (!frame) { if (root.length) fail('multiple roots'); root.push(value); return; }
      if (frame.array) { frame.value.push(value); frame.left--; }
      else if (frame.key === undefined) { if (typeof value !== 'string' || Object.hasOwn(frame.value, value)) fail('invalid object key'); frame.key = value; }
      else { Object.defineProperty(frame.value, frame.key, { value, enumerable: true, writable: true, configurable: true }); frame.key = undefined; frame.left--; }
    };
    while (offset < bytes.length) {
      while (stack.length && !stack[stack.length - 1].left) stack.pop();
      const tag = bytes[offset++]; let value, frame;
      if (++nodes > expectedNodes) fail('value count');
      if (tag <= 2) value = tag === 0 ? null : tag === 2;
      else if (tag === 10) value = undefined;
      else if (tag === 3) { need(8); value = view.getFloat64(offset, true); offset += 8; if (!Number.isFinite(value)) fail('nonfinite number'); }
      else if (tag === 4) {
        const count = u32(); need(count * 2); const pieces = [];
        for (let start = 0; start < count; start += 4096) {
          const end = Math.min(count, start + 4096), units = new Array(end - start);
          for (let i = start; i < end; i++) { units[i - start] = view.getUint16(offset, true); offset += 2; }
          pieces.push(String.fromCharCode(...units));
          if (start && (start & 32767) === 0) await checkpoint(options);
        }
        value = pieces.join('');
      } else if (tag === 5 || tag === 6) {
        const count = u32(); if (count > expectedNodes - nodes || count > bytes.length - offset) fail('container length');
        value = tag === 5 ? [] : {}; frame = { value, array: tag === 5, left: count, key: undefined };
      } else if (tag === 11) { const ref = u32(); if (ref >= typed.length) fail('typed reference'); value = typed[ref]; }
      else if (tag === 7 || tag === 8 || tag === 9) {
        const count = u32(), byteLength = count * (tag === 7 ? 1 : 4);
        if (byteLength > numericBytes - arenaOffset) fail('numeric arena overflow');
        value = tag === 7 ? new Uint8Array(arena, arenaOffset, count) : new Uint32Array(arena, arenaOffset, count);
        arenaOffset += align(byteLength); typed.push(value);
        if (tag === 7) {
          need(count);
          for (let start = 0; start < count; start += STEP) { const end = Math.min(count, start + STEP); value.set(bytes.subarray(offset, offset + end - start), start); offset += end - start; if (end < count) await checkpoint(options); }
        } else if (tag === 8) {
          need(byteLength); for (let i = 0; i < count; i++) { value[i] = u32(); if ((i & 8191) === 8191) await checkpoint(options); }
        } else {
          const encodedLength = u32(); need(encodedLength); const end = offset + encodedLength; let previous = -1;
          if (count > encodedLength) fail('delta count');
          // If the encoded size equals the item count, every delta must
          // occupy precisely one byte. Validate bytes and monotonic range
          // without running the general varint loop for millions of items.
          if (encodedLength === count) {
            for (let start = 0; start < count; start += 8192) {
              const stop = Math.min(start + 8192, count);
              for (let i = start; i < stop; i++) {
                const byte = bytes[offset++];
                if (byte >= 128) fail('truncated delta');
                previous += byte; value[i] = previous;
              }
              if ((start === 0 && bytes[end-count] === 0) || previous > 0xffffffff || previous < 0) fail('delta range');
              if (stop < count) await checkpoint(options);
            }
          } else {
            // Most dense catalogue postings use single-byte deltas. Keep the
            // common path branch-light, and validate longer varints explicitly.
            for (let i = 0; i < count; i++) {
              if (offset >= end) fail('truncated delta');
              let byte = bytes[offset++], delta = byte;
              if (byte >= 128) {
                delta = byte & 127;
                let shift = 7;
                for (;;) {
                  if (offset >= end) fail('truncated delta');
                  byte = bytes[offset++];
                  if (shift === 28 && byte > 16) fail('delta overflow');
                  delta += (byte & 127) * 2 ** shift;
                  if (byte < 128) { if (!byte) fail('noncanonical delta'); break; }
                  shift += 7;
                  if (shift > 28) fail('delta range');
                }
              }
              previous += delta;
              if (previous > 0xffffffff || previous < 0) fail('delta range');
              value[i] = previous;
              if ((i & 8191) === 8191) await checkpoint(options);
            }
          }
          if (offset !== end) fail('delta trailing bytes');
          decodedSorted.add(value);
        }
      } else fail('unknown type');
      take(value);
      if (frame?.left) { stack.push(frame); if (stack.length > 64) fail('nesting exceeds 64'); }
      if ((nodes & 511) === 0 || now() >= deadline) { await checkpoint(options); deadline = now() + 8; }
    }
    while (stack.length && !stack[stack.length - 1].left) stack.pop();
    if (stack.length || root.length !== 1 || nodes !== expectedNodes || arenaOffset !== numericBytes) fail('unfinished value');
    await validateSearchRecord(root[0], options, decodedSorted);
    return { record: root[0], arena, profile: { decodeMs: now() - started, binaryBytes: bytes.length, numericArenaBytes: numericBytes, numericLists: typed.length, peakTrackedBufferBytes: bytes.length + numericBytes } };
  }

  async function validateSearchRecord(record, options, decodedSorted = null) {
    if (!record || !Number.isInteger(record.bookCount) || record.bookCount < 0 || record.bookCount > 0xffffffff || !record.data) fail('search metadata');
    const data = record.data, dictionary = data.tokenDictionary || [], groups = [];
    if (!Array.isArray(dictionary)) fail('token dictionary');
    for (const key of ['fields', 'grams', 'shortGrams']) if (data[key] !== undefined) {
      if (!Array.isArray(data[key])) fail('field maps');
      for (const pair of data[key]) { if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string') fail('field entry'); groups.push([pair[1], key === 'fields' ? record.bookCount : dictionary.length]); }
    }
    for (const key of ['shortAnyBooks', 'editionGroups']) if (data[key] !== undefined) groups.push([data[key], record.bookCount]);
    let work = 0;
    const validated = new WeakMap();
    for (const [entries, upper] of groups) {
      if (!Array.isArray(entries)) fail('postings'); const seen = new Set();
      for (const pair of entries) {
        if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || seen.has(pair[0]) || !isU32(pair[1])) fail('posting entry');
        seen.add(pair[0]);
        const posting = pair[1];
        // A shared posting can occur under many grams. A successful check
        // with an equal or stricter upper bound proves every alias too.
        const priorBound = validated.get(posting);
        if (priorBound === undefined || priorBound > upper) {
          // Delta decode itself proved nonnegative monotonic values. The
          // maximum alone proves catalogue bounds; raw arrays still scan.
          if (decodedSorted?.has(posting)) {
            if (posting.length && posting[posting.length - 1] >= upper) fail('posting bounds/order');
            validated.set(posting, upper);
          } else {
            let previous = -1;
            for (let start = 0; start < posting.length; start += 8192) {
              const end = Math.min(start + 8192, posting.length);
              for (let i = start; i < end; i++) {
                const position = posting[i];
                if (position >= upper || position < previous) fail('posting bounds/order');
                previous = position;
              }
              work += end - start;
              if (work >= 8192) { await checkpoint(options); work = 0; }
            }
            validated.set(posting, upper);
          }
        }
        if (++work >= 512) { await checkpoint(options); work = 0; }
      }
    }
  }

  async function copyOwned(buffer, options) {
    if (!(buffer instanceof ArrayBuffer) || buffer.byteLength > limit(options)) fail('payload buffer');
    const source = new Uint8Array(buffer), target = new Uint8Array(buffer.byteLength);
    for (let start = 0; start < source.length; start += STEP) { target.set(source.subarray(start, start + STEP), start); if (start + STEP < source.length) await checkpoint(options); }
    return target.buffer;
  }

  async function transform(buffer, compression, options) {
    const stream = new Blob([buffer]).stream().pipeThrough(compression), reader = stream.getReader(), chunks = [];
    let bytes = 0;
    try {
      while (true) {
        check(options); const result = await reader.read(); if (result.done) break;
        bytes += result.value.byteLength; if (bytes > limit(options)) fail('expanded byte budget exceeded');
        chunks.push(result.value); await checkpoint(options);
      }
      const output = new Uint8Array(bytes); let offset = 0;
      for (const chunk of chunks) { output.set(chunk, offset); offset += chunk.byteLength; await checkpoint(options); }
      return output.buffer;
    } finally { try { await reader.cancel(); } catch (_) {} reader.releaseLock(); }
  }

  async function codecTask(message, options = {}) {
    if (message.mode === 'compress') {
      const started = now(), binaryBytes = message.buffer.byteLength;
      if (typeof CompressionStream !== 'function') return { buffer: message.buffer, storageFormat: FORMAT, profile: { compressionMs: 0, binaryBytes, peakTrackedBufferBytes: binaryBytes } };
      const compressed = await transform(message.buffer, new CompressionStream('gzip'), options);
      const useGzip = compressed.byteLength < binaryBytes;
      return { buffer: useGzip ? compressed : message.buffer, storageFormat: useGzip ? GZIP_FORMAT : FORMAT,
        profile: { compressionMs: now() - started, binaryBytes, payloadBytes: useGzip ? compressed.byteLength : binaryBytes, peakTrackedBufferBytes: binaryBytes + compressed.byteLength * 2 } };
    }
    let binary = message.buffer;
    const started = now();
    const legacy = message.storageFormat === 'gzip-json-v1';
    if (message.storageFormat === GZIP_FORMAT || legacy) {
      if (typeof DecompressionStream !== 'function') throw rebuildError('gzip decoding unavailable; rebuild this derived index');
      binary = await transform(binary, new DecompressionStream('gzip'), options);
    }
    const inflateMs = now() - started;
    if (legacy) {
      if (!options.allowLegacy) throw rebuildError('Legacy JSON decode requires a worker; rebuild this derived index');
      return decodeLegacy(binary, message.buffer.byteLength, inflateMs, options);
    }
    const decoded = await decode(binary, options);
    decoded.profile.inflateMs = inflateMs;
    decoded.profile.peakTrackedBufferBytes = Math.max(decoded.profile.peakTrackedBufferBytes + (binary === message.buffer ? 0 : message.buffer.byteLength), binary.byteLength * 2 + message.buffer.byteLength);
    return decoded;
  }

  async function decodeLegacy(binary, payloadBytes, inflateMs, options) {
    const started = now();
    const record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(binary), (_key, value) => {
      if (!value || typeof value.base64 !== 'string' || !value.__bookCatalogTypedArray) return value;
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.base64)) fail('legacy base64');
      const raw = atob(value.base64), bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      if (value.__bookCatalogTypedArray === 'u8') return bytes;
      if (value.__bookCatalogTypedArray === 'u32') { if (bytes.length % 4) fail('legacy uint32 alignment'); return new Uint32Array(bytes.buffer); }
      if (value.__bookCatalogTypedArray !== 'u32delta') fail('legacy typed-array tag');
      let count = 0;
      for (const byte of bytes) if (!(byte & 128)) count++;
      const positions = new Uint32Array(count);
      let at = 0, previous = -1;
      for (let i = 0; i < count; i++) {
        let delta = 0, factor = 1, done = false;
        for (let j = 0; j < 5; j++) {
          if (at === bytes.length) fail('legacy truncated delta'); const byte = bytes[at++];
          if (j === 4 && byte > 16) fail('legacy delta overflow');
          delta += (byte & 127) * factor;
          if (!(byte & 128)) { if (j && !byte) fail('legacy noncanonical delta'); done = true; break; } factor *= 128;
        }
        if (!done || previous + delta > 0xffffffff || previous + delta < 0) fail('legacy delta range');
        previous += delta; positions[i] = previous;
      }
      if (at !== bytes.length) fail('legacy truncated postings');
      return positions;
    });
    await validateSearchRecord(record, options);
    const arrays = new Map(); let numericBytes = 0;
    await walk(record, value => {
      if ((isU32(value) || isU8(value)) && !arrays.has(value)) { arrays.set(value, numericBytes); numericBytes += align(value.byteLength); if (numericBytes > limit(options)) fail('legacy numeric byte budget'); }
    }, options);
    const arena = new ArrayBuffer(numericBytes), replacements = new Map();
    for (const [original, offset] of arrays) {
      const copy = isU32(original) ? new Uint32Array(arena, offset, original.length) : new Uint8Array(arena, offset, original.length);
      for (let i = 0; i < original.length; i += 8192) { copy.set(original.subarray(i, i + 8192), i); await checkpoint(options); }
      replacements.set(original, copy);
    }
    await walk(record, value => {
      if (!value || typeof value !== 'object' || isU32(value) || isU8(value)) return;
      for (const key of Object.keys(value)) if (replacements.has(value[key])) value[key] = replacements.get(value[key]);
    }, options);
    arrays.clear(); replacements.clear();
    return { record, arena, profile: { legacyMigration: true, inflateMs, decodeMs: now() - started, legacyJsonBytes: binary.byteLength,
      numericArenaBytes: numericBytes, peakTrackedBufferBytes: payloadBytes + binary.byteLength * 2 + numericBytes * 2 } };
  }

  function workerSource() {
    return `const codec = (${catalogIndexCodecFactory.toString()})();
self.onmessage = async event => {
  try {
    const result = await codec.codecTask(event.data, { pause: () => Promise.resolve(), maxBytes: event.data.maxBytes, allowLegacy: true });
    const transfers = [...new Set([result.buffer || result.arena].filter(buffer => buffer && buffer.byteLength))];
    const profile = { ...result.profile, transferredBuffers: transfers.length, transferredBytes: transfers.reduce((n, b) => n + b.byteLength, 0) };
    const started = performance.now(); self.postMessage({ type: 'result', result }, transfers);
    profile.postMessageSynchronousMs = performance.now() - started;
    self.postMessage({ type: 'profile', profile });
  } catch (error) { self.postMessage({ type: 'error', message: String(error?.message || error), code: error?.code }); }
};`;
  }

  async function runWorker(message, options) {
    if (options.worker === false || typeof Worker !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return null;
    check(options);
    let worker, url, timer, abortListener;
    try {
      url = URL.createObjectURL(new Blob([workerSource()], { type: 'text/javascript' })); worker = new Worker(url);
      return await new Promise((resolve, reject) => {
        let result;
        const finish = (error, value) => { clearTimeout(timer); if (error) reject(error); else resolve(value); };
        abortListener = () => finish(abortError()); options.signal?.addEventListener('abort', abortListener, { once: true });
        worker.onmessage = event => {
          const data = event.data;
          if (data?.type === 'result') result = data.result;
          else if (data?.type === 'profile' && result) finish(null, { ...result, profile: { ...data.profile, execution: 'worker', inputTransferBytes: message.inputBytes } });
          else if (data?.type === 'error') finish(Object.assign(new Error(data.message), { code: data.code }));
        };
        worker.onerror = () => finish(new Error('index binary worker unavailable'));
        worker.onmessageerror = () => finish(new Error('index binary worker message failed'));
        timer = setTimeout(() => finish(new Error('index binary worker timeout')), options.timeoutMs ?? 120000);
        const bytes = message.buffer.byteLength; message.inputBytes = bytes;
        const started = now();
        try { worker.postMessage({ ...message, maxBytes: limit(options) }, [message.buffer]); }
        catch (error) { finish(error); }
        options.onTransfer?.({ direction: 'worker-input', buffers: 1, bytes, postMessageSynchronousMs: now() - started });
      });
    } catch (error) {
      check(options);
      if (error.code || error.name === 'AbortError') throw error;
      options.onWorkerFallback?.(error);
      return null;
    } finally {
      clearTimeout(timer); if (abortListener) options.signal?.removeEventListener('abort', abortListener);
      if (worker) { worker.onmessage = null; worker.onerror = null; worker.onmessageerror = null; try { worker.terminate(); } catch (_) {} }
      if (url) URL.revokeObjectURL(url);
    }
  }

  function envelope(record, result, profile) {
    const metadata = { ...record }; delete metadata.data;
    // compressedData is the existing storage payload field. FORMAT explicitly
    // means uncompressed binary; consumers must use storageFormat, never guess.
    return { ...metadata, storageFormat: result.storageFormat, compressedData: result.buffer, sizeBytes: result.buffer.byteLength,
      rawPayloadBytes: profile.binaryBytes, codecProfile: profile };
  }

  async function pack(record, options = {}) {
    if (isBinary(record)) return record;
    await validateSearchRecord(record, options);
    let encoded = await encode(record, options);
    const encodeProfile = encoded.profile;
    options.onAllocation?.(encoded.buffer.byteLength * 3, { stage: 'binary-compress', binaryBytes: encoded.buffer.byteLength });
    const workerTask = runWorker({ mode: 'compress', buffer: encoded.buffer }, options);
    let result = await (options.wait ? options.wait(workerTask) : workerTask);
    if (!result) {
      // A failed worker may already own the old bytes. Regenerate from the
      // untouched live index instead of retaining a second backup buffer.
      if (!encoded.buffer.byteLength) encoded = await encode(record, options);
      result = await codecTask({ mode: 'compress', buffer: encoded.buffer }, options);
      result.profile.execution = 'cooperative-fallback';
    }
    check(options);
    const profile = { ...encodeProfile, ...result.profile, codec: 'BCI1', operation: 'encode', outputBytes: result.buffer.byteLength,
      peakTrackedBufferBytes: Math.max(encodeProfile.peakTrackedBufferBytes, result.profile.peakTrackedBufferBytes), peakDefinition: 'Explicit binary payload buffers, including stream collection/copy upper bound; excludes borrowed live postings and JS object/string/native compressor memory. Not process RAM.' };
    options.onProfile?.(profile);
    return envelope(record, result, profile);
  }

  async function unpack(record, options = {}) {
    const legacy = record?.storageFormat === 'gzip-json-v1';
    if (!isBinary(record) && !legacy) return record;
    check(options);
    let result;
    const numericBytes = record.codecProfile?.numericArenaBytes || 0, binaryBytes = record.rawPayloadBytes || record.compressedData.byteLength;
    if (!Number.isSafeInteger(numericBytes) || numericBytes < 0 || numericBytes > limit(options) || !Number.isSafeInteger(binaryBytes) || binaryBytes < 0 || binaryBytes > limit(options)) fail('stored allocation metadata');
    options.onAllocation?.(record.compressedData.byteLength * 2 + Math.max(binaryBytes * 2, binaryBytes + numericBytes), { stage: 'binary-restore', binaryBytes, numericArenaBytes: numericBytes });
    if (options.worker !== false && typeof Worker === 'function') {
      const owned = await copyOwned(record.compressedData, options);
      const workerTask = runWorker({ mode: 'decode', buffer: owned, storageFormat: record.storageFormat }, options);
      result = await (options.wait ? options.wait(workerTask) : workerTask);
    }
    if (!result) {
      if (legacy) throw rebuildError('Legacy JSON worker unavailable; rebuild this derived index');
      result = await codecTask({ mode: 'decode', buffer: record.compressedData, storageFormat: record.storageFormat }, options); result.profile.execution = 'cooperative-fallback';
    }
    check(options);
    const retainedPayloadBytes = result.profile.execution === 'worker' ? record.compressedData.byteLength : 0;
    const profile = { ...result.profile, codec: 'BCI1', operation: 'decode', payloadBytes: record.compressedData.byteLength,
      retainedPayloadBytes, peakTrackedBufferBytes: result.profile.peakTrackedBufferBytes + retainedPayloadBytes,
      peakDefinition: 'Explicit input/binary/numeric buffers and stream collection upper bound; includes incoming payload whether borrowed or transferred, excludes JS object/string/native decompressor memory. Not process RAM.' };
    if (result.record.bookCount !== record.bookCount || result.record.key !== record.key || result.record.savedAt !== record.savedAt) fail('envelope mismatch');
    for (const key of ['indexSchemaVersion', 'normalizationVersion', 'sourceTitleLayout']) {
      if (record[key] !== undefined && record[key] !== result.record[key]) fail('envelope schema mismatch');
    }
    if (record.snapshot) for (const key of ['version', 'catalogRevision', 'catalogOrderRevision', 'overlayRevision', 'overlayOrderRevision', 'exclusionRevision']) {
      if (record.snapshot[key] !== result.record.snapshot?.[key]) fail('envelope snapshot mismatch');
    }
    options.onProfile?.(profile);
    return result.record;
  }
  return { FORMAT, GZIP_FORMAT, isBinary, encode, decode, pack, unpack, codecTask, workerSource, validateSearchRecord, checkpoint, rebuildError };
});
