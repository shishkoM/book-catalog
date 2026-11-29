'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSearchRuntime } = require('./helpers/search-runtime.cjs');

function storageHarness() {
  const records = new Map();
  let fail = false, writes = 0, transactions = 0, lastTransaction = null;
  const c = loadSearchRuntime({ extraExports: `
    persistHostBooksCache, persistCompleteCatalogCache, markHostBooksDirty, isCompleteCatalogCacheCurrent,
    setupStore(db) { openCatalogCache = async () => db; },
    cacheState() { return { stamp: hostBooksCacheStamp, signature: hostBooksCacheSignature, complete: hostBooksCacheIsComplete }; },
  ` });
  c.setupStore({ close() {}, transaction() {
    const staged = new Map();
    const tx = { error: null, objectStore: () => ({ put(record) { writes++; staged.set(record.key, structuredClone(record)); } }) };
    transactions++; lastTransaction = tx;
    queueMicrotask(() => {
      if (fail) { tx.error = new Error('quota'); tx.onabort?.(); return; }
      for (const [key, value] of staged) records.set(key, value);
      tx.oncomplete?.();
    });
    return tx;
  } });
  return { c, records, fail(value) { fail = value; }, stats: () => ({ writes, transactions, lastTransaction }) };
}

test('complete catalogue uses one payload and an atomic small fallback pointer', async () => {
  const h = storageHarness();
  const books = [{ id: '1', title: 'ספר ראשון', source: 'external', external: { provider: 'otzar' } }];
  h.c.state.hostBooks = books;
  assert.equal(await h.c.persistCompleteCatalogCache(books), true);
  assert.deepEqual(h.records.get('completeCatalog').books, books);
  assert.equal(h.records.get('hostBooks').ref, 'completeCatalog');
  assert.equal(h.records.get('hostBooks').books, undefined);
  assert.deepEqual(Array.from(h.records.get('catalogSummary').providers), ['otzar']);
  assert.equal(h.stats().transactions, 1);
  assert.equal(h.c.isCompleteCatalogCacheCurrent(books), true);
  const writes = h.stats().writes;
  await h.c.persistCompleteCatalogCache(books);
  assert.equal(h.stats().writes, writes, 'unchanged payload causes no write');
});

test('metadata timestamp changes persist even when the display signature is identical', async () => {
  const h = storageHarness();
  const books = [{ id: '1', title: 'ספר ראשון', _detailsFetchedAt: 'old' }];
  h.c.state.hostBooks = books;
  await h.c.persistCompleteCatalogCache(books);
  const before = h.c.cacheState();
  books[0]._detailsFetchedAt = 'new'; h.c.markHostBooksDirty(books);
  assert.equal(h.c.isCompleteCatalogCacheCurrent(books), false);
  await h.c.persistHostBooksCache(books);
  assert.equal(h.records.get('completeCatalog').books[0]._detailsFetchedAt, 'new');
  assert.equal(h.c.cacheState().signature, before.signature);
  assert.equal(h.c.cacheState().stamp, before.stamp);
  assert.equal(h.c.isCompleteCatalogCacheCurrent(books), true);
});

test('quota failure preserves last good catalogue and does not publish a new stamp', async () => {
  const h = storageHarness();
  const original = [{ id: '1', title: 'ישן' }];
  h.c.state.hostBooks = original;
  await h.c.persistCompleteCatalogCache(original);
  const before = h.c.cacheState(), saved = structuredClone([...h.records]);
  const next = [{ id: '2', title: 'חדש' }]; h.c.state.hostBooks = next;
  h.fail(true);
  assert.equal(await h.c.persistCompleteCatalogCache(next), false);
  assert.deepEqual([...h.records], saved);
  assert.equal(h.c.cacheState().stamp, before.stamp);
  assert.equal(h.c.cacheState().signature, before.signature);
  assert.equal(h.c.isCompleteCatalogCacheCurrent(next), false);
  h.fail(false);
  assert.equal(await h.c.persistCompleteCatalogCache(next), true);
  assert.deepEqual(h.records.get('completeCatalog').books, next);
});

test('partial host refresh leaves the complete last-good snapshot available', async () => {
  const h = storageHarness();
  const complete = [{ id: 'a', title: 'פנימי' }, { id: 'b', title: 'חיצוני', source: 'external', external: { provider: 'hebrewbooks' } }];
  h.c.state.hostBooks = complete; await h.c.persistCompleteCatalogCache(complete);
  const partial = [{ id: 'a', title: 'פנימי מעודכן' }];
  h.c.state.hostBooks = partial; await h.c.persistHostBooksCache(partial);
  assert.deepEqual(h.records.get('completeCatalog').books, complete);
  assert.deepEqual(h.records.get('hostBooks').books, partial);
  assert.equal(h.c.isCompleteCatalogCacheCurrent(partial), false);
});
