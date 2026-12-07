'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSearchRuntime } = require('./helpers/search-runtime.cjs');
const tick = () => new Promise(resolve => setTimeout(resolve, 5));
function runtime() { return loadSearchRuntime({ extraExports: `catalogHeavyScheduler, catalogMemoryBudget,
  syncCatalogMemoryBudget, runCatalogHeavyTask, runIndexStorageCodecTask, acquireCatalogHeavyOperation,
  createCatalogWeakMemo, sortValue, authorTitleSetGroup, editionGroupKey, accountStoredIndexMemory,
  findBooksForAuthorDirect, findBooksForTopicDirect,
  setAuthorGeneration(value) { authorDialogGeneration = value; },
  memoStats() { return [sortCache.stats(), authorTitleSetCache.stats(), editionGroupKeyCache.stats()]; },
  setBusy(value) { searchInProgress = value; },
  fieldOwner(field) { return fieldSearchIndexCaches.get(field); },
  seedRelatedEntries(count) { for (let i = 0; i < count; i++) relatedFilterCache.set(String(i), { books: [], bytes: 1 }); relatedFilterCacheBytes = count; },
  relatedSize() { return relatedFilterCache.size; },
  seedBaseAndLookup(books) { unfilteredViewCache = { source: books, key: unfilteredViewKey(), books }; numericQueryViewCache = { source: books, rows: books, viewKey: unfilteredViewKey(), estimateMemoryBytes: 80 * 1024 * 1024 }; },
  lookup() { return numericQueryViewCache; },
` }); }

test('production heavy-operation lease yields to search while a worker is pending and settles on release', async () => {
  const c = runtime();
  const lease = await c.acquireCatalogHeavyOperation('Excel', { priority: 0 });
  const order = []; let resolveWorker;
  const waiting = lease.wait(new Promise(resolve => { resolveWorker = resolve; }));
  await c.runCatalogHeavyTask('search:test', async task => { order.push('search'); await task.checkpoint(); }, { optional: false, priority: 10 });
  resolveWorker('decoded'); assert.equal(await waiting, 'decoded');
  lease.accountMemory(1024); assert.ok(c.catalogMemoryBudget.stats().pinnedBytes >= 1024);
  lease.release(); await tick();
  assert.equal(c.catalogHeavyScheduler.stats().retained, 0);
  assert.equal(c.catalogMemoryBudget.stats().pinnedBytes, 0);
  assert.deepEqual(order, ['search']); c.catalogHeavyScheduler.dispose();
});

test('production nested codec context reuses its owning job instead of deadlocking', async () => {
  const c = runtime();
  const value = await c.runCatalogHeavyTask('restore:test', task => c.runIndexStorageCodecTask('nested', async nested => {
    assert.equal(nested, task); await nested.checkpoint(); return 9;
  }, { task }), { optional: false });
  assert.equal(value, 9); assert.equal(c.catalogHeavyScheduler.stats().peakRetained, 1);
  c.catalogHeavyScheduler.dispose();
});

test('teardown releases an acquired operation even when its caller has not released it', async () => {
  const c = runtime(), lease = await c.acquireCatalogHeavyOperation('pending');
  lease.accountMemory(2048); c.catalogHeavyScheduler.dispose(); await tick();
  assert.equal(lease.signal.aborted, true);
  assert.equal(c.catalogMemoryBudget.stats().pinnedBytes, 0);
  assert.equal(c.catalogHeavyScheduler.stats().retained, 0);
});

test('shared production budget evicts across full/field caches and exact fallback remains correct', async () => {
  const c = runtime(), books = c.setBooks([{ id: 'a', title: 'alpha' }, { id: 'b', title: 'beta' }]);
  c.state.refreshSettings.showEditions = false;
  const full = await c.build(books), field = await c.buildFieldSearchIndex('title', books, 0);
  full.estimateMemoryBytes = 90 * 1024 * 1024; field.estimateMemoryBytes = 90 * 1024 * 1024;
  c.setIndex(books, full); c.syncCatalogMemoryBudget();
  c.setFieldIndex('title', books, field); c.syncCatalogMemoryBudget();
  assert.equal(c.getIndexOwner().index, null, 'the older full index yields space to the requested field index');
  assert.equal(c.fieldOwner('title').index, field);
  assert.ok(c.catalogMemoryBudget.stats().bytes <= 128 * 1024 * 1024);
  assert.deepEqual(Array.from(c.filteredBooks(books, 'alpha'), book => book.id), ['a']);
  c.catalogHeavyScheduler.dispose();
});

test('active production queries pin only the indexes they actually lease', async () => {
  const c = runtime(), books = c.setBooks([{ id: 'a', title: 'alpha' }]);
  const full = await c.build(books), field = await c.buildFieldSearchIndex('title', books, 0);
  full.estimateMemoryBytes = field.estimateMemoryBytes = 80 * 1024 * 1024;
  const releaseFull = c.catalogMemoryBudget.pin('index:search'), releaseField = c.catalogMemoryBudget.pin('index:field:title');
  c.setBusy(true); c.setIndex(books, full); c.setFieldIndex('title', books, field); c.syncCatalogMemoryBudget();
  assert.equal(c.catalogMemoryBudget.stats().overBudget, true);
  assert.ok(c.catalogMemoryBudget.stats().pinnedBytes >= 160 * 1024 * 1024);
  releaseFull(); releaseField(); c.setBusy(false); c.syncCatalogMemoryBudget();
  assert.equal(c.catalogMemoryBudget.stats().overBudget, false);
  assert.ok(c.catalogMemoryBudget.stats().evictions > 0); c.catalogHeavyScheduler.dispose();
});

test('the production entry cap is shared rather than independently available to every category', () => {
  const c = runtime(); c.seedRelatedEntries(20001); c.syncCatalogMemoryBudget();
  assert.equal(c.relatedSize(), 0);
  assert.ok(c.catalogMemoryBudget.stats().entries <= 20000); c.catalogHeavyScheduler.dispose();
});


test('per-book weak memos account overwritten values and release their counters on delete and clear', () => {
  const c = runtime(), memo = c.createCatalogWeakMemo('test:memo'), book = {};
  const value = new Map([['title', 'one']]); memo.set(book, value);
  const first = memo.stats().estimatedBytes;
  value.set('publisher', 'a long retained normalized publisher'); memo.set(book, value);
  assert.equal(memo.stats().entries, 1); assert.ok(memo.stats().estimatedBytes > first);
  assert.equal(memo.get(book), value);
  assert.equal(memo.delete(book), true); assert.equal(memo.delete(book), false);
  assert.equal(memo.stats().entries, 0); assert.equal(memo.stats().estimatedBytes, 0);
  memo.set(book, null); assert.equal(memo.has(book), true); assert.equal(memo.get(book), null);
  memo.clear(); assert.equal(memo.has(book), false); assert.equal(memo.stats().estimatedBytes, 0);
  c.catalogHeavyScheduler.dispose();
});

test('sort and edition weak memos are byte-budgeted as aggregate owners', () => {
  const c = runtime(), books = c.setBooks(Array.from({ length: 11000 }, (_, i) => ({ id: String(i), title: `Title ${i}`, author: 'Author' })));
  for (const book of books) { c.sortValue(book, 'title'); c.editionGroupKey(book); }
  assert.ok(c.memoStats().reduce((sum, stats) => sum + stats.entries, 0) > 20000);
  c.syncCatalogMemoryBudget();
  assert.ok(c.catalogMemoryBudget.stats().entries <= 20000);
  assert.ok(c.memoStats().reduce((sum, stats) => sum + stats.entries, 0) > 20000, 'weak entries are not independent cache owners');
  assert.ok(c.catalogMemoryBudget.stats().bytes <= 128 * 1024 * 1024);
  assert.equal(c.sortValue(books[0], 'title'), 'Title 0');
  assert.ok(c.editionGroupKey(books[0]).includes('title 0'));
  c.catalogHeavyScheduler.dispose();
});

test('no-index related fallbacks own foreground CPU turns, sort exactly and discard a closed dialog', async () => {
  const c = runtime(), books = c.setBooks(Array.from({ length: 5101 }, (_, i) => ({
    id: String(i), title: String(i).padStart(5, '0'), author: i % 2 === 0 ? 'בדיקה' : 'אחר',
    additionalAuthors: i % 5 === 0 ? 'בדיקה' : '', topics: i % 3 === 0 ? 'הלכה' : 'אחר'
  })).reverse());
  const authors = await c.findBooksForAuthorDirect('בדיקה', 0);
  const topics = await c.findBooksForTopicDirect('הלכה', 0);
  assert.deepEqual(Array.from(authors, book => book.id), Array.from(books).filter(book => Number(book.id) % 2 === 0 || Number(book.id) % 5 === 0).reverse().map(book => book.id));
  assert.deepEqual(Array.from(topics, book => book.id), Array.from(books).filter(book => Number(book.id) % 3 === 0).reverse().map(book => book.id));
  assert.ok(c.catalogHeavyScheduler.stats().checkpoints > 0);
  assert.equal(c.catalogHeavyScheduler.stats().retained, 0);
  const stale = c.findBooksForAuthorDirect('בדיקה', 0); c.setAuthorGeneration(1);
  assert.equal((await stale).length, 0); assert.ok(c.catalogHeavyScheduler.stats().cancelled > 0);
  c.catalogHeavyScheduler.dispose();
});


test('memory accounting does not coalesce same-time serialized records from different snapshots', async () => {
  const c = runtime(), first = { key: 'searchIndex', version: 10, savedAt: 1, snapshot: { catalogRevision: 'a' }, data: { values: new Uint32Array(4) } },
    second = { ...first, snapshot: { catalogRevision: 'b' }, data: { values: new Uint32Array(8) } };
  const result = await Promise.all([c.accountStoredIndexMemory(first, { optional: false }), c.accountStoredIndexMemory(second, { optional: false })]);
  assert.equal(result[0], first); assert.equal(result[1], second);
  assert.ok(second.estimateMemoryBytes > first.estimateMemoryBytes);
  c.catalogHeavyScheduler.dispose();
});

test('superseded paused catalogue task releases all actual memory pins', async () => {
  const c = runtime(); let current = true, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const task = c.runCatalogHeavyTask('obsolete:query', async ctx => {
    ctx.accountMemory(300 * 1024 * 1024); entered(); await ctx.checkpoint();
  }, { optional: false, isCurrent: () => current });
  await ready;
  current = false;
  await assert.rejects(task, { name: 'AbortError' });
  assert.equal(c.catalogMemoryBudget.stats().pinnedBytes, 0);
  assert.equal(c.catalogHeavyScheduler.stats().retained, 0);
  c.catalogHeavyScheduler.dispose();
});

test('shared grouped search results charge only new arrays while the base remains retained', async () => {
  const c = loadSearchRuntime({ extraExports: 'prepareExactSearchResults, catalogRowsMemoryBytes, catalogQueryRowsMemoryBytes, catalogMemoryBudget, syncCatalogMemoryBudget, catalogHeavyScheduler,' });
  c.state.refreshSettings.showEditions = true;
  const books = c.setBooks(Array.from({length:12000}, (_,i)=>({id:String(i),title:'הלכה '+Math.floor(i/3),author:'מחבר',type:'pdf'})));
  const base = c.filteredBooks(books,''); c.setBase(books,base);
  const rows = await c.prepareExactSearchResults(books,'הלכה',c.setQuery('הלכה'));
  assert.equal(rows.length,base.length);
  assert.ok(c.catalogQueryRowsMemoryBytes(rows) < c.catalogRowsMemoryBytes(rows)/20);
  c.syncCatalogMemoryBudget();
  c.catalogMemoryBudget.track('test:pressure',{bytes:128*1024*1024,entries:1});
  assert.ok(c.catalogMemoryBudget.stats().bytes<=128*1024*1024);
  assert.equal(c.filteredBooks(books,''),base,'memory pressure must not discard the current browsing model');
  c.catalogHeavyScheduler.dispose();
});

test('ordinary titles avoid negative special-group memos without changing pointed-path grouping', () => {
  const c=runtime();
  for(let i=0;i<10000;i++) assert.equal(c.authorTitleSetGroup({path:'הלכות / שבת '+i}),null);
  assert.equal(c.memoStats()[1].entries,0);
  const book={path:'שו״ת גאונִים איגרות',repository:'unofficialbooks',author:'רבי ישראל'};
  const special=c.authorTitleSetGroup(book);
  assert.equal(special?.kind,'author-title-set');
  assert.equal(c.authorTitleSetGroup(book),special);
  c.catalogHeavyScheduler.dispose();
});
