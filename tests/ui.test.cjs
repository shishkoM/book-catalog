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
      state, el, activateBook, splitTopics, groupCatalogEditions, groupCatalogEditionsAsync,
      toggleSearchDiagnostics, updateSearchDiagnosticsPanel, diagLog, applyTheme, typeFilterPopupPlacement,
      startupPhases() { return catalogueStartupMetrics.phases.slice(); },
      setDiagnosticMetrics(values) { Object.assign(searchDiagnostics, values); updateSearchDiagnosticsPanel(); },
      diagnosticStats() { return { ...diagBuffer.stats(), enabled: detailedDiagnosticsEnabled }; },
      sortBookList, sortCatalogAsync, sortBookListAsyncForIndex, sortValue,
      commonEditionValue, commonOrPartialEditionValue, reconcileVirtualRows,
      mountRelatedVirtualList, disposeRelatedBooks,
      bindCatalogLayout, renderCatalogVirtualWindow, paintCatalogWindow, invalidateCatalogGeometry, disposeCatalogUi,
      visibleColumnValue, clearVisibleColumnValues,
      activeColumnsForCatalogue, prepareCatalogSelection, setCatalogSelection,
      clearBookSelection, estimatedUiValueBytes, filterRelatedBooks,
      supportsCatalogRestoreVersion, validateCatalogRestoreState, collectCatalogRestoreState, flushCatalogRestoreState, restoreCatalogueScrollIfNeeded,
      setRows(rows) { renderedBooks = rows; },
      setupLayoutRows(rows, create) {
        renderedBooks = rows; renderedColumns = [{ key: 'title' }]; createBookRow = create;
        recordFirstCatalogueRows = () => {}; finishPendingSearchPaint = () => {};
      },
      layoutStats() { return { ...catalogLayoutStats, listeners: catalogUiDisposers.length, ancestorListeners: catalogAncestorDisposers.length, observers: catalogLayoutObservers.length }; },
      visibleCacheStats() { return { rows: visibleColumnCache.size, bytes: visibleColumnCacheBytes }; },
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
  const queryPath = path.join(__dirname, '..', 'catalog-query.js');
  if (fs.existsSync(queryPath)) context.BookCatalogQuery = require(queryPath);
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
  const timers = [];
  const ui = loadUi({ setTimeout(fn) { timers.push(fn); } });
  const records = Array.from({ length: 10000 }, (_, i) => book(i));
  ui.state.manualBooks = records;
  const rows = [{ ...records[0], _editionGroup: records.slice(0, 2) }, ...records.slice(2)];
  ui.setRows(rows); ui.setSelectionUi(); ui.prepareCatalogSelection();
  assert.equal(ui.getSelection().pending, true);
  assert.ok(ui.getSelection().ids.size < records.length);
  ui.setCatalogSelection(['0'], true);
  while (timers.length) timers.shift()();
  assert.equal(ui.getSelection().pending, false);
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

test('changing results cancels a pending whole-result selection scan', () => {
  const timers = [];
  const ui = loadUi({ setTimeout(fn) { timers.push(fn); } });
  const visible = book(1), elsewhere = book(2);
  ui.state.manualBooks = [visible, elsewhere];
  ui.setSelectionUi();
  const filler = book(9, { catalogSource: 'otzaria' });
  ui.setRows([visible, ...Array(5000).fill(filler)]);
  ui.prepareCatalogSelection();
  assert.equal(ui.getSelection().pending, true);
  ui.setCatalogSelection(['1'], true);
  ui.setRows([elsewhere]);
  ui.prepareCatalogSelection();
  while (timers.length) timers.shift()();
  assert.deepEqual([...ui.getSelection().ids], ['2']);
  assert.equal(ui.getSelection().selectedCount, 0);
  assert.deepEqual([...ui.state.selectedManualIds], ['1']);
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
  ui.state.hiddenRepositories.add('not-present');
  for (let i = 0; i < 50; i += 1) ui.filterRelatedBooks(records.slice());
  assert.ok(ui.relatedCache().bytes <= 2 * 1024 * 1024);
  assert.ok(ui.relatedCache().size < 40, 'byte cap applies before entry cap for large results');
  ui.state.manualBooks = [book('new')];
  ui.activeColumnsForCatalogue(ui.state.manualBooks);
  assert.equal(ui.relatedCache().size, 0, 'a new catalogue render drops closed-dialog references immediately');
  ui.filterRelatedBooks(ui.state.manualBooks);
  assert.equal(ui.relatedCache().size, 1);
  ui.state.hiddenRepositories.clear();
  assert.equal(ui.filterRelatedBooks(ui.state.manualBooks), ui.state.manualBooks, "unfiltered list shares the indexed array");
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

test('restore retains its logical position until asynchronous catalogue rows are available', () => {
  const ui = loadUi();
  ui.setupRestore(restoreState({ query: '', scrollRow: 100 }));
  const scroller = { scrollTop: 0 }, metrics = { scroller, listOffset: 40 }, geometry = { row: 84, gap: 8 };
  ui.restoreCatalogueScrollIfNeeded(metrics, geometry);
  assert.equal(ui.restoreStatus().scroll, 100, 'layout before prepared rows must not consume the saved position');
  assert.equal(scroller.scrollTop, 0);
  ui.setRows(Array.from({ length: 1000 }, (_, i) => book(i)));
  ui.restoreCatalogueScrollIfNeeded(metrics, geometry);
  assert.equal(scroller.scrollTop, 9240);
  assert.equal(ui.restoreStatus().scroll, null);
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

test('visible display cache is bounded and reuses values only until snapshot invalidation', () => {
  const ui = loadUi(), count = ui.countColumnValues(), first = book(0, { note: 'first' });
  assert.equal(ui.visibleColumnValue(first, 'note'), 'first');
  assert.equal(ui.visibleColumnValue(first, 'note'), 'first');
  assert.equal(count(), 1);
  for (let i = 1; i < 500; i += 1) ui.visibleColumnValue(book(i, { note: 'x'.repeat(10000) }), 'note');
  assert.ok(ui.visibleCacheStats().rows <= 128);
  assert.ok(ui.visibleCacheStats().bytes <= 1024 * 1024);
  first.note = 'new snapshot'; ui.clearVisibleColumnValues();
  assert.equal(ui.visibleColumnValue(first, 'note'), 'new snapshot');
});

test('layout frame batches reads before writes, caches geometry during scrolling and releases subscriptions', () => {
  const trace = [], frames = new Map(), observers = []; let nextFrame = 0;
  class Element extends FakeNode {
    constructor(label) {
      super(label); this.isConnected = true; this.handlers = new Map();
      this.clientWidth = 1000; this.scrollHeight = 100000; this.clientHeight = 440;
      this.scrollLeft = 0; this.rect = { top: 100, left: 0, width: 1000, height: 440, bottom: 540 };
      const values = new Map();
      this.style = { getPropertyValue: key => values.get(key) || '', setProperty(key, value) { trace.push('write'); values.set(key, value); }, removeProperty(key) { trace.push('write'); values.delete(key); } };
      this.classList = { toggle() { trace.push('write'); } };
    }
    get parentElement() { return this.parentNode; }
    getRootNode() { return document; }
    getBoundingClientRect() { trace.push('read'); return this.rect; }
    contains(node) { return node === this || this.children.some(child => child.contains?.(node)); }
    addEventListener(type, callback) { if (!this.handlers.has(type)) this.handlers.set(type, new Set()); this.handlers.get(type).add(callback); }
    removeEventListener(type, callback) { this.handlers.get(type)?.delete(callback); }
  }
  const html = new Element('html'), body = new Element('body'), host = new Element('host');
  const list = new Element('list'), header = new Element('header'), anchor = new Element('anchor');
  html.insertBefore(body, null); body.insertBefore(host, null); host.insertBefore(list, null); body.insertBefore(header, null); body.insertBefore(anchor, null);
  const document = { documentElement: html, body, querySelector() { return null; }, querySelectorAll() { return []; }, createElement: tag => new Element(tag),
    addEventListener: html.addEventListener.bind(html), removeEventListener: html.removeEventListener.bind(html) };
  const window = { scrollX: 0, scrollY: 0, innerHeight: 900, addEventListener: body.addEventListener.bind(body), removeEventListener: body.removeEventListener.bind(body) };
  const ui = loadUi({ Element, document, window,
    getComputedStyle(element) { trace.push('read'); return { fontSize: '16px', overflowY: element === host ? 'auto' : 'visible' }; },
    requestAnimationFrame(callback) { const id = ++nextFrame; frames.set(id, callback); return id; }, cancelAnimationFrame(id) { frames.delete(id); },
    ResizeObserver: class { constructor(callback) { this.callback = callback; this.disconnected = false; this.targets = new Set(); observers.push(this); } observe(target) { this.targets.add(target); this.disconnected = false; } disconnect() { this.targets.clear(); this.disconnected = true; } },
    MutationObserver: class { constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this); } observe() {} disconnect() { this.disconnected = true; } },
  });
  Object.assign(ui.el, { catalogScroll: host, bookList: list, catalogHeader: header, catalogHeaderViewport: header, catalogHeaderAnchor: anchor });
  ui.setupRestore(restoreState({ query: '', scrollRow: 100 }));
  let storedScroll = 0;
  Object.defineProperty(host, 'scrollTop', { get() { return storedScroll; }, set(value) {
    if (value === 9200) assert.ok(list.children.length > 2, 'restored scroll is written after rows and spacers are committed');
    trace.push('write'); storedScroll = value;
  } });
  const frame = () => { trace.length = 0; const callbacks = [...frames.values()]; frames.clear(); callbacks.forEach(callback => callback()); const firstWrite = trace.indexOf('write'); assert.ok(firstWrite < 0 || !trace.slice(firstWrite).includes('read'), 'all geometry reads precede style/DOM writes'); };
  ui.bindCatalogLayout();
  frame();
  assert.equal(ui.restoreStatus().scroll, 100, 'an early layout frame cannot discard pending restoration');
  ui.setupLayoutRows(Array.from({ length: 1000 }, (_, i) => book(i)), (_book, _columns, index) => new Element(String(index)));
  ui.renderCatalogVirtualWindow();
  assert.equal(frames.size, 1, 'resize, grid, sticky and rows share one pending frame');
  frame();
  assert.equal(host.scrollTop, 9200); assert.equal(ui.restoreStatus().scroll, null);
  const initial = ui.layoutStats();
  assert.equal(initial.geometryReads, 2);
  for (let i = 1; i <= 20; i += 1) { host.scrollTop = i * 92; ui.paintCatalogWindow(); ui.paintCatalogWindow(); frame(); }
  assert.equal(ui.layoutStats().geometryReads, initial.geometryReads, 'plain scroll reuses dimensions and scroll owner');
  ui.invalidateCatalogGeometry(); frame();
  assert.equal(ui.layoutStats().geometryReads, initial.geometryReads + 1);
  const nextHost = new Element('new host'); body.insertBefore(nextHost, null); nextHost.insertBefore(host, null);
  ui.paintCatalogWindow(); frame();
  assert.equal(ui.layoutStats().ownerDiscoveries, initial.ownerDiscoveries + 2, 'reparenting invalidates scroll-owner discovery');
  observers[1].callback([{ type: 'childList', target: body }]);
  assert.ok(observers[0].targets.has(nextHost), 'the next mutation delivery observes new ancestors even when a geometry read discovered them first');
  frame();
  ui.paintCatalogWindow(); assert.equal(frames.size, 1);
  ui.disposeCatalogUi();
  assert.equal(frames.size, 0); assert.ok(observers.every(observer => observer.disconnected));
  assert.equal(ui.layoutStats().listeners, 0); assert.equal(ui.layoutStats().ancestorListeners, 0);
});

test('catalogue with no editable records does not scan hundreds of thousands of display rows for selection', () => {
  const ui = loadUi();
  const rows = [{ title: 'ספר' }];
  rows[Symbol.iterator] = () => { throw new Error('unnecessary selection scan'); };
  ui.state.manualBooks = [];
  ui.setRows(rows);
  ui.prepareCatalogSelection();
  assert.equal(ui.getSelection().ids.size, 0);
});

test('decorated sort preserves original comparator across languages, equal keys and directions', async () => {
  const ui = loadUi();
  const books = ['ספר 10', 'ספר 2', 'ספר 2', '', 'English', '123', 'א', 'אָ', 'ABC'].map((title, i) =>
    book(i, { title, author: i % 2 ? 'מחבר' : 'English', repository: i % 3 ? 'מאגר א' : 'מאגר ב' }));
  for (const key of ['title', 'author', 'repository']) for (const direction of ['asc', 'desc']) {
    const actual = await ui.sortCatalogAsync(books, key, direction, null);
    assert.deepEqual(plain(actual), plain(ui.sortBookList(books, key, direction)));
    assert.equal(actual.length, books.length);
  }
});

test('styled diagnostic panel preserves opt-in collection, live measurements, counters and reopening', () => {
  const appended = [], controls = new Map(), counters = new Map();
  const node = key => ({ textContent: '', dataset: { diagStat: key }, listeners: {},
    addEventListener(type, callback) { this.listeners[type] = callback; } });
  const panel = {
    hidden: true, attributes: {},
    setAttribute(key, value) { this.attributes[key] = value; },
    querySelector(selector) {
      if (!controls.has(selector)) controls.set(selector, node(selector));
      return controls.get(selector);
    },
    querySelectorAll(selector) {
      assert.equal(selector, '[data-diag-stat]');
      for (const key of ['saved','dropped','scroll','searches','builds','restores','errors']) counters.set(key, node(key));
      return [...counters.values()];
    }
  };
  const ui = loadUi({document: { addEventListener(){}, querySelector(){return null;},
    createElement(tag){assert.equal(tag,'section');return panel;},
    body: {appendChild(value){appended.push(value);}}
  }});
  assert.equal(ui.diagnosticStats().enabled, false);
  ui.toggleSearchDiagnostics();
  assert.equal(panel.hidden, false);
  assert.equal(panel.className, 'diagnostics-panel');
  assert.equal(panel.attributes['aria-labelledby'], 'diagnostics-heading');
  assert.equal(appended.length, 1);
  for (const key of ['query','index','filter','render','paint','total','count','enabled','close','export','copy','clear','export-result']) assert.match(panel.innerHTML, new RegExp('data-diag-'+key+'(?:[ >])'));
  ui.diagLog('search_complete');
  assert.equal(counters.get('searches').textContent,'1');
  assert.equal(counters.get('saved').textContent,'0');
  controls.get('[data-diag-enabled]').listeners.change({target:{checked:true}});
  ui.diagLog('search_complete');
  assert.equal(ui.diagnosticStats().entries,1);
  assert.equal(counters.get('searches').textContent,'2');
  assert.equal(counters.get('saved').textContent,'1');
  ui.setDiagnosticMetrics({query:'תורה',indexMs:2,filterMs:10.5,renderMs:1,paintMs:3,totalMs:16.5,resultCount:1234});
  assert.equal(controls.get('[data-diag-query]').textContent,'תורה');
  assert.equal(controls.get('[data-diag-total]').textContent,'16.5 ms');
  assert.equal(controls.get('[data-diag-count]').textContent,'1,234');
  controls.get('[data-diag-close]').listeners.click();
  assert.equal(panel.hidden,true);
  ui.diagLog('search_complete');
  assert.equal(counters.get('searches').textContent,'2','hidden panel does not update');
  ui.toggleSearchDiagnostics();
  assert.equal(counters.get('searches').textContent,'3');
  assert.equal(appended.length,1);
  assert.equal(ui.diagnosticStats().enabled,true);
});

test('host theme applies surface, density and UI font, resets missing roles independently of reading font size', () => {
  const props=new Map(), style={setProperty(k,v){props.set(k,v)},removeProperty(k){props.delete(k)}};
  const ui=loadUi({document:{addEventListener(){},querySelector(){return null;},documentElement:{style},body:{classList:{toggle(){}}}}});
  ui.applyTheme({mode:'dark',colorScheme:{primary:'#abc',surface:'#111'},surfaces:{panel:'#222',card:'#333',regionBorder:null},radius:8,density:{topBarHeight:44,fieldHeight:36},typography:{uiFont:'Segoe UI, sans-serif',fontSize:32,lineHeight:2}});
  assert.equal(props.get('--font-ui'),'Segoe UI, sans-serif');
  assert.equal(props.get('--surface-panel'),'#222');
  assert.equal(props.get('--surface-region-border'),'transparent');
  assert.equal(props.get('--top-bar-height'),'44px');
  assert.equal(props.get('--font-size-reading'),'32px');
  assert.equal(props.has('--font-size-base'),false);
  assert.equal(style.colorScheme,'dark');
  ui.applyTheme({mode:'light',colorScheme:{primary:'#123'},typography:{uiFontFamily:'Rubik',fontSize:18}});
  assert.equal(props.has('--surface-panel'),false);
  assert.equal(props.has('--top-bar-height'),false);
  assert.equal(props.has('--surface-region-border'),false);
  assert.equal(style.colorScheme,'light');
});
test('startup phase summaries survive disabled detailed diagnostics without collecting query content', () => {
  const ui=loadUi();
  ui.diagLog('catalogue_cache_read_complete',{elapsedMs:42,readMs:30,ingestMs:12,query:'private'});
  ui.diagLog('search_start',{query:'private'});
  assert.equal(ui.diagnosticStats().entries,0);
  const phases=plain(ui.startupPhases());
  assert.equal(phases.length,1);
  assert.equal(phases[0].elapsedMs,42);
  assert.equal(phases[0].readMs,30);
  assert.equal('query' in phases[0],false);
});

test('type filter popup stays above the pinned catalog header and top bar stays highest', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'style.css'), 'utf8');
  const layer = selector => {
    const rule = css.split(selector + ' {')[1]?.split('}')[0];
    assert.ok(rule, 'missing style for ' + selector);
    const match = rule.match(/z-index:\s*(\d+)/);
    assert.ok(match, 'missing z-index for ' + selector);
    return Number(match[1]);
  };
  // The options have their own z-index but are confined to the sticky
  // filters stacking context, so the parent's layer must win.
  assert.ok(layer('.filters') > layer('.catalog-header-viewport.pinned'));
  assert.ok(layer('.filters') > layer('.catalog-header-viewport'));
  assert.ok(layer('.topbar') > layer('.filters'));
});

test('type menu fits the available viewport and never opens underneath the toolbar', () => {
  const ui = loadUi();
  const placement = (rect, height, bar) => JSON.parse(JSON.stringify(ui.typeFilterPopupPlacement(rect, height, bar)));
  assert.deepEqual(placement({ top: 100, bottom: 148 }, 900, 56), { opensUp: false, space: 740 });
  assert.deepEqual(placement({ top: 250, bottom: 298 }, 400, 56), { opensUp: true, space: 182 });
  assert.deepEqual(placement({ top: 100, bottom: 148 }, 200, 56), { opensUp: false, space: 40 });
  assert.deepEqual(placement({ top: 10, bottom: 300 }, 200, 56), { opensUp: false, space: 0 });
});

test('all shipped modals are labelled by a real title and have reachable contents', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'style.css'), 'utf8');
  const dialogs = [...html.matchAll(/<dialog\b([^>]+)>/g)];
  assert.equal(dialogs.length, 8);
  for (const [, attrs] of dialogs) {
    const title = attrs.match(/aria-labelledby="([^"]+)"/)?.[1];
    assert.ok(title, attrs);
    assert.ok(html.includes('<h2 id="' + title + '"'), title);
  }
  const rule = selector => css.split(selector + ' {')[1].split('}')[0];
  assert.match(rule('.export-dialog-content'), /overflow: auto/);
  assert.doesNotMatch(rule('.details-grid'), /max-height|overflow: hidden/);
  assert.doesNotMatch(rule('.details-description'), /line-clamp/);
  assert.match(rule('.personal-folder-selected-actions'), /flex-wrap:wrap/);
  assert.match(rule('\n.search-tools'), /flex-wrap: wrap/);
});

test('themed authors and topics suppress inherited native tooltips in every row', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'script.js'), 'utf8');
  assert.match(source, /if \(value && !\['author', 'subject', 'additionalSubjects'\]\.includes\(column\.key\)\) cell\.title/);
  assert.match(source, /function setBookHoverDetails\(target, book, kind, fallback\) \{\s*target\.title = ''/);
});

test('compact secondary sort exactly preserves all tie breakers, directions and snapshot invalidation', async () => {
  const { loadSearchRuntime } = require('./helpers/search-runtime.cjs');
  const c = loadSearchRuntime({ extraExports: 'sortCatalogAsync,matchingTitlePositions,catalogHeavyScheduler,rememberSortView,takeRecentSortView,choosePhysicalMatchHistory,rememberPhysicalMatches,regroupCatalogueFromView,reusableGroupedView,clearSecondarySortOrder,unfilteredViewStorageKey,setPersistedTitle(record) { persistedUnfilteredView = record; },' });
  try {
    const titles = ['ספר 2','ספר 10','אָב','אב','ABC','abc','','123','ספר-2'];
    const authors = ['אבי','אָבי','English','english','','123','מחבר 2','מחבר 10'];
    const repos = ['מאגר 2','מאגר 10','מאגר-2','HebrewBooks','אוצריא'];
    const input = Array.from({length: 5500}, (_, i) => ({
      id: String(i), uid: 'id'+(i%31), title: titles[i%titles.length], author: authors[i%authors.length],
      repository: repos[i%repos.length], catalogSource: 'manual', topics: ['הלכה, מוסר','מוסר','', 'הלכה'][i%4],
      type: i%2?'text':'pdf', printingYear: String(1800+i%244)
    }));
    const books = c.setBooks(input);
    c.state.repositoryOrder = ['אוצריא','מאגר 10'];
    await c.sortCatalogAsync(books, 'title', 'asc', null);
    assert.ok(c.matchingTitlePositions(books));
    for (const key of ['author','repository','subject','additionalSubjects','type','printingYear']) {
      for (const direction of ['asc','desc']) {
        const actual = await c.sortCatalogAsync(books, key, direction, null);
        const expected = c.sortBookList(books, key, direction);
        assert.equal(actual.length, books.length);
        for (let i=0;i<actual.length;i++) assert.equal(actual[i], expected[i], key+' '+direction+' '+i);
      }
    }
    // A cold restart can derive the same vector from the persisted ascending
    // title order instead of building the title sort again.
    const ord = c.sortBookList(books, 'title', 'asc'), pos = new Map(books.map((item,i) => [item,i]));
    c.clearSecondarySortOrder();
    c.setPersistedTitle({ ...c.indexSnapshotMetadata(books), version: 6,
      viewKey: c.unfilteredViewStorageKey(c.unfilteredViewKey('title','asc')),
      sortedPositions: Uint32Array.from(ord, item => pos.get(item)) });
    c.state.sortKey = 'author';
    assert.ok(c.matchingTitlePositions(books));
    const restoredSort = await c.sortCatalogAsync(books, 'author', 'desc', null);
    assert.deepEqual(plain(restoredSort), plain(c.sortBookList(books, 'author','desc')));
    c.setPersistedTitle(null);
    const previous = c.groupCatalogEditions(ord);
    c.state.refreshSettings.showEditions = true;
    c.state.sortKey = 'title'; c.state.sortDirection = 'asc';
    c.setBase(books, previous);
    c.state.sortKey = 'author';
    const reusable = c.reusableGroupedView(books);
    assert.equal(reusable, previous);
    const sorted = await c.sortCatalogAsync(books, 'author', 'asc', null);
    const regrouped = await c.regroupCatalogueFromView(sorted, reusable, null, () => true);
    assert.deepEqual(plain(regrouped), plain(c.groupCatalogEditions(sorted)));
    c.setTypes(['pdf']);
    assert.equal(c.reusableGroupedView(books), null);
    c.setTypes([]);
    const view = { source: books, key: 'cached-column', books };
    c.rememberSortView(view, books);
    assert.equal(c.takeRecentSortView(books, 'cached-column'), view);
    c.rememberSortView(view, books);
    c.state.sortKey = 'title';
    const query = c.parseAdvancedQuery('מחבר');
    const history = c.choosePhysicalMatchHistory(books, query, c.unfilteredViewKey());
    c.rememberPhysicalMatches(books, c.unfilteredViewKey(), query, history.signature, new Uint32Array([1,3]));
    c.state.sortKey = 'author';
    assert.ok(c.choosePhysicalMatchHistory(books, query, c.unfilteredViewKey()).exact);
    c.setTypes(['pdf']);
    assert.equal(c.choosePhysicalMatchHistory(books, query, c.unfilteredViewKey()).exact, false);
    c.state.repositoryOrder = ['מאגר 2'];
    assert.equal(c.matchingTitlePositions(books), null);
    c.invalidateCatalogDerivedData();
    assert.equal(c.takeRecentSortView(books, 'cached-column'), null);
  } finally { c.catalogHeavyScheduler.dispose(); }
});

test('large distinct-author dictionary uses cooperative exact order beyond 8192 values', async () => {
  const { loadSearchRuntime } = require('./helpers/search-runtime.cjs');
  const c = loadSearchRuntime({ extraExports: 'sortCatalogAsync,catalogHeavyScheduler,' });
  try {
    const n = 12000, books = c.setBooks(Array.from({length:n}, (_,i) => ({
      id:String(i), title:'ספר '+(n-i), author:'מחבר '+(i*17%n), catalogSource:'manual', repository:'אוצריא'
    })));
    await c.sortCatalogAsync(books, 'title', 'asc', null);
    for (const direction of ['asc','desc']) {
      const result = await c.sortCatalogAsync(books,'author',direction,null);
      const expected = c.sortBookList(books,'author',direction);
      assert.equal(result.length,n);
      assert.ok(result.every((item,i)=>item===expected[i]));
    }
  } finally { c.catalogHeavyScheduler.dispose(); }
});

test('compact sort vector survives a temporary large sort memory peak within the shared budget', async () => {
  const { loadSearchRuntime } = require('./helpers/search-runtime.cjs');
  const c = loadSearchRuntime({ extraExports: 'sortCatalogAsync,catalogHeavyScheduler,catalogMemoryBudget,syncCatalogMemoryBudget,matchingTitlePositions,' });
  try {
    const books = c.setBooks(Array.from({length:5000},(_,i)=>({id:String(i),title:'ספר '+i,author:'מחבר '+i%5,repository:'אוצריא'})));
    await c.sortCatalogAsync(books,'title','asc',null);
    const release = c.catalogMemoryBudget.pin('test:temporary-job');
    try {
      c.catalogMemoryBudget.track('test:temporary-job',{bytes:140*1024*1024,entries:1,evict(){}});
      c.syncCatalogMemoryBudget();
      assert.ok(c.matchingTitlePositions(books));
    } finally { c.catalogMemoryBudget.remove('test:temporary-job'); release(); }
    assert.ok(c.matchingTitlePositions(books));
    c.invalidateCatalogDerivedData();
    assert.equal(c.matchingTitlePositions(books),null);
  } finally { c.catalogHeavyScheduler.dispose(); }
});

test('search result count is vertically centered on the input and button row, not the label', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'style.css'), 'utf8');
  const rule = css.split('.search-result-count {')[1].split('}')[0];
  assert.match(rule, /align-self: end/);
  assert.match(rule, /min-height: var\(--field-height\)/);
  assert.match(rule, /display: flex/);
  assert.match(rule, /align-items: center/);
  assert.match(css, /\.hidden\s*\{\s*display: none !important/);
});

test('restored books without a repository can open a safe link or a canonical host ID', async () => {
  const ui = loadUi(), calls = [];
  ui.setRestoreSender(async (method, args) => { calls.push({ method, args }); return true; });
  const row = { dataset: {} };
  const url = 'https://example.org/catalogue/42';
  await ui.activateBook(book(1, { repository: '', openLink: url }), row, false);
  await ui.activateBook(book(2, { repository: '', openLink: 'file:///unsupported', bookUid: 'saved-2' }), row, true);
  assert.deepEqual(plain(calls), [
    { method: 'app.openUrl', args: { url } },
    { method: 'reader.openBook', args: { bookUid: 'saved-2', index: 0 } }
  ]);
});
