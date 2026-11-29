'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Run the production functions in their real closure. Startup is not dispatched;
// no Otzaria SDK, network, or copied implementations are used in these tests.
function loadUi(overrides = {}) {
  const filename = path.join(__dirname, '..', 'script.js');
  let source = fs.readFileSync(filename, 'utf8');
  source = source.replace(/\}\)\(\);\s*$/, `
    globalThis.ui = {
      state, el, splitTopics, groupCatalogEditions, groupCatalogEditionsAsync,
      sortBookList, sortCatalogAsync, sortBookListAsyncForIndex, sortValue,
      commonEditionValue, commonOrPartialEditionValue, reconcileVirtualRows,
      mountRelatedVirtualList, disposeRelatedBooks,
      activeColumnsForCatalogue, prepareCatalogSelection, setCatalogSelection,
      clearBookSelection, estimatedUiValueBytes, filterRelatedBooks,
      supportsCatalogRestoreVersion, validateCatalogRestoreState, collectCatalogRestoreState, flushCatalogRestoreState,
      setRows(rows) { renderedBooks = rows; },
      getSelection() { return catalogSelection; },
      setSelectionUi() {
        el.catalogHeader = { querySelector() { return null; } };
        el.bulkActions = { classList: { toggle() {} } };
        el.selectedCount = {};
      },
      countRepositoryLabels() {
        let count = 0;
        const original = uniqueRepositoryLabels;
        uniqueRepositoryLabels = books => { count += books.length; return original(books); };
        return () => count;
      },
      countColumnValues() {
        let count = 0;
        const original = columnValue;
        columnValue = (...args) => { count += 1; return original(...args); };
        return () => count;
      },
      relatedCache() { return { bytes: relatedFilterCacheBytes, size: relatedFilterCache.size }; },
      setupRestore(saved, version = '0.9.98.1') {
        window.Otzaria = {}; standaloneMode = false; sdkReady = true; state.loading = false;
        el.query = { value: '' };
        captureCatalogRestoreBoot({ app: { version }, restore: { state: saved } });
        applyCatalogRestorePreferences();
        clearTimeout(catalogRestoreTimer); catalogRestoreTimer = null;
      },
      setRestoreSender(sender) { sdkCall = sender; },
      setRestoreQuery(query, draft = query, undo = '') { appliedSearchQuery = query; el.query.value = draft; searchUndoQuery = undo; },
      setRestoreBusy(value) { catalogExportRunning = value; },
      resumeRestoredSearch() {
        showSearchPendingView = () => {};
        updateSearchDiagnosticsPanel = () => {};
        ensureSearchIndexForSearch = async () => {};
        render();
      },
      submitSearch(query) { el.query.value = query; runPendingSearch(); },
      restoreStatus() { return { supported: catalogRestoreSupported, saved: catalogRestoreLastSaved, query: appliedSearchQuery, draft: el.query.value, undo: searchUndoQuery, scroll: catalogRestoreScroll }; },
    };
  })();`);
  const context = {
    console, window: { addEventListener() {} }, document: { addEventListener() {}, querySelector() { return null; } },
    localStorage: { getItem() { return null; } }, setTimeout, clearTimeout,
    TextEncoder, TextDecoder, performance,
  };
  const runtimePath = path.join(__dirname, '..', 'catalog-runtime.js');
  if (fs.existsSync(runtimePath)) context.BookCatalogRuntime = require(runtimePath);
  Object.assign(context, overrides);
  vm.createContext(context);
  vm.runInContext(source, context, { filename });
  return context.ui;
}

const book = (id, values = {}) => ({ uid: String(id), id: String(id), title: `ספר ${id}`, catalogSource: 'manual', type: 'pdf', author: 'מחבר', repository: 'מאגר א', ...values });
const plain = value => JSON.parse(JSON.stringify(value));

test('grouping keeps editions and repository labels with linear label work', async () => {
  const ui = loadUi();
  ui.state.repositoryOrder = ['אוצריא - מאגר ב', 'אוצריא - מאגר א'];
  const books = Array.from({ length: 2500 }, (_, i) => book(i, { title: 'הלכה', repository: i % 2 ? 'מאגר א' : 'מאגר ב' }));
  const operations = ui.countRepositoryLabels();
  const grouped = ui.groupCatalogEditions(books);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0]._editionGroup.length, books.length);
  assert.deepEqual(plain(grouped[0]._repositoryLabels), ['אוצריא - מאגר ב', 'אוצריא - מאגר א']);
  assert.equal(operations(), books.length, 'repository labels are finalized once per group');
  const asyncGrouped = await ui.groupCatalogEditionsAsync(books, null);
  assert.deepEqual(plain(asyncGrouped), plain(grouped));
});

test('repository precedence, Hebrew natural ordering and stability agree in all sorts', async () => {
  const ui = loadUi();
  ui.state.repositoryOrder = ['אוצריא - מאגר ב', 'אוצריא - מאגר א'];
  const books = [book('x', { title: 'ספר 10' }), book('a', { title: 'ספר 2' }), book('b', { title: 'ספר 2', repository: 'מאגר ב' }), book('z', { title: 'English' })];
  const sorted = ui.sortBookList(books);
  assert.deepEqual(plain(sorted.map(row => row.uid)), ['b', 'a', 'x', 'z']);
  assert.deepEqual(plain(await ui.sortCatalogAsync(books, 'title', 'asc', null)), plain(sorted));
  assert.deepEqual(plain(await ui.sortBookListAsyncForIndex(books)), plain(sorted));
  const before = ui.sortValue(books[1], 'repository');
  ui.state.repositoryOrder = ['אוצריא - מאגר א', 'אוצריא - מאגר ב'];
  assert.notEqual(ui.sortValue(books[1], 'repository'), before, 'reorder invalidates cached repository sort key');
  assert.deepEqual(plain(ui.sortBookList(books).map(row => row.uid)), ['a', 'b', 'x', 'z']);
  ui.state.repositoryOrder = [];
  assert.equal(ui.sortValue({ ...book('group'), _editionGroup: [book('first', { repository: 'אחר' })] }, 'repository'), '\u0001אוצריא - אחר');
});

test('topic normalization and partial/common edition cells keep their semantics', () => {
  const ui = loadUi();
  assert.deepEqual(plain(ui.splitTopics('ספרים, ספרות עזר, ספרים - הלכה, מאגר חיצוני, שונות')), ['הלכה']);
  const editions = [{ value: '' }, { value: 'הֲלכה' }, { value: 'הלכה' }];
  assert.equal(ui.commonOrPartialEditionValue(editions, item => item.value), 'הֲלכה');
  assert.equal(ui.commonEditionValue(editions, item => item.value), '');
  assert.equal(ui.commonEditionValue(editions.slice(1), item => item.value), 'הֲלכה');
  assert.equal(ui.commonOrPartialEditionValue([{ value: 'א' }, { value: 'ב' }], item => item.value), '');
});

class FakeNode {
  constructor(label) { this.label = label; this.parentNode = null; this.children = []; this.style = {}; this.dataset = {}; this.offsetHeight = 24; this.clientHeight = 440; this.scrollTop = 0; }
  get nextSibling() { if (!this.parentNode) return null; const index = this.parentNode.children.indexOf(this); return this.parentNode.children[index + 1] || null; }
  remove() { if (!this.parentNode) return; const siblings = this.parentNode.children; siblings.splice(siblings.indexOf(this), 1); this.parentNode = null; }
  insertBefore(node, next) { node.remove(); const index = next ? this.children.indexOf(next) : this.children.length; assert.ok(index >= 0); this.children.splice(index, 0, node); node.parentNode = this; }
  replaceChildren(...nodes) { for (const child of this.children.slice()) child.remove(); for (const child of nodes) this.insertBefore(child, null); }
  focus() { this.focused = true; }
  scrollIntoView() {}
  closest() { return this.dataset.relatedBookIndex === undefined ? null : this; }
}

test('one-row scroll creates one row and keeps overlapping nodes connected', () => {
  const ui = loadUi(), container = new FakeNode('list'), bottom = new FakeNode('bottom'), rows = new Map();
  container.insertBefore(bottom, null);
  let creates = 0;
  const create = index => { creates += 1; return new FakeNode(index); };
  ui.reconcileVirtualRows(container, rows, 40, 80, create, bottom);
  const focused = rows.get(60);
  let removals = 0;
  focused.remove = () => { removals += 1; FakeNode.prototype.remove.call(focused); };
  ui.reconcileVirtualRows(container, rows, 41, 81, create, bottom);
  assert.equal(creates, 41);
  assert.equal(rows.get(60), focused);
  assert.equal(removals, 0);
  assert.equal(rows.size, 40);
  assert.deepEqual(container.children.map(row => row.label), [...Array.from({ length: 40 }, (_, i) => i + 41), 'bottom']);
  ui.reconcileVirtualRows(container, rows, 2000, 2040, create, bottom);
  assert.equal(rows.size, 40, 'jumping does not retain previous virtual windows');
});

test('large dialog lists keep only the viewport and cancel all scheduled work on disposal', () => {
  const frames = new Map(); let sequence = 0, disconnected = 0;
  const ui = loadUi({
    document: { addEventListener() {}, createElement: tag => new FakeNode(tag) },
    requestAnimationFrame(callback) { const id = ++sequence; frames.set(id, callback); return id; },
    cancelAnimationFrame(id) { frames.delete(id); },
    ResizeObserver: class { observe() {} disconnect() { disconnected += 1; } },
  });
  const paint = () => { const callbacks = [...frames.values()]; frames.clear(); for (const callback of callbacks) callback(); };
  const container = new FakeNode('list'), header = new FakeNode('header');
  let created = 0;
  const rows = Array.from({ length: 10000 }, (_, index) => ({ index }));
  const makeRow = (book, index) => { created += 1; const row = new FakeNode(index); row.dataset.relatedBookIndex = String(index); return row; };
  ui.mountRelatedVirtualList(container, rows, header, makeRow, () => 44);
  paint();
  assert.equal(created, 34);
  assert.equal(container.children.length, 37, 'header and two spacers plus a bounded viewport');
  const first = container.children[2];
  container.onkeydown({ target: first, key: 'End', preventDefault() {} });
  paint();
  const last = container.children.at(-2);
  assert.equal(last.dataset.relatedBookIndex, '9999');
  assert.equal(last.focused, true, 'keyboard End materializes and focuses the final row');
  assert.equal(container.children.length, 37);
  container.onscroll();
  assert.equal(frames.size, 1);
  ui.disposeRelatedBooks(container);
  assert.equal(frames.size, 0);
  assert.equal(disconnected, 1);
  assert.equal(container.onscroll, null);
  assert.equal(container.onkeydown, null);
  assert.equal(container.children.length, 0);
  ui.mountRelatedVirtualList(container, rows.slice(0, 5), header, makeRow, () => 44);
  paint();
  assert.equal(container.children.length, 8, 'reopening uses only the new result snapshot');
  ui.disposeRelatedBooks(container);
});

test('selection includes every edition and a one-record toggle never iterates full rows', () => {
  const ui = loadUi();
  const records = Array.from({ length: 10000 }, (_, i) => book(i));
  ui.state.manualBooks = records;
  const rows = [{ ...records[0], _editionGroup: records.slice(0, 2) }, ...records.slice(2)];
  ui.setRows(rows); ui.setSelectionUi(); ui.prepareCatalogSelection();
  assert.equal(ui.getSelection().ids.size, records.length);
  rows[Symbol.iterator] = () => { throw new Error('unexpected complete result scan'); };
  records.map = () => { throw new Error('unexpected complete manual-record scan'); };
  ui.setCatalogSelection(['0'], true);
  assert.equal(ui.getSelection().selectedCount, 1);
  ui.setCatalogSelection(['0'], true);
  assert.equal(ui.getSelection().selectedCount, 1, 'duplicate selection does not increase counter');
  ui.setCatalogSelection(ui.getSelection().ids, true);
  assert.equal(ui.state.selectedManualIds.size, records.length);
  ui.clearBookSelection();
  assert.equal(ui.state.selectedManualIds.size, 0);
  assert.equal(ui.getSelection().selectedCount, 0);
});

test('column reorder/hide uses cached availability, equal counts with changed data do not', () => {
  const ui = loadUi();
  const rows = [book(1, { note: '' })];
  ui.state.manualBooks = rows;
  const calls = ui.countColumnValues();
  const first = ui.activeColumnsForCatalogue(rows);
  assert.equal(first.some(column => column.key === 'note'), false);
  const initialCalls = calls();
  ui.state.columnOrder = ['author', 'title', 'repository'];
  ui.state.hiddenColumns.add('type');
  const reordered = ui.activeColumnsForCatalogue(rows);
  assert.equal(calls(), initialCalls);
  assert.equal(reordered[0].key, 'author');
  assert.equal(reordered.some(column => column.key === 'type'), false);
  const changed = [book(1, { note: 'מידע חדש' })];
  ui.state.manualBooks = changed;
  assert.equal(ui.activeColumnsForCatalogue(changed).some(column => column.key === 'note'), true);
});

test('UI cache estimates stop at the budget without serializing large values', () => {
  const ui = loadUi();
  assert.ok(ui.estimatedUiValueBytes({ text: 'x'.repeat(5000) }, 1024) > 1024);
  const cyclic = { text: 'small' }; cyclic.self = cyclic;
  assert.ok(ui.estimatedUiValueBytes(cyclic, 1024) <= 1024);
});

test('related-result cache is bounded by reference bytes and drops old snapshots', () => {
  const ui = loadUi();
  const records = Array.from({ length: 10000 }, (_, i) => book(i));
  ui.state.manualBooks = records;
  for (let i = 0; i < 50; i += 1) ui.filterRelatedBooks(records.slice());
  assert.ok(ui.relatedCache().bytes <= 2 * 1024 * 1024);
  assert.ok(ui.relatedCache().size < 40, 'byte cap applies before entry cap for large results');
  ui.state.manualBooks = [book('new')];
  ui.activeColumnsForCatalogue(ui.state.manualBooks);
  assert.equal(ui.relatedCache().size, 0, 'a new catalogue render drops closed-dialog references immediately');
  ui.filterRelatedBooks(ui.state.manualBooks);
  assert.equal(ui.relatedCache().size, 1);
});

const restoreState = values => ({ schemaVersion: 1, query: 'הלכה', draftQuery: 'טיוטה שלא נשלחה', undoQuery: 'תורה', scrollRow: 123.5, selectedManualIds: ['0', 'missing'], ...values });

test('restore validates its schema and preserves submitted query, draft, undo, position and existing selections', () => {
  const ui = loadUi();
  ui.state.manualBooks = [book(0)];
  ui.setupRestore(restoreState());
  const restored = ui.restoreStatus();
  assert.equal(restored.query, 'הלכה'); assert.equal(restored.draft, 'טיוטה שלא נשלחה'); assert.equal(restored.undo, 'תורה'); assert.equal(restored.scroll, 123.5);
  assert.deepEqual([...ui.state.selectedManualIds], ['0']);
  assert.equal(ui.validateCatalogRestoreState(restoreState({ schemaVersion: 2 })), null);
  assert.equal(ui.validateCatalogRestoreState(restoreState({ scrollRow: Infinity })), null);
  assert.equal(ui.validateCatalogRestoreState(restoreState({ selectedManualIds: [42] })), null);
  assert.equal(ui.validateCatalogRestoreState(restoreState({ query: 'x'.repeat(70000) })), null);
});

test('older host versions remain usable without attempting the new restore API', async () => {
  const ui = loadUi();
  assert.equal(ui.supportsCatalogRestoreVersion('0.9.98'), false);
  assert.equal(ui.supportsCatalogRestoreVersion('0.9.98.1'), true);
  assert.equal(ui.supportsCatalogRestoreVersion('0.9.99'), true);
  assert.equal(ui.supportsCatalogRestoreVersion('unknown'), null);
  ui.setupRestore(null, '0.9.98');
  let calls = 0;
  ui.setRestoreSender(async () => { calls += 1; return true; });
  assert.equal(await ui.flushCatalogRestoreState(), false);
  assert.equal(calls, 0);
});

test('cold restored search reentry preserves undo and draft, while a new submission records its previous query', () => {
  const ui = loadUi();
  ui.state.manualBooks = [book(0)];
  ui.setupRestore(restoreState());
  ui.resumeRestoredSearch();
  const resumed = ui.restoreStatus();
  assert.equal(resumed.query, 'הלכה');
  assert.equal(resumed.draft, 'טיוטה שלא נשלחה');
  assert.equal(resumed.undo, 'תורה');
  ui.submitSearch('חיפוש חדש');
  const submitted = ui.restoreStatus();
  assert.equal(submitted.query, 'חיפוש חדש');
  assert.equal(submitted.draft, 'חיפוש חדש');
  assert.equal(submitted.undo, 'הלכה');
});

test('active Excel or oversized selection disables eviction instead of truncating state', async () => {
  const ui = loadUi(); ui.setupRestore(null);
  const writes = [];
  ui.setRestoreSender(async (method, params) => { assert.equal(method, 'plugin.setRestoreState'); writes.push(params.state); return true; });
  ui.setRestoreQuery('הלכה');
  await ui.flushCatalogRestoreState();
  assert.equal(writes[0].query, 'הלכה');
  ui.setRestoreBusy(true); await ui.flushCatalogRestoreState();
  assert.equal(writes[1], null);
  ui.setRestoreBusy(false);
  ui.state.selectedManualIds = new Set(Array.from({ length: 5000 }, (_, i) => String(i)));
  assert.equal(ui.collectCatalogRestoreState(), null);
  ui.state.selectedManualIds.clear(); await ui.flushCatalogRestoreState();
  assert.equal(writes[2].query, 'הלכה');
});

test('restore writes are serialized and a state change during an SDK call saves the latest state', async () => {
  const ui = loadUi(); ui.setupRestore(null);
  const writes = [], resolve = [];
  ui.setRestoreSender((method, params) => { writes.push(plain(params.state)); return new Promise(done => resolve.push(done)); });
  ui.setRestoreQuery('ראשון');
  const first = ui.flushCatalogRestoreState();
  ui.setRestoreQuery('שני');
  const next = ui.flushCatalogRestoreState();
  assert.equal(first, next);
  assert.equal(writes.length, 1);
  resolve.shift()(true);
  await new Promise(done => setImmediate(done));
  assert.equal(writes.length, 2);
  assert.equal(writes[1].query, 'שני');
  resolve.shift()(true);
  assert.equal(await next, true);
  assert.equal(JSON.parse(ui.restoreStatus().saved).query, 'שני');
});

test('a rejected restore write is not marked saved and the next real change can retry', async () => {
  const ui = loadUi(); ui.setupRestore(null);
  ui.setRestoreQuery('ראשון');
  ui.setRestoreSender(async () => { throw new Error('snapshot budget full'); });
  assert.equal(await ui.flushCatalogRestoreState(), false);
  assert.equal(ui.restoreStatus().saved, undefined);
  ui.setRestoreQuery('שני');
  ui.setRestoreSender(async () => true);
  assert.equal(await ui.flushCatalogRestoreState(), true);
  assert.equal(JSON.parse(ui.restoreStatus().saved).query, 'שני');
});
