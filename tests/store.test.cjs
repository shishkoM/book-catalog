'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createProviderStore, createCoordinator } = require('../catalog-store.js');
const { createMemoryStore } = require('./helpers/memory-store.cjs');
const row = (id, provider = 'otzaria', title = `ספר ${id}`) => ({ id: String(id), provider, title, _detailsFetchedAt: 'old' });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function makeStore(h, label, extra = {}) {
  let revision = 0;
  return createProviderStore({ backend: h.backend, sourceKey: book => book.provider, identity: book => book.id,
    equals: (a, b) => JSON.stringify(a) === JSON.stringify(b), chunkSize: 2,
    newRevision: () => `${label}-${++revision}`, ...extra });
}
async function loadStore(h, label) {
  const store = makeStore(h, label), record = await store.read();
  if (record) store.ingest(record.books, { descriptors: record.descriptors, complete: record.complete });
  return store;
}
const save = (store, revision = 1, options = {}) => store.save({ snapshot: { revision: String(revision) }, savedAt: `2026-01-01T00:00:${String(revision).padStart(2, '0')}Z`, ...options });

test('immutable provider manifest round-trips in canonical order without startup hashing', async () => {
  const h = createMemoryStore(), a = makeStore(h, 'a');
  const input = [row(4, 'otzar'), row(1), row(3, 'hebrewbooks'), row(2)];
  const canonical = a.ingest(input);
  assert.deepEqual(canonical.map(book => book.id), ['1', '2', '3', '4']);
  await save(a);
  assert.equal(h.records.get('completeCatalog').version, 3);
  assert.equal(h.records.get('completeCatalog').books, undefined);
  assert.equal(h.records.get('hostBooks').ref, 'completeCatalog');
  let compared = 0;
  const b = makeStore(h, 'b', { equals() { compared++; return true; } });
  const loaded = await b.read(); b.ingest(loaded.books, { descriptors: loaded.descriptors });
  assert.deepEqual(b.books(), canonical); assert.equal(compared, 0, 'load/adopt does not hash or compare every payload');
  assert.equal(b.source('otzar').descriptor.revision, a.source('otzar').descriptor.revision);
  assert.deepEqual((await b.read({ source: 'hebrewbooks' })).books, [row(3, 'hebrewbooks')]);
  const writes = h.stats().writes; assert.equal((await save(b)).written, false); assert.equal(h.stats().writes, writes);
});

test('dirty metadata writes only its chunk; other chunks and provider snapshots retain their keys', async () => {
  const h = createMemoryStore(), a = makeStore(h, 'a');
  const input = [...Array.from({ length: 6 }, (_, i) => row(i)), row(10, 'otzar'), row(11, 'otzar')];
  a.ingest(input); await save(a);
  const first = a.source('otzaria').descriptor, external = a.source('otzar').descriptor, writes = h.stats().chunkWrites;
  input[2]._detailsFetchedAt = 'new'; a.dirty(input[2]); await save(a, 2);
  const second = a.source('otzaria').descriptor;
  assert.equal(h.stats().chunkWrites - writes, 1);
  assert.equal(second.chunks[0].key, first.chunks[0].key); assert.notEqual(second.chunks[1].key, first.chunks[1].key); assert.equal(second.chunks[2].key, first.chunks[2].key);
  assert.equal(a.source('otzar').descriptor, external);
  assert.equal((await a.read()).books.find(book => book.id === '2')._detailsFetchedAt, 'new');
});

test('replacement reuses equal row identities and chunks, but reorder/membership changes cannot reuse wrong data', async () => {
  const h = createMemoryStore(), a = makeStore(h, 'a');
  a.ingest(Array.from({ length: 6 }, (_, i) => row(i))); await save(a);
  const before = a.source('otzaria').descriptor, rows = a.source('otzaria').books;
  const incoming = structuredClone(rows); incoming[4].title = 'עדכון';
  await a.compareAndReplace('otzaria', incoming); const writes = h.stats().chunkWrites; await save(a, 2);
  const after = a.source('otzaria').descriptor;
  assert.equal(h.stats().chunkWrites - writes, 1); assert.equal(incoming[0], rows[0]);
  assert.deepEqual(after.chunks.slice(0, 2), before.chunks.slice(0, 2));
  const reordered = [...a.source('otzaria').books]; [reordered[0], reordered[4]] = [reordered[4], reordered[0]];
  await a.compareAndReplace('otzaria', reordered); const reorderedWrites = h.stats().chunkWrites; await save(a, 3);
  assert.equal(h.stats().chunkWrites - reorderedWrites, 2);
  assert.deepEqual((await a.read()).books.map(book => book.id), reordered.map(book => book.id));
});

test('whole-source dirty markers rewrite uncertain in-place edits, while completion-only changes reuse all chunks', async () => {
  const h = createMemoryStore(), a = makeStore(h, 'a');
  a.ingest([row(0), row(1), row(2)], { complete: false }); await save(a);
  const writes = h.stats().chunkWrites;
  assert.equal(await a.compareAndReplace('otzaria', [...a.books()], { complete: true }), false);
  await save(a, 2); assert.equal(h.stats().chunkWrites, writes);
  await a.compareAndReplace('otzaria', [...a.books()], { complete: false });
  await save(a, 2); assert.equal(a.source('otzaria').descriptor.complete, false);
  assert.equal(h.stats().chunkWrites, writes);
  a.books()[0].title = 'שינוי לא ממופה'; a.dirty(); await save(a, 3);
  assert.equal(h.stats().chunkWrites, writes + 2);
  assert.equal((await a.read()).books[0].title, 'שינוי לא ממופה');
});

test('adopting another combined array preserves the committed base and explicitly empty providers survive reload', async () => {
  const h = createMemoryStore(), a = makeStore(h, 'a'); a.ingest([row(0), row(1), row(2)]); await save(a);
  const writes = h.stats().chunkWrites;
  a.ingest([...a.books()]); await save(a, 2); assert.equal(h.stats().chunkWrites, writes);
  a.replace('otzar', [], { complete: true }); await save(a, 3);
  const b = await loadStore(h, 'b'); assert.equal(b.source('otzar').books.length, 0);
  await save(b, 4); assert.equal((await b.read()).bookCount, 3);
});

test('stale source CAS and stale fence preserve the last-good manifest', async () => {
  const h = createMemoryStore(), a = makeStore(h, 'a'); a.ingest([row(0)]); await save(a);
  const b = await loadStore(h, 'b');
  await a.compareAndReplace('otzaria', [row(0, 'otzaria', 'חדש A')]); await save(a, 2);
  const lastGood = structuredClone(h.records.get('completeCatalog'));
  await b.compareAndReplace('otzaria', [row(0, 'otzaria', 'ישן B')]);
  await assert.rejects(save(b, 3), { code: 'catalog_snapshot_conflict' }); assert.deepEqual(h.records.get('completeCatalog'), lastGood);
  await a.compareAndReplace('otzaria', [row(0, 'otzaria', 'גדר שנפלה')]);
  await assert.rejects(save(a, 4, { fence: { leaseKey: 'catalogLease:test', validate: () => false } }), { code: 'catalog_snapshot_conflict' });
  assert.deepEqual(h.records.get('completeCatalog'), lastGood);
});

test('a stale complete union cannot drop a newly committed provider from another view', async () => {
  const h = createMemoryStore(), a = makeStore(h, 'a'); a.ingest([row(0)]); await save(a);
  const b = await loadStore(h, 'b');
  b.replace('hebrewbooks', [row(9, 'hebrewbooks')]); await save(b, 2);
  const complete = structuredClone(h.records.get('completeCatalog'));
  await a.compareAndReplace('otzaria', [row(0, 'otzaria', 'עדכון מקומי')]);
  await assert.rejects(save(a, 3), { code: 'catalog_snapshot_conflict' });
  assert.deepEqual(h.records.get('completeCatalog'), complete);
  assert.deepEqual((await b.read()).books.map(book => book.provider), ['otzaria', 'hebrewbooks']);
});

test('a cleared source pointer fences both clean and dirty stale views', async () => {
  const h = createMemoryStore(), a = makeStore(h, 'a'); a.ingest([row(0)]); await save(a);
  const b = await loadStore(h, 'b'), original = structuredClone(h.records.get('completeCatalog'));
  h.records.delete('catalogSourceLatest:otzaria');
  await assert.rejects(save(a, 2), { code: 'catalog_snapshot_conflict' });
  await b.compareAndReplace('otzaria', [row(0, 'otzaria', 'עותק מיושן')]);
  await assert.rejects(save(b, 3), { code: 'catalog_snapshot_conflict' });
  assert.deepEqual(h.records.get('completeCatalog'), original);
  assert.equal(h.records.has('catalogSourceLatest:otzaria'), false);
});

test('quota/manifest failure is atomic and partial saves keep the committed complete snapshot readable', async () => {
  const h = createMemoryStore(), a = makeStore(h, 'a'); a.ingest([row(0), row(9, 'otzar')]); await save(a);
  const original = structuredClone(h.records.get('completeCatalog'));
  await a.compareAndReplace('otzaria', [row(0, 'otzaria', 'חדש')]);
  h.setFailure(({ puts }) => puts.some(record => record.key === 'completeCatalog') ? new Error('quota') : null);
  await assert.rejects(save(a, 2), /quota/); assert.deepEqual(h.records.get('completeCatalog'), original);
  assert.equal((await a.read()).books[0].title, 'ספר 0');
  h.setFailure(null); await save(a, 3, { complete: false });
  assert.deepEqual(h.records.get('completeCatalog'), original);
  assert.equal((await a.read({ preferComplete: false })).books[0].title, 'חדש');
  assert.equal((await a.read()).books[0].title, 'ספר 0');
  assert.deepEqual(h.records.get('catalogSourceRegistry').sources, ['otzar', 'otzaria']);
});

test('invalid chunk counts fail reads without publishing a replacement', async () => {
  const h = createMemoryStore(), a = makeStore(h, 'a'); a.ingest([row(0), row(1)]); await save(a);
  const key = a.source('otzaria').descriptor.chunks[0].key;
  h.records.set(key, { key, version: 1, books: [] });
  const manifest = structuredClone(h.records.get('completeCatalog'));
  await assert.rejects(a.read(), /Invalid provider chunk/); assert.deepEqual(h.records.get('completeCatalog'), manifest);
});

test('garbage collection reads live descriptors only and deletes expired unreachable chunks', async () => {
  const h = createMemoryStore(), a = makeStore(h, 'a'); a.ingest([row(0), row(1)]); await save(a);
  const live = a.source('otzaria').descriptor.chunks[0].key;
  const obsolete = 'catalogChunk:' + (Date.now() - 7200000) + ':orphan:0';
  h.records.set(obsolete, { key: obsolete, books: [{ title: 'abandoned' }], createdAt: Date.now() - 7200000 });
  const readStart = h.reads.length;
  assert.equal(await a.collectGarbage(), 1);
  assert.equal(h.records.has(obsolete), false); assert.equal(h.records.has(live), true);
  assert.equal(h.reads.slice(readStart).some(key => key.startsWith('catalogChunk:')), false,
    'maintenance must not deserialize live catalogue or newly timestamped orphan payloads');
});

test('coordinator deduplicates same-view promises and source recheck skips duplicate cross-view fetching', async () => {
  const h = createMemoryStore(), a = createCoordinator({ backend: h.backend, owner: 'a' }), b = createCoordinator({ backend: h.backend, owner: 'b' });
  let finish, started = 0, active = 0, peak = 0;
  const pending = new Promise(resolve => { finish = resolve; });
  const work = async fence => {
    const latest = await h.backend.transact(['result'], values => ({ value: values.get('result') }));
    if (latest) return latest.value;
    started++; active++; peak = Math.max(peak, active); await pending; await fence.assert();
    await h.backend.transact([], () => ({ puts: [{ key: 'result', value: 'shared' }] }), { write: true }); active--; return 'shared';
  };
  const first = a.run('provider', work); assert.equal(a.run('provider', work), first);
  const second = b.run('provider', work);
  await delay(5); finish();
  assert.deepEqual(await Promise.all([first, second]), ['shared', 'shared']);
  assert.equal(started, 1); assert.equal(peak, 1); assert.equal(a.stats().held + b.stats().held, 0); a.dispose(); b.dispose();
});

test('pending SDK requests retain and renew their lease until actual settlement, including disposal', async () => {
  const h = createMemoryStore(); let settled, time = 0;
  const pending = new Promise(resolve => { settled = resolve; });
  const a = createCoordinator({ backend: h.backend, owner: 'a', now: () => time, ttlMs: 100000, renewMs: 5, onPending: () => pending });
  const b = createCoordinator({ backend: h.backend, owner: 'b', now: () => time, ttlMs: 100000 });
  await assert.rejects(a.run('provider', async () => { throw Object.assign(new Error('timeout'), { requestPending: true }); }), /timeout/);
  assert.equal(a.stats().held, 1);
  await assert.rejects(b.run('provider', async () => true, { waitMs: 0 }), { code: 'catalog_refresh_busy' });
  a.dispose(); time = 50; await delay(20);
  assert.equal(h.records.get('catalogLease:provider').expiresAt, 100050, 'dispose must not allow another view to amplify still-running SDK work');
  settled(); await delay(5); assert.equal(a.stats().held, 0);
  assert.equal(await b.run('provider', async () => true), true); b.dispose();
});

test('commit and garbage collection serialize without dropping callbacks or sharing unlike results', async t => {
  for (const firstDeduplicates of [false, true]) {
    const h = createMemoryStore(), coordinator = createCoordinator({ backend: h.backend });
    t.after(() => coordinator.dispose());
    const order = []; let release, entered;
    const pending = new Promise(resolve => { release = resolve; }), started = new Promise(resolve => { entered = resolve; });
    const first = coordinator.run('commit', async () => { order.push('gc:start'); entered(); await pending; order.push('gc:end'); return 7; }, { deduplicate: firstDeduplicates });
    await started;
    const second = coordinator.run('commit', async fence => { await fence.assert(); order.push('save:1'); return 'saved'; }, { deduplicate: false });
    const third = coordinator.run('commit', async () => { order.push('save:failure'); throw new Error('quota'); }, { deduplicate: false });
    const fourth = coordinator.run('commit', async () => { order.push('save:retry'); return true; }, { deduplicate: false });
    const results = Promise.allSettled([first, second, third, fourth]);
    assert.equal(coordinator.stats().queued, 3); assert.deepEqual(order, ['gc:start']); release();
    const settled = await results;
    assert.equal(settled[0].value, 7); assert.equal(settled[1].value, 'saved'); assert.match(settled[2].reason.message, /quota/); assert.equal(settled[3].value, true);
    assert.deepEqual(order, ['gc:start', 'gc:end', 'save:1', 'save:failure', 'save:retry']);
    assert.equal(coordinator.stats().queued, 0); assert.equal(coordinator.stats().held, 0);
  }
});

test('source-only commit tolerates concurrent changes to an unrelated provider', async () => {
  const h = createMemoryStore();
  let mutate = false, a;
  a = makeStore(h, 'a', { checkpoint: async () => {
    if (mutate) { mutate = false; a.replace('otzar', [row(99, 'otzar')]); }
  } });
  a.ingest([row(1), row(2), row(3), row(10, 'otzar')]);
  await save(a);
  const original = structuredClone(h.records.get('completeCatalog'));
  a.replace('otzaria', [row(1), row(2), row(3, 'otzaria', 'changed')]);
  mutate = true;
  assert.equal((await save(a, 2, { sourceOnly: 'otzaria' })).written, true);
  assert.equal(a.source('otzar').dirty, true);
  assert.deepEqual(h.records.get('completeCatalog'), original);
  assert.equal((await a.read({source: 'otzaria'})).books[2].title, 'changed');
});

test('source-only commit still rejects changes to the provider it is writing', async () => {
  const h = createMemoryStore(); let mutate = false, a;
  a = makeStore(h, 'a', { checkpoint: async () => {
    if (mutate) { mutate = false; a.dirty(a.source('otzaria').books[0]); }
  } });
  a.ingest([row(1), row(2), row(3)]);
  await save(a);
  a.replace('otzaria', [row(1), row(2), row(3, 'otzaria', 'changed')]);
  mutate = true;
  await assert.rejects(save(a, 2, { sourceOnly: 'otzaria' }), {code: 'catalog_snapshot_conflict'});
  assert.equal((await a.read({source: 'otzaria'})).books[2].title, 'ספר 3');
});

test('three-way merge reads immutable baseline for in-place edits and keeps both changes', async () => {
  const h = createMemoryStore(), a = makeStore(h, 'a');
  a.ingest([{ ...row(1), author: 'old', publisher: 'old' }]); await save(a);
  const b = await loadStore(h, 'b');
  b.books()[0].author = 'local'; b.dirty(b.books()[0]);
  a.books()[0].publisher = 'remote'; a.dirty(a.books()[0]); await save(a, 2);
  const published = await b.read({source: 'otzaria'});
  await b.rebasePublished('otzaria', published.books, published.descriptor);
  await save(b, 3);
  assert.equal((await b.read()).books[0].author, 'local');
  assert.equal((await b.read()).books[0].publisher, 'remote');
});

test('reading a complete catalogue does not decode an unused partial snapshot', async () => {
  const h = createMemoryStore(), a = makeStore(h, 'a');
  a.ingest([row(1)]); await save(a);
  a.replace('otzaria', [row(2)]); await save(a, 2, {complete: false});
  const partialChunk = a.source('otzaria').descriptor.chunks[0].key;
  const start = h.reads.length;
  assert.equal((await a.read()).books[0].id, '1');
  assert.ok(!h.reads.slice(start).includes(partialChunk));
  assert.equal((await a.read({preferComplete: false})).books[0].id, '2');
});

test('unchanged provider reference list avoids identity and payload work', async () => {
  let identities = 0, comparisons = 0;
  const a = makeStore(createMemoryStore(), 'a', {
    identity: book => { identities++; return book.id; },
    equals: () => { comparisons++; return true; },
  });
  a.ingest(Array.from({length: 10000}, (_, i) => row(i)));
  assert.equal(await a.compareAndReplace('otzaria', [...a.books()]), false);
  assert.equal(identities, 0);
  assert.equal(comparisons, 0);
});

test('incoming refresh cannot overwrite an in-place edit made during cooperative comparison', async () => {
  const h = createMemoryStore(); let mutate = false, a;
  a = makeStore(h, 'a', { checkpoint: async () => {
    if (mutate) { mutate = false; a.books()[0].title = 'local edit'; a.dirty(a.books()[0]); }
  } });
  a.ingest(Array.from({length: 520}, (_, i) => row(i)));
  const incoming = structuredClone(a.books()); incoming[510].title = 'fresh';
  mutate = true;
  await assert.rejects(a.compareAndReplace('otzaria', incoming), {code:'catalog_snapshot_conflict'});
  assert.equal(a.books()[0].title, 'local edit');
  assert.equal(a.books()[510].title, 'ספר 510');
});

test('compact cache chunks preserve nested JSON fields and automatically read mixed old/new formats', async () => {
  const h = createMemoryStore(), a = makeStore(h, 'a');
  const rows = [ {...row(1), external: { provider: 'אוצר', values: [null, 'עברית', 5, false] }}, {...row(2), external: null}, row(3)];
  a.ingest(rows); await save(a);
  const chunks = a.source('otzaria').descriptor.chunks;
  assert.equal(h.records.get(chunks[0].key).version, 2);
  const old = h.records.get(chunks[1].key);
  h.records.set(old.key, {key: old.key, version: 1, books: [rows[2]]});
  const before = structuredClone(h.records.get('completeCatalog'));
  const loaded = await a.read();
  assert.deepEqual(loaded.books, rows);
  assert.deepEqual(loaded.legacyChunks, [old.key]);
  assert.equal(await a.compactLegacyChunk(old.key), true);
  assert.equal(await a.compactLegacyChunk(old.key), false);
  assert.deepEqual((await a.read()).books, rows);
  assert.deepEqual(h.records.get('completeCatalog'), before);
  assert.equal(await a.compactLegacyChunk('deleted-key'), false);
  assert.equal(h.records.has('deleted-key'), false);
});

test('native structured clone fallback preserves special values and shared object references', async () => {
  const h = createMemoryStore(), a = makeStore(h, 'a');
  const shared = {foo: 'bar'};
  const rows = [{...row(1), missing: undefined, negative: -0, date: new Date(0), shared, other: shared}];
  a.ingest(rows); await save(a);
  const key = a.source('otzaria').descriptor.chunks[0].key;
  assert.equal(h.records.get(key).version, 1);
  const data = (await a.read()).books;
  assert.deepEqual(data, rows); assert.equal(data[0].shared, data[0].other);
  assert.deepEqual((await a.read()).legacyChunks, []);
});

test('validated provider partitions can be adopted without reclassifying or copying every book', async () => {
  const h = createMemoryStore(), a = makeStore(h, 'a');
  a.ingest([row(1), row(2), row(3, 'otzar')]); await save(a);
  const record = await a.read();
  const b = makeStore(h, 'b', {sourceKey() { throw new Error('unnecessary per-row classification'); }});
  assert.equal(b.ingest(record.books, { descriptors: record.descriptors, providerRows: record.providerRows }), record.books);
  assert.equal(b.source('otzaria').books, record.providerRows.get('otzaria'));
  assert.deepEqual(b.books(), record.books);
});


test('a corrupt final compact chunk aborts a read without publishing partial provider rows', async () => {
  const h = createMemoryStore(), a = makeStore(h, 'a');
  const original = [row(1), row(2), row(3)];
  a.ingest(original);
  await save(a);
  const key = a.source('otzaria').descriptor.chunks.at(-1).key;
  const last = h.records.get(key);
  assert.equal(last.version, 2);
  last.json = '[]';
  const fresh = makeStore(h, 'fresh');
  await assert.rejects(fresh.read(), /Invalid provider chunk|Invalid compact provider rows/);
  assert.equal(fresh.books().length, 0);
  assert.equal((await a.books()).length, 3);
});

test('aligned refresh avoids an identity map even for sparse metadata changes', async () => {
  let identities = 0, yields = 0;
  const store = makeStore(createMemoryStore(), 'fast', {
    identity(book) { identities++; return book.id; },
    async checkpoint() { yields++; }
  });
  const original = Array.from({ length: 2048 }, (_, i) => row(i));
  store.ingest(original);
  const same = structuredClone(original);
  assert.equal(await store.compareAndReplace('otzaria', same), false);
  assert.equal(identities, 0);
  assert.equal(yields, 4);
  assert.ok(same.every((book, i) => book === original[i]));
  const edited = structuredClone(original);
  edited[1]._detailsFetchedAt = 'new';
  assert.equal(await store.compareAndReplace('otzaria', edited), true);
  assert.equal(identities, 2);
  assert.equal(edited[1]._detailsFetchedAt, 'new');
  assert.equal(edited[2], original[2]);
  const reordered = structuredClone(edited);
  [reordered[2], reordered[7]] = [reordered[7], reordered[2]];
  assert.equal(await store.compareAndReplace('otzaria', reordered), true);
  assert.equal(reordered[2], edited[7]);
  assert.equal(reordered[7], edited[2]);
  assert.equal(yields, 14);
});

test('an intervening edit while building the reorder map fences the whole refresh', async () => {
  const original = Array.from({ length: 1200 }, (_, i) => row(i));
  const store = makeStore(createMemoryStore(), 'race', {
    async checkpoint() { store.dirty(original[0]); }
  });
  store.ingest(original);
  await assert.rejects(store.compareAndReplace('otzaria', [...original].reverse()), { code: 'catalog_snapshot_conflict' });
  assert.equal(store.source('otzaria').books[0], original[0]);
});

test('compact normalized rows keep exact identifiers and display titles on restart', async () => {
  const store = makeStore(createMemoryStore(), 'titles', { sourceKey: () => 'otzaria' });
  const keys = ('id bookId bookUid title volume displayTitle author topics type source attachedDatabase external ' +
    'repository serialNumber catalogSource path filePath ref index note publisher printingPlace printingYear ' +
    'extraTitles additionalAuthors openLink _detailsFetchedAt').split(' ');
  const books = [['ספר', 'ספר'], ['uid-2', 'ספר ב'], ['', ''], ['ספר', 'סֵפֶר']].map(([bookId, displayTitle], i) => ({
    ...Object.fromEntries(keys.map(key => [key, ''])), id: String(i), bookId, bookUid: 'u' + i, title: 'ספר', displayTitle
  }));
  store.ingest(books);
  await save(store);
  const record = await store.read();
  assert.equal(record.normalizedChunksOnly, true);
  assert.deepEqual(record.books, books);
});
