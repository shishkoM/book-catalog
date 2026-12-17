const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSearchRuntime } = require('./helpers/search-runtime.cjs');

function runtime(options = {}) {
  return loadSearchRuntime({
    extraExports: `adoptHostCatalogSnapshot, hostCatalogSnapshotMetadata, commitHostCatalogSnapshot,
      markHostCatalogSnapshotCommitted, hostCatalogSnapshotCommitted, currentCatalogSnapshot,
      recordMatchesCatalogSnapshot, indexRecordMatchesRelease, unfilteredViewSignature,
      putIndexRecordWithRelease, loadManualBooks, persistManualBooks, loadPersonalFolderSettings,
      persistPersonalFolderSettings, normalizeManualBook,
      installHost(books, metadata) { state.hostBooks = books; adoptHostCatalogSnapshot(books, metadata); invalidateCatalogDerivedData(); return combinedBooks(); },
      installManual(books) { state.manualBooks = books; invalidateCatalogDerivedData(); },
      setStorage(read, write) {
        const stored = new Map();
        sdkCall = async (method, args) => {
          if (method === 'storage.get') return stored.has(args.key) ? stored.get(args.key) : read(args.key);
          if (method === 'storage.list') return [...stored.keys()];
          if (method === 'storage.remove') return stored.delete(args.key);
          const result = args.key.startsWith('manual_books_v1:writer:') ? true : await write(args.key, args.value);
          stored.set(args.key, args.value);
          return result;
        };
      },
      folderSettings() { return personalFolderSettings.folders; },`,
    ...options,
  });
}
const records = () => [{ id: 1, bookUid: 'a', title: 'alpha' }, { id: 2, bookUid: 'b', title: 'beta' }];
function record(c, books) { return { ...c.indexSnapshotMetadata(books), key: 'searchIndex', version: 9, bookCount: books.length, pluginReleaseVersion: 'obsolete-release', savedAt: 1 }; }

test('persisted snapshot identity survives restart and ignores release changes', async () => {
  const c = runtime(), books = c.setBooks(records()), saved = record(c, books);
  const host = c.hostCatalogSnapshotMetadata();
  const next = runtime(), restoredBooks = next.installHost(records(), host);
  assert.equal(next.hostCatalogSnapshotCommitted(), true);
  assert.equal(next.recordMatchesCatalogSnapshot(saved, restoredBooks), true);
  assert.equal(next.indexRecordMatchesRelease(saved, 'searchIndex'), true);
  for (const key of ['indexSchemaVersion', 'normalizationVersion']) {
    assert.equal(next.recordMatchesCatalogSnapshot({ ...saved, [key]: 999 }, restoredBooks), false, key);
  }
  assert.equal(next.recordMatchesCatalogSnapshot({ ...saved, snapshot: undefined }, restoredBooks), false, 'legacy positional records are rejected once');
  assert.equal(await next.unfilteredViewSignature(restoredBooks, 'title'), await c.unfilteredViewSignature(books, 'title'));
});

test('same-count content and physical order commits invalidate numeric records independently', async () => {
  const c = runtime(), books = c.setBooks(records()), original = record(c, books);
  const first = c.hostCatalogSnapshotMetadata();
  c.state.hostBooks[0].title = 'changed';
  const edited = c.commitHostCatalogSnapshot(c.state.hostBooks, { orderChanged: false });
  assert.notEqual(edited.revision, first.revision);
  assert.equal(edited.orderRevision, first.orderRevision);
  assert.equal(c.recordMatchesCatalogSnapshot(original), false);
  assert.equal(c.hostCatalogSnapshotCommitted(), false);
  assert.equal(c.markHostCatalogSnapshotCommitted(c.state.hostBooks, first), false);
  assert.equal(c.markHostCatalogSnapshotCommitted(c.state.hostBooks, edited), true);
  const contentRecord = record(c, c.combinedBooks());
  c.state.hostBooks.reverse();
  const reordered = c.commitHostCatalogSnapshot(c.state.hostBooks);
  assert.notEqual(reordered.orderRevision, edited.orderRevision);
  assert.equal(c.recordMatchesCatalogSnapshot(contentRecord), false);
});

test('snapshot checks and view signatures do not read catalogue records', async () => {
  const c = runtime();
  const metadata = { version: 1, revision: 'saved-content', orderRevision: 'saved-order' };
  const books = c.installHost(records(), metadata), saved = record(c, books);
  for (const book of books) for (const key of Object.keys(book)) Object.defineProperty(book, key, { get() { throw new Error('record scan'); } });
  assert.equal(c.recordMatchesCatalogSnapshot(saved, books), true);
  assert.equal(typeof await c.unfilteredViewSignature(books, 'view'), 'string');
  assert.equal(typeof await c.unfilteredViewSignature(c.state.hostBooks, '__host_catalogue__'), 'string');
});

test('unpersisted host revisions cannot acquire reusable index receipts', () => {
  const c = runtime(), books = c.installHost(records(), null), saved = record(c, books), writes = [];
  assert.throws(() => c.putIndexRecordWithRelease({ put(value) { writes.push(value); } }, saved), /obsolete/);
  assert.equal(writes.length, 0);
  c.markHostCatalogSnapshotCommitted(c.state.hostBooks, c.hostCatalogSnapshotMetadata());
  assert.equal(c.putIndexRecordWithRelease({ put(value) { writes.push(value); } }, saved), true);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1].snapshot, saved.snapshot);
});

test('manual legacy migration is atomic, stable on no-op and does not lose data on failed migration', async () => {
  const c = runtime(), writes = [];
  c.setStorage(() => [{ uid: 'manual-one', title: 'Personal', type: 'pdf' }], (key, value) => { writes.push(value); return { success: true }; });
  await c.loadManualBooks();
  assert.equal(c.state.manualBooks.length, 1);
  assert.equal(writes[0].version, 2);
  assert.equal(writes[0].books[0].uid, 'manual-one');
  const first = writes[0].snapshot;
  await c.persistManualBooks(c.state.manualBooks.map(book => ({ ...book, updatedAt: 'later' })));
  assert.equal(writes[1].snapshot.revision, first.revision);
  const next = c.state.manualBooks.map(book => ({ ...book, title: 'Changed' }));
  await c.persistManualBooks(next); c.installManual(next);
  assert.notEqual(writes[2].snapshot.revision, first.revision);
  assert.equal(writes[2].snapshot.orderRevision, first.orderRevision);
  const failed = runtime();
  failed.setStorage(() => [{ uid: 'manual-one', title: 'Personal', type: 'pdf' }], () => { throw new Error('offline'); });
  await failed.loadManualBooks();
  assert.equal(failed.state.manualBooks.length, 1);
});

test('failed manual candidate writes leave the live payload and descriptor unchanged', async () => {
  const c = runtime();
  c.setStorage(() => [], () => ({ success: true })); await c.loadManualBooks();
  const before = c.currentCatalogSnapshot(), previous = c.state.manualBooks;
  c.setStorage(() => [], () => { throw new Error('disk full'); });
  const next = [c.normalizeManualBook({ uid: 'new', title: 'New', type: 'pdf' })];
  await assert.rejects(c.persistManualBooks(next), /disk full/);
  assert.equal(c.state.manualBooks, previous);
  assert.deepEqual(c.currentCatalogSnapshot(), before);
});

test('folder exclusion revisions survive restart and change on same-count setting edits only after commit', async () => {
  const c = runtime(), writes = [];
  c.setStorage(() => ({ folders: {} }), (key, value) => { writes.push(value); return { success: true }; });
  await c.loadPersonalFolderSettings();
  const empty = c.currentCatalogSnapshot().exclusionRevision;
  const folders = { 'A / B': { selected: true, showFolder: false, childrenMode: 'together' } };
  await c.persistPersonalFolderSettings(folders);
  const first = c.currentCatalogSnapshot().exclusionRevision;
  assert.notEqual(first, empty);
  await c.persistPersonalFolderSettings(folders);
  assert.equal(c.currentCatalogSnapshot().exclusionRevision, first);
  c.setStorage(() => null, () => { throw new Error('write failed'); });
  await assert.rejects(c.persistPersonalFolderSettings({ 'A / B': { ...folders['A / B'], showFolder: true } }));
  assert.equal(c.currentCatalogSnapshot().exclusionRevision, first);
  assert.equal(c.folderSettings()['A / B'].showFolder, false);
  const next = runtime(); next.setStorage(() => writes.at(-1), () => { throw new Error('unexpected migration'); });
  await next.loadPersonalFolderSettings();
  assert.equal(next.currentCatalogSnapshot().exclusionRevision, first);
});

test('full and short records from different same-count revisions cannot be combined', async () => {
  const c = runtime(), books = c.setBooks(records()), index = await c.build(books);
  const data = c.serializeSearchIndex(index, books);
  const saved = { ...record(c, books), data, sourceTitleLayout: 1 };
  assert.ok(await c.restoreSearchIndexRecord(books, saved));
  const replacement = c.setBooks(records().reverse());
  assert.equal(await c.restoreSearchIndexRecord(replacement, saved), null);
  assert.ok(index.estimateMemoryBytes > 0);
});

test('personal folder placeholders count nested paths without duplicating physical rows', () => {
  const c = runtime();
  Object.assign(c.folderSettings(), {
    'Root': { selected: true, showFolder: true, childrenMode: 'separate' },
    'Root / A': { selected: true, showFolder: true },
    'Hide': { selected: true, showFolder: false }
  });
  const rows = c.setBooks([
    { id: 'root', title: 'root', path: 'Root' },
    { id: 'a1', title: 'a1', path: 'Root/A/deep' },
    { id: 'a2', title: 'a2', path: 'Root / A' },
    { id: 'b', title: 'b', path: 'Root / B' },
    { id: 'hidden', title: 'hidden', path: 'Hide / A' },
    { id: 'visible', title: 'visible', path: 'Root2 / A' }
  ]);
  assert.deepEqual(Array.from(rows, row => [row.id || row.path, row._folderBookCount || 0]),
    [['visible', 0], ['Root', 4], ['Root / A', 2], ['Root / B', 1]]);
});

test('folder root shortcut preserves normalized slash, whitespace and object paths', () => {
  const c = runtime();
  c.folderSettings().Root = { selected: true, showFolder: false };
  const rows = c.setBooks([
    { id: 'a', path: ' /  /Root\\folder / a ' },
    { id: 'b', path: ['Root', 'folder'] },
    { id: 'c', path: { parts: ['Root', 'folder'] } },
    { id: 'd', categoryPath: 'Root / a' },
    { id: 'e', path: 'Root2 / a' },
    { id: 'f', path: 'Other / Root' },
    { id: 'g', path: ' / ' }
  ]);
  assert.deepEqual(Array.from(rows, row => row.id), ['e','f','g']);
});

function manualWindow(shared) {
  const c = loadSearchRuntime({ extraExports: `
    loadManualBooks, persistManualBooks, normalizeManualBook,
    install(call) { sdkCall = call; },
  ` });
  c.install(async (method, {key, value}) => {
    const manual = key === 'manual_books_v1';
    if (method === 'storage.list') return [...shared.keys()];
    if (method === 'storage.remove') return shared.delete(key);
    if (method === 'storage.get') {
      if (manual && shared.fail) throw new Error('offline');
      return structuredClone(shared.get(key) ?? null);
    }
    assert.equal(method, 'storage.set');
    if (!manual || !shared.drop) shared.set(key, structuredClone(value));
    return true;
  });
  return c;
}

test('failed, malformed and future manual reads cannot turn into destructive edits or imports', async () => {
  for (const data of [[{uid:'a',title:'קיים'}], {books:[null]}, {version:99,books:[]}, {error:'bad'}]) {
    const s = new Map([['manual_books_v1',data]]);
    s.fail = Array.isArray(data);
    const c = manualWindow(s);
    assert.equal(await c.loadManualBooks(), false);
    await assert.rejects(c.persistManualBooks([]));
    assert.deepEqual(s.get('manual_books_v1'), data);
    if (s.fail) {
      s.fail = false;
      assert.equal(await c.loadManualBooks(), true);
      const next = [...c.state.manualBooks, c.normalizeManualBook({uid:'b',title:'חדש'})];
      await c.persistManualBooks(next);
      assert.deepEqual(s.get('manual_books_v1').books.map(row=>row.uid), ['a','b']);
    }
  }
});

test('simultaneous manual appends merge, stale edits show differences and unverified writes never publish', async () => {
  const key = 'manual_books_v1', s = new Map([[key,[{uid:'x',title:'מקור',note:'הערה'}]]]);
  const a = manualWindow(s), b = manualWindow(s);
  await a.loadManualBooks(); await b.loadManualBooks();
  const add = (c, uid) => c.persistManualBooks([...c.state.manualBooks,c.normalizeManualBook({uid,title:uid,type:'pdf'})]);
  await Promise.all([add(a,'A'),add(b,'B')]);
  assert.deepEqual(s.get(key).books.map(r=>r.uid).sort(), ['A','B','x']);
  assert.deepEqual([...s.keys()], [key]);
  await a.loadManualBooks(); await b.loadManualBooks();
  const edit = (c, note) => c.persistManualBooks(c.state.manualBooks.map(r=>r.uid==='x'?{...r,note}:r));
  await edit(a,'ראשון');
  b.el.editId = {value:'x'};
  await assert.rejects(edit(b,'שני'), e=>e.differences.some(d=>d.includes('ראשון') && d.includes('שני')));
  await assert.rejects(b.persistManualBooks([]));
  assert.equal(s.get(key).books[0].note,'ראשון');
  await b.loadManualBooks(); s.drop = true;
  await assert.rejects(edit(b,'שני'), /לאמת/);
  assert.equal(b.state.manualBooks[0].note,'ראשון');
  assert.deepEqual([...s.keys()], [key]);
});

test('Excel search export streams matching physical editions only and preserves the ordinary export', async () => {
  const rows = [];
  const c = loadSearchRuntime({extraExports:`buildExportWorkbookBlob,
    mock(session) { createExcelWorkerSession=async()=>session; showNotice=()=>{}; },`});
  c.mock({dispose(){}, async request(action,data) {
    if (action==='rows') { assert.ok(data.rows.length<=1000); rows.push(...data.rows); }
    return {buffer:new ArrayBuffer(0)};
  }});
  const base = {title:'שם זהה',author:'מחבר',type:'text',source:'library',catalogSource:'otzaria'};
  const other = {...base,id:1,printingYear:'1850',printingPlace:'וילנה'};
  const match = {...base,id:2,printingYear:'1950',printingPlace:'ירושלים'};
  const group = {...other,_editionGroup:[other,...Array.from({length:1001},(_,i)=>({...match,id:i+2}))]};
  const exportRows = q=>c.buildExportWorkbookBlob([group],'ספרים',{controller:new AbortController()},q);
  await exportRows(c.parseAdvancedQuery('שנה:1950'));
  assert.equal(rows.length,1001);
  assert.ok(rows.every(row=>row[6]==='ירושלים' && row[7]==='1950'));
  rows.length=0;
  await exportRows(null);
  assert.equal(rows.length,1);
  assert.equal(rows[0][6],'וילנה');
});
