'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { getEventListeners } = require('node:events');

const source = fs.readFileSync(path.join(__dirname, '../script.js'), 'utf8');
const record = () => ({ key: 'topics', version: 3, savedAt: 12, bookCount: 4,
  snapshot: { version: 1, catalogRevision: 'a' }, indexSchemaVersion: 1, normalizationVersion: 1,
  entries: [['הלכה', Uint32Array.of(0, 2)]] });

function harness(mode = 'success') {
  const workers = [], timers = new Map(), urls = new Set(), logs = [], posts = [];
  let sequence = 0, revoked = 0, fallbackCalls = 0;
  class Worker {
    constructor(url) {
      if (mode === 'blocked') throw new Error('CSP denied worker');
      this.url = url; this.terminated = 0; workers.push(this);
    }
    postMessage(value, transfer = []) {
      posts.push({ value, transfer });
      const received = structuredClone(value, { transfer });
      if (mode === 'posterror') throw new Error('post failed');
      queueMicrotask(() => {
        if (mode === 'error') this.onerror?.(new Error('worker failed'));
        else if (mode === 'messageerror') this.onmessageerror?.({});
        else if (mode === 'reportederror') this.onmessage?.({ data: { ok: false, error: 'invalid data' } });
        else if (mode === 'timeout') { for (const callback of [...timers.values()]) callback(); }
        else if (mode === 'success') this.onmessage?.({ data: received instanceof ArrayBuffer
          ? { ok: true, value: record() }
          : { ok: true, compressedData: new ArrayBuffer(7), rawPayloadBytes: 20 } });
      });
    }
    terminate() { this.terminated++; }
  }
  const context = vm.createContext({ ArrayBuffer, Uint8Array, Uint32Array, Blob, Response, TextEncoder, TextDecoder, atob, btoa,
    CompressionStream: function () { fallbackCalls++; throw new Error('unexpected compression fallback'); },
    DecompressionStream: function () { fallbackCalls++; throw new Error('unexpected decompression fallback'); },
    Worker, URL: { createObjectURL() { const url = `blob:test-${++sequence}`; urls.add(url); return url; }, revokeObjectURL(url) { urls.delete(url); revoked++; } },
    setTimeout(callback) { const id = ++sequence; timers.set(id, callback); return id; }, clearTimeout(id) { timers.delete(id); },
    diagLog(name, detail) { logs.push({ name, detail }); }, searchDiagNow: () => 0,
    clean: value => String(value || ''), normalizeText: value => value, canonicalTopicKey: value => value, normalizeAuthorKey: value => value,
    AUTHOR_PREFIXES: [], AUTHOR_SUFFIXES: [], AUTHOR_MINOR_SUFFIXES: [] });
  const start = source.indexOf('  function uint8ToBase64('), end = source.indexOf('  function scheduleIndexRecordCompression(', start);
  assert.ok(start > 0 && end > start);
  vm.runInContext(source.slice(start, end) + '\nglobalThis.api={compressIndexRecordInWorker,decompressIndexRecordInWorker,compressIndexRecord,decompressIndexRecord};', context);
  return { ...context.api, workers, timers, urls, logs, posts, get revoked() { return revoked; }, get fallbackCalls() { return fallbackCalls; } };
}
function invoke(h, operation, options, publicApi = false) {
  const value = record();
  if (operation === 'compress') return h[publicApi ? 'compressIndexRecord' : 'compressIndexRecordInWorker'](value, options);
  value.storageFormat = 'gzip-json-v1'; value.compressedData = Uint8Array.of(1, 2, 3).buffer;
  return h[publicApi ? 'decompressIndexRecord' : 'decompressIndexRecordInWorker'](value, 'topics', options);
}
function cleaned(h, signals = []) {
  assert.equal(h.timers.size, 0); assert.equal(h.urls.size, 0);
  for (const worker of h.workers) {
    assert.equal(worker.terminated, 1);
    assert.equal(worker.onmessage, null); assert.equal(worker.onerror, null); assert.equal(worker.onmessageerror, null);
  }
  for (const signal of signals) assert.equal(getEventListeners(signal, 'abort').length, 0);
}

test('generic gzip workers release the scheduler slot and clean success/error/timeout ownership', async () => {
  for (const operation of ['compress', 'decompress']) for (const mode of ['success', 'error', 'messageerror', 'reportederror', 'posterror', 'timeout', 'blocked']) {
    const h = harness(mode), controller = new AbortController(); let waits = 0;
    const task = { signal: controller.signal, wait(promise) { waits++; return promise; }, isCurrent: () => true };
    const result = await invoke(h, operation, { task });
    assert.equal(waits, 1, `${operation}/${mode} must wait through its explicit owner`);
    assert.equal(Boolean(result), mode === 'success');
    cleaned(h, [controller.signal]); assert.equal(h.revoked, 1);
    if (h.posts.length) {
      const post = h.posts[0];
      assert.equal(post.transfer.length, operation === 'compress' ? 0 : 1);
      if (operation === 'compress') assert.equal(post.value.entries[0][1].byteLength, 8, 'live postings stay attached');
      else assert.equal(post.value.byteLength, 0, 'only the owned compressed copy is transferred');
    }
  }
});

test('both explicit and scheduler signals abort pending gzip work without starting a fallback', async () => {
  for (const operation of ['compress', 'decompress']) for (const cancelOwner of ['explicit', 'task']) {
    const h = harness('stalled'), explicit = new AbortController(), owner = new AbortController(); let waits = 0;
    const pending = invoke(h, operation, { signal: explicit.signal, task: { signal: owner.signal, wait(promise) { waits++; return promise; } } }, true);
    const lateMessage = h.workers[0].onmessage;
    (cancelOwner === 'explicit' ? explicit : owner).abort();
    await assert.rejects(pending, error => error.name === 'AbortError');
    lateMessage({ data: { ok: true, value: record() } });
    assert.equal(waits, 1); assert.equal(h.fallbackCalls, 0); assert.equal(h.logs.length, 0);
    cleaned(h, [explicit.signal, owner.signal]);
  }
});

test('pre-aborted and stale gzip owners create no resource or fallback', async () => {
  for (const operation of ['compress', 'decompress']) for (const mode of ['signal', 'stale']) {
    const h = harness(), controller = new AbortController(); controller.abort();
    const options = mode === 'signal' ? { signal: controller.signal } : { task: { isCurrent: () => false } };
    await assert.rejects(invoke(h, operation, options, true), error => error.name === 'AbortError');
    assert.equal(h.workers.length, 0); assert.equal(h.revoked, 0); assert.equal(h.fallbackCalls, 0); cleaned(h);
  }
});

test('scheduler wait cancellation settles an abandoned worker promise and removes all handlers', async () => {
  for (const operation of ['compress', 'decompress']) {
    const h = harness('stalled'), controller = new AbortController();
    const task = { signal: controller.signal, wait() { return Promise.reject(Object.assign(new Error('owner cancelled'), { name: 'AbortError' })); } };
    await assert.rejects(invoke(h, operation, { task }, true), error => error.name === 'AbortError');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(h.fallbackCalls, 0); assert.equal(h.logs.length, 0); cleaned(h, [controller.signal]);
  }
});

test('stored-memory estimates cannot deduplicate different snapshots, saves or codec schemas', async () => {
  const start = source.indexOf('  function accountStoredIndexMemory('), end = source.indexOf('  function runIndexStorageCodecTask(', start);
  const keys = [], owner = {};
  const context = vm.createContext({ BookCatalogRuntime: { work: { estimateBytes: async () => 24 } }, catalogTaskCheckpoint: async () => {},
    runCatalogHeavyTask(key, work, options) { keys.push(key); assert.equal(options.task, owner); return work({}); } });
  vm.runInContext(source.slice(start, end) + '\nglobalThis.account = accountStoredIndexMemory;', context);
  const base = record();
  for (const change of [{}, { version: 4 }, { savedAt: 13 }, { snapshot: { ...base.snapshot, catalogRevision: 'b' } }, { indexSchemaVersion: 2 }, { normalizationVersion: 2 }, {}]) {
    assert.equal((await context.account({ ...base, ...change }, { task: owner })).estimateMemoryBytes, 24);
  }
  assert.equal(new Set(keys.slice(0, 6)).size, 6); assert.equal(keys[0], keys[6]);
});
