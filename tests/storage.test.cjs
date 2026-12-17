'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const sourceRoot = path.resolve(process.env.BOOK_CATALOG_TEST_ROOT || path.join(__dirname, '..'));
const { loadSearchRuntime } = require(path.join(sourceRoot, 'tests/helpers/search-runtime.cjs'));
const { createMemoryStore } = require('./helpers/memory-store.cjs');
const storeModule = require('../catalog-store.js');

// This exercises the production storage glue with atomic backend semantics.
// Actual IndexedDB transactions and cross-tab races are covered by Chromium.
function storageHarness(t, memory = createMemoryStore()) {
  const c = loadSearchRuntime({ file: path.join(sourceRoot, 'script.js'), extraExports: `
    persistHostBooksCache, persistCompleteCatalogCache, markHostBooksDirty, isCompleteCatalogCacheCurrent,
    persistPersonalFolderSettings, loadPersonalFolderSettings, loadCachedHostBooks, loadHostBooks, nativeProviderNeedsBaselineRecovery, withCatalogSourceRefresh, alignExternalProviderBaselines, adoptProviderBooks,
    prepareCatalogProviderSources, persistRefreshedCatalogSource, providerAlreadyDisplayed, mergeExternalProviderBooks,
    mockNativeLibraryFetch(rows) { fetchLibraryBooks = async () => rows; },
    installSdk(call) { sdkCall = call; },
    setupStore(backend, module) { BookCatalogRuntime.store = module; setCatalogStorageBackendForTests(backend); },
    providerStore() { return catalogStorageServices().store; },
    closeStore() { catalogSourceCoordinator?.dispose(); },
    cacheState() { return { stamp: hostBooksCacheStamp, signature: hostBooksCacheSignature, complete: hostBooksCacheIsComplete }; },
  `, setup: `
    // Optional background collection is outside these persistence assertions.
    scheduleCatalogGarbageCollection = () => {};
    if (typeof catalogHeavyScheduler === 'undefined') globalThis.catalogHeavyScheduler = { run: async () => null };
  ` });
  c.setupStore(memory.backend, storeModule);
  t.after(() => c.closeStore());
  return { c, ...memory, read: options => c.providerStore().read(options) };
}
const host = (id, title = `ספר ${id}`) => ({ id: String(id), title, source: 'library' });
const external = (id, provider) => ({ id: String(id), title: `חיצוני ${id}`, source: 'external', external: { provider } });

test('complete catalogue publishes immutable chunks and an atomic small fallback pointer', async t => {
  const h = storageHarness(t), books = [host(1), external(2, 'otzar')];
  h.c.state.hostBooks = books;
  assert.equal(await h.c.persistCompleteCatalogCache(books), true);
  const manifest = h.records.get('completeCatalog');
  assert.equal(manifest.version, 3); assert.equal(manifest.books, undefined);
  assert.deepEqual((await h.read()).books, books);
  assert.equal(h.records.get('hostBooks').ref, 'completeCatalog');
  assert.equal(h.records.get('hostBooks').books, undefined);
  assert.deepEqual(h.records.get('catalogSummary').providers, ['otzar']);
  const publication = h.commits.find(commit => commit.puts.includes('completeCatalog'));
  for (const key of ['completeCatalog', 'hostBooks', 'catalogSummary', 'catalogSourceRegistry']) assert.ok(publication.puts.includes(key));
  assert.equal(h.c.isCompleteCatalogCacheCurrent(h.c.state.hostBooks), true);
  const writes = h.stats().writes;
  assert.equal(await h.c.persistCompleteCatalogCache(h.c.state.hostBooks), true);
  assert.equal(h.stats().writes, writes, 'unchanged payload causes no write');
});

test('metadata timestamp changes persist in one dirty chunk while the snapshot signature stays valid', async t => {
  const h = storageHarness(t), books = Array.from({ length: 1030 }, (_, i) => ({ ...host(i), _detailsFetchedAt: 'old' }));
  h.c.state.hostBooks = books;
  assert.equal(await h.c.persistCompleteCatalogCache(books), true);
  const before = h.c.cacheState(), chunks = h.stats().chunkWrites;
  books[600]._detailsFetchedAt = 'new'; h.c.markHostBooksDirty(books, books[600]);
  assert.equal(h.c.isCompleteCatalogCacheCurrent(books), false);
  assert.equal(await h.c.persistHostBooksCache(books), true);
  assert.equal((await h.read()).books[600]._detailsFetchedAt, 'new');
  assert.equal(h.stats().chunkWrites - chunks, 1);
  assert.equal(h.c.cacheState().signature, before.signature);
  assert.equal(h.c.cacheState().stamp, before.stamp);
  assert.equal(h.c.isCompleteCatalogCacheCurrent(books), true);
});

test('quota during publication preserves the last-good catalogue and published stamp, then permits retry', async t => {
  const h = storageHarness(t), original = [host(1, 'ישן')];
  h.c.state.hostBooks = original;
  assert.equal(await h.c.persistCompleteCatalogCache(original), true);
  const before = h.c.cacheState(), manifest = structuredClone(h.records.get('completeCatalog'));
  const next = [host(2, 'חדש')]; h.c.state.hostBooks = next;
  h.setFailure(({ puts }) => puts.some(record => record.key === 'completeCatalog') ? new Error('quota') : null);
  assert.equal(await h.c.persistCompleteCatalogCache(next), false);
  assert.deepEqual(h.records.get('completeCatalog'), manifest);
  assert.deepEqual((await h.read()).books, original);
  assert.deepEqual(h.c.cacheState(), before);
  assert.equal(h.c.isCompleteCatalogCacheCurrent(h.c.state.hostBooks), false);
  h.setFailure(null);
  assert.equal(await h.c.persistCompleteCatalogCache(h.c.state.hostBooks), true);
  assert.deepEqual((await h.read()).books, next);
});

test('partial host refresh retains other providers and preserves the complete last-good manifest', async t => {
  const h = storageHarness(t), complete = [host('a', 'פנימי'), external('b', 'hebrewbooks')];
  h.c.state.hostBooks = complete; assert.equal(await h.c.persistCompleteCatalogCache(complete), true);
  const manifest = structuredClone(h.records.get('completeCatalog'));
  const partial = [host('a', 'פנימי מעודכן')];
  h.c.state.hostBooks = partial; assert.equal(await h.c.persistHostBooksCache(partial), true);
  assert.deepEqual(h.records.get('completeCatalog'), manifest);
  assert.deepEqual((await h.read()).books, complete);
  assert.deepEqual((await h.read({ preferComplete: false })).books, [...partial, complete[1]]);
  assert.equal(h.c.isCompleteCatalogCacheCurrent(h.c.state.hostBooks), false);
});

test('load adopts canonical provider order and persisted positional snapshot without rewriting chunks', async t => {
  const memory = createMemoryStore(), a = storageHarness(t, memory);
  a.c.state.hostBooks = [external(9, 'otzar'), host(1), external(8, 'hebrewbooks'), host(2)];
  assert.equal(await a.c.persistCompleteCatalogCache(a.c.state.hostBooks), true);
  const manifest = structuredClone(memory.records.get('completeCatalog')), writes = memory.stats().chunkWrites;
  assert.deepEqual(a.c.state.hostBooks.map(book => book.id), ['1', '2', '8', '9']);
  const b = storageHarness(t, memory); await b.c.loadCachedHostBooks();
  assert.deepEqual(b.c.state.hostBooks.map(book => book.id), ['1', '2', '8', '9']);
  assert.equal(b.c.isCompleteCatalogCacheCurrent(b.c.state.hostBooks), true);
  assert.equal(await b.c.persistCompleteCatalogCache(b.c.state.hostBooks), true);
  assert.equal(memory.stats().chunkWrites, writes);
  assert.deepEqual(memory.records.get('completeCatalog'), manifest);
});

test('stale view rebases a newly published other provider before committing its own source', async t => {
  const memory = createMemoryStore(), a = storageHarness(t, memory);
  a.c.state.hostBooks = [host(1)]; assert.equal(await a.c.persistCompleteCatalogCache(a.c.state.hostBooks), true);
  const b = storageHarness(t, memory); await b.c.loadCachedHostBooks();
  b.c.state.hostBooks = [...b.c.state.hostBooks, external(9, 'otzar')];
  assert.equal(await b.c.persistCompleteCatalogCache(b.c.state.hostBooks), true);
  a.c.state.hostBooks = [host(1, 'מעודכן')];
  assert.equal(await a.c.persistCompleteCatalogCache(a.c.state.hostBooks), true);
  assert.deepEqual((await a.read()).books.map(book => book.id), ['1', '9']);
  assert.equal((await a.read()).books[0].title, 'מעודכן');
});

test('stale same-source writer cannot overwrite a newer source or resurrect a cleared source', async t => {
  const memory = createMemoryStore(), a = storageHarness(t, memory);
  a.c.state.hostBooks = [host(1)]; assert.equal(await a.c.persistCompleteCatalogCache(a.c.state.hostBooks), true);
  const b = storageHarness(t, memory); await b.c.loadCachedHostBooks();
  a.c.state.hostBooks = [host(1, 'חדש')]; assert.equal(await a.c.persistCompleteCatalogCache(a.c.state.hostBooks), true);
  const lastGood = structuredClone(memory.records.get('completeCatalog'));
  b.c.state.hostBooks = [host(1, 'ישן')]; assert.equal(await b.c.persistCompleteCatalogCache(b.c.state.hostBooks), false);
  assert.deepEqual(memory.records.get('completeCatalog'), lastGood);
  memory.records.delete('catalogSourceLatest:otzaria');
  a.c.state.hostBooks[0].note = 'שינוי אחרי ניקוי'; a.c.markHostBooksDirty(a.c.state.hostBooks, a.c.state.hostBooks[0]);
  assert.equal(await a.c.persistCompleteCatalogCache(a.c.state.hostBooks), false);
  assert.equal(memory.records.has('catalogSourceLatest:otzaria'), false);
});

test('failed publication rolls back only its staged chunks and keeps prior catalogue', async t => {
  const h = storageHarness(t), original = [host(1, 'ישן')];
  h.c.state.hostBooks = original;
  assert.equal(await h.c.persistCompleteCatalogCache(original), true);
  const lastGood = structuredClone(h.records.get('completeCatalog'));
  const priorChunks = new Set([...h.records.keys()].filter(key => key.startsWith('catalogChunk:')));
  const next = Array.from({ length: 1200 }, (_, i) => host(i + 100, 'חדש'));
  h.c.state.hostBooks = next;
  h.setFailure(({ puts }) => puts.some(record => record.key === 'completeCatalog') ? new Error('quota') : null);
  assert.equal(await h.c.persistCompleteCatalogCache(next), false);
  assert.deepEqual(h.records.get('completeCatalog'), lastGood);
  assert.deepEqual(await h.read().then(record => record.books), original);
  assert.deepEqual(new Set([...h.records.keys()].filter(key => key.startsWith('catalogChunk:'))), priorChunks,
    'an unsuccessful attempt must not retain any newly staged chunks');
  h.setFailure(null);
  assert.equal(await h.c.persistCompleteCatalogCache(next), true);
  assert.deepEqual((await h.read()).books, next);
});

test('staging failure after one successful chunk removes incomplete chunks', async t => {
  const h = storageHarness(t), original = [host(1, 'קיים')];
  h.c.state.hostBooks = original;
  assert.equal(await h.c.persistCompleteCatalogCache(original), true);
  const chunks = new Set([...h.records.keys()].filter(key => key.startsWith('catalogChunk:')));
  let attempted = 0;
  h.setFailure(({ puts }) => {
    if (puts.some(record => record.key.startsWith('catalogChunk:')) && ++attempted === 2) {
      return new Error('simulated non-retryable storage failure');
    }
    return null;
  });
  const incoming = Array.from({ length: 1300 }, (_, i) => host(2000 + i));
  h.c.state.hostBooks = incoming;
  assert.equal(await h.c.persistCompleteCatalogCache(incoming), false);
  assert.deepEqual(new Set([...h.records.keys()].filter(key => key.startsWith('catalogChunk:'))), chunks);
  assert.deepEqual((await h.read()).books, original);
});

test('large catalogue preflight reclaims only orphaned chunks, never the published ones', async t => {
  const h = storageHarness(t);
  const saved = [host(1, 'קודם')];
  h.c.state.hostBooks = saved;
  assert.equal(await h.c.persistCompleteCatalogCache(saved), true);
  const published = [...h.records.keys()].filter(key => key.startsWith('catalogChunk:'));
  const orphan = 'catalogChunk:' + (Date.now() - 86400000) + ':abandoned-refresh:0';
  h.records.set(orphan, { key: orphan, version: 1, createdAt: Date.now() - 86400000, books: [host(99)] });
  h.c.state.hostBooks = Array.from({ length: 10010 }, (_, index) => host(index + 100));
  assert.equal(await h.c.persistCompleteCatalogCache(h.c.state.hostBooks), true);
  assert.equal(h.records.has(orphan), false, 'stale unreferenced chunk is removed before staging the large save');
  for (const key of published) assert.equal(h.records.has(key), true, 'last good chunks remain available for fallback');
  assert.equal((await h.read()).books.length, 10010);
});

test('quota publication retries once after cleanup and keeps last good data safe', async t => {
  const h = storageHarness(t);
  const original = [host(1)];
  h.c.state.hostBooks = original;
  assert.equal(await h.c.persistCompleteCatalogCache(original), true);
  const next = [host(2, 'אחרי התאוששות')];
  h.c.state.hostBooks = next;
  let publicationAttempts = 0;
  h.setFailure(({ puts }) => {
    if (puts.some(record => record.key === 'completeCatalog') && publicationAttempts++ === 0) {
      return Object.assign(new Error('storage quota exceeded'), { name: 'QuotaExceededError' });
    }
    return null;
  });
  assert.equal(await h.c.persistCompleteCatalogCache(next), true);
  assert.equal(publicationAttempts, 2, 'bounded retry after the first quota error');
  assert.deepEqual((await h.read()).books, next);
});

test('permanent quota failure never reports success or replaces the last good catalogue', async t => {
  const h = storageHarness(t);
  const original = [host(1, 'שמור')];
  h.c.state.hostBooks = original;
  assert.equal(await h.c.persistCompleteCatalogCache(original), true);
  const saved = structuredClone(h.records.get('completeCatalog'));
  const latest = [host(2, 'חדש')];
  h.c.state.hostBooks = latest;
  let attempts = 0;
  h.setFailure(({ puts }) => {
    if (puts.some(record => record.key === 'completeCatalog')) {
      attempts += 1;
      return Object.assign(new Error('permanent quota exceeded'), { name: 'QuotaExceededError' });
    }
    return null;
  });
  assert.equal(await h.c.persistCompleteCatalogCache(latest), false);
  assert.equal(attempts, 2, 'retry must not loop indefinitely');
  assert.deepEqual(h.records.get('completeCatalog'), saved);
  assert.deepEqual((await h.read()).books, original);
});

test('same-provider independent metadata edits rebase without replacing the newer title', async t => {
  const memory = createMemoryStore(), a = storageHarness(t, memory);
  a.c.state.hostBooks = [{ ...host(1, 'ראשון'), author: 'ישן', note: 'מקורי' }];
  assert.equal(await a.c.persistCompleteCatalogCache(a.c.state.hostBooks), true);
  const b = storageHarness(t, memory);
  await b.c.loadCachedHostBooks();
  a.c.state.hostBooks = [{ ...host(1, 'ראשון'), author: 'חדש', note: 'מקורי' }];
  assert.equal(await a.c.persistCompleteCatalogCache(a.c.state.hostBooks), true);
  b.c.state.hostBooks = [{ ...host(1, 'ראשון'), author: 'ישן', note: 'מקומי' }];
  assert.equal(await b.c.persistCompleteCatalogCache(b.c.state.hostBooks), true);
  assert.deepEqual((await b.read()).books, [{ ...host(1, 'ראשון'), author: 'חדש', note: 'מקומי' }]);
});

test('identical same-provider refresh adopts newer snapshot instead of perpetual stale error', async t => {
  const memory = createMemoryStore(), a = storageHarness(t, memory);
  a.c.state.hostBooks = [host(1, 'בסיס')];
  assert.equal(await a.c.persistCompleteCatalogCache(a.c.state.hostBooks), true);
  const b = storageHarness(t, memory);
  await b.c.loadCachedHostBooks();
  a.c.state.hostBooks = [host(1, 'מעודכן')];
  assert.equal(await a.c.persistCompleteCatalogCache(a.c.state.hostBooks), true);
  b.c.state.hostBooks = [host(1, 'מעודכן')];
  assert.equal(await b.c.persistCompleteCatalogCache(b.c.state.hostBooks), true);
  assert.equal((await b.read()).books[0].title, 'מעודכן');
});

test('independently added source rows are preserved when another view saves first', async t => {
  const memory = createMemoryStore(), a = storageHarness(t, memory);
  a.c.state.hostBooks = [external(1, 'otzar')];
  assert.equal(await a.c.persistCompleteCatalogCache(a.c.state.hostBooks), true);
  const b = storageHarness(t, memory);
  await b.c.loadCachedHostBooks();
  a.c.state.hostBooks = [external(1, 'otzar'), external(2, 'otzar')];
  assert.equal(await a.c.persistCompleteCatalogCache(a.c.state.hostBooks), true);
  b.c.state.hostBooks = [external(1, 'otzar'), external(3, 'otzar')];
  assert.equal(await b.c.persistCompleteCatalogCache(b.c.state.hostBooks), true);
  assert.deepEqual((await b.read()).books.map(book => String(book.id)), ['1', '2', '3']);
});

test('overlapping changes to the same title remain protected from accidental overwrite', async t => {
  const memory = createMemoryStore(), a = storageHarness(t, memory);
  a.c.state.hostBooks = [external(1, 'otzar')];
  assert.equal(await a.c.persistCompleteCatalogCache(a.c.state.hostBooks), true);
  const b = storageHarness(t, memory);
  await b.c.loadCachedHostBooks();
  a.c.state.hostBooks = [{ ...external(1, 'otzar'), title: 'הכותרת החדשה' }];
  assert.equal(await a.c.persistCompleteCatalogCache(a.c.state.hostBooks), true);
  const published = structuredClone(memory.records.get('completeCatalog'));
  b.c.state.hostBooks = [{ ...external(1, 'otzar'), title: 'שם אחר' }];
  assert.equal(await b.c.persistCompleteCatalogCache(b.c.state.hostBooks), false);
  assert.deepEqual(memory.records.get('completeCatalog'), published);
  assert.equal((await b.read()).books[0].title, 'הכותרת החדשה');
});

test('manual refresh never skips a loader merely because another view published a newer source', async t => {
  const memory = createMemoryStore(), first = storageHarness(t, memory);
  first.c.state.hostBooks = [external(1, 'otzar')];
  assert.equal(await first.c.persistCompleteCatalogCache(first.c.state.hostBooks), true);
  const second = storageHarness(t, memory);
  await second.c.loadCachedHostBooks();
  first.c.state.hostBooks = [external(1, 'otzar'), external(2, 'otzar')];
  assert.equal(await first.c.persistCompleteCatalogCache(first.c.state.hostBooks), true);
  let called = 0;
  await second.c.alignExternalProviderBaselines();
  await second.c.withCatalogSourceRefresh('otzar', async () => {
    called += 1;
    const store = await second.c.prepareCatalogProviderSources();
    store.replace('otzar', [...store.sources.get('otzar').books, external(3, 'otzar')], { complete: true });
    second.c.adoptProviderBooks(store);
    return true;
  }, { forceRefresh: true });
  assert.equal(called, 1, 'manual refresh must call the provider loader');
  assert.deepEqual((await second.read({ source: 'otzar' })).books.map(book => String(book.id)), ['1', '2', '3']);
  // A source refresh stores its provider first. The queue later publishes the
  // complete snapshot; only then should the default startup read change.
  assert.equal(await second.c.persistCompleteCatalogCache(second.c.state.hostBooks), true);
  assert.deepEqual((await second.read()).books.map(book => String(book.id)), ['1', '2', '3']);
});

test('interrupted external refresh without a shared baseline realigns and can then refresh twice', async t => {
  const memory = createMemoryStore(), first = storageHarness(t, memory);
  first.c.state.hostBooks = [external(1, 'otzar')];
  assert.equal(await first.c.persistCompleteCatalogCache(first.c.state.hostBooks), true);
  const second = storageHarness(t, memory);
  await second.c.loadCachedHostBooks();
  const store = second.c.providerStore();
  store.replace('otzar', [external(1, 'otzar'), external(88, 'otzar')]);
  second.c.adoptProviderBooks(store);
  first.c.state.hostBooks = [external(1, 'otzar'), external(2, 'otzar')];
  assert.equal(await first.c.persistCompleteCatalogCache(first.c.state.hostBooks), true);
  let loaderCount = 0;
  const refresh = async (bookId) => {
    await second.c.alignExternalProviderBaselines();
    const result = await second.c.withCatalogSourceRefresh('otzar', async () => {
      loaderCount++;
      const current = await second.c.prepareCatalogProviderSources();
      current.replace('otzar', [...current.sources.get('otzar').books, external(bookId, 'otzar')], { complete: true });
      second.c.adoptProviderBooks(current);
      return true;
    }, { forceRefresh: true });
    assert.equal(result, true);
  };
  await refresh(3);
  await refresh(4);
  assert.equal(loaderCount, 2);
  assert.deepEqual((await second.read({ source: 'otzar' })).books.map(book => String(book.id)), ['1', '2', '3', '4']);
  assert.equal(await second.c.persistCompleteCatalogCache(second.c.state.hostBooks), true);
  assert.deepEqual((await second.read()).books.map(book => String(book.id)), ['1', '2', '3', '4']);
  assert.equal(memory.records.has('catalogSourceLatest:otzar'), true);
});

test('a persisted external provider missing from in-memory catalogue is restored before a full refresh', async t => {
  const memory = createMemoryStore(), first = storageHarness(t, memory);
  first.c.state.hostBooks = [host(1), external(21, 'otzar')];
  assert.equal(await first.c.persistCompleteCatalogCache(first.c.state.hostBooks), true);
  const second = storageHarness(t, memory);
  // Reproduce a cold/partial view which retained only the host provider
  // while the external catalogue pointer remains committed in IndexedDB.
  second.c.state.hostBooks = [host(1)];
  const fixed = await second.c.alignExternalProviderBaselines();
  assert.equal(fixed, true);
  const restored = second.c.providerStore().source('otzar');
  assert.ok(restored, 'external provider restored from its persisted source pointer');
  assert.equal(restored.dirty, false);
  assert.equal(restored.baseRevision, memory.records.get('catalogSourceLatest:otzar').revision);
  let actualLoads = 0;
  const outcome = await second.c.withCatalogSourceRefresh('otzar', async () => {
    actualLoads += 1;
    const store = await second.c.prepareCatalogProviderSources();
    await store.compareAndReplace('otzar', [external(21, 'otzar'), external(22, 'otzar')], { complete: true });
    second.c.adoptProviderBooks(store);
    return true;
  }, { forceRefresh: true });
  assert.equal(outcome, true);
  assert.equal(actualLoads, 1);
  assert.deepEqual((await second.read({ source: 'otzar' })).books.map(book => String(book.id)), ['21', '22']);
});

test('baseline error identifies the provider instead of losing the source name', async t => {
  const memory = createMemoryStore(), first = storageHarness(t, memory);
  first.c.state.hostBooks = [external(1, 'otzar')];
  assert.equal(await first.c.persistCompleteCatalogCache(first.c.state.hostBooks), true);
  const second = storageHarness(t, memory);
  await second.c.loadCachedHostBooks();
  first.c.state.hostBooks = [external(1, 'otzar'), external(2, 'otzar')];
  assert.equal(await first.c.persistCompleteCatalogCache(first.c.state.hostBooks), true);
  const store = second.c.providerStore();
  store.replace('otzar', [external(777, 'otzar')]);
  // Discard the common baseline for this intentionally corrupted local state.
  const source = store.source('otzar'); source.baseBooks = null;
  second.c.adoptProviderBooks(store);
  assert.equal(await second.c.persistCompleteCatalogCache(second.c.state.hostBooks), false);
  assert.deepEqual((await second.read()).books.map(book => String(book.id)), ['1', '2']);
});

test('diagnostic: native Otzaria source without baseline restores after fresh SDK read', async t => {
  const memory = createMemoryStore(), first = storageHarness(t, memory);
  first.c.state.hostBooks = [host(1, 'שמור'), external(4, 'otzar')];
  assert.equal(await first.c.persistCompleteCatalogCache(first.c.state.hostBooks), true);
  const second = storageHarness(t, memory);
  await second.c.loadCachedHostBooks();
  const store = second.c.providerStore();
  store.replace('otzaria', [host(1, 'שמור'), host(2, 'חדש')]);
  store.source('otzaria').baseBooks = null;
  second.c.adoptProviderBooks(store);
  assert.equal(await second.c.nativeProviderNeedsBaselineRecovery(), true);
  // This reproduces a missing in-memory baseline. A normal commit can
  // sometimes reconcile an unchanged published revision automatically; the
  // important guarantee is that a fresh host load retains saved metadata.
  const before = structuredClone(memory.records.get('completeCatalog'));
  assert.equal(before.bookCount, 2);
  second.c.mockNativeLibraryFetch([host(1, 'שמור'), host(2, 'חדש')]);
  assert.equal(await second.c.loadHostBooks({ silent: true, deferCommit: true, forceSourceReload: true }), true);
  assert.equal((await second.read({ source: 'otzaria' })).books.length, 2);
  assert.equal((await second.read()).books.length, 2, 'old complete catalogue is preserved until final commit');
  assert.equal(await second.c.persistCompleteCatalogCache(second.c.state.hostBooks), true);
  assert.deepEqual((await second.read()).books.map(book => String(book.id)), ['1', '2', '4']);
  assert.equal(await second.c.persistCompleteCatalogCache(second.c.state.hostBooks), true);
});

test('a failed second native page never replaces a saved catalogue with the first page', async t => {
  const memory = createMemoryStore(), first = storageHarness(t, memory);
  const previous = [host(1, 'שמור'), external(2, 'otzar')];
  first.c.state.hostBooks = previous;
  assert.equal(await first.c.persistCompleteCatalogCache(previous), true);
  const h = storageHarness(t, memory);
  await h.c.loadCachedHostBooks();
  const manifest = structuredClone(h.records.get('completeCatalog'));
  let requests = 0;
  h.c.installSdk(async (method, args) => {
    assert.equal(method, 'library.getBooksPage');
    requests++;
    if (args.cursor) return { success: false, error: { code: 'error.timeout' } };
    return { books: [{ ...host(5), bookUid: 'id:5', type: 'text', categoryPath: '/הלכה' }], nextCursor: 'next' };
  });
  assert.equal(await h.c.loadHostBooks({ silent: true, deferCommit: true, forceSourceReload: true }), false);
  assert.equal(requests, 2);
  assert.deepEqual(h.records.get('completeCatalog'), manifest);
  assert.deepEqual((await h.read()).books, previous);
  assert.deepEqual(Array.from(h.c.state.hostBooks, b => b.title), previous.map(b => b.title));
});

test('native recovery rejects empty SDK result and leaves published books intact', async t => {
  const memory = createMemoryStore(), first = storageHarness(t, memory);
  first.c.state.hostBooks = [host(1, 'שמור')];
  assert.equal(await first.c.persistCompleteCatalogCache(first.c.state.hostBooks), true);
  const second = storageHarness(t, memory);
  await second.c.loadCachedHostBooks();
  const store = second.c.providerStore();
  store.replace('otzaria', [host(1, 'שמור'), host(2, 'לא שמור')]);
  store.source('otzaria').baseBooks = null;
  second.c.adoptProviderBooks(store);
  second.c.mockNativeLibraryFetch([]);
  assert.equal(await second.c.loadHostBooks({ silent: true, deferCommit: true, forceSourceReload: true }), false);
  assert.deepEqual((await second.read()).books, [host(1, 'שמור')]);
});

test('a native provider refresh commits independently of unbased dirty Otzar rows', async t => {
  const memory = createMemoryStore(), first = storageHarness(t, memory);
  first.c.state.hostBooks = [host(1, 'ספרים קודמים'), external(20, 'otzar')];
  assert.equal(await first.c.persistCompleteCatalogCache(first.c.state.hostBooks), true);
  const originalManifest = structuredClone(memory.records.get('completeCatalog'));
  const other = storageHarness(t, memory);
  await other.c.loadCachedHostBooks();
  const store = other.c.providerStore();
  store.replace('otzar', [external(20, 'otzar'), external(21, 'otzar')]);
  store.source('otzar').baseBooks = null;
  other.c.adoptProviderBooks(store);
  assert.equal(await other.c.nativeProviderNeedsBaselineRecovery(), false);
  other.c.mockNativeLibraryFetch([host(1, 'ספרים קודמים'), host(2, 'ספר נוסף')]);
  assert.equal(await other.c.loadHostBooks({ silent: true, deferCommit: true, forceSourceReload: true }), true,
    'native source refresh must not attempt to persist dirty Otzar rows');
  assert.deepEqual(memory.records.get('completeCatalog'), originalManifest,
    'the last complete catalogue stays published until a successful queue-level commit');
  assert.deepEqual((await other.read({ source: 'otzaria' })).books.map(book => String(book.id)), ['1', '2']);
  assert.deepEqual((await other.read({ source: 'otzar' })).books.map(book => String(book.id)), ['20']);
  // Complete snapshot publication requires resolving the external provider
  // first, without discarding the newly refreshed native source.
  const savedOtzar = await other.read({ source: 'otzar' });
  store.replace('otzar', savedOtzar.books, { complete: true, descriptor: savedOtzar.descriptor });
  other.c.adoptProviderBooks(store);
  assert.equal(await other.c.persistCompleteCatalogCache(other.c.state.hostBooks), true);
  assert.deepEqual((await other.read()).books.map(book => String(book.id)), ['1', '2', '20']);
});

test('source-only commits leave unrelated dirty sources and full manifest untouched', async t => {
  const memory = createMemoryStore(), first = storageHarness(t, memory);
  first.c.state.hostBooks = [host(1), external(20, 'otzar')];
  assert.equal(await first.c.persistCompleteCatalogCache(first.c.state.hostBooks), true);
  const expected = structuredClone(memory.records.get('completeCatalog'));
  const other = storageHarness(t, memory);
  await other.c.loadCachedHostBooks();
  const store = other.c.providerStore();
  store.replace('otzar', [external(20, 'otzar'), external(21, 'otzar')]);
  store.source('otzar').baseBooks = null;
  store.replace('otzaria', [host(1), host(2)]);
  other.c.adoptProviderBooks(store);
  assert.equal(await other.c.persistRefreshedCatalogSource('otzaria'), true);
  assert.deepEqual(memory.records.get('completeCatalog'), expected);
  assert.equal(store.source('otzar').dirty, true);
  assert.equal(store.source('otzaria').dirty, false);
  assert.deepEqual((await other.read({ source: 'otzaria' })).books.map(book => String(book.id)), ['1', '2']);
});

test('native merge skips empty baselines and cooperative dedupe preserves first occurrence and precedence', async () => {
  const c=loadSearchRuntime({extraExports:'mergeCachedHostMetadata, deduplicateBooks, deduplicateBooksAsync,'});
  const fresh=[{bookUid:'a',title:'חדש',author:''},{bookUid:'a',title:'duplicate'},{bookUid:'b',title:'ב',author:'מפורש'}];
  assert.equal(await c.mergeCachedHostMetadata(fresh,[]),fresh);
  const persisted=[{bookUid:'a',author:'מחבר שמור',_detailsFetchedAt:'1'},{bookUid:'b',author:'ישן'}];
  const interrupted=[{bookUid:'a',author:'לא להחליף',topics:'נושא',_detailsFetchedAt:'2'}];
  assert.equal(await c.mergeCachedHostMetadata(fresh,persisted),fresh);
  await c.mergeCachedHostMetadata(fresh,interrupted);
  assert.equal(fresh[0].author,'מחבר שמור'); assert.equal(fresh[0].topics,'נושא');
  assert.equal(fresh[0]._detailsFetchedAt,'2'); assert.equal(fresh[2].author,'מפורש');
  const rows=await c.deduplicateBooksAsync(fresh);
  assert.deepEqual(Array.from(rows),Array.from(c.deduplicateBooks(fresh)));
  assert.equal(rows[0],fresh[0]); assert.equal(rows[1],fresh[2]);
});

test('large branch assembly does not spread a catalogue into function arguments', async () => {
  const c=loadSearchRuntime({extraExports:'fetchLibraryBooks,',
    setup:`sdkCall=async (method,args)=> method === 'library.getBooksPage' ?
      {success:false,error:{code:'error.unknown_method'}} : args.includeBooks ? {books:[]} : {categories:[{path:'/big'}]};
      extractBooks=async () => Array.from({length:140000},(_,i)=>({bookUid:String(i)}));`});
  const rows=await c.fetchLibraryBooks();
  assert.equal(rows.length,140000); assert.equal(rows[0].bookUid,'0'); assert.equal(rows.at(-1).bookUid,'139999');
});

test('Otzar display revision migrates identical rows without rewriting book chunks and is persisted atomically', async t => {
  const h = storageHarness(t);
  h.c.state.hostBooks = [host(1), external(2, 'otzar')];
  assert.equal(await h.c.persistCompleteCatalogCache(h.c.state.hostBooks), true);
  assert.equal(h.c.providerAlreadyDisplayed('otzar'), false);
  const old = (await h.read({ source: 'otzar' })).descriptor;
  await h.c.mergeExternalProviderBooks('otzar', [external(2, 'otzar')], { renderNow: false, persist: false, formatRevision: 1 });
  assert.equal(h.c.providerAlreadyDisplayed('otzar'), false, 'uncommitted revision must not be accepted');
  assert.equal(await h.c.persistRefreshedCatalogSource('otzar'), true);
  assert.equal(h.c.providerAlreadyDisplayed('otzar'), true);
  assert.equal(h.records.get('catalogSummary').sourceFormats.otzar, null, 'summary still describes the last complete manifest');
  const next = (await h.read({ source: 'otzar' })).descriptor;
  assert.equal(next.formatRevision, 1);
  assert.deepEqual(next.chunks, old.chunks);
  assert.equal(await h.c.persistCompleteCatalogCache(h.c.state.hostBooks), true);
  assert.equal(h.records.get('catalogSummary').sourceFormats.otzar, 1);
  const other = storageHarness(t, h);
  await other.c.loadCachedHostBooks();
  assert.equal(other.c.providerAlreadyDisplayed('otzar'), true);
});

test('failed Otzar migration preserves the previous revision and is retried after reopening', async t => {
  const h = storageHarness(t);
  h.c.state.hostBooks = [host(1), external(2, 'otzar')];
  assert.equal(await h.c.persistCompleteCatalogCache(h.c.state.hostBooks), true);
  const original = h.records.get('completeCatalog');
  await h.c.mergeExternalProviderBooks('otzar', [{ ...external(2, 'otzar'), title: 'ספר – חלק ב' }], { renderNow: false, persist: false, formatRevision: 1 });
  h.setFailure(({ puts }) => puts.some(row => row.key === 'catalogSourceLatest:otzar') ? new Error('storage offline') : null);
  assert.equal(await h.c.persistRefreshedCatalogSource('otzar'), false);
  h.setFailure(null);
  assert.deepEqual(h.records.get('completeCatalog'), original);
  const reopened = storageHarness(t, h);
  await reopened.c.loadCachedHostBooks();
  assert.equal(reopened.c.providerAlreadyDisplayed('otzar'), false);
  assert.equal(reopened.c.state.hostBooks.find(b => b.source === 'external').title, external(2, 'otzar').title);
});

test('source lock does not allow an old Otzar descriptor to skip the requested migration', async t => {
  const h = storageHarness(t);
  h.c.state.hostBooks = [host(1), external(2, 'otzar')];
  assert.equal(await h.c.persistCompleteCatalogCache(h.c.state.hostBooks), true);
  const other = storageHarness(t, h);
  await other.c.loadCachedHostBooks();
  h.c.state.hostBooks = [host(1), external(2, 'otzar'), external(3, 'otzar')];
  assert.equal(await h.c.persistCompleteCatalogCache(h.c.state.hostBooks), true);
  let loaded = 0;
  await other.c.withCatalogSourceRefresh('otzar', async () => {
    loaded++;
    await other.c.mergeExternalProviderBooks('otzar', [external(2,'otzar'), external(3,'otzar')], { renderNow: false, persist: false, formatRevision: 1 });
  });
  assert.equal(loaded, 1);
  assert.equal(other.c.providerAlreadyDisplayed('otzar'), true);
});

test('personal exclusions survive restart without evicting books or masking other sources on the same path', async t => {
  const memory = createMemoryStore(), first = storageHarness(t, memory);
  let pageReads = 0, settings = null;
  const sdk = async (method, args) => {
    if (method==='storage.get') return structuredClone(settings);
    if (method==='storage.set') { settings=structuredClone(args.value); return true; }
    assert.equal(method, 'library.getBooksPage');
    pageReads++;
    return {nextCursor:null,books:['user','library','attached','user'].map((source,i)=>({
      id:i+1,source,bookUid:'uid'+i,type:'pdf',title:'ספר '+i,attachedDatabase:source==='attached'?{displayName:'מאגר'}:null,
      categoryPath: i===3?'/אישי/גלוי':'/אישי/מוחרג/פנימי'
    }))};
  };
  const hide = {'אישי / מוחרג':{selected:true,ignore:true,showFolder:false}};
  first.c.installSdk(sdk);
  await first.c.persistPersonalFolderSettings(hide);
  assert.equal(await first.c.loadHostBooks({silent:true,deferCommit:true,forceSourceReload:true}), true);
  const ids = rows=>Array.from(rows,b=>b.bookUid);
  const all = ['uid0','uid1','uid2','uid3'];
  assert.deepEqual(ids((await first.read({source:'otzaria'})).books),all);
  assert.deepEqual(ids(first.c.combinedBooks()),all.slice(1));
  await first.c.persistCompleteCatalogCache(first.c.state.hostBooks);
  const next = storageHarness(t, memory);
  next.c.installSdk(sdk);
  await next.c.loadCachedHostBooks();
  await next.c.loadPersonalFolderSettings();
  assert.deepEqual(ids(next.c.combinedBooks()),all.slice(1));
  await next.c.persistPersonalFolderSettings({});
  assert.deepEqual(ids(next.c.combinedBooks()),all);
  assert.equal(pageReads,1);
  assert.deepEqual(ids((await next.read()).books),all);
});
