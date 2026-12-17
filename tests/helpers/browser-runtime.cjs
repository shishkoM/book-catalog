'use strict';
// Actual Chromium DOM/IndexedDB with an explicitly mocked Otzaria SDK. The
// fixture server is local; no production library or external network is used.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { generateFixture } = require('../../scripts/generate-fixture.cjs');
const ROOT = path.resolve(__dirname, '../..');
const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
function playwright() { return require(require.resolve('playwright', { paths: [process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES, ROOT, process.cwd()].filter(Boolean) })); }
function sourceReader(ref) { return file => ref ? execFileSync('git', ['show', `${ref}:${file}`], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 }) : fs.readFileSync(path.join(ROOT, file)); }
function instrument(source) {
  const end = source.lastIndexOf('})();');
  if (end < 0) throw new Error('Cannot locate catalogue closure');
  return source.slice(0, end) + `
    const testPaint = (predicate, timeoutMessage = () => 'Catalogue paint timed out') => new Promise((resolve, reject) => {
      const deadline = performance.now() + 180000;
      const check = () => {
        if (performance.now() > deadline) return reject(new Error(timeoutMessage()));
        if (predicate()) requestAnimationFrame(() => resolve(performance.now()));
        else requestAnimationFrame(check);
      };
      requestAnimationFrame(check);
    });
    const testSnapshot = () => ({
      query: appliedSearchQuery, draft: el.query?.value, undo: searchUndoQuery, selected: [...state.selectedManualIds],
      indexReady: Boolean(searchIndexCache?.index), indexPartial: Boolean(searchIndexCache?.index?.partial),
      rows: renderedBooks.length, mounted: el.bookList?.querySelectorAll('[data-rendered-index]').length || 0,
      busy: state.loading || searchInProgress, scroll: typeof catalogViewportMetrics === 'function' ? catalogViewportMetrics().scrollTop : 0,
      rowHeight: typeof catalogVirtualStep === 'function' ? catalogVirtualStep().row + catalogVirtualStep().gap : 0,
      layout: typeof catalogLayoutStats === 'object' ? { ...catalogLayoutStats } : null,
      visibleCache: typeof visibleColumnCache === 'object' ? { rows: visibleColumnCache.size, bytes: visibleColumnCacheBytes } : null,
      listeners: typeof catalogUiDisposers === 'object' ? catalogUiDisposers.length : null,
      authorRows: authorDialogBooks.length, topicRows: topicDialogBooks.length, editionRows: editionDialogBooks.length,
      restore: typeof collectCatalogRestoreState === 'function' ? collectCatalogRestoreState() : null,
      ids: renderedBooks.slice(0, 20).map(book => book.bookUid || book.uid || book.id),
    });
    const testStoreSnapshot = async () => {
      if (typeof catalogStorageServices !== 'function') throw new Error('Provider storage runtime is unavailable');
      const { backend, store } = catalogStorageServices(), record = await store.read();
      const descriptor = record?.descriptors?.get('otzaria');
      return { count: record?.books?.length || 0, savedAt: record?.savedAt, snapshot: record?.snapshot,
        descriptor: descriptor || null, chunkKeys: descriptor?.chunks?.map(chunk => chunk.key) || [],
        firstNote: record?.books?.[0]?.note || '', timestamp: record?.books?.[600]?._detailsFetchedAt,
        complete: record?.complete, keys: await backend.keys() };
    };
    if (typeof showStartupWindow === 'function' && sessionStorage.getItem('hold-startup-window') === 'yes') {
      const checkpoint = catalogTaskCheckpoint;
      let resume;
      const gate = new Promise(resolve => { resume = resolve; });
      globalThis.__releaseStartupWindow = () => { sessionStorage.removeItem('hold-startup-window'); resume(); };
      catalogTaskCheckpoint = async (task, force) => {
        if (committedCatalogueView?.partial) await gate;
        return checkpoint(task, force);
      };
    }
    globalThis.__catalogTest = {
      state, el, snapshot: testSnapshot, testPaint,
      restoredSearch() { return typeof diagTypeCounts !== 'undefined' && diagTypeCounts.search_saved_result_restored > 0; },
      fullViewReady() { return committedCatalogueView && !committedCatalogueView.partial && !el.bookList.inert && !state.loading && !searchInProgress; },
      async startupRecordReady(key) {
        const { backend } = catalogStorageServices();
        return backend.transact([key], records => {
          const record = records.get(key), books = combinedBooks();
          return { value: recordMatchesCatalogSnapshot(record, books) && (key !== LAST_SEARCH_RECORD_KEY ||
            record.querySignature === physicalQuerySignature(parseAdvancedQuery(appliedSearchQuery))) };
        });
      },
      searchFrame() {
        return { query: appliedSearchQuery, pending: state.loading || searchInProgress || el.bookList.inert,
          mounted: Boolean(el.bookList.querySelector('[data-rendered-index]')), empty: !el.emptyState.classList.contains('hidden') };
      },
      mountedBooks() {
        return new Map([...el.bookList.querySelectorAll('[data-rendered-index]')].map(row => [renderedBooks[Number(row.dataset.renderedIndex)], row]));
      },
      displayedTitlesMatch() {
        return [...el.bookList.querySelectorAll('[data-rendered-index]')].every(row => {
          const book = renderedBooks[Number(row.dataset.renderedIndex)];
          return book && row.querySelector('.book-title')?.firstChild?.textContent === (columnValue(book, 'title') || '—');
        });
      },
      failSearch(query) {
        const prepare = prepareExactSearchResults;
        prepareExactSearchResults = (...args) => {
          if (args[1] === query) throw new Error('Injected search failure');
          return prepare(...args);
        };
      },
      delayNextSearch(query) {
        delete globalThis.__releaseDelayedSearch;
        const prepare = prepareExactSearchResults;
        prepareExactSearchResults = async (...args) => {
          if (args[1] === query) {
            prepareExactSearchResults = prepare;
            await new Promise(resolve => { globalThis.__releaseDelayedSearch = resolve; });
          }
          return prepare(...args);
        };
      },
      async resultDigest() {
        const rows = renderedBooks.map(row => (row._editionGroup || [row]).map(book => String(book.bookUid || book.uid || book.id)));
        const bytes = new TextEncoder().encode(JSON.stringify(rows));
        const digest = await crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
      },
      async query(value) {
        el.query.value = value; const start = performance.now(); runPendingSearch();
        const painted = await testPaint(() => !state.loading && !searchInProgress &&
          (renderedBooks.length === 0 || el.bookList.querySelector('[data-rendered-index]')) &&
          (!el.catalogLoadingStatus || el.catalogLoadingStatus.classList.contains('hidden')));
        return { elapsedMs: painted - start, ...testSnapshot() };
      },
      clearSelection: clearBookSelection,
      focus: focusBookRowByIndex, zoom: setCatalogZoom,
      metrics: () => typeof catalogViewportMetrics === 'function' ? catalogViewportMetrics() : null,
      invalidateLayout: () => { if (typeof invalidateCatalogGeometry === 'function') invalidateCatalogGeometry(); else { paintCatalogWindow(); scheduleStickyHeader(); } },
      async relatedLookup(kind, value) {
        const author = kind === 'author', title = author ? el.authorTitle : el.topicTitle;
        const start = performance.now();
        const pending = author ? openAuthorDialog(value) : openTopicDialog(value);
        const painted = await Promise.race([
          testPaint(() => title.textContent.endsWith(' ספרים')),
          pending.then(() => testPaint(() => title.textContent.endsWith(' ספרים')))
        ]);
        const rows = author ? authorDialogBooks : topicDialogBooks;
        const bytes = new TextEncoder().encode(JSON.stringify(rows.map(book => String(book.bookUid || book.uid || book.id))));
        const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), b => b.toString(16).padStart(2, '0')).join('');
        if (author) closeAuthorDialog(); else closeTopicDialog();
        await pending;
        return { ms: painted - start, rows: rows.length, digest };
      },
      openRelated(kind) {
        const books = combinedBooks();
        if (kind === 'author') { authorDialogBooks = books; if (!el.authorDialog.open) el.authorDialog.showModal(); renderRelatedBooks(el.authorBookList, books); }
        else { topicDialogBooks = books; if (!el.topicDialog.open) el.topicDialog.showModal(); renderRelatedBooks(el.topicBookList, books); }
      },
      openEditions() { const books = combinedBooks(); openEditionDialog({ ...books[0], _editionGroup: books }); },
      async saveRestore() { return typeof flushCatalogRestoreState === 'function' ? flushCatalogRestoreState() : false; },
      setDraft(value) { el.query.value = value; lastQueryInputValue = value; },
      dispose() { if (typeof disposeCatalogUi === 'function') disposeCatalogUi(); },
      async idle() {
        // Host rows can paint before the host-only write finishes and before
        // init admits the complete-catalogue queue. Quiescent flags alone do not
        // cover that gap, including after waiting for the host-only writer.
        const complete = () => hostBooksCacheIsComplete && completeCatalogSourceBooks === state.hostBooks;
        await testPaint(() => !searchInProgress && !state.loading && !catalogQueueRunning && !catalogRefreshInProgress && complete(),
          () => 'Warm benchmark requires a committed complete catalogue cache: ' + JSON.stringify({
            loading: state.loading, queueRunning: catalogQueueRunning, refreshRunning: catalogRefreshInProgress,
            hostBooks: state.hostBooks.length, cacheComplete: hostBooksCacheIsComplete,
            completeMatchesHost: completeCatalogSourceBooks === state.hostBooks
          }));
        if (typeof catalogCacheWriter === 'function') await catalogCacheWriter.idle?.();
        if (!complete()) throw new Error('Warm benchmark requires a committed complete catalogue cache');
        await new Promise(resolve => setTimeout(resolve, 300));
      },
      storage: {
        inspect: testStoreSnapshot,
        async source() {
          const record = await catalogStorageServices().store.read({ source: 'otzaria' });
          return { count: record?.books?.length || 0, firstNote: record?.books?.[0]?.note || '', descriptor: record?.descriptor || null };
        },
        persist: () => persistCompleteCatalogCache(state.hostBooks),
        pending: () => catalogSourceCoordinator?.stats().running || 0,
        fallbackLease() { catalogSourceCoordinator?.dispose(); catalogSourceCoordinator = null; Object.defineProperty(navigator, 'locks', { configurable: true, value: undefined }); },
        async metadata(value, failPublication = false) {
          const book = state.hostBooks[600]; if (!book) throw new Error('Storage fixture requires at least601 host records');
          book._detailsFetchedAt = value; markHostBooksDirty(state.hostBooks, book);
          const put = IDBObjectStore.prototype.put;
          if (failPublication) IDBObjectStore.prototype.put = function (record, ...args) {
            if (record?.key === 'completeCatalog') throw new DOMException('Injected publication quota failure', 'QuotaExceededError');
            return put.call(this, record, ...args);
          };
          try { return { saved: await persistHostBooksCache(state.hostBooks), ...(await testStoreSnapshot()) }; }
          finally { IDBObjectStore.prototype.put = put; }
        },
        async refresh(label) {
          return withCatalogSourceRefresh('otzaria', async () => {
            __host.sourceRefreshCalls = (__host.sourceRefreshCalls || 0) + 1;
            await new Promise(resolve => { __host.releaseSourceRefresh = resolve; });
            const store = catalogStorageServices().store, rows = [...store.source('otzaria').books];
            rows[0] = { ...rows[0], note: label };
            await store.compareAndReplace('otzaria', rows, { complete: true });
            adoptProviderBooks(store); return { loaded: true };
          });
        },
      },
    };
    testPaint(() => !state.loading && renderedBooks.length > 0 && el.bookList?.querySelector('[data-rendered-index]'))
      .then(painted => { globalThis.__host.bootPaintMs = painted - globalThis.__host.bootAt; });
  ` + source.slice(end);
}
function mockSdkScript({ grouped = false } = {}) {
  return `(() => {
    const handlers = new Map(), persisted = JSON.parse(localStorage.getItem('mock-sdk-storage') || '{}');
    const settings = { auto: false, searchImmediate: false, showEditions: ${JSON.stringify(grouped)}, indexesEnabled: true,
      sources: { otzaria: true, otzar: false, responsa: false, hebrewbooks: false, printing: false },
      indexes: { search: true, topics: false, authors: false, fieldSearch: false } };
    const defaults = { refresh_settings_v1: settings, manual_books_v1: Array.from({ length: 12 }, (_, i) => ({ uid: 'manual-' + i, title: 'ספר אישי לבדיקה ' + i, author: 'מחבר בדיקה', type: 'pdf', repository: 'ספרים אישיים' })),
      hidden_repositories_v1: [], hidden_columns_v1: [], repository_order_v1: [], column_order_v1: [], column_widths_v1: {}, personal_folder_display_settings_v1: { folders: {} }, selected_book_types_v1: [], sort_preference_v1: { key: 'title', direction: 'asc' }, page_zoom_v1: 1 };
    const host = window.__host = { bootAt: performance.now(), bootPaintMs: null, calls: {}, restored: null, failStorage: false, unsaved: false,
      worker: { created: 0, terminated: 0, active: 0, maxActive: 0 }, longTasks: [], heapSamples: [], errors: [] };
    const boot = { app: { version: '0.9.98.1', runMode: 'foreground' }, connectivity: { isOnline: false }, sessionId: 'browser-fixture',
      restore: { reason: 'test-eviction', state: sessionStorage.getItem('hold-startup-window') === 'yes' ? null :
        JSON.parse(sessionStorage.getItem('mock-restore') || 'null') } };
    host.emit = (name, payload) => { for (const callback of handlers.get(name) || []) callback(payload); };
    window.Otzaria = {
      on(name, callback) { if (!handlers.has(name)) handlers.set(name, new Set()); handlers.get(name).add(callback); if (name === 'plugin.boot') queueMicrotask(() => callback(boot)); if (name === 'plugin.ready') queueMicrotask(() => callback({})); },
      async call(method, args = {}) {
        host.calls[method] = (host.calls[method] || 0) + 1;
        if (method === 'storage.list') return Object.keys(persisted);
        if (method === 'storage.remove') { delete persisted[args.key]; localStorage.setItem('mock-sdk-storage', JSON.stringify(persisted)); return true; }
        if (method === 'storage.get') return args.key in persisted ? persisted[args.key] : defaults[args.key] ?? null;
        if (method === 'storage.set') { if (host.failStorage) throw new DOMException('Injected quota failure', 'QuotaExceededError'); persisted[args.key] = args.value; localStorage.setItem('mock-sdk-storage', JSON.stringify(persisted)); return true; }
        if (method === 'library.getBooksPage') return { success: false, error: { code: 'error.unknown_method' } };
        if (method === 'library.getTree') return { title: 'קטלוג בדיקה', categories: [], books: args.includeBooks ? window.__catalogFixture : [] };
        if (method === 'library.resolveCategoryPaths') return [];
        if (method === 'plugin.listInstalled') return [];
        if (method === 'tools.biographies') return [];
        if (method === 'plugin.setRestoreState') { host.restored = args.state; sessionStorage.setItem('mock-restore', JSON.stringify(args.state)); return true; }
        if (method === 'ui.setUnsavedChanges') { host.unsaved = args.hasChanges; return true; }
        if (method === 'reader.openBook' || method === 'ui.copyToClipboard' || method === 'app.openUrl') return true;
        if (method === 'ui.showWarning') return true;
        if (method === 'plugin.backgroundDone') return true;
        throw new Error('Unmocked SDK method: ' + method);
      }
    };
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(...args) { super(...args); host.worker.created++; host.worker.active++; host.worker.maxActive = Math.max(host.worker.maxActive, host.worker.active); this._counted = true; }
      terminate() { if (this._counted) { host.worker.active--; host.worker.terminated++; this._counted = false; } return super.terminate(); }
    };
    if (PerformanceObserver.supportedEntryTypes.includes('longtask')) new PerformanceObserver(entries => { for (const item of entries.getEntries()) { if (host.longTasks.length < 10000) host.longTasks.push({ startTime: item.startTime, duration: item.duration }); } }).observe({ type: 'longtask', buffered: true });
    if (performance.memory) setInterval(() => { if (host.heapSamples.length < 10000) host.heapSamples.push({ at: performance.now(), usedJSHeapSize: performance.memory.usedJSHeapSize }); }, 100);
  })();`;
}
async function createServer({ count = 10000, seed = 259, ref = null, grouped = false } = {}) {
  const read = sourceReader(ref), source = read('script.js');
  const fixture = generateFixture({ count, seed }).map((book, i) => ({ ...book, id: i + 1, source: 'library' }));
  const fixtureScript = `window.__catalogFixture=${JSON.stringify(fixture)};`;
  const script = instrument(source.toString('utf8'));
  const html = read('index.html').toString('utf8').replace(/(<script\b)/i, '<script src="fixture.js"></script><script src="mock-sdk.js"></script>$1');
  const failures = [];
  const server = http.createServer((request, response) => {
    const name = new URL(request.url, 'http://localhost').pathname.replace(/^\//, '') || 'index.html';
    try {
      if (name.includes('..')) throw new Error('invalid path');
      const body = name === 'index.html' ? html : name === 'script.js' ? script : name === 'fixture.js' ? fixtureScript : name === 'mock-sdk.js' ? mockSdkScript({ grouped }) : read(name);
      response.writeHead(200, { 'content-type': name.endsWith('.html') ? 'text/html; charset=utf-8' : name.endsWith('.css') ? 'text/css; charset=utf-8' : 'application/javascript; charset=utf-8', 'cache-control': 'no-store' }); response.end(body);
    } catch (error) { if (name !== 'favicon.ico') failures.push({ name, message: error.message }); response.writeHead(404); response.end('not found'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${server.address().port}/`, close: () => new Promise(resolve => server.close(resolve)), failures,
    metadata: { ref: ref || 'working-tree', scriptSha256: sha256(source), scriptBytes: source.length, fixtureSha256: sha256(JSON.stringify(fixture)), count, seed } };
}
async function launch() {
  const { chromium } = playwright();
  return chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || process.env.CHROMIUM_PATH || chromium.executablePath(), args: ['--no-sandbox', '--enable-precise-memory-info'] });
}
async function attachMetrics(page) {
  const client = await page.context().newCDPSession(page);
  let timeDomain = 'threadTicks';
  try { await client.send('Performance.enable', { timeDomain }); } catch (_) { timeDomain = 'timeTicks'; await client.send('Performance.enable'); }
  return { timeDomain, async sample(gc = false) {
    if (gc) await client.send('HeapProfiler.collectGarbage');
    const [performance, heap, dom] = await Promise.all([client.send('Performance.getMetrics'), client.send('Runtime.getHeapUsage'), client.send('Memory.getDOMCounters')]);
    return { metrics: Object.fromEntries(performance.metrics.map(item => [item.name, item.value])), heap, dom, collectedGarbage: gc };
  }, close: () => client.detach() };
}
async function openCatalogue(browser, server, initScript = null) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'he-IL' });
  if (initScript) await context.addInitScript(initScript);
  const page = await context.newPage();
  page.setDefaultTimeout(180000);
  const errors = [], externalRequests = [];
  page.on('pageerror', error => errors.push(error.stack || error.message));
  await context.route('**/*', route => { if (!route.request().url().startsWith(server.url)) { externalRequests.push(route.request().url()); return route.abort(); } return route.continue(); });
  const cdp = await attachMetrics(page);
  await page.goto(server.url);
  await page.waitForFunction(() => window.__host?.bootPaintMs !== null && window.__host?.bootPaintMs !== undefined);
  return { context, page, cdp, errors, externalRequests };
}
const frame = page => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
const summary = values => { const sorted = values.slice().sort((a, b) => a - b); const length = sorted.length; return { count: length, median: length ? (length % 2 ? sorted[(length - 1) / 2] : (sorted[length / 2 - 1] + sorted[length / 2]) / 2) : null, p95: length >= 30 ? sorted[Math.ceil(length * .95) - 1] : null, min: sorted[0] ?? null, max: sorted.at(-1) ?? null, samples: values }; };
module.exports = { instrument, mockSdkScript, ROOT, createServer, launch, attachMetrics, openCatalogue, frame, summary, playwright };
