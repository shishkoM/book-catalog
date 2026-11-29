const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { performance } = require('node:perf_hooks');

function loadSearchRuntime(options = {}) {
  const file = options.file || path.join(__dirname, '../../script.js');
  let source = fs.readFileSync(file, 'utf8');
  const end = source.lastIndexOf('})();');
  const exports = `
    globalThis.catalog = {
      state, el, combinedBooks, filteredBooks, parseAdvancedQuery, matchesAdvancedQuery,
      buildSearchIndex, serializeSearchIndex, restoreSearchIndexRecord,
      rebindSearchIndexBooks, ensureSearchIndex, indexedSearchCandidates,
      buildFieldSearchIndex, fieldIndexCandidates, ensureFieldSearchIndex,
      getSelectedBookTypesSet, unfilteredViewKey, sortBookList, groupCatalogEditions,
      invalidateCatalogDerivedData, bookSearchHaystack, advancedFieldValue,
      indexSnapshotMetadata: typeof indexSnapshotMetadata === 'function' ? indexSnapshotMetadata : () => ({}),
      setBooks(books) {
        state.hostBooks = books; state.manualBooks = [];
        if (typeof hostCatalogSnapshotMetadata === 'function') markHostCatalogSnapshotCommitted(books, hostCatalogSnapshotMetadata(books));
        invalidateCatalogDerivedData(); return combinedBooks();
      },
      setIndex(books, index) { searchIndexCache = { ...(typeof indexSnapshotMetadata === 'function' ? indexSnapshotMetadata(books) : {}), books, index, bookCount: books.length }; },
      setFieldIndex(field, books, index) { fieldSearchIndexCaches.set(field, { ...(typeof indexSnapshotMetadata === 'function' ? indexSnapshotMetadata(books) : {}), books, index, bookCount: books.length }); },
      setQuery(query) { appliedSearchQuery = query; return ++searchRunGeneration; },
      setBase(books, rows) { unfilteredViewCache = { source: books, key: unfilteredViewKey(), books: rows }; },
      setTypes(types) { savedSelectedBookTypes = types; el.typeFilter = { selectedOptions: types.map(value => ({ value })) }; },
      getIndexOwner() { return searchIndexCache; },
      clearResultCache() { shortQueryResultCache = null; fieldQueryResultCache = null; },
      async build(books) { const owner = { ...(typeof indexSnapshotMetadata === 'function' ? indexSnapshotMetadata(books) : {}), books }; searchIndexCache = owner; const index = await buildSearchIndex(books, owner); return index; },
      ${options.extraExports || ''}
    };
    persistSearchIndex = async () => true;
    persistFieldSearchIndex = async () => true;
    persistUnfilteredView = () => {};
    diagLog = () => {};
    ${options.setup || ''}
  `;
  source = source.slice(0, end) + exports + source.slice(end);
  const storage = new Map();
  const context = vm.createContext({
    console: { ...console, info() {}, debug() {}, warn() {} }, performance,
    setTimeout: options.setTimeout || setTimeout, clearTimeout,
    setInterval, clearInterval, TextEncoder, TextDecoder, Uint8Array, Uint32Array,
    ArrayBuffer, DataView, Map, Set, WeakMap, WeakSet, Intl, AbortController,
    Blob, URL, navigator: {},
    localStorage: { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, String(value)), removeItem: key => storage.delete(key) },
    window: { addEventListener() {} },
    document: { addEventListener() {}, querySelectorAll() { return []; }, hidden: false },
    requestIdleCallback() {}, requestAnimationFrame() { return 0; }, cancelAnimationFrame() {},
    BookCatalogRuntime: fs.existsSync(path.join(path.dirname(file), 'catalog-runtime.js')) ? require(path.join(path.dirname(file), 'catalog-runtime.js')) : undefined,
    BookCatalogIndexCodec: fs.existsSync(path.join(path.dirname(file), 'catalog-index-codec.js')) ? require(path.join(path.dirname(file), 'catalog-index-codec.js')) : undefined,
    BookCatalogQuery: fs.existsSync(path.join(path.dirname(file), 'catalog-query.js')) ? require(path.join(path.dirname(file), 'catalog-query.js')) : undefined,
  });
  vm.runInContext(source, context, { filename: file });
  return context.catalog;
}

module.exports = { loadSearchRuntime };
