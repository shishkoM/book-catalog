'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Worker: NodeWorker } = require('node:worker_threads');
const { gzipSync } = require('node:zlib');
const { getEventListeners } = require('node:events');
const codec = require('../catalog-index-codec.js');
const { loadSearchRuntime } = require('./helpers/search-runtime.cjs');
const { generateFixture } = require('../scripts/generate-fixture.cjs');

function fixture(count = 100) {
  const shared = Uint32Array.from({ length: Math.ceil(count / 2) }, (_, i) => i * 2);
  return { key: 'searchIndex', version: 9, savedAt: 1234, bookCount: count, pluginReleaseVersion: '0.1.0',
    sourceTitleLayout: 1, indexSchemaVersion: 1, normalizationVersion: 1,
    snapshot: { version: 1, catalogRevision: 'catalog-a', catalogOrderRevision: 'order-a', overlayRevision: 'manual-a', overlayOrderRevision: 'manual-order-a', exclusionRevision: 'folders-a' },
    arbitraryFutureMetadata: { text: 'ניקוד: שַׁעֲרֵי\ud800', number: 0, enabled: true, absent: undefined },
    data: { tokenDictionary: ['תורה', 'הלכה', 'בדיקה'],
      fields: [['title', [['תורה', shared], ['הלכה', Uint32Array.of(1, 3)]]]],
      grams: [['title', [['תור', Uint32Array.of(0)], ['לכה', Uint32Array.of(1)]]]],
      shortGrams: [['title', [['ה', Uint32Array.of(0, 1, 2)]]]],
      shortAnyBooks: [['ת', shared]], editionGroups: [['קבוצה', Uint32Array.of(0, 2)]],
      futureEmptyList: [], futureBytes: Uint8Array.of(0, 255, 128), shortIndexSavedAt: 9876 } };
}
const pause = () => Promise.resolve();

function workerHarness(mode = 'normal') {
  const source = fs.readFileSync(path.join(__dirname, '../catalog-index-codec.js'), 'utf8');
  const blobs = new Map(), workers = [], transfers = [], revoked = [];
  let sequence = 0;
  class BrowserWorker {
    constructor(url) {
      if (mode === 'blocked') throw new Error('CSP denied Blob worker');
      this.closed = false; this.queued = []; workers.push(this);
      if (mode === 'stalled' || mode === 'failed') return;
      this.ready = blobs.get(url).text().then(source => {
        if (this.closed) return;
        this.native = new NodeWorker(`const {parentPort}=require('node:worker_threads');globalThis.self=globalThis;self.postMessage=(value,transfer)=>parentPort.postMessage(value,transfer);${source}\nparentPort.on('message',data=>self.onmessage({data}));`, { eval: true });
        this.native.on('message', data => this.onmessage?.({ data }));
        this.native.on('error', error => this.onerror?.(error));
        for (const item of this.queued) this.native.postMessage(item.value, item.transfers);
        this.queued.length = 0;
      });
    }
    postMessage(value, list) {
      const bytes = list.reduce((sum, buffer) => sum + buffer.byteLength, 0);
      transfers.push({ buffers: list.length, unique: new Set(list).size, bytes });
      const owned = structuredClone(value, { transfer: list });
      if (mode === 'failed') { queueMicrotask(() => this.onerror?.(new Error('worker failed after transfer'))); return; }
      if (mode === 'stalled') return;
      const item = { value: owned, transfers: [owned.buffer] };
      if (this.native) this.native.postMessage(item.value, item.transfers); else this.queued.push(item);
    }
    terminate() { this.closed = true; this.native?.terminate(); this.queued.length = 0; }
  }
  const context = vm.createContext({ Blob, Response, CompressionStream, DecompressionStream, TextEncoder, TextDecoder,
    ArrayBuffer, Uint8Array, Uint32Array, DataView, AbortController, performance, setTimeout, clearTimeout, atob, btoa,
    Worker: BrowserWorker, URL: { createObjectURL(blob) { const url = `blob:codec-${++sequence}`; blobs.set(url, blob); return url; }, revokeObjectURL(url) { blobs.delete(url); revoked.push(url); } } });
  vm.runInContext(source, context);
  return { api: context.BookCatalogIndexCodec, workers, transfers, revoked, blobs };
}

test('BCI1 preserves numeric postings, aliases, UTF-16 keys and extensible snapshot metadata', async () => {
  const record = fixture(1000), original = record.data.fields[0][1][0][1];
  const encoded = await codec.encode(record, { pause });
  assert.equal(Buffer.from(encoded.buffer).subarray(0, 4).toString(), 'BCI1');
  const decoded = await codec.decode(encoded.buffer, { pause });
  assert.deepEqual(decoded.record, record);
  assert.equal(decoded.record.data.shortAnyBooks[0][1], decoded.record.data.fields[0][1][0][1]);
  assert.equal(decoded.record.data.fields[0][1][0][1].buffer, decoded.record.data.grams[0][1][0][1].buffer, 'decoded lists share one arena');
  assert.equal(original.byteLength, 2000, 'encoding never detaches live postings');
  assert.ok(encoded.profile.binaryBytes > 0 && decoded.profile.numericArenaBytes > 0);
});

test('full and short storage roundtrip cooperatively without JSON/base64 and preserve data for migration', async () => {
  let yields = 0;
  for (const short of [false, true]) {
    const record = fixture();
    if (short) { record.key = 'searchIndexShort'; record.version = 1; record.data = { shortAnyBooks: record.data.shortAnyBooks }; }
    const packed = await codec.pack(record, { worker: false, pause: async () => { yields++; } });
    assert.ok(codec.isBinary(packed));
    assert.deepEqual(packed.snapshot, record.snapshot);
    assert.equal(packed.data, undefined, 'stored envelope must not retain a duplicate graph');
    assert.deepEqual(await codec.unpack(packed, { worker: false, pause }), record);
    assert.equal(packed.codecProfile.execution, 'cooperative-fallback');
    assert.equal(packed.sizeBytes, packed.compressedData.byteLength);
  }
  assert.ok(yields > 0);
});

test('binary decoder rejects corruption, hostile allocation sizes, invalid postings and mismatched envelope', async () => {
  const record = fixture(), encoded = await codec.encode(record, { pause });
  for (const corrupt of [
    bytes => bytes.subarray(0, bytes.length - 1),
    bytes => { bytes[40] ^= 1; return bytes; },
    bytes => { new DataView(bytes.buffer).setUint32(8, 0xffffffff, true); return bytes; },
    bytes => { new DataView(bytes.buffer).setUint32(20, 1, true); return bytes; },
  ]) {
    const bytes = corrupt(new Uint8Array(encoded.buffer.slice(0)));
    await assert.rejects(codec.decode(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), { pause }), /Invalid/);
  }
  const invalid = fixture(); invalid.data.fields[0][1][0][1][0] = 500;
  await assert.rejects(codec.pack(invalid, { pause }), /bounds\/order/);
  const packed = await codec.pack(record, { worker: false, pause });
  await assert.rejects(codec.unpack({ ...packed, savedAt: 2 }, { worker: false, pause }), /envelope mismatch/);
  await assert.rejects(codec.decode(encoded.buffer, { pause, maxBytes: 32 }), /budget|size/);
});

test('cooperative encode/decode cancel without publishing or changing source buffers', async () => {
  const record = fixture(100000), original = record.data.fields[0][1][0][1].slice();
  const controller = new AbortController(); let yields = 0;
  await assert.rejects(codec.encode(record, { signal: controller.signal, pause: async () => { if (++yields === 2) controller.abort(); } }), error => error.name === 'AbortError');
  assert.deepEqual(record.data.fields[0][1][0][1], original);
  const encoded = await codec.encode(record, { pause });
  let current = true;
  await assert.rejects(codec.decode(encoded.buffer, { isCurrent: () => current, pause: async () => { current = false; } }), error => error.name === 'AbortError');
});

test('shared allocation budget can refuse packing before allocating an owned output', async () => {
  const record = fixture(), source = record.data.shortAnyBooks[0][1].slice();
  let requested = 0;
  await assert.rejects(codec.pack(record, { pause, onAllocation(bytes) { requested = bytes; throw new Error('shared memory budget'); } }), /shared memory budget/);
  assert.ok(requested > 0); assert.deepEqual(record.data.shortAnyBooks[0][1], source);
});

test('codec scheduler identities separate snapshots, schemas and saves while preserving an explicit parent task', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../script.js'), 'utf8');
  const start = source.indexOf('  async function runGeneralIndexStorageTask('), end = source.indexOf('  async function compressIndexRecord(', start);
  const keys = [], parent = { owner: 1 };
  const context = vm.createContext({ BookCatalogIndexCodec: { pack: async record => record }, diagLog() {}, delay: pause,
    runIndexStorageCodecTask(key, work, options) { keys.push(key); assert.equal(options.task, parent); return work({}); } });
  vm.runInContext(source.slice(start, end) + '\nglobalThis.run = runGeneralIndexStorageTask;', context);
  const record = fixture();
  await context.run(record, 'pack', { task: parent });
  await context.run({ ...record, snapshot: { ...record.snapshot, catalogRevision: 'different' } }, 'pack', { task: parent });
  await context.run({ ...record, savedAt: record.savedAt + 1 }, 'pack', { task: parent });
  await context.run({ ...record, normalizationVersion: 2 }, 'pack', { task: parent });
  await context.run(record, 'pack', { task: parent });
  assert.equal(new Set(keys.slice(0, 4)).size, 4); assert.equal(keys[0], keys[4]);
});

test('real worker messages transfer only owned buffers, use one output arena and report clone/byte metrics', async () => {
  const h = workerHarness(), record = fixture(10000), original = record.data.fields[0][1][0][1], profiles = [];
  const packed = await h.api.pack(record, { pause, onProfile: profile => profiles.push(profile) });
  const storedLength = packed.compressedData.byteLength;
  const restored = await h.api.unpack(packed, { pause, onProfile: profile => profiles.push(profile) });
  assert.deepEqual(restored, record);
  assert.equal(original.byteLength, 20000);
  assert.equal(packed.compressedData.byteLength, storedLength, 'saved payload stays usable after a restore');
  assert.equal(h.workers.length, 2);
  assert.ok(h.workers.every(worker => worker.closed));
  assert.equal(h.blobs.size, 0);
  assert.ok(h.transfers.every(item => item.buffers === 1 && item.unique === 1));
  assert.ok(profiles.every(profile => profile.execution === 'worker' && profile.transferredBuffers === 1 && profile.postMessageSynchronousMs >= 0));
  assert.equal(profiles[1].transferredBytes, profiles[1].numericArenaBytes);
});

test('blocked or failed worker falls back cooperatively without detaching live query buffers', async () => {
  for (const mode of ['blocked', 'failed']) {
    const h = workerHarness(mode), record = fixture(500), original = record.data.fields[0][1][0][1].slice();
    let yields = 0;
    const packed = await h.api.pack(record, { pause: async () => { yields++; } });
    const restored = await h.api.unpack(packed, { pause });
    assert.deepEqual(structuredClone(restored), structuredClone(record));
    assert.deepEqual(record.data.fields[0][1][0][1], original);
    assert.ok(yields > 0);
    assert.ok(h.workers.every(worker => worker.closed)); assert.equal(h.blobs.size, 0);
  }
});

test('pending worker cancellation and timeout remove handlers/listeners, terminate and revoke', async () => {
  for (const reason of ['cancel', 'timeout']) {
    const h = workerHarness('stalled'), controller = new AbortController();
    const pending = h.api.pack(fixture(), { signal: controller.signal, pause, timeoutMs: 5,
      onTransfer() { if (reason === 'cancel') controller.abort(); } });
    if (reason === 'cancel') await assert.rejects(pending, error => error.name === 'AbortError');
    else assert.ok(codec.isBinary(await pending), 'timeout safely regenerates owned bytes for fallback');
    assert.ok(h.workers.every(worker => worker.closed && worker.onmessage === null));
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0); assert.equal(h.blobs.size, 0);
  }
});

test('compatible legacy gzip/JSON migrates lazily through worker; blocked worker requests controlled rebuild', async () => {
  const record = fixture();
  // JSON cannot preserve undefined; it never appeared in legacy metadata.
  delete record.arbitraryFutureMetadata.absent;
  const json = JSON.stringify(record, (_key, value) => value instanceof Uint32Array ? { __bookCatalogTypedArray: 'u32', base64: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') } : value instanceof Uint8Array ? { __bookCatalogTypedArray: 'u8', base64: Buffer.from(value).toString('base64') } : value);
  const bytes = gzipSync(json), legacy = { key: record.key, version: record.version, bookCount: record.bookCount, savedAt: record.savedAt,
    snapshot: record.snapshot, storageFormat: 'gzip-json-v1', compressedData: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
  const h = workerHarness(), profiles = [];
  const decoded = await h.api.unpack(legacy, { pause, onProfile: profile => profiles.push(profile) });
  assert.deepEqual(decoded, record);
  assert.equal(profiles[0].legacyMigration, true);
  const migrated = await h.api.pack(decoded, { pause });
  assert.ok(codec.isBinary(migrated));
  assert.deepEqual(await h.api.unpack(migrated, { pause }), record);
  for (const worker of [false, undefined]) {
    const blocked = worker === false ? codec : workerHarness('blocked').api;
    await assert.rejects(blocked.unpack(legacy, { pause, worker }), error => error.code === 'catalog_index_rebuild_required');
  }
});

test('a real built search index restores from binary with identical query membership and order', async () => {
  const c = loadSearchRuntime(); c.state.refreshSettings.showEditions = false;
  const books = c.setBooks(generateFixture({ count: 500, seed: 7 })), index = await c.build(books);
  const queries = ['zzzz_catalog_absent_92831', 'א', 'הלכה', 'מחבר:יעקב', 'חסר:הוצאה', 'שנה:1900-1999'];
  const ids = rows => Array.from(rows, book => book.id);
  const expected = queries.map(query => ids(c.filteredBooks(books, query)));
  const record = { key: 'searchIndex', version: 9, bookCount: books.length, savedAt: 100,
    pluginReleaseVersion: index.pluginReleaseVersion, sourceTitleLayout: index.sourceTitleLayout,
    snapshot: index.snapshot, indexSchemaVersion: index.indexSchemaVersion, normalizationVersion: index.normalizationVersion,
    data: c.serializeSearchIndex(index, books) };
  const packed = await codec.pack(record, { worker: false, pause });
  const decoded = await codec.unpack(packed, { worker: false, pause });
  const restored = await c.restoreSearchIndexRecord(books, decoded);
  assert.ok(restored); c.setIndex(books, restored);
  for (let i = 0; i < queries.length; i++) assert.deepEqual(ids(c.filteredBooks(books, queries[i])), expected[i], queries[i]);
});

test('dense delta decoding covers all varint widths and uint32 maximum', async () => {
  const lists=[Uint32Array.of(0,0,127,255,16639,2113791,270549247,4294967295),Uint32Array.from({length:100000},(_,i)=>i)];
  const record={bookCount:0xffffffff,key:'test', data:{futureLists:lists}};
  const encoded=await codec.encode(record,{pause});
  const result=await codec.decode(encoded.buffer,{pause});
  assert.deepEqual(result.record,record);
});
