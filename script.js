(() => {
  'use strict';

  const STORAGE_KEY = 'manual_books_v1';
  const REPOSITORY_VISIBILITY_KEY = 'hidden_repositories_v1';
  const COLUMN_VISIBILITY_KEY = 'hidden_columns_v1';
  const SORT_PREFERENCE_KEY = 'sort_preference_v1';
  const COLUMN_ORDER_KEY = 'column_order_v1';
  const COLUMN_WIDTHS_KEY = 'column_widths_v1';
  const REPOSITORY_ORDER_KEY = 'repository_order_v1';
  const REFRESH_SETTINGS_KEY = 'refresh_settings_v1';
  const PERSONAL_FOLDER_SETTINGS_KEY = 'personal_folder_display_settings_v1';
  const BOOK_TYPE_FILTER_KEY = 'selected_book_types_v1';
  let savedSelectedBookTypes = (() => { try { const value = JSON.parse(localStorage.getItem(`book_catalog_${BOOK_TYPE_FILTER_KEY}`) || '[]'); return Array.isArray(value) ? value.filter(item => typeof item === 'string') : []; } catch (_) { return []; } })();
  const personalFolderSettings = { folders: {} };
  let personalFolderTreeLoaded = false;
  let personalFolderTreeRoot = null;
  let personalFolderPickerStack = [];
  const PAGE_ZOOM_KEY = 'page_zoom_v1';
  const CATALOG_CACHE_DB = 'book_catalog_cache_v1';
  const INDEX_SIZE_META_KEY = 'book_catalog_index_sizes_v7';
  const BUILD_TRACKING_ID = 306;
  // Store release version; packaging checks it against manifest.json. Internal
  // diagnostic builds do not invalidate persisted index records.
  const PLUGIN_RELEASE_VERSION = '0.1.0';
  const RESPONSA_SERVICE_ID = 'otzaria-responsa';
  const RESPONSA_FIRST_PORT = 39700;
  const RESPONSA_PORT_COUNT = 10;
  const state = { hostBooks: [], manualBooks: [], hiddenRepositories: new Set(), hiddenColumns: new Set(), repositoryOrder: [], columnOrder: [], columnWidths: {}, selectedManualIds: new Set(), pageZoom: 1, loading: true, sortKey: 'title', sortDirection: 'asc', refreshSettings: { auto: false, searchImmediate: true, showEditions: true, sources: { otzaria: true, otzar: true, responsa: true, hebrewbooks: true, printing: true }, indexesEnabled: true, indexes: { search: true, topics: true, authors: true, fieldSearch: true } } };
  // Snapshot revisions are assigned at data commits and stored with their
  // payloads. Opening a catalogue and checking an index never hashes its books.
  const INDEX_SCHEMA_VERSION = 1;
  const SEARCH_NORMALIZATION_VERSION = 1;
  const hostCatalogSnapshots = new WeakMap(), manualCatalogSnapshots = new WeakMap(), combinedCatalogSnapshots = new WeakMap();
  const committedHostCatalogSnapshots = new WeakMap();
  let catalogRevisionSequence = 0;
  let folderCatalogSnapshot = { version: 1, revision: 'empty-folders-v1', orderRevision: 'empty-folders-v1' };
  let savedFolderPayload = {};
  let manualBaseline = null, manualReadReady = false, manualSaving = false;
  let savedManualPayload = [], savedManualSnapshot = null;
  let manualCatalogWriteQueue = Promise.resolve();
  let folderCatalogWriteQueue = Promise.resolve();
  function newCatalogRevision() {
    return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${(++catalogRevisionSequence).toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
  }
  function validCatalogSnapshotMetadata(value) {
    return value?.version === 1 && typeof value.revision === 'string' && value.revision.length > 0 &&
      typeof value.orderRevision === 'string' && value.orderRevision.length > 0;
  }
  function newSourceSnapshot(previous, orderChanged = true) {
    const revision = newCatalogRevision();
    return Object.freeze({ version: 1, revision, orderRevision: !orderChanged && previous?.orderRevision || revision });
  }
  function sourceSnapshotMetadata(table, books, kind) {
    let value = table.get(books);
    if (!value) {
      value = books.length ? newSourceSnapshot() : Object.freeze({ version: 1, revision: `empty-${kind}-v1`, orderRevision: `empty-${kind}-v1` });
      table.set(books, value);
    }
    return value;
  }
  function adoptHostCatalogSnapshot(books, storedMeta) {
    const value = validCatalogSnapshotMetadata(storedMeta) ? Object.freeze({ version: 1, revision: storedMeta.revision, orderRevision: storedMeta.orderRevision }) : newSourceSnapshot();
    hostCatalogSnapshots.set(books, value);
    if (validCatalogSnapshotMetadata(storedMeta)) committedHostCatalogSnapshots.set(books, value);
    return value;
  }
  function hostCatalogSnapshotMetadata(books = state.hostBooks) { return sourceSnapshotMetadata(hostCatalogSnapshots, books, 'host'); }
  function markHostCatalogSnapshotCommitted(books, metadata) {
    const current = hostCatalogSnapshotMetadata(books);
    if (!validCatalogSnapshotMetadata(metadata) || current.revision !== metadata.revision || current.orderRevision !== metadata.orderRevision) return false;
    committedHostCatalogSnapshots.set(books, current);
    return true;
  }
  function hostCatalogSnapshotCommitted(books = state.hostBooks) {
    const snapshot = hostCatalogSnapshotMetadata(books);
    return (!books.length && snapshot.revision === 'empty-host-v1') || committedHostCatalogSnapshots.get(books) === snapshot;
  }
  function commitHostCatalogSnapshot(books, { orderChanged = true } = {}) {
    const value = newSourceSnapshot(hostCatalogSnapshots.get(books), orderChanged);
    hostCatalogSnapshots.set(books, value);
    if (books === state.hostBooks) invalidateCatalogDerivedData();
    return value;
  }
  function manualCatalogSnapshotMetadata(books = state.manualBooks) { return sourceSnapshotMetadata(manualCatalogSnapshots, books, 'manual'); }
  function currentCatalogSnapshot() {
    const host = hostCatalogSnapshotMetadata(), manual = manualCatalogSnapshotMetadata();
    return { version: 1, catalogRevision: host.revision, catalogOrderRevision: host.orderRevision,
      overlayRevision: manual.revision, overlayOrderRevision: manual.orderRevision, exclusionRevision: folderCatalogSnapshot.revision === 'empty-folders-v1' ? folderCatalogSnapshot.revision : 'personal-v2:' + folderCatalogSnapshot.revision };
  }
  function sameCatalogSnapshot(left, right) {
    return Boolean(left && right && left.version === 1 && right.version === 1 &&
      left.catalogRevision === right.catalogRevision && left.catalogOrderRevision === right.catalogOrderRevision &&
      left.overlayRevision === right.overlayRevision && left.overlayOrderRevision === right.overlayOrderRevision &&
      left.exclusionRevision === right.exclusionRevision);
  }
  function indexSnapshotMetadata(books = combinedBooks()) {
    let snapshot = combinedCatalogSnapshots.get(books);
    if (!snapshot) {
      snapshot = books === state.hostBooks ? currentCatalogSnapshot() : { ...currentCatalogSnapshot(), catalogRevision: newCatalogRevision(), catalogOrderRevision: newCatalogRevision() };
      combinedCatalogSnapshots.set(books, Object.freeze(snapshot));
    }
    return { snapshot, indexSchemaVersion: INDEX_SCHEMA_VERSION, normalizationVersion: SEARCH_NORMALIZATION_VERSION };
  }
  function recordMatchesCatalogSnapshot(record, books = combinedBooks()) {
    return Boolean(record && record.indexSchemaVersion === INDEX_SCHEMA_VERSION && record.normalizationVersion === SEARCH_NORMALIZATION_VERSION &&
      sameCatalogSnapshot(record.snapshot, indexSnapshotMetadata(books).snapshot));
  }
  function storedIndexSnapshotMetadata(record) {
    return { snapshot: record?.snapshot, indexSchemaVersion: record?.indexSchemaVersion, normalizationVersion: record?.normalizationVersion };
  }
  async function accountSearchIndexMemory(index, { task = null } = {}) {
    // Count only this index's owned structures. Book payloads belong to the
    // catalogue, and shared typed buffers are charged once per index owner.
    let bytes = 256, entries = 0, work = 0;
    const buffers = new Set();
    const charge = value => {
      if (ArrayBuffer.isView(value)) {
        bytes += 64;
        if (!buffers.has(value.buffer)) { buffers.add(value.buffer); bytes += value.buffer.byteLength; }
      } else if (value instanceof Set) bytes += 64 + value.size * 40;
      else if (Array.isArray(value)) bytes += 32 + value.length * 8;
    };
    const maps = [index.postings, index.shortQueries, index.shortAnyBooks, index.editionGroups];
    for (const parent of [index.fields, index.grams, index.shortGrams]) if (parent) {
      bytes += 64 + parent.size * 64;
      for (const map of parent.values()) maps.push(map);
    }
    for (const map of maps) if (map) {
      bytes += 64;
      for (const [key, value] of map) {
        entries += 1; bytes += 64 + (typeof key === 'string' ? 32 + key.length * 2 : 8); charge(value);
        if (++work % 512 === 0) await catalogTaskCheckpoint(task);
      }
    }
    if (index.order) bytes += 64 + index.order.size * 48;
    if (index.tokenDictionary) {
      bytes += 32 + index.tokenDictionary.length * 8;
      for (const token of index.tokenDictionary) {
        bytes += 32 + String(token).length * 2;
        if (++work % 512 === 0) await catalogTaskCheckpoint(task);
      }
    }
    index.estimateMemoryBytes = bytes;
    index.estimateMemoryEntries = entries;
    return index;
  }
  const naturalCollator = new Intl.Collator('he-IL', { usage: 'sort', sensitivity: 'base', numeric: true, ignorePunctuation: true });
  const AUTHOR_PREFIXES = ['כבוד קדושת', 'כ״ק', 'מורנו ורבנו', 'מורנו הרב', 'הרב הגאון', 'הגאון רבי', 'האדמו״ר', 'אדמו״ר', 'מוהר״ר', 'מוהרר', 'הרה״ג', 'הרהג', 'מרן', 'מורנו', 'רבנו', 'רבינו', 'הגאון', 'הרה״צ', 'הרהצ', 'הצדיק', 'חכם', 'הרב', 'רבי', 'רב', 'ר׳'].map(normalizeText).sort((a, b) => b.length - a.length);
  const AUTHOR_SUFFIXES = ['שליט״א', 'שליטא', 'זצ״ל', 'זצל', 'ז״ל', 'זל', 'זיע״א', 'זיעא', 'ע״ה', 'עה', 'הי״ד', 'היד'].map(normalizeText).sort((a, b) => b.length - a.length);
  const AUTHOR_MINOR_SUFFIXES = ['בן אברהם'].map(normalizeText).sort((a, b) => b.length - a.length);
  let sortCache = createCatalogWeakMemo('memo:sort');
  // WeakMap alone does not bound cached text while catalogue books stay alive.
  // These budgets count retained UTF-16 code units, not total process RAM.
  let searchCache = createSearchTextCache(4096, 2 * 1024 * 1024);
  // A bounded ephemeral scan accelerator, used when the compact index has not
  // finished restoring/building. The old 4k LRU continually evicted documents
  // during a full-catalogue search, normalizing every book on every query.
  // Weak keys ensure cached text never keeps books alive after a refresh.
  let coldQueryDocs = new WeakMap();
  let coldQueryDocBytes = 0;
  let coldQueryDocCount = 0;
  const COLD_QUERY_DOC_LIMIT = 24 * 1024 * 1024;
  function clearColdQueryDocuments() {
    coldQueryDocs = new WeakMap();
    coldQueryDocBytes = 0;
    coldQueryDocCount = 0;
  }
  // Raw text keys share normalized metadata across books. A full-catalogue
  // scan must not evict thousands of identical publisher/year/author values.
  let searchFieldCache = createSearchTextCache(8192, 4 * 1024 * 1024);
  const authorKeyCache = createSearchTextCache(4096, 512 * 1024);
  // Inverted search index built incrementally in the background. The index stores
  // token -> book postings per searchable field, so queries inspect the index
  // rather than rescanning every catalogue record.
  let searchIndexCache = { books: null, index: null, promise: null };
  // Independent per-column indexes are loaded only for field-qualified searches.
  // They are deliberately isolated from the ordinary full-text search cache.
  const fieldSearchIndexCaches = new Map();
  let fieldIndexWorkQueue = Promise.resolve();
  let fieldIndexPersistQueue = Promise.resolve();
  let searchIndexRestoreInProgress = false;
  let persistedSearchIndexRecord = null;
  let persistedSearchIndexLoaded = false;
  let persistedShortSearchIndexRecord = null;
  let persistedShortSearchIndexLoaded = false;
  let persistedShortSearchIndexPromise = null;
  let searchIndexRestorePromise = null;
  let searchIndexPersistenceGeneration = 0;
  let searchIndexPersistPromise = Promise.resolve();
  let exactSearchResultCache = null;
  const recentExactResults = new Map();
  let recentExactBytes = 0;
  const RECENT_EXACT_LIMIT = 12 * 1024 * 1024;
  function clearRecentExactResults() { recentExactResults.clear(); recentExactBytes = 0; }
  function rememberExactResult(record) {
    // The active result has its own memory lease. Keep only a small, bounded
    // history of additional results so switching queries does not rescan.
    const bytes = catalogQueryRowsMemoryBytes(record.rows);
    if (bytes > RECENT_EXACT_LIMIT) return;
    const key = record.signature ?? physicalQuerySignature(parseAdvancedQuery(record.query));
    const old = recentExactResults.get(key);
    if (old) { recentExactBytes -= old.bytes; recentExactResults.delete(key); }
    while (recentExactResults.size && (recentExactResults.size >= 8 || recentExactBytes + bytes > RECENT_EXACT_LIMIT)) {
      const key = recentExactResults.keys().next().value;
      recentExactBytes -= recentExactResults.get(key).bytes; recentExactResults.delete(key);
    }
    recentExactResults.set(key, { ...record, signature: key, bytes }); recentExactBytes += bytes;
    scheduleCatalogMemorySync();
  }
  let exactSearchPreparation = null;
  let queryResultCache = null;
  const positionRemapCache = new WeakMap();
  // Cache the fully sorted/grouped unfiltered catalogue so clearing search never
  // re-sorts and regroups the entire catalogue.
  let unfilteredViewCache = { source: null, key: '', books: null };
  const recentSortViews = new Map();
  let recentSortViewBytes = 0;
  const RECENT_SORT_VIEW_BYTES = 24 * 1024 * 1024;
  // A single compact vector of physical positions: stable secondary order
  // (repository, title, identity, original position). It is derived only from
  // an exact ascending title order, never from grouped display rows.
  let secondarySortOrder = null;
  function clearSecondarySortOrder() { secondarySortOrder = null; }

  function clearRecentSortViews() {
    recentSortViews.clear(); recentSortViewBytes = 0;
  }
  function rememberSortView(view, source) {
    if (!view.books || view.source !== source) return;
    const bytes = catalogRowsMemoryBytes(view.books);
    if (bytes > RECENT_SORT_VIEW_BYTES) return;
    const previous = recentSortViews.get(view.key);
    if (previous) { recentSortViewBytes -= previous.bytes; recentSortViews.delete(view.key); }
    while (recentSortViews.size && (recentSortViews.size >= 2 || recentSortViewBytes + bytes > RECENT_SORT_VIEW_BYTES)) {
      const key = recentSortViews.keys().next().value;
      recentSortViewBytes -= recentSortViews.get(key).bytes; recentSortViews.delete(key);
    }
    recentSortViews.set(view.key, { view, bytes }); recentSortViewBytes += bytes;
    scheduleCatalogMemorySync();
  }
  function takeRecentSortView(source, key) {
    const entry = recentSortViews.get(key);
    if (!entry || entry.view.source !== source) return null;
    recentSortViews.delete(key); recentSortViewBytes -= entry.bytes;
    scheduleCatalogMemorySync();
    return entry.view;
  }

  let lastCatalogueRenderRequest = null;
  let persistedUnfilteredView = null, startupViewReadDeferred = false, startupViewRead = null;
  let catalogViewRestoreSequence = 0;
  let hostBooksCacheStamp = null;
  let hostBooksCacheSignature = null;
  let hostBooksCacheIsComplete = false;
  let catalogSummaryReady = false;
  let cachedHostBooksNeedingViewCleanup = null;
  const normalizedHostSnapshots = new WeakSet();
  const SOURCE_TITLE_LAYOUT = 1;
  const LEGACY_TITLE_REPAIR_KEY = 'book_catalog_legacy_title_repair_v1';
  // Persist only the proof that old cached source titles were actually repaired.
  // This survives a clean host-cache save before every affected index is used.
  let legacyTitleRepairNeeded = (() => { try { return localStorage.getItem(LEGACY_TITLE_REPAIR_KEY) === '1'; } catch (_) { return false; } })();
  const SEARCH_INDEX_BATCH_SIZE = 1200;
  const editableFields = ['title', 'path', 'type', 'note', 'author', 'topics', 'repository', 'serialNumber', 'publisher', 'printingPlace', 'printingYear', 'extraTitles', 'additionalAuthors', 'openLink'];
  const RENDER_BATCH_SIZE = 250;
  const BOOK_DETAILS_MAX_AGE = 24 * 60 * 60 * 1000;
  const ACTIONS_COLUMN_BASE_WIDTH = 128;
  const catalogDerivedCache = { hostBooks: null, manualBooks: null, books: null, bookCount: null, authorIndex: null, topicIndex: null, repositoryIndex: null };
  let unfilteredSignatureCache = new WeakMap();
  const authorBiographyCache = new Map();
  let renderedBooks = [];
  let renderedColumns = [];
  let renderedCount = 0;
  let renderGeneration = 0;
  let initialCatalogPreparation = null;
  let horizontalDrag = null;
  let draggedColumnKey = '';
  let suppressSortClick = false;
  let searchDebounceTimer = null;
  let liveInputStartedAt = null;
  let committedCatalogueView = null;
  let holdingSearchView = false;
  let appliedSearchQuery = '';
  let searchUndoQuery = '';
  let lastQueryInputValue = '';
  let searchRunGeneration = 0;
  let searchInProgress = false;
  // Full diagnostics are opt-in and reachable only through Ctrl+Shift+F12.
  const DIAG_LOG_KEY = 'bookCatalog.performanceLog.v1';
  // Detailed diagnostics are explicitly enabled in the panel and bounded in memory.
  const diagBuffer = BookCatalogRuntime.createDiagnosticBuffer();
  let detailedDiagnosticsEnabled = false;
  const diagTypeCounts = Object.create(null);
  const diagAggregates = { virtualWindow: { count: 0, firstAt: null, lastAt: null, minStart: null, maxStart: null, minEnd: null, maxEnd: null, minScrollTop: null, maxScrollTop: null, minTotalRows: null, maxTotalRows: null, scrollers: {} } };
  let diagWriteTimer = null;
  let diagWritePending = false;
  try { localStorage.removeItem(DIAG_LOG_KEY); } catch (_) {}
  const searchDiagnostics = {
    query: '', generation: 0, startedAt: 0, indexMs: null, filterMs: null,
    renderMs: null, paintMs: null, totalMs: null, resultCount: null, lastUpdatedAt: 0
  };
  let searchDiagnosticsPanel = null;
  let diagSummaryNodes = null;
  const diagSummaryValues = Object.create(null);
  let activeSearchLog = null;
  let lastCompletedSearchLogId = null;
  let pendingSearchPaint = null;
  const searchDiagNow = () => (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now());
  const catalogueStartupMetrics = { startedAt: searchDiagNow(), firstRowsCommittedMs: null, firstRows: null, phases: [], initiallyHidden: document.visibilityState === 'hidden' };
  function diagReadLog() {
    return diagBuffer.rows();
  }
  // Kept as a no-op-compatible cleanup hook for export/pagehide callers.
  // Logs live only in this plugin instance's memory and disappear on restart.
  function flushDiagLog() {
    if (diagWriteTimer) { clearTimeout(diagWriteTimer); diagWriteTimer = null; }
    diagWritePending = false;
  }
  function scheduleDiagLogWrite() {
    // Intentionally no storage writes: diagnostics are session-only.
  }
  function diagLog(type, details = {}) {
    try {
      if (type === 'catalog_virtual_window') {
        const a = diagAggregates.virtualWindow, now = new Date().toISOString();
        a.count += 1; a.firstAt ||= now; a.lastAt = now;
        for (const [key, value, mode] of [['minStart', details.start, 'min'], ['maxStart', details.start, 'max'], ['minEnd', details.end, 'min'], ['maxEnd', details.end, 'max'], ['minScrollTop', details.scrollTop, 'min'], ['maxScrollTop', details.scrollTop, 'max'], ['minTotalRows', details.totalRows, 'min'], ['maxTotalRows', details.totalRows, 'max']]) {
          if (!Number.isFinite(value)) continue;
          a[key] = a[key] == null ? value : mode === 'min' ? Math.min(a[key], value) : Math.max(a[key], value);
        }
        const scroller = String(details.scroller || 'unknown'); a.scrollers[scroller] = (a.scrollers[scroller] || 0) + 1;
        if (searchDiagnosticsPanel && !searchDiagnosticsPanel.hidden) updateDiagLogSummary();
        return;
      }
      diagTypeCounts[type] = (diagTypeCounts[type] || 0) + 1;
      if ((/^(catalogue_startup_|catalogue_cache_read_complete$|catalogue_view_record_load_complete$|base_view_restore_|catalogue_view_prepare_complete$)/.test(type) &&
          catalogueStartupMetrics.firstRowsCommittedMs === null) || type === 'catalogue_first_rows_committed') {
        const phases = catalogueStartupMetrics.phases;
        if (phases.length < 32) {
          const data = typeof details === 'function' ? details() : details;
          const phase = { type, atMs: +(searchDiagNow() - catalogueStartupMetrics.startedAt).toFixed(1), hidden: document.visibilityState === 'hidden' };
          for (const key of ['elapsedMs','yieldWaitMs','yieldCount','groupingMs','processedRows','status','loaded','reason','mode','source','hostBookCount','catalogueBooks','resultRows','completeSnapshot','preparedViewLoaded','readMs','ingestMs']) {
            if (typeof data[key] === 'number' || typeof data[key] === 'boolean' || typeof data[key] === 'string') phase[key] = data[key];
          }
          phases.push(phase);
        }
      }
      if (detailedDiagnosticsEnabled) diagBuffer.push(type, typeof details === 'function' ? details() : details);
      else if (/error|failed|timeout/.test(type)) {
        const value = typeof details === 'function' ? details() : details;
        diagBuffer.push(type, { message: String(value?.message || value?.error || value?.reason || '').slice(0, 500) });
      }
      scheduleDiagLogWrite();
      if (searchDiagnosticsPanel && !searchDiagnosticsPanel.hidden) updateDiagLogSummary();
    } catch (error) { console.warn('[book-catalog diagnostics] log write failed', error); }
  }
  diagLog('diagnostic_session_start', { trackingId: BUILD_TRACKING_ID, manifestVersion: PLUGIN_RELEASE_VERSION, startedAt: new Date().toISOString() });
  window.addEventListener('pagehide', event => {
    flushDiagLog();
    catalogHeavyScheduler.suspend(true);
    if (event.persisted) return;
    catalogHeavyScheduler.dispose(); catalogMemoryBudget.clear();
    catalogSourceCoordinator?.dispose(); catalogSnapshotChannel?.close(); catalogSnapshotChannel = null;
    if (typeof disposeCatalogUi === 'function') disposeCatalogUi();
    clearTimeout(searchDebounceTimer);
    clearTimeout(externalSettingsTimer);
    clearTimeout(noticeAutoHideTimer);
    clearTimeout(backgroundStatusHideTimer);
  });
  function diagQueryInfo(raw) {
    if (!detailedDiagnosticsEnabled) return {};
    let parsed = { clauses: [] }; try { parsed = parseAdvancedQuery(raw); } catch (_) {}
    const clauses = parsed.clauses || [];
    return { query: String(raw || ''), queryChars: Array.from(String(raw || '')).length,
      queryWords: String(raw || '').trim().split(/\s+/).filter(Boolean).length,
      queryType: !String(raw || '').trim() ? 'empty' : !clauses.length ? 'inactive' : clauses.length > 1 ? 'advanced/multi-clause' : (clauses[0]?.kind === 'field' ? `field:${clauses[0].field}` : clauses[0]?.kind || 'plain'),
      clauses: clauses.map(c => ({ kind: c.kind, field: c.field || null, valueChars: String(c.value || '').length })) };
  }
  function updateDiagLogSummary() {
    if (!searchDiagnosticsPanel || searchDiagnosticsPanel.hidden) return;
    const stats = diagBuffer.stats(), counts = diagTypeCounts;
    const values = {
      saved: stats.entries, dropped: stats.dropped, scroll: diagAggregates.virtualWindow.count,
      searches: counts.search_complete || 0, builds: counts.index_build_complete || 0,
      restores: counts.index_restore_complete || 0, errors: counts.error || 0
    };
    // The open panel must not copy the entire diagnostic buffer per event.
    for (const [key, value] of Object.entries(values)) {
      const node = diagSummaryNodes?.[key];
      if (diagSummaryValues[key] === value) continue;
      diagSummaryValues[key] = value;
      const text = value.toLocaleString('he-IL');
      if (node && node.textContent !== text) node.textContent = text;
    }
  }
  async function exportDiagLog() {
    flushDiagLog();
    const rows = diagReadLog();
    const typeCounts = { ...diagTypeCounts };
    const payload = {
      format: 'book-catalog-diagnostics-v2', exportedAt: new Date().toISOString(),
      session: { startedAt: rows[0]?.time || null, endedAt: rows[rows.length - 1]?.time || new Date().toISOString(), eventCount: rows.length, aggregatedScrollWindowCount: diagAggregates.virtualWindow.count, totalDiagnosticActivity: rows.length + diagAggregates.virtualWindow.count, eventsTruncated: diagBuffer.stats().dropped > 0, detailed: detailedDiagnosticsEnabled, buffer: diagBuffer.stats() },
      runtime: { userAgent: navigator.userAgent || null, language: navigator.language || null, platform: navigator.platform || null, online: navigator.onLine, memory: performance?.memory ? { usedJSHeapSize: performance.memory.usedJSHeapSize, totalJSHeapSize: performance.memory.totalJSHeapSize, jsHeapSizeLimit: performance.memory.jsHeapSizeLimit } : null },
      work: { scheduler: catalogHeavyScheduler.stats(), caches: catalogMemoryBudget.stats(), largestCacheOwners: catalogMemoryBudget.describe(), sources: catalogProviderStore?.stats() || null },
      requests: { native: { ...nativeBridgeStats }, metadata: metadataRequestGate.stats(), database: databaseRequestGate.stats(), responsa: responsaRequestGate.stats() },
      build: { trackingId: BUILD_TRACKING_ID, manifestVersion: PLUGIN_RELEASE_VERSION },
      startup: { firstRowsCommittedMs: catalogueStartupMetrics.firstRowsCommittedMs, firstRows: catalogueStartupMetrics.firstRows, initiallyHidden: catalogueStartupMetrics.initiallyHidden, phases: catalogueStartupMetrics.phases.slice(), elapsedSinceStartMs: +(searchDiagNow() - catalogueStartupMetrics.startedAt).toFixed(3) },
      indexCompatibility: { ...indexReleaseMaintenanceState, pendingKeys: indexReleaseMaintenanceState.pendingKeys.slice(), failures: indexReleaseMaintenanceState.failures.map(item => ({ ...item })) },
      titleIndexRepair: { guardActive: legacyTitleRepairNeeded, sourceTitleLayout: SOURCE_TITLE_LAYOUT, mainLayout: persistedSearchIndexRecord?.sourceTitleLayout ?? null, shortLayout: persistedShortSearchIndexRecord?.sourceTitleLayout ?? null, memorySearchLayout: searchIndexCache.index?.sourceTitleLayout ?? null, titleLayout: fieldSearchIndexCaches.get('title')?.index?.sourceTitleLayout ?? null },
      currentCatalogue: { bookCount: (() => { try { return combinedBooks().length; } catch (_) { return null; } })(), hostBookCount: state.hostBooks?.length ?? null, manualBookCount: state.manualBooks?.length ?? null, showEditions: state.refreshSettings.showEditions !== false, renderedRows: renderedBooks?.length ?? null, selectedTypes: getSelectedBookTypes(), indexesEnabled: Boolean(state.refreshSettings.indexesEnabled), indexSettings: state.refreshSettings.indexes || null, refreshInProgress: Boolean(catalogRefreshInProgress) },
      liveSearchDiagnostics: { ...searchDiagnostics, activeSearch: activeSearchLog ? { ...activeSearchLog, perfStart: undefined } : null },
      indexState: { compactSearch: { ready: Boolean(largeSearchMasks.fields.size), bookCount: largeSearchMasks.source?.length ?? 0, fields: [...largeSearchMasks.fields.keys()], retainedBytes: largeSearchMasks.bytes, persisted: largeSearchMasks.persisted, building: Boolean(largeSearchMasks.promise) }, search: { inMemoryReady: Boolean(searchIndexCache.index || largeSearchMasks.fields.size), partial: searchIndexCache.index?.partial === true, bookCount: searchIndexCache.index?.bookCount ?? null, recordVersion: persistedSearchIndexRecord?.version ?? null, shortRecordVersion: persistedShortSearchIndexRecord?.version ?? null, shortRecordReady: Boolean(persistedShortSearchIndexRecord), restoreInProgress: Boolean(searchIndexRestoreInProgress) }, fieldSearch: [...fieldSearchIndexCaches.entries()].map(([field, owner]) => ({ field, inMemoryReady: Boolean(owner?.index), bookCount: owner?.bookCount ?? null, gramCount: owner?.index?.postings?.size ?? null, shortPostingsComplete: owner?.index?.shortPostingsComplete === true, cachedShortQueries: owner?.index?.shortQueries?.size ?? 0 })), preparedView: { version: persistedUnfilteredView?.version ?? null, sourceCount: persistedUnfilteredView?.sourceCount ?? null, physicalOrderLength: persistedUnfilteredView?.sortedPositions?.length ?? null, groupedRows: persistedUnfilteredView?.grouped?.representatives?.length ?? null, inMemoryRows: unfilteredViewCache.books?.length ?? null }, topicsReady: Boolean(catalogDerivedCache.topicIndex), authorsReady: Boolean(catalogDerivedCache.authorIndex), savedSizeMetadata: (() => { try { return JSON.parse(localStorage.getItem(INDEX_SIZE_META_KEY) || '{}'); } catch (_) { return null; } })() },
      eventTypeCounts: typeCounts, aggregates: diagAggregates, events: rows
    };
    const json = JSON.stringify(payload);
    let blob, extension = 'json.gz', compressed = false;
    try {
      if (typeof CompressionStream !== 'function') throw new Error('gzip compression unavailable');
      const stream = new Blob([json]).stream().pipeThrough(new CompressionStream('gzip'));
      blob = await new Response(stream).blob(); compressed = true;
    } catch (_) { blob = new Blob([json], { type: 'application/json;charset=utf-8' }); extension = 'json'; }
    const url = URL.createObjectURL(blob); const a = document.createElement('a');
    a.href = url; a.download = `book-catalog-diagnostics-${new Date().toISOString().replace(/[:.]/g, '-')}.${extension}`;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 3000);
    if (searchDiagnosticsPanel) { const target = searchDiagnosticsPanel.querySelector('[data-diag-export-result]'); if (target) target.textContent = `יוצאו ${rows.length.toLocaleString('he-IL')} אירועים מלאים${compressed ? ' בקובץ gzip דחוס' : ' (ללא דחיסה בדפדפן זה)'}.`; }
  }
  function updateSearchDiagnosticsPanel() {
    if (!searchDiagnosticsPanel || searchDiagnosticsPanel.hidden) return;
    const d = searchDiagnostics;
    const fmt = value => value == null ? 'טרם נמדד' : `${value.toFixed(1)} ms`;
    searchDiagnosticsPanel.querySelector('[data-diag-query]').textContent = d.query || '—';
    searchDiagnosticsPanel.querySelector('[data-diag-index]').textContent = fmt(d.indexMs);
    searchDiagnosticsPanel.querySelector('[data-diag-filter]').textContent = fmt(d.filterMs);
    searchDiagnosticsPanel.querySelector('[data-diag-render]').textContent = fmt(d.renderMs);
    searchDiagnosticsPanel.querySelector('[data-diag-paint]').textContent = fmt(d.paintMs);
    searchDiagnosticsPanel.querySelector('[data-diag-total]').textContent = fmt(d.totalMs);
    searchDiagnosticsPanel.querySelector('[data-diag-count]').textContent = d.resultCount == null ? '—' : d.resultCount.toLocaleString('he-IL');
  }
  function toggleSearchDiagnostics() {
    if (!searchDiagnosticsPanel) {
      searchDiagnosticsPanel = document.createElement('section');
      searchDiagnosticsPanel.id = 'book-catalog-search-diagnostics';
      searchDiagnosticsPanel.dir = 'rtl';
      searchDiagnosticsPanel.hidden = true;
      searchDiagnosticsPanel.className = 'diagnostics-panel';
      searchDiagnosticsPanel.setAttribute('role', 'region');
      searchDiagnosticsPanel.setAttribute('aria-labelledby', 'diagnostics-heading');
      searchDiagnosticsPanel.innerHTML = `
        <header class="diagnostics-header">
          <div class="diagnostics-title">
            <span class="diagnostics-symbol" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12h4l3-7 4 14 3-7h4"/></svg></span>
            <div><h2 id="diagnostics-heading">אבחון ביצועים</h2><p>חיפוש ואינדקסים · Build ${BUILD_TRACKING_ID}</p></div>
          </div>
          <button type="button" class="icon-button diagnostics-close" data-diag-close aria-label="סגירת חלונית האבחון" title="סגירה">×</button>
        </header>
        <div class="diagnostics-body">
          <section class="diagnostics-section" aria-labelledby="diagnostics-search-heading">
            <h3 id="diagnostics-search-heading">חיפוש אחרון</h3>
            <p class="diagnostics-query" data-diag-query dir="auto">—</p>
            <dl class="diagnostics-metrics">
              <div class="diagnostics-metric diagnostics-highlight"><dt>זמן כולל</dt><dd data-diag-total>טרם נמדד</dd></div>
              <div class="diagnostics-metric diagnostics-highlight"><dt>מספר תוצאות</dt><dd data-diag-count>—</dd></div>
              <div class="diagnostics-metric"><dt>הכנת אינדקס</dt><dd data-diag-index>טרם נמדד</dd></div>
              <div class="diagnostics-metric"><dt>איתור וסינון</dt><dd data-diag-filter>טרם נמדד</dd></div>
              <div class="diagnostics-metric"><dt>בניית התצוגה</dt><dd data-diag-render>טרם נמדד</dd></div>
              <div class="diagnostics-metric"><dt>המתנה לציור</dt><dd data-diag-paint>טרם נמדד</dd></div>
            </dl>
          </section>
          <section class="diagnostics-section" aria-labelledby="diagnostics-log-heading">
            <h3 id="diagnostics-log-heading">יומן האבחון</h3>
            <label class="diagnostics-collect">
              <input type="checkbox" data-diag-enabled>
              <span><strong>איסוף אבחון מפורט</strong><small>איסוף אירועים לצורך בדיקת תקלות וביצועים</small></span>
            </label>
            <dl class="diagnostics-counters" data-diag-log-summary>
              <div><dt>אירועים שמורים</dt><dd data-diag-stat="saved">0</dd></div>
              <div><dt>הושמטו</dt><dd data-diag-stat="dropped">0</dd></div>
              <div><dt>חיפושים</dt><dd data-diag-stat="searches">0</dd></div>
              <div><dt>גלילות שסוכמו</dt><dd data-diag-stat="scroll">0</dd></div>
              <div><dt>בניות אינדקס</dt><dd data-diag-stat="builds">0</dd></div>
              <div><dt>שחזורים</dt><dd data-diag-stat="restores">0</dd></div>
              <div><dt>שגיאות</dt><dd data-diag-stat="errors">0</dd></div>
            </dl>
            <details class="diagnostics-help">
              <summary>אודות איסוף הנתונים</summary>
              <p>בשגרה נשמרים מונים ותקצירי שגיאות. איסוף מפורט מתחיל רק לאחר סימון האפשרות, עד 1,500 אירועים וכ־2MiB. האירועים הישנים מפונים בעת הצורך. נתוני גלילה תכופים מסוכמים לטווחים ומונים כדי למנוע קובץ ענק בלי לאבד מדדי גלילה. הייצוא כולל את כל האירועים, סיכומי הגלילה, פרטי הסביבה והגדרות האינדקסים.</p>
            </details>
          </section>
        </div>
        <footer class="diagnostics-footer">
          <div class="diagnostics-actions">
            <button class="primary-button diagnostics-export" type="button" data-diag-export>ייצוא אבחון מלא דחוס</button>
            <button class="tonal-button" type="button" data-diag-copy>העתקת תקציר</button>
            <button class="tonal-button delete-button" type="button" data-diag-clear>מחיקת הלוגים</button>
          </div>
          <p class="diagnostics-feedback" data-diag-export-result role="status" aria-live="polite"></p>
          <p class="diagnostics-shortcut">קיצור פתיחה וסגירה: <kbd dir="ltr">Ctrl+Shift+F12</kbd></p>
        </footer>`;
      diagSummaryNodes = Object.fromEntries([...searchDiagnosticsPanel.querySelectorAll('[data-diag-stat]')].map(node => [node.dataset.diagStat, node]));
      searchDiagnosticsPanel.querySelector('[data-diag-enabled]').addEventListener('change', event => { detailedDiagnosticsEnabled = event.target.checked; updateDiagLogSummary(); });
      searchDiagnosticsPanel.querySelector('[data-diag-close]').addEventListener('click', () => { searchDiagnosticsPanel.hidden = true; });
      searchDiagnosticsPanel.querySelector('[data-diag-export]').addEventListener('click', exportDiagLog);
      searchDiagnosticsPanel.querySelector('[data-diag-copy]').addEventListener('click', async () => { flushDiagLog(); const rows = diagReadLog(); const summary = JSON.stringify({ format: 'book-catalog-diagnostics-summary-v2', eventCount: rows.length, eventTypeCounts: { ...diagTypeCounts }, aggregates: diagAggregates, lastSearch: rows.filter(row => row.type === 'search_complete').slice(-5) }, null, 2); try { await navigator.clipboard.writeText(summary); } catch (_) { const ta = document.createElement('textarea'); ta.value = summary; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove(); } });
      searchDiagnosticsPanel.querySelector('[data-diag-clear]').addEventListener('click', () => { if (confirm('למחוק את כל יומן האבחון המקומי?')) { if (diagWriteTimer) clearTimeout(diagWriteTimer); diagWriteTimer = null; diagWritePending = false; diagBuffer.clear(); for (const key of Object.keys(diagTypeCounts)) delete diagTypeCounts[key]; Object.assign(diagAggregates.virtualWindow, { count: 0, firstAt: null, lastAt: null, minStart: null, maxStart: null, minEnd: null, maxEnd: null, minScrollTop: null, maxScrollTop: null, minTotalRows: null, maxTotalRows: null, scrollers: {} }); localStorage.removeItem(DIAG_LOG_KEY); updateDiagLogSummary(); } });
      document.body.appendChild(searchDiagnosticsPanel);
    }
    searchDiagnosticsPanel.hidden = !searchDiagnosticsPanel.hidden;
    updateSearchDiagnosticsPanel();
    updateDiagLogSummary();
  }
  // Chromium clamps nested setTimeout(0) to ~4ms; thousands of cooperative
  // checkpoints can therefore spend seconds doing nothing. MessageChannel
  // delivers immediate CPU turns without that timer floor. Delayed idle
  // work still uses real timers and remains cancellable.
  function createCatalogTaskTimers() {
    if (typeof MessageChannel === 'undefined') return { setTimer: setTimeout, clearTimer: clearTimeout };
    const channel = new MessageChannel(), pending = new Map();
    let sequence = 0;
    channel.port1.onmessage = event => {
      const callback = pending.get(event.data);
      if (!callback) return;
      pending.delete(event.data); callback();
    };
    return {
      setTimer(callback, wait) {
        if (wait > 0) return { timeout: setTimeout(callback, wait) };
        const id = ++sequence; pending.set(id, callback); channel.port2.postMessage(id); return { id };
      },
      clearTimer(token) { if (token?.timeout !== undefined) clearTimeout(token.timeout); else if (token) pending.delete(token.id); }
    };
  }
  const catalogHeavyScheduler = BookCatalogRuntime.work.createScheduler({ sliceMs: 8, maxRetained: 2, ...createCatalogTaskTimers(), now: searchDiagNow });
  const catalogMemoryBudget = BookCatalogRuntime.work.createMemoryBudget({ maxBytes: 128 * 1024 * 1024, maxEntries: 20000 });
  const catalogMemoryOwners = new Map();
  let catalogMemorySyncPending = false;
  let catalogHeavySequence = 0;

  function createCatalogWeakMemo(budgetKey) {
    let values = new WeakMap(), entries = 0, bytes = 0, reads = 0;
    const primitiveBytes = value => typeof value === 'string' ? 40 + value.length * 2 : 16;
    // These memos contain small scalar records/maps, never catalogue payloads.
    // Weakly collected keys can leave an overestimate until clear, but cannot
    // leave an uncharged live value or create a strong reference to a book.
    const valueBytes = value => {
      if (!value || typeof value !== 'object') return primitiveBytes(value);
      let size = 64;
      if (value instanceof Map) {
        for (const [key, item] of value) size += 48 + primitiveBytes(key) + primitiveBytes(item);
      } else {
        for (const key of Object.keys(value)) size += 24 + primitiveBytes(key) + primitiveBytes(value[key]);
      }
      return size;
    };
    return {
      has: key => values.has(key),
      get(key) {
        const entry = values.get(key);
        if (entry && ++reads % 256 === 0) catalogMemoryBudget.touch(budgetKey);
        return entry?.value;
      },
      set(key, value) {
        const prior = values.get(key), size = 96 + valueBytes(value);
        if (!prior) entries++;
        bytes += size - (prior?.bytes || 0);
        values.set(key, { value, bytes: size }); scheduleCatalogMemorySync();
        return this;
      },
      delete(key) {
        const entry = values.get(key); if (!entry) return false;
        entries--; bytes -= entry.bytes; values.delete(key); scheduleCatalogMemorySync(); return true;
      },
      clear() { values = new WeakMap(); entries = bytes = 0; },
      stats: () => ({ entries, estimatedBytes: bytes })
    };
  }
  function trackCatalogMemory(key, owner, bytes, entries, evict, isPinned = null) {
    if (!owner || !bytes) { catalogMemoryOwners.delete(key); catalogMemoryBudget.remove(key); return; }
    const previous = catalogMemoryOwners.get(key);
    if (previous?.owner === owner && previous.bytes === bytes && previous.entries === entries) return;
    catalogMemoryOwners.set(key, { owner, bytes, entries });
    catalogMemoryBudget.track(key, { bytes, entries, isPinned, evict: () => {
      if (catalogMemoryOwners.get(key)?.owner !== owner) return;
      catalogMemoryOwners.delete(key); evict();
    } });
  }
  const catalogRowMemoryEstimates = new WeakMap();
  function catalogRowsMemoryBytes(rows, sourceCount = rows?.length || 0, viewKey = '') {
    if (!rows) return 0;
    const cached = catalogRowMemoryEstimates.get(rows);
    if (cached !== undefined) return cached;
    let bytes = 256 + rows.length * 8;
    for (const row of rows) {
      // Raw singleton source rows are shared, not new row shells. Actual
      // grouped rows own a shallow clone, membership and label arrays.
      if (row?._editionGroup?.length) bytes += 768 + row._editionGroup.length * 8 + (row._repositoryLabels?.length || 0) * 8;
    }
    catalogRowMemoryEstimates.set(rows, bytes);
    return bytes;
  }
  // Exact results built from a prepared view share its row objects. Charge
  // only the new array and strict-subset shells while the original view is
  // retained; otherwise account the full result normally.
  const querySharedRowsMemory = new WeakMap();
  const catalogViewMemoryTokens = new WeakMap();
  function catalogViewMemoryToken(rows) {
    let token = catalogViewMemoryTokens.get(rows);
    if (!token) { token = {}; catalogViewMemoryTokens.set(rows, token); }
    return token;
  }
  function catalogQueryRowsMemoryBytes(rows) {
    const shared = rows && querySharedRowsMemory.get(rows);
    if (shared && unfilteredViewCache.books && shared.token === catalogViewMemoryToken(unfilteredViewCache.books)) return shared.bytes;
    return catalogRowsMemoryBytes(rows);
  }
  function refreshRecentResultMemory() {
    recentExactBytes = 0;
    for (const [key, record] of recentExactResults) {
      if (record.source !== catalogDerivedCache.books) { recentExactResults.delete(key); continue; }
      record.bytes = catalogQueryRowsMemoryBytes(record.rows);
      recentExactBytes += record.bytes;
    }
    while (recentExactBytes > RECENT_EXACT_LIMIT && recentExactResults.size) {
      const key = recentExactResults.keys().next().value;
      recentExactBytes -= recentExactResults.get(key).bytes; recentExactResults.delete(key);
    }
  }
  function syncCatalogMemoryBudget() {
    catalogMemorySyncPending = false;
    const text = searchCache.stats(), fields = searchFieldCache.stats();
    trackCatalogMemory('text:document', searchCache, text.estimatedBytes, text.entries, () => searchCache.clear());
    // Evict the entire cold-query cache under pressure, never the search index
    // or prepared view just to keep secondary unindexed search acceleration.
    const coldOwner = coldQueryDocs;
    // The entry cap limits separately managed cache owners, not the weak
    // book keys inside this one byte-capped cache. Charging every book against
    // maxEntries=20000 evicted it immediately on 100k-book catalogues.
    trackCatalogMemory('text:cold-query', coldOwner, coldQueryDocBytes, 1,
      () => { if (coldQueryDocs === coldOwner) clearColdQueryDocuments(); });
    trackCatalogMemory('text:fields', searchFieldCache, fields.estimatedBytes, fields.entries, () => searchFieldCache.clear());
    const editionTitles = editionTitleCache.stats();
    trackCatalogMemory('text:edition-title', editionTitleCache, editionTitles.estimatedBytes, editionTitles.entries ? 1 : 0, () => editionTitleCache.clear());
    const authorKeys = authorKeyCache.stats();
    trackCatalogMemory('text:author-key', authorKeyCache, authorKeys.estimatedBytes, authorKeys.entries ? 1 : 0, () => authorKeyCache.clear());
    for (const [key, memo] of [['memo:sort', sortCache], ['memo:author-title', authorTitleSetCache], ['memo:edition', editionGroupKeyCache]]) {
      const stats = memo.stats();
      trackCatalogMemory(key, memo, stats.estimatedBytes, stats.entries ? 1 : 0, () => memo.clear());
    }
    trackCatalogMemory('index:large-search', largeSearchMasks.fields.size && largeSearchMasks.fields !== largeSearchMasks.writing ? largeSearchMasks.fields : null, largeSearchMasks.bytes, largeSearchMasks.fields.size, clearLargeSearchMasks);
    const owner = searchIndexCache, index = owner.index;
    trackCatalogMemory('index:search', index, index?.estimateMemoryBytes || 0, index ? 1 : 0,
      () => { if (searchIndexCache === owner && owner.index === index) owner.index = null; },
      () => Boolean(owner.promise));
    const liveFieldKeys = new Set();
    for (const [field, fieldOwner] of fieldSearchIndexCaches) {
      const key = `index:field:${field}`, fieldIndex = fieldOwner.index; liveFieldKeys.add(key);
      trackCatalogMemory(key, fieldIndex, fieldIndex?.estimateMemoryBytes || 0, fieldIndex ? 1 : 0,
        () => { if (fieldSearchIndexCaches.get(field) === fieldOwner) fieldSearchIndexCaches.delete(field); },
        () => Boolean(fieldOwner.promise));
    }
    for (const key of catalogMemoryOwners.keys()) if (key.startsWith('index:field:') && !liveFieldKeys.has(key)) { catalogMemoryOwners.delete(key); catalogMemoryBudget.remove(key); }
    for (const kind of ['topic', 'author', 'repository']) {
      const map = catalogDerivedCache[`${kind}Index`], key = `index:${kind}`;
      trackCatalogMemory(key, map, map?.estimateMemoryBytes || 0, map ? 1 : 0,
        () => { if (catalogDerivedCache[`${kind}Index`] === map) catalogDerivedCache[`${kind}Index`] = null; },
        () => derivedIndexBuilds.has(kind === 'repository' ? kind : `${kind}s`));
    }
    for (const [key, entry] of recentSortViews) if (entry.view.source !== catalogDerivedCache.books) {
      recentSortViews.delete(key); recentSortViewBytes -= entry.bytes;
    }
    trackCatalogMemory('view:recent-sort', recentSortViews, recentSortViewBytes, recentSortViews.size, clearRecentSortViews);
    if (secondarySortOrder?.source !== catalogDerivedCache.books) clearSecondarySortOrder();
    const sortOwner = secondarySortOrder;
    trackCatalogMemory('sort:secondary', sortOwner, sortOwner?.positions.byteLength || 0, sortOwner ? 1 : 0,
      () => { if (secondarySortOrder === sortOwner) clearSecondarySortOrder(); },
      // A 1M-book positional vector costs only 4MB. Preserve a small vector
      // while a cold sort/group task briefly exceeds the derived-memory budget;
      // it remains fully charged and is discarded on any snapshot change.
      () => sortOwner.source === catalogDerivedCache.books && sortOwner.positions.byteLength <= 8 * 1024 * 1024);
    const base = unfilteredViewCache;
    trackCatalogMemory('view:base', base.books && base, base.books ? catalogRowsMemoryBytes(base.books, base.source?.length, base.key) : 0, base.books ? 1 : 0,
      () => { if (unfilteredViewCache === base) unfilteredViewCache = { source: null, key: '', books: null }; if (numericQueryViewCache?.rows === base.books) { numericQueryViewCache = null; catalogMemoryOwners.delete('view:numeric'); catalogMemoryBudget.remove('view:numeric'); } scheduleCatalogMemorySync(); },
      () => Boolean(shortQueryBasePreparation) || base.books === renderedBooks ||
        (base.source === catalogDerivedCache.books && catalogRowsMemoryBytes(base.books) <= 64 * 1024 * 1024));
    // A prepared view is the primary browsing model, not an expendable
    // derived index. Preserve a reasonably sized current view while queries
    // run; otherwise every index eviction can trigger an entire sort/group.
    const lookup = numericQueryViewCache;
    trackCatalogMemory('view:numeric', lookup, lookup?.estimateMemoryBytes || 0, lookup ? 1 : 0,
      () => { if (numericQueryViewCache === lookup) numericQueryViewCache = null; });
    for (const [key, cached, clear] of [
      ['query:exact', exactSearchResultCache, () => { exactSearchResultCache = null; }],
      ['query:sync', queryResultCache, () => { queryResultCache = null; }]
    ]) trackCatalogMemory(key, cached, cached ? catalogQueryRowsMemoryBytes(cached.rows) : 0, cached ? 1 : 0,
      clear, () => (key === 'query:exact' && searchInProgress) || cached?.rows === renderedBooks);
    for (const [key, record, clear] of [
      ['stored:search', persistedSearchIndexRecord, () => { persistedSearchIndexRecord = null; persistedSearchIndexLoaded = false; }],
      ['stored:short', persistedShortSearchIndexRecord, () => { persistedShortSearchIndexRecord = null; persistedShortSearchIndexLoaded = false; }]
    ]) trackCatalogMemory(key, record, record?.estimateMemoryBytes || 0, record ? 1 : 0, clear,
      () => searchIndexRestoreInProgress || Boolean(searchIndexCache.promise));
    const packedView = persistedUnfilteredView;
    const viewBytes = packedView ? 256 + (packedView.sortedPositions?.byteLength || 0) +
      (packedView.grouped?.positions?.byteLength || 0) + (packedView.grouped?.offsets?.byteLength || 0) +
      (packedView.grouped?.representatives?.byteLength || 0) : 0;
    trackCatalogMemory('stored:view', packedView, viewBytes, packedView ? 1 : 0,
      () => { if (persistedUnfilteredView === packedView) persistedUnfilteredView = null; });
    trackCatalogMemory('related:filtered', relatedFilterCache, relatedFilterCacheBytes, relatedFilterCache.size,
      () => { relatedFilterCache.clear(); relatedFilterCacheBytes = 0; relatedFilterCacheSnapshot = null; });
    trackCatalogMemory('related:biographies', authorBiographyCache, authorBiographyCacheBytes, authorBiographyCache.size,
      () => { authorBiographyCache.clear(); authorBiographyCacheSizes.clear(); authorBiographyCacheBytes = 0; });
    trackCatalogMemory('view:visible', visibleColumnCache, visibleColumnCacheBytes, visibleColumnCache.size, clearVisibleColumnValues);
    refreshRecentResultMemory();
    trackCatalogMemory('query:recent', recentExactResults, recentExactBytes, recentExactResults.size,
      clearRecentExactResults, () => recentExactBytes <= RECENT_EXACT_LIMIT && Boolean(unfilteredViewCache.books));
    trackCatalogMemory('query:physical', physicalMatchHistory, physicalMatchHistoryBytes, physicalMatchHistory.size,
      clearPhysicalMatchHistory, () => physicalMatchHistoryBytes <= PHYSICAL_HISTORY_LIMIT);
    const scratch = queryScratchPool.stats();
    trackCatalogMemory('query:scratch', queryScratchPool, scratch.retainedBytes + scratch.activeBytes,
      scratch.retainedBuffers + scratch.activeBuffers, () => queryScratchPool.trim(), () => queryScratchPool.stats().activeBytes > 0);
    catalogMemoryBudget.trim();
  }
  function scheduleCatalogMemorySync() {
    if (catalogMemorySyncPending) return;
    catalogMemorySyncPending = true;
    Promise.resolve().then(() => { if (catalogMemorySyncPending) syncCatalogMemoryBudget(); });
  }
  async function catalogTaskCheckpoint(task, force = true) {
    // Lightweight CPU-slice checks can happen hundreds of times in a single
    // search. Memory owners are already synchronized via microtasks on changes
    // and at task completion; re-walking the entire budget on every check is
    // redundant and penalizes searches across large catalogues.
    if (task && !force) return task.checkpoint(false);
    syncCatalogMemoryBudget();
    if (task) return task.checkpoint(force);
    return yieldCatalogThread();
  }
  function catalogTaskOptions(options = {}) {
    return { ...options, optional: options.optional ?? (!searchInProgress && !catalogExportRunning && !manualFieldIndexBuildRunning && !catalogRefreshInProgress),
      priority: options.priority ?? (catalogExportRunning || manualFieldIndexBuildRunning || catalogRefreshInProgress ? 0 : searchInProgress ? 10 : 100) };
  }
  function catalogSnapshotTaskKey(prefix, books) { return `${prefix}:${JSON.stringify(indexSnapshotMetadata(books).snapshot)}`; }
  function runCatalogHeavyTask(key, work, options = {}) {
    if (options.task) return options.task.run(key, work);
    return catalogHeavyScheduler.run(key, async task => {
      const memoryKey = `work:${key}`, releaseMemory = catalogMemoryBudget.pin(memoryKey);
      const pins = (options.memoryPins || []).map(key => catalogMemoryBudget.pin(key));
      let peakWorkBytes = 0;
      task.accountMemory = bytes => {
        const value = peakWorkBytes = Math.max(peakWorkBytes, Number(bytes?.peakTrackedBufferBytes ?? bytes) || 0);
        trackCatalogMemory(memoryKey, task, value, 1, () => {}); return value;
      };
      try { return await work(task); }
      finally { catalogMemoryOwners.delete(memoryKey); catalogMemoryBudget.remove(memoryKey); releaseMemory(); for (const release of pins) release(); syncCatalogMemoryBudget(); }
    }, catalogTaskOptions(options));
  }
  function accountStoredIndexMemory(record, options = {}) {
    if (!record || record.estimateMemoryBytes) return Promise.resolve(record);
    const key = JSON.stringify([record.key, record.version, record.savedAt, record.indexSchemaVersion,
      record.normalizationVersion, record.snapshot]);
    return runCatalogHeavyTask(`memory:stored:${key}`, async task => {
      record.estimateMemoryBytes = await BookCatalogRuntime.work.estimateBytes(record, { checkpoint: () => catalogTaskCheckpoint(task) });
      return record;
    }, options);
  }
  function runIndexStorageCodecTask(key, work, options = {}) {
    return runCatalogHeavyTask(`codec:${key}`, work, options);
  }
  function acquireCatalogHeavyOperation(key, { signal, priority = 0 } = {}) {
    const ownedKey = `operation:${key}:${++catalogHeavySequence}`;
    let readyResolve, readyReject, finishResolve, finishReject, lease, released = false;
    const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
    const finished = new Promise((resolve, reject) => { finishResolve = resolve; finishReject = reject; });
    // Suppress a pre-admission abort rejection until the admitted job consumes it.
    finished.catch(() => {});
    const abort = () => { catalogHeavyScheduler.cancel(ownedKey); if (!released) { released = true; finishReject(BookCatalogRuntime.work.abortError()); } };
    if (signal?.aborted) { readyReject(BookCatalogRuntime.work.abortError()); return ready; }
    signal?.addEventListener('abort', abort, { once: true });
    const pending = runCatalogHeavyTask(ownedKey, async task => {
      lease = { task, signal: task.signal, checkpoint: () => catalogTaskCheckpoint(task), wait: promise => task.wait(promise),
        accountMemory: bytes => task.accountMemory(bytes),
        release() { if (released) return; released = true; finishResolve(); } };
      const stop = () => { if (!released) { released = true; finishReject(BookCatalogRuntime.work.abortError()); } };
      task.signal.addEventListener('abort', stop, { once: true });
      try { readyResolve(lease); await finished; }
      finally { task.signal.removeEventListener('abort', stop); }
    }, { priority, optional: false, isCurrent: () => !signal?.aborted });
    pending.catch(readyReject).finally(() => signal?.removeEventListener('abort', abort));
    return ready;
  }

  // Numeric counters only. Avoid serializing library content a second time
  // just for diagnostics, or storing paths and titles in the startup report.
  const nativeBridgeStats = { treeRequests: 0, treeBooks: 0, largestTreeBooks: 0,
    pageRequests: 0, pageBooks: 0, largestPageBooks: 0, slowestPageMs: 0, pageRestarts: 0,
    active: 0, peak: 0, slowestTreeMs: 0, pathRequests: 0, largestPathBatch: 0,
    manualRecords: 0, deferredMigration: false, rateLimitWaits: 0 };
  const metadataRequestGate = BookCatalogRuntime.createRequestGate({ name: 'פרטי ספרים', limit: 12, timeoutMs: 12000 });
  const databaseRequestGate = BookCatalogRuntime.createRequestGate({ name: 'מסד הנתונים', limit: 4, timeoutMs: 120000 });
  const responsaRequestGate = BookCatalogRuntime.createRequestGate({ name: 'בר אילן', limit: 3, timeoutMs: 0 });
  let isOnline = false;
  let stickyFrame = 0;
  let standaloneMode = false;
  const standaloneMemory = new Map();
  const catalogTouches = new Map();
  let lastCatalogInteractionAt = 0;
  // Scroll/pointer handlers call this before repainting the virtual window.
  // Keep it defined in every build: an undefined callback here aborts the scroll
  // handler and leaves only the first materialized rows visible.
  function markCatalogInteraction() { lastCatalogInteractionAt = searchDiagNow(); catalogHeavyScheduler.interact(); }
  let pinchStartDistance = 0;
  let pinchStartZoom = 1;
  let zoomPersistTimer = null;
  let externalSettingsTimer = null;
  let editorDirty = false;
  let detailsGeneration = 0;
  let detailsEnrichmentGeneration = 0;
  let detailsEnrichmentProgress = null;
  let catalogQueueGeneration = 0;
  let catalogQueueRunning = false;
  // Only a fully paged and persisted Otzar catalogue may suppress a later
  // only-missing startup load. A few cached rows are not proof of completion.
  const OTZAR_DISPLAY_REVISION = 1;
  let catalogExportRunning = false;
  const catalogExportWaiters = [];
  const catalogSourceStatus = new Map();
  const externalCatalogReadyPromises = new Map();
  let actionTooltip = null;
  let actionTooltipTimer = null;
  let hoverInfoTooltip = null;
  let hoverInfoTooltipTimer = null;
  let hoverInfoTarget = null;
  let noticeAutoHideTimer = null;
  let backgroundStatusHideTimer = null;
  let backgroundStatusSignature = '';
  let hostVersion = '';
  let appRunMode = 'foreground';
  let pluginSuspended = false;
  let restoredSearchWarmupPending = false;
  let resumeRestoredStartup = null;
  let pendingStartupScan = null;
  let authorDialogGeneration = 0;
  let authorDialogBooks = [];
  let topicDialogBooks = [];
  const relatedRenderTokens = new WeakMap();
  const relatedListViews = new WeakMap();
  const bookHoverDetails = new WeakMap();
  let editionDialogBooks = [];
  let editionRenderToken = 0;
  let catalogRestoreSupported = null;
  let catalogRestorePending = null;
  let catalogRestoreScroll = null;
  let catalogRestoreReady = false;
  let catalogRestoreDisposed = false;
  let catalogRestoreTimer = null;
  let catalogRestoreWrite = null;
  let catalogRestoreDirty = false;
  let catalogRestoreLastSaved = undefined;
  let catalogRestoreDialogObserver = null;
  const catalogRestoreEventDisposers = [];
  const CATALOG_RESTORE_MAX_BYTES = 64 * 1024;
  const catalogUiDisposers = [];
  let catalogUiBound = false;
  const el = {};
  let sdkReady = false;
  let hebrewBooksPluginInstalled = false;
  let resolveSdkReady;
  const sdkReadyEvent = new Promise(resolve => { resolveSdkReady = resolve; });
  let resolvePluginBoot;
  const pluginBootEvent = new Promise(resolve => { resolvePluginBoot = resolve; });
  let lifecycleListenersRegistered = false;
  const appliedThemeProperties = new Set();

  // Register lifecycle listeners as soon as the script is evaluated, not from
  // DOMContentLoaded. Otzaria may emit plugin.boot/plugin.ready before that
  // event; missing either event leaves sdkCall retrying for up to ~60 seconds
  // and, more importantly, leaves the background instance misidentified as
  // foreground. No SDK calls are made until both lifecycle events have arrived.
  let lastAutomaticResumeRefreshAt = 0;
  const AUTOMATIC_RESUME_REFRESH_INTERVAL = 15 * 60 * 1000;
  function scheduleAutomaticResumeRefresh() {
    if (appRunMode === 'background' || state.refreshSettings.auto !== true ||
        standaloneMode || catalogRestoreDisposed || catalogRefreshInProgress) return;
    const now = Date.now();
    if (now - lastAutomaticResumeRefreshAt < AUTOMATIC_RESUME_REFRESH_INTERVAL) return;
    lastAutomaticResumeRefreshAt = now;
    // Otzaria may suspend the foreground WebView and terminate the one-shot
    // background contribution. Refresh on resume instead of assuming a timer
    // can run while the host has suspended this plugin.
    void Promise.resolve().then(() => {
      if (pluginSuspended || catalogRestoreDisposed || catalogRefreshInProgress ||
          appRunMode === 'background' || state.refreshSettings.auto !== true) return;
      return refreshLibraries();
    }).catch(error => console.warn('[book-catalog] automatic resume refresh failed', error));
  }

  function registerLifecycleListeners() {
    if (lifecycleListenersRegistered || !window.Otzaria) return;
    lifecycleListenersRegistered = true;
    window.Otzaria.on('plugin.boot', (payload) => {
      diagLog('catalogue_startup_boot_received');
      appRunMode = clean(payload?.app?.runMode || payload?.runMode || 'foreground').toLowerCase();
      hostVersion = clean(payload?.app?.version);
      captureCatalogRestoreBoot(payload);
      applyTheme(payload?.theme);
      if (payload?.connectivity?.isOnline != null) isOnline = payload.connectivity.isOnline === true;
      console.info('[book-catalog perf] plugin.boot received', { runMode: appRunMode });
      resolvePluginBoot(payload);
    });
    window.Otzaria.on('plugin.ready', (payload) => {
      sdkReady = true;
      diagLog('catalogue_startup_ready_received');
      applyTheme(payload?.theme);
      if (payload?.connectivity?.isOnline != null) isOnline = payload.connectivity.isOnline === true;
      console.info('[book-catalog perf] plugin.ready received');
      resolveSdkReady();
    });
    window.Otzaria.on('theme.changed', applyTheme);
    window.Otzaria.on('settings.changed', handleSettingsChanged);
    window.Otzaria.on('plugin.suspended', () => {
      pluginSuspended = true; catalogHeavyScheduler.suspend(true);
      if (typeof flushCatalogRestoreState === 'function') void flushCatalogRestoreState();
    });
    window.Otzaria.on('plugin.resumed', () => {
      pluginSuspended = false; catalogHeavyScheduler.suspend(false);
      // The first read will already see the latest committed snapshot.
      if (resumeRestoredStartup) { resumeRestoredStartup(); return; }
      // A native WebView may be frozen during a background publication.
      // Reconcile before rearming a timer whose broadcast was delayed.
      const waiting = pendingStartupScan;
      void reloadSharedCatalogSnapshot().then(changed => {
        if (!waiting || waiting !== pendingStartupScan) return;
        if (changed) waiting.cancel();
        else waiting.resume();
      });
      if (appRunMode !== 'background') {
        scheduleShortSearchWarmup();
        scheduleIndexReleaseMaintenance('plugin-resumed');
        scheduleAutomaticResumeRefresh();
      }
    });
  }

  registerLifecycleListeners();
  Promise.resolve().then(registerCatalogSnapshotUpdates);
  window.addEventListener('pageshow', () => { catalogHeavyScheduler.suspend(false); });
  if (window.__bookCatalogBackgroundBoot) {
    const bootstrap = window.__bookCatalogBackgroundBoot;
    appRunMode = 'background'; sdkReady = true;
    if (bootstrap.boot?.connectivity?.isOnline != null) isOnline = bootstrap.boot.connectivity.isOnline === true;
    hostVersion = clean(bootstrap.boot?.app?.version);
    state.refreshSettings = normalizeRefreshSettings(bootstrap.settings);
    resolvePluginBoot(bootstrap.boot); resolveSdkReady();
  }
  if (document.readyState === 'interactive' || document.readyState === 'complete') Promise.resolve().then(init);
  else document.addEventListener('DOMContentLoaded', init);
  listenCatalogUi(window, 'resize', positionActionTooltip, { passive: true });
  listenCatalogUi(window, 'scroll', positionActionTooltip, { passive: true, capture: true });

  async function loadStartupPreferences() {
    const startedAt = searchDiagNow();
    await Promise.all([loadManualBooks(), loadRepositoryVisibility(), loadRepositoryOrder(), loadColumnVisibility(), loadRefreshSettings(), loadPersonalFolderSettings(), loadColumnOrder(), loadColumnWidths(), loadPageZoom(), loadSortPreference(), loadSelectedBookTypesPreference()]);
    applyCatalogRestorePreferences();
    diagLog('catalogue_startup_preferences_ready', {
      elapsedMs: +(searchDiagNow() - startedAt).toFixed(3),
      manualBooks: state.manualBooks.length,
      selectedFolders: Object.values(personalFolderSettings.folders).filter(config => config?.selected === true).length,
      mode: state.refreshSettings.showEditions === false ? 'flat' : 'grouped'
    });
  }

  async function waitForStartupScan(background, elapsedMs = 0) {
    const started = searchDiagNow();
    const waiting = BookCatalogRuntime.createStartupWait({
      elapsedMs,
      canStart: () => background || (!document.hidden && !pluginSuspended),
      probe: async () => {
        const settings = unwrap(await sdkCall('storage.get', { key: REFRESH_SETTINGS_KEY }));
        if (background) {
          state.refreshSettings = normalizeRefreshSettings(settings?.value ?? settings);
          return state.refreshSettings.auto;
        }
        return true;
      }
    });
    pendingStartupScan = waiting;
    const panel = !background && document.getElementById('startupWait');
    const now = !background && document.getElementById('startCatalogNow');
    if (!background) {
      document.addEventListener('visibilitychange', waiting.resume);
      now?.addEventListener('click', waiting.now);
      if (!state.hostBooks.length) {
        setCatalogLoadingStatus(false);
        if (el.summary) el.summary.textContent = 'ממתין לטעינת הספרייה';
        panel?.classList.remove('hidden');
      }
    }
    try {
      const reason = await waiting.ready;
      diagLog('catalogue_startup_scan_wait', { reason, elapsedMs: Math.round(searchDiagNow() - started) });
      if (reason === 'busy' && !background) {
        showNotice('אוצריא עדיין עמוסה. לטעינה ידנית יש ללחוץ על ״רענון ספריות״.', false, true);
        if (!state.hostBooks.length) { rebuildTypeFilter(); render(); }
      }
      return !catalogRestoreDisposed && (reason === 'responsive' || reason === 'requested');
    } finally {
      pendingStartupScan = null;
      if (!background) {
        document.removeEventListener('visibilitychange', waiting.resume);
        now?.removeEventListener('click', waiting.now);
        panel?.classList.add('hidden');
      }
    }
  }

  function supersedeStartupScan() {
    pendingStartupScan?.cancel();
    BookCatalogRuntime.noteForegroundRead();
  }

  // A hidden window publishes host providers only. Manual entries and folder
  // filters belong to the foreground view and are never part of a source write.
  async function runBackgroundRefresh() {
    try {
      if (state.refreshSettings.auto !== true) return;
      const bootstrap = window.__bookCatalogBackgroundBoot;
      const startedAt = bootstrap?.startedAt ?? Date.now();
      if (!bootstrap?.waited && !await waitForStartupScan(true)) return;
      if (catalogRestoreDisposed || BookCatalogRuntime.foregroundReadSince(startedAt)) return;
      await loadCachedHostBooks();
      if (catalogRestoreDisposed || BookCatalogRuntime.foregroundReadSince(startedAt)) return;
      state.loading = false;
      if (state.refreshSettings.sources.otzaria &&
          !await loadHostBooks({ deferCommit: true, silent: true })) return;
      await startCatalogBackgroundQueue({ onlyMissing: false });
    } catch (error) { console.warn('[book-catalog] background refresh failed', error); }
    finally { state.loading = false; await finishBackgroundStartup(); }
  }

  async function init() {
    if (window.__bookCatalogBackgroundBoot) {
      await Promise.all([pluginBootEvent, sdkReadyEvent]);
      return runBackgroundRefresh();
    }
    for (const id of ['summary', 'addBook', 'importExcel', 'refreshLibraries', 'exportExcel', 'settingsButton', 'settingsDialog', 'settingsTitle', 'settingsMainView', 'displaySettingsView', 'refreshSettingsView', 'repositorySettingsView', 'columnSettingsView', 'personalFoldersView', 'addPersonalFolder', 'closePersonalFolderPicker', 'personalFolderPicker', 'personalFolderSelected', 'refreshSettingsRow', 'displaySettingsRow', 'settingsBackFromDisplay', 'settingsBackFromRefresh', 'settingsBackFromRepository', 'settingsBackFromColumn', 'personalFoldersRow', 'settingsBackFromPersonalFolders', 'loadPersonalFolderTree', 'personalFolderTree', 'personalFolderStatus', 'closeSettingsDialog', 'autoRefreshEnabled', 'searchImmediateEnabled', 'showEditionsEnabled', 'refreshSourceList', 'refreshIndexList', 'indexesEnabled', 'saveRefreshSettings', 'clearCatalogCache', 'verifyIndexSizes', 'indexSizeAuditStatus', 'indexReleaseStatus', 'repositoryVisibility', 'columnVisibility', 'zoomOut', 'zoomValue', 'zoomIn', 'zoomReset', 'excelFile', 'query', 'runSearch', 'searchResultCount', 'exportSearchExcel', 'typeFilter', 'typeFilterDropdown', 'typeFilterButton', 'typeFilterOptions', 'clearFilters', 'bulkActions', 'selectedCount', 'deleteSelected', 'clearSelection', 'notice', 'catalogHeaderAnchor', 'catalogHeaderViewport', 'catalogHeader', 'catalogScroll', 'bookList', 'showMore', 'backgroundStatus', 'catalogLoadingStatus', 'emptyState', 'bookDialog', 'bookForm', 'dialogTitle', 'editId', 'editTargetUid', 'manualRepository', 'manualTitle', 'manualPath', 'manualType', 'manualNote', 'manualAuthor', 'manualSubject', 'manualAdditionalSubjects', 'manualPublisher', 'manualPrintingPlace', 'manualPrintingYear', 'manualExtraTitles', 'manualAdditionalAuthors', 'manualSerialNumber', 'manualOpenLink', 'closeDialog', 'cancelDialog', 'exportDialog', 'closeExportDialog', 'selectAllRepositories', 'exportRepositoryList', 'exportSelected', 'repositoryDialog', 'closeRepositoryDialog', 'selectAllVisibleRepositories', 'visibleRepositoryList', 'saveRepositoryVisibility', 'columnDialog', 'closeColumnDialog', 'selectAllVisibleColumns', 'visibleColumnList', 'saveColumnVisibility', 'detailsDialog', 'detailsTitle', 'closeDetailsDialog', 'detailsLoading', 'detailsBody', 'authorDialog', 'authorTitle', 'closeAuthorDialog', 'authorMeta', 'authorBookList', 'topicDialog', 'topicTitle', 'closeTopicDialog', 'topicBookList', 'editionDialog', 'editionTitle', 'editionAuthorTitle', 'editionCommonMeta', 'closeEditionDialog', 'editionBookList']) el[id] = document.getElementById(id);
    bindEvents();
    if (!window.Otzaria) {
      standaloneMode = true;
      state.hostBooks = [];
      await loadStartupPreferences();
      state.loading = false;
      applySearchMode();
      el.refreshLibraries.disabled = true;
      el.refreshLibraries.title = 'רענון ספריות אוצריא זמין רק מתוך תוכנת אוצריא';
      rebuildTypeFilter();
      render();
      setCatalogLoadingStatus(false);
      showNotice('מצב דפדפן: ניתן לייבא קובץ אקסל ולעבוד עם הספרים שיובאו. ספרי אוצריא נטענים רק כאשר התוסף נפתח מתוך אוצריא.');
      return;
    }
    registerLifecycleListeners();
    // Some hosts use the UI entry point for background activation. Resolve
    // runMode before loading any large preference or opening a second cache.
    const boot = await pluginBootEvent;
    if (appRunMode === 'background') {
      await sdkReadyEvent;
      await loadRefreshSettings();
      return runBackgroundRefresh();
    }
    const restored = ['session', 'crashed'].includes(boot?.restore?.reason);
    // Restoring a tab is not a search request. Defer speculative index work
    // until the reader actually enters search. Exact results, on-demand
    // indexes, release checks and explicit refreshes still run normally.
    restoredSearchWarmupPending = restored;
    // A session can restore a WebView already suspended by the host.
    // Do not materialize its entire catalogue behind the active tab.
    while (restored && pluginSuspended && !catalogRestoreDisposed) {
      await new Promise(resolve => { resumeRestoredStartup = resolve; });
      resumeRestoredStartup = null;
    }
    if (catalogRestoreDisposed) return;
    // Read local records while the SDK preferences are arriving. Applying the
    // exclusions/display mode first avoids preparing 260k default rows and then
    // abandoning them for the actual 254k-book snapshot a moment later.
    const startupStartedAt = searchDiagNow();
    setCatalogLoadingStatus(true);
    const cachedBooksReady = loadCachedHostBooks();
    const preferencesReady = (async () => {
      const lifecycleStartedAt = searchDiagNow();
      await Promise.all([pluginBootEvent, sdkReadyEvent]);
      diagLog('catalogue_startup_lifecycle_ready', { elapsedMs: +(searchDiagNow() - lifecycleStartedAt).toFixed(3), runMode: appRunMode });
      void detectHebrewBooksPlugin();
      await loadStartupPreferences();
    })();
    // The validated boot state already tells us which IndexedDB record to
    // prefetch. Its snapshot, view and query are checked again before use.
    const restoringSearch = !!parseAdvancedQuery(catalogRestorePending?.query || '').clauses.length;
    startupViewReadDeferred = restoringSearch;
    await Promise.all([cachedBooksReady, preferencesReady,
      restoringSearch ? loadLastSearchResult() : loadPersistedUnfilteredView()]);
    if (!appliedSearchQuery.trim() || !state.refreshSettings.indexesEnabled || state.refreshSettings.indexes?.search === false) {
      lastSearchRecord = null;
    }
    foregroundStarting = true;
    state.loading = false;
    applySearchMode();
    diagLog('catalogue_startup_inputs_ready', {
      elapsedMs: +(searchDiagNow() - startupStartedAt).toFixed(3),
      hostBooks: state.hostBooks.length, completeSnapshot: hostBooksCacheIsComplete,
      preparedViewLoaded: Boolean(persistedUnfilteredView), runMode: appRunMode,
      savedSearchRequested: restoringSearch, savedSearchLoaded: Boolean(lastSearchRecord)
    });
    try {
      // Prefer the last saved combined catalogue for an immediate first paint.
      // A host-only cache is deliberately not painted: wait for the first enabled
      // external provider, then show one unified list rather than a host-only list
      // that is immediately replaced by a larger catalogue.
      const hasReadyCachedSource = hostBooksCacheIsComplete || state.hostBooks.some(book => book?.source === 'external');
      if (hasReadyCachedSource && state.hostBooks.length) {
        setCatalogLoadingStatus(false);
        const typeFilterStartedAt = searchDiagNow();
        rebuildTypeFilter(lastSearchRecord || persistedUnfilteredView);
        diagLog('catalogue_startup_type_filter_ready', { elapsedMs: searchDiagNow() - typeFilterStartedAt, catalogueBooks: combinedBooks().length });
        const requestStartedAt = searchDiagNow();
        render();
        diagLog('catalogue_startup_cached_render_requested', { elapsedMs: searchDiagNow() - requestStartedAt });
        const cachedPreparation = initialCatalogPreparation?.promise;
        if (cachedPreparation) await cachedPreparation;
        else if (exactSearchPreparation?.promise) await exactSearchPreparation.promise;
      } else {
        setCatalogLoadingStatus(true);
      }
      // A visible restored tab can refresh its saved view before the delayed
      // app.startup worker arrives. Fresh opens retain normal cache behavior.
      const refreshInView = () => state.refreshSettings.auto && (restored ||
        (Array.isArray(boot?.permissions) && !boot.permissions.includes('app.run_on_startup')));
      const needsLayoutUpgrade = state.refreshSettings.sources.otzar &&
        catalogProviderStore?.sources.has('otzar') && !providerAlreadyDisplayed('otzar');
      if (restored && (refreshInView() || !hostBooksCacheIsComplete || !catalogSummaryReady || needsLayoutUpgrade)) {
        if (!await waitForStartupScan(false, searchDiagNow() - startupStartedAt)) return;
        if (!state.hostBooks.length) setCatalogLoadingStatus(true);
      }
      const refreshHere = refreshInView();
      if (refreshHere) BookCatalogRuntime.noteForegroundRead();
      if ((refreshHere || (!state.hostBooks.length && !hostBooksCacheIsComplete)) && state.refreshSettings.sources.otzaria) {
        if (!refreshHere && state.refreshSettings.auto) BookCatalogRuntime.noteForegroundRead();
        const loaded = await loadHostBooks({ deferCommit: true, silent: true });
        if (!loaded) {
          setCatalogLoadingStatus(false);
          rebuildTypeFilter();
          render();
          return;
        }
      }
      // A complete snapshot is immediately usable, even if some optional
      // providers (e.g. a local service) were unavailable at the last refresh.
      // Older Otzar layouts still need their one-time display migration.
      if (refreshHere || !hostBooksCacheIsComplete || !catalogSummaryReady || needsLayoutUpgrade) {
        await startCatalogBackgroundQueue({ onlyMissing: !refreshHere, renderFirstAvailable: !hasReadyCachedSource });
      } else {
        diagLog('catalogue_startup_cache_only', { hostBookCount: state.hostBooks.length });
      }
      setCatalogLoadingStatus(false);
      // A no-op queue must leave the in-flight cached render alone. A queue
      // commit (or a user action) may already have requested the current view.
      const currentBooks = combinedBooks(), currentViewKey = unfilteredViewKey();
      const currentRenderRequested = lastCatalogueRenderRequest?.source === currentBooks &&
        lastCatalogueRenderRequest?.viewKey === currentViewKey &&
        lastCatalogueRenderRequest?.query === appliedSearchQuery;
      if (!currentRenderRequested) {
        rebuildTypeFilter();
        render();
      }
      diagLog('catalogue_startup_display_requested', {
        elapsedMs: +(searchDiagNow() - startupStartedAt).toFixed(3),
        catalogueBooks: currentBooks.length, reusedRenderRequest: currentRenderRequested,
        renderGeneration, mode: state.refreshSettings.showEditions === false ? 'flat' : 'grouped'
      });
      // The completed render schedules warmup itself. Do not start a second
      // base-view preparation while the first one is still yielding.
      if (unfilteredViewCache.source === currentBooks && unfilteredViewCache.key === currentViewKey && unfilteredViewCache.books) scheduleShortSearchWarmup();
      // Do not eagerly restore the full search index after the catalogue is shown.
      // Short queries restore only compact positional postings. Expanding that
      // partial index in the background creates a second, CPU-heavy restore that
      // competes with opening books and switching plugins. Full restore is lazy:
      // it happens only when the user submits a query that actually needs it.
      // Background preparation is independent from library synchronization.
      // No delayed Otzaria rescan is performed after startup.
    } finally {
      foregroundStarting = false;
      // A background publication can arrive while IndexedDB or a saved
      // view is still being read. Check its revision once after first paint.
      if (sharedStartupUpdate && !pluginSuspended && !catalogRestoreDisposed) {
        sharedStartupUpdate = false;
        await reloadSharedCatalogSnapshot();
      }
    }
  }

  function setCatalogLoadingStatus(visible) {
    if (!el.catalogLoadingStatus) return;
    // Lazy rendering deliberately leaves rows for later scrolling; that is not
    // a loading operation. Show the indicator only for an explicit operation
    // (for example, a submitted search or a repository refresh).
    const shouldShow = Boolean(visible || searchInProgress) && ((!holdingSearchView && !committedCatalogueView?.partial) || catalogRefreshInProgress || state.loading);
    const label = el.catalogLoadingStatus.querySelector('span:not(.catalog-loading-spinner)');
    // The cache may contain an index for an older catalogue snapshot. Only call
    // the index ready when it belongs to the exact current combined book list.
    const message = searchInProgress ? 'מחפש ספרים…' : 'מכין תצוגת ספרים…';
    if (shouldShow && label && label.textContent !== message) label.textContent = message;
    el.catalogLoadingStatus.classList.toggle('hidden', !shouldShow);
    el.catalogLoadingStatus.setAttribute('aria-hidden', String(!shouldShow));
  }

  // The catalogue is refreshed only by explicit user action or the existing
  // Otzaria lifecycle/settings flows. Never run a delayed full-library scan on
  // every plugin opening: the SDK may return equivalent records with transient
  // metadata differences, which previously produced false update notifications.

  async function prepareCatalogIndexesInBackground() {
    // Do not restore or build large indexes automatically in a background host.
    // In Otzaria's embedded webview this work can still compete for CPU/memory
    // with the visible catalogue and cause long pauses after the first results.
    // Search restores only the compact index it actually needs; author/topic
    // indexes are restored on demand when their respective UI is opened.
    diagLog('background_index_preparation_skipped', { reason: 'avoid-background-main-thread-contention' });
  }

  let backgroundStartupFinished = false;
  async function finishBackgroundStartup() {
    if (appRunMode !== 'background' || !window.Otzaria || backgroundStartupFinished) return;
    backgroundStartupFinished = true;
    try { await sdkCall('plugin.backgroundDone'); }
    catch (error) { console.warn('[book-catalog] could not stop startup background instance', error); }
  }

  function applySearchMode() {
    const immediate = state.refreshSettings.searchImmediate !== false;
    if (!immediate && searchDebounceTimer !== null) {
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
      liveInputStartedAt = null;
      releaseHeldSearchView();
    }
    if (el.runSearch) {
      el.runSearch.classList.toggle('hidden', immediate);
      el.runSearch.setAttribute('aria-hidden', String(immediate));
    }
    if (el.searchImmediateEnabled) el.searchImmediateEnabled.checked = immediate;
  }

  function bindEvents() {
    if (catalogUiBound) return;
    catalogUiBound = true;
    catalogRestoreDisposed = false;
    bindCatalogRestoreEvents();
    // Use an app-owned tooltip for author/topic hover labels. Native title bubbles
    // can be misplaced by the embedded Otzaria webview (often at the screen corner).
    listenCatalogUi(document, 'pointerover', event => {
      if (event.pointerType === 'touch') return;
      const target = catalogEventTarget(event)?.closest?.('.author-link[data-hover-tooltip], .topic-link[data-hover-tooltip]');
      if (!target || target === hoverInfoTarget) return;
      showBookHoverTooltip(target, event.clientX, event.clientY);
    });
    listenCatalogUi(document, 'focusin', event => {
      const target = catalogEventTarget(event)?.closest?.('.author-link[data-hover-tooltip], .topic-link[data-hover-tooltip]');
      if (!target) return;
      const rect = target.getBoundingClientRect();
      showBookHoverTooltip(target, rect.left + rect.width / 2, rect.bottom, 0);
    });
    listenCatalogUi(document, 'focusout', event => {
      if (event.target === hoverInfoTarget) hideHoverInfoTooltip();
    });
    listenCatalogUi(document, 'pointermove', event => {
      if (hoverInfoTooltip) positionHoverInfoTooltip(event.clientX, event.clientY);
    }, { passive: true });
    listenCatalogUi(document, 'pointerout', event => {
      const target = catalogEventTarget(event)?.closest?.('.author-link[data-hover-tooltip], .topic-link[data-hover-tooltip]');
      if (target && !target.contains(event.relatedTarget)) hideHoverInfoTooltip();
    });
    // Search mode is applied after settings are loaded and whenever the preference changes.
    const submitSearch = () => {
      try {
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
        const query = String(el.query?.value || '').trim();
        if (!query) {
          showNotice('הקלד מילת חיפוש תחילה.', false, true, 2500);
          el.query?.focus();
          return;
        }
        const books = combinedBooks();
        if (!books.length) {
          showNotice('עדיין לא נטענו ספרים לחיפוש. המתן לטעינת המאגרים ונסה שוב.', false, true);
          return;
        }
        // On an existing list, the inline search status leaves the table in place.
        if (!canHoldSearchView(books, unfilteredViewKey())) showNotice('החיפוש הופעל. בודק את אינדקס החיפוש…', false, true);
        runPendingSearch();
      } catch (error) {
        console.error('[book-catalog] Search button handler failed', error);
        showNotice(`הפעלת החיפוש נכשלה: ${clean(error?.message || error)}`, true, true);
      }
    };
    // Assign onclick as well as the normal listener so this control has a direct
    // handler even if another script later replaces/removes its listeners.
    if (el.runSearch) {
      el.runSearch.onclick = submitSearch;
    }
    listenCatalogUi(el.query, 'focus', activateRestoredSearch);
    listenCatalogUi(el.query, 'input', () => {
      activateRestoredSearch();
      liveInputStartedAt = searchDiagNow();
      lastQueryInputValue = el.query.value;
      // Hide the lazy-render notice as soon as the user starts typing, before
      // the debounced live search has updated appliedSearchQuery.
      updateAutomaticLoader();
      if (el.query.value === '') {
        if (canHoldSearchView(combinedBooks(), unfilteredViewKey())) holdSearchView();
        // An empty input means the user deleted the last character. Never
        // restore an older query here: doing so makes Backspace alternate
        // between e.g. "ג" and "גר".
        clearTimeout(searchDebounceTimer);
        searchDebounceTimer = null;
        liveInputStartedAt = null;
        searchUndoQuery = '';
        appliedSearchQuery = '';
        el.query.value = '';
        lastQueryInputValue = '';
        searchInProgress = false;
        searchRunGeneration += 1;
        if (el.searchResultCount) { el.searchResultCount.textContent = ''; el.searchResultCount.classList.add('hidden'); el.searchResultCount.setAttribute('aria-hidden', 'true'); }
        if (el.exportSearchExcel) { el.exportSearchExcel.classList.add('hidden'); el.exportSearchExcel.setAttribute('aria-hidden', 'true'); el.exportSearchExcel.disabled = true; }
        resetAndRender();
        return;
      }
      if (el.query.value.trim() !== appliedSearchQuery) {
        if (!searchUndoQuery) searchUndoQuery = appliedSearchQuery;
      }
      // A manual draft must not cancel a submitted search that is still running.
      if (state.refreshSettings.searchImmediate === false) { liveInputStartedAt = null; return; }
      // Invalidate the previous query immediately on every live edit, not only when
      // the debounce expires. This prevents an older restore/build completion
      // from leaving the UI in a stale searching state while characters are
      // being deleted. The shared index promise itself is deliberately retained
      // and can be reused by the next query, so this does not trigger a rebuild.
      searchRunGeneration += 1;
      searchInProgress = false;
      setCatalogLoadingStatus(false);
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
      if (canHoldSearchView(combinedBooks(), unfilteredViewKey())) holdSearchView();
      searchDebounceTimer = setTimeout(runLiveSearch, liveSearchDelay());
    });
    listenCatalogUi(el.query, 'keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); submitSearch(); }
    });
    bindTypeFilterEvents();
    listenCatalogUi(el.clearFilters, 'click', () => {
      clearSelectedBookTypes();
      void saveSelectedBookTypesPreference();
      resetAndRender();
    });
    listenCatalogUi(el.deleteSelected, 'click', deleteSelectedBooks);
    listenCatalogUi(el.clearSelection, 'click', clearBookSelection);
    listenCatalogUi(el.zoomOut, 'click', () => setCatalogZoom(nextPageZoom(state.pageZoom, 1), true));
    listenCatalogUi(el.zoomIn, 'click', () => setCatalogZoom(nextPageZoom(state.pageZoom, -1), true));
    listenCatalogUi(el.zoomReset, 'click', () => setCatalogZoom(1, true));
    listenCatalogUi(el.zoomValue, 'focus', () => el.zoomValue.select());
    listenCatalogUi(el.zoomValue, 'change', applyTypedCatalogZoom);
    listenCatalogUi(el.zoomValue, 'blur', applyTypedCatalogZoom);
    listenCatalogUi(el.zoomValue, 'keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); applyTypedCatalogZoom(); el.zoomValue.blur(); }
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); applyPageZoom(); el.zoomValue.blur(); }
    });
    listenCatalogUi(document, 'keydown', event => {
      if (event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && event.key === 'F12') {
        event.preventDefault(); event.stopPropagation(); toggleSearchDiagnostics(); return;
      }
      if (event.ctrlKey && !event.altKey && !event.metaKey && event.key.toLowerCase() === 'f') {
        event.preventDefault(); el.query.focus(); el.query.select(); return;
      }
      if (event.ctrlKey && !event.altKey && !event.metaKey && ['+', '=', '-', '_', '0'].includes(event.key)) {
        event.preventDefault();
        if (event.key === '0') setCatalogZoom(1, true);
        else setCatalogZoom(nextPageZoom(state.pageZoom, event.key === '+' || event.key === '=' ? -1 : 1), true);
        return;
      }
      if (event.key === 'Escape' && !document.querySelector('dialog[open]') && (el.query.value || appliedSearchQuery)) {
        if (canHoldSearchView(combinedBooks(), unfilteredViewKey())) holdSearchView();
        clearTimeout(searchDebounceTimer); searchDebounceTimer = null; liveInputStartedAt = null;
        searchUndoQuery = ''; appliedSearchQuery = ''; lastQueryInputValue = ''; searchInProgress = false; searchRunGeneration += 1;
        el.query.value = ''; resetAndRender(); el.query.focus(); return;
      }
      if (document.querySelector('dialog[open]') || isTypingTarget(catalogEventTarget(event))) return;
      const row = catalogEventTarget(event)?.closest?.('.book-row');
      if (!row) return;
      const index = Number(row.dataset.renderedIndex);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
        event.preventDefault();
        const destination = event.key === 'Home' ? 0 : event.key === 'End' ? renderedBooks.length - 1 : nextBookIndex(index, event.key === 'ArrowDown' ? 1 : -1, renderedBooks.length);
        focusBookRowByIndex(destination); return;
      }
      const book = renderedBooks[index];
      if (!book) return;
      if (event.ctrlKey && event.key.toLowerCase() === 'e') { event.preventDefault(); openEditor(book._editionGroup?.[0] || book); return; }
      if (event.key === 'Delete') { const ids = deletableRecordIds(book); if (ids.length) { event.preventDefault(); setCatalogSelection(ids, true); deleteSelectedBooks(); } }
    });
    listenCatalogUi(document, 'wheel', changePageZoomWithWheel, { passive: false });
    document.querySelectorAll('[data-sort-key]').forEach(button => listenCatalogUi(button, 'click', () => changeSort(button.dataset.sortKey)));
    applySearchMode();
    el.showMore.classList.add('hidden');
    listenCatalogUi(el.addBook, 'click', () => openEditor());
    listenCatalogUi(el.importExcel, 'click', () => el.excelFile.click());
    listenCatalogUi(el.refreshLibraries, 'click', refreshLibraries);
    listenCatalogUi(el.settingsButton, 'click', openSettingsDialog);
    listenCatalogUi(el.refreshSettingsRow, 'click', () => showSettingsView('refresh'));
    listenCatalogUi(el.displaySettingsRow, 'click', () => showSettingsView('display'));
    listenCatalogUi(el.repositoryVisibility, 'click', () => showSettingsView('repository'));
    listenCatalogUi(el.settingsBackFromDisplay, 'click', () => showSettingsView('main'));
    listenCatalogUi(el.columnVisibility, 'click', () => showSettingsView('column'));
    listenCatalogUi(el.settingsBackFromRefresh, 'click', () => showSettingsView('main'));
    listenCatalogUi(el.settingsBackFromRepository, 'click', () => showSettingsView('display'));
    listenCatalogUi(el.settingsBackFromColumn, 'click', () => showSettingsView('display'));
    listenCatalogUi(el.personalFoldersRow, 'click', () => showSettingsView('personalFolders'));
    listenCatalogUi(el.settingsBackFromPersonalFolders, 'click', () => showSettingsView('display'));
    listenCatalogUi(el.addPersonalFolder, 'click', openPersonalFolderPicker);
    listenCatalogUi(el.closePersonalFolderPicker, 'click', () => el.personalFolderPicker?.classList.add('hidden'));
    listenCatalogUi(el.closeSettingsDialog, 'click', closeSettingsDialog);
    listenCatalogUi(el.settingsDialog, 'click', event => { if (event.target === el.settingsDialog) closeSettingsDialog(); });
    listenCatalogUi(el.autoRefreshEnabled, 'change', () => { el.autoRefreshEnabled.checked = el.autoRefreshEnabled.checked; });
    listenCatalogUi(el.indexesEnabled, 'change', () => { rebuildRefreshIndexList(); });
    listenCatalogUi(el.searchImmediateEnabled, 'change', () => {
      state.refreshSettings.searchImmediate = el.searchImmediateEnabled.checked;
      applySearchMode();
      void persistRefreshSettings().catch(error => { console.warn('[book-catalog] search setting save failed', error); showNotice('שמירת הגדרת החיפוש נכשלה.', true); });
    });
    listenCatalogUi(el.showEditionsEnabled, 'change', () => {
      state.refreshSettings.showEditions = el.showEditionsEnabled.checked;
      searchRunGeneration += 1;
      searchInProgress = false;
      pendingSearchPaint = null;
      shortQueryBasePreparation = null;
      shortQueryRowLookupCache = null;
      shortQueryResultCache = null;
      fieldQueryResultCache = null;
      unfilteredViewCache = { source: null, key: '', books: null };
      diagLog('catalogue_view_mode_changed', { mode: state.refreshSettings.showEditions !== false ? 'grouped' : 'flat', query: appliedSearchQuery });
      resetAndRender();
      void persistRefreshSettings().catch(error => { console.warn('[book-catalog] editions setting save failed', error); showNotice('שמירת הגדרת המהדורות נכשלה.', true); });
    });
    listenCatalogUi(el.saveRefreshSettings, 'click', saveRefreshSettings);
    listenCatalogUi(el.clearCatalogCache, 'click', clearCatalogCache);
    listenCatalogUi(el.verifyIndexSizes, 'click', verifyIndexSizes);
    listenCatalogUi(el.excelFile, 'change', importExcelFile);
    listenCatalogUi(el.exportExcel, 'click', openExportDialog);
    listenCatalogUi(el.exportSearchExcel, 'click', () => {
      if (holdingSearchView || committedCatalogueView?.partial || !el.query.value.trim() || !renderedBooks.length || committedCatalogueView?.query !== appliedSearchQuery) return;
      void exportExcel([...renderedBooks], 'תוצאות החיפוש.xlsx', parseAdvancedQuery(appliedSearchQuery));
    });
    listenCatalogUi(el.closeExportDialog, 'click', closeExportDialog);
    listenCatalogUi(el.exportDialog, 'click', event => { if (event.target === el.exportDialog) closeExportDialog(); });
    listenCatalogUi(el.selectAllRepositories, 'change', () => { exportCheckboxes().forEach(box => { box.checked = el.selectAllRepositories.checked; }); updateSelectAllState(); });
    listenCatalogUi(el.exportSelected, 'click', exportSelectedRepositories);
    listenCatalogUi(el.selectAllVisibleRepositories, 'change', () => { visibleRepositoryCheckboxes().forEach(box => { box.checked = el.selectAllVisibleRepositories.checked; }); updateVisibleSelectAllState(); });
    listenCatalogUi(el.saveRepositoryVisibility, 'click', saveRepositoryVisibility);
    listenCatalogUi(el.selectAllVisibleColumns, 'change', () => { visibleColumnCheckboxes().forEach(box => { box.checked = el.selectAllVisibleColumns.checked; }); updateColumnSelectAllState(); });
    listenCatalogUi(el.saveColumnVisibility, 'click', saveColumnVisibility);
    listenCatalogUi(el.closeDetailsDialog, 'click', closeBookDetails);
    listenCatalogUi(el.detailsDialog, 'cancel', event => { event.preventDefault(); closeBookDetails(); });
    listenCatalogUi(el.detailsDialog, 'click', event => { if (event.target === el.detailsDialog) closeBookDetails(); });
    listenCatalogUi(el.closeAuthorDialog, 'click', closeAuthorDialog);
    listenCatalogUi(el.authorDialog, 'click', event => { if (event.target === el.authorDialog) closeAuthorDialog(); });
    listenCatalogUi(el.closeTopicDialog, 'click', closeTopicDialog);
    listenCatalogUi(el.topicDialog, 'click', event => { if (event.target === el.topicDialog) closeTopicDialog(); });
    listenCatalogUi(el.authorBookList, 'click', event => {
      const authorButton = catalogEventTarget(event)?.closest?.('.author-link');
      const topicButton = catalogEventTarget(event)?.closest?.('.topic-link');
      if (authorButton) { event.stopPropagation(); openAuthorDialog(authorButton.dataset.author); return; }
      if (topicButton) { event.stopPropagation(); openTopicDialog(topicButton.dataset.topic); return; }
      activateRelatedBook(event, authorDialogBooks, closeAuthorDialog);
    });
    listenCatalogUi(el.topicBookList, 'click', event => {
      const authorButton = catalogEventTarget(event)?.closest?.('.author-link');
      const topicButton = catalogEventTarget(event)?.closest?.('.topic-link');
      if (authorButton) { event.stopPropagation(); openAuthorDialog(authorButton.dataset.author); return; }
      if (topicButton) { event.stopPropagation(); openTopicDialog(topicButton.dataset.topic); return; }
      activateRelatedBook(event, topicDialogBooks, closeTopicDialog);
    });
    listenCatalogUi(el.closeEditionDialog, 'click', closeEditionDialog);
    listenCatalogUi(el.editionDialog, 'click', event => { if (event.target === el.editionDialog) closeEditionDialog(); });
    listenCatalogUi(el.editionBookList, 'click', event => {
      const authorButton = catalogEventTarget(event)?.closest?.('.author-link');
      const topicButton = catalogEventTarget(event)?.closest?.('.topic-link');
      if (authorButton) { event.stopPropagation(); openAuthorDialog(authorButton.dataset.author); return; }
      if (topicButton) { event.stopPropagation(); openTopicDialog(topicButton.dataset.topic); return; }
      activateRelatedBook(event, editionDialogBooks, closeEditionDialog);
    });
    // Native Escape/cancel and programmatic close must release the same rows,
    // pending frames and snapshots as the explicit close buttons.
    [[el.authorDialog, clearAuthorDialog], [el.topicDialog, clearTopicDialog], [el.editionDialog, clearEditionDialog]].forEach(([dialog, clear]) => {
      listenCatalogUi(dialog, 'cancel', clear);
      listenCatalogUi(dialog, 'close', () => { if (!dialog.open) clear(); });
    });
    listenCatalogUi(el.closeDialog, 'click', closeEditor);
    listenCatalogUi(el.cancelDialog, 'click', closeEditor);
    listenCatalogUi(el.bookForm, 'submit', saveManualBook);
    listenCatalogUi(el.bookForm, 'input', markEditorDirty);
    listenCatalogUi(el.bookDialog, 'cancel', event => { if (manualSaving) event.preventDefault(); });
    listenCatalogUi(el.bookDialog, 'click', (event) => { if (!manualSaving && event.target === el.bookDialog) closeEditor(); });
    listenCatalogUi(el.catalogScroll, 'scroll', () => {
      markCatalogInteraction();
      syncCatalogHeader();
      // .catalog-scroll becomes vertically scrollable because overflow-x:auto
      // computes overflow-y to auto as well. The virtual catalogue must repaint
      // from this element's scroll position, not only from window scrolling.
      paintCatalogWindow();
      scheduleStickyHeader();
    }, { passive: true });
    listenCatalogUi(el.bookList, 'click', event => {
      const authorButton = catalogEventTarget(event)?.closest?.('.author-link');
      const topicButton = catalogEventTarget(event)?.closest?.('.topic-link');
      const link = authorButton || topicButton;
      if (!link || !el.bookList.contains(link)) return;
      event.preventDefault(); event.stopPropagation();
      if (authorButton) openAuthorDialog(authorButton.dataset.author);
      else openTopicDialog(topicButton.dataset.topic);
    }, true);
    listenCatalogUi(el.catalogScroll, 'scroll', hideActionTooltip, { passive: true });
    listenCatalogUi(el.catalogScroll, 'pointerdown', event => { markCatalogInteraction(); beginCatalogPinch(event); });
    listenCatalogUi(el.catalogScroll, 'pointermove', moveCatalogPinch, { passive: false });
    listenCatalogUi(el.catalogScroll, 'pointerup', endCatalogPinch);
    listenCatalogUi(el.catalogScroll, 'pointercancel', endCatalogPinch);
    listenCatalogUi(el.catalogScroll, 'gesturestart', beginGestureZoom, { passive: false });
    listenCatalogUi(el.catalogScroll, 'gesturechange', changeGestureZoom, { passive: false });
    listenCatalogUi(el.catalogScroll, 'gestureend', endGestureZoom, { passive: false });
    listenCatalogUi(el.catalogHeaderViewport, 'scroll', () => { catalogHorizontalSource = el.catalogHeaderViewport; requestCatalogLayout({ sync: true }); hideActionTooltip(); }, { passive: true });
    [el.catalogScroll, el.catalogHeaderViewport].forEach(scroller => {
      listenCatalogUi(scroller, 'wheel', containHorizontalWheel, { passive: false });
      listenCatalogUi(scroller, 'pointerdown', beginHorizontalDrag);
      listenCatalogUi(scroller, 'pointermove', moveHorizontalDrag, { passive: false });
      listenCatalogUi(scroller, 'pointerup', endHorizontalDrag);
      listenCatalogUi(scroller, 'pointercancel', endHorizontalDrag);
    });
    bindCatalogLayout();
  }

  function canHoldSearchView(books, key) {
    if (!committedCatalogueView || committedCatalogueView.source !== books || committedCatalogueView.key !== key) return false;
    return renderedBooks.length ? catalogRowNodes.size > 0 : Boolean(el.emptyState && !el.emptyState.classList.contains('hidden'));
  }
  function holdSearchView() {
    if (holdingSearchView) return;
    holdingSearchView = true;
    el.bookList.inert = true;
    el.bookList.setAttribute('aria-busy', 'true');
    el.query?.closest?.('.search-tools')?.setAttribute('aria-busy', 'true');
    if (el.exportSearchExcel) el.exportSearchExcel.inert = true;
    const toggle = el.catalogHeader?.querySelector('.select-visible-books');
    if (toggle) toggle.inert = true;
  }
  function releaseHeldSearchView() {
    if (!holdingSearchView) return;
    holdingSearchView = false;
    el.bookList.inert = false;
    el.bookList.removeAttribute('aria-busy');
    el.query?.closest?.('.search-tools')?.removeAttribute('aria-busy');
    if (el.exportSearchExcel) {
      el.exportSearchExcel.inert = false;
      el.exportSearchExcel.disabled = !renderedBooks.length || !appliedSearchQuery || committedCatalogueView?.query !== appliedSearchQuery;
    }
    updateCatalogSelectionHeader();
  }
  function discardFailedSearchView() {
    const view = committedCatalogueView;
    if (view && !view.partial && view.query === appliedSearchQuery && canHoldSearchView(combinedBooks(), unfilteredViewKey())) {
      releaseHeldSearchView();
      return;
    }
    committedCatalogueView = null;
    showSearchPendingView();
    updateSummary(0);
    setCatalogLoadingStatus(false);
  }
  function showSearchPendingView() {
    pendingSearchPaint = null;
    if (canHoldSearchView(combinedBooks(), unfilteredViewKey())) {
      holdSearchView();
      setCatalogLoadingStatus(true);
      return;
    }
    releaseHeldSearchView();
    el.bookList?.removeAttribute?.('aria-busy');
    committedCatalogueView = null;
    renderGeneration += 1;
    if (catalogWindowFrame) { cancelAnimationFrame(catalogWindowFrame); catalogWindowFrame = 0; }
    catalogTopSpacer = null; catalogBottomSpacer = null;
    catalogWindowStart = -1; catalogWindowEnd = -1;
    catalogRowNodes.clear();
    clearVisibleColumnValues();
    pendingCatalogFocusIndex = null;
    renderedBooks = []; renderedCount = 0;
    prepareCatalogSelection(); updateCatalogSelectionHeader();
    if (el.bookList) el.bookList.replaceChildren();
    if (el.searchResultCount) {
      el.searchResultCount.textContent = '';
      el.searchResultCount.classList.add('hidden');
      el.searchResultCount.setAttribute('aria-hidden', 'true');
    }
    if (el.exportSearchExcel) {
      el.exportSearchExcel.classList.add('hidden');
      el.exportSearchExcel.setAttribute('aria-hidden', 'true');
      el.exportSearchExcel.disabled = true;
    }
    if (el.emptyState) el.emptyState.classList.add('hidden');
    if (el.showMore) { el.showMore.classList.add('hidden'); el.showMore.textContent = ''; }
    setCatalogLoadingStatus(true);
  }

  function runLiveSearch() {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
    const pendingQuery = el.query.value.trim();
    appliedSearchQuery = pendingQuery;
    lastQueryInputValue = el.query.value;
    const generation = ++searchRunGeneration;
    searchDiagnostics.query = appliedSearchQuery;
    searchDiagnostics.generation = generation;
    searchDiagnostics.startedAt = searchDiagNow();
    searchDiagnostics.indexMs = null; searchDiagnostics.filterMs = null;
    searchDiagnostics.renderMs = null; searchDiagnostics.paintMs = null; searchDiagnostics.totalMs = null;
    searchDiagnostics.resultCount = null; searchDiagnostics.lastUpdatedAt = searchDiagnostics.startedAt;
    const searchBooksSnapshot = combinedBooks();
    activeSearchLog = { id: `${Date.now()}-${generation}`, wallStart: Date.now(), perfStart: searchDiagNow(), ...diagQueryInfo(appliedSearchQuery), catalogueBooks: searchBooksSnapshot.length, selectedTypes: [...getSelectedBookTypesSet()], sortKey: state.sortKey, sortDirection: state.sortDirection, showEditions: state.refreshSettings.showEditions !== false };
    activeSearchLog.inputDelayMs = liveInputStartedAt === null ? 0 : searchDiagnostics.startedAt - liveInputStartedAt;
    liveInputStartedAt = null;
    diagLog('search_start', { ...activeSearchLog, perfStart: undefined });
    updateSearchDiagnosticsPanel();
    if (!appliedSearchQuery) {
      searchInProgress = false;
      setCatalogLoadingStatus(false);
      resetAndRender();
      return;
    }

    // Do not run a synchronous full-catalogue scan when the index is missing:
    // on large catalogues that blocks the UI and looks like search is broken.
    // Start/restore the index immediately and keep the search loading view visible
    // until the index for the current catalogue snapshot is ready.
    searchInProgress = true;
    showSearchPendingView();
    void ensureSearchIndexForSearch(generation).catch(error => {
      diagLog('error', { area: 'search', query: appliedSearchQuery, message: String(error?.message || error) });
      console.error('[book-catalog] search failed unexpectedly', error);
      if (generation === searchRunGeneration) {
        searchInProgress = false;
        setCatalogLoadingStatus(false);
        discardFailedSearchView();
        showNotice(`החיפוש נכשל: ${clean(error?.message || error)}`, true, true);
      }
    });
  }

  function runPendingSearch(queryText = el.query.value.trim()) {
    if (queryText && queryText !== appliedSearchQuery) activateRestoredSearch();
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
    liveInputStartedAt = null;
    // Automatic render reentry resumes the submitted query. It must preserve
    // restored undo history as well as any input draft the user has not sent.
    if (queryText !== appliedSearchQuery) searchUndoQuery = appliedSearchQuery;
    appliedSearchQuery = queryText;
    lastQueryInputValue = el.query.value;
    const generation = ++searchRunGeneration;
    searchDiagnostics.query = appliedSearchQuery;
    searchDiagnostics.generation = generation;
    searchDiagnostics.startedAt = searchDiagNow();
    searchDiagnostics.indexMs = null; searchDiagnostics.filterMs = null;
    searchDiagnostics.renderMs = null; searchDiagnostics.paintMs = null; searchDiagnostics.totalMs = null;
    searchDiagnostics.resultCount = null; searchDiagnostics.lastUpdatedAt = searchDiagnostics.startedAt;
    const searchBooksSnapshot = combinedBooks();
    activeSearchLog = { id: `${Date.now()}-${generation}`, wallStart: Date.now(), perfStart: searchDiagNow(), ...diagQueryInfo(appliedSearchQuery), catalogueBooks: searchBooksSnapshot.length, selectedTypes: [...getSelectedBookTypesSet()], sortKey: state.sortKey, sortDirection: state.sortDirection, showEditions: state.refreshSettings.showEditions !== false };
    diagLog('search_start', { ...activeSearchLog, perfStart: undefined });
    updateSearchDiagnosticsPanel();
    if (!appliedSearchQuery) {
      searchInProgress = false;
      setCatalogLoadingStatus(false);
      resetAndRender();
      return;
    }
    searchInProgress = true;
    showSearchPendingView();
    void ensureSearchIndexForSearch(generation).catch(error => {
      diagLog('error', { area: 'search', query: appliedSearchQuery, message: String(error?.message || error) });
      console.error('[book-catalog] search failed unexpectedly', error);
      if (generation === searchRunGeneration) {
        searchInProgress = false;
        setCatalogLoadingStatus(false);
        discardFailedSearchView();
        showNotice(`החיפוש נכשל: ${clean(error?.message || error)}`, true, true);
      }
    });
  }

  function canUsePartialSearchIndex(rawQuery) {
    const parsed = parseAdvancedQuery(rawQuery);
    if (!parsed.clauses.length) return false;
    // Year ranges are evaluated numerically (not as literal substrings). The
    // compact bigram index cannot safely narrow them, so keep those queries on
    // the full-index path rather than risk dropping valid matches.
    if (physicalFieldClauses(parsed.clauses).some(clause => clause.field === 'printingYear' &&
      /^\d{3,4}\s*[-–—]\s*\d{3,4}$/.test(clause.rawValue || ''))) return false;
    return parsed.clauses.some(clause => clause.kind === 'text' || clause.kind === 'field');
  }

  function isShortPlainSearchQuery(rawQuery) {
    const parsed = parseAdvancedQuery(rawQuery);
    if (parsed.clauses.length !== 1) return false;
    const clause = parsed.clauses[0];
    return clause.kind === 'text' && !String(clause.value || '').includes(' ') &&
      Array.from(normalizeText(clause.value)).length > 0 &&
      Array.from(normalizeText(clause.value)).length <= 2;
  }

  function needsPartialSearchBaseView(rawQuery) {
    if (!canUsePartialSearchIndex(rawQuery)) return false;
    const parsed = parseAdvancedQuery(rawQuery);
    // Both grouped and flat results reuse the prepared display order. Explicit
    // repository/type clauses use their own dedicated field/base-view path.
    if (parsed.clauses.some(clause => clause.kind === 'field' && ['repository', 'type'].includes(clause.field))) return false;
    return true;
  }

  // Release maintenance uses only record keys and small atomic receipts to
  // decide what needs work. It never opens unused payloads merely to audit them.
  const indexReleaseMaintenanceState = {
    releaseVersion: PLUGIN_RELEASE_VERSION, phase: 'waiting-for-view', reason: '', sourceBookCount: null,
    checkedRecords: 0, currentRecords: 0, pendingKeys: [], totalTasks: 0, completedTasks: 0,
    failedTasks: 0, activeKey: null, failures: [], startedAt: null, finishedAt: null, lastAuditAt: null
  };
  const indexReleaseMismatches = new Map();
  const indexReleaseTaskAttempts = new Map();
  let indexReleaseMaintenanceSource = null;
  let indexReleaseLastCommittedSource = null;
  let indexReleaseMaintenanceTimer = null;
  let indexReleaseMaintenanceRunning = false;
  let indexReleaseMaintenanceRerun = false;
  let indexReleaseMaintenanceGeneration = 0;
  let indexReleaseAuditFailures = 0;

  function indexReleaseTaskDefinitions() {
    const fields = { author: 'מחבר', topics: 'נושא', printingYear: 'שנת הדפסה', repository: 'מאגר',
      type: 'סוג הספר', title: 'שם הספר', publisher: 'מוציא לאור', printingPlace: 'מקום הדפסה',
      path: 'נתיב', note: 'הערה', extraTitles: 'שמות נוספים', serialNumber: 'מספר סידורי' };
    return [
      { id: 'search', setting: 'search', keys: ['searchIndex', 'searchIndexShort'], label: 'חיפוש כללי' },
      { id: 'topics', setting: 'topics', keys: ['topicsIndex'], label: 'נושאים' },
      { id: 'authors', setting: 'authors', keys: ['authorsIndex'], label: 'מחברים' },
      ...FIELD_INDEX_FIELDS.map(field => ({ id: `field:${field}`, field, setting: 'fieldSearch',
        keys: [`searchFieldIndex:${field}`], label: `חיפוש לפי ${fields[field] || field}` }))
    ];
  }

  function indexReleaseTaskEnabled(task) {
    return Boolean(state.refreshSettings.indexesEnabled && state.refreshSettings.indexes?.[task.setting] !== false);
  }

  function updateIndexReleaseStatus() {
    const target = el.indexReleaseStatus;
    if (!target) return;
    const info = indexReleaseMaintenanceState;
    if (!state.refreshSettings.indexesEnabled) target.textContent = 'האינדקסים מושבתים בהגדרות.';
    else if (info.phase === 'refreshing') {
      const task = indexReleaseTaskDefinitions().find(item => item.id === info.activeKey);
      target.textContent = `מעדכן אינדקסים לגרסה ${PLUGIN_RELEASE_VERSION}: ${info.completedTasks}/${info.totalTasks}${task ? ` — ${task.label}` : ''}.`;
    } else if (info.phase === 'current') target.textContent = `האינדקסים השמורים והפעילים תואמים לגרסה ${PLUGIN_RELEASE_VERSION}.`;
    else if (info.phase === 'partial-failure' || info.phase === 'failed') target.textContent = `עדכון האינדקסים לגרסה ${PLUGIN_RELEASE_VERSION} לא הושלם. אפשר לנסות רענון ידני של האינדקסים שנותרו.`;
    else if (info.phase === 'waiting-for-view') target.textContent = 'תאימות האינדקסים תיבדק לאחר הצגת הספרים.';
    else if (info.phase === 'waiting-for-search') target.textContent = 'עדכון האינדקסים ימשיך לאחר סיום החיפוש או הייצוא.';
    else if (info.phase === 'waiting-for-refresh') target.textContent = 'עדכון האינדקסים ימשיך לאחר סיום הרענון הנוכחי.';
    else if (info.phase === 'waiting-for-lock') target.textContent = 'ממתין לסיום עדכון האינדקסים בחלון אחר.';
    else target.textContent = `בודק את תאימות האינדקסים לגרסה ${PLUGIN_RELEASE_VERSION}…`;
  }

  function noteIndexReleaseMismatch(key, storedVersion, savedAt = null) {
    if (!isPersistedIndexKey(key)) return;
    indexReleaseMismatches.set(key, { storedVersion: storedVersion ?? null, savedAt });
    scheduleIndexReleaseMaintenance('release-mismatch');
  }

  function indexReleaseReceiptIsCurrent(key, receipt, books) {
    if (!receipt || receipt.indexKey !== key || receipt.bookCount !== books.length ||
        !indexRecordMatchesRelease(receipt, key, { log: false })) return false;
    indexReleaseMismatches.delete(key);
    return true;
  }

  async function readIndexReleaseAudit(books, requestedKeys = null) {
    let db;
    try {
      db = await openCatalogCache();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('catalogs', 'readonly'), store = tx.objectStore('catalogs');
        const receipts = Object.create(null);
        let existingKeys = [];
        const request = store.getAllKeys();
        request.onsuccess = () => {
          const available = new Set(request.result || []);
          const keys = requestedKeys || indexReleaseTaskDefinitions().filter(indexReleaseTaskEnabled).flatMap(task => task.keys);
          existingKeys = keys.filter(key => available.has(key));
          for (const key of existingKeys) {
            const receiptRequest = store.get(`indexRelease:${key}`);
            receiptRequest.onsuccess = () => { receipts[key] = receiptRequest.result || null; };
            receiptRequest.onerror = () => reject(receiptRequest.error || new Error('index release receipt read failed'));
          }
        };
        request.onerror = () => reject(request.error || new Error('index key audit failed'));
        tx.oncomplete = () => resolve({ existingKeys, receipts, bookCount: books.length });
        tx.onerror = () => reject(tx.error || new Error('index release audit failed'));
        tx.onabort = () => reject(tx.error || new Error('index release audit aborted'));
      });
    } finally { try { db?.close(); } catch (_) {} }
  }

  function indexReleaseTaskIsCurrent(task, audit, books) {
    return task.keys.every(key => audit.existingKeys.includes(key) && indexReleaseReceiptIsCurrent(key, audit.receipts[key], books));
  }

  function indexReleaseBusyPhase() {
    if (catalogRefreshInProgress || manualFieldIndexBuildRunning || allIndexesWarmupRunning || shortSearchWarmupRunning) return 'waiting-for-refresh';
    if (searchInProgress || catalogExportRunning) return 'waiting-for-search';
    return null;
  }

  function scheduleIndexReleaseMaintenance(reason = 'after-first-view', resetFailures = false, waitMs = 700) {
    if (resetFailures) {
      indexReleaseMaintenanceGeneration += 1;
      indexReleaseTaskAttempts.clear(); indexReleaseAuditFailures = 0;
    }
    indexReleaseMaintenanceState.reason = reason;
    if (pluginSuspended || standaloneMode || appRunMode === 'background') return;
    if (!state.refreshSettings.indexesEnabled) {
      indexReleaseMaintenanceState.phase = 'disabled'; updateIndexReleaseStatus(); return;
    }
    if (catalogueStartupMetrics.firstRowsCommittedMs == null) {
      indexReleaseMaintenanceState.phase = 'waiting-for-view'; updateIndexReleaseStatus(); return;
    }
    if (indexReleaseMaintenanceRunning) { indexReleaseMaintenanceRerun = true; return; }
    if (indexReleaseMaintenanceTimer !== null) return;
    indexReleaseMaintenanceState.phase = 'scheduled'; updateIndexReleaseStatus();
    indexReleaseMaintenanceTimer = setTimeout(() => {
      indexReleaseMaintenanceTimer = null;
      void runIndexReleaseMaintenance();
    }, waitMs);
  }

  async function refreshIndexReleaseTask(task, books, stillCurrent) {
    if (task.id === 'search') {
      // Never force-replace a short/full build already serving the foreground.
      const previous = searchIndexCache;
      if (previous.promise && (previous.bookCount ?? previous.books?.length) === books.length) await previous.promise;
      if (!stillCurrent()) return false;
      const owner = searchIndexCache;
      const hasFull = owner.index && !owner.index.partial && owner.index.bookCount === books.length &&
        indexRecordMatchesRelease(owner.index, 'searchIndex', { log: false }) && !indexNeedsTitleRepair(owner.index);
      let index;
      if (hasFull) index = await ensureSearchIndex(books);
      else {
        const usableShort = owner.index?.partial && owner.index.bookCount === books.length &&
          indexRecordMatchesRelease(owner.index, 'searchIndexShort', { log: false }) ? owner.index : null;
        const build = ensureSearchIndex(books, { forceRebuild: true });
        // Short queries can keep using their valid positional sidecar while the
        // full replacement is built; full-index demand joins the new promise.
        if (usableShort && searchIndexCache !== owner && !searchIndexCache.index) searchIndexCache.index = usableShort;
        index = await build;
      }
      if (!index || index.partial || !stillCurrent()) return false;
      const persisted = await searchIndexPersistPromise;
      if (!stillCurrent()) return false;
      const audit = await readIndexReleaseAudit(books, task.keys);
      if (indexReleaseTaskIsCurrent(task, audit, books)) return true;
      // A build may already have committed newer receipts while a late old
      // read reported a mismatch. A successful new build can clear that report.
      if (!hasFull && persisted === true && task.keys.every(key => audit.existingKeys.includes(key) &&
          audit.receipts[key]?.bookCount === books.length && indexRecordMatchesRelease(audit.receipts[key], key, { log: false }))) {
        task.keys.forEach(key => indexReleaseMismatches.delete(key));
        return true;
      }
      return Boolean(await persistSearchIndex(index, books));
    }
    if (task.field) {
      let owner = fieldSearchIndexCaches.get(task.field);
      if (owner?.promise && owner.bookCount === books.length) await owner.promise;
      if (!stillCurrent()) return false;
      owner = fieldSearchIndexCaches.get(task.field);
      let index = owner?.index;
      if (!index || index.bookCount !== books.length || !indexRecordMatchesRelease(index, task.keys[0], { log: false }) || indexNeedsTitleRepair(index, task.field)) {
        owner = { ...indexSnapshotMetadata(books), books, bookCount: books.length, pluginReleaseVersion: PLUGIN_RELEASE_VERSION, index: null, promise: null };
        fieldSearchIndexCaches.set(task.field, owner);
        owner.promise = (async () => {
          const built = await buildFieldSearchIndex(task.field, books, searchRunGeneration, { pauseForOrdinarySearch: true, skipIdlePersist: true });
          if (!built || !stillCurrent() || fieldSearchIndexCaches.get(task.field) !== owner) return null;
          owner.index = built; owner.bookCount = built.bookCount;
          return built;
        })().finally(() => { owner.promise = null; });
        index = await owner.promise;
      }
      if (!index || !stillCurrent() || fieldSearchIndexCaches.get(task.field)?.index !== index) return false;
      // The published index resolves foreground searches before this persister
      // yields to searchInProgress; including persistence in owner.promise would
      // make a search waiting for that owner wait on itself.
      return Boolean(await persistFieldSearchIndex(index));
    }
    return Boolean(await buildAndPersistDerivedIndex(task.id, { force: true }));
  }

  async function runIndexReleaseMaintenance() {
    if (pluginSuspended || indexReleaseMaintenanceRunning || standaloneMode || appRunMode === 'background' ||
        catalogueStartupMetrics.firstRowsCommittedMs == null || !state.refreshSettings.indexesEnabled) return;
    const busy = indexReleaseBusyPhase();
    if (busy) {
      scheduleIndexReleaseMaintenance(indexReleaseMaintenanceState.reason, false, 700);
      indexReleaseMaintenanceState.phase = busy; updateIndexReleaseStatus(); return;
    }
    const books = combinedBooks();
    if (!books.length) return;
    if (indexReleaseMaintenanceSource !== books) {
      indexReleaseMaintenanceSource = books; indexReleaseTaskAttempts.clear(); indexReleaseAuditFailures = 0;
      indexReleaseMaintenanceGeneration += 1;
    }
    const generation = indexReleaseMaintenanceGeneration;
    const current = task => !pluginSuspended && generation === indexReleaseMaintenanceGeneration && books === combinedBooks() &&
      !catalogRefreshInProgress && !manualFieldIndexBuildRunning && state.refreshSettings.indexesEnabled && (!task || indexReleaseTaskEnabled(task));
    indexReleaseMaintenanceRunning = true;
    indexReleaseMaintenanceRerun = false;
    let retryNeeded = false;
    const run = async () => {
      if (!current()) return;
      Object.assign(indexReleaseMaintenanceState, { phase: 'auditing', sourceBookCount: books.length,
        completedTasks: 0, failedTasks: 0, activeKey: null, failures: [], startedAt: Date.now(), finishedAt: null });
      updateIndexReleaseStatus();
      const startedAt = searchDiagNow();
      const audit = await readIndexReleaseAudit(books);
      if (!current()) { retryNeeded = true; return; }
      const tasks = indexReleaseTaskDefinitions().filter(indexReleaseTaskEnabled).filter(task =>
        (books.length < LARGE_SEARCH_THRESHOLD || (task.id !== 'search' && !task.field))).filter(task =>
        task.keys.some(key => audit.existingKeys.includes(key)) && !indexReleaseTaskIsCurrent(task, audit, books));
      Object.assign(indexReleaseMaintenanceState, { checkedRecords: audit.existingKeys.length,
        currentRecords: audit.existingKeys.filter(key => indexReleaseReceiptIsCurrent(key, audit.receipts[key], books)).length,
        pendingKeys: tasks.flatMap(task => task.keys), totalTasks: tasks.length, lastAuditAt: Date.now() });
      diagLog('index_release_audit_complete', { pluginReleaseVersion: PLUGIN_RELEASE_VERSION, catalogueBooks: books.length,
        checkedRecords: audit.existingKeys.length, currentRecords: indexReleaseMaintenanceState.currentRecords,
        pendingKeys: indexReleaseMaintenanceState.pendingKeys.slice(), elapsedMs: +(searchDiagNow() - startedAt).toFixed(3), payloadsRead: 0 });
      for (const task of tasks) {
        if (!current(task)) { retryNeeded = true; break; }
        if (indexReleaseBusyPhase()) { retryNeeded = true; break; }
        const fresh = await readIndexReleaseAudit(books, task.keys);
        if (!current(task)) { retryNeeded = true; break; }
        if (indexReleaseBusyPhase()) { retryNeeded = true; break; }
        if (!task.keys.some(key => fresh.existingKeys.includes(key))) {
          indexReleaseMaintenanceState.pendingKeys = indexReleaseMaintenanceState.pendingKeys.filter(key => !task.keys.includes(key));
          continue;
        }
        if (indexReleaseTaskIsCurrent(task, fresh, books)) {
          indexReleaseMaintenanceState.completedTasks += 1;
          indexReleaseMaintenanceState.pendingKeys = indexReleaseMaintenanceState.pendingKeys.filter(key => !task.keys.includes(key));
          continue;
        }
        const attempts = indexReleaseTaskAttempts.get(task.id) || 0;
        if (attempts >= 2) {
          indexReleaseMaintenanceState.failedTasks += 1;
          indexReleaseMaintenanceState.failures.push({ key: task.id, attempts, message: 'automatic-retry-limit' });
          continue;
        }
        indexReleaseTaskAttempts.set(task.id, attempts + 1);
        indexReleaseMaintenanceState.phase = 'refreshing'; indexReleaseMaintenanceState.activeKey = task.id;
        updateIndexReleaseStatus();
        const taskStartedAt = searchDiagNow();
        const cancelTask = () => {
          indexReleaseTaskAttempts.set(task.id, attempts); retryNeeded = true;
          const reason = books !== combinedBooks() ? 'catalogue-changed'
            : catalogRefreshInProgress || manualFieldIndexBuildRunning ? 'manual-refresh'
            : !indexReleaseTaskEnabled(task) ? 'settings-changed' : 'maintenance-reset';
          diagLog('index_release_refresh_cancelled', { index: task.id, pluginReleaseVersion: PLUGIN_RELEASE_VERSION,
            attempt: attempts + 1, reason, elapsedMs: +(searchDiagNow() - taskStartedAt).toFixed(3) });
        };
        diagLog('index_release_refresh_start', { index: task.id, keys: task.keys, pluginReleaseVersion: PLUGIN_RELEASE_VERSION, catalogueBooks: books.length, attempt: attempts + 1 });
        try {
          const result = await refreshIndexReleaseTask(task, books, () => current(task));
          if (!current(task)) { cancelTask(); break; }
          if (!result) throw new Error('index refresh did not commit');
          const verified = await readIndexReleaseAudit(books, task.keys);
          if (!current(task)) { cancelTask(); break; }
          if (!task.keys.every(key => verified.existingKeys.includes(key) && verified.receipts[key]?.indexKey === key &&
              verified.receipts[key]?.bookCount === books.length && indexRecordMatchesRelease(verified.receipts[key], key, { log: false }))) {
            throw new Error('current release receipt was not committed');
          }
          task.keys.forEach(key => indexReleaseMismatches.delete(key));
          indexReleaseMaintenanceState.completedTasks += 1;
          indexReleaseMaintenanceState.pendingKeys = indexReleaseMaintenanceState.pendingKeys.filter(key => !task.keys.includes(key));
          diagLog('index_release_refresh_complete', { index: task.id, keys: task.keys, pluginReleaseVersion: PLUGIN_RELEASE_VERSION, catalogueBooks: books.length, attempt: attempts + 1, elapsedMs: +(searchDiagNow() - taskStartedAt).toFixed(3) });
        } catch (error) {
          if (!current(task)) { cancelTask(); break; }
          indexReleaseMaintenanceState.failedTasks += 1;
          indexReleaseMaintenanceState.failures.push({ key: task.id, attempts: attempts + 1, message: String(error?.message || error) });
          diagLog('index_release_refresh_failed', { index: task.id, pluginReleaseVersion: PLUGIN_RELEASE_VERSION, attempt: attempts + 1, elapsedMs: +(searchDiagNow() - taskStartedAt).toFixed(3), message: String(error?.message || error) });
          if (attempts + 1 < 2) retryNeeded = true;
        }
        await delay(30);
      }
      if (current()) {
        const finalAudit = await readIndexReleaseAudit(books);
        if (current()) {
          const remaining = indexReleaseTaskDefinitions().filter(indexReleaseTaskEnabled).filter(task =>
            task.keys.some(key => finalAudit.existingKeys.includes(key)) && !indexReleaseTaskIsCurrent(task, finalAudit, books));
          Object.assign(indexReleaseMaintenanceState, { checkedRecords: finalAudit.existingKeys.length,
            currentRecords: finalAudit.existingKeys.filter(key => indexReleaseReceiptIsCurrent(key, finalAudit.receipts[key], books)).length,
            pendingKeys: remaining.flatMap(task => task.keys), lastAuditAt: Date.now() });
          retryNeeded = remaining.some(task => (indexReleaseTaskAttempts.get(task.id) || 0) < 2);
        }
      }
      indexReleaseAuditFailures = 0;
      indexReleaseMaintenanceState.activeKey = null;
      indexReleaseMaintenanceState.finishedAt = Date.now();
      indexReleaseMaintenanceState.phase = !current() ? 'cancelled' : indexReleaseMaintenanceState.failedTasks ? 'partial-failure'
        : indexReleaseMaintenanceState.pendingKeys.length ? (indexReleaseBusyPhase() || 'scheduled') : 'current';
      updateIndexReleaseStatus();
    };
    try {
      if (typeof navigator !== 'undefined' && navigator.locks?.request) {
        let callbackEntered = false;
        try {
          await navigator.locks.request('book-catalog-index-release-maintenance', { ifAvailable: true }, async lock => {
            callbackEntered = true;
            if (!lock) { indexReleaseMaintenanceState.phase = 'waiting-for-lock'; retryNeeded = true; updateIndexReleaseStatus(); return; }
            await run();
          });
        } catch (error) {
          // Embedded WebViews can expose Web Locks but reject its use. Fall
          // back only before entry; retrying a failed callback would duplicate
          // actual index work rather than recover an unavailable lock API.
          if (callbackEntered) throw error;
          diagLog('index_release_lock_unavailable', { message: String(error?.message || error), fallback: 'per-view-guard-and-receipt-recheck' });
          await run();
        }
      } else await run();
    } catch (error) {
      indexReleaseAuditFailures += 1;
      indexReleaseMaintenanceState.phase = 'failed';
      indexReleaseMaintenanceState.activeKey = null;
      indexReleaseMaintenanceState.finishedAt = Date.now();
      indexReleaseMaintenanceState.failures = [{ key: 'audit', attempts: indexReleaseAuditFailures, message: String(error?.message || error) }];
      diagLog('index_release_maintenance_failed', { pluginReleaseVersion: PLUGIN_RELEASE_VERSION, attempt: indexReleaseAuditFailures, message: String(error?.message || error) });
      retryNeeded = indexReleaseAuditFailures < 2;
      updateIndexReleaseStatus();
    } finally {
      indexReleaseMaintenanceRunning = false;
      if ((retryNeeded || indexReleaseMaintenanceRerun) && !pluginSuspended && !standaloneMode && appRunMode !== 'background' && state.refreshSettings.indexesEnabled) {
        scheduleIndexReleaseMaintenance('deferred-release-maintenance', false, indexReleaseMaintenanceState.failedTasks ? 3000 : 700);
      }
    }
  }

  let allIndexesWarmupScheduled = false;
  let allIndexesWarmupRunning = false;
  // A user-triggered catalogue refresh owns index maintenance. Background warm-up
  // yields at the current cooperative chunk and must not race the refresh path.
  let catalogRefreshInProgress = false;
  const warmedAllIndexCatalogueSources = new WeakSet();
  function scheduleAllCatalogIndexesWarmup(books) {
    if (pluginSuspended || (lastCatalogInteractionAt && searchDiagNow() - lastCatalogInteractionAt < 200) || catalogRefreshInProgress || allIndexesWarmupScheduled || allIndexesWarmupRunning || standaloneMode || !books?.length || warmedAllIndexCatalogueSources.has(books)) return;
    if (!state.refreshSettings.indexesEnabled) return;
    allIndexesWarmupScheduled = true;
    const schedule = callback => {
      if (typeof requestIdleCallback === 'function') requestIdleCallback(callback, { timeout: 300 });
      else setTimeout(callback, 120);
    };
    schedule(async () => {
      allIndexesWarmupScheduled = false;
      if (pluginSuspended || catalogRefreshInProgress || books !== combinedBooks() || !state.refreshSettings.indexesEnabled) return;
      if (searchInProgress || catalogExportRunning) {
        setTimeout(() => scheduleAllCatalogIndexesWarmup(books), 500);
        return;
      }
      allIndexesWarmupRunning = true;
      warmedAllIndexCatalogueSources.add(books);
      const startedAt = searchDiagNow();
      let failedTasks = 0;
      const isCurrent = () => !pluginSuspended && !catalogRefreshInProgress && books === combinedBooks() && state.refreshSettings.indexesEnabled;
      const waitForIdle = async () => {
        while (!pluginSuspended && !catalogRefreshInProgress && (searchInProgress || catalogExportRunning)) await delay(250);
        if (!catalogRefreshInProgress) await delay(24);
      };
      const runStep = async (name, work) => {
        if (!isCurrent()) return false;
        await waitForIdle();
        if (!isCurrent()) return false;
        const stepStartedAt = searchDiagNow();
        diagLog('all_indexes_warmup_step_start', { index: name, catalogueBooks: books.length });
        try {
          await work();
          diagLog('all_indexes_warmup_step_complete', { index: name, elapsedMs: +(searchDiagNow() - stepStartedAt).toFixed(3) });
          return true;
        } catch (error) {
          if (catalogRefreshInProgress) {
            diagLog('all_indexes_warmup_step_paused_for_refresh', { index: name });
            return false;
          }
          failedTasks += 1;
          diagLog('all_indexes_warmup_step_failed', { index: name, message: String(error?.message || error) });
          return false;
        }
      };
      diagLog('all_indexes_warmup_start', { catalogueBooks: books.length, searchEnabled: state.refreshSettings.indexes?.search !== false, authorsEnabled: state.refreshSettings.indexes?.authors !== false, topicsEnabled: state.refreshSettings.indexes?.topics !== false, strategy: 'sequential-cooperative' });
      try {
        // Prime field indexes first: field-qualified searches are common and
        // must not pay a cold restore while the monolithic full-text index loads.
        // Every task remains serialized and is started only when no user search/export is active.
        if (state.refreshSettings.indexes?.search !== false) {
          // Repository-qualified searches are a common first action. Restore
          // that small index first so an early search does not wait behind the
          // larger title/author/topic indexes.
          // Warm only the two field indexes that the recent diagnostics show are
          // used first: repository and topics. Restoring title/author and the other
          // large field indexes in the background competed with active searches
          // (title alone took ~5.4s in the latest session). Every other column is
          // restored on demand by ensureSearchIndexForSearch when that column is used.
          const warmupFields = ['repository', 'topics'];
          for (const field of warmupFields) {
            if (!isCurrent()) break;
            await runStep(`field:${field}`, async () => {
              const index = await ensureFieldSearchIndex(field, books, searchRunGeneration);
              if (!index || index.bookCount !== books.length) throw new Error(`field index not ready: ${field}`);
            });
          }
          // Keep the monolithic full-text index out of the startup warm-up.
          // Restoring it reconstructs a large collection of Maps on the main
          // thread and competed with ready field searches (the diagnostics showed
          // ~14 seconds of restore work). Plain-text searches still restore it
          // on demand through ensureSearchIndexForSearch; field searches do not
          // need it at all.
        }
        // Topic/author indexes are restored on demand by ensureRelatedIndex.
        // They are not prerequisites for catalogue display or field search, so
        // avoid spending another ~12 seconds of startup CPU on unused indexes.
      } finally {
        const ready = {
          searchReady: Boolean(searchIndexCache.index && !searchIndexCache.index.partial),
          authorsReady: Boolean(catalogDerivedCache.authorIndex),
          topicsReady: Boolean(catalogDerivedCache.topicIndex),
          fieldIndexesReady: [...fieldSearchIndexCaches.values()].filter(owner => owner?.index?.bookCount === books.length).length
        };
        // Startup readiness means the repository and topics field indexes are
        // ready. Other field indexes, full-text search, and derived author/topic
        // indexes remain lazy-loaded so they cannot compete with first searches.
        const criticalFieldIndexesReady = ['repository', 'topics'].every(field =>
          fieldSearchIndexCaches.get(field)?.index?.bookCount === books.length
        );
        const allReady = state.refreshSettings.indexes?.search === false || criticalFieldIndexesReady;
        diagLog('all_indexes_warmup_complete', {
          catalogueBooks: books.length, elapsedMs: +(searchDiagNow() - startedAt).toFixed(3),
          failedTasks, allReady, warmupFields: ['repository', 'topics'],
          deferredIndexes: ['search-full', 'derived-topics', 'derived-authors', ...SEARCH_INDEX_FIELDS.filter(field => !['repository', 'topics'].includes(field)).map(field => `field:${field}`)],
          criticalFieldIndexesReady, ...ready
        });
        allIndexesWarmupRunning = false;
        if (pluginSuspended || catalogRefreshInProgress || !allReady) warmedAllIndexCatalogueSources.delete(books);
        if (!catalogRefreshInProgress && books !== combinedBooks()) scheduleAllCatalogIndexesWarmup(combinedBooks());
      }
    });
  }

  let shortSearchWarmupScheduled = false;
  let shortSearchWarmupRunning = false;
  const warmedSearchCatalogueSources = new WeakSet();
  let relatedWarmupScheduled = false;
  let relatedRestoreAfterWarmupScheduled = false;
  function scheduleRelatedIndexesRestoreAfterWarmup(books) {
    if (pluginSuspended || relatedRestoreAfterWarmupScheduled || !state.refreshSettings.indexesEnabled || standaloneMode) return;
    relatedRestoreAfterWarmupScheduled = true;
    const run = async () => {
      if (pluginSuspended || catalogRefreshInProgress || books !== combinedBooks() || !state.refreshSettings.indexesEnabled) {
        relatedRestoreAfterWarmupScheduled = false;
        return;
      }
      // Restore persisted topic/author indexes during idle time, not when the
      // user first opens a dialog. This is restore-only: it never scans the
      // catalogue or rebuilds a missing/stale index, and it preserves the
      // same-release, book-count validity rule.
      if (searchInProgress || appliedSearchQuery.trim() || catalogExportRunning) {
        relatedRestoreAfterWarmupScheduled = false;
        setTimeout(() => scheduleRelatedIndexesRestoreAfterWarmup(books), 1800);
        return;
      }
      const startedAt = searchDiagNow();
      try {
        await ensureDerivedIndexesRestored();
        diagLog('related_indexes_idle_restore_complete', {
          catalogueBooks: books.length,
          topicsReady: Boolean(catalogDerivedCache.topicIndex),
          authorsReady: Boolean(catalogDerivedCache.authorIndex),
          elapsedMs: +(searchDiagNow() - startedAt).toFixed(3)
        });
      } catch (error) {
        diagLog('related_indexes_idle_restore_failed', { message: String(error?.message || error) });
      } finally {
        relatedRestoreAfterWarmupScheduled = false;
      }
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => { void run(); }, { timeout: 3500 });
    else setTimeout(() => { void run(); }, 1800);
  }
  function activateRestoredSearch() {
    if (!restoredSearchWarmupPending) return;
    restoredSearchWarmupPending = false;
    scheduleShortSearchWarmup();
  }
  function scheduleShortSearchWarmup() {
    if (restoredSearchWarmupPending || pluginSuspended || shortSearchWarmupScheduled || standaloneMode) return;
    shortSearchWarmupScheduled = true;
    const warm = async () => {
      shortSearchWarmupScheduled = false;
      if (restoredSearchWarmupPending || pluginSuspended || shortSearchWarmupRunning) return;
      const books = combinedBooks();
      if (!books.length || catalogRefreshInProgress || searchInProgress || catalogExportRunning || warmedSearchCatalogueSources.has(books)) return;
      shortSearchWarmupRunning = true;
      warmedSearchCatalogueSources.add(books);
      const warmStartedAt = searchDiagNow();
      diagLog('catalogue_warmup_start', { catalogueBooks: books.length, showEditions: state.refreshSettings.showEditions !== false, indexesEnabled: Boolean(state.refreshSettings.indexesEnabled) });
      try {
        // Prioritize the compact index required for fast queries before
        // preparing the much larger grouped view. Running both huge passes
        // together competed for the same JS thread and pinned hundreds of MB
        // (visible in diagnostics for a 260k-book catalogue).
        if (state.refreshSettings.indexesEnabled &&
            state.refreshSettings.indexes?.search !== false && books === combinedBooks()) {
          const indexStartedAt = searchDiagNow();
          const index = books.length >= LARGE_SEARCH_THRESHOLD ? await ensureLargeSearchMasks(books) : await ensureSearchIndex(books, { shortOnly: true });
          if (index && searchIndexCache.books === combinedBooks()) {
            diagLog('short_index_background_warm_complete', { catalogueBooks: books.length,
              elapsedMs: +(searchDiagNow() - indexStartedAt).toFixed(3),
              postingKeys: index.shortAnyBooks?.size ?? 0, compactBytes: index === largeSearchMasks ? index.bytes : null });
          }
        }
        if (state.refreshSettings.indexesEnabled &&
            state.refreshSettings.indexes?.search !== false && books === combinedBooks()) {
          const baseStartedAt = searchDiagNow();
          const ready = await ensureShortQueryBaseView(books);
          if (ready && books.length >= LARGE_SEARCH_THRESHOLD) await prepareLargeNumericView(books);
          diagLog('catalogue_warmup_stage', { stage: 'base-view', ready,
            elapsedMs: +(searchDiagNow() - baseStartedAt).toFixed(3),
            catalogueBooks: books.length });
        }
        if (books === combinedBooks()) {
          const columnsStartedAt = searchDiagNow();
          const columns = activeColumnsForCatalogue(books);
          diagLog('catalogue_warmup_stage', { stage: 'columns', columns: columns.length, elapsedMs: +(searchDiagNow() - columnsStartedAt).toFixed(3), catalogueBooks: books.length });
        }
        diagLog('catalogue_warmup_complete', { catalogueBooks: books.length, elapsedMs: +(searchDiagNow() - warmStartedAt).toFixed(3) });
        // Warm only the per-column indexes needed for field-qualified search.
        // Full-text and related indexes remain lazy so they cannot compete with
        // the first field searches or catalogue scrolling.
        if (books.length < LARGE_SEARCH_THRESHOLD) scheduleAllCatalogIndexesWarmup(books);
      } catch (error) {
        warmedSearchCatalogueSources.delete(books);
        diagLog('catalogue_warmup_failed', { message: String(error?.message || error), elapsedMs: +(searchDiagNow() - warmStartedAt).toFixed(3) });
        console.debug('[book-catalog] catalogue warmup skipped', error);
      } finally {
        shortSearchWarmupRunning = false;
        if (books !== combinedBooks()) scheduleShortSearchWarmup();
      }
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => { void warm(); }, { timeout: 250 });
    else setTimeout(() => { void warm(); }, 0);
  }

  let shortQueryBasePreparation = null;
  async function ensureShortQueryBaseView(books) {
    const viewKey = unfilteredViewKey();
    if (unfilteredViewCache.source === books && unfilteredViewCache.key === viewKey && unfilteredViewCache.books) return true;
    if (shortQueryBasePreparation?.source === books && shortQueryBasePreparation?.key === viewKey) return shortQueryBasePreparation.promise;
    const promise = (async () => {
      const restoreStartedAt = searchDiagNow();
      const stillCurrent = () => books === combinedBooks() && viewKey === unfilteredViewKey();
      const restored = await restorePersistedUnfilteredViewAsync(books, viewKey, null);
      if (!stillCurrent()) return false;
      if (restored) {
        unfilteredViewCache = { source: books, key: viewKey, books: restored }; scheduleCatalogMemorySync();
        diagLog('short_query_base_ready', { source: 'persisted-view', rows: restored.length, elapsedMs: +(searchDiagNow() - restoreStartedAt).toFixed(3) });
        return true;
      }
      // If no prepared view exists yet, build it cooperatively once, independently
      // of renderGeneration so a submitted search can join rather than cancel it.
      const selected = getSelectedBookTypesSet(), hidden = ensureHiddenRepositoriesSet();
      const visible = !selected.size && !hidden.size ? books : [];
      if (visible !== books) for (let start = 0; start < books.length; start += CATALOG_PREPARE_CHUNK) {
        const end = Math.min(start + CATALOG_PREPARE_CHUNK, books.length);
        for (let i = start; i < end; i += 1) {
          const book = books[i];
          if ((!hidden.size || repositoryIsVisible(book, hidden)) && (!selected.size || selected.has(book.type))) visible.push(book);
        }
        if (end < books.length) await yieldCatalogThread();
        if (!stillCurrent()) return false;
      }
      const reusable = reusableGroupedView(books);
      const sorted = await sortCatalogAsync(visible, state.sortKey, state.sortDirection, null, stillCurrent);
      if (!sorted || !stillCurrent()) return false;
      // The base view must use the active display mode. In flat mode every
      // physical catalogue book is its own row; grouping here made field and
      // mixed searches silently return grouped rows (or map matches to the
      // wrong row) even though the search index itself contains all books.
      const regrouped = reusable ? await regroupCatalogueFromView(sorted, reusable, null, stillCurrent) : null;
      if (!stillCurrent()) return false;
      const displayRows = state.refreshSettings.showEditions === false
        ? sorted.map(flatCatalogRow)
        : regrouped || await groupCatalogEditionsAsync(sorted, null, stillCurrent);
      if (!displayRows || !stillCurrent()) return false;
      unfilteredViewCache = { source: books, key: viewKey, books: displayRows }; scheduleCatalogMemorySync();
      persistUnfilteredView(books, viewKey, displayRows, sorted);
      diagLog('short_query_base_ready', { source: 'rebuilt-view', mode: state.refreshSettings.showEditions === false ? 'flat' : 'grouped', rows: displayRows.length, elapsedMs: +(searchDiagNow() - restoreStartedAt).toFixed(3) });
      return true;
    })();
    shortQueryBasePreparation = { source: books, key: viewKey, promise };
    try { return await promise; }
    finally { if (shortQueryBasePreparation?.promise === promise) shortQueryBasePreparation = null; }
  }

  const FIELD_INDEX_VERSION = 3;
  const FIELD_INDEX_FIELDS = ['author', 'topics', 'printingYear', 'repository', 'type', 'title', 'publisher', 'printingPlace', 'path', 'note', 'extraTitles', 'serialNumber'];

  function physicalFieldClauses(clauses) {
    return clauses.filter(clause => clause.kind === 'field').flatMap(clause => clause.alternatives || [clause]);
  }

  function isFieldIndexOnlyQuery(queryText) {
    const parsed = parseAdvancedQuery(queryText);
    if (!parsed.clauses.length || !parsed.clauses.every(clause => clause.kind === 'field')) return null;
    const clauses = physicalFieldClauses(parsed.clauses);
    return { fields: [...new Set(clauses.map(clause => clause.field))], clauses, parsed };
  }

  function isMixedFieldTextIndexQuery(queryText) {
    const parsed = parseAdvancedQuery(queryText);
    if (!parsed.clauses.some(clause => clause.kind === 'text') ||
        parsed.clauses.some(clause => clause.kind !== 'field' && clause.kind !== 'text')) return null;
    const clauses = physicalFieldClauses(parsed.clauses);
    return clauses.length ? { fields: [...new Set(clauses.map(clause => clause.field))], clauses, parsed } : null;
  }

  function fieldIndexGrams(value) {
    const chars = Array.from(value || '');
    if (!chars.length) return [];
    const width = chars.length < 3 ? chars.length : 3;
    const grams = new Set();
    if (chars.length <= width) grams.add(chars.join(''));
    else for (let i = 0; i <= chars.length - width; i += 1) grams.add(chars.slice(i, i + width).join(''));
    return [...grams];
  }

  function fieldIndexAllGrams(value, includeShort = false) {
    const chars = Array.from(value || '');
    const grams = new Set();
    for (const width of (includeShort ? [1, 2, 3] : [3])) {
      if (chars.length < width) continue;
      for (let i = 0; i <= chars.length - width; i += 1) grams.add(chars.slice(i, i + width).join(''));
    }
    return [...grams];
  }

  // Persist sorted book positions as delta-coded unsigned varints. The packed
  // file below shares equal lists; the live index stays a Uint32Array map.
  function encodeFieldPostingList(positions) {
    let size = 0, previous = -1;
    const typed = positions instanceof Uint32Array;
    for (let i = 0; i < positions.length; i += 1) {
      const position = positions[i];
      if ((!typed && !Number.isInteger(position)) || position <= previous || position > 0xfffffffe) throw new Error('invalid field posting order');
      const gap = position - previous;
      previous = position;
      size += gap < 128 ? 1 : gap < 16384 ? 2 : gap < 2097152 ? 3 : gap < 268435456 ? 4 : 5;
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    previous = -1;
    for (let i = 0; i < positions.length; i += 1) {
      let gap = positions[i] - previous;
      previous = positions[i];
      while (gap >= 128) { bytes[offset++] = (gap & 127) | 128; gap >>>= 7; }
      bytes[offset++] = gap;
    }
    return bytes;
  }

  function decodeFieldPostingList(bytes) {
    const positions = new Uint32Array(Math.min(bytes.length, 0xFFFFFFFF));
    let count = 0, previous = -1, value = 0, shift = 0;
    for (let i = 0; i < bytes.length; i += 1) {
      const byte = bytes[i];
      value += (byte & 127) * (2 ** shift);
      if (byte & 128) { shift += 7; continue; }
      previous += value; positions[count++] = previous; value = 0; shift = 0;
    }
    return count === positions.length ? positions : positions.slice(0, count);
  }

  // Self-contained so workers and cooperative fallback use exactly the same
  // validated codec. BCF1 stores UTF-8 keys, list IDs and delta-varint bytes,
  // without JSON/base64; identical postings are stored and decoded only once.
  async function fieldBinaryCodec(message, pause = null) {
    const varSize = value => value < 128 ? 1 : value < 16384 ? 2 : value < 2097152 ? 3 : value < 268435456 ? 4 : 5;
    if (message.mode === 'encode') {
      const record = message.record, entries = record.data.postings;
      if (!Number.isInteger(record.bookCount) || record.bookCount < 0 || record.bookCount > 0xffffffff) throw new Error('invalid field book count');
      const encoder = new TextEncoder();
      const encodeText = value => {
        // UTF-8 handles ordinary keys. Preserve rare unpaired UTF-16 code units
        // exactly instead of silently replacing them with U+FFFD.
        let raw = false;
        for (let i = 0; i < value.length; i += 1) {
          const unit = value.charCodeAt(i);
          if (unit >= 0xd800 && unit <= 0xdbff) {
            const next = value.charCodeAt(i + 1);
            if (next >= 0xdc00 && next <= 0xdfff) i += 1;
            else { raw = true; break; }
          } else if (unit >= 0xdc00 && unit <= 0xdfff) { raw = true; break; }
        }
        const bytes = raw ? new Uint8Array(value.length * 2) : encoder.encode(value);
        if (raw) for (let i = 0; i < value.length; i += 1) { const unit = value.charCodeAt(i); bytes[i * 2] = unit & 255; bytes[i * 2 + 1] = unit >>> 8; }
        return { bytes, lengthCode: bytes.length * 2 + (raw ? 1 : 0) };
      };
      const fieldText = encodeText(record.field);
      const keys = new Array(entries.length), refs = new Uint32Array(entries.length);
      const lists = [], counts = [], buckets = new Map(), imul = Math.imul;
      let keyBytes = 0, listBytes = 0, deltaPayloadBytes = 0, work = 0;
      for (let i = 0; i < entries.length; i += 1) {
        const [gram, encoded] = entries[i];
        const bytes = encoded instanceof Uint8Array ? encoded : Uint8Array.from(encoded || []);
        const key = encodeText(gram); keys[i] = key;
        let hash = 2166136261, count = 0;
        for (let j = 0; j < bytes.length; j += 1) {
          hash = imul(hash ^ bytes[j], 16777619) >>> 0;
          if (!(bytes[j] & 128)) count += 1;
        }
        if (count > record.bookCount || (bytes.length && (bytes[bytes.length - 1] & 128))) throw new Error('invalid encoded field postings');
        const hashKey = `${bytes.length}:${hash}`;
        let bucket = buckets.get(hashKey), ref = -1;
        if (bucket) {
          for (const candidate of bucket) {
            const other = lists[candidate]; let equal = true;
            for (let j = 0; j < bytes.length; j += 1) if (other[j] !== bytes[j]) { equal = false; break; }
            if (equal) { ref = candidate; break; }
          }
        }
        if (ref === -1) {
          ref = lists.length; lists.push(bytes); counts.push(count);
          if (!bucket) { bucket = []; buckets.set(hashKey, bucket); }
          bucket.push(ref);
          listBytes += varSize(count) + varSize(bytes.length) + bytes.length;
        }
        refs[i] = ref;
        keyBytes += varSize(key.lengthCode) + key.bytes.length + varSize(ref);
        deltaPayloadBytes += ((key.lengthCode & 1) ? encoder.encode(gram).length : key.bytes.length) + bytes.length;
        work += bytes.length + 1;
        if (pause && (work >= 65536 || (i & 127) === 127)) { await pause(); work = 0; }
      }
      const size = 4 + varSize(record.bookCount) + varSize(fieldText.lengthCode) + fieldText.bytes.length + varSize(entries.length) + varSize(lists.length) + keyBytes + listBytes;
      const bytes = new Uint8Array(size);
      bytes.set([66, 67, 70, 49]); let offset = 4;
      const put = value => { while (value >= 128) { bytes[offset++] = (value & 127) | 128; value >>>= 7; } bytes[offset++] = value; };
      put(record.bookCount); put(fieldText.lengthCode); bytes.set(fieldText.bytes, offset); offset += fieldText.bytes.length;
      put(entries.length); put(lists.length);
      for (let i = 0; i < keys.length; i += 1) {
        put(keys[i].lengthCode); bytes.set(keys[i].bytes, offset); offset += keys[i].bytes.length; put(refs[i]);
        if (pause && (i & 511) === 511) await pause();
      }
      work = 0;
      for (let i = 0; i < lists.length; i += 1) {
        put(counts[i]); put(lists[i].length); bytes.set(lists[i], offset); offset += lists[i].length;
        work += lists[i].length + 1;
        if (pause && (work >= 1048576 || (i & 255) === 255)) { await pause(); work = 0; }
      }
      if (offset !== size) throw new Error('field binary length mismatch');
      return { binaryData: bytes.buffer, binaryBytes: size, deltaPayloadBytes, uniquePostingLists: lists.length, sharedPostingLists: entries.length - lists.length };
    }
    if (message.mode !== 'decode') throw new Error('unknown field codec operation');
    const bytes = new Uint8Array(message.binaryData);
    if (bytes.length < 8 || bytes[0] !== 66 || bytes[1] !== 67 || bytes[2] !== 70 || bytes[3] !== 49) throw new Error('invalid field binary header');
    let offset = 4;
    const get = (end = bytes.length) => {
      let value = 0, factor = 1;
      for (let step = 0; step < 5; step += 1) {
        if (offset >= end) throw new Error('truncated field varint');
        const byte = bytes[offset++];
        if (step === 4 && byte > 15) throw new Error('field varint overflow');
        value += (byte & 127) * factor;
        if (!(byte & 128)) {
          if (step && byte === 0) throw new Error('non-canonical field varint');
          return value;
        }
        factor *= 128;
      }
      throw new Error('field varint overflow');
    };
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const text = () => {
      const lengthCode = get(), length = Math.floor(lengthCode / 2);
      if (length > bytes.length - offset) throw new Error('truncated field key');
      let value = '';
      if (lengthCode & 1) {
        if (length & 1) throw new Error('invalid UTF-16 field key');
        for (let i = 0; i < length; i += 2) value += String.fromCharCode(bytes[offset + i] | (bytes[offset + i + 1] << 8));
      } else value = decoder.decode(bytes.subarray(offset, offset + length));
      offset += length;
      return value;
    };
    const bookCount = get(), field = text();
    if (bookCount !== message.bookCount || field !== message.field) throw new Error('field binary metadata mismatch');
    const entryCount = get(), listCount = get();
    if (entryCount > Math.floor((bytes.length - offset) / 2) || listCount > entryCount) throw new Error('invalid field list count');
    const keys = new Array(entryCount), refs = new Uint32Array(entryCount), seen = new Set(), used = new Set();
    for (let i = 0; i < entryCount; i += 1) {
      const key = text(), ref = get();
      if (ref >= listCount || seen.has(key)) throw new Error('invalid field posting reference');
      keys[i] = key; refs[i] = ref; seen.add(key); used.add(ref);
      if (pause && (i & 511) === 511) await pause();
    }
    if (used.size !== listCount) throw new Error('unused field posting list');
    const lists = new Array(listCount); let work = 0;
    for (let i = 0; i < listCount; i += 1) {
      const count = get(), encodedBytes = get(), end = offset + encodedBytes;
      if (count > bookCount || count > encodedBytes || end > bytes.length) throw new Error('invalid field posting length');
      const positions = new Uint32Array(count); let previous = -1;
      for (let j = 0; j < count; j += 1) {
        const gap = get(end);
        previous += gap;
        if (!gap || previous >= bookCount) throw new Error('invalid field posting position');
        positions[j] = previous;
      }
      if (offset !== end) throw new Error('field posting count mismatch');
      lists[i] = positions; work += count + 1;
      if (pause && (work >= 65536 || (i & 127) === 127)) { await pause(); work = 0; }
    }
    if (offset !== bytes.length) throw new Error('unexpected field binary suffix');
    const postings = new Array(entryCount);
    for (let i = 0; i < entryCount; i += 1) {
      postings[i] = [keys[i], lists[refs[i]]];
      if (pause && (i & 511) === 511) await pause();
    }
    return { postings, binaryBytes: bytes.length, uniquePostingLists: listCount, sharedPostingLists: entryCount - listCount };
  }

  async function fieldBinaryStorageTask(message, pause = null) {
    if (message.mode === 'encode') {
      const packed = await fieldBinaryCodec(message, pause);
      if (typeof CompressionStream === 'function') {
        const compressedData = await new Response(new Blob([packed.binaryData]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
        return { ...packed, binaryData: undefined, compressedData, storageFormat: 'gzip-field-binary-v1' };
      }
      return { ...packed, storageFormat: 'field-binary-v1' };
    }
    let binaryData = message.stored.binaryData;
    if (message.stored.storageFormat === 'gzip-field-binary-v1') {
      binaryData = await new Response(new Blob([message.stored.compressedData]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
    }
    return fieldBinaryCodec({ mode: 'decode', binaryData, field: message.field, bookCount: message.bookCount }, pause);
  }

  async function runFieldBinaryStorageTask(message, pause = null, options = {}) {
    if (!options.task) return runIndexStorageCodecTask(`field:${message.mode}:${message.field || message.record?.field || message.stored?.field}`,
      task => runFieldBinaryStorageTask(message, pause, { ...options, task }), options);
    const task = options.task;
    const cooperate = async () => { if (pause) await task.wait(pause()); await catalogTaskCheckpoint(task); };
    if (typeof Worker === 'function' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' && typeof Blob === 'function') {
      let worker, objectUrl, workerTimer;
      try {
        const source = `${fieldBinaryCodec.toString()}\n${fieldBinaryStorageTask.toString()}\nself.onmessage = async event => {
          try {
            const result = await fieldBinaryStorageTask(event.data);
            const transfer = result.postings ? Array.from(new Set(result.postings.map(entry => entry[1].buffer))) : [result.compressedData || result.binaryData];
            self.postMessage({ ok: true, result }, transfer);
          } catch (error) { self.postMessage({ ok: false, error: String(error && error.message || error) }); }
        };`;
        objectUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
        worker = new Worker(objectUrl);
        const result = await task.wait(new Promise((resolve, reject) => {
          const timeout = workerTimer = setTimeout(() => reject(new Error('field binary worker timeout')), 120000);
          worker.onmessage = event => { clearTimeout(timeout); event.data?.ok ? resolve(event.data.result) : reject(new Error(event.data?.error || 'field binary worker failed')); };
          worker.onerror = error => { clearTimeout(timeout); reject(error instanceof Error ? error : new Error('field binary worker unavailable')); };
          // Clone the compact input once; never transfer/detach live search buffers.
          try { worker.postMessage(message); } catch (error) { clearTimeout(timeout); reject(error); }
        }));
        if (message.mode === 'encode' && result.storageFormat === 'field-binary-v1' && typeof CompressionStream === 'function') {
          const compressedData = await new Response(new Blob([result.binaryData]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
          return { ...result, binaryData: undefined, compressedData, storageFormat: 'gzip-field-binary-v1', execution: 'worker-main-compression' };
        }
        return { ...result, execution: 'worker' };
      } catch (error) {
        if (error?.name === 'AbortError') throw error;
        diagLog('field_index_worker_fallback', { field: message.field || message.record?.field, operation: message.mode, reason: String(error?.message || error) });
      } finally {
        clearTimeout(workerTimer);
        try { worker?.terminate(); } catch (_) {}
        try { if (objectUrl) URL.revokeObjectURL(objectUrl); } catch (_) {}
      }
    }
    return { ...await fieldBinaryStorageTask(message, cooperate), execution: 'cooperative-fallback' };
  }

  // Exact persisted payload bytes (IndexedDB page/object metadata is not exposed).
  function fieldIndexStoredBytes(record) {
    if (!record) return null;
    if ((record.storageFormat === 'gzip-field-binary-v1' || record.storageFormat === 'gzip-json-v1') && record.compressedData) return record.compressedData.byteLength;
    if (record.storageFormat === 'field-binary-v1' && record.binaryData) return record.binaryData.byteLength;
    return measureDeltaVarintFieldRecordBytes(record);
  }

  function fieldIndexStorageSnapshot(record) {
    return { ...storedIndexSnapshotMetadata(record), key: record.key, version: record.version, bookCount: record.bookCount, savedAt: record.savedAt, storageFormat: record.storageFormat, sourceTitleLayout: record.sourceTitleLayout, pluginReleaseVersion: record.pluginReleaseVersion, payloadBytes: fieldIndexStoredBytes(record) };
  }

  function sameFieldIndexSnapshot(current, expected) {
    return Boolean(current && expected && sameCatalogSnapshot(current.snapshot, expected.snapshot) && current.indexSchemaVersion === expected.indexSchemaVersion && current.normalizationVersion === expected.normalizationVersion && current.key === expected.key && current.version === expected.version && current.bookCount === expected.bookCount && current.savedAt === expected.savedAt && current.storageFormat === expected.storageFormat && current.sourceTitleLayout === expected.sourceTitleLayout && current.pluginReleaseVersion === expected.pluginReleaseVersion && fieldIndexStoredBytes(current) === (expected.payloadBytes ?? fieldIndexStoredBytes(expected)));
  }

  async function decodeFieldPostingsInWorker(stored, field, { task = null } = {}) {
    if (typeof Worker !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || typeof Blob !== 'function') return null;
    const workerSource = `self.onmessage = function(event) {
      try {
        const entries = event.data.postings || [];
        const output = new Array(entries.length);
        for (let i = 0; i < entries.length; i++) {
          const gram = entries[i][0];
          const bytes = entries[i][1] instanceof Uint8Array ? entries[i][1] : new Uint8Array(entries[i][1] || []);
          const positions = new Uint32Array(bytes.length);
          let count = 0, previous = -1, value = 0, shift = 0;
          for (let j = 0; j < bytes.length; j++) {
            const byte = bytes[j]; value += (byte & 127) * Math.pow(2, shift);
            if (byte & 128) { shift += 7; continue; }
            previous += value; positions[count++] = previous; value = 0; shift = 0;
          }
          output[i] = [gram, positions.slice(0, count).buffer];
        }
        const transfer = output.map(item => item[1]);
        self.postMessage({ ok: true, postings: output }, transfer);
      } catch (error) { self.postMessage({ ok: false, error: String(error && error.message || error) }); }
    };`;
    let worker, objectUrl, workerTimer;
    try {
      objectUrl = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
      worker = new Worker(objectUrl);
      const postings = stored.data.postings.map(([gram, bytes]) => [gram, bytes instanceof Uint8Array ? bytes.slice() : Uint8Array.from(bytes || [])]);
      const transfer = Array.from(new Set(postings.map(item => item[1].buffer)));
      const pending = new Promise((resolve, reject) => {
        const timeout = workerTimer = setTimeout(() => reject(new Error('field index worker timeout')), 60000);
        worker.onmessage = event => { clearTimeout(timeout); event.data?.ok ? resolve(event.data.postings) : reject(new Error(event.data?.error || 'field index worker failed')); };
        worker.onerror = error => { clearTimeout(timeout); reject(error instanceof Error ? error : new Error('field index worker unavailable')); };
        worker.postMessage({ postings }, transfer);
      });
      const result = await (task ? task.wait(pending) : pending);
      return new Map(result.map(([gram, buffer]) => [gram, new Uint32Array(buffer)]));
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      diagLog('field_index_worker_fallback', { field, reason: String(error?.message || error) });
      return null;
    } finally {
      clearTimeout(workerTimer);
      try { worker?.terminate(); } catch (_) {}
      try { if (objectUrl) URL.revokeObjectURL(objectUrl); } catch (_) {}
    }
  }

  async function loadFieldSearchIndex(field, books, options = {}) {
    if (!options.task) {
      const key = catalogSnapshotTaskKey(`restore:field:${field}`, books);
      const owner = fieldSearchIndexCaches.get(field); if (owner) owner.taskKey = key;
      return runCatalogHeavyTask(key, task => loadFieldSearchIndex(field, books, { ...options, task }),
        { ...options, isCurrent: () => books === combinedBooks() });
    }
    const task = options.task;
    const key = `searchFieldIndex:${field}`;
    let db;
    try {
      db = await task.wait(openCatalogCache());
      const stored = await task.wait(new Promise((resolve, reject) => {
        const request = db.transaction('catalogs', 'readonly').objectStore('catalogs').get(key);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error || new Error('field index read failed'));
      }));
      if (!indexRecordMatchesRelease(stored, key, { books })) return null;
      if (!stored || stored.version !== FIELD_INDEX_VERSION || stored.bookCount !== books.length) return null;
      if (indexNeedsTitleRepair(stored, field)) {
        diagLog('field_index_restore_skip', { field, reason: 'legacy-source-title-repair', catalogueBooks: books.length });
        return null;
      }
      const decodeStartedAt = searchDiagNow();
      const binary = stored.storageFormat === 'gzip-field-binary-v1' || stored.storageFormat === 'field-binary-v1';
      let postings, decoded = null;
      if (binary) {
        if (stored.field !== field) return null;
        decoded = await runFieldBinaryStorageTask({ mode: 'decode', stored, field, bookCount: books.length }, null, { task });
        postings = new Map(decoded.postings);
      } else {
        // Keep v3 gzip-JSON and uncompressed delta-varint records readable.
        const record = stored.storageFormat === 'gzip-json-v1' ? await decompressIndexRecord(stored, '', { task }) : stored;
        if (!indexRecordMatchesRelease(record, key, { books })) return null;
        if (record?.version !== FIELD_INDEX_VERSION || record.bookCount !== books.length || record.field !== field || record.data?.format !== 'delta-varint-v1' || !Array.isArray(record.data?.postings)) return null;
        postings = await decodeFieldPostingsInWorker(record, field, { task });
        if (!postings) {
          postings = new Map();
          const entries = record.data.postings;
          for (let start = 0; start < entries.length; start += 160) {
            const stop = Math.min(start + 160, entries.length);
            for (let i = start; i < stop; i += 1) {
              const [gram, bytes] = entries[i];
              postings.set(gram, decodeFieldPostingList(bytes instanceof Uint8Array ? bytes : Uint8Array.from(bytes || [])));
            }
            if (stop < entries.length) await catalogTaskCheckpoint(task);
          }
        }
      }
      diagLog('field_index_restore_complete', { field, catalogueBooks: books.length, grams: postings.size, storedBytes: fieldIndexStoredBytes(stored), storageFormat: stored.storageFormat || 'delta-varint-v1', binaryBytes: decoded?.binaryBytes ?? null, sharedPostingLists: decoded?.sharedPostingLists ?? 0, decodeMs: +(searchDiagNow() - decodeStartedAt).toFixed(3), decoder: decoded?.execution || (typeof Worker === 'function' ? 'worker-or-cooperative-fallback' : 'cooperative-fallback') });
      const restoredIndex = { ...storedIndexSnapshotMetadata(stored), field, bookCount: books.length, postings, partial: true, pluginReleaseVersion: stored.pluginReleaseVersion, sourceTitleLayout: stored.sourceTitleLayout, shortPostingsComplete: stored.shortPostingsComplete === true };
      // Migrate while idle, without rebuilding or changing any live posting.
      // The old snapshot is kept unless the new payload is actually smaller.
      if (!binary || (stored.storageFormat === 'field-binary-v1' && typeof CompressionStream === 'function')) {
        // Retain only metadata during the idle wait, not another full payload.
        const previousRecord = fieldIndexStorageSnapshot(stored);
        const migrate = () => {
          if (fieldSearchIndexCaches.get(field)?.index !== restoredIndex || restoredIndex.bookCount !== combinedBooks().length || state.refreshSettings.indexesEnabled === false || state.refreshSettings.indexes?.fieldSearch === false) return;
          if (searchInProgress || catalogRefreshInProgress) { setTimeout(migrate, 5000); return; }
          void persistFieldSearchIndex(restoredIndex, { previousRecord });
        };
        if (typeof requestIdleCallback === 'function') requestIdleCallback(migrate, { timeout: 15000 });
        else setTimeout(migrate, 8000);
      }
      return accountSearchIndexMemory(restoredIndex, { task });
    } catch (error) {
      diagLog('field_index_restore_failed', { field, message: String(error?.message || error) });
      return null;
    } finally { try { db?.close(); } catch (_) {} }
  }

  async function persistFieldSearchIndexNow(index, options = {}) {
    if (!options.task) return runCatalogHeavyTask(`persist:field:${index.field}:${index.snapshot?.catalogRevision}:${index.snapshot?.overlayRevision}`,
      task => persistFieldSearchIndexNow(index, { ...options, task }), { ...options, optional: options.manual !== true,
        priority: options.manual === true ? 10 : options.priority,
        isCurrent: () => fieldSearchIndexCaches.get(index.field)?.index === index && recordMatchesCatalogSnapshot(index) })
      .catch(error => { if (error?.name === 'AbortError') return false; throw error; });
    const task = options.task, releaseIndex = catalogMemoryBudget.pin(`index:field:${index.field}`);
    let db;
    const isCurrent = () => indexRecordMatchesRelease(index, `searchFieldIndex:${index.field}`, { log: false }) && fieldSearchIndexCaches.get(index.field)?.index === index && index.bookCount === combinedBooks().length && state.refreshSettings.indexesEnabled !== false && state.refreshSettings.indexes?.fieldSearch !== false && !indexNeedsTitleRepair(index, index.field) && (!options.previousRecord || !catalogRefreshInProgress);
    const cooperate = async () => {
      await catalogTaskCheckpoint(task);
      if (!isCurrent()) { const error = new Error('field index snapshot changed'); error.name = 'AbortError'; throw error; }
    };
    try {
      if (!isCurrent()) return false;
      const startedAt = searchDiagNow(), postings = [];
      let encodedCount = 0, work = 0;
      for (const [gram, positions] of index.postings) {
        const encoded = encodeFieldPostingList(positions);
        postings.push([gram, encoded]);
        encodedCount += 1; work += positions.length + 1;
        if (work >= 65536 || encodedCount % 128 === 0) { await cooperate(); work = 0; }
      }
      if (!isCurrent()) return false;
      const record = { ...storedIndexSnapshotMetadata(index), key: `searchFieldIndex:${index.field}`, version: FIELD_INDEX_VERSION, field: index.field, savedAt: Date.now(), bookCount: index.bookCount, sourceTitleLayout: index.sourceTitleLayout, pluginReleaseVersion: index.pluginReleaseVersion, data: { format: 'delta-varint-v1', postings } };
      const result = await runFieldBinaryStorageTask({ mode: 'encode', record }, null, { task });
      if (!isCurrent()) return false;
      const packedRecord = { ...storedIndexSnapshotMetadata(record), key: record.key, version: record.version, field: record.field, savedAt: record.savedAt, bookCount: record.bookCount, sourceTitleLayout: record.sourceTitleLayout, pluginReleaseVersion: record.pluginReleaseVersion, storageFormat: result.storageFormat, shortPostingsComplete: index.shortPostingsComplete === true, binaryBytes: result.binaryBytes, uniquePostingLists: result.uniquePostingLists, sharedPostingLists: result.sharedPostingLists };
      if (result.compressedData) packedRecord.compressedData = result.compressedData;
      else packedRecord.binaryData = result.binaryData;
      const actualStoredBytes = fieldIndexStoredBytes(packedRecord);
      packedRecord.sizeBytes = actualStoredBytes;
      const previousBytes = options.previousRecord ? (options.previousRecord.payloadBytes ?? fieldIndexStoredBytes(options.previousRecord)) : null;
      if (previousBytes != null && actualStoredBytes >= previousBytes) {
        diagLog('field_index_migration_skipped', { field: index.field, reason: 'existing-payload-is-smaller-or-equal', previousBytes, candidateBytes: actualStoredBytes });
        return true;
      }
      db = await openCatalogCache();
      const written = await new Promise((resolve, reject) => {
        const tx = db.transaction('catalogs', 'readwrite'), store = tx.objectStore('catalogs');
        let didWrite = false;
        const write = () => { if (isCurrent()) { putIndexRecordWithRelease(store, packedRecord); didWrite = true; } };
        if (options.previousRecord) {
          const request = store.get(record.key);
          request.onsuccess = () => { if (sameFieldIndexSnapshot(request.result, options.previousRecord)) write(); };
          request.onerror = () => reject(request.error || new Error('field migration snapshot read failed'));
        } else write();
        tx.oncomplete = () => resolve(didWrite);
        tx.onerror = () => reject(tx.error || new Error('field index write failed'));
        tx.onabort = () => reject(tx.error || new Error('field index write aborted'));
      });
      if (!written) {
        diagLog('field_index_persist_skipped', { field: index.field, reason: 'snapshot-changed' });
        return false;
      }
      saveIndexSize(`search-field-${index.field}`, actualStoredBytes, true);
      clearIndexSize('fieldSearch');
      diagLog('field_index_persist_complete', { field: index.field, catalogueBooks: index.bookCount, grams: index.postings.size, storedBytes: actualStoredBytes, rawDeltaVarintBytes: result.deltaPayloadBytes, binaryBytes: result.binaryBytes, uniquePostingLists: result.uniquePostingLists, sharedPostingLists: result.sharedPostingLists, storageFormat: result.storageFormat, compressed: result.storageFormat === 'gzip-field-binary-v1', previousBytes, savedBytes: previousBytes == null ? null : previousBytes - actualStoredBytes, elapsedMs: +(searchDiagNow() - startedAt).toFixed(3), encoder: result.execution });
      return true;
    } catch (error) {
      diagLog(error?.name === 'AbortError' ? 'field_index_persist_skipped' : 'field_index_persist_failed', { field: index.field, message: String(error?.message || error) });
      return false;
    } finally { try { db?.close(); } catch (_) {} releaseIndex(); syncCatalogMemoryBudget(); }
  }

  async function persistFieldSearchIndex(index, options = {}) {
    // Pin queued output until its one writer finishes; otherwise warmup could
    // evict a completed field before the persistence queue receives its turn.
    if (index.persistencePromise) return index.persistencePromise;
    const release = catalogMemoryBudget.pin(`index:field:${index.field}`);
    const pending = fieldIndexPersistQueue.then(() => persistFieldSearchIndexNow(index, options));
    fieldIndexPersistQueue = pending.catch(() => {});
    index.persistencePromise = pending.finally(() => { index.persistencePromise = null; release(); syncCatalogMemoryBudget(); });
    return index.persistencePromise;
  }

  function createFieldValueGramCache(field) {
    if (field !== 'topics' && field !== 'author') return null;
    // Many physical books share the same normalized topic/author text. Reuse
    // its grams only during this build; every book still gets its own posting.
    // Bound both object counts and text, so unusually long metadata or a stream
    // of unique authors cannot turn the temporary cache into another index.
    const limits = { entries: 2048, grams: 65536, codeUnits: 262144, probeMisses: 1024 };
    const entries = new Map();
    let gramCount = 0, codeUnits = 0;
    let hits = 0, misses = 0, evictions = 0, rejected = 0, bypassed = 0;
    let bypassReason = null;
    let peakEntries = 0, peakGrams = 0, peakCodeUnits = 0;
    return {
      getGrams(value) {
        if (bypassReason) { bypassed += 1; return fieldIndexAllGrams(value, true); }
        const cached = entries.get(value);
        if (cached) { hits += 1; return cached.grams; }
        misses += 1;
        const grams = fieldIndexAllGrams(value, true);
        // A mostly unique field cannot benefit from reuse. Stop maintaining the
        // cache after a bounded probe instead of paying FIFO costs for every
        // remaining book. Normal gram generation and all postings stay exact.
        if (misses >= limits.probeMisses && hits * 16 < misses) {
          bypassReason = 'low-reuse';
          entries.clear(); gramCount = 0; codeUnits = 0;
          return grams;
        }
        let units = value.length;
        for (const gram of grams) units += gram.length;
        if (grams.length > limits.grams || units > limits.codeUnits) { rejected += 1; return grams; }
        // FIFO eviction needs no Map mutation on the frequent cache-hit path.
        while (entries.size && (entries.size >= limits.entries || gramCount + grams.length > limits.grams || codeUnits + units > limits.codeUnits)) {
          const first = entries.keys().next().value;
          const previous = entries.get(first);
          entries.delete(first);
          gramCount -= previous.grams.length;
          codeUnits -= previous.units;
          evictions += 1;
        }
        entries.set(value, { grams, units });
        gramCount += grams.length;
        codeUnits += units;
        peakEntries = Math.max(peakEntries, entries.size);
        peakGrams = Math.max(peakGrams, gramCount);
        peakCodeUnits = Math.max(peakCodeUnits, codeUnits);
        return grams;
      },
      summary() { return { enabled: true, hits, misses, evictions, rejected, bypassed, bypassReason, peakEntries, peakGrams, peakCodeUnits, limits: { ...limits } }; },
      clear() { entries.clear(); gramCount = 0; codeUnits = 0; }
    };
  }

  async function buildFieldSearchIndex(field, books, generation, options = {}) {
    if (!options.task) {
      const key = catalogSnapshotTaskKey(`build:field:${field}`, books);
      const owner = fieldSearchIndexCaches.get(field); if (owner) owner.taskKey = key;
      return runCatalogHeavyTask(key, task => buildFieldSearchIndex(field, books, generation, { ...options, task }),
        { ...options, isCurrent: () => books === combinedBooks() });
    }
    const task = options.task;
    const startedAt = searchDiagNow();
    const mutable = new Map();
    const gramCache = createFieldValueGramCache(field);
    const CHUNK = 1200;
    let processingMs = 0, yieldMs = 0, pauseMs = 0, packingMs = 0;
    let yieldCount = 0, pauseCount = 0;
    let postings, mutableBytes = 256;
    diagLog('field_index_build_start', { field, catalogueBooks: books.length, validation: 'snapshot-schema-normalization', pluginReleaseVersion: PLUGIN_RELEASE_VERSION });
    try {
      for (let start = 0; start < books.length; start += CHUNK) {
        const processingStartedAt = searchDiagNow();
        const end = Math.min(books.length, start + CHUNK);
        let deadline = searchDiagNow() + 8;
        let sliceYieldMs = 0;
        for (let position = start; position < end; position += 1) {
          const value = advancedFieldValue(books[position], field);
          if (!value) continue;
          const grams = gramCache ? gramCache.getGrams(value) : fieldIndexAllGrams(value, true);
          for (const gram of grams) {
            let positions = mutable.get(gram);
            if (!positions) { positions = []; mutable.set(gram, positions); mutableBytes += 128 + gram.length * 2; }
            positions.push(position); mutableBytes += 8;
          }
          if ((position - start) % 16 === 15 && searchDiagNow() >= deadline) {
            const yieldStartedAt = searchDiagNow();
            await catalogTaskCheckpoint(task);
            const elapsed = searchDiagNow() - yieldStartedAt;
            sliceYieldMs += elapsed; yieldMs += elapsed; yieldCount += 1;
            deadline = searchDiagNow() + 8;
          }
        }
        task.accountMemory?.(mutableBytes);
        processingMs += searchDiagNow() - processingStartedAt - sliceYieldMs;
        if (catalogRefreshInProgress && !options.allowDuringRefresh) return null;
        if (end < books.length) {
          if (options.pauseForOrdinarySearch) {
            while (searchInProgress && !isFieldIndexOnlyQuery(appliedSearchQuery) && !isMixedFieldTextIndexQuery(appliedSearchQuery)) {
              const pauseStartedAt = searchDiagNow();
              await task.wait(delay(180));
              pauseMs += searchDiagNow() - pauseStartedAt;
              pauseCount += 1;
            }
          }
          const yieldStartedAt = searchDiagNow();
          await catalogTaskCheckpoint(task);
          yieldMs += searchDiagNow() - yieldStartedAt;
          yieldCount += 1;
        }
        if (books !== combinedBooks()) return null;
      }
      const packingStartedAt = searchDiagNow();
      postings = new Map();
      let packed = 0, packingYieldMs = 0;
      for (const [gram, positions] of mutable) {
        postings.set(gram, Uint32Array.from(positions));
        mutable.delete(gram);
        if (++packed % 256 === 0) {
          const yieldStartedAt = searchDiagNow(); await catalogTaskCheckpoint(task);
          const elapsed = searchDiagNow() - yieldStartedAt;
          packingYieldMs += elapsed; yieldMs += elapsed; yieldCount += 1;
        }
      }
      packingMs = searchDiagNow() - packingStartedAt;
      processingMs += packingMs - packingYieldMs;
    } finally {
      // Release on success and cancellation, including before idle persistence.
      gramCache?.clear();
      mutable.clear();
    }
    const index = { ...indexSnapshotMetadata(books), field, bookCount: books.length, postings, partial: true, pluginReleaseVersion: PLUGIN_RELEASE_VERSION, sourceTitleLayout: SOURCE_TITLE_LAYOUT, shortPostingsComplete: true };
    diagLog('field_index_build_complete', { field, catalogueBooks: books.length, grams: postings.size,
      elapsedMs: +(searchDiagNow() - startedAt).toFixed(3), processingMs: +processingMs.toFixed(3),
      yieldMs: +yieldMs.toFixed(3), pauseMs: +pauseMs.toFixed(3), packingMs: +packingMs.toFixed(3),
      yieldCount, pauseCount, gramCache: gramCache?.summary() || { enabled: false } });
    const persistWhenIdle = () => {
      if (options.skipIdlePersist || index.persistenceScheduled) return;
      if (fieldSearchIndexCaches.get(index.field)?.index !== index) return;
      if (index.bookCount !== combinedBooks().length) return;
      if (searchInProgress) { setTimeout(persistWhenIdle, 3500); return; }
      void persistFieldSearchIndex(index);
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(persistWhenIdle, { timeout: 12000 });
    else setTimeout(persistWhenIdle, 5000);
    return accountSearchIndexMemory(index, { task });
  }

  async function ensureFieldShortQuery(field, books, index, rawValue, generation) {
    const query = normalizeText(rawValue);
    const queryLength = Array.from(query).length;
    if (queryLength >= 3) return true;
    index.shortQueries ||= new Map();
    if (index.shortQueries.has(query)) return true;
    const startedAt = searchDiagNow();
    // Version 3 field indexes persist unigram and bigram postings. This makes
    // short queries an indexed lookup instead of scanning all 254k catalogue rows.
    const indexed = index.postings?.get(query);
    if (indexed || index.shortPostingsComplete === true) {
      const positions = indexed || EMPTY_SEARCH_POSITIONS;
      index.shortQueries.set(query, positions);
      diagLog('field_index_short_query_ready', { field, queryChars: queryLength, matches: positions.length, elapsedMs: +(searchDiagNow() - startedAt).toFixed(3), source: indexed ? 'short-postings' : 'complete-short-postings-empty' });
      return true;
    }
    // Older/missing postings fallback: cooperative exact scan, never a blocking loop.
    const positions = [];
    const CHUNK = 1800;
    for (let start = 0; start < books.length; start += CHUNK) {
      const end = Math.min(books.length, start + CHUNK);
      for (let position = start; position < end; position += 1) {
        if (advancedFieldValue(books[position], field).includes(query)) positions.push(position);
      }
      if (end < books.length) await delay(0);
      if (generation !== searchRunGeneration || books !== combinedBooks()) return false;
    }
    const result = Uint32Array.from(positions);
    index.shortQueries.set(query, result);
    diagLog('field_index_short_query_ready', { field, queryChars: queryLength, matches: result.length, elapsedMs: +(searchDiagNow() - startedAt).toFixed(3), source: 'cooperative-fallback' });
    return true;
  }

  async function ensureFieldSearchIndex(field, books, generation) {
    if (!state.refreshSettings.indexesEnabled || state.refreshSettings.indexes?.fieldSearch === false) return null;
    let owner = fieldSearchIndexCaches.get(field);
    if (owner?.promise && owner.bookCount === books.length && indexRecordMatchesRelease(owner, `searchFieldIndex:${field}`, { log: false, books })) {
      if (searchInProgress && owner.taskKey) catalogHeavyScheduler.promote(owner.taskKey);
      await owner.promise;
      return owner.books === books ? owner.index : ensureFieldSearchIndex(field, books, generation);
    }
    const previous = owner;
    if (owner?.index?.bookCount === books.length && indexRecordMatchesRelease(owner.index, `searchFieldIndex:${field}`, { log: false, books }) && !indexNeedsTitleRepair(owner.index, field) && owner.books === books) { catalogMemoryBudget.touch(`index:field:${field}`); return owner.index; }
    owner = { ...indexSnapshotMetadata(books), books, bookCount: books.length, pluginReleaseVersion: PLUGIN_RELEASE_VERSION, index: null, promise: null };
    fieldSearchIndexCaches.set(field, owner);
    const work = async () => {
      if (fieldSearchIndexCaches.get(field) !== owner) return null;
      if (previous?.index?.bookCount === books.length && indexRecordMatchesRelease(previous.index, `searchFieldIndex:${field}`, { log: false, books }) && !indexNeedsTitleRepair(previous.index, field)) {
        const remapping = await searchPositionRemapping(previous.books, books);
        if (!remapping) { owner.invalidForBooks = books; return null; }
        const postings = await remapSearchPostingMap(previous.index.postings, remapping, previous.books, null, true);
        const shortQueries = previous.index.shortQueries ? await remapSearchPostingMap(previous.index.shortQueries, remapping, previous.books, null, true) : undefined;
        if (fieldSearchIndexCaches.get(field) !== owner) return null;
        owner.index = { ...previous.index, postings, shortQueries };
        if (!remapping.sameOrder) void persistFieldSearchIndex(owner.index);
        return owner.index;
      }
      const restored = await loadFieldSearchIndex(field, books);
      if (catalogRefreshInProgress || fieldSearchIndexCaches.get(field) !== owner) return null;
      owner.index = restored && !indexNeedsTitleRepair(restored, field) ? restored : await buildFieldSearchIndex(field, books, generation);
      if (!owner.index) return null;
      owner.bookCount = owner.index.bookCount;
      if (!restored) { owner.index.persistenceScheduled = true; void persistFieldSearchIndex(owner.index); }
      syncCatalogMemoryBudget();
      return owner.index;
    };
    // A compound query can request twelve fields; serialize real restore/build
    // work rather than allocate all their scratch maps and buffers at once.
    const task = fieldIndexWorkQueue.then(work);
    fieldIndexWorkQueue = task.catch(() => {});
    owner.promise = task.catch(error => {
      if (fieldSearchIndexCaches.get(field) === owner) fieldSearchIndexCaches.delete(field);
      throw error;
    }).finally(() => { owner.promise = null; });
    return owner.promise;
  }

  async function ensureRequestedFieldIndexes(fields, books, generation) {
    const indexes = [];
    for (const field of fields) {
      if (generation !== searchRunGeneration) return [];
      const index = await ensureFieldSearchIndex(field, books, generation);
      if (!index) return [];
      indexes.push(index);
    }
    return indexes;
  }

  const EMPTY_SEARCH_POSITIONS = new Uint32Array(0);

  function intersectSearchPositionLists(inputLists) {
    if (!inputLists.length) return null;
    // Sort references only: never mutate a shared posting list. Deduplication
    // avoids intersecting the same gram twice across repeated query words.
    const lists = [...new Set(inputLists)].sort((a, b) => a.length - b.length);
    let positions = lists[0];
    for (let i = 1; i < lists.length && positions.length; i += 1) {
      const other = lists[i];
      const intersection = new Uint32Array(Math.min(positions.length, other.length));
      let count = 0;
      if (other.length > positions.length * 32) {
        // A tiny seed should not walk a catalogue-wide common-character list.
        for (let a = 0; a < positions.length; a += 1) {
          if (shortPostingContains(other, positions[a])) intersection[count++] = positions[a];
        }
      } else {
        let a = 0, b = 0;
        while (a < positions.length && b < other.length) {
          const left = positions[a], right = other[b];
          if (left === right) { intersection[count++] = left; a += 1; b += 1; }
          else if (left < right) a += 1;
          else b += 1;
        }
      }
      positions = intersection.subarray(0, count);
    }
    return positions;
  }

  function searchCandidatesFromPostings(books, inputLists) {
    if (!inputLists.length) return null;
    const numericLists = [], bookSets = [];
    for (const posting of new Set(inputLists)) {
      if (!posting || (posting instanceof Set ? !posting.size : !posting.length)) return new Set();
      (posting instanceof Set ? bookSets : numericLists).push(posting);
    }
    bookSets.sort((a, b) => a.size - b.size);
    const positions = intersectSearchPositionLists(numericLists);
    const result = new Set();
    if (positions) {
      for (let i = 0; i < positions.length; i += 1) {
        const book = books[positions[i]];
        if (!book) continue;
        let found = true;
        for (let j = 0; j < bookSets.length; j += 1) {
          if (!bookSets[j].has(book)) { found = false; break; }
        }
        if (found) result.add(book);
      }
    } else {
      // A freshly built full index retains object postings until its next
      // restore. Reuse those Sets without converting the entire index.
      for (const book of bookSets[0]) {
        if (bookSets.every(posting => posting.has(book))) result.add(book);
      }
    }
    return result;
  }

  function fieldIndexCandidatePositions(books, clause, index) {
    if (!index || index.bookCount !== books.length) return null;
    const normalizedQuery = normalizeText(clause.value);
    if (Array.from(normalizedQuery).length < 3 && clause.field !== 'repository' && clause.field !== 'type') {
      return index.shortQueries?.get(normalizedQuery) || index.postings?.get(normalizedQuery) || EMPTY_SEARCH_POSITIONS;
    }
    const grams = fieldIndexGrams(normalizedQuery);
    if (!grams.length) return EMPTY_SEARCH_POSITIONS;
    return intersectSearchPositionLists(grams.map(gram => index.postings.get(gram) || EMPTY_SEARCH_POSITIONS));
  }

  function fieldIndexCandidates(books, clause, index) {
    const positions = fieldIndexCandidatePositions(books, clause, index);
    return positions === null ? null : searchCandidatesFromPostings(books, [positions]);
  }

  const queryScratchPool = BookCatalogQuery.createScratchPool();
  let numericQueryViewCache = null;
  // Physical (not edition-expanded) exact matches enable incremental typing
  // without rescanning the catalogue. One bounded, snapshot-specific entry.
  let incrementalTextMatches = null;

  const physicalMatchHistory = new Map();
  let physicalMatchHistoryBytes = 0;
  const PHYSICAL_HISTORY_LIMIT = 8 * 1024 * 1024;
  function clearPhysicalMatchHistory() {
    physicalMatchHistory.clear(); physicalMatchHistoryBytes = 0; incrementalTextMatches = null;
  }
  function clauseSignature(clause) {
    // Numeric ranges must preserve the raw endpoints (normalization strips
    // the dash), unlike ordinary substrings.
    return JSON.stringify([clause.kind, clause.field || '', clause.value || '',
      (clause.field === 'printingYear' || clause.field === 'printing') ? clause.rawValue || '' : '']);
  }
  function physicalQuerySignature(query) {
    return JSON.stringify(query.clauses.map(clauseSignature).sort());
  }
  function clauseImplies(current, previous) {
    if (clauseSignature(current) === clauseSignature(previous)) return true;
    if (current.kind !== previous.kind || current.field !== previous.field) return false;
    if (current.kind === 'text') {
      const words = searchClauseWords(current);
      return searchClauseWords(previous).every(word => words.some(value => value.includes(word)));
    }
    return current.kind === 'field' && current.field !== 'printingYear' && current.field !== 'printing' &&
      current.value.includes(previous.value);
  }
  function physicalMatchScope() {
    return JSON.stringify([getSelectedBookTypes(), [...ensureHiddenRepositoriesSet()].sort()]);
  }
  function choosePhysicalMatchHistory(books, query, viewKey) {
    const scope = physicalMatchScope();
    const signature = physicalQuerySignature(query);
    const exact = physicalMatchHistory.get(signature);
    if (exact?.books === books && exact.scope === scope) {
      physicalMatchHistory.delete(signature); physicalMatchHistory.set(signature, exact);
      catalogMemoryBudget.touch('query:physical'); return { record: exact, exact: true, signature };
    }
    let best = null;
    for (const record of physicalMatchHistory.values()) {
      if (record.books !== books || record.scope !== scope) continue;
      if (best && best.positions.length <= record.positions.length) continue;
      if (record.clauses.every(previous => query.clauses.some(current => clauseImplies(current, previous)))) best = record;
    }
    return { record: best, exact: false, signature };
  }
  function rememberPhysicalMatches(books, viewKey, query, signature, matches) {
    const bytes = matches.byteLength + signature.length * 2 + 256;
    if (bytes > PHYSICAL_HISTORY_LIMIT || books !== combinedBooks() || viewKey !== unfilteredViewKey()) return;
    const old = physicalMatchHistory.get(signature);
    if (old) { physicalMatchHistoryBytes -= old.bytes; physicalMatchHistory.delete(signature); }
    while (physicalMatchHistory.size && (physicalMatchHistory.size >= 12 || physicalMatchHistoryBytes + bytes > PHYSICAL_HISTORY_LIMIT)) {
      const key = physicalMatchHistory.keys().next().value;
      physicalMatchHistoryBytes -= physicalMatchHistory.get(key).bytes; physicalMatchHistory.delete(key);
    }
    const positions = new Uint32Array(matches);
    physicalMatchHistory.set(signature, { books, viewKey, scope: physicalMatchScope(), clauses: query.clauses, positions, bytes });
    physicalMatchHistoryBytes += bytes;
    const text = query.clauses.length === 1 && query.clauses[0].kind === 'text' ? query.clauses[0].value : '';
    incrementalTextMatches = text ? { books, viewKey, text, positions } : null;
    scheduleCatalogMemorySync();
  }

  function* numericWordPositions(index, word, field, books, scratch) {
    if (!field && Array.from(word).length <= 2) return index.shortAnyBooks.get(word) || EMPTY_SEARCH_POSITIONS;
    const maps = field ? [index.fields.get(field)] : [...index.fields.values()];
    const gramMaps = field ? [index.grams.get(field)] : [...index.grams.values()];
    const shortMaps = field ? [index.shortGrams.get(field)] : [...index.shortGrams.values()];
    const chars = Array.from(word), width = Math.min(3, chars.length), grams = [];
    for (let i = 0; i <= chars.length - width; i++) grams.push(chars.slice(i, i + width).join(''));
    const postingLists = []; let work = 0;
    for (let m = 0; m < maps.length; m++) {
      const map = maps[m], byGram = width === 3 ? gramMaps[m] : shortMaps[m];
      if (!map || !byGram || !Array.isArray(index.tokenDictionary)) {
        // Old in-memory token sets can only narrow through their numeric
        // sidecar. Exact verification still handles field and phrase grammar.
        const lists = shortSearchPostingLists({ clauses: [{ kind: 'text', value: word }] }, index);
        return lists ? yield* BookCatalogQuery.intersect(lists, scratch) : null;
      }
      const tokenLists = grams.map(gram => byGram.get(gram) || EMPTY_SEARCH_POSITIONS);
      const typoLimit = fuzzyWordLimit(word);
      // Keep the exact, selective gram intersection for ordinary queries.
      // Only typo-tolerant lexical queries need a wider candidate superset.
      const tokens = typoLimit
        ? yield* BookCatalogQuery.union(tokenLists, index.tokenDictionary.length, scratch)
        : yield* BookCatalogQuery.intersect(tokenLists, scratch);
      for (let i = 0; i < tokens.length; i++) {
        const token = index.tokenDictionary[tokens[i]];
        if (token && (token.includes(word) || (typoLimit && fuzzyTextContains(token, word)))) {
          const posting = map.get(token);
          if (posting?.length) postingLists.push(posting);
        }
        if (++work % 512 === 0) yield;
        // Bound temporary posting references as well as typed scratch. For a
        // very broad substring the compact sidecar is a correct superset.
        if (postingLists.length >= 8192) {
          scratch.release(tokens);
          const lists = shortSearchPostingLists({ clauses: [{ kind: 'text', value: word }] }, index);
          return lists ? yield* BookCatalogQuery.intersect(lists, scratch) : null;
        }
      }
      scratch.release(tokens);
    }
    return yield* BookCatalogQuery.union(postingLists, books.length, scratch);
  }

  function* unionFieldBranches(lists, required, count, scratch) {
    // A missing index on either side cannot rule out a matching book. Reuse a
    // lone nonempty posting directly when the other field has no matches.
    const result = lists.length === required
      ? yield* BookCatalogQuery.union(lists.filter(list => list.length), count, scratch) : null;
    for (const list of lists) if (list !== result) scratch.release(list);
    return result;
  }

  function* numericSearchCandidatePositions(books, query, scratch, useIndexes = true, providedIndex = undefined) {
    if (!useIndexes || !state.refreshSettings.indexesEnabled) return null;
    const index = providedIndex !== undefined ? providedIndex : state.refreshSettings.indexes?.search !== false && searchIndexCache.books === books &&
      recordMatchesCatalogSnapshot(searchIndexCache.index, books) && !indexNeedsTitleRepair(searchIndexCache.index) ? searchIndexCache.index : null;
    const plans = [];
    for (const clause of query.clauses) {
      if (clause.alternatives) {
        const lists = [];
        for (const member of clause.alternatives) {
          const positions = yield* numericSearchCandidatePositions(books, { clauses: [member] }, scratch, useIndexes, index);
          if (positions === null) break;
          lists.push(positions);
        }
        const joined = yield* unionFieldBranches(lists, clause.alternatives.length, books.length, scratch);
        if (joined !== null) plans.push({ lists: [joined], estimate: joined.length });
        continue;
      }
      if (clause.kind === 'not' || clause.kind === 'missing' ||
          (clause.field === 'printingYear' && /^\d{3,4}\s*[-–—]\s*\d{3,4}$/.test(clause.rawValue || ''))) continue;
      const fieldOwner = clause.kind === 'field' && state.refreshSettings.indexes?.fieldSearch !== false ? fieldSearchIndexCaches.get(clause.field) : null;
      if (fieldOwner?.books === books && recordMatchesCatalogSnapshot(fieldOwner.index, books) && !indexNeedsTitleRepair(fieldOwner.index, clause.field)) {
        const fieldIndex = fieldOwner.index, normalized = normalizeText(clause.value);
        let lists;
        if (Array.from(normalized).length < 3) {
          const saved = fieldIndex.shortQueries?.get(normalized);
          lists = saved ? [saved] : fieldIndex.shortPostingsComplete ? [fieldIndex.postings.get(normalized) || EMPTY_SEARCH_POSITIONS] : null;
        } else lists = fieldIndexGrams(normalized).map(gram => fieldIndex.postings.get(gram) || EMPTY_SEARCH_POSITIONS);
        if (lists?.length) { plans.push({ lists, estimate: lists.reduce((minimum, list) => Math.min(minimum, list.length), Infinity) }); continue; }
      }
      if (!index) continue;
      if (index.partial) {
        const lists = shortSearchPostingLists({ clauses: [clause] }, index);
        if (lists?.length) plans.push({ lists, estimate: lists.reduce((minimum, list) => Math.min(minimum, list.length), Infinity) });
      } else for (const word of normalizeText(clause.value).split(' ').filter(Boolean)) {
        const direct = index.shortAnyBooks.get(Array.from(word).slice(0, Math.min(2, Array.from(word).length)).join(''));
        plans.push({ word, field: clause.kind === 'field' ? clause.field : null, estimate: direct?.length ?? books.length });
      }
    }
    plans.sort((a, b) => a.estimate - b.estimate);
    let positions = null;
    for (const plan of plans) {
      const next = plan.lists ? yield* BookCatalogQuery.intersect(plan.lists, scratch)
        : yield* numericWordPositions(index, plan.word, plan.field, books, scratch);
      if (next === null) continue;
      if (positions === null) positions = next;
      else {
        const joined = yield* BookCatalogQuery.intersect([positions, next], scratch);
        if (joined !== positions) scratch.release(positions);
        if (joined !== next) scratch.release(next);
        positions = joined;
      }
      if (!positions.length) {
        const canUseFuzzyFallback = query.clauses.some(clause =>
          (clause.kind === 'text' || clause.kind === 'field') &&
          normalizeText(clause.value).split(' ').some(word => fuzzyWordLimit(word) > 0));
        if (canUseFuzzyFallback) { scratch.release(positions); return null; }
        return positions;
      }
    }
    return positions;
  }

  function* numericQueryViewLookup(books, viewKey, rows) {
    const cached = numericQueryViewCache;
    if (cached?.source === books && cached.viewKey === viewKey && cached.rows === rows) return cached;
    const positionToRow = new Int32Array(books.length); positionToRow.fill(-1);
    const offsets = new Uint32Array(rows.length + 1), members = new Uint32Array(books.length);
    const packedView = persistedViewMatches(books, viewKey) && persistedUnfilteredView.version === 6 ? persistedUnfilteredView : null;
    const packed = state.refreshSettings.showEditions !== false ? packedView?.grouped : null;
    const sorted = state.refreshSettings.showEditions === false ? packedView?.sortedPositions : null;
    let offset = 0, work = 0;
    // The persisted view supplies positions directly. Validate row identity
    // before using this fast path, since its metadata may have been replaced.
    const canUsePacked = (packed && packed.representatives.length === rows.length) || (sorted && sorted.length === rows.length);
    let valid = Boolean(canUsePacked);
    if (valid) {
      for (let rowId = 0; rowId < rows.length; rowId++) {
        const row = rows[rowId], group = row?._editionGroup?.length ? row._editionGroup : null;
        const start = packed ? packed.offsets[rowId] : rowId, end = packed ? packed.offsets[rowId + 1] : rowId + 1;
        if (end - start !== (group?.length || 1) || offset + end - start > members.length) { valid = false; break; }
        offsets[rowId] = offset;
        for (let p = start; p < end; p++) {
          const position = packed ? packed.positions[p] : sorted[p];
          if (books[position] !== (group ? group[p - start] : row)) { valid = false; break; }
          positionToRow[position] = rowId; members[offset++] = position;
          if (++work % 768 === 0) yield;
        }
        if (!valid) break;
      }
    }
    if (!valid) {
      positionToRow.fill(-1); offset = 0;
      const loadedOrder = searchIndexCache.books === books ? searchIndexCache.index?.order : null;
      const order = loadedOrder || new Map();
      if (!loadedOrder) for (let i = 0; i < books.length; i++) { order.set(books[i], i); if (++work % 768 === 0) yield; }
      for (let rowId = 0; rowId < rows.length; rowId++) {
        offsets[rowId] = offset;
        const row = rows[rowId], group = row?._editionGroup?.length ? row._editionGroup : null;
        if (!group) {
          const position = order.get(row);
          if (!Number.isInteger(position) || offset >= members.length) throw new Error('Prepared row does not belong to the catalogue snapshot');
          positionToRow[position] = rowId; members[offset++] = position;
          if (++work % 768 === 0) yield;
          continue;
        }
        for (const book of group) {
          const position = order.get(book);
          if (!Number.isInteger(position) || offset >= members.length) throw new Error('Prepared row does not belong to the catalogue snapshot');
          positionToRow[position] = rowId; members[offset++] = position;
          if (++work % 768 === 0) yield;
        }
      }
    }
    offsets[rows.length] = offset;
    const result = { source: books, viewKey, rows, positionToRow, offsets, members: members.subarray(0, offset),
      estimateMemoryBytes: 256 + positionToRow.byteLength + offsets.byteLength + members.byteLength };
    numericQueryViewCache = result; scheduleCatalogMemorySync();
    return result;
  }

  // At million-book scale, dense Uint32 postings for every Hebrew bigram
  // can exceed the entire shared 128 MiB cache. A compact per-document
  // signature has fixed cost, independent of the number of distinct words.
  const LARGE_SEARCH_THRESHOLD = 200000;
  const largeSearchMasks = { source: null, fields: new Map(), grams: null, first: null, persisted: false, bytes: 0, promise: null, writing: null };
  function clearLargeSearchMasks() {
    largeSearchMasks.source = null; largeSearchMasks.fields = new Map(); largeSearchMasks.writing = null;
    largeSearchMasks.grams = null; largeSearchMasks.first = null; largeSearchMasks.persisted = false; largeSearchMasks.bytes = 0; largeSearchMasks.promise = null;
  }
  function largeLetterBit(code) {
    // 22 Hebrew letters (final letters normalized), then ten digits.
    if (code >= 0x5d0 && code <= 0x5ea) {
      const n = code - 0x5d0;
      return 1 << (n - (n >= 11) - (n >= 14) - (n >= 16) - (n >= 20) - (n >= 22));
    }
    if (code >= 48 && code <= 57) return 1 << (22 + code - 48);
    return 0;
  }
  // Hash factors and supported letters are invariant. Precompute once, instead
  // of multiplying each character twice or three times in every document.
  const LARGE_CODE_LIMIT = 0x5eb;
  const largeCodeBits = new Uint32Array(LARGE_CODE_LIMIT);
  const largeCodeHashA = new Int32Array(LARGE_CODE_LIMIT);
  const largeCodeHashB = new Int32Array(LARGE_CODE_LIMIT);
  const largeCodeHashC = new Int32Array(LARGE_CODE_LIMIT);
  for (let code = 0; code < LARGE_CODE_LIMIT; code++) {
    largeCodeBits[code] = largeLetterBit(code) >>> 0;
    if (!largeCodeBits[code] && !(code >= 97 && code <= 122)) continue;
    largeCodeHashA[code] = Math.imul(code, 0x9e3779b1);
    largeCodeHashB[code] = Math.imul(code, 0x85ebca6b);
    largeCodeHashC[code] = Math.imul(code, 0xc2b2ae35);
  }
  function largeCharacterMask(value) {
    let mask = 0;
    for (let i = 0; i < value.length; i++) mask |= largeCodeBits[value.charCodeAt(i)] || 0;
    return mask >>> 0;
  }
  const LARGE_GRAM_WORDS = 6; // 128-bit bigrams + 64-bit independent trigrams.
  function largeGramSignatureAndMask(value, out) {
    out.fill(0);
    let prev = 0, prev2 = 0, mask = 0;
    const bits = largeCodeBits, a = largeCodeHashA, b = largeCodeHashB, c = largeCodeHashC;
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      const letter = bits[code] || 0;
      mask |= letter;
      const supported = letter || (code >= 97 && code <= 122);
      if (supported && prev) {
        const hash = a[prev] ^ b[code];
        const bit = (hash ^ (hash >>> 16)) & 127;
        out[bit >>> 5] |= 1 << (bit & 31);
        if (prev2) {
          const hash = b[prev2] ^ c[prev] ^ a[code];
          const bit = (hash ^ (hash >>> 16)) & 63;
          out[4 + (bit >>> 5)] |= 1 << (bit & 31);
        }
      }
      prev2 = prev; prev = supported ? code : 0;
    }
    return mask >>> 0;
  }
  function largeGramSignature(value, out) {
    largeGramSignatureAndMask(value, out);
    return out;
  }
  const LARGE_SEARCH_RECORD_KEY = 'searchCompactSignatures';
  // Stored signatures are positional: all snapshot revisions (including order)
  // and the format version must match. Check typed payloads before publishing.
  function largeColumnParts(value) {
    return value instanceof Uint32Array ? [value] : [value.codes, ...value.values];
  }
  function largeColumnBytes(value) {
    return value instanceof Uint32Array ? value.byteLength :
      value.codes.byteLength + value.values.reduce((total, text) => total + 40 + text.length * 2, 0);
  }
  // Both search components share a physical record, but their payloads are
  // disjoint: global letter/gram signatures and first-letter lookup vs columns.
  function compactPayloadBreakdown(fields, first, grams) {
    const encoder = new TextEncoder();
    let searchBytes = (first?.byteLength || 0) + (grams?.byteLength || 0), fieldBytes = 0;
    for (const [field, column] of fields) {
      let bytes = 0;
      if (column instanceof Uint32Array) bytes = column.byteLength;
      else {
        bytes = column.codes.byteLength;
        for (const value of column.values) bytes += encoder.encode(value).byteLength;
      }
      if (field === '*') searchBytes += bytes;
      else fieldBytes += bytes;
    }
    return { searchBytes, fieldBytes, bytes: searchBytes + fieldBytes };
  }
  function saveCompactIndexSizes(sizes) {
    saveIndexSize('search-compact', sizes.searchBytes, true);
    saveIndexSize('fieldSearch-compact', sizes.fieldBytes, true);
  }
  function validLargeColumn(value, count) {
    if (value instanceof Uint32Array) return value.length === count;
    return Boolean(value && (value.codes instanceof Uint8Array || value.codes instanceof Uint16Array) &&
      value.codes.length === count && Array.isArray(value.values) && value.values.length > 0 &&
      value.values.length <= (value.codes instanceof Uint8Array ? 256 : 65536) &&
      value.values.every(text => typeof text === 'string'));
  }
  async function largeSignatureChecksum(arrays, task) {
    let sum = 2166136261, work = 0;
    for (const array of arrays) {
      sum = Math.imul(sum ^ array.length, 16777619);
      for (let start = 0; start < array.length; start += 65536) {
        const end = Math.min(start + 65536, array.length);
        if (typeof array === 'string') for (let i = start; i < end; i++) sum = Math.imul(sum ^ array.charCodeAt(i), 16777619);
        else for (let i = start; i < end; i++) sum = Math.imul(sum ^ array[i], 16777619);
        work += end - start;
        if (work >= 65536) { await catalogTaskCheckpoint(task, false); work = 0; }
      }
    }
    return sum >>> 0;
  }
  // Repeated catalogue fields are exact string dictionaries. A high-cardinality
  // column automatically switches to a fixed-width signature when that is
  // smaller; no catalogue size or arbitrary number of books is excluded.
  function createLargeColumn(count) {
    return { codes: new Uint16Array(count), values: [], ids: new Map(), bytes: 0, masks: null };
  }
  function appendLargeColumn(column, value, i, count, task) {
    if (column.masks) { column.masks[i] = largeCharacterMask(value); return; }
    let id = column.ids.get(value);
    if (id === undefined) {
      const cost = 48 + value.length * 2;
      if (column.values.length >= 65536 || column.bytes + cost > count * 2) {
        // Backfill exactly once, then release the temporary dictionary.
        return (async () => {
          const masks = new Uint32Array(count), lookup = Uint32Array.from(column.values, largeCharacterMask);
          for (let start = 0; start < i; start += 8192) {
            const end = Math.min(start + 8192, i);
            for (let j = start; j < end; j++) masks[j] = lookup[column.codes[j]];
            await catalogTaskCheckpoint(task, false);
          }
          masks[i] = largeCharacterMask(value);
          column.masks = masks; column.codes = null; column.values = null; column.ids = null; column.bytes = 0;
        })();
      }
      id = column.values.length; column.values.push(value); column.ids.set(value, id); column.bytes += cost;
    }
    column.codes[i] = id;
  }
  async function finishLargeColumn(column, task) {
    if (column.masks) return column.masks;
    let codes = column.codes;
    if (column.values.length <= 256) {
      codes = new Uint8Array(codes.length);
      for (let start = 0; start < codes.length; start += 8192) {
        const end = Math.min(start + 8192, codes.length);
        codes.set(column.codes.subarray(start, end), start);
        await catalogTaskCheckpoint(task, false);
      }
    }
    return { codes, values: column.values };
  }
  async function readLargeSignatureRecord(books, selected, hasGrams, task) {
    if (!window.indexedDB || !hostCatalogSnapshotCommitted()) return null;
    let db;
    try {
      db = await task.wait(openCatalogCache());
      const record = await task.wait(new Promise((resolve, reject) => {
        const request = db.transaction('catalogs', 'readonly').objectStore('catalogs').get(LARGE_SEARCH_RECORD_KEY);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }));
      if (!record || record.version !== 3 || record.bookCount !== books.length || !recordMatchesCatalogSnapshot(record, books) ||
          !Array.isArray(record.fields) || record.fields.length !== selected.length ||
          !(record.first instanceof Uint8Array) || record.first.length !== books.length ||
          (hasGrams ? !(record.grams instanceof Uint32Array) || record.grams.length !== books.length * LARGE_GRAM_WORDS : record.grams !== null)) return null;
      if (!record.fields.every((pair, i) => Array.isArray(pair) && pair[0] === selected[i] &&
          validLargeColumn(pair[1], books.length)) || !(record.fields[0][1] instanceof Uint32Array)) return null;
      const arrays = [...record.fields.flatMap(pair => largeColumnParts(pair[1])), record.first, ...(record.grams ? [record.grams] : [])];
      const bytes = record.fields.reduce((total, pair) => total + largeColumnBytes(pair[1]), record.first.byteLength + (record.grams?.byteLength || 0));
      task.accountMemory?.(bytes + 4096);
      if (await largeSignatureChecksum(arrays, task) !== record.checksum) return null;
      for (const [, column] of record.fields) {
        if (column instanceof Uint32Array) continue;
        for (let start = 0; start < column.codes.length; start += 65536) {
          const end = Math.min(start + 65536, column.codes.length);
          for (let i = start; i < end; i++) if (column.codes[i] >= column.values.length) return null;
          await catalogTaskCheckpoint(task, false);
        }
      }
      return { map: new Map(record.fields), grams: record.grams, first: record.first, bytes };
    } catch (error) { if (error?.name === 'AbortError') throw error; return null; }
    finally { try { db?.close(); } catch (_) {} }
  }
  async function writeLargeSignatureRecord(books, map, grams, first, task) {
    if (!window.indexedDB || !hostCatalogSnapshotCommitted()) return false;
    const fields = [...map], arrays = [...fields.flatMap(pair => largeColumnParts(pair[1])), first, ...(grams ? [grams] : [])];
    const record = { key: LARGE_SEARCH_RECORD_KEY, version: 3, ...indexSnapshotMetadata(books),
      bookCount: books.length, fields, grams, first, checksum: await largeSignatureChecksum(arrays, task) };
    let db;
    try {
      db = await task.wait(openCatalogCache());
      if (largeSearchMasks.fields !== map || books !== combinedBooks() || !hostCatalogSnapshotCommitted() ||
          !state.refreshSettings.indexesEnabled || state.refreshSettings.indexes?.search === false ||
          !recordMatchesCatalogSnapshot(record, books)) return false;
      await task.wait(new Promise((resolve, reject) => {
        const tx = db.transaction('catalogs', 'readwrite'); tx.objectStore('catalogs').put(record);
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
      }));
      return true;
    } catch (error) { if (error?.name === 'AbortError') throw error; return false; }
    finally { try { db?.close(); } catch (_) {} }
  }
  let largeSearchAttempted = new WeakSet();
  async function ensureLargeSearchMasks(books, minimumBooks = LARGE_SEARCH_THRESHOLD, force = false) {
    if (books.length < minimumBooks || !state.refreshSettings.indexesEnabled ||
        state.refreshSettings.indexes?.search === false) return null;
    if (!force && largeSearchMasks.source === books && largeSearchMasks.fields.size) return largeSearchMasks;
    if (largeSearchMasks.source === books && largeSearchMasks.promise) return largeSearchMasks.promise;
    if (!force && largeSearchAttempted.has(books)) return null;
    clearLargeSearchMasks(); largeSearchMasks.source = books;
    const selected = ['*', ...FIELD_INDEX_FIELDS];
    const hasGrams = true;
    const snapshot = indexSnapshotMetadata(books);
    const owner = largeSearchMasks.fields;
    const buildingCurrent = () => largeSearchMasks.source === books && books === combinedBooks() &&
      recordMatchesCatalogSnapshot(snapshot, books) && state.refreshSettings.indexesEnabled && state.refreshSettings.indexes?.search !== false;
    const key = catalogSnapshotTaskKey('build:large-search-masks', books);
    const promise = runCatalogHeavyTask(key, async task => {
      const started = searchDiagNow();
      const saved = force ? null : await readLargeSignatureRecord(books, selected, hasGrams, task);
      const map = saved?.map || new Map([['*', new Uint32Array(books.length)]]);
      const grams = saved ? saved.grams : new Uint32Array(books.length * LARGE_GRAM_WORDS);
      const first = saved?.first || new Uint8Array(books.length);
      const columns = saved ? [] : selected.slice(1).map(field => [field, createLargeColumn(books.length)]);
      let bytes = saved?.bytes || books.length * (4 + 2 * columns.length + 4 * LARGE_GRAM_WORDS + 1);
      task.accountMemory?.(bytes + 4096);
      const localGram = new Uint32Array(LARGE_GRAM_WORDS);
      let deadline = searchDiagNow() + 8;
      if (!saved) for (let i = 0; i < books.length; i++) {
        const book = books[i], haystack = bookSearchHaystack(book);
        map.get('*')[i] = grams ? largeGramSignatureAndMask(haystack, localGram) : largeCharacterMask(haystack);
        if (grams) grams.set(localGram, i * LARGE_GRAM_WORDS);
        for (let j = 0; j < columns.length; j++) {
          const [field, column] = columns[j], value = advancedFieldValue(book, field);
          if (column.masks) column.masks[i] = largeCharacterMask(value);
          else {
            // Hot repeated-field path is synchronous, and only dictionary
            // expansion can need a checkpoint.
            const id = column.ids.get(value);
            if (id !== undefined) column.codes[i] = id;
            else {
              const conversion = appendLargeColumn(column, value, i, books.length, task);
              if (conversion) await conversion;
            }
          }
          if (field === 'title' && value) { const bit = largeLetterBit(value.charCodeAt(0)); if (bit) first[i] = 32 - Math.clz32(bit); }
        }
        if ((i & 255) === 255 && searchDiagNow() >= deadline) {
          task.accountMemory?.(books.length * (5 + 4 * LARGE_GRAM_WORDS) + columns.reduce((total, pair) => total +
            (pair[1].masks?.byteLength || pair[1].codes.byteLength + pair[1].bytes * 2), 0));
          await catalogTaskCheckpoint(task, false); deadline = searchDiagNow() + 8;
        }
      }
      if (!saved) {
        for (const [field, column] of columns) map.set(field, await finishLargeColumn(column, task));
        bytes = first.byteLength + grams.byteLength;
        for (const column of map.values()) bytes += largeColumnBytes(column);
      }
      if (!buildingCurrent() || largeSearchMasks.fields !== owner) return null;
      largeSearchAttempted.add(books);
      Object.assign(largeSearchMasks, { fields: map, grams, first, bytes: bytes + 4096,
        persisted: Boolean(saved), writing: saved ? null : map });
      diagLog('large_search_masks_ready', { catalogueBooks: books.length, bytes, fields: selected, grams: hasGrams,
        restored: Boolean(saved), elapsedMs: +(searchDiagNow() - started).toFixed(3) });
      // Readers can use this immutable snapshot during checksum and IndexedDB
      // I/O. The build job owns its memory charge until that write settles.
      try {
        const persisted = Boolean(saved) || await writeLargeSignatureRecord(books, map, grams, first, task);
        if (largeSearchMasks.fields !== map) return null;
        if (!buildingCurrent()) { clearLargeSearchMasks(); return null; }
        largeSearchMasks.persisted = persisted;
        if (persisted) saveCompactIndexSizes(compactPayloadBreakdown(map, first, grams));
        return largeSearchMasks;
      } finally {
        if (largeSearchMasks.writing === map) largeSearchMasks.writing = null;
      }
    }, { optional: !force, priority: force ? 0 : 100, isCurrent: buildingCurrent });
    largeSearchMasks.promise = promise;
    try {
      const result = await promise;
      if (result && !searchInProgress) await prepareLargeNumericView(books);
      return result;
    }
    catch (error) { if (error?.name === 'AbortError') return null; throw error; }
    finally { if (largeSearchMasks.promise === promise) largeSearchMasks.promise = null; }
  }
  async function prepareLargeNumericView(books) {
    const viewKey = unfilteredViewKey(), rows = unfilteredViewCache.source === books && unfilteredViewCache.key === viewKey ? unfilteredViewCache.books : null;
    if (!rows || numericQueryViewCache?.source === books && numericQueryViewCache.rows === rows || searchInProgress) return;
    const current = () => books === combinedBooks() && unfilteredViewCache.books === rows && unfilteredViewKey() === viewKey;
    try {
      await runCatalogHeavyTask(catalogSnapshotTaskKey('prepare:large-query-view', books), task =>
        BookCatalogQuery.run(numericQueryViewLookup(books, viewKey, rows), { pause: () => catalogTaskCheckpoint(task, false), isCurrent: current }),
        { optional: true, priority: 100, memoryPins: ['view:base','index:large-search'], isCurrent: current });
    } catch (error) { if (error?.name !== 'AbortError') throw error; }
  }
  function* largeMaskCandidates(books, query, scratch, seed = null) {
    if (largeSearchMasks.source !== books || !largeSearchMasks.fields.size) return null;
    catalogMemoryBudget.touch('index:large-search');
    if (query.clauses.some(clause => clause.alternatives)) {
      const ordinary = query.clauses.filter(clause => !clause.alternatives);
      const base = ordinary.length ? yield* largeMaskCandidates(books, { clauses: ordinary }, scratch, seed) : null;
      let positions = base?.positions ?? seed, used = Boolean(base);
      const proved = base?.proved || new Set();
      for (const clause of query.clauses) {
        if (!clause.alternatives || positions?.length === 0) continue;
        const lists = [];
        let exact = true;
        for (const member of clause.alternatives) {
          const hit = yield* largeMaskCandidates(books, { clauses: [member] }, scratch, positions);
          if (!hit) break;
          lists.push(hit.positions);
          if (!hit.proved.has(member)) exact = false;
        }
        const joined = yield* unionFieldBranches(lists, clause.alternatives.length, books.length, scratch);
        if (joined !== null) {
          if (positions !== seed) scratch.release(positions);
          positions = joined; used = true;
          if (exact) proved.add(clause);
        }
      }
      return used ? { positions, proved, seeded: Boolean(seed) } : null;
    }
    const conditions = [], proved = new Set(), byColumn = new Map();
    const addMask = (column, mask) => {
      const prior = byColumn.get(column);
      if (prior) prior[1] = (prior[1] | mask) >>> 0;
      else { const condition = [column, mask]; byColumn.set(column, condition); conditions.push(condition); }
    };
    const grams = new Uint32Array(LARGE_GRAM_WORDS), tmp = new Uint32Array(LARGE_GRAM_WORDS);
    let hasGrams = false;
    for (const clause of query.clauses) {
      if (clause.kind === 'missing' && state.refreshSettings.indexes?.fieldSearch !== false) {
        const column = largeSearchMasks.fields.get(clause.field);
        if (column && !(column instanceof Uint32Array)) {
          const accepted = new Uint8Array(column.values.length);
          const empty = column.values.indexOf('');
          proved.add(clause);
          if (empty < 0) return { positions: EMPTY_SEARCH_POSITIONS, proved };
          accepted[empty] = 1; conditions.push([column.codes, accepted]);
        }
        continue;
      }
      if (clause.kind !== 'text' && clause.kind !== 'field') continue;
      const yearQuery = clause.field === 'printingYear' && /^\d{3,4}\s*[-–—]\s*\d{3,4}$/.test(clause.rawValue || '') ? { clauses: [clause] } : null;
      if (clause.kind === 'field' && state.refreshSettings.indexes?.fieldSearch === false) continue;
      const field = clause.kind === 'text' ? '*' : clause.field;
      const values = largeSearchMasks.fields.get(field);
      if (!values || (yearQuery && values instanceof Uint32Array)) continue;
      const mask = largeCharacterMask(clause.value);
      if (!(values instanceof Uint32Array)) {
        const accepted = new Uint8Array(values.values.length);
        let hits = 0;
        for (let i = 0; i < accepted.length; i++) {
          if (yearQuery ? matchesAdvancedQuery({ printingYear: values.values[i] }, yearQuery)
              : values.values[i].includes(clause.value)) { accepted[i] = 1; hits++; }
          if ((i & 2047) === 2047) yield;
        }
        proved.add(clause);
        if (!hits) return { positions: EMPTY_SEARCH_POSITIONS, proved };
        conditions.push([values.codes, accepted]);
      } else {
        if (mask) addMask(values, mask);
        if (clause.value.length === 1 && mask) proved.add(clause);
      }
      if (field === '*' && largeSearchMasks.grams) {
        largeGramSignature(clause.value, tmp);
        for (let j = 0; j < LARGE_GRAM_WORDS; j++) { grams[j] |= tmp[j]; if (tmp[j]) hasGrams = true; }
      }
    }
    if (!conditions.length && !hasGrams) return null;
    const out = scratch.take(seed?.length ?? books.length), data = largeSearchMasks.grams;
    let count = 0;
    const gramOffsets = [];
    for (let j = 0; j < LARGE_GRAM_WORDS; j++) if (grams[j]) gramOffsets.push(j);
    // Two-character Hebrew/digit searches need exactly one fingerprint word.
    // The old generic loop inspected all six words for every candidate and
    // repeatedly dispatched the same mask type. Specialize the dominant case.
    if (conditions.length === 1 && typeof conditions[0][1] === 'number' && gramOffsets.length === 1) {
      const [values, mask] = conditions[0], offset = gramOffsets[0], gram = grams[offset] >>> 0;
      const length = seed?.length ?? books.length;
      for (let start = 0; start < length; start += 8192) {
        const end = Math.min(start + 8192, length);
        if (seed) {
          for (let k = start; k < end; k++) {
            const i = seed[k];
            if (((values[i] & mask) >>> 0) === mask && ((data[i * LARGE_GRAM_WORDS + offset] & gram) >>> 0) === gram) out[count++] = i;
          }
        } else for (let i = start; i < end; i++) {
          if (((values[i] & mask) >>> 0) === mask && ((data[i * LARGE_GRAM_WORDS + offset] & gram) >>> 0) === gram) out[count++] = i;
        }
        if (end < length) yield;
      }
      return { positions: out.subarray(0, count), proved, seeded: Boolean(seed) };
    }
    if (seed) {
      // Test only exact previous matches, already ordered by physical position.
      // Avoid scanning the entire catalogue and allocating/intersecting another posting.
      for (let start = 0; start < seed.length; start += 8192) {
        const end = Math.min(start + 8192, seed.length);
        if (conditions.length === 1 && !hasGrams) {
          const [values, mask] = conditions[0];
          if (typeof mask === 'number') {
            for (let k = start; k < end; k++) { const i = seed[k]; if (((values[i] & mask) >>> 0) === mask) out[count++] = i; }
          } else for (let k = start; k < end; k++) { const i = seed[k]; if (mask[values[i]]) out[count++] = i; }
        } else nextSeed: for (let k = start; k < end; k++) {
          const i = seed[k];
          for (let j = 0; j < conditions.length; j++) {
            const condition = conditions[j], mask = condition[1], value = condition[0][i];
            if (typeof mask === 'number' ? ((value & mask) >>> 0) !== mask : !mask[value]) continue nextSeed;
          }
          if (hasGrams) {
            const p = i * LARGE_GRAM_WORDS;
            for (let j = 0; j < LARGE_GRAM_WORDS; j++) if (((data[p+j] & grams[j]) >>> 0) !== grams[j]) continue nextSeed;
          }
          out[count++] = i;
        }
        if (end < seed.length) yield;
      }
      return { positions: out.subarray(0, count), proved, seeded: true };
    }
    for (let start = 0; start < books.length; start += 8192) {
      const end = Math.min(start + 8192, books.length);
      if (conditions.length === 1 && !hasGrams) {
        const [values, mask] = conditions[0];
        if (typeof mask === 'number') {
          for (let i = start; i < end; i++) if (((values[i] & mask) >>> 0) === mask) out[count++] = i;
        } else for (let i = start; i < end; i++) if (mask[values[i]]) out[count++] = i;
      } else next: for (let i = start; i < end; i++) {
        for (let j = 0; j < conditions.length; j++) {
          const condition = conditions[j];
          const value = condition[0][i], mask = condition[1];
          if (typeof mask === 'number' ? ((value & mask) >>> 0) !== mask : !mask[value]) continue next;
        }
        if (hasGrams) {
          const p = i * LARGE_GRAM_WORDS;
          for (let j = 0; j < LARGE_GRAM_WORDS; j++) if (((data[p + j] & grams[j]) >>> 0) !== grams[j]) continue next;
        }
        out[count++] = i;
      }
      if (end < books.length) yield;
    }
    return { positions: out.subarray(0, count), proved };
  }

  function* largeDictionaryTextProof(books, words) {
    if (!words?.length || largeSearchMasks.source !== books ||
        !words.every(word => /^[a-z0-9\u05d0-\u05ea]+$/.test(word))) return null;
    const plans = [];
    for (const word of words) {
      const lists = [];
      let always = false;
      for (const [field, column] of largeSearchMasks.fields) {
        if (field === '*' || column instanceof Uint32Array) continue;
        const accepted = new Uint8Array(column.values.length);
        let count = 0;
        for (let i = 0; i < accepted.length; i++) {
          if (column.values[i].includes(word)) { accepted[i] = 1; count++; }
          if ((i & 2047) === 2047) yield;
        }
        if (count === accepted.length) { always = true; break; }
        if (count) lists.push([column.codes, accepted]);
      }
      if (always) continue;
      if (!lists.length) return null;
      plans.push(lists);
    }
    // A positive match inside a normalized field is also a positive match in
    // the global haystack. Unproven matches still use the exact text matcher.
    return position => {
      for (const lists of plans) {
        let match = false;
        for (let i = 0; i < lists.length; i++) if (lists[i][1][lists[i][0][position]]) { match = true; break; }
        if (!match) return false;
      }
      return true;
    };
  }

  function* largeExactWordVerifier(books, word) {
    if (largeSearchMasks.source !== books || !/^[\u05d0-\u05ea0-9]{2,}$/.test(word)) return null;
    const mask = largeCharacterMask(word);
    const dictionaries = [], masked = [];
    for (const field of FIELD_INDEX_FIELDS) {
      const column = largeSearchMasks.fields.get(field);
      if (!column) return null;
      if (column instanceof Uint32Array) {
        const verify = createSingleFieldWordVerifier({ field, value: word, rawValue: word });
        if (!verify) return null;
        masked.push({ column, verify });
      } else {
        const accepted = new Uint8Array(column.values.length);
        let hits = 0;
        for (let i = 0; i < accepted.length; i++) {
          if (column.values[i].includes(word)) { accepted[i] = 1; hits++; }
          if ((i & 2047) === 2047) yield;
        }
        if (hits === accepted.length) return () => true;
        if (hits) dictionaries.push({ codes: column.codes, accepted });
      }
    }
    // Normalized global text separates fields by spaces. A single Hebrew/digit
    // word cannot span that separator. For non-string falsy metadata the
    // global verifier has different coercion rules, so preserve its path.
    return (book, position) => {
      for (let i = 0; i < dictionaries.length; i++) {
        const { codes, accepted } = dictionaries[i];
        if (accepted[codes[position]]) return true;
      }
      for (let i = 0; i < masked.length; i++) {
        const { column, verify } = masked[i];
        if (((column[position] & mask) >>> 0) === mask && verify(book)) return true;
      }
      return false;
    };
  }

  function liveSearchDelay() {
    const books = combinedBooks(), key = unfilteredViewKey();
    const draft = el.query?.value?.trim();
    if (draft) {
      const parsed = parseAdvancedQuery(draft);
      if (!parsed.clauses.length && unfilteredViewCache.source === books && unfilteredViewCache.key === key && unfilteredViewCache.books) return 0;
      const signature = physicalQuerySignature(parsed);
      const record = exactSearchResultCache?.signature === signature ? exactSearchResultCache : recentExactResults.get(signature);
      if (record?.source === books && record.viewKey === key) return 0;
    }
    const ready = state.refreshSettings.indexesEnabled && state.refreshSettings.indexes?.search !== false &&
      largeSearchMasks.source === books && largeSearchMasks.fields.size &&
      numericQueryViewCache?.source === books && numericQueryViewCache.viewKey === key;
    const previousSearchReady = committedCatalogueView?.source === books && committedCatalogueView.key === key && committedCatalogueView.query;
    return ready || previousSearchReady ? 4 : 45;
  }

  function filteredEditionRow(row, selected, labels) {
    const first = selected[0];
    // Usually the physical edition already supplies every display field.
    // Avoid copying and overwriting an entire record a second time. Preserve
    // synthetic group titles, mixed schemas and any other group-only fields.
    for (const key in row) {
      if (key !== '_editionGroup' && key !== '_repositoryLabels' && !Object.hasOwn(first, key)) {
        return { ...row, ...first, _editionGroup: selected, _repositoryLabels: labels };
      }
    }
    return { ...first, _editionGroup: selected, _repositoryLabels: labels };
  }

  function* directCompactSearchRows(books, query, viewKey, useIndexes) {
    // The warm prepared view already supplies the final sorted row order.
    // Exact single-clause signatures need neither physical postings, a copied
    // history entry, a row bitmap, nor a second pass over the results.
    if (!useIndexes || !state.refreshSettings.indexesEnabled || state.refreshSettings.indexes?.search === false ||
        largeSearchMasks.source !== books || query.clauses.length !== 1) return null;
    const base = unfilteredViewCache.source === books && unfilteredViewCache.key === viewKey ? unfilteredViewCache.books : null;
    const lookup = numericQueryViewCache;
    if (!base || lookup?.source !== books || lookup.rows !== base || lookup.viewKey !== viewKey) return null;
    const singletons = state.refreshSettings.showEditions === false && lookup.members.length === base.length;
    const clause = query.clauses[0];
    if (clause.kind !== 'text' && clause.kind !== 'field') return null;
    if (clause.alternatives) {
      // Keep the direct sorted-view path when the other physical column is empty.
      const usable = clause.alternatives.filter(member => {
        const values = largeSearchMasks.fields.get(member.field)?.values;
        return !(Array.isArray(values) && values.length === 1 && values[0] === '');
      });
      return usable.length === 1 ? yield* directCompactSearchRows(books, { clauses: usable }, viewKey, useIndexes) : null;
    }
    const strict = clause.kind === 'field' && ['repository', 'type'].includes(clause.field);
    if (clause.kind === 'field' && state.refreshSettings.indexes?.fieldSearch === false) return null;
    const yearRange = clause.field === 'printingYear' && /^\d{3,4}\s*[-–—]\s*\d{3,4}$/.test(clause.rawValue || '');
    const column = largeSearchMasks.fields.get(clause.kind === 'text' ? '*' : clause.field);
    if (!column || (yearRange && column instanceof Uint32Array)) return null;
    const mask = clause.value.length === 1 ? largeCharacterMask(clause.value) : 0;
    let codes, accepted, all = false;
    if (column instanceof Uint32Array) {
      if (!mask) return null;
    } else {
      codes = column.codes; accepted = new Uint8Array(column.values.length);
      let count = 0;
      for (let i = 0; i < accepted.length; i++) {
        if (yearRange ? matchesAdvancedQuery({ printingYear: column.values[i] }, query)
            : column.values[i].includes(clause.value)) { accepted[i] = 1; count++; }
        if ((i & 2047) === 2047) yield;
      }
      if (!count) { return { rows: [], grouped: true, prioritized: true, candidateCount: 0, matchCount: 0, membership: 'direct-compact' }; }
      all = count === accepted.length;
    }
    catalogMemoryBudget.touch('index:large-search');
    const first = clause.kind === 'text' ? largeSearchMasks.first : null;
    if (clause.kind === 'text' && !first) return null;
    const leading = first ? [] : null, prefixCode = 32 - Math.clz32(mask), rows = [];
    const members = lookup.members, offsets = lookup.offsets;
    // Most rows are physical singletons even in grouped mode. Reuse their
    // stored first-letter code; only synthetic group titles require normalization.
    // A one-byte, snapshot-owned memo avoids renormalizing group titles on every query.
    let groupFirst = lookup.groupFirst;
    if (first && !singletons && !groupFirst) {
      groupFirst = lookup.groupFirst = new Uint8Array(base.length);
      groupFirst.fill(255);
      lookup.estimateMemoryBytes += groupFirst.byteLength;
    }
    if (all && !first) {
      querySharedRowsMemory.set(base, { token: catalogViewMemoryToken(base), bytes: 256 });
      return { rows: base, grouped: true, prioritized: true, candidateCount: lookup.members.length, matchCount: lookup.members.length, membership: 'direct-compact' };
    }
    let physicalMatches = 0, work = 0, newRowBytes = 0;
    if (!singletons) {
      for (let i = 0; i < base.length; i++) {
        const start = offsets[i], end = offsets[i + 1];
        // No group membership loop, duplicate checks, or title calls for the
        // ordinary single-book row (the common case in a grouped catalogue).
        if (end === start + 1 && base[i] === books[members[start]]) {
          const p = members[start];
          if (codes ? accepted[codes[p]] : ((column[p] & mask) >>> 0) === mask) {
            physicalMatches++;
            (first && first[p] === prefixCode ? leading : rows).push(base[i]);
          }
          if ((++work & 8191) === 0) yield;
          continue;
        }
        let matched = 0;
        for (let j = start; j < end; j++) {
          const p = members[j];
          if (codes ? accepted[codes[p]] : ((column[p] & mask) >>> 0) === mask) { matched++; physicalMatches++; }
          if ((++work & 8191) === 0) yield;
        }
        if (matched) {
          if (strict && matched !== end - start) {
            const selected = [], labels = new Set();
            for (let j = start; j < end; j++) {
              const p = members[j];
              if (codes ? accepted[codes[p]] : ((column[p] & mask) >>> 0) === mask) {
                const book = books[p]; selected.push(book);
                const label = repositoryKey(book); if (label) labels.add(label);
              }
              if ((++work & 1023) === 0) yield;
            }
            rows.push(filteredEditionRow(base[i], selected, [...labels]));
            newRowBytes += 768 + selected.length * 8 + labels.size * 8;
            continue;
          }
          if (first && groupFirst[i] === 255) {
            const bit = largeLetterBit(normalizeText(bookDisplayTitle(base[i])).charCodeAt(0));
            groupFirst[i] = bit ? 32 - Math.clz32(bit) : 0;
          }
          const starts = first && groupFirst[i] === prefixCode;
          (starts ? leading : rows).push(base[i]);
        }
      }
    } else for (let start = 0; start < base.length; start += 8192) {
      const end = Math.min(start + 8192, base.length);
      if (codes) {
        for (let i = start; i < end; i++) if (accepted[codes[members[i]]]) rows.push(base[i]);
      } else if (first) {
        for (let i = start; i < end; i++) {
          const p = members[i];
          if (((column[p] & mask) >>> 0) === mask) (first[p] === prefixCode ? leading : rows).push(base[i]);
        }
      } else for (let i = start; i < end; i++) if (((column[members[i]] & mask) >>> 0) === mask) rows.push(base[i]);
      if (end < base.length) yield;
    }
    const result = leading?.length ? (rows.length ? leading.concat(rows) : leading) : rows;
    const finalRows = !newRowBytes && !leading?.length && result.length === base.length ? base : result;
    querySharedRowsMemory.set(finalRows, { token: catalogViewMemoryToken(base), bytes: 256 + (finalRows === base ? 0 : finalRows.length * 8 + newRowBytes) });
    return { rows: finalRows, grouped: true, prioritized: true, candidateCount: singletons ? finalRows.length : physicalMatches, matchCount: singletons ? finalRows.length : physicalMatches, membership: 'direct-compact' };
  }

  function* negativeSignatureVerifier(books, candidateCount, candidates, signatures, clause) {
    const mask = largeGramSignature(clause.value, new Uint32Array(LARGE_GRAM_WORDS));
    const offsets = [];
    for (let i = 0; i < mask.length; i++) if (mask[i]) offsets.push(i);
    if (!offsets.length) return null;
    const absent = position => {
      const start = position * LARGE_GRAM_WORDS;
      for (const offset of offsets) if ((~signatures[start + offset] & mask[offset]) !== 0) return true;
      return false;
    };
    // String dictionaries and per-field masks already support exact word
    // verification. Negate that same result instead of rebuilding documents.
    const verify = yield* largeExactWordVerifier(books, clause.value);
    const exact = { clauses: [clause] };
    if (verify) return (book, position) => absent(position) ||
      (book.author === 0 || book.additionalAuthors === 0 || book.repository === 0 || book.type === 0
        ? matchesAdvancedQuery(book, exact) : !verify(book, position));
    // Skip this extra per-book work when common terms fill every required bit.
    let hits = 0;
    for (let i = 0; i < 32; i++) {
      const p = Math.floor(i * candidateCount / 32);
      if (absent(candidates ? candidates[p] : p)) hits++;
    }
    if (hits < 4) {
      // Common words can instead be proven present in a normalized field.
      // A missing dictionary hit says nothing about the other fields.
      const present = yield* largeDictionaryTextProof(books, [clause.value]);
      return present ? (book, position) => !present(position) && matchesAdvancedQuery(book, exact) : null;
    }
    return (book, position) => absent(position) || matchesAdvancedQuery(book, exact);
  }

  function* collectNumericSearchRows(books, query, viewKey, scratch, useIndexes) {
    const selectedTypes = getSelectedBookTypesSet(), hiddenRepositories = ensureHiddenRepositoriesSet();
    const eligible = book => (!hiddenRepositories.size || repositoryIsVisible(book, hiddenRepositories)) && (!selectedTypes.size || selectedTypes.has(book.type));
    const strictGroups = query.clauses.some(clause => clause.kind === 'field' && ['repository', 'type'].includes(clause.field));
    // A global word already contained in a required repository/type value is
    // logically guaranteed: those same normalized fields are in the haystack.
    // Keep strict edition filtering but avoid a second catalogue scan.
    const strictClauses = query.clauses.filter(clause => clause.kind === 'field' && ['repository', 'type'].includes(clause.field));
    const reduced = strictClauses.length ? query.clauses.filter(clause => clause.kind !== 'text' ||
      !searchClauseWords(clause).every(word => /^[a-z0-9\u05d0-\u05ea]+$/.test(word) &&
        strictClauses.some(field => field.value.includes(word)))) : query.clauses;
    const numericStarted = searchDiagNow();
    const direct = yield* directCompactSearchRows(books, reduced.length === query.clauses.length ? query : { clauses: reduced }, viewKey, useIndexes);
    if (direct) { direct.phaseMs = { direct: searchDiagNow() - numericStarted }; return direct; }
    const history = choosePhysicalMatchHistory(books, query, viewKey);
    // A previous result is an exact, snapshot-bound constraint. Don't rebuild
    // postings for clauses already proved by it; intersect only new constraints.
    const narrowed = Boolean(!history.exact && history.record);
    const pending = narrowed ? { clauses: query.clauses.filter(clause =>
      !history.record.clauses.some(previous => clauseImplies(previous, clause))) } : query;
    const compact = !history.exact && useIndexes && state.refreshSettings.indexesEnabled &&
      state.refreshSettings.indexes?.search !== false ? yield* largeMaskCandidates(books, pending, scratch, narrowed ? history.record.positions : null) : null;
    let candidates = history.exact ? history.record.positions : compact ? compact.positions : yield* numericSearchCandidatePositions(books, pending, scratch, useIndexes);
    const indexedCandidates = !history.exact && !compact && candidates !== null;
    if (narrowed && !compact?.seeded) {
      if (candidates) {
        const prior = candidates;
        candidates = yield* BookCatalogQuery.intersect([history.record.positions, prior], scratch);
        if (candidates !== prior) scratch.release(prior);
      } else candidates = history.record.positions;
    }
    // The numeric intersection includes every short text posting. For mixed
    // queries these are exact proof of the text clause too; only the residual
    // field/phrase/range clauses need document verification. History narrowing
    // without postings cannot prove current indexed clauses. When both are
    // available intersect them, preserving both proofs.
    const proofIndex = indexedCandidates && useIndexes &&
      state.refreshSettings.indexesEnabled && state.refreshSettings.indexes?.search !== false &&
      searchIndexCache.books === books && recordMatchesCatalogSnapshot(searchIndexCache.index, books) &&
      !indexNeedsTitleRepair(searchIndexCache.index) ? searchIndexCache.index : null;
    const residual = { clauses: query.clauses.filter(clause => {
      if (compact?.proved.has(clause)) return false;
      // History narrows the candidate set only. Always verify every current
      // query clause against each candidate: substring implication is not
      // sufficient proof that the old query entails the new one.
      if (indexedCandidates && useIndexes && state.refreshSettings.indexesEnabled &&
          state.refreshSettings.indexes?.fieldSearch !== false && clause.kind === 'field' &&
          !(clause.field === 'printingYear' && /^\d{3,4}\s*[-–—]\s*\d{3,4}$/.test(clause.rawValue || ''))) {
        const owner = fieldSearchIndexCaches.get(clause.field), normalized = normalizeText(clause.value);
        const width = Array.from(normalized).length;
        if (owner?.books === books && recordMatchesCatalogSnapshot(owner.index, books) &&
            !indexNeedsTitleRepair(owner.index, clause.field) && width > 0 && width <= 3 &&
            (width === 3 || owner.index.shortPostingsComplete || owner.index.shortQueries?.has(normalized))) return false;
      }
      if (!proofIndex || clause.kind !== 'text') return true;
      const words = searchClauseWords(clause);
      return !words.length || !words.every(word => Array.from(word).length <= 2 && proofIndex.shortAnyBooks.has(word));
    }) };
    const count = candidates?.length ?? books.length;
    const candidatesReady = searchDiagNow();
    // Broad single-word scans with a partial index often match a repeated
    // repository label. Do not allocate a full normalized document per book.
    // The bounded per-query metadata memo avoids normalizing a document
    // for every candidate, including when a common word is absent.
    const repoClauses = count >= 20000 ? residual.clauses.filter(clause => clause.kind === 'field' && clause.field === 'repository') : [];
    const negatives = new Map();
    if (useIndexes && state.refreshSettings.indexesEnabled && state.refreshSettings.indexes?.search !== false &&
        count >= 1024 && largeSearchMasks.source === books && largeSearchMasks.grams) {
      for (const clause of residual.clauses) if (clause.kind === 'not') {
        const verifier = yield* negativeSignatureVerifier(books, count, candidates, largeSearchMasks.grams, clause);
        if (verifier) negatives.set(clause, verifier);
      }
    }
    // A normalized single word cannot straddle the spaces between fields.
    // Use the same exact field checks as a positive scan if the compact
    // index is cold. Phrases and alternatives keep the full query semantics.
    if (count >= 20000 && residual.clauses.length === 1 && !negatives.size) {
      const clause = residual.clauses[0];
      const matcher = clause.kind === 'not' && !clause.alternatives && compileRawWordMatcher(clause.value);
      if (matcher) {
        const present = createBroadWordVerifier(matcher, clause.value);
        negatives.set(clause, book => !present(book));
      }
    }
    const checkNegatives = [...negatives.values()];
    const remaining = repoClauses.length || negatives.size
      ? { clauses: residual.clauses.filter(clause => !repoClauses.includes(clause) && !negatives.has(clause)) } : residual;
    const single = remaining.clauses.length === 1 ? remaining.clauses[0] : null;
    const remainingWords = single?.kind === 'text' ? searchClauseWords(single) : null;
    const fastVerify = count >= (compact ? 1000 : 20000);
    const remainingMatcher = fastVerify && remainingWords?.length === 1 ? compileRawWordMatcher(remainingWords[0]) : null;
    const verifyRest = !remaining.clauses.length ? () => true :
      remainingMatcher ? createBroadWordVerifier(remainingMatcher, remainingWords[0]) :
      (fastVerify && single?.kind === 'field' ? createSingleFieldWordVerifier(single) : null) ||
      (book => matchesAdvancedQuery(book, remaining));
    const verifyRepo = repoClauses.length ? createRepositoryVerifier(repoClauses) : null;
    let exactWord = null;
    if (compact && count >= 1000 && remainingWords?.length) {
      const verifiers = [];
      for (const word of [...new Set(remainingWords)]) {
        const verifier = yield* largeExactWordVerifier(books, word);
        if (!verifier) { verifiers.length = 0; break; }
        verifiers.push(verifier);
      }
      if (verifiers.length) exactWord = verifiers.length === 1 ? verifiers[0] :
        (book, position) => verifiers.every(verify => verify(book, position));
    }
    const dictionaryProof = !exactWord && compact && count >= 1000 && remainingWords?.length ? yield* largeDictionaryTextProof(books, remainingWords) : null;
    let mixedProof = null;
    if (compact && count >= 1000 && remaining.clauses.length > 1) {
      const textClauses = remaining.clauses.filter(clause => clause.kind === 'text');
      const proofs = [];
      for (const clause of textClauses) {
        const words = searchClauseWords(clause), verifiers = [];
        for (const word of words) {
          const verifier = yield* largeExactWordVerifier(books, word);
          if (!verifier) { verifiers.length = 0; break; }
          verifiers.push(verifier);
        }
        if (verifiers.length) proofs.push({ clause, verifiers });
      }
      if (proofs.length) {
        const optimized = new Set(proofs.map(proof => proof.clause));
        const other = { clauses: remaining.clauses.filter(clause => !optimized.has(clause)) };
        const checks = proofs.flatMap(proof => proof.verifiers);
        mixedProof = (book, position) => (!other.clauses.length || matchesAdvancedQuery(book, other)) &&
          checks.every(check => check(book, position));
      }
    }
    const verify = (book, position) => {
      if (verifyRepo && !verifyRepo(book)) return false;
      for (let i = 0; i < checkNegatives.length; i++) if (!checkNegatives[i](book, position)) return false;
      if (exactWord || mixedProof) {
        // Preserve the canonical global coercion of unusual numeric metadata.
        if (book.author === 0 || book.additionalAuthors === 0 || book.repository === 0 || book.type === 0) return verifyRest(book);
        return (exactWord || mixedProof)(book, position);
      }
      return dictionaryProof?.(position) || verifyRest(book);
    };
    let matches, matched = 0, deadline = searchDiagNow() + 8;
    if (history.exact) { matches = candidates; matched = matches.length; }
    else if (candidates && !residual.clauses.length && !selectedTypes.size && !hiddenRepositories.size) {
      matches = candidates; matched = matches.length;
      rememberPhysicalMatches(books, viewKey, query, history.signature, matches);
    } else {
      const found = scratch.take(count);
      for (let i = 0; i < count; i++) {
        const position = candidates ? candidates[i] : i, book = books[position];
        if ((!selectedTypes.size && !hiddenRepositories.size || eligible(book)) && verify(book, position)) found[matched++] = position;
        if ((i & 1023) === 1023 || ((i & 63) === 63 && searchDiagNow() >= deadline)) { yield; deadline = searchDiagNow() + 8; }
      }
      matches = found.subarray(0, matched);
      rememberPhysicalMatches(books, viewKey, query, history.signature, matches);
      scratch.release(candidates);
    }
    const verifiedAt = searchDiagNow();
    const baseRows = unfilteredViewCache.source === books && unfilteredViewCache.key === viewKey ? unfilteredViewCache.books : null;
    if (baseRows) {
      const lookup = yield* numericQueryViewLookup(books, viewKey, baseRows);
      const rowIds = yield* BookCatalogQuery.mapUnique(matches, lookup.positionToRow, baseRows.length, scratch);
      const membership = strictGroups ? yield* BookCatalogQuery.membership(matches, books.length, scratch) : null;
      const rows = []; let work = 0, newRowBytes = 0;
      const prefix = query.clauses.length === 1 && query.clauses[0].kind === 'text' ? normalizeText(query.clauses[0].value) : '';
      const prefixBit = prefix ? largeLetterBit(prefix.charCodeAt(0)) : 0;
      const first = useIndexes && state.refreshSettings.indexesEnabled && state.refreshSettings.indexes?.search !== false && largeSearchMasks.source === books && prefixBit
        ? largeSearchMasks.first : null;
      const leading = first ? [] : null, prefixCode = 32 - Math.clz32(prefixBit);
      const raw = prefix.length > 1 && leading ? compileRawWordMatcher(prefix) : null;
      const rawPrefix = raw ? new RegExp('^' + raw.source, 'i') : null;
      const rawFirst = raw ? new RegExp('^' + compileRawWordMatcher(prefix[0]).source, 'i') : null;
      for (const rowId of rowIds) {
        const row = baseRows[rowId];
        if (leading) {
          const start = lookup.offsets[rowId], end = lookup.offsets[rowId + 1];
          // Singletons share the physical title; grouped display titles may
          // differ from their representative, so evaluate those exactly.
          const starts = end === start + 1 && row === books[lookup.members[start]]
            ? first[lookup.members[start]] === prefixCode && (prefix.length === 1 || fastTitlePrefix(bookDisplayTitle(row), prefix, rawPrefix, rawFirst))
            : fastTitlePrefix(bookDisplayTitle(row), prefix, rawPrefix, rawFirst);
          (starts ? leading : rows).push(row);
        } else if (!strictGroups || lookup.offsets[rowId + 1] - lookup.offsets[rowId] === 1) rows.push(row);
        else {
          const start = lookup.offsets[rowId], end = lookup.offsets[rowId + 1];
          let all = true;
          for (let p = start; p < end; p++) {
            if (!membership.has(lookup.members[p])) { all = false; break; }
            if (++work % 768 === 0) yield;
          }
          if (all) rows.push(row);
          else {
            const selected = [], labels = new Set();
            for (let p = start; p < end; p++) {
              const position = lookup.members[p];
              if (membership.has(position)) {
                const book = books[position]; selected.push(book);
                const label = repositoryKey(book); if (label) labels.add(label);
              }
              if (++work % 768 === 0) yield;
            }
            if (selected.length) { rows.push(filteredEditionRow(row, selected, [...labels])); newRowBytes += 768 + selected.length * 8 + labels.size * 8; }
          }
        }
        if (++work % 768 === 0 || (work % 32 === 0 && searchDiagNow() >= deadline)) { yield; deadline = searchDiagNow() + 8; }
      }
      const resultRows = leading?.length ? leading.concat(rows) : rows;
      querySharedRowsMemory.set(resultRows, { token: catalogViewMemoryToken(baseRows), bytes: 256 + resultRows.length * 8 + newRowBytes });
      return { rows: resultRows, prioritized: Boolean(leading), grouped: true, candidateCount: count, matchCount: matched, membership: membership?.kind || 'row-ids',
        phaseMs: { candidates: candidatesReady - numericStarted, verification: verifiedAt - candidatesReady, rows: searchDiagNow() - verifiedAt } };
    }
    const physical = [];
    if (!strictGroups && state.refreshSettings.showEditions !== false && matched) {
      const groups = new Set();
      for (let i = 0; i < matched; i++) { const key = editionGroupKey(books[matches[i]]); if (key) groups.add(key); if ((i + 1) % 768 === 0) yield; }
      const membership = yield* BookCatalogQuery.membership(matches, books.length, scratch);
      for (let i = 0; i < books.length; i++) {
        const book = books[i];
        if (eligible(book) && (membership.has(i) || groups.has(editionGroupKey(book)))) physical.push(book);
        if ((i + 1) % 768 === 0 || (i % 16 === 15 && searchDiagNow() >= deadline)) { yield; deadline = searchDiagNow() + 8; }
      }
    } else for (let i = 0; i < matched; i++) { physical.push(books[matches[i]]); if ((i + 1) % 768 === 0) yield; }
    return { rows: physical, grouped: false, candidateCount: count, matchCount: matched };
  }

  function* collectStreamingSearchRows(books, query, viewKey) {
    // A catalogue larger than the configured scratch cap remains searchable.
    // This fallback retains only the result and edition keys, with no match
    // bitmap/object-Set allocation proportional to the entire catalogue.
    const selectedTypes = getSelectedBookTypesSet(), hidden = ensureHiddenRepositoriesSet();
    const eligible = book => (!hidden.size || repositoryIsVisible(book, hidden)) && (!selectedTypes.size || selectedTypes.has(book.type));
    const strict = query.clauses.some(clause => clause.kind === 'field' && ['repository', 'type'].includes(clause.field));
    const base = unfilteredViewCache.source === books && unfilteredViewCache.key === viewKey ? unfilteredViewCache.books : null;
    const rows = [], groups = new Set(); let work = 0, deadline = searchDiagNow() + 8;
    for (const row of base || books) {
      const members = base && row?._editionGroup?.length ? row._editionGroup : [row];
      const selected = [];
      for (const book of members) {
        if (eligible(book) && matchesAdvancedQuery(book, query)) selected.push(book);
        if (++work % 768 === 0 || searchDiagNow() >= deadline) { yield; deadline = searchDiagNow() + 8; }
      }
      if (!selected.length) continue;
      if (base) rows.push(!strict || selected.length === members.length ? row : { ...row, ...selected[0], _editionGroup: selected, _repositoryLabels: uniqueRepositoryLabels(selected) });
      else { rows.push(row); const key = editionGroupKey(row); if (key) groups.add(key); }
    }
    if (!base && !strict && state.refreshSettings.showEditions !== false && groups.size) {
      rows.length = 0;
      for (const book of books) {
        if (eligible(book) && (groups.has(editionGroupKey(book)) || matchesAdvancedQuery(book, query))) rows.push(book);
        if (++work % 768 === 0 || searchDiagNow() >= deadline) { yield; deadline = searchDiagNow() + 8; }
      }
    }
    return { rows, grouped: Boolean(base), candidateCount: books.length, matchCount: rows.length, membership: 'streaming-budget-fallback' };
  }

  function fastTitlePrefix(title, prefix, rawPrefix, rawFirst) {
    // A stable title starting with an alphanumeric character requires no
    // stripping or Unicode normalization before comparing a simple prefix.
    if (rawPrefix && /^[a-z0-9\u05d0-\u05ea]/i.test(title)) {
      if (rawPrefix.test(title)) return true;
      if ((rawFirst && !rawFirst.test(title)) || !/[^\x00-\x7f\u05d0-\u05ea]/.test(title)) return false;
    }
    return normalizedSearchValue(title).startsWith(prefix);
  }

  function* prioritizeNumericSearchRows(rows, query) {
    if (query.clauses.length !== 1 || query.clauses[0].kind !== 'text') return rows;
    const prefix = normalizeText(query.clauses[0].value), leading = [], remaining = [];
    const raw = compileRawWordMatcher(prefix), rawPrefix = raw ? new RegExp('^' + raw.source, 'i') : null;
    const rawFirst = raw ? new RegExp('^' + compileRawWordMatcher(prefix[0]).source, 'i') : null;
    for (let i = 0; i < rows.length; i++) {
      (fastTitlePrefix(bookDisplayTitle(rows[i]), prefix, rawPrefix, rawFirst) ? leading : remaining).push(rows[i]);
      if ((i + 1) % 768 === 0) yield;
    }
    if (!leading.length || !remaining.length) return rows;
    const prioritized = leading.concat(remaining);
    const shared = querySharedRowsMemory.get(rows);
    if (shared) querySharedRowsMemory.set(prioritized, shared);
    return prioritized;
  }

  function filteredNumericBooks(books, query, viewKey) {
    const scratch = queryScratchPool.session(); let collected;
    try { collected = BookCatalogQuery.runSync(collectNumericSearchRows(books, query, viewKey, scratch, true)); }
    catch (error) { if (!(error instanceof BookCatalogQuery.ScratchLimitError)) throw error; scratch.close(); collected = BookCatalogQuery.runSync(collectStreamingSearchRows(books, query, viewKey)); }
    finally { scratch.close(); scheduleCatalogMemorySync(); }
    let rows = collected.grouped ? collected.rows : sortBookList(collected.rows, state.sortKey, state.sortDirection);
    if (!collected.prioritized) rows = BookCatalogQuery.runSync(prioritizeNumericSearchRows(rows, query));
    return collected.grouped ? rows : groupCatalogEditions(rows);
  }

  function exactSearchRows(books, query, viewKey = unfilteredViewKey()) {
    const cached = exactSearchResultCache;
    const signature = physicalQuerySignature(parseAdvancedQuery(query));
    if (cached && cached.source === books && cached.viewKey === viewKey &&
        (cached.signature ?? physicalQuerySignature(parseAdvancedQuery(cached.query))) === signature) return cached.rows;
    const recent = recentExactResults.get(signature);
    if (recent?.source !== books || recent.viewKey !== viewKey) return null;
    recentExactResults.delete(signature); recentExactBytes -= recent.bytes;
    if (cached && cached.source === books && cached.viewKey === viewKey) rememberExactResult(cached);
    exactSearchResultCache = { source: books, viewKey, query, signature, rows: recent.rows };
    catalogMemoryBudget.touch('query:recent');
    scheduleCatalogMemorySync();
    return recent.rows;
  }

  // One snapshot-bound saved search, with positions rather than book objects.
  const LAST_SEARCH_RECORD_KEY = 'lastExactSearch';
  let lastSearchRecord = null, lastSearchSaveTimer = null;
  async function loadLastSearchResult() {
    if (!window.indexedDB) return;
    let db;
    try {
      db = await openCatalogCache();
      lastSearchRecord = await new Promise((resolve, reject) => {
        const request = db.transaction('catalogs', 'readonly').objectStore('catalogs').get(LAST_SEARCH_RECORD_KEY);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
    } catch (_) { lastSearchRecord = null; }
    finally { try { db?.close(); } catch (_) {} }
  }
  const STARTUP_WINDOW_ROWS = 96;

  function canShowStartupWindow(length) {
    return length >= 4096 && catalogueStartupMetrics.firstRowsCommittedMs === null &&
      !committedCatalogueView && !state.loading && !document.hidden && !pluginSuspended &&
      !catalogRestoreDisposed && !(catalogRestoreScroll > 0) && el.bookList?.isConnected;
  }

  function* validStartupPositions(packed, flat, sourceCount) {
    const positions = packed ? packed.positions : flat;
    const valid = value => Number.isInteger(value) && value >= 0 && value < sourceCount;
    for (let i = 0; i < positions.length; i++) {
      if (!valid(positions[i])) return false;
      if ((i & 32767) === 32767) yield;
    }
    if (packed) for (let i = 0; i < packed.representatives.length; i++) {
      if (!valid(packed.representatives[i]) || !Number.isInteger(packed.offsets[i + 1]) ||
          packed.offsets[i + 1] <= packed.offsets[i]) return false;
      if ((i & 32767) === 32767) yield;
    }
    return true;
  }

  function showStartupWindow(rows, total, record, books, viewKey, query) {
    if (!canShowStartupWindow(total) || appliedSearchQuery !== query || viewKey !== unfilteredViewKey() ||
        books !== combinedBooks() || !recordMatchesCatalogSnapshot(record, books)) return;
    const step = catalogVirtualStep();
    if (Math.ceil(window.innerHeight / (step.row + step.gap)) + 2 * CATALOG_OVERSCAN > rows.length) return;
    useSavedSearchColumns(record, books);
    if (activeColumnsCache.source !== books || !activeColumnsCache.columns?.some(column => column.key === state.sortKey)) return;
    renderedColumns = activeColumnsCache.columns;
    renderedBooks = rows;
    committedCatalogueView = { source: books, key: viewKey, query, total, partial: true };
    prepareCatalogSelection();
    renderCatalogHeader(renderedColumns);
    el.emptyState.classList.add('hidden');
    if (query) {
      el.searchResultCount.textContent = `${total.toLocaleString('he-IL')} ספרים נמצאו`;
      el.searchResultCount.classList.remove('hidden');
      el.searchResultCount.setAttribute('aria-hidden', 'false');
      el.exportSearchExcel.disabled = true;
    }
    updateSummary(total);
    setCatalogLoadingStatus(false);
    renderCatalogVirtualWindow(renderGeneration);
    diagLog('catalogue_startup_window_ready', { rows: rows.length, total, savedSearch: Boolean(query) });
  }

  function* restoreLastSearchRows(record, books, viewKey, signature, onWindow = null) {
    if (!record || record.querySignature !== signature || record.viewKey !== viewKey ||
        record.sourceCount !== books.length || !recordMatchesCatalogSnapshot(record, books)) return null;
    // Physical rows need only one vector. Validate as they are materialized and
    // publish the complete result in one pass.
    if (record.version === 2) {
      const positions = record.flatPositions;
      if (state.refreshSettings.showEditions !== false || !isViewPositionList(positions)) return null;
      const rows = new Array(positions.length);
      for (let i = 0; i < positions.length; i++) {
        const position = positions[i];
        if (!Number.isInteger(position) || position < 0 || position >= books.length) return null;
        rows[i] = books[position];
        if ((i & 8191) === 8191) yield;
      }
      return rows;
    }
    if (record.version !== 1 || !validPackedView(record.rows)) return null;
    const rows = new Array(record.rows.representatives.length);
    const early = onWindow && state.refreshSettings.showEditions !== false && canShowStartupWindow(rows.length) &&
      (yield* validStartupPositions(record.rows, null, books.length));
    for (let i = 0; i < rows.length; i++) {
      const row = restorePackedViewRow(record.rows, i, books);
      if (!row) return null;
      rows[i] = row;
      if (early && i + 1 === STARTUP_WINDOW_ROWS) { onWindow(rows.slice(0, i + 1), rows.length); yield; }
      if ((i & 4095) === 4095) yield;
    }
    return rows;
  }
  function scheduleLastSearchSave(result) {
    if (!result || !window.indexedDB || !hostCatalogSnapshotCommitted() ||
        !state.refreshSettings.indexesEnabled || state.refreshSettings.indexes?.search === false) return;
    clearTimeout(lastSearchSaveTimer);
    lastSearchSaveTimer = setTimeout(() => {
      lastSearchSaveTimer = null;
      const current = () => exactSearchResultCache === result &&
        result.source === combinedBooks() && result.viewKey === unfilteredViewKey() &&
        result.signature === physicalQuerySignature(parseAdvancedQuery(appliedSearchQuery)) && state.refreshSettings.indexesEnabled &&
        state.refreshSettings.indexes?.search !== false && hostCatalogSnapshotCommitted();
      if (!current()) return;
      void runCatalogHeavyTask('persist:last-exact-search', async task => {
        const positions = new Map(), availableTypes = new Set();
        task.accountMemory?.(result.source.length * 32 + result.rows.length * 12);
        for (let i = 0; i < result.source.length; i++) {
          positions.set(result.source[i], i);
          if (result.source[i].type) availableTypes.add(result.source[i].type);
          if ((i & 8191) === 8191) await catalogTaskCheckpoint(task, false);
        }
        if (!current()) return;
        let flatPositions = null, packed = null;
        if (state.refreshSettings.showEditions === false) {
          flatPositions = new Uint32Array(result.rows.length);
          for (let i = 0; i < result.rows.length; i++) {
            const position = positions.get(result.rows[i]);
            if (position === undefined) { flatPositions = null; break; }
            flatPositions[i] = position;
            if ((i & 8191) === 8191) await catalogTaskCheckpoint(task, false);
          }
        }
        if (!current()) return;
        if (!flatPositions) {
          packed = await BookCatalogQuery.run(serializeUnfilteredRowsSteps(result.rows, result.source, positions), {
            pause: () => catalogTaskCheckpoint(task, false), isCurrent: current
          });
          if (!packed || !current()) return;
        }
        const record = { key: LAST_SEARCH_RECORD_KEY, version: flatPositions ? 2 : 1, ...indexSnapshotMetadata(result.source),
          sourceCount: result.source.length, viewKey: result.viewKey, querySignature: result.signature,
          ...(flatPositions ? { flatPositions } : { rows: packed }), availableTypes: [...availableTypes], availableColumnKeys: activeColumnsCache.source === result.source ?
            [...(activeColumnsCache.availableKeys || [])] : null };
        let db;
        try {
          db = await task.wait(openCatalogCache());
          if (!current()) return;
          await task.wait(new Promise((resolve, reject) => {
            const tx = db.transaction('catalogs', 'readwrite');
            tx.objectStore('catalogs').put(record);
            tx.oncomplete = resolve; tx.onerror = reject; tx.onabort = reject;
          }));
          diagLog('search_saved_result_persisted', { resultRows: result.rows.length, catalogueBooks: result.source.length });
        } finally { try { db?.close(); } catch (_) {} }
      }, { optional: true, priority: 100, memoryPins: ['query:exact'], isCurrent: current }).catch(() => {});
    }, 450);
  }
  function useSavedSearchColumns(record, books) {
    const defined = new Set(columnDefinitions().map(column => column.key));
    const keys = record.availableColumnKeys;
    if (!Array.isArray(keys) || !keys.length || !keys.every(key => defined.has(key))) return;
    if (activeColumnsCache.source === books && activeColumnsCache.availableKeys?.size === keys.length && keys.every(key => activeColumnsCache.availableKeys.has(key)) &&
        activeColumnsCache.visibleKey === [...state.hiddenRepositories].sort().join('\u001f')) {
      activeColumnsForCatalogue(books);
      return;
    }
    const availableKeys = new Set(keys);
    activeColumnsCache = { source: books, sourceCount: books.length, hostStamp: hostBooksCacheStamp,
      hostBooksRef: state.hostBooks, manualBooks: state.manualBooks,
      visibleKey: [...state.hiddenRepositories].sort().join('\u001f'),
      hiddenKey: [...state.hiddenColumns].sort().join('\u001f'), orderKey: state.columnOrder.join('\u001f'),
      availableKeys, columns: columnsWithData(availableKeys) };
  }

  async function prepareExactSearchResults(books, queryText, generation, { useIndexes = false, task = null } = {}) {
    if (!task) {
      const cached = exactSearchRows(books, queryText); if (cached) { catalogMemoryBudget.touch('query:exact'); return cached; }
      const usedFields = useIndexes ? [...new Set(physicalFieldClauses(parseAdvancedQuery(queryText).clauses).map(clause => clause.field))] : [];
      return runCatalogHeavyTask(`query:${generation}`, owned => prepareExactSearchResults(books, queryText, generation, { useIndexes, task: owned }),
        { optional: false, priority: 10, memoryPins: ['index:search', 'index:large-search', 'view:base', 'view:numeric', 'query:scratch', ...usedFields.map(field => `index:field:${field}`)], isCurrent: () => generation === searchRunGeneration && books === combinedBooks() && queryText === appliedSearchQuery })
        .catch(error => { if (error?.name === 'AbortError') return null; throw error; });
    }
    const viewKey = unfilteredViewKey(), cached = exactSearchRows(books, queryText, viewKey);
    if (cached) return cached;
    const stillCurrent = () => generation === searchRunGeneration && queryText === appliedSearchQuery &&
      books === combinedBooks() && viewKey === unfilteredViewKey();
    const query = parseAdvancedQuery(queryText);
    const options = { pause: () => catalogTaskCheckpoint(task, false), isCurrent: stillCurrent };
    if (lastSearchRecord) {
      const record = lastSearchRecord, restoreStarted = searchDiagNow();
      lastSearchRecord = null;
      const signature = physicalQuerySignature(query);
      const saved = useIndexes && state.refreshSettings.indexesEnabled && state.refreshSettings.indexes?.search !== false ? await BookCatalogQuery.run(restoreLastSearchRows(record, books, viewKey, signature,
        (rows, total) => { if (stillCurrent()) showStartupWindow(rows, total, record, books, viewKey, queryText); }), options) : null;
      if (saved && stillCurrent()) {
        exactSearchResultCache = { source: books, query: queryText, signature, viewKey, rows: saved };
        useSavedSearchColumns(record, books);
        diagLog('search_saved_result_restored', { resultRows: saved.length, catalogueBooks: books.length,
          elapsedMs: +(searchDiagNow() - restoreStarted).toFixed(3) });
        return saved;
      }
    }
    if (startupViewReadDeferred || startupViewRead) {
      await resumeStartupViewRead();
      if (!stillCurrent()) return null;
    }
    // Use saved compact signatures on a different startup query, but do not
    // block first paint constructing a missing index.
    if (useIndexes && catalogueStartupMetrics.firstRowsCommittedMs === null && window.indexedDB &&
        books.length >= LARGE_SEARCH_THRESHOLD && !largeSearchMasks.fields.size &&
        !largeSearchMasks.promise && !largeSearchAttempted.has(books)) {
      const saved = await readLargeSignatureRecord(books, ['*', ...FIELD_INDEX_FIELDS], true, task);
      if (saved && stillCurrent()) {
        largeSearchMasks.source = books; largeSearchMasks.fields = saved.map;
        largeSearchMasks.grams = saved.grams; largeSearchMasks.first = saved.first;
        largeSearchMasks.bytes = saved.bytes + 4096; largeSearchMasks.persisted = true;
        saveCompactIndexSizes(compactPayloadBreakdown(saved.map, saved.first, saved.grams));
        largeSearchAttempted.add(books);
        diagLog('search_startup_compact_restored', { catalogueBooks: books.length, bytes: saved.bytes });
      }
    }
    if (window.indexedDB && catalogueStartupMetrics.firstRowsCommittedMs === null &&
        unfilteredViewCache.source !== books && persistedViewMatches(books, viewKey)) {
      const restored = await restorePersistedUnfilteredViewAsync(books, viewKey, null, task);
      if (restored && stillCurrent()) {
        unfilteredViewCache = { source: books, key: viewKey, books: restored };
        useSavedSearchColumns(persistedUnfilteredView, books);
      }
    }
    if (!stillCurrent()) return null;
    const scratch = queryScratchPool.session();
    let collected;
    try { collected = await BookCatalogQuery.run(collectNumericSearchRows(books, query, viewKey, scratch, useIndexes), options); }
    catch (error) {
      if (error?.name === 'AbortError') return null;
      if (!(error instanceof BookCatalogQuery.ScratchLimitError)) throw error;
      scratch.close();
      try { collected = await BookCatalogQuery.run(collectStreamingSearchRows(books, query, viewKey), options); }
      catch (fallbackError) { if (fallbackError?.name === 'AbortError') return null; throw fallbackError; }
    } finally { scratch.close(); scheduleCatalogMemorySync(); }
    if (!stillCurrent()) return null;
    let rows = collected.rows;
    if (!collected.grouped) rows = await sortCatalogAsync(rows, state.sortKey, state.sortDirection, null, stillCurrent, task);
    if (!rows || !stillCurrent()) return null;
    try { if (!collected.prioritized) rows = await BookCatalogQuery.run(prioritizeNumericSearchRows(rows, query), options); }
    catch (error) { if (error?.name === 'AbortError') return null; throw error; }
    if (!collected.grouped) rows = await groupCatalogEditionsAsync(rows, null, stillCurrent, task);
    if (!rows || !stillCurrent()) return null;
    if (exactSearchResultCache?.source === books && exactSearchResultCache.viewKey === viewKey) rememberExactResult(exactSearchResultCache);
    exactSearchResultCache = { source: books, query: queryText, signature: physicalQuerySignature(query), viewKey, rows };
    scheduleLastSearchSave(exactSearchResultCache);
    syncCatalogMemoryBudget();
    diagLog('search_numeric_complete', { catalogueBooks: books.length, candidateBooks: collected.candidateCount,
      matchedBooks: collected.matchCount, resultRows: rows.length, indexed: useIndexes,
      membership: collected.membership || 'numeric-positions', phaseMs: collected.phaseMs || null, scratch: queryScratchPool.stats() });
    return rows;
  }

  function scheduleOrderedSearchPrefix(books, queryText, generation) {
    const base = unfilteredViewCache;
    if (state.refreshSettings.showEditions !== false || !holdingSearchView || !el.bookList?.isConnected ||
        base.source !== books || !base.books || base.books.length < 20000) return 0;
    const query = parseAdvancedQuery(queryText);
    if (!query.clauses.length || (query.clauses.length === 1 && query.clauses[0].kind === 'text')) return 0;
    return requestAnimationFrame(() => {
      if (generation !== searchRunGeneration || !searchInProgress || !holdingSearchView ||
          catalogRestoreDisposed || document.hidden || appliedSearchQuery !== queryText || books !== combinedBooks() ||
          unfilteredViewCache !== base || base.key !== unfilteredViewKey() || catalogRestoreScroll > 0 ||
          !canHoldSearchView(books, base.key) || !catalogGeometry) return;
      const viewport = catalogViewportMetrics(catalogGeometry);
      if (viewport.scrollTop > 0) return;
      const step = catalogVirtualStep();
      const needed = Math.ceil(viewport.viewportHeight / (step.row + step.gap)) + 2 * CATALOG_OVERSCAN;
      const rows = [], deadline = searchDiagNow() + 3;
      // This prepared flat view already reflects the current sort, visibility
      // and type filters. Only a standalone free-text clause reorders by title.
      for (let i = 0; i < Math.min(4096, base.books.length); i++) {
        const row = base.books[i];
        if (row._editionGroup?.length > 1) return;
        if (matchesAdvancedQuery(row._editionGroup?.[0] || row, query)) rows.push(row);
        if (rows.length === needed) break;
        if ((i & 31) === 31 && searchDiagNow() >= deadline) return;
      }
      if (rows.length !== needed) return;
      const previous = renderedBooks;
      releaseHeldSearchView();
      committedCatalogueView = { source: books, key: base.key, query: queryText, partial: true };
      renderedBooks = rows;
      el.bookList.setAttribute('aria-busy', 'true');
      el.emptyState.classList.add('hidden');
      el.searchResultCount.textContent = 'סופר…';
      el.searchResultCount.classList.remove('hidden');
      el.searchResultCount.setAttribute('aria-hidden', 'false');
      el.exportSearchExcel.disabled = true;
      el.summary.textContent = 'ספירת תוצאות החיפוש נמשכת…';
      prepareCatalogSelection(); updateCatalogSelectionHeader();
      renderCatalogVirtualWindow(renderGeneration, previous);
      if (catalogLayoutFrame) { cancelAnimationFrame(catalogLayoutFrame); flushCatalogLayout(); }
    });
  }

  async function prepareDisplaySearch(books, query, generation, options) {
    const frame = scheduleOrderedSearchPrefix(books, query, generation);
    try { return await prepareExactSearchResults(books, query, generation, options); }
    finally { if (frame) cancelAnimationFrame(frame); }
  }

  async function runExactSearch(generation, { useIndexes = false } = {}) {
    if (generation !== searchRunGeneration || !appliedSearchQuery) return;
    if (exactSearchPreparation?.generation === generation) return exactSearchPreparation.promise;
    const promise = (async () => {
      const startedAt = searchDiagNow();
      for (let attempt = 0; attempt < 6; attempt += 1) {
        if (generation !== searchRunGeneration || !appliedSearchQuery) return;
        const books = combinedBooks(), query = appliedSearchQuery;
        const rows = await prepareDisplaySearch(books, query, generation, { useIndexes });
        if (generation !== searchRunGeneration) return;
        if (!rows) { await yieldCatalogThread(); continue; }
        searchDiagnostics.filterMs = searchDiagNow() - startedAt;
        searchDiagnostics.indexMs = 0;
        searchInProgress = false;
        setCatalogLoadingStatus(false);
        hideNotice();
        diagLog('search_exact_fallback_complete', { catalogueBooks: books.length, resultRows: rows.length,
          elapsedMs: +(searchDiagNow() - startedAt).toFixed(3) });
        resetAndRender();
        return;
      }
      if (generation === searchRunGeneration) {
        searchInProgress = false;
        setCatalogLoadingStatus(false);
        discardFailedSearchView();
        showNotice('רשימת הספרים השתנתה בזמן החיפוש. נסה שוב לאחר סיום הרענון.', true, true);
      }
    })();
    exactSearchPreparation = { generation, promise };
    try { return await promise; }
    finally { if (exactSearchPreparation?.promise === promise) exactSearchPreparation = null; }
  }

  async function ensureSearchIndexForSearch(generation) {
    try { return await ensureIndexedSearchForSearch(generation); }
    catch (error) {
      if (generation !== searchRunGeneration) return;
      diagLog('search_index_unavailable', { message: String(error?.message || error), fallback: 'cooperative-exact-search' });
      return runExactSearch(generation);
    }
  }

  async function completeIndexedSearch(books, generation) {
    const startedAt = searchDiagNow();
    const rows = await prepareDisplaySearch(books, appliedSearchQuery, generation, { useIndexes: true });
    if (!rows || generation !== searchRunGeneration || books !== combinedBooks()) return false;
    scheduleLastSearchSave(exactSearchResultCache);
    searchDiagnostics.filterMs = searchDiagNow() - startedAt;
    searchInProgress = false;
    setCatalogLoadingStatus(false); hideNotice(); resetAndRender();
    return true;
  }

  async function ensureIndexedSearchForSearch(generation) {
    if (generation !== searchRunGeneration) return;
    // An unfinished prefix such as "מאגר:" has no active filter. It must use
    // the same cooperative prepared-view path as an empty query, even if the
    // input itself contains text. Loading an index here could still end in a
    // synchronous sort/group of the entire catalogue.
    if (!parseAdvancedQuery(appliedSearchQuery).clauses.length) {
      searchInProgress = false;
      searchDiagnostics.indexMs = 0;
      if (activeSearchLog) {
        activeSearchLog.indexWaitMs = 0;
        activeSearchLog.indexRequired = false;
        activeSearchLog.indexStrategy = 'prepared-unfiltered-view';
      }
      diagLog('search_without_active_clauses', { searchId: activeSearchLog?.id, ...diagQueryInfo(appliedSearchQuery), indexRequired: false });
      setCatalogLoadingStatus(false);
      hideNotice();
      resetAndRender();
      return;
    }
    const cachedBooks = combinedBooks();
    if (exactSearchRows(cachedBooks, appliedSearchQuery)) {
      if (await completeIndexedSearch(cachedBooks, generation) || generation !== searchRunGeneration) return;
      return runExactSearch(generation, { useIndexes: true });
    }
    if (!state.refreshSettings.indexesEnabled || state.refreshSettings.indexes?.search === false) return runExactSearch(generation);
    // Never hold the first non-field search hostage to a cold full-text index
    // restore/build. The existing exact, cooperative path can show correct
    // results while startup's low-priority index warmup proceeds separately.
    // Subsequent searches use the numeric index as soon as it is ready.
    if (lastSearchRecord || cachedBooks.length >= LARGE_SEARCH_THRESHOLD) {
      const completed = await runExactSearch(generation, { useIndexes: true });
      if (!restoredSearchWarmupPending && cachedBooks === combinedBooks() && !pluginSuspended) void ensureLargeSearchMasks(cachedBooks).catch(error =>
        diagLog('large_search_masks_failed', { message: String(error?.message || error) }));
      return completed;
    }
    const parsed = parseAdvancedQuery(appliedSearchQuery);
    if (!parsed.clauses.some(clause => clause.kind !== 'not' && clause.kind !== 'missing' &&
        !(clause.field === 'printingYear' && /^\d{3,4}\s*[-–—]\s*\d{3,4}$/.test(clause.rawValue || '')))) {
      return runExactSearch(generation, { useIndexes: false });
    }
    const fieldPlan = state.refreshSettings.indexes?.fieldSearch !== false &&
      (isFieldIndexOnlyQuery(appliedSearchQuery) || isMixedFieldTextIndexQuery(appliedSearchQuery));
    const isFieldQuery = Boolean(fieldPlan);
    const readySearchIndex = searchIndexCache.books === cachedBooks && searchIndexCache.index &&
      indexRecordMatchesRelease(searchIndexCache.index, 'searchIndex', { log: false, books: cachedBooks });
    if (fieldPlan) {
      // An index is an accelerator, not a prerequisite for a correct result.
      // Use whichever columns are already ready; never make the user wait for
      // multiple serialized restores/builds or a short-posting sidecar.
      const missing = fieldPlan.fields.filter(field => {
        const owner = fieldSearchIndexCaches.get(field);
        return owner?.books !== cachedBooks || !recordMatchesCatalogSnapshot(owner.index, cachedBooks) ||
          indexNeedsTitleRepair(owner.index, field);
      });
      if (missing.length || !unfilteredViewCache.books || unfilteredViewCache.source !== cachedBooks ||
          fieldPlan.clauses.some(clause => {
            const index = fieldSearchIndexCaches.get(clause.field)?.index;
            return Array.from(clause.value).length < 3 && !index?.shortPostingsComplete && !index?.shortQueries?.has(clause.value);
          })) {
        const result = await runExactSearch(generation, { useIndexes: true });
        // The generation guard prevents stale keystrokes from enqueueing work.
        if (missing.length && generation === searchRunGeneration && cachedBooks === combinedBooks() && !pluginSuspended) {
          setTimeout(() => {
            if (generation !== searchRunGeneration || searchInProgress || pluginSuspended || cachedBooks !== combinedBooks()) return;
            void ensureRequestedFieldIndexes(missing, cachedBooks, generation).catch(error =>
              diagLog('field_index_post_search_warmup_failed', { message: String(error?.message || error) }));
          }, 0);
        }
        return result;
      }
      return runExactSearch(generation, { useIndexes: true });
    }
    if (readySearchIndex) return runExactSearch(generation, { useIndexes: true });
    if (!isFieldQuery && !readySearchIndex) {
      // Prefer a valid, already persisted compact index instead of needlessly
      // rescanning every book. Bound the disk probe so a missing or slow record
      // cannot hold the first search hostage.
      let hasSavedShortIndex = Boolean(persistedShortSearchIndexRecord &&
        indexRecordMatchesRelease(persistedShortSearchIndexRecord, 'searchIndexShort', { log: false, books: cachedBooks }));
      if (!hasSavedShortIndex && !persistedShortSearchIndexLoaded) {
        hasSavedShortIndex = Boolean(await Promise.race([
          loadPersistedShortSearchIndexRecord().then(record => record &&
            indexRecordMatchesRelease(record, 'searchIndexShort', { log: false, books: cachedBooks })),
          delay(120).then(() => false)
        ]));
      }
      if (!hasSavedShortIndex) {
        diagLog('search_cold_index_cooperative_fallback', { catalogueBooks: cachedBooks.length,
          reason: 'compact-index-not-ready' });
      const completed = await runExactSearch(generation);
      // Once the user has received exact results, warm the compact index.
      // Without this, a cold cache could scan every book for *every* new query:
      // startup's normal idle warmup may not have run before an early search.
      if (cachedBooks === combinedBooks() && state.refreshSettings.indexesEnabled &&
          state.refreshSettings.indexes?.search !== false &&
          !searchIndexCache.index && !searchIndexCache.promise) {
        const warmAfterSearch = () => {
          if (cachedBooks !== combinedBooks() || searchIndexCache.index || searchIndexCache.promise ||
              pluginSuspended || state.refreshSettings.indexesEnabled === false) return;
          if (searchInProgress) { setTimeout(warmAfterSearch, 250); return; }
          void ensureSearchIndex(cachedBooks, { shortOnly: true }).catch(error =>
            diagLog('short_index_post_search_warmup_failed', { message: String(error?.message || error) }));
        };
        setTimeout(warmAfterSearch, 0);
      }
      return completed;
      }
    }
    // Catalogue refreshes can replace the books array while an index is being
    // restored/built. In that case the previous promise legitimately returns null;
    // retry against the new snapshot rather than leaving search waiting for a
    // manual rebuild in Settings.
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (generation !== searchRunGeneration || !appliedSearchQuery) return;
      const books = combinedBooks();
      if (!books.length) {
        await delay(100);
        continue;
      }
      let ensuredIndex = null;
      try {
        const cacheBefore = searchIndexCache;
        const cacheStateBefore = cacheBefore?.index && (cacheBefore.index.bookCount ?? cacheBefore.bookCount) === books.length
          ? (cacheBefore.books === books ? 'memory-hit' : 'memory-rebind-same-count')
          : cacheBefore?.promise ? 'restore-or-build-in-progress' : persistedSearchIndexLoaded ? 'restore-or-build-needed' : 'storage-load-needed';
        const indexStartedAt = searchDiagNow();
        const shortOnly = canUsePartialSearchIndex(appliedSearchQuery);
        const pendingIndex = ensureSearchIndex(books, { shortOnly });
        const indexTimeout = Symbol('index-timeout');
        ensuredIndex = await Promise.race([pendingIndex, delay(300).then(() => indexTimeout)]);
        if (ensuredIndex === indexTimeout) {
          void pendingIndex.catch(error => diagLog('search_background_restore_failed', { message: String(error?.message || error) }));
          return runExactSearch(generation, { useIndexes: true });
        }
        if (!ensuredIndex && searchIndexCache.invalidForBooks === books) return runExactSearch(generation);
        const indexElapsed = searchDiagNow() - indexStartedAt;
        if (generation === searchRunGeneration) {
          searchDiagnostics.indexMs = indexElapsed;
          if (activeSearchLog) { activeSearchLog.indexWaitMs = indexElapsed; activeSearchLog.indexReady = Boolean(ensuredIndex); activeSearchLog.indexBookCount = ensuredIndex?.bookCount ?? null; }
          diagLog('index_wait_for_search', { searchId: activeSearchLog?.id, elapsedMs: +indexElapsed.toFixed(3), indexReady: Boolean(ensuredIndex), catalogueBooks: books.length, cacheStateBefore, cacheStateAfter: searchIndexCache.books === books && searchIndexCache.index ? 'ready-in-memory' : ensuredIndex ? 'restored-or-built' : 'not-ready', persistedRecordLoadedBefore: persistedSearchIndexLoaded });
          updateSearchDiagnosticsPanel();
        }
      } catch (error) {
        // Do not bypass the persisted-index restore path with forceRebuild.
        // A failed attempt may be a transient IndexedDB/read race; retry against
        // the latest snapshot and let ensureSearchIndex decide whether rebuilding
        // is actually necessary after validating the saved book count.
        console.warn('[book-catalog] search index restore/build attempt failed; retrying normal restore path', error);
      }
      if (generation !== searchRunGeneration || !appliedSearchQuery) return;
      let currentBooks = combinedBooks();
      if (!(searchIndexCache.books === currentBooks && searchIndexCache.index) &&
          !(searchIndexCache.books === books && ensuredIndex)) {
        await delay(100);
        continue;
      }
      if (generation !== searchRunGeneration || !appliedSearchQuery) return;
      currentBooks = combinedBooks();
      // Every partial-index query that expands edition groups must have the
      // prepared base view before filtering. Previously this guard covered only
      // one/two-character queries; a cold 3+ character query could therefore
      // fall through to a 254k-book compatibility scan (20+ seconds).
      if (needsPartialSearchBaseView(appliedSearchQuery) && searchIndexCache.books === currentBooks && searchIndexCache.index?.partial) {
        const baseReady = unfilteredViewCache.source === currentBooks && unfilteredViewCache.key === unfilteredViewKey() && unfilteredViewCache.books;
        if (generation !== searchRunGeneration || !appliedSearchQuery) return;
        if (!baseReady) return runExactSearch(generation, { useIndexes: true });
      }
      if (searchIndexCache.books === currentBooks && searchIndexCache.index) {
        if (await completeIndexedSearch(currentBooks, generation)) return;
      }
      // Snapshot changed while restoring/building. Retry automatically against
      // the latest catalogue snapshot; the previous build is allowed to finish
      // instead of being cancelled on every background refresh commit.
      await delay(100);
    }
    // Do not leave the user with a permanently blank search view after six
    // snapshot races. Re-enter the same automatic restore/build path while the
    // query remains active; each run is generation-guarded and cancellable.
    if (generation === searchRunGeneration && appliedSearchQuery) return runExactSearch(generation);
  }

  function syncCatalogHeader() { requestCatalogLayout({ sync: true }); }
  function scheduleStickyHeader() { requestCatalogLayout({ sticky: true }); }
  function updateStickyHeader() { scheduleStickyHeader(); }

  function containHorizontalWheel(event) {
    const scroller = event.currentTarget;
    const horizontal = event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY);
    if (!horizontal || scroller.scrollWidth <= scroller.clientWidth) return;
    event.preventDefault(); event.stopPropagation();
    const delta = event.deltaX || event.deltaY;
    scroller.scrollBy({ left: delta, behavior: 'auto' });
  }
  function beginHorizontalDrag(event) {
    const scroller = event.currentTarget;
    if (event.pointerType !== 'touch' || catalogTouches.size >= 2 || scroller.scrollWidth <= scroller.clientWidth) return;
    horizontalDrag = { id: event.pointerId, container: scroller, x: event.clientX, y: event.clientY, scrollLeft: scroller.scrollLeft, horizontal: false };
  }
  function moveHorizontalDrag(event) {
    if (catalogTouches.size >= 2 || !horizontalDrag || event.pointerId !== horizontalDrag.id) return;
    const dx = event.clientX - horizontalDrag.x, dy = event.clientY - horizontalDrag.y;
    if (!horizontalDrag.horizontal && Math.abs(dx) > 8 && Math.abs(dx) > Math.abs(dy)) {
      horizontalDrag.horizontal = true;
      try { horizontalDrag.container.setPointerCapture(event.pointerId); } catch (_) { /* optional */ }
    }
    if (!horizontalDrag.horizontal) return;
    event.preventDefault(); event.stopPropagation();
    horizontalDrag.container.scrollLeft = horizontalDrag.scrollLeft - dx;
  }
  function endHorizontalDrag(event) {
    if (horizontalDrag?.id === event.pointerId) horizontalDrag = null;
  }

  function openCatalogCache() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) return reject(new Error('IndexedDB unavailable'));
      const request = window.indexedDB.open(CATALOG_CACHE_DB, 2);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains('catalogs')) request.result.createObjectStore('catalogs', { keyPath: 'key' });
        if (!request.result.objectStoreNames.contains('standalone')) request.result.createObjectStore('standalone', { keyPath: 'key' });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('cache open failed'));
    });
  }
  let catalogStorageBackend = null;
  let catalogProviderStore = null;
  let catalogSourceCoordinator = null;
  let catalogStoreBooks = null;
  let catalogSnapshotChannel = null;
  let sharedCatalogReadPromise = null;
  let foregroundStarting = false, sharedStartupUpdate = false;
  const hostBooksDirtyRevisions = new WeakMap();
  const lastCatalogWrites = { hostBooks: null, completeCatalog: null };
  const catalogCacheWriter = BookCatalogRuntime.createLatestWriter(writeCatalogCacheSnapshot);

  function catalogProviderKey(book) {
    return book?.source === 'external' ? clean(book?.external?.provider).toLowerCase() || 'external' : 'otzaria';
  }

  function catalogStorageServices() {
    if (!catalogStorageBackend) catalogStorageBackend = BookCatalogRuntime.store.createIdbBackend(openCatalogCache);
    if (!catalogSourceCoordinator) catalogSourceCoordinator = BookCatalogRuntime.store.createCoordinator({
      backend: catalogStorageBackend, locks: typeof navigator !== 'undefined' ? navigator.locks : null,
      onPending: () => Promise.all([metadataRequestGate.idle(), databaseRequestGate.idle(), responsaRequestGate.idle()])
    });
    if (!catalogProviderStore) catalogProviderStore = BookCatalogRuntime.store.createProviderStore({
      backend: catalogStorageBackend, sourceKey: catalogProviderKey, identity: hostIdentityKey,
      equals: BookCatalogRuntime.sameStoredValue, checkpoint: () => yieldCatalogThread(),
      onCommitted: manifest => { if (manifest.key !== 'completeCatalog') return; try { catalogSnapshotChannel?.postMessage({ revision: manifest.snapshot?.revision, savedAt: manifest.savedAt }); } catch (_) {} }
    });
    return { backend: catalogStorageBackend, store: catalogProviderStore, coordinator: catalogSourceCoordinator };
  }

  function setCatalogStorageBackendForTests(backend) {
    catalogSourceCoordinator?.dispose(); catalogStorageBackend = backend;
    catalogProviderStore = catalogSourceCoordinator = catalogStoreBooks = null;
  }

  async function prepareCatalogProviderSources(books = state.hostBooks) {
    const { store } = catalogStorageServices();
    if (catalogStoreBooks === books) return store;
    const groups = new Map();
    for (let i = 0; i < books.length; i++) {
      const book = books[i], key = catalogProviderKey(book);
      if (!groups.has(key)) groups.set(key, []); groups.get(key).push(book);
      if ((i + 1) % 2048 === 0) await yieldCatalogThread();
    }
    for (const [key, rows] of groups) await store.compareAndReplace(key, rows,
      { complete: store.sources.get(key)?.complete ?? hostBooksCacheIsComplete });
    catalogStoreBooks = books;
    return store;
  }

  function adoptProviderBooks(store, { snapshot = null, committed = false } = {}) {
    const books = store.books();
    if (books === state.hostBooks || (books.length === state.hostBooks.length && books.every((book, i) => book === state.hostBooks[i]))) {
      catalogStoreBooks = state.hostBooks; return false;
    }
    state.hostBooks = books; catalogStoreBooks = books;
    if (committed && snapshot) adoptHostCatalogSnapshot(books, snapshot);
    else commitHostCatalogSnapshot(books);
    invalidateCatalogDerivedData();
    return true;
  }

  // Re-encode the exact immutable payload, without changing snapshot IDs,
  // invalidating indexes, re-reading the SDK or publishing a new catalogue.
  // A deleted chunk is never recreated. One idle write at a time.
  function scheduleLegacyCatalogChunkCompaction(store, keys) {
    if (!keys?.length || appRunMode === 'background') return;
    let cursor = 0, converted = 0;
    const started = searchDiagNow();
    const next = () => {
      if (cursor >= keys.length) {
        diagLog('catalogue_chunk_compaction_complete', { examined: keys.length, converted, elapsedMs: searchDiagNow() - started });
        return;
      }
      if (searchInProgress || catalogRefreshInProgress || catalogExportRunning || manualFieldIndexBuildRunning) {
        setTimeout(next, 1000); return;
      }
      const run = async () => {
        if (searchInProgress || catalogRefreshInProgress || catalogExportRunning || manualFieldIndexBuildRunning) { setTimeout(next, 1000); return; }
        try { if (await store.compactLegacyChunk(keys[cursor++])) converted++; }
        catch (error) {
          diagLog('catalogue_chunk_compaction_failed', { converted, message: String(error?.message || error) });
          return; // existing chunks remain valid; retry on a later opening
        }
        next();
      };
      if (typeof requestIdleCallback === 'function') requestIdleCallback(() => { void run(); });
      else setTimeout(() => { void run(); }, 50);
    };
    setTimeout(next, 8000);
  }

  async function loadCachedHostBooks() {
    const startedAt = searchDiagNow();
    let status = 'missing', readMs = null, ingestMs = null;
    try {
      const { store } = catalogStorageServices(), record = await store.read();
      readMs = +(searchDiagNow() - startedAt).toFixed(1);
      const ingestStartedAt = searchDiagNow();
      if (record && Array.isArray(record.books)) {
        hostBooksCacheIsComplete = record.complete === true;
        hostBooksCacheStamp = record.savedAt || null;
        hostBooksCacheSignature = clean(record.signature) || null;
        store.ingest(record.books, { descriptors: record.descriptors, complete: record.complete, providerRows: record.providerRows });
        const books = store.books();
        state.hostBooks = books; catalogStoreBooks = books;
        if (!record.legacy) adoptHostCatalogSnapshot(books, record.snapshot);
        else commitHostCatalogSnapshot(books);
        if (record.normalizedChunksOnly) normalizedHostSnapshots.add(books);
        cachedHostBooksNeedingViewCleanup = record.normalizedChunksOnly ? null : books;
        completeCatalogSourceBooks = record.complete ? books : null;
        catalogSummaryReady = !record.legacy && record.complete && record.summary?.savedAt === record.savedAt;
        if (!record.legacy) lastCatalogWrites[record.complete ? 'completeCatalog' : 'hostBooks'] = { books, revision: 0 };
        status = 'loaded';
        scheduleLegacyCatalogChunkCompaction(store, record.legacyChunks);
        ingestMs = +(searchDiagNow() - ingestStartedAt).toFixed(1);
      }
    } catch (error) {
      status = 'error'; console.warn('[book-catalog] catalogue cache read failed', error);
    } finally {
      diagLog('catalogue_cache_read_complete', { status, loaded: status === 'loaded', hostBookCount: state.hostBooks.length,
        completeSnapshot: hostBooksCacheIsComplete, readMs, ingestMs, elapsedMs: +(searchDiagNow() - startedAt).toFixed(3) });
    }
  }

  function markHostBooksDirty(books = state.hostBooks, book = null) {
    if (!Array.isArray(books)) return;
    normalizedHostSnapshots.delete(books);
    hostBooksDirtyRevisions.set(books, (hostBooksDirtyRevisions.get(books) || 0) + 1);
    unfilteredSignatureCache.delete(books);
    if (catalogProviderStore && catalogStoreBooks === books) catalogProviderStore.dirty(book);
  }

  async function reconcileProviderSnapshots() {
    const { backend, store } = catalogStorageServices();
    const registry = await backend.transact(['catalogSourceRegistry'], values => ({ value: values.get('catalogSourceRegistry') }));
    let changed = false;
    for (const key of registry?.sources || []) {
      const local = store.sources.get(key);
      const pointerKey = BookCatalogRuntime.store.sourcePointerKey(key);
      const latest = await backend.transact([pointerKey], values => ({ value: values.get(pointerKey) }));
      if (!latest) {
        // A missing pointer means the source was cleared in another view.
        // Never resurrect a locally staged copy of that source.
        if (local?.baseRevision) throw BookCatalogRuntime.store.staleError('A provider was cleared in another view: ' + key);
        continue;
      }
      if (latest.revision === local?.baseRevision) continue;
      const saved = await store.read({ source: key });
      if (!saved) throw BookCatalogRuntime.store.staleError('Provider revision disappeared during reconciliation: ' + key);
      const result = await store.rebasePublished(key, saved.books, saved.descriptor);
      if (result.changed) {
        changed = true;
        diagLog('catalogue_source_rebased', { source: key, mode: result.mode, localChanges: result.localChanges || 0,
          persistedRevision: saved.descriptor.revision });
      }
    }
    if (changed) adoptProviderBooks(store);
    return changed;
  }

  let lastCatalogCacheWriteError = null;
  let catalogLargeSavePreflightDone = false;
  function catalogStorageQuotaError(error) {
    const text = [error?.name, error?.code, error?.message].map(value => String(value || '')).join(' ');
    return /QuotaExceededError|NS_ERROR_DOM_QUOTA_REACHED|quota|storage.*full|disk.*full|disk.*space/i.test(text);
  }

  async function writeCatalogCacheSnapshot({ books, complete }) {
    const recordKey = complete ? 'completeCatalog' : 'hostBooks', startedAt = searchDiagNow();
    let revision = hostBooksDirtyRevisions.get(books) || 0;
    const previous = lastCatalogWrites[recordKey];
    lastCatalogCacheWriteError = null;
    if (previous?.books === books && previous.revision === revision && hostCatalogSnapshotCommitted(books) && (!complete || catalogSummaryReady)) return true;
    const { coordinator } = catalogStorageServices();

    const attempt = async (forceCleanup = false) => {
      // Capture the current source state before acquiring the commit lease.
      // Reconciliation must see the dirty source to prevent a stale view from
      // overwriting a newer publication of that same provider.
      const store = await prepareCatalogProviderSources(books);
      return coordinator.run('commit', async fence => {
      if (state.hostBooks !== books) {
        lastCatalogCacheWriteError = 'Catalog changed before the save began';
        return false;
      }
      await reconcileProviderSnapshots();
      // Another view may have contributed a provider. Never discard it.
      books = state.hostBooks;
      adoptProviderBooks(store); books = state.hostBooks;
      revision = hostBooksDirtyRevisions.get(books) || 0;
      // Run under the exclusive commit lease. In particular, no other view
      // can be staging uncommitted chunks while we collect orphans.
      if (forceCleanup || (!catalogLargeSavePreflightDone && books.length >= 10000)) {
        if (!forceCleanup) catalogLargeSavePreflightDone = true;
        try {
          const removed = await store.collectGarbage({ graceMs: 0 });
          diagLog('catalogue_cache_preflight_cleanup', { removed, forceCleanup, bookCount: books.length });
        } catch (cleanupError) {
          // An unreadable old record should not block a potentially valid new
          // save. Do not remove anything unless reachability was proven.
          diagLog('catalogue_cache_preflight_cleanup_failed', { message: String(cleanupError?.message || cleanupError) });
        }
        await fence.assert();
      }
      const snapshot = hostCatalogSnapshotMetadata(books);
      const signature = await unfilteredViewSignature(books, '__host_catalogue__');
      const savedAt = hostBooksCacheSignature === signature && hostBooksCacheStamp || new Date().toISOString();
      const isCurrent = () => state.hostBooks === books && revision === (hostBooksDirtyRevisions.get(books) || 0);
      const result = await runCatalogHeavyTask('storage:commit', task => store.save({ complete, snapshot, signature, savedAt, fence, isCurrent, task }),
        { priority: 20, optional: false, isCurrent });
      if (!isCurrent()) {
        lastCatalogCacheWriteError = 'Catalog changed during the save';
        return false;
      }
      markHostCatalogSnapshotCommitted(books, snapshot);
      lastCatalogWrites[recordKey] = { books, revision };
      hostBooksCacheStamp = savedAt; hostBooksCacheSignature = signature;
      if (complete) { hostBooksCacheIsComplete = true; completeCatalogSourceBooks = books; catalogSummaryReady = true; }
      diagLog('catalogue_cache_write_complete', { recordKey, bookCount: books.length, written: result.written,
        storage: store.stats(), elapsedMs: +(searchDiagNow() - startedAt).toFixed(3) });
      if (result.written) scheduleCatalogGarbageCollection(store, coordinator);
      return true;
      }, { deduplicate: false });
    };

    let failure = null;
    try {
      return await attempt();
    } catch (error) {
      failure = error;
      if (catalogStorageQuotaError(error)) {
        // A previous failed publication may have consumed the remaining quota
        // with orphan chunks. Reclaim only chunks unreferenced by *all* live
        // manifests, and retry the same current snapshot exactly once.
        diagLog('catalogue_cache_quota_recovery', { recordKey, message: String(error?.message || error) });
        try {
          const result = await attempt(true);
          if (result) return true;
        } catch (retryError) { failure = retryError; }
      }
    }
    lastCatalogCacheWriteError = String(failure?.message || failure);
    diagLog('catalogue_cache_write_failed', { recordKey, bookCount: books.length,
      errorName: String(failure?.name || ''), errorCode: String(failure?.code || ''), message: lastCatalogCacheWriteError });
    console.warn('[book-catalog] catalogue cache write failed', failure);
    return false;
  }

  let catalogGarbageCollectionPromise = null;
  function scheduleCatalogGarbageCollection(store, coordinator) {
    if (catalogGarbageCollectionPromise) return;
    // Admit optional maintenance first, then release the CPU before acquiring
    // the cross-view lease. Holding CPU while waiting for a writer which itself
    // needs CPU would deadlock. Once fenced, its short commit phase completes.
    catalogGarbageCollectionPromise = runCatalogHeavyTask('storage:gc-admission', task => task.checkpoint(),
      { priority: 100, optional: true, isCurrent: () => store === catalogProviderStore })
      .then(() => coordinator.run('commit', () => {
        if (pluginSuspended || store !== catalogProviderStore) return 0;
        return runCatalogHeavyTask('storage:garbage', task => store.collectGarbage({ task }),
          { priority: 40, optional: false, isCurrent: () => store === catalogProviderStore });
      }, { deduplicate: false, waitMs: 0 }))
      .catch(() => {}).finally(() => { catalogGarbageCollectionPromise = null; });
  }

  // Before an explicit catalogue refresh, bring disposable external providers
  // to a *published* baseline. A prior interrupted import may have left only
  // uncommitted rows in memory, without a descriptor to rebase against.
  // This changes no persisted data and never touches the user's Otzaria books.
  async function alignExternalProviderBaselines({ onlyUnbased = false } = {}) {
    const store = await prepareCatalogProviderSources();
    const { backend, coordinator } = catalogStorageServices();
    return coordinator.run('commit', async fence => {
      let changed = false;
      for (const key of ['hebrewbooks', 'otzar', 'responsa']) {
        const local = store.sources.get(key);
        // A provider can have a durable pointer even when its rows are absent
        // from memory (e.g. after a partial startup/cache restore). Skipping
        // absent providers left the subsequent fresh scan without a baseline.
        const pointerKey = BookCatalogRuntime.store.sourcePointerKey(key);
        const latest = await backend.transact([pointerKey], values => ({ value: values.get(pointerKey) }));
        if (!latest) continue;
        if (local && latest.revision === local.baseRevision && (!local.dirty || local.baseBooks)) continue;
        if (onlyUnbased && local?.baseBooks) continue;
        const published = await store.read({ source: key });
        if (!published?.descriptor) continue;
        // There is no safe three-way merge without the original baseline.
        // For regenerated external catalogues, reload the last confirmed
        // snapshot before scanning again; do not pretend a partial import
        // was committed. Normal source refresh will fetch any newer rows.
        // External catalogue rows are re-fetched on an explicit refresh.
        // Their unpublished in-memory copy is disposable and may have no
        // common three-way baseline after an interrupted import. Restoring
        // the *published* source is safe; the loader immediately fetches the
        // requested fresh version. Never do this for personal/Otzaria books.
        store.replace(key, published.books, {
          complete: published.descriptor.complete, descriptor: published.descriptor
        });
        if (key === 'otzar') catalogSummaryReady = false;
        changed = true;
        diagLog('catalogue_provider_baseline_aligned', {
          provider: key, hadUnpublishedRows: Boolean(local?.dirty),
          publishedBooks: published.books.length
        });
      }
      if (changed) adoptProviderBooks(store);
      await fence.assert();
      return changed;
    }, { deduplicate: false });
  }

  async function withCatalogSourceRefresh(key, loader, options = {}) {
    const source = key === 'printing' ? 'otzaria' : key;
    const forceRefresh = options.forceRefresh === true;
    const store = await prepareCatalogProviderSources(), { backend, coordinator } = catalogStorageServices();
    const pointerKey = BookCatalogRuntime.store.sourcePointerKey(source);
    const before = await backend.transact([pointerKey], values => ({ value: values.get(pointerKey)?.revision || null }));
    return coordinator.run('source:' + source, async fence => {
      const latest = await backend.transact([pointerKey], values => ({ value: values.get(pointerKey)?.revision || null }));
      if (latest && (latest !== before || latest !== store.sources.get(source)?.baseRevision)) {
        const saved = await store.read({ source });
        if (saved?.descriptor) {
          // The previous implementation returned "shared" even on a user
          // requested full refresh, without calling the catalogue loader.
          // A complete external source is always regenerated by the loader.
          // Restore its last published baseline before reloading; a previous
          // interrupted import must not be treated as a common revision.
          // Never discard unsaved local Otzaria/personal-book metadata here.
          const regeneratedExternal = ['hebrewbooks', 'otzar', 'responsa'].includes(source);
          if (regeneratedExternal || !store.sources.get(source)?.dirty) {
            store.replace(source, saved.books, {
              complete: saved.descriptor.complete, descriptor: saved.descriptor
            });
            adoptProviderBooks(store);
          } else if (store.sources.get(source)?.baseBooks) {
            await store.rebasePublished(source, saved.books, saved.descriptor);
            adoptProviderBooks(store);
          }
          if (!forceRefresh && saved.descriptor.complete && !store.sources.get(source)?.dirty &&
              (source !== 'otzar' || saved.descriptor.formatRevision === OTZAR_DISPLAY_REVISION)) {
            if (source === 'otzar') catalogSummaryReady = false;
            // This exact source is already durable. Leave union publication to the queue.
            return { shared: true };
          }
        }
      }
      await fence.assert();
      let result;
      try { result = await loader(fence); } finally {
        if ([metadataRequestGate, databaseRequestGate, responsaRequestGate].some(gate => gate.stats().timedOutActive > 0))
          throw Object.assign(new Error('הבקשה הקודמת עדיין פעילה במארח'), { requestPending: true, code: 'catalog_request_pending' });
      }
      if (result === false || result?.cancelled || result?.skipped) return result;
      await fence.assert();
      const savedSource = store.sources.get(source);
      if (savedSource && !savedSource.complete) store.replace(source, savedSource.books, { complete: true });
      // Save only the source loaded by this operation. A native refresh must
      // never fail because an unrelated Otzar source has no baseline (or vice
      // versa). Keep the last complete manifest until queue-level publication.
      if (!await persistRefreshedCatalogSource(source)) {
        const detail = clean(lastCatalogCacheWriteError).slice(0, 190);
        throw new Error(`שמירת המאגר לא הושלמה; העותק הקודם נשמר${detail ? `: ${detail}` : ''}`);
      }
      return result;
    }, options);
  }

  function registerCatalogSnapshotUpdates() {
    if (catalogSnapshotChannel || typeof BroadcastChannel !== 'function') return;
    catalogSnapshotChannel = new BroadcastChannel('book-catalog-snapshots-v1');
    catalogSnapshotChannel.onmessage = () => {
      if (appRunMode === 'background') return;
      pendingStartupScan?.cancel();
      if (pluginSuspended) return; // Read the committed snapshot on resume.
      if (state.loading || foregroundStarting) sharedStartupUpdate = true;
      else void reloadSharedCatalogSnapshot();
    };
  }

  function reloadSharedCatalogSnapshot() {
    if (sharedCatalogReadPromise) return sharedCatalogReadPromise;
    if (state.loading || catalogQueueRunning || catalogRefreshInProgress || catalogExportRunning || catalogSourceCoordinator?.stats().running ||
        catalogProviderStore?.stats().dirtySources || (hostBooksCacheIsComplete && completeCatalogSourceBooks !== state.hostBooks)) return Promise.resolve(false);
    sharedCatalogReadPromise = (async () => {
      const { backend } = catalogStorageServices();
      const summary = await backend.transact(['catalogSummary'], values => ({ value: values.get('catalogSummary') }));
      if (summary?.resetRevision) {
        catalogHeavyScheduler.cancelWhere(key => String(key).includes('index'));
        catalogProviderStore = null; catalogStoreBooks = null; state.hostBooks = [];
        hostBooksCacheIsComplete = false; catalogSummaryReady = false; completeCatalogSourceBooks = null;
        lastCatalogWrites.hostBooks = lastCatalogWrites.completeCatalog = null;
        invalidateCatalogDerivedData();
        if (appRunMode !== 'background') { rebuildTypeFilter(); resetAndRender(); }
        return true;
      }
      if (!summary?.snapshot || summary.snapshot.revision === hostCatalogSnapshotMetadata().revision) return false;
      await loadCachedHostBooks(); invalidateCatalogDerivedData();
      if (appRunMode !== 'background') { rebuildTypeFilter(); resetAndRender(); }
      return true;
    })().catch(error => { console.debug('[book-catalog] shared snapshot unavailable', error); return false; })
      .finally(() => { sharedCatalogReadPromise = null; });
    return sharedCatalogReadPromise;
  }

  function isCompleteCatalogCacheCurrent(books) {
    const saved = lastCatalogWrites.completeCatalog;
    return hostBooksCacheIsComplete && hostCatalogSnapshotCommitted(books) && completeCatalogSourceBooks === books && saved?.books === books && saved.revision === (hostBooksDirtyRevisions.get(books) || 0);
  }

  // Persist the source that was actually refreshed. Do not make a local
  // source refresh also publish every unrelated dirty provider from this view.
  // The queue publishes the combined manifest after all selected sources have
  // been successfully saved; until then the previous complete snapshot stays
  // readable and unaffected.
  async function persistRefreshedCatalogSource(key) {
    const { store, coordinator } = catalogStorageServices();
    const source = store.sources.get(key);
    if (!source) return false;
    lastCatalogCacheWriteError = null;
    try {
      return await coordinator.run('commit', async fence => {
        const current = store.sources.get(key);
        if (current !== source) return false;
        const isCurrent = () => store.sources.get(key) === source;
        const saveSource = () => runCatalogHeavyTask('storage:source-commit:' + key,
          task => store.save({ sourceOnly: key, fence, isCurrent, task }),
          { priority: 20, optional: false, isCurrent });
        let result;
        try { result = await saveSource(); }
        catch (error) {
          if (!catalogStorageQuotaError(error) || !isCurrent()) throw error;
          // A provider-specific save needs the same safe quota recovery as
          // the full manifest. Only unreachable staged chunks are reclaimed.
          await store.collectGarbage({ graceMs: 0 });
          await fence.assert();
          result = await saveSource();
        }
        if (!isCurrent()) return false;
        diagLog('catalogue_source_cache_write_complete', {
          source: key, bookCount: source.books.length, written: result.written
        });
        return true;
      }, { deduplicate: false });
    } catch (error) {
      lastCatalogCacheWriteError = String(error?.message || error);
      diagLog('catalogue_source_cache_write_failed', {
        source: key, message: lastCatalogCacheWriteError,
        errorCode: String(error?.code || ''), errorName: String(error?.name || '')
      });
      console.warn('[book-catalog] failed to persist refreshed provider', key, error);
      return false;
    }
  }

  function persistHostBooksCache(books) {
    // Updating the current complete snapshot (e.g. a metadata checkpoint) also
    // updates the record startup actually reads, without a second payload copy.
    return catalogCacheWriter({ books, complete: hostBooksCacheIsComplete && completeCatalogSourceBooks === books });
  }

  function persistCompleteCatalogCache(books) {
    return catalogCacheWriter({ books, complete: true });
  }

  // A cached/partial view can contain a dirty native provider without the
  // immutable baseline needed to rebase it. Check before committing external
  // sources: the native book tree must be re-read rather than falsely treating
  // an unrelated cached provider as a common baseline.
  async function nativeProviderNeedsBaselineRecovery() {
    const store = await prepareCatalogProviderSources();
    const local = store.sources.get('otzaria');
    if (local && (!local.dirty || local.baseBooks)) return false;
    const { backend } = catalogStorageServices();
    const pointerKey = BookCatalogRuntime.store.sourcePointerKey('otzaria');
    const published = await backend.transact([pointerKey], values => ({ value: values.get(pointerKey) }));
    return Boolean(published?.revision);
  }

  async function loadHostBooks(options = {}) {
    const deferCommit = options.deferCommit === true;
    detailsEnrichmentGeneration += 1;
    if (!options.silent) showNotice('טוען את רשימת הספרים מאוצריא ברקע…');
    try {
      await withCatalogSourceRefresh('otzaria', async () => {
        const store = await prepareCatalogProviderSources();
        const previousBooks = store.sources.get('otzaria')?.books || [];
        if (options.refresh === true) options.refreshResult = unwrap(await sdkCall('library.refreshUserBooks')) || {};
        const books = await fetchLibraryBooks();
        if (!books.length && previousBooks.length)
          throw new Error('אוצריא החזירה ספרייה ריקה. העותק הקודם נשמר.');
        // Only a successful fresh SDK read may repair a native source with no
        // common published baseline. Preserve the last known good provider and
        // fill missing metadata first from that committed copy, then from the
        // interrupted local attempt. Never replace personal/native data with
        // an external catalog snapshot.
        let restoredBaseline = false;
        const local = store.sources.get('otzaria');
        if ((!local || (local.dirty && !local.baseBooks))) {
          const saved = await store.read({ source: 'otzaria' });
          if (saved?.descriptor) {
            if (!books.length && saved.books.length)
              throw new Error('Native library returned no books; previous saved catalogue was kept');
            store.replace('otzaria', saved.books, {
              complete: saved.descriptor.complete, descriptor: saved.descriptor
            });
            restoredBaseline = true;
            diagLog('catalogue_native_baseline_restored', {
              publishedRevision: saved.descriptor.revision,
              publishedBooks: saved.books.length, reloadedBooks: books.length
            });
          }
        }
        const persistedNativeBooks = store.sources.get('otzaria')?.books || [];
        // The common cold path has no former records. The usual refresh has
        // the same committed array in both references. Neither needs two
        // passes, two identity maps or two full array copies.
        let enriched = await mergeCachedHostMetadata(books, persistedNativeBooks);
        if (previousBooks !== persistedNativeBooks) enriched = await mergeCachedHostMetadata(enriched, previousBooks);
        const incoming = uniqueNativePages.has(enriched) ? enriched : await deduplicateBooksAsync(enriched);
        const changed = await store.compareAndReplace('otzaria', incoming, { complete: true });
        const adopted = (changed || restoredBaseline) && adoptProviderBooks(store);
        state.loading = false;
        const showHostNow = !deferCommit || !['otzar', 'responsa', 'hebrewbooks'].some(key => state.refreshSettings.sources[key]);
        if (showHostNow && appRunMode !== 'background' && adopted) { setCatalogLoadingStatus(false); rebuildTypeFilter(); render(); }
        return true;
      }, { forceRefresh: options.refresh === true || options.forceSourceReload === true });
      if (!deferCommit && appRunMode !== 'background') void scheduleCategoryPathEnrichment();
      return true;
    } catch (error) {
      console.error('[book-catalog] loading failed', error);
      const detail = clean(error?.message || error?.code).slice(0, 240);
      showNotice(`טעינת ספרי אוצריא נכשלה${detail ? `: ${detail}` : '.'}`, true);
      return false;
    }
  }

  async function mergeCachedHostMetadata(freshBooks, cachedBooks) {
    if (!cachedBooks.length || !freshBooks.length || freshBooks === cachedBooks) return freshBooks;
    const cachedByIdentity = new Map();
    let deadline = searchDiagNow() + 8, work = 0;
    const fields = ['author', 'additionalAuthors', 'topics', 'printingPlace', 'printingYear', 'generation', 'era', 'publisher', 'extraTitles'];
    // A refresh usually returns the same sequence. Prove the alignment
    // before skipping the identity map. All other layouts use the full map.
    let aligned = uniqueNativePages.has(freshBooks) && freshBooks.length === cachedBooks.length;
    if (aligned) for (let i = 0; i < freshBooks.length; i++) {
      if (freshBooks[i].bookUid !== cachedBooks[i].bookUid) { aligned = false; break; }
      if ((i & 4095) === 4095 && searchDiagNow() >= deadline) { await yieldCatalogThread(); deadline = searchDiagNow() + 8; }
    }
    if (!aligned) for (const book of cachedBooks) {
      cachedByIdentity.set(hostIdentityKey(book), book);
      if (++work % 128 === 0 && searchDiagNow() >= deadline) { await yieldCatalogThread(); deadline = searchDiagNow() + 8; }
    }
    for (let i = 0; i < freshBooks.length; i++) {
      const book = freshBooks[i];
      const cached = aligned ? cachedBooks[i] : cachedByIdentity.get(hostIdentityKey(book));
      if (cached) {
        for (const field of fields) if (!clean(book[field]) && clean(cached[field])) book[field] = cached[field];
        if (clean(cached._detailsFetchedAt)) book._detailsFetchedAt = clean(cached._detailsFetchedAt);
      }
      if (++work % 128 === 0 && searchDiagNow() >= deadline) { await yieldCatalogThread(); deadline = searchDiagNow() + 8; }
    }
    return freshBooks;
  }

  async function enrichAllBookMetadataInBackground() {
    if (standaloneMode || !window.Otzaria) return;
    const generation = ++detailsEnrichmentGeneration;
    const hostSnapshot = state.hostBooks;
    const allOtzariaBooks = hostSnapshot.filter(isOtzariaMetadataBook);
    const books = metadataRefreshCandidates(allOtzariaBooks, Date.now());
    const startedAt = Date.now();
    diagLog('metadata_enrichment_start', { candidates: books.length, otzariaBooks: allOtzariaBooks.length, cachedFresh: allOtzariaBooks.length - books.length, hostBooks: hostSnapshot.length });
    if (!books.length) return false;
    const progress = { done: 0, total: books.length };
    detailsEnrichmentProgress = progress;
    const isCurrent = () => generation === detailsEnrichmentGeneration && state.hostBooks === hostSnapshot;
    const clearProgress = () => { if (detailsEnrichmentProgress === progress) detailsEnrichmentProgress = null; };
    const publishProgress = () => {
      if (!isCurrent()) return;
      showNotice(`טוען פרטים נוספים של אוצריא… ${progress.done.toLocaleString('he-IL')}/${progress.total.toLocaleString('he-IL')} ספרים`);
      updateBackgroundStatusNotice();
    };
    publishProgress();
    let changed = false;
    let dirtyMetadata = false;
    let successful = 0;
    let failed = 0;
    let unavailable = 0;
    let retries = 0;
    let firstFailure = '';
    let metadataHostStalled = false;
    let checkpoints = 0;
    let checkpointMs = 0;
    let lastCheckpointAt = startedAt;
    let lastCheckpointDone = 0;
    let lastProgressAt = startedAt;
    let lastDiagnosticAt = startedAt;
    const fields = ['printingPlace', 'printingYear', 'author', 'additionalAuthors', 'topics', 'path', 'generation', 'era'];
    const applyDetails = (book, details) => {
      if (!details || typeof details !== 'object') { unavailable += 1; return; }
      const before = fields.map(field => clean(book[field]));
      applyBookDetails(book, details, false, true);
      book._detailsFetchedAt = new Date().toISOString();
      markHostBooksDirty(hostSnapshot, book);
      if (fields.some((field, i) => clean(book[field]) !== before[i])) {
        commitHostCatalogSnapshot(hostSnapshot, { orderChanged: false });
        changed = true;
        dirtyMetadata = true;
        editionGroupKeyCache.delete(book);
      }
      successful += 1;
    };
    const persistCheckpoint = async (final = false) => {
      if (!isCurrent()) return;
      const saveStartedAt = Date.now();
      if (dirtyMetadata) {
        // Only the display/catalogue signature is affected; the search indexes
        // retain their same-release, book-count validity rule.
        unfilteredSignatureCache.delete(hostSnapshot);
        dirtyMetadata = false;
      }
      // Startup prefers completeCatalog over hostBooks. Keep both existing
      // snapshots current so a restart cannot discard enrichment timestamps.
      if (hostBooksCacheIsComplete) await persistCompleteCatalogCache(hostSnapshot);
      else await persistHostBooksCache(hostSnapshot);
      checkpoints += 1;
      checkpointMs += Date.now() - saveStartedAt;
      lastCheckpointAt = Date.now();
      lastCheckpointDone = progress.done;
      diagLog('metadata_enrichment_checkpoint', { final, done: progress.done, total: progress.total, elapsedMs: Date.now() - saveStartedAt });
    };
    try {
      const first = await loadBookDetailsReliably(books[0]);
      if (!isCurrent()) { clearProgress(); return false; }
      retries += first.retries;
      applyDetails(books[0], first.details);
      progress.done = 1;
      publishProgress();
    } catch (error) {
      clearProgress();
      if (!isCurrent()) return false;
      const unsupported = isBookDetailsUnsupportedError(error);
      diagLog('metadata_enrichment_probe_failed', { unsupported, message: clean(error?.message || error).slice(0, 140), elapsedMs: Date.now() - startedAt });
      showNotice(unsupported ? 'הבנייה המותקנת של אוצריא אינה מספקת לתוסף את API פרטי הספר. יש להתקין בנייה הכוללת את library.getBookDetails.' : `בדיקת טעינת פרטי הספרייה נכשלה: ${clean(error?.message || error) || 'שגיאה לא ידועה'}.`, true);
      return false;
    }
    // Keep a bounded worker pool, adapting to failures/retries. Do not invent a
    // bulk SDK method or use an undocumented database schema.
    let index = 1;
    let concurrency = 4;
    let peakConcurrency = 1;
    while (index < books.length && isCurrent() && !metadataHostStalled) {
      await waitForCatalogExportIdle();
      if (!isCurrent()) { clearProgress(); return false; }
      const batch = books.slice(index, Math.min(index + 96, books.length));
      index += batch.length;
      let batchCursor = 0;
      let batchSignals = 0;
      const worker = async () => {
        while (isCurrent() && !metadataHostStalled) {
          const batchIndex = batchCursor++;
          if (batchIndex >= batch.length) return;
          const book = batch[batchIndex];
          try {
            const result = await loadBookDetailsReliably(book);
            if (!isCurrent()) return;
            retries += result.retries;
            batchSignals += result.retries;
            applyDetails(book, result.details);
          } catch (error) {
            if (!isCurrent()) return;
            failed += 1;
            if (error?.requestPending) metadataHostStalled = true;
            batchSignals += 3;
            if (!firstFailure) firstFailure = clean(error?.message || error).slice(0, 140);
            // Keep the first diagnostic error; a failing host must not flood logs.
            if (failed <= 3) console.warn('[book-catalog] background book metadata unavailable', clean(book.title), error);
          }
          progress.done += 1;
          const now = Date.now();
          if (progress.done === progress.total || now - lastProgressAt >= 350) {
            lastProgressAt = now;
            publishProgress();
          }
        }
      };
      const workers = Math.min(concurrency, batch.length);
      peakConcurrency = Math.max(peakConcurrency, workers);
      await Promise.all(Array.from({ length: workers }, worker));
      if (!isCurrent()) { clearProgress(); return false; }
      concurrency = nextMetadataConcurrency(concurrency, batch.length, batchSignals);
      const now = Date.now();
      if (now - lastDiagnosticAt >= 30000) {
        lastDiagnosticAt = now;
        diagLog('metadata_enrichment_progress', { done: progress.done, total: progress.total, successful, failed, unavailable, retries, concurrency, elapsedMs: now - startedAt });
      }
      // The existing snapshot is large (including external repositories). Never
      // queue a full serialization for every 500 books. Checkpoint infrequently,
      // and await it so concurrent writes cannot pile up or overwrite newer data.
      if (index < books.length && now - lastCheckpointAt >= 120000 && progress.done - lastCheckpointDone >= 1000) {
        await persistCheckpoint();
      }
      await delay(0);
    }
    if (!isCurrent()) { clearProgress(); return false; }
    if (changed) invalidateCatalogDerivedData();
    await persistCheckpoint(true);
    if (!isCurrent()) { clearProgress(); return false; }
    clearProgress();
    if (changed) rebuildTypeFilter();
    const cached = allOtzariaBooks.filter(book => clean(book._detailsFetchedAt)).length;
    const withPrintingData = allOtzariaBooks.filter(book => clean(book.printingPlace) || clean(book.printingYear)).length;
    const elapsedMs = Date.now() - startedAt;
    diagLog('metadata_enrichment_complete', { total: books.length, successful, failed, unavailable, retries, changed, peakConcurrency, checkpoints, checkpointMs, elapsedMs, booksPerSecond: elapsedMs > 0 ? Math.round(books.length * 1000 / elapsedMs) : null });
    if (metadataHostStalled) {
      showNotice('טעינת פרטי הספרים נעצרה: בקשות קודמות עדיין פעילות באוצריא. הפרטים שהתקבלו נשמרו; ניתן לרענן שוב לאחר שהמארח יסיים.', true);
      return changed;
    }
    showNotice(`טעינת פרטים נוספים של אוצריא הסתיימה: ${books.length.toLocaleString('he-IL')} ספרים נבדקו, ${cached.toLocaleString('he-IL')} פרטים התקבלו או היו במטמון, וב־${withPrintingData.toLocaleString('he-IL')} נמצאו פרטי מקום או שנת הדפסה${unavailable ? `; ל־${unavailable.toLocaleString('he-IL')} לא הוחזרו פרטים` : ''}${failed ? `; ${failed.toLocaleString('he-IL')} קריאות נכשלו${firstFailure ? ` (${firstFailure})` : ''}` : ''}.`);
    return true;
  }

  async function loadBookDetailsReliably(book, attempts = 3) {
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const details = await sdkCall('library.getBookDetails', bookIdentity(book));
        return { details: unwrap(details), retries: attempt };
      } catch (error) {
        lastError = error;
        // The timeout did not cancel the original host operation. Stop this
        // source instead of issuing another request for this or another book.
        if (error?.requestPending || isBookDetailsUnsupportedError(error) || attempt + 1 >= attempts) throw error;
      }
      await delay(150 * (attempt + 1) * (attempt + 1));
    }
    throw lastError || new Error('טעינת פרטי הספר נכשלה');
  }

  function nextMetadataConcurrency(current, attempted, failureSignals, maximum = 12) {
    if (attempted <= 0) return Math.max(1, current);
    const pressure = failureSignals / attempted;
    if (pressure >= 0.05) return Math.max(1, Math.floor(current / 2));
    if (failureSignals === 0) return Math.min(maximum, current + 2);
    return current;
  }

  function isOtzariaMetadataBook(book) {
    return book?.catalogSource === 'otzaria' && clean(book?.source).toLowerCase() !== 'external';
  }

  function metadataRefreshCandidates(books, now = Date.now()) {
    return books.filter(book => {
      if (!isOtzariaMetadataBook(book)) return false;
      const fetchedAt = Date.parse(book._detailsFetchedAt) || 0;
      return !fetchedAt || now - fetchedAt >= BOOK_DETAILS_MAX_AGE;
    });
  }

  function isBookDetailsUnsupportedError(error) {
    const message = clean(error?.message || error?.code || error).toLowerCase();
    return message.includes('unknown_method') || message.includes('unknown action') || message.includes('not supported') || message.includes('unsupported') || message.includes('requires app version') || message.includes('0.9.98');
  }

  function handleSettingsChanged(payload) {
    const externalKeys = new Set(['key-show-external-books', 'key-show-hebrew-books', 'key-show-otzar-hachochma']);
    if (!externalKeys.has(clean(payload?.key))) return;
    clearTimeout(externalSettingsTimer);
    externalSettingsTimer = setTimeout(reloadExternalCatalogues, 350);
  }

  async function reloadExternalCatalogues() {
    if (standaloneMode || state.loading || appRunMode !== 'background' || !state.refreshSettings.auto || backgroundStartupFinished) return;
    // Settings changes must never create a second parallel catalogue load.
    // Re-enter the same strict queue instead.
    if (catalogQueueRunning) return;
    startCatalogBackgroundQueue({ onlyMissing: !state.refreshSettings.auto });
  }

  function nativeRefreshCounts(previous, current) {
    const native = current.filter(book => catalogProviderKey(book) === 'otzaria');
    if (previous === current) return { count: native.length, added: 0 };
    const before = new Set(previous.filter(book => catalogProviderKey(book) === 'otzaria').map(hostIdentityKey));
    return { count: native.length, added: native.filter(book => !before.has(hostIdentityKey(book))).length };
  }

  async function refreshLibraries() {
    if (el.refreshLibraries.disabled || catalogRefreshInProgress) return;
    supersedeStartupScan();
    const previous = state.hostBooks;
    const previousCatalogueCount = combinedBooks().length;
    const previousCatalogueSnapshot = indexSnapshotMetadata(combinedBooks()).snapshot;
    catalogRefreshInProgress = true;
    await flushCatalogRestoreState();
    el.refreshLibraries.disabled = true;
    el.refreshLibraries.textContent = '↻ מרענן…';
    // Let the currently running cooperative index chunk stop before the manual
    // refresh touches persisted or in-memory index state.
    while (allIndexesWarmupRunning || shortSearchWarmupRunning) await delay(80);
    try {
      const selected = state.refreshSettings.sources;
      if (selected.otzaria) {
        const refreshOptions = { refresh: true };
        el.refreshLibraries.textContent = '↻ טוען אוצריא…';
        const loaded = await loadHostBooks(refreshOptions);
        const refreshResult = refreshOptions.refreshResult || {};
        if (!loaded) { state.hostBooks = previous; throw new Error('טעינת ספריית אוצריא נכשלה'); }
        const { count, added } = nativeRefreshCounts(previous, state.hostBooks);
        const scannedAdded = Number(refreshResult.addedBooks) || 0;
        const scannedUpdated = Number(refreshResult.updatedBooks) || 0;
        showNotice(`אוצריא נטען: ${count.toLocaleString('he-IL')} ספרים${added ? ` · ${added.toLocaleString('he-IL')} חדשים` : ''}${scannedAdded ? ` · ${scannedAdded.toLocaleString('he-IL')} קבצים נוספו` : ''}${scannedUpdated ? ` · ${scannedUpdated.toLocaleString('he-IL')} קבצים עודכנו` : ''}.`);
      }
      if (selected.otzaria || selected.otzar || selected.responsa || selected.hebrewbooks || selected.printing) {
        const result = await startCatalogBackgroundQueue();
        if (result?.reason === 'cache-commit-failed') throw new Error('שמירת הקטלוג לא הושלמה. העותק הקודם נשמר.');
        const failed = [...catalogSourceStatus.values()].filter(item => item.state === 'error');
        if (failed.length) showNotice(`הרענון הסתיים עם שגיאה: ${failed.map(item => `${item.label}: ${item.error}`).join(' · ')}`, true);
      }
      const refreshedCatalogueCount = combinedBooks().length;
      diagLog('manual_refresh_catalogue_counts', { previousHostBooks: previous.length, refreshedHostBooks: state.hostBooks.length, previousBookCount: previousCatalogueCount, refreshedBookCount: refreshedCatalogueCount });
      const catalogueCountChanged = !sameCatalogSnapshot(previousCatalogueSnapshot, indexSnapshotMetadata(combinedBooks()).snapshot);
      diagLog('manual_refresh_index_validation', { previousBookCount: previousCatalogueCount, refreshedBookCount: refreshedCatalogueCount, validation: 'snapshot-schema-normalization', pluginReleaseVersion: PLUGIN_RELEASE_VERSION, rebuildRequired: catalogueCountChanged });
      if (state.refreshSettings.indexesEnabled && catalogueCountChanged) {
        // Changed content or ordering invalidates author/topic snapshots. Search
        // and all configured field indexes are rebuilt once by the coordinated background
        // warm-up after this refresh releases its lock.
        for (const key of ['topics', 'authors']) {
          if (state.refreshSettings.indexes[key]) await buildAndPersistDerivedIndex(key, { force: true });
        }
      } else if (!selected.otzar && !selected.responsa && !selected.hebrewbooks && !selected.printing && !selected.otzaria) {
        showNotice('לא נבחרו מאגרים או אינדקסים לרענון.');
      }
      // Search/render is resumed after the refresh lock is released below.
    } catch (error) {
      state.hostBooks = previous;
      const detail = clean(error?.message || error?.code).slice(0, 180);
      showNotice(`רענון הספריות נכשל${detail ? `: ${detail}` : '.'}`, true);
    } finally {
      catalogRefreshInProgress = false;
      scheduleCatalogRestoreState();
      el.refreshLibraries.disabled = false;
      el.refreshLibraries.textContent = '↻ רענון ספריות';
      const currentBooks = combinedBooks();
      try {
        if (appliedSearchQuery.trim()) await ensureSearchIndexForSearch(++searchRunGeneration);
        else resetAndRender();
      } catch (error) {
        diagLog('manual_refresh_search_resume_failed', { message: String(error?.message || error) });
      }
      warmedAllIndexCatalogueSources.delete(currentBooks);
      warmedSearchCatalogueSources.delete(currentBooks);
      scheduleShortSearchWarmup();
    }
  }

  async function waitForCatalogExportIdle() {
    if (!catalogExportRunning) return;
    await new Promise(resolve => catalogExportWaiters.push(resolve));
  }

  function setCatalogExportRunning(running) {
    catalogExportRunning = running;
    if (!running) {
      while (catalogExportWaiters.length) catalogExportWaiters.shift()();
    }
  }

  function providerAlreadyDisplayed(provider) {
    const source = catalogProviderStore?.sources.get(provider);
    if (provider === 'otzar') return source?.descriptor?.complete === true && source.descriptor.formatRevision === OTZAR_DISPLAY_REVISION && source.formatRevision === OTZAR_DISPLAY_REVISION;
    if (source?.descriptor) return source.complete === true;
    const hasRows = state.hostBooks.some(book => book?.source === 'external' && clean(book?.external?.provider).toLowerCase() === provider);
    return hasRows;
  }

  // The boolean alone can outlive a host refresh. Identity proves that the
  // currently loaded physical source is the snapshot actually saved as complete.
  let completeCatalogSourceBooks = null;

  async function startCatalogBackgroundQueue(options = {}) {
    // A manual refresh is an explicit request for a new complete scan.
    // Do not return "already-running" as if it were a successful refresh.
    // Wait for the previous queue to finish and then actually run the loader.
    if (!options.onlyMissing && catalogQueueRunning) {
      diagLog('catalogue_manual_refresh_queued', { reason: 'previous-refresh-running' });
      while (catalogQueueRunning) await delay(100);
    }
    if (standaloneMode || !window.Otzaria || catalogQueueRunning) {
      const reason = standaloneMode ? 'standalone' : !window.Otzaria ? 'sdk-unavailable' : 'already-running';
      diagLog('catalogue_queue_skipped', { reason });
      return { status: 'skipped', reason, committed: false, rendered: false, snapshotChanged: false, snapshot: null };
    }
    const onlyMissing = options.onlyMissing === true;
    const generation = ++catalogQueueGeneration;
    const startedAt = searchDiagNow();
    const initialHostBooks = state.hostBooks;
    // A headless publisher needs the physical sources, never an additional
    // display array, folder overlays, or manual rows for the foreground.
    const queueSnapshot = () => appRunMode === 'background' ? state.hostBooks : combinedBooks();
    const initialSnapshot = queueSnapshot();
    const initialComplete = isCompleteCatalogCacheCurrent(initialHostBooks);
    const renderFirstAvailable = options.renderFirstAvailable === true;
    const result = {
      status: 'complete', reason: 'unchanged', committed: false, cacheCurrent: initialComplete,
      snapshotChanged: false, snapshot: initialSnapshot, rendered: false, renderedSnapshot: null,
      renderedViewKey: null, renderedGeneration: null, currentViewKey: unfilteredViewKey(),
      currentRenderGeneration: renderGeneration, plannedSources: [], completedSources: [], failedSources: [], metadataChanged: false
    };
    const isCurrent = () => generation === catalogQueueGeneration;
    const cancel = stage => {
      if (result.status !== 'cancelled') {
        result.status = 'cancelled'; result.reason = stage;
        diagLog('catalogue_queue_cancelled', { generation, stage, elapsedMs: +(searchDiagNow() - startedAt).toFixed(3), committed: result.committed });
      }
      return result;
    };
    const renderCurrentSnapshot = reason => {
      if (!isCurrent() || appRunMode === 'background') return false;
      const snapshot = combinedBooks(), viewKey = unfilteredViewKey();
      if (result.renderedSnapshot === snapshot && result.renderedViewKey === viewKey && result.renderedGeneration === renderGeneration) return false;
      setCatalogLoadingStatus(false);
      rebuildTypeFilter();
      render();
      result.rendered = true;
      result.renderedSnapshot = combinedBooks();
      result.renderedViewKey = unfilteredViewKey();
      result.renderedGeneration = renderGeneration;
      diagLog('catalogue_queue_view_requested', { generation, reason, catalogueBooks: result.renderedSnapshot.length, renderGeneration });
      return true;
    };
    catalogQueueRunning = true;
    catalogSourceStatus.clear();
    diagLog('catalogue_queue_start', { generation, onlyMissing, renderFirstAvailable, hostBooks: initialHostBooks.length, catalogueBooks: initialSnapshot.length, completeSnapshotCurrent: initialComplete });
    let firstAvailableCatalogueRendered = false;

    const runSource = async (key, label, loader) => {
      if (!isCurrent()) return { ok: false, cancelled: true };
      await waitForCatalogExportIdle();
      if (!isCurrent()) return { ok: false, cancelled: true };
      const sourceStartedAt = searchDiagNow();
      const sourceBefore = state.hostBooks;
      let sourceStatus = 'failed';
      let sourceError = null;
      catalogSourceStatus.set(key, { state: 'loading', label });
      updateBackgroundStatusNotice();
      diagLog('catalogue_queue_source_start', { generation, source: key, hostBooks: sourceBefore.length });
      try {
        const outcome = await withCatalogSourceRefresh(key, loader, { forceRefresh: !onlyMissing });
        if (!isCurrent() || outcome?.cancelled) { sourceStatus = 'cancelled'; return { ok: false, cancelled: true }; }
        if (outcome?.skipped) {
          sourceStatus = 'skipped';
          catalogSourceStatus.delete(key);
          updateBackgroundStatusNotice();
          return { ok: false, skipped: true };
        }
        if (outcome === false) {
          const error = new Error(`${label}: השלב לא הושלם`);
          error.code = 'source_incomplete';
          throw error;
        }
        sourceStatus = 'complete';
        result.completedSources.push(key);
        catalogSourceStatus.set(key, { state: 'done', label });
        updateBackgroundStatusNotice();
        return { ok: true };
      } catch (error) {
        if (!isCurrent()) { sourceStatus = 'cancelled'; return { ok: false, cancelled: true }; }
        console.warn(`[book-catalog] ${label} failed`, error);
        sourceError = formatSourceError(error);
        result.failedSources.push(key);
        catalogSourceStatus.set(key, { state: 'error', label, error: sourceError });
        updateBackgroundStatusNotice();
        // A source failure is isolated. It must never prevent later providers
        // or explicitly requested printing metadata from running.
        return { ok: false, error };
      } finally {
        diagLog('catalogue_queue_source_complete', { generation, source: key, status: sourceStatus, error: sourceError, snapshotChanged: sourceBefore !== state.hostBooks, hostBooks: state.hostBooks.length, elapsedMs: +(searchDiagNow() - sourceStartedAt).toFixed(3) });
      }
    };

    try {
      // A partial/legacy startup can load external rows while the native
      // source exists only as an immutable pointer. Rehydrate it from the
      // authoritative host tree once before any cross-source cache commit.
      if (state.refreshSettings.sources.otzaria && await nativeProviderNeedsBaselineRecovery()) {
        diagLog('catalogue_native_baseline_recovery_start', { generation });
        if (!await loadHostBooks({ silent: true, deferCommit: true, forceSourceReload: true }))
          throw new Error('Could not restore the native library baseline before external refresh');
        diagLog('catalogue_native_baseline_recovery_complete', { generation, hostBooks: state.hostBooks.length });
      }
      await alignExternalProviderBaselines({ onlyUnbased: onlyMissing });
      // Preserve the requested provider order. Existing complete providers are
      // skipped in onlyMissing mode; their snapshot must remain untouched.
      const tasks = [];
      const skippedSources = [];
      const planSource = (key, label, loader) => {
        if (!state.refreshSettings.sources[key]) { skippedSources.push({ source: key, reason: 'disabled' }); return; }
        if (onlyMissing && providerAlreadyDisplayed(key)) { skippedSources.push({ source: key, reason: 'already-present' }); return; }
        result.plannedSources.push(key);
        tasks.push(() => runSource(key, label, loader));
      };
      planSource('hebrewbooks', 'HebrewBooks', async () => {
        const books = await loadConfiguredExternalBooks(['hebrewbooks']);
        if (!isCurrent()) return { cancelled: true };
        if (!books.length) throw new Error('לא הוחזרו רשומות מ-HebrewBooks. בדוק שהמאגר החיצוני זמין ושהטבלה מכילה ספרים.');
        await mergeExternalProviderBooks('hebrewbooks', books, { renderNow: false, persist: false });
      });
      planSource('otzar', 'אוצר החכמה', async () => {
        const upgradeOnly = onlyMissing && catalogProviderStore?.sources.get('otzar')?.descriptor?.complete === true;
        const books = await loadConfiguredExternalBooks(['otzar'], { upgradeOnly });
        if (!isCurrent()) return { cancelled: true };
        if (upgradeOnly && books === null) return { skipped: true };
        if (!books.length) throw new Error('לא הוחזרו רשומות מאוצר החכמה. בדוק שהמאגר החיצוני זמין והגדרתו מופעלת.');
        await mergeExternalProviderBooks('otzar', books, { renderNow: false, persist: false, formatRevision: books.otzarDisplayRevision || null });
      });
      planSource('responsa', 'בר אילן', async () => {
        const books = await loadResponsaBooks();
        if (!isCurrent()) return { cancelled: true };
        if (books.length) {
          await mergeExternalProviderBooks('responsa', books, { renderNow: false, persist: false });
          await mergeResponsaIntoCatalog(books);
          if (!isCurrent()) return { cancelled: true };
          invalidateCatalogDerivedData();
        }
      });
      const shouldEnrichPrintingDetails = state.refreshSettings.sources.printing && !onlyMissing;
      diagLog('catalogue_queue_plan', { generation, plannedSources: [...result.plannedSources], skippedSources, printingPlanned: Boolean(shouldEnrichPrintingDetails), completeSnapshotCurrent: initialComplete });
      for (const runTask of tasks) {
        if (!isCurrent()) return cancel('before-provider');
        const outcome = await runTask();
        if (!isCurrent() || outcome.cancelled) return cancel('during-provider');
        if (renderFirstAvailable && !firstAvailableCatalogueRendered && outcome.ok && appRunMode !== 'background' &&
            (!initialComplete || combinedBooks() !== initialSnapshot || renderGeneration === 0)) {
          firstAvailableCatalogueRendered = renderCurrentSnapshot('first-available-source');
        }
      }
      if (!isCurrent()) return cancel('after-providers');
      const currentSnapshot = queueSnapshot();
      const needsCommit = !catalogSummaryReady || !isCompleteCatalogCacheCurrent(state.hostBooks);
      const snapshotChanged = currentSnapshot !== initialSnapshot;
      const commitReason = state.hostBooks !== initialHostBooks ? 'provider-snapshot-changed' : 'complete-cache-missing-or-stale';
      result.reason = needsCommit ? commitReason : shouldEnrichPrintingDetails ? 'metadata-only' : 'unchanged';

      // Prepare new/cold data before large cache writes. Provider merges already
      // invalidate derived data; a second unconditional invalidation here used
      // to cancel the correct first restore and leave a blank list until saving.
      if (snapshotChanged || !initialComplete || renderGeneration === 0) {
        renderCurrentSnapshot(snapshotChanged ? 'assembled-snapshot' : 'available-cache');
      }
      if (needsCommit) {
        const commitBooks = state.hostBooks;
        const commitStartedAt = searchDiagNow();
        diagLog('catalogue_queue_commit_start', { generation, reason: commitReason, hostBooks: commitBooks.length });
        const saved = await persistCompleteCatalogCache(commitBooks);
        // Persistence catches storage failures internally. The format marker is
        // published atomically with the source descriptor and complete manifest.
        result.committed = saved && isCompleteCatalogCacheCurrent(state.hostBooks);
        diagLog('catalogue_queue_commit_complete', { generation, reason: commitReason, hostBooks: commitBooks.length, committed: result.committed, elapsedMs: +(searchDiagNow() - commitStartedAt).toFixed(3) });
        if (!isCurrent()) return cancel('during-cache-commit');
        if (result.committed && state.hostBooks !== commitBooks) renderCurrentSnapshot('reconciled-source-snapshot');
        if (!result.committed) {
          // A successful provider query is not a completed refresh until the
          // complete catalog is durable. Never report "complete" in this case.
          result.status = 'failed';
          result.reason = 'cache-commit-failed';
          const detail = clean(lastCatalogCacheWriteError);
          diagLog('catalogue_queue_failed', { generation, reason: result.reason,
            message: detail || 'Complete catalog cache was not committed' });
          if (appRunMode !== 'background')
            showNotice(`רענון הספריות לא הושלם: השמירה נכשלה${detail ? `: ${detail.slice(0, 160)}` : ''}`, true);
        }
        if (appRunMode !== 'background') void scheduleCategoryPathEnrichment();
      } else {
        // In particular, onlyMissing + no providers leaves both the combined
        // reference and any in-flight first-display preparation intact.
        diagLog('catalogue_queue_no_change', { generation, reason: result.reason, hostBooks: state.hostBooks.length, catalogueBooks: currentSnapshot.length, plannedSources: result.plannedSources.length, skippedCacheWrites: 2, preservedSnapshot: !snapshotChanged });
      }
      updateBackgroundStatusNotice();

      // Printing-only refreshes still run, after a view has been requested.
      // A metadata helper owns its persistence/invalidation; do not duplicate it.
      if (shouldEnrichPrintingDetails) {
        if (!isCurrent()) return cancel('before-printing');
        await runSource('printing', 'פרטים נוספים של אוצריא', async () => {
          result.metadataChanged = Boolean(await enrichAllBookMetadataInBackground());
        });
        if (!isCurrent()) return cancel('during-printing');
        if (result.metadataChanged) renderCurrentSnapshot('metadata-changed');
        updateBackgroundStatusNotice();
      }
      if (result.failedSources.length && result.status === 'complete') {
        result.status = 'failed'; result.reason = 'provider-refresh-failed';
      }
      return result;
    } catch (error) {
      result.status = 'failed'; result.reason = 'unexpected-error';
      diagLog('catalogue_queue_failed', { generation, message: String(error?.message || error) });
      throw error;
    } finally {
      if (!isCurrent() && result.status !== 'failed') cancel('superseded');
      if (isCurrent()) {
        catalogQueueRunning = false;
        result.snapshot = queueSnapshot();
        result.snapshotChanged = result.snapshot !== initialSnapshot;
        result.cacheCurrent = isCompleteCatalogCacheCurrent(state.hostBooks);
        result.currentViewKey = unfilteredViewKey();
        result.currentRenderGeneration = renderGeneration;
      } else {
        result.snapshot = null;
        result.snapshotChanged = state.hostBooks !== initialHostBooks || (appRunMode !== 'background' && catalogDerivedCache.books !== initialSnapshot);
        result.cacheCurrent = isCompleteCatalogCacheCurrent(state.hostBooks);
        result.currentViewKey = null;
        result.currentRenderGeneration = renderGeneration;
      }
      diagLog('catalogue_queue_complete', { generation, status: result.status, reason: result.reason, committed: result.committed, cacheCurrent: result.cacheCurrent, rendered: result.rendered, renderedGeneration: result.renderedGeneration, currentRenderGeneration: result.currentRenderGeneration, snapshotChanged: result.snapshotChanged, plannedSources: result.plannedSources, completedSources: result.completedSources, failedSources: result.failedSources, metadataChanged: result.metadataChanged, elapsedMs: +(searchDiagNow() - startedAt).toFixed(3) });
      if (isCurrent()) {
        if (appRunMode === 'background') {
          try { await prepareCatalogIndexesInBackground(); }
          catch (error) { console.warn('[book-catalog] background index preparation failed', error); }
        }
        await finishBackgroundStartup();
      }
    }
  }

  function formatSourceError(error) {
    const code = clean(error?.code || error?.error?.code);
    const message = clean(error?.message || error?.error?.message || error);
    if (code && message && !message.includes(code)) return `${code}: ${message}`.slice(0, 220);
    return (message || code || 'שגיאה לא ידועה').slice(0, 220);
  }

  function updateBackgroundStatusNotice() {
    const statusEl = el.backgroundStatus;
    if (!statusEl) return;
    if (!catalogSourceStatus.size) {
      clearTimeout(backgroundStatusHideTimer);
      statusEl.classList.add('hidden');
      backgroundStatusSignature = '';
      return;
    }
    const parts = [...catalogSourceStatus.entries()].map(([key, status]) => {
      if (status.state === 'done') return `${status.label} ✓`;
      if (status.state === 'error') return `${status.label} ✕`;
      if (key === 'printing' && detailsEnrichmentProgress) return `${status.label}… ${detailsEnrichmentProgress.done.toLocaleString('he-IL')}/${detailsEnrichmentProgress.total.toLocaleString('he-IL')}`;
      if (key === 'responsa' && status.progress) return `${status.label}… ${status.progress.done.toLocaleString('he-IL')}/${status.progress.total.toLocaleString('he-IL')} ספרים`;
      return `${status.label}…`;
    });
    const text = `טעינה ברקע: ${parts.join(' · ')}`;
    const changed = text !== backgroundStatusSignature;
    statusEl.textContent = text;
    statusEl.classList.remove('hidden');
    statusEl.classList.toggle('error', [...catalogSourceStatus.values()].some(status => status.state === 'error'));
    if (changed) {
      backgroundStatusSignature = text;
      clearTimeout(backgroundStatusHideTimer);
      backgroundStatusHideTimer = setTimeout(() => {
        if (statusEl.textContent === backgroundStatusSignature) statusEl.classList.add('hidden');
      }, 60000);
    }
  }

  function displayBookCount(books) {
    return (books || []).length;
  }

  async function mergeExternalProviderBooks(provider, books, options = {}) {
    const { renderNow = true, persist = true } = options;
    if (!Array.isArray(books)) return false;
    const store = await prepareCatalogProviderSources();
    const previousFormat = store.sources.get(provider)?.formatRevision;
    const changed = await store.compareAndReplace(provider, deduplicateBooks(books), { complete: true,
      ...('formatRevision' in options ? { formatRevision: options.formatRevision } : {}) });
    // Even identical rows need a new atomic manifest when the migration marker changes.
    if (previousFormat !== store.sources.get(provider)?.formatRevision) catalogSummaryReady = false;
    if (changed) adoptProviderBooks(store);
    if (changed && renderNow) { rebuildTypeFilter(); render(); }
    if (persist) await persistHostBooksCache(state.hostBooks);
    return changed;
  }

  function responsaRequest(baseUrl, method, path, body, timeoutMs = 0) {
    const key = JSON.stringify([baseUrl, method, path, body]);
    return responsaRequestGate.run(key, () => performResponsaRequest(baseUrl, method, path, body), { timeoutMs });
  }

  async function performResponsaRequest(baseUrl, method, path, body) {
    let status = null;
    let text = '';
    const request = { url: `${baseUrl}${path}`, method };
    if (body !== undefined) {
      request.headers = { 'Content-Type': 'application/json' };
      request.body = JSON.stringify(body);
    }
    const chunks = await sdkCall('network.fetchStream', request);
    for await (const chunk of chunks) {
      if (chunk?.type === 'response') status = chunk.status;
      else if (chunk?.type === 'data') text += chunk.body || '';
    }
    let data = {};
    if (text) {
      try { data = JSON.parse(text); } catch (_) { throw new Error('שירות בר אילן החזיר תשובה לא תקינה'); }
    }
    if (status !== null && status >= 400) {
      const error = data?.error || {};
      const err = new Error(error.message || data?.message || `HTTP ${status}`);
      err.code = error.code || `http${status}`;
      throw err;
    }
    return data;
  }

  async function callWithInactivityRetry(label, fn, onActivity) {
    // Do not impose an inactivity deadline or restart an in-flight request.
    // Some catalogue operations legitimately take a long time; let the source finish.
    const result = await fn();
    if (onActivity) onActivity();
    return result;
  }

  let responsaDiscoveryPromise = null;
  function findResponsaService(maxAttempts = 3) {
    if (standaloneMode || !window.Otzaria) return Promise.resolve(null);
    if (responsaDiscoveryPromise) return responsaDiscoveryPromise;
    responsaDiscoveryPromise = discoverResponsaService(maxAttempts).finally(() => { responsaDiscoveryPromise = null; });
    return responsaDiscoveryPromise;
  }

  async function discoverResponsaService(maxAttempts) {
    const saved = Number(await safeStorageGet('responsa_service_port'));
    const savedValid = saved >= RESPONSA_FIRST_PORT && saved < RESPONSA_FIRST_PORT + RESPONSA_PORT_COUNT;
    const ports = Array.from({ length: RESPONSA_PORT_COUNT }, (_, i) => RESPONSA_FIRST_PORT + i);
    let responded = false;
    const probe = async port => {
      try {
        const health = await responsaRequest(`http://127.0.0.1:${port}`, 'GET', '/health', undefined, 3000);
        responded = true;
        return health?.service === RESPONSA_SERVICE_ID && Number(health?.apiVersion) === 1 ? port : null;
      } catch (error) {
        // An SDK timeout is not a cancelled network request. Do not fill up
        // the host with probes when its previous streams are still pending.
        if (error?.requestPending) throw error;
        return null;
      }
    };
    for (let attempt = 0; attempt < Math.max(1, Math.min(7, maxAttempts)); attempt++) {
      if (attempt) await delay(Math.min(8000, 1000 * (3 ** (attempt - 1))));
      if (savedValid) {
        const found = await probe(saved);
        if (found) return `http://127.0.0.1:${found}`;
      }
      const remaining = ports.filter(port => !savedValid || port !== saved);
      // Two probes at a time; there is no repeated 250ms scan of all ten ports.
      for (let i = 0; i < remaining.length; i += 2) {
        const results = await Promise.all(remaining.slice(i, i + 2).map(probe));
        const found = results.find(Boolean);
        if (found) {
          await safeStorageSet('responsa_service_port', found);
          return `http://127.0.0.1:${found}`;
        }
      }
    }
    const error = new Error(responded
      ? 'בר אילן: שירות הקטלוג עדיין אינו מוכן. ניתן להפעיל את השירות ולרענן שוב.'
      : 'בר אילן: שירות הקטלוג לא זוהה. ניתן להפעיל את השירות ולרענן שוב.');
    error.code = responded ? 'responsa_service_not_ready' : 'responsa_api_inactive';
    throw error;
  }

  async function loadResponsaBooks() {
    const base = await findResponsaService();
    if (!base) return [];
    try {
      showNotice('טוען נתוני בר אילן…');
      const exported = await callWithInactivityRetry('בר אילן /catalog/export', () => responsaRequest(base, 'GET', '/catalog/export', undefined, 30000));
      const rows = Array.isArray(exported?.books) ? exported.books : [];
      if (!rows.length) {
        const error = new Error('בר אילן: /catalog/export החזיר קטלוג ריק');
        error.code = 'responsa_catalog_empty';
        throw error;
      }

      const batchSize = 200; // Keep the service's established request size.
      const batches = [];
      for (let i = 0; i < rows.length; i += batchSize) {
        const keys = rows.slice(i, i + batchSize).map(row => String(row?.[0] ?? '')).filter(Boolean);
        if (keys.length) batches.push({ start: i, keys });
      }
      const pages = new Array(batches.length);
      let nextBatch = 0;
      let completedBooks = 0;
      const updateProgress = () => {
        const progress = { done: completedBooks, total: rows.length };
        const status = catalogSourceStatus.get('responsa');
        if (status?.state === 'loading') {
          status.progress = progress;
          updateBackgroundStatusNotice();
        }
        showNotice(`טוען בר אילן: ${completedBooks.toLocaleString('he-IL')} מתוך ${rows.length.toLocaleString('he-IL')} ספרים…`, false, true, 0);
      };
      updateProgress();

      // Fetch a few existing 200-key pages concurrently. This shortens the
      // round-trip wait while retaining the API's proven request shape and
      // preserving the original catalogue order when results are assembled.
      const workerCount = Math.min(3, batches.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (true) {
          const batchIndex = nextBatch++;
          if (batchIndex >= batches.length) return;
          const batch = batches[batchIndex];
          const payload = await callWithInactivityRetry(
            `בר אילן /catalog/books (${batch.start + 1}-${Math.min(batch.start + batchSize, rows.length)})`,
            () => responsaRequest(base, 'POST', '/catalog/books', { keys: batch.keys }, 30000)
          );
          const page = Array.isArray(payload?.results) ? payload.results.map(responsaRowToBook).filter(Boolean) : [];
          pages[batchIndex] = page;
          completedBooks += page.length;
          updateProgress();
        }
      });
      const workerResults = await Promise.allSettled(workers);
      const failedWorker = workerResults.find(result => result.status === 'rejected');
      if (failedWorker) throw failedWorker.reason;
      const results = pages.flat();
      // Report the actual number of valid catalogue records, which may be lower
      // than the export key count if the service omits or rejects individual rows.
      const status = catalogSourceStatus.get('responsa');
      if (status?.state === 'loading') {
        status.progress = { done: results.length, total: rows.length };
        updateBackgroundStatusNotice();
      }
      return results;
    } catch (error) {
      console.warn('[book-catalog] Responsa catalogue unavailable', error);
      throw error;
    }
  }

  function responsaRowToBook(row) {
    const key = clean(row?.key);
    const title = clean(row?.title);
    if (!key || !title) return null;
    const categoryPath = splitCatalogPath(row?.otzariaCategory);
    const category = categoryPath.main;
    const barIlanTopics = parseCatalogList(row?.topics);
    const topics = mergeTopicSources(category, [...categoryPath.additional, ...barIlanTopics]);
    return normalizeHostBook({
      id: numericId(key),
      bookId: `responsa:${key}`,
      title,
      author: clean(row?.author),
      topics,
      printingPlace: clean(row?.pubPlace),
      printingYear: clean(row?.pubDate),
      type: isResponsaPageImageBook(row) ? 'pdf' : 'text',
      source: 'external',
      external: { provider: 'responsa', id: key },
      repository: 'בר אילן',
      serialNumber: key,
      categoryPath: clean(row?.contextPath),
      _responsaKey: key,
      _responsaCategory: category,
      _responsaTopics: barIlanTopics,
      _responsaEdition: clean(row?.edition)
    });
  }

  function splitCatalogPath(value) {
    const parts = clean(value)
      .split(/\s*(?:\/|\\|>|›|»|→)\s*/u)
      .map(clean)
      .filter(Boolean);
    return { main: parts[0] || '', additional: parts.slice(1) };
  }

  function isResponsaPageImageBook(row) {
    const title = normalizeText(row?.title);
    const format = normalizeText([row?.format, row?.type, row?.fileType, row?.contentType, row?.bookType].filter(Boolean).join(' '));
    return /שס.*צורת הדף|צורת הדף.*שס/.test(title) || /pdf|image|page.?image|צורת הדף/.test(format);
  }

  function mergeTopicSources(mainCategory, additionalTopics) {
    const main = clean(mainCategory);
    const result = main ? [main] : [];
    const seen = new Set(result.map(canonicalTopicKey).filter(Boolean));
    for (const topic of additionalTopics || []) {
      const value = clean(topic);
      const key = canonicalTopicKey(value);
      if (!key || seen.has(key)) continue;
      // Keep Bar-Ilan's own topic metadata even when equivalent to the main category.
      seen.add(key);
      result.push(value);
    }
    return result.join(', ');
  }

  function equivalentTopic(a, b) {
    const normalizeForEquivalence = value => normalizeText(value)
      .replace(/\b(?:ספרי|ספרים|ספר|מסכת|מסכתא|חלק|פרק|סימן)\b/g, ' ')
      .replace(/\s+/g, ' ').trim();
    const x = normalizeForEquivalence(a);
    const y = normalizeForEquivalence(b);
    if (!x || !y) return false;
    if (x === y) return true;
    const tokens = value => new Set(normalizeForEquivalence(value).split(' ').filter(t => t.length > 1));
    const ax = tokens(a), by = tokens(b);
    if (!ax.size || ax.size !== by.size) return false;
    for (const token of ax) if (!by.has(token)) return false;
    return true;
  }

  async function mergeResponsaIntoCatalog(responsaBooks) {
    if (!responsaBooks.length) return;
    const byIdentity = new Map();
    for (const book of responsaBooks) {
      const key = `${normalizeText(book.title)}\u0000${normalizeAuthorKey(book.author)}`;
      if (key !== '\u0000') byIdentity.set(key, book);
    }
    let changed = false;
    for (const book of state.hostBooks) {
      if (book.source === 'external') continue;
      const key = `${normalizeText(book.title)}\u0000${normalizeAuthorKey(book.author)}`;
      const responsa = byIdentity.get(key);
      if (!responsa) continue;
      const existing = splitTopics(book.topics);
      const responsaMain = responsa._responsaCategory;
      const combined = [];
      const seen = new Set();
      const add = value => {
        const v = clean(value), k = canonicalTopicKey(v);
        if (!k || seen.has(k)) return;
        seen.add(k); combined.push(v);
      };
      if (responsaMain) add(responsaMain);
      existing.forEach(add);
      (responsa._responsaTopics || []).forEach(add);
      const nextTopics = combined.join(', ');
      if (book.topics === nextTopics && book._responsaKey === responsa._responsaKey && book._responsaCategory === responsaMain &&
          BookCatalogRuntime.sameStoredValue(book._responsaTopics, responsa._responsaTopics)) continue;
      changed = true; markHostBooksDirty(state.hostBooks, book);
      book.topics = combined.join(', ');
      book._responsaKey = responsa._responsaKey;
      book._responsaCategory = responsaMain;
      book._responsaTopics = responsa._responsaTopics;
    }
    if (changed) commitHostCatalogSnapshot(state.hostBooks, { orderChanged: false });
  }

  async function safeStorageGet(key) {
    try { return unwrap(await sdkCall('storage.get', { key })) ?? null; } catch (_) { return null; }
  }
  async function safeStorageSet(key, value) {
    try { await sdkCall('storage.set', { key, value }); } catch (_) {}
  }

  async function detectHebrewBooksPlugin() {
    hebrewBooksPluginInstalled = false;
    try {
      const installed = normalizeArray(unwrap(await sdkCall('plugin.listInstalled')));
      hebrewBooksPluginInstalled = installed.some(plugin =>
        clean(plugin?.pluginId).toLowerCase() === 'org.hebrewbooks2026.otzaria-search' && plugin?.enabled !== false
      );
    } catch (error) {
      console.warn('[book-catalog] HebrewBooks plugin detection failed', error);
    }
    return hebrewBooksPluginInstalled;
  }

  // MAINTENANCE GUARDRAIL: Do not change the loading behavior, settings checks,
  // schema requirements, paging, or merge path for Otzar HaChochma / HebrewBooks
  // unless the user explicitly requests a change whose purpose is to change how
  // those providers load. Bug fixes must preserve their established loading flow.
  // describeSource reports the permission policy, even when the installed
  // SQLite database predates the volume column. Check one value before a
  // full read. A NULL value is valid. Other failures must keep the old cache.
  async function otzarHasVolume(columns) {
    if (!columns?.has('volume')) return false;
    try {
      const probe = await readCatalogPart('database.query', {
        sourceId: 'external_catalog', from: { table: 'otzar_hahochma', alias: 'b' },
        select: [{ expr: 'b.volume', as: 'volume' }], limit: 1, rowFormat: 'object'
      });
      if (!Array.isArray(probe?.rows) || !probe.rows.length || !Object.hasOwn(probe.rows[0] || {}, 'volume'))
        throw new Error('לא ניתן לאמת את עמודת הכרך של אוצר החכמה. העותק הקודם נשמר.');
      return true;
    } catch (error) {
      if (/\bno such column:\s*["\x60\[]?(?:(?:b|otzar_hahochma)["\x60\]]?\s*\.\s*["\x60\[]?)?volume\b/i.test(error?.message)) return false;
      throw error;
    }
  }

  async function loadConfiguredExternalBooks(providerFilter = null, { upgradeOnly = false } = {}) {
    let showHebrewBooks = false;
    let showOtzar = false;
    try {
      const settings = unwrap(await sdkCall('settings.getMany', { keys: ['key-show-external-books', 'key-show-hebrew-books', 'key-show-otzar-hachochma'] })) || {};
      const showExternal = settings['key-show-external-books'] === true;
      showHebrewBooks = !providerFilter || providerFilter.includes('hebrewbooks');
      showOtzar = showExternal && settings['key-show-otzar-hachochma'] === true && (!providerFilter || providerFilter.includes('otzar'));
      if (!showHebrewBooks && !showOtzar) return [];
      let available = false;
      let readinessNoticeShown = false;
      while (!available) {
        try {
          const sourceInfo = unwrap(await sdkCall('database.listSources', undefined));
          available = normalizeArray(sourceInfo?.sources).some(source => source?.id === 'external_catalog' && source?.available === true);
        } catch (error) {
          // Source registration can race plugin startup. Keep waiting without
          // imposing a deadline or restarting an in-flight SDK request.
          console.debug('[book-catalog] waiting for external catalogue registration', error);
        }
        if (!available) {
          if (!readinessNoticeShown) {
            showNotice('ממתין להכנת הקטלוגים החיצוניים…');
            readinessNoticeShown = true;
          }
          await delay(250);
        }
      }
      const description = unwrap(await sdkCall('database.describeSource', { sourceId: 'external_catalog' }));
      const hebrewBooksColumns = catalogueTableColumns(description, 'hebrew_books');
      const otzarColumns = catalogueTableColumns(description, 'otzar_hahochma');
      if (showOtzar && otzarColumns && !await otzarHasVolume(otzarColumns)) {
        otzarColumns.delete('volume');
        // A complete pre-volume snapshot needs no new scan on an old host.
        // Leave its revision unset so the next supported host upgrades it.
        if (upgradeOnly) return null;
      }
      // MAINTENANCE RULE: Preserve HebrewBooks and Otzar HaChochma loading logic,
      // settings checks, paging, and merge behavior unless the user explicitly asks
      // for a change intended to alter how these providers load. Load HebrewBooks first.
      const requested = [
        ...(showHebrewBooks && hebrewBooksColumns?.has('id_book') && hebrewBooksColumns.has('title') ? [{ provider: 'hebrewbooks', load: () => loadExternalCatalogueWithRetry('hebrewbooks', () => loadHebrewBooksCatalogue(hebrewBooksColumns)) }] : []),
        ...(showOtzar && otzarColumns?.has('book_id') && otzarColumns.has('title') ? [{ provider: 'otzar', load: () => loadExternalCatalogueWithRetry('otzar', () => loadOtzarCatalogue(otzarColumns)) }] : [])
      ];
      if (!requested.length) return [];
      // MAINTENANCE: Load providers sequentially. HebrewBooks must finish before
      // Otzar HaChochma starts; do not parallelize these catalog loads.
      const books = [];
      const failures = [];
      for (const item of requested) {
        try {
          const loaded = await item.load();
          if (Array.isArray(loaded)) {
            // Do not spread a whole external catalogue into push(): Otzar can
            // return 160k+ books and exceed the engine's argument limit.
            // Append in bounded chunks while preserving the provider order.
            if (item.provider === 'otzar' && loaded.length && otzarColumns?.has('volume')) books.otzarDisplayRevision = OTZAR_DISPLAY_REVISION;
            const chunkSize = 1000;
            for (let offset = 0; offset < loaded.length; offset += chunkSize) {
              books.push(...loaded.slice(offset, offset + chunkSize));
            }
          }
          if (!Array.isArray(loaded) || loaded.length === 0) {
            failures.push({ provider: item.provider, error: new Error('המאגר החזיר 0 ספרים') });
          }
        } catch (error) {
          console.error(`[book-catalog] ${item.provider} catalogue failed`, error);
          failures.push({ provider: item.provider, error });
          // A failed first provider should not prevent attempting the next one,
          // but each provider is fully awaited before the next starts.
        }
      }
      if (failures.length && providerFilter && providerFilter.length === 1 && books.length === 0) {
        const failure = failures[0];
        const detail = clean(failure.error?.message || failure.error?.error?.message || failure.error?.code || failure.error);
        throw new Error(`${failure.provider === 'otzar' ? 'אוצר החכמה' : failure.provider === 'hebrewbooks' ? 'HebrewBooks' : failure.provider}: ${detail || 'שגיאה לא ידועה בטעינת המאגר'}`);
      }
      return books;
    } catch (error) {
      console.warn('[book-catalog] external catalogues unavailable', error);
      throw error;
    }
  }

  function catalogueTableColumns(description, tableName) {
    const tables = Array.isArray(description?.schema?.tables) ? description.schema.tables : [];
    const table = tables.find(item => clean(item?.name || item?.tableName) === tableName);
    if (!table || !Array.isArray(table.columns)) return null;
    // SDK builds may describe columns as strings or objects ({name, type, ...}).
    // Normalize both forms so newly exposed fields such as Otzar's `volume` are not missed.
    return new Set(table.columns.map(column => clean(
      typeof column === 'string' ? column : (column?.name || column?.columnName || column?.field)
    )).filter(Boolean));
  }

  async function sdkCallWithTimeout(method, params) {
    // Kept as a compatibility wrapper for existing call sites; intentionally no timeout.
    return await sdkCall(method, params);
  }

  function isDatabaseQueryTooLarge(error) {
    const code = clean(error?.code || error?.error?.code).toLowerCase();
    const message = clean(error?.message || error?.error?.message).toLowerCase();
    return code.includes('query_too_large') || message.includes('query_too_large') ||
      message.includes('result too large') || message.includes('query timeout') ||
      message.includes('database.query_timeout');
  }

  async function loadExternalCatalogueWithRetry(provider, loader) {
    // Despite the legacy name, do not restart a whole provider catalogue on delay/failure.
    // This avoids duplicate concurrent work and lets independent providers settle separately.
    return await loader();
  }

  async function queryCataloguePage(label, requestFactory, attempts = 6) {
    let lastError;
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        return unwrap(await sdkCall('database.query', requestFactory()));
      } catch (error) {
        lastError = error;
        if (error?.requestPending || isDatabaseQueryTooLarge(error) || attempt >= attempts) throw error;
        const waitMs = Math.min(8000, 500 * (2 ** (attempt - 1)));
        showNotice(`טעינת ${label} מתעכבת; ניסיון ${attempt + 1}/${attempts} בעוד ${Math.ceil(waitMs / 1000)} שניות…`);
        await delay(waitMs);
      }
    }
    throw lastError || new Error(`${label}: query failed`);
  }

  async function loadPagedExternalCatalogue(provider, label, table, idColumn, fields, columns, normalize) {
    const generation = catalogQueueGeneration;
    const previous = catalogProviderStore?.sources.get(provider)?.books || [];
    return BookCatalogRuntime.pages.load({ provider, previous, normalize, identity: hostIdentityKey,
      equals: BookCatalogRuntime.sameStoredValue, isTooLarge: isDatabaseQueryTooLarge,
      isCurrent: () => generation === catalogQueueGeneration, checkpoint: () => yieldCatalogThread(),
      onProgress: count => showNotice(`טוען את קטלוג ${label}… ${count.toLocaleString('he-IL')} ספרים`),
      onPage: measurement => diagLog('catalogue_page', measurement),
      queryPage: (cursor, limit) => queryCataloguePage(`${label} ${cursor}`, () => ({
        sourceId: 'external_catalog', from: { table, alias: 'b' },
        select: fields.filter(([column]) => columns.has(column)).map(([column, alias]) => ({ expr: `b.${column}`, as: alias })),
        where: { op: '>', left: `b.${idColumn}`, value: cursor }, orderBy: [{ expr: `b.${idColumn}`, direction: 'asc' }], limit, rowFormat: 'object'
      })),
      queryMaximum: async () => unwrap(await sdkCall('database.query', {
        sourceId: 'external_catalog', from: { table, alias: 'p' }, select: [{ expr: `p.${idColumn}`, as: 'id' }],
        orderBy: [{ expr: `p.${idColumn}`, direction: 'desc' }], limit: 1, rowFormat: 'object'
      }))
    });
  }

  async function loadHebrewBooksCatalogue(columns) {
    return loadPagedExternalCatalogue('hebrewbooks', 'HebrewBooks', 'hebrew_books', 'id_book', [
      ['id_book', 'id'], ['title', 'title'], ['author', 'author'], ['printing_place', 'printing_place'],
      ['printing_year', 'printing_year'], ['pub_date', 'pub_date'], ['tags', 'tags']
    ], columns, hebrewBooksRowToBook);
  }

  async function loadOtzarCatalogue(columns) {
    return loadPagedExternalCatalogue('otzar', 'אוצר החכמה', 'otzar_hahochma', 'book_id', [
      ['book_id', 'id'], ['title', 'title'], ['volume', 'volume'], ['authors', 'authors'], ['places', 'places'],
      ['from_year', 'from_year'], ['to_year', 'to_year'], ['subjects', 'subjects']
    ], columns, otzarRowToBook);
  }

  function parseCatalogList(value) {
    if (Array.isArray(value)) return value.map(item => clean(item?.name || item?.title || item)).filter(Boolean);
    const text = clean(value);
    if (!text) return [];
    // Plain author names and subjects are common. Avoid a thrown JSON
    // parse error for every unquoted value in a large provider page.
    if (text[0] === '[') {
      try {
        const parsed = JSON.parse(text);
        if (Array.isArray(parsed)) return parsed.map(item => clean(item?.name || item?.title || item)).filter(Boolean);
      } catch (_) { /* malformed arrays retain the plain-text fallback */ }
    }
    return /[,;|]/.test(text) ? text.split(/[,;|]+/).map(clean).filter(Boolean) : [text];
  }

  function hebrewBooksRowToBook(row) {
    return normalizeHostBook({
      id: row.id,
      bookId: row.title,
      title: row.title,
      author: row.author,
      topics: parseCatalogList(row.tags),
      printingPlace: row.printing_place,
      printingYear: clean(row.printing_year || row.pub_date),
      type: 'pdf',
      source: 'external',
      external: { provider: 'hebrewbooks', id: row.id },
      openLink: `https://beta.hebrewbooks.org/reader/reader.aspx?sfid=${encodeURIComponent(String(row.id))}`,
      categoryPath: 'HebrewBooks'
    });
  }

  function otzarRowToBook(row) {
    const authors = parseCatalogList(row.authors);
    // database.query exposes raw catalogue columns; the host's
    // ExternalLibraryBook.title joins the volume into its display title.
    // Mirror that constructor here, preserving the raw catalogTitle as bookId.
    const catalogTitle = clean(row.bookId || row.catalogTitle || row.title);
    const rawTitle = clean(row.title || row.name || catalogTitle);
    const volume = clean(row.volume ?? row.volume_name ?? row.part ?? row.volumeTitle ?? '');
    const displayTitle = volume && volume !== rawTitle && !rawTitle.endsWith(` – ${volume}`)
      ? `${rawTitle} – ${volume}` : rawTitle;
    return normalizeHostBook({
      id: row.id,
      bookId: catalogTitle,
      title: displayTitle,
      volume,
      author: authors[0] || '',
      additionalAuthors: authors.slice(1).join(', '),
      topics: parseCatalogList(row.subjects),
      printingPlace: parseCatalogList(row.places).join(', '),
      printingYear: catalogYearRange(row.from_year, row.to_year),
      type: 'pdf',
      source: 'external',
      external: { provider: 'otzar', id: row.id },
      categoryPath: 'אוצר החכמה'
    });
  }

  function catalogYearRange(fromYear, toYear) {
    const from = clean(fromYear), to = clean(toYear);
    if (!from) return to;
    if (!to || to === from) return from;
    return `${from}–${to}`;
  }

  async function scheduleCategoryPathEnrichment() {
    const books = state.hostBooks;
    if (!books.some(book => isOtzariaMetadataBook(book) && !book.path)) return;
    try {
      const changed = await enrichCategoryPaths(books);
      if (books !== state.hostBooks || !changed.length) return;
      for (const book of changed) markHostBooksDirty(books, book);
      commitHostCatalogSnapshot(books, { orderChanged: false });
      await persistHostBooksCache(books);
    } catch (error) { console.warn('[book-catalog] deferred category path enrichment failed', error); }
  }

  // The 0.9.98.3 SDK supports path + types, not offset/limit. Each type is
  // emitted by PluginBookIdentity.typeOf or DocumentFormat.isDocumentBook.
  // Unknown host versions use unfiltered branches so new formats cannot vanish.
  const nativeTypeGroups = [
    ['pdf'], ['text'], ['docx'], ['doc'],
    ['epub', 'docm', 'dotx', 'dotm', 'dot', 'wbk', 'xml', 'rtf', 'odt', 'html', 'htm', 'xhtml', 'external']
  ];
  async function readCatalogPart(method, params) {
    // Only retry an explicit refusal of a read. A timeout does not prove
    // that the host stopped constructing its reply.
    for (let attempt = 0; ; attempt++) {
      try {
        const response = await sdkCall(method, params);
        if (response?.success === false && response.error?.code)
          throw Object.assign(new Error(response.error.message || response.error.code), { code: response.error.code });
        return unwrap(response);
      } catch (error) {
        if (attempt >= 3 || error?.code !== 'error.rate_limited') throw error;
        nativeBridgeStats.rateLimitWaits++;
        await delay(120 * (2 ** attempt));
      }
    }
  }

  async function readNativeTree(path, includeBooks, types) {
    const stats = nativeBridgeStats, start = searchDiagNow();
    stats.treeRequests++;
    stats.peak = Math.max(stats.peak, ++stats.active);
    try {
      const payload = await readCatalogPart('library.getTree', { path, includeBooks, ...(types ? { types } : {}) });
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
          (includeBooks ? !Array.isArray(payload.books) : !Array.isArray(payload.categories))) {
        throw new Error('אוצריא לא החזירה ענף ספרייה תקין. העותק השמור נשמר.');
      }
      return payload;
    } finally {
      stats.active--;
      stats.slowestTreeMs = Math.max(stats.slowestTreeMs, Math.round(searchDiagNow() - start));
    }
  }

  function splitNativeBranch(category, rootOnly) {
    if (!/^0\.9\.98(?:\.3(?:[+-].*)?|\+99803)$/.test(hostVersion)) return false;
    if (rootOnly) return true;
    const title = clean(category.title || category.path?.split('/').pop());
    if (title === 'ספרים אישיים' || title === 'ספרים אישיים של אוצריא' || title === 'אישי') return true;
    // User folders can be merged into a regular branch. Count only until
    // the threshold so this decision does not require a second full walk.
    const pending = [category];
    let count = 0;
    while (pending.length) {
      for (const child of pending.pop().categories || []) {
        if (++count >= 64) return true;
        pending.push(child);
      }
    }
    return false;
  }

  // Development builds and older releases may report the same version. Probe
  // the actual method once. An interrupted page must never trigger a full tree.
  let nativePagingUnavailable = false;
  async function fetchLibraryBooks() {
    if (standaloneMode || nativePagingUnavailable) return fetchLibraryTreeBooks();
    const generation = catalogQueueGeneration;
    const checkCurrent = () => {
      if (catalogRestoreDisposed || generation !== catalogQueueGeneration)
        throw BookCatalogRuntime.work.abortError();
    };
    for (let attempt = 0; ; attempt++) {
      checkCurrent();
      try {
        const books = await fetchNativePages(checkCurrent);
        checkCurrent();
        if (books !== null) return books;
        nativePagingUnavailable = true;
        return fetchLibraryTreeBooks();
      } catch (error) {
        // A catalogue replacement invalidates even a pending first page.
        // Discard every row from the old snapshot and restart only once.
        if (error?.code !== 'error.invalid_params' || attempt) throw error;
        nativeBridgeStats.pageRestarts++;
        await yieldCatalogThread();
      }
    }
  }

  const uniqueNativePages = new WeakSet();
  async function fetchNativePages(checkCurrent) {
    const paths = new Map(), identities = new Set(), providerNames = new Map();
    let unique = true, nextYield = searchDiagNow() + 7;
    const stats = nativeBridgeStats, limit = 500;
    const books = [], seen = new Set();
    let cursor = null, attachedNames;
    // The native source includes official, personal and attached books. One
    // unfiltered cursor also covers personal PDFs on otherwise official shelves.
    do {
      checkCurrent();
      const start = searchDiagNow();
      stats.pageRequests++;
      stats.peak = Math.max(stats.peak, ++stats.active);
      let page;
      try {
        page = await readCatalogPart('library.getBooksPage', { limit, cursor });
      } catch (error) {
        if (cursor === null && error?.code === 'error.unknown_method') return null;
        throw error;
      } finally {
        stats.active--;
        stats.slowestPageMs = Math.max(stats.slowestPageMs, Math.round(searchDiagNow() - start));
      }
      checkCurrent();
      const rows = page?.books, next = page?.nextCursor;
      if (!Array.isArray(rows) || rows.length > limit ||
          (!rows.length && (cursor !== null || next !== null)) ||
          (next !== null && (typeof next !== 'string' || !next.trim() || seen.has(next)))) {
        throw new Error('אוצריא החזירה מנה לא תקינה של ספרים. העותק הקודם נשמר.');
      }
      if (next !== null) seen.add(next);
      stats.pageBooks += rows.length;
      stats.largestPageBooks = Math.max(stats.largestPageBooks, rows.length);
      for (const row of rows) {
        if (!row || typeof row.title !== 'string' || !row.bookUid ||
            typeof row.categoryPath !== 'string' || !row.categoryPath || !row.source)
          throw new Error('אוצריא החזירה פרטי ספר חלקיים. העותק הקודם נשמר.');
        const rawPath = row.categoryPath;
        let normalized = paths.get(rawPath);
        if (normalized === undefined) {
          normalized = normalizePath(rawPath);
          if (paths.size < 8192 && rawPath.length <= 1024) paths.set(rawPath, normalized);
        }
        const book = normalizeHostBook(row, [], '', normalized, providerNames);
        if (unique) {
          if (!book.bookUid || identities.has(book.bookUid)) unique = false;
          else identities.add(book.bookUid);
        }
        if (book.source === 'attached' && !book.attachedDatabase?.displayName) {
          // Unlike getTree, a flat page has no parent category titles.
          attachedNames ??= await readAttachedNames();
          checkCurrent();
          const slug = book.attachedDatabase?.slug;
          const displayName = attachedNames.get(slug);
          if (displayName) {
            book.attachedDatabase = { ...book.attachedDatabase, displayName, name: displayName };
            book.repository = displayName;
          }
        }
        books.push(book);
      }
      cursor = next;
      if (cursor !== null && searchDiagNow() >= nextYield) {
        await yieldCatalogThread();
        nextYield = searchDiagNow() + 7;
      }
    } while (cursor !== null);
    if (unique) uniqueNativePages.add(books);
    return books;
  }

  async function readAttachedNames() {
    const names = new Map();
    try {
      const databases = await readCatalogPart('library.listAttachedDatabases');
      if (Array.isArray(databases)) for (const db of databases) {
        const slug = clean(db?.slug), label = clean(db?.displayName);
        if (slug && label) names.set(slug, label);
      }
    } catch (error) {
      if (error?.code !== 'error.unknown_method') throw error;
    }
    return names;
  }

  async function fetchLibraryTreeBooks() {
    const root = await readNativeTree('/', false);
    const branches = root.categories.length ? root.categories : [root];
    const allBooks = [];
    for (const category of branches) {
      const path = category === root ? '/' : clean(category?.path);
      if (!path || (path === '/' && category !== root))
        throw new Error('נתיב קטגוריה חסר. העותק הקודם נשמר.');
      const groups = splitNativeBranch(category, category === root) ? nativeTypeGroups : [null];
      // Use the lightweight tree as the skeleton. A category can contain
      // BOTH books and folders. Leaf-only reads silently lose loose books.
      // Rejoin by path before resolving attached database names and walking
      // parent before children, even if the host pruned empty type branches.
      let tree, nodes;
      if (groups.length > 1) {
        nodes = new Map();
        const build = node => {
          const key = node === category ? path : node.path;
          if (!key || nodes.has(key)) throw new Error('מבנה הקטגוריות אינו חד־משמעי. העותק הקודם נשמר.');
          const copy = { ...node, path: key, books: [] };
          nodes.set(key, copy);
          copy.categories = (node.categories || []).map(build);
          return copy;
        };
        tree = build(category);
      }
      for (const types of groups) {
        if (catalogRestoreDisposed) throw BookCatalogRuntime.work.abortError();
        const requestStart = searchDiagNow();
        const payload = await readNativeTree(path, true, types);
        const roundTrip = searchDiagNow() - requestStart;
        let count = 0;
        if (!types) tree = payload;
        else {
          const stack = [payload];
          while (stack.length) {
            const part = stack.pop(), target = nodes.get(part === payload ? path : part.path);
            if (!target || !Array.isArray(part.books) || !Array.isArray(part.categories))
              throw new Error('מבנה הספרייה השתנה במהלך הטעינה. יש לרענן שוב.');
            for (const book of part.books) {
              if (!types.includes(book?.type)) throw new Error('אוצריא החזירה סוג ספר שונה מהסוג המבוקש.');
              target.books.push(book);
              if ((++count & 1023) === 0) await yieldCatalogThread();
            }
            for (const child of part.categories) stack.push(child);
          }
          nativeBridgeStats.treeBooks += count;
          nativeBridgeStats.largestTreeBooks = Math.max(nativeBridgeStats.largestTreeBooks, count);
        }
        // One native response at a time. Leave a turn for host input before
        // the next request, including when a type returned no matches.
        if (roundTrip >= 150) await delay(Math.min(150, Math.round(roundTrip / 5)));
        else await yieldCatalogThread();
      }
      const books = await extractBooks(tree, true);
      if (!nodes) {
        nativeBridgeStats.treeBooks += books.length;
        nativeBridgeStats.largestTreeBooks = Math.max(nativeBridgeStats.largestTreeBooks, books.length);
      }
      for (let i = 0; i < books.length; i++) {
        allBooks.push(books[i]);
        if ((i & 4095) === 4095) await yieldCatalogThread();
      }
      // Release the normalized branch's raw records before the next SDK call.
      tree = nodes = null;
    }
    return allBooks;
  }

  async function extractBooksFromSearch(payload) {
    const direct = normalizeArray(payload);
    if (direct.length) return direct.map(book => normalizeHostBook(book));
    return extractBooks(payload);
  }

  async function extractBooks(payload, consume = false) {
    const books = [];
    const attachedDisplayNames = new Map(), providerNames = new Map();
    const repeatedPath = {};
    const genericAttachedCategoryNames = new Set(['ספרים אישיים', 'ספרים אישיים של אוצריא', 'אישי']);
    let workSinceYield = 0, deadline = searchDiagNow() + 8;
    // Time-bound slices rather than a clamped timer every 400 cheap rows.
    // Keep the UI responsive when a book carries unusually heavy metadata.
    const yieldDuringTreeWalk = () => {
      if (++workSinceYield % 32 !== 0 || searchDiagNow() < deadline) return false;
      deadline = searchDiagNow() + 8;
      return true;
    };

    async function collectAttachedSources(category) {
      if (!category || typeof category !== 'object') return new Set();
      const result = new Set();
      const addBookSource = book => {
        const raw = clean(book?.source).toLowerCase();
        const slug = raw.startsWith('d:') ? clean(raw.slice(2)) : extractAttachedSlug(book);
        if (slug) result.add(slug);
      };
      for (const book of (Array.isArray(category.books) ? category.books : [])) {
        addBookSource(book);
        if (yieldDuringTreeWalk()) { await yieldCatalogThread(); deadline = searchDiagNow() + 8; }
      }
      for (const child of (Array.isArray(category.categories) ? category.categories : [])) {
        const childSources = await collectAttachedSources(child);
        childSources.forEach(slug => result.add(slug));
        if (yieldDuringTreeWalk()) { await yieldCatalogThread(); deadline = searchDiagNow() + 8; }
      }
      return result;
    }

    async function collectAttachedDisplayNames(category) {
      if (!category || typeof category !== 'object') return;
      const title = clean(category.title);
      const children = Array.isArray(category.categories) ? category.categories : [];
      // Resolve a database display name only from direct children of
      // Otzaria's personal-databases root. Descendant book categories (for
      // example "כתובים") must not overwrite the database's own display name.
      if (genericAttachedCategoryNames.has(title)) {
        for (const child of children) {
          const childSources = await collectAttachedSources(child);
          const childTitle = clean(child?.title);
          if (childSources.size === 1 && childTitle && !genericAttachedCategoryNames.has(childTitle)) {
            const slug = [...childSources][0];
            if (!attachedDisplayNames.has(slug)) attachedDisplayNames.set(slug, childTitle);
          }
          if (yieldDuringTreeWalk()) { await yieldCatalogThread(); deadline = searchDiagNow() + 8; }
        }
      }
      for (const child of children) {
        await collectAttachedDisplayNames(child);
        if (yieldDuringTreeWalk()) { await yieldCatalogThread(); deadline = searchDiagNow() + 8; }
      }
    }

    await collectAttachedDisplayNames(payload);

    async function walkCategory(category, inheritedSource = null, inheritedDatabase = null) {
      if (!category || typeof category !== 'object') return;
      const categoryPath = normalizePath(category.path);
      const categorySource = clean(category.source || category.bookSource || inheritedSource);
      const categoryDatabase = category.database && typeof category.database === 'object' ? category.database : (inheritedDatabase || null);
      const categoryBooks = Array.isArray(category.books) ? category.books : [];
      for (const book of categoryBooks) {
        if (!book || typeof book !== 'object') continue;
        const inheritSource = !book.source && categorySource && !Object.hasOwn(book, 'source');
        const inheritDatabase = categoryDatabase && !Object.hasOwn(book, '_database');
        const inheritPath = categoryPath && !Object.hasOwn(book, 'categoryPath');
        const input = inheritSource || inheritDatabase ? {
          ...(inheritSource ? { source: categorySource } : {}),
          ...(inheritDatabase ? { _database: categoryDatabase } : {}), ...book
        } : book;
        const normalized = normalizeHostBook(input, [], inheritPath ? categoryPath : '', undefined, providerNames, repeatedPath);
        if (normalized.source === 'attached') {
          const slug = extractAttachedSlug(normalized) || clean(normalized.attachedDatabase?.slug);
          const officialDisplayName = clean(
            normalized.attachedDatabase?.displayName ||
            normalized.attachedDatabase?.name ||
            normalized.attachedDatabase?.label ||
            normalized.attachedDatabase?.libraryName
          );
          const treeDisplayName = slug ? attachedDisplayNames.get(slug) : '';
          const displayName = officialDisplayName || treeDisplayName;
          if (displayName) {
            normalized.attachedDatabase = { ...(normalized.attachedDatabase || {}), slug, displayName, name: displayName };
            normalized.repository = displayName;
          }
        }
        books.push(normalized);
        if (yieldDuringTreeWalk()) { await yieldCatalogThread(); deadline = searchDiagNow() + 8; }
      }
      if (consume) category.books = [];
      const children = Array.isArray(category.categories) ? category.categories : [];
      for (const child of children) {
        await walkCategory(child, categorySource, categoryDatabase);
        if (yieldDuringTreeWalk()) { await yieldCatalogThread(); deadline = searchDiagNow() + 8; }
      }
    }
    await walkCategory(payload);
    return books;
  }

  function isEmptyLibraryTree(value) { return Array.isArray(value?.categories) && Array.isArray(value?.books) && value.categories.length === 0 && value.books.length === 0; }

  function deduplicateBooks(books) {
    const result = new Map();
    books.forEach(book => {
      const key = book.bookUid || `${book.source}:${book.id ?? ''}:${book.type}:${book.bookId}`;
      if (!result.has(key)) result.set(key, book);
    });
    return [...result.values()];
  }

  async function deduplicateBooksAsync(books) {
    const seen = new Set();
    let result = null, deadline = searchDiagNow() + 8;
    for (let i = 0; i < books.length; i++) {
      const book = books[i], key = book.bookUid || `${book.source}:${book.id ?? ''}:${book.type}:${book.bookId}`;
      if (seen.has(key)) result ??= books.slice(0, i);
      else { seen.add(key); if (result) result.push(book); }
      if ((i & 127) === 127 && searchDiagNow() >= deadline) { await yieldCatalogThread(); deadline = searchDiagNow() + 8; }
    }
    return result || books;
  }

  async function enrichCategoryPaths(books) {
    const changed = [];
    let batch = [];
    const resolve = async () => {
      const pending = batch;
      batch = [];
      nativeBridgeStats.pathRequests++;
      nativeBridgeStats.largestPathBatch = Math.max(nativeBridgeStats.largestPathBatch, pending.length);
      const paths = await readCatalogPart('library.resolveCategoryPaths', { ids: pending.map(book => book.id) });
      if (!Array.isArray(paths) || paths.length !== pending.length) return false;
      for (let index = 0; index < pending.length; index++) {
        const book = pending[index], normalized = normalizePath(paths[index]);
        if (normalized && !book.path) { book.path = normalized; changed.push(book); }
      }
      return true;
    };
    try {
      for (const book of books) {
        if (!isOtzariaMetadataBook(book) || book.path || book.id == null) continue;
        batch.push(book);
        if (batch.length === 512) {
          if (!await resolve()) return changed;
          await yieldCatalogThread();
          if (catalogRestoreDisposed || (state.hostBooks.length && books !== state.hostBooks)) return changed;
        }
      }
      if (batch.length) await resolve();
    } catch (error) { console.warn('[book-catalog] category path resolution failed', error); }
    return changed;
  }

  function allowStartupMigration(rows) {
    if (rows.length > 128) return false;
    // Bound individual fields before encoding, including a single huge note.
    let units = 0;
    for (const row of rows) {
      for (const value of Object.values(row)) {
        if (typeof value === 'string') units += value.length;
        if (units > 32768) return false;
      }
    }
    return new TextEncoder().encode(JSON.stringify(rows)).length <= 48 * 1024;
  }

  // A broken response is never equivalent to a new, empty catalogue.
  async function readManualSource() {
    const raw = unwrap(await sdkCall('storage.get', { key: STORAGE_KEY }));
    const rows = raw === null ? [] : Array.isArray(raw) ? raw :
      raw && (raw.version == null || raw.version === 1 || raw.version === 2)
        ? raw.books ?? raw.items ?? raw.results ?? raw.matches : null;
    if (!Array.isArray(rows)) throw manualProblem('לא ניתן לקרוא את רשימת הספרים הידניים. לא בוצעה החלפה.');
    return { raw, rows };
  }

  function manualProblem(message) {
    return Object.assign(new Error(message), { manualMessage: message });
  }

  async function normalizedManualRows(records) {
    const result = [];
    for (let i = 0; i < records.length; i++) {
      const row = records[i];
      if (!row || typeof row !== 'object' || Array.isArray(row) ||
          (!clean(row.title) && !clean(row.targetHostKey))) {
        throw manualProblem('נמצאה רשומה ידנית לא תקינה. הרשימה המקורית נשמרה.');
      }
      result.push(normalizeManualBook(row));
      if ((i & 255) === 255) await yieldCatalogThread();
    }
    return result;
  }

  async function loadManualBooks() {
    try {
      const { raw: data, rows: records } = await readManualSource();
      nativeBridgeStats.manualRecords = records.length;
      const normalized = await normalizedManualRows(records);
      state.manualBooks = normalized;
      savedManualSnapshot = validCatalogSnapshotMetadata(data?.snapshot) ? Object.freeze({ ...data.snapshot }) : manualCatalogSnapshotMetadata(state.manualBooks);
      manualCatalogSnapshots.set(state.manualBooks, savedManualSnapshot);
      // Keep a single independent baseline when the stored format already
      // matches the normalised records. Legacy rows may need generated IDs.
      savedManualPayload = data?.version === 2 && validCatalogSnapshotMetadata(data.snapshot)
        ? records : normalized.map(book => ({ ...book }));
      manualBaseline = data;
      manualReadReady = true;
      if (!validCatalogSnapshotMetadata(data?.snapshot) && !allowStartupMigration(state.manualBooks)) {
        nativeBridgeStats.deferredMigration = true;
      } else if (!validCatalogSnapshotMetadata(data?.snapshot) && state.manualBooks.length) {
        try { await persistManualBooks(state.manualBooks); }
        catch (error) { console.warn('[book-catalog] manual snapshot migration deferred', error); }
      }
      return true;
    } catch (error) {
      manualReadReady = false;
      console.warn('[book-catalog] manual storage read failed', error);
      showNotice('קריאת הספרים הידניים נכשלה. בשמירה הבאה ננסה לקרוא אותם שוב לפני כתיבה.', true);
      return false;
    }
  }

  async function loadRepositoryVisibility() {
    try {
      const data = unwrap(await sdkCall('storage.get', { key: REPOSITORY_VISIBILITY_KEY }));
      state.hiddenRepositories = new Set(normalizeArray(data).map(clean).filter(Boolean));
    } catch (error) {
      console.warn('[book-catalog] repository visibility read failed', error);
      state.hiddenRepositories = new Set();
    }
  }

  async function persistRepositoryVisibility() {
    const response = await sdkCall('storage.set', { key: REPOSITORY_VISIBILITY_KEY, value: [...state.hiddenRepositories] });
    if (response?.success === false) throw new Error(response?.error?.message || 'storage.set failed');
  }

  async function loadRepositoryOrder() {
    try {
      const data = unwrap(await sdkCall('storage.get', { key: REPOSITORY_ORDER_KEY }));
      state.repositoryOrder = [...new Set(normalizeArray(data).map(clean).filter(Boolean))];
    } catch (error) {
      console.warn('[book-catalog] repository order read failed', error);
      state.repositoryOrder = [];
    }
  }

  async function persistRepositoryOrder() {
    try { await sdkCall('storage.set', { key: REPOSITORY_ORDER_KEY, value: state.repositoryOrder }); }
    catch (error) { console.warn('[book-catalog] repository order save failed', error); }
  }

  async function loadColumnVisibility() {
    try {
      const data = unwrap(await sdkCall('storage.get', { key: COLUMN_VISIBILITY_KEY }));
      state.hiddenColumns = new Set(normalizeArray(data).map(clean).filter(Boolean));
    } catch (error) {
      console.warn('[book-catalog] column visibility read failed', error);
      state.hiddenColumns = new Set();
    }
  }

  async function persistColumnVisibility() {
    const response = await sdkCall('storage.set', { key: COLUMN_VISIBILITY_KEY, value: [...state.hiddenColumns] });
    if (response?.success === false) throw new Error(response?.error?.message || 'storage.set failed');
  }

  async function loadColumnOrder() {
    try {
      const data = unwrap(await sdkCall('storage.get', { key: COLUMN_ORDER_KEY }));
      const valid = new Set(columnDefinitions().map(column => column.key));
      const stored = normalizeArray(data).map(clean).filter(key => valid.has(key));
      state.columnOrder = [...new Set([...stored, ...columnDefinitions().map(column => column.key)])];
    } catch (error) {
      console.warn('[book-catalog] column order read failed', error);
      state.columnOrder = columnDefinitions().map(column => column.key);
    }
  }

  async function persistColumnOrder() {
    try { await sdkCall('storage.set', { key: COLUMN_ORDER_KEY, value: state.columnOrder }); }
    catch (error) { console.warn('[book-catalog] column order save failed', error); }
  }

  async function loadColumnWidths() {
    try {
      const data = unwrap(await sdkCall('storage.get', { key: COLUMN_WIDTHS_KEY }));
      const value = data?.value && typeof data.value === 'object' ? data.value : data;
      state.columnWidths = Object.fromEntries(Object.entries(value || {}).filter(([key, width]) => columnDefinitions().some(column => column.key === key) && Number(width) >= 70 && Number(width) <= 600).map(([key, width]) => [key, Number(width)]));
    } catch (error) { console.warn('[book-catalog] column widths read failed', error); state.columnWidths = {}; }
  }
  async function persistColumnWidths() {
    try { await sdkCall('storage.set', { key: COLUMN_WIDTHS_KEY, value: state.columnWidths }); }
    catch (error) { console.warn('[book-catalog] column widths save failed', error); }
  }
  async function loadPageZoom() {
    try {
      const data = unwrap(await sdkCall('storage.get', { key: PAGE_ZOOM_KEY }));
      const value = Number(data?.value ?? data);
      if (value >= 0.6 && value <= 1.6) state.pageZoom = value;
    } catch (error) { console.warn('[book-catalog] page zoom read failed', error); }
    applyPageZoom();
  }
  function applyPageZoom() {
    document.documentElement.style.setProperty('--catalog-zoom', String(state.pageZoom));
    if (el.zoomValue) el.zoomValue.value = `${Math.round(state.pageZoom * 100)}%`;
    if (el.zoomOut) el.zoomOut.disabled = state.pageZoom <= 0.6;
    if (el.zoomIn) el.zoomIn.disabled = state.pageZoom >= 1.6;
    invalidateCatalogGeometry('zoom');
    applyCatalogGridTemplate(renderedColumns); scheduleStickyHeader();
    catalogWindowStart = -1; catalogWindowEnd = -1;
    paintCatalogWindow();
    [el.authorBookList, el.topicBookList, el.editionBookList].forEach(container => relatedListViews.get(container)?.refresh());
  }
  function setCatalogZoom(value, announce = false, persist = true) {
    const next = Math.min(1.6, Math.max(0.6, Math.round(Number(value) * 100) / 100));
    if (!Number.isFinite(next) || next === state.pageZoom) return;
    state.pageZoom = next; applyPageZoom();
    if (persist) scheduleZoomPersistence();
    if (announce) showNotice(`גודל הקטלוג: ${Math.round(next * 100)}%`);
  }
  function applyTypedCatalogZoom() {
    const percent = Number(String(el.zoomValue.value).replace(/[%٪\s]/g, ''));
    if (!Number.isFinite(percent)) { applyPageZoom(); return; }
    setCatalogZoom(percent / 100, true);
    applyPageZoom();
  }
  function scheduleZoomPersistence() {
    clearTimeout(zoomPersistTimer);
    zoomPersistTimer = setTimeout(() => sdkCall('storage.set', { key: PAGE_ZOOM_KEY, value: state.pageZoom }).catch(error => console.warn('[book-catalog] page zoom save failed', error)), 180);
  }
  function changePageZoomWithWheel(event) {
    if (!event.ctrlKey) return;
    event.preventDefault();
    setCatalogZoom(nextPageZoom(state.pageZoom, event.deltaY), false);
  }
  function nextPageZoom(current, deltaY) { return Math.min(1.6, Math.max(0.6, Math.round((current + (deltaY < 0 ? 0.1 : -0.1)) * 10) / 10)); }
  function touchDistance() {
    const points = [...catalogTouches.values()];
    return points.length < 2 ? 0 : Math.hypot(points[0].x - points[1].x, points[0].y - points[1].y);
  }
  function beginCatalogPinch(event) {
    if (event.pointerType !== 'touch') return;
    catalogTouches.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (catalogTouches.size === 2) { pinchStartDistance = touchDistance(); pinchStartZoom = state.pageZoom; horizontalDrag = null; }
  }
  function moveCatalogPinch(event) {
    if (!catalogTouches.has(event.pointerId)) return;
    catalogTouches.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (catalogTouches.size < 2 || !pinchStartDistance) return;
    event.preventDefault();
    setCatalogZoom(pinchStartZoom * touchDistance() / pinchStartDistance, false, false);
  }
  function endCatalogPinch(event) {
    if (!catalogTouches.delete(event.pointerId)) return;
    if (catalogTouches.size < 2) { pinchStartDistance = 0; scheduleZoomPersistence(); }
  }
  function beginGestureZoom(event) { event.preventDefault(); pinchStartZoom = state.pageZoom; }
  function changeGestureZoom(event) { event.preventDefault(); setCatalogZoom(pinchStartZoom * Number(event.scale || 1), false, false); }
  function endGestureZoom(event) { event.preventDefault(); scheduleZoomPersistence(); }

  async function loadSortPreference() {
    try {
      const data = unwrap(await sdkCall('storage.get', { key: SORT_PREFERENCE_KEY }));
      const value = data?.value && typeof data.value === 'object' ? data.value : data;
      if (columnDefinitions().some(column => column.key === value?.key)) state.sortKey = value.key;
      if (value?.direction === 'asc' || value?.direction === 'desc') state.sortDirection = value.direction;
    } catch (error) { console.warn('[book-catalog] sort preference read failed', error); }
  }

  async function persistSortPreference() {
    try { await sdkCall('storage.set', { key: SORT_PREFERENCE_KEY, value: { key: state.sortKey, direction: state.sortDirection } }); }
    catch (error) { console.warn('[book-catalog] sort preference save failed', error); }
  }

  // Claims are shared by isolated WebViews. A challenger never writes the
  // records until it can observe its own key as the sole active writer.
  async function withManualWriter(persist) {
    if (standaloneMode) {
      if (!navigator.locks?.request) throw manualProblem('נדרשת תמיכה בנעילת האחסון כדי לשמור בבטחה.');
      return navigator.locks.request(STORAGE_KEY, () => persist(() => {}));
    }
    const prefix = STORAGE_KEY + ':writer:';
    const busy = () => manualProblem('שמירה נוספת מתבצעת כעת. הטיוטה נשמרה במסך. נסו שוב.');
    for (let attempt = 0; attempt < 6; attempt++) {
      const start = Date.now();
      const key = prefix + start + ':' + makeId() + '-' + makeId();
      const check = () => { if (Date.now() < start || Date.now() - start > 30000) throw busy(); };
      try {
        if (unwrap(await sdkCall('storage.set', { key, value: true })) !== true) throw busy();
        for (let spin = 0; spin < 4; spin++) {
          const keys = unwrap(await sdkCall('storage.list', {}));
          if (!Array.isArray(keys) || !keys.includes(key)) throw busy();
          const writers = keys.filter(k => typeof k === 'string' && k.startsWith(prefix)).sort();
          check();
          if (writers.length === 1) return await persist(check);
          for (const other of writers) {
            const stamp = /^(\d{13}):[a-z0-9-]+$/.exec(other.slice(prefix.length));
            if (stamp && Date.now() - Number(stamp[1]) > 120000) await sdkCall('storage.remove', { key: other });
          }
          if (writers[0] !== key) break;
          await delay(20);
        }
      } finally {
        try { await sdkCall('storage.remove', { key }); } catch { /* expires after a crash */ }
      }
      await delay(35 * (attempt + 1));
    }
    throw busy();
  }

  function persistManualBooks(books = state.manualBooks) {
    const base = savedManualPayload, baseline = manualBaseline;
    const payload = books.map(book => ({ ...book }));
    const changed = (rows = []) => {
      const error = manualProblem('הרשימה השתנתה בחלון אחר. השינויים לא נדרסו. פתחו את הקטלוג מחדש לפני שמירה.');
      const id = el.editId?.value, target = el.editTargetUid?.value;
      if (id || target) {
        const match = row => row && ((id && row.uid === id) || (target && row.targetHostKey === target));
        const draft = payload.find(match), stored = rows.find(match);
        if (draft && stored) {
          const labels = new Map(columnDefinitions().map(field => [field.key, field.label]));
          labels.set('topics', 'נושאים').set('path', 'נתיב').set('openLink', 'קישור').set('serialNumber', 'מספר סידורי');
          error.differences = editableFields.filter(field => clean(draft[field]) !== clean(stored[field])).map(field =>
            (labels.get(field) || field) + ' — בחלון האחר ״' + (clean(stored[field]) || 'ריק') + '״, בטיוטה ״' + (clean(draft[field]) || 'ריק') + '״');
        }
      }
      return error;
    };
    const write = async () => withManualWriter(async check => {
      if (!manualReadReady || base !== savedManualPayload) throw changed();
      const latest = await readManualSource();
      let staged = payload;
      if (!BookCatalogRuntime.sameStoredValue(baseline, latest.raw)) {
        // Only an append can be replayed safely. Never revive a removed row,
        // replace a concurrent edit, or attach two overlays to one host.
        if (payload.length <= base.length || !base.every((row, i) => BookCatalogRuntime.sameStoredValue(row, payload[i]))) throw changed(latest.rows);
        const additions = payload.slice(base.length);
        const current = await normalizedManualRows(latest.rows);
        const ids = new Set(current.map(row => row.uid));
        const targets = new Set(current.map(row => row.targetHostKey).filter(Boolean));
        for (const row of additions) {
          if (!row.uid || ids.has(row.uid) || (row.targetHostKey && targets.has(row.targetHostKey))) throw changed(latest.rows);
          ids.add(row.uid);
          if (row.targetHostKey) targets.add(row.targetHostKey);
        }
        staged = current.concat(additions);
      }
      const unchanged = base.length === staged.length && base.every((book, i) =>
        ['uid', 'targetHostKey', 'targetBookUid', ...editableFields].every(key => BookCatalogRuntime.sameStoredValue(book[key], staged[i]?.[key])));
      const orderChanged = base.length !== staged.length || base.some((book, i) => book.uid !== staged[i]?.uid || book.targetHostKey !== staged[i]?.targetHostKey);
      const snapshot = unchanged && savedManualSnapshot ? savedManualSnapshot : newSourceSnapshot(savedManualSnapshot, orderChanged);
      const value = { version: 2, snapshot, books: staged };
      check();
      const response = await sdkCall('storage.set', { key: STORAGE_KEY, value });
      if (unwrap(response) !== true && response?.success !== true) throw manualProblem('השמירה לא אושרה. נסו שוב.');
      const verified = await readManualSource();
      if (!BookCatalogRuntime.sameStoredValue(value, verified.raw)) throw manualProblem('לא ניתן לאמת את השמירה. הטיוטה נשארה פתוחה.');
      // Publish only after verification. Callers install the staged array.
      if (staged !== payload) {
        books.length = 0;
        for (const row of staged) books.push({ ...row });
      }
      manualBaseline = value;
      savedManualPayload = staged; savedManualSnapshot = snapshot;
      manualCatalogSnapshots.set(books, snapshot);
      if (books === state.manualBooks) invalidateCatalogDerivedData();
      return snapshot;
    });
    const pending = manualCatalogWriteQueue.then(write);
    manualCatalogWriteQueue = pending.catch(() => {});
    return pending;
  }

  function normalizeHostBook(book, inheritedPath = [], categoryPath = '', normalizedPath, providerNames, repeatedPath) {
    const rawPath = book?.categoryPath || categoryPath || book?.categories || book?.bookPath || book?.path || book?.filePath || '';
    // Neighbouring editions often have the very same shelf path. Never
    // reuse an array/object path by identity, since it can change in place.
    let path = normalizedPath;
    if (path == null && repeatedPath && typeof rawPath === 'string' && rawPath.length <= 1024) {
      if (rawPath !== repeatedPath.raw) {
        repeatedPath.raw = rawPath;
        repeatedPath.value = normalizePath(rawPath);
      }
      path = repeatedPath.value;
    }
    path ??= normalizePath(rawPath);
    const title = clean(book?.title || book?.name || book?.bookId) || 'ללא שם';
    const type = inferBookType(book, path);
    const id = numericId(book?.id ?? book?.bookNumericId);
    const source = normalizeBookSource(book);
    const link = safeHttpUrl(book?.openLink);
    return {
      id,
      bookId: clean(book?.bookId || book?.identifier || book?.key || book?.title || book?.name),
      bookUid: clean(book?.bookUid),
      title,
      volume: clean(book?.volume),
      displayTitle: title,
      author: clean(book?.author),
      topics: clean(book?.topics),
      type,
      source,
      attachedDatabase: normalizeAttachedDatabase(book),
      external: book?.external && typeof book.external === 'object' ? { ...book.external } : null,
      repository: repositoryLabel(book, source),
      serialNumber: id,
      catalogSource: 'otzaria',
      path: path || inheritedPath.join(' / '),
      filePath: clean(book?.filePath || book?.sourcePath || book?.absolutePath || book?.uri),
      ref: clean(book?.ref || book?.reference),
      index: Number.isInteger(Number(book?.index)) ? Number(book.index) : 0,
      note: ''
      ,publisher: clean(book?.publisher || book?.publishingHouse)
      ,printingPlace: clean(book?.printingPlace || book?.publicationPlace)
      ,printingYear: clean(book?.printingYear || book?.publicationYear || book?.year)
      ,extraTitles: clean(book?.extraTitles || book?.alternativeTitles)
      ,additionalAuthors: clean(book?.additionalAuthors || book?.extraAuthors)
      ,openLink: hebrewBooksOpenLinkForRecord(book, link, providerNames) || link
      ,_detailsFetchedAt: clean(book?._detailsFetchedAt)
    };
  }

  function normalizeManualBook(book) {
    const targetHostKey = clean(book?.targetHostKey);
    return {
      uid: clean(book?.uid) || makeId(),
      title: clean(book?.title),
      displayTitle: clean(book?.title),
      volume: clean(book?.volume),
      path: normalizePath(book?.path),
      type: targetHostKey && !clean(book?.type) ? '' : normalizeImportedType(book?.type),
      note: clean(book?.note),
      author: clean(book?.author),
      topics: clean(book?.topics),
      repository: clean(book?.repository),
      serialNumber: clean(book?.serialNumber),
      publisher: clean(book?.publisher),
      printingPlace: clean(book?.printingPlace),
      printingYear: clean(book?.printingYear),
      extraTitles: clean(book?.extraTitles),
      additionalAuthors: clean(book?.additionalAuthors),
      openLink: hebrewBooksOpenLinkForRecord(book) || safeHttpUrl(book?.openLink),
      bookUid: clean(book?.bookUid),
      targetHostKey,
      targetBookUid: clean(book?.targetBookUid),
      updatedAt: clean(book?.updatedAt) || new Date().toISOString(),
      imported: book?.imported === true,
      source: 'manual',
      catalogSource: 'manual'
    };
  }

  async function importExcelFile(event) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    const operation = beginExcelOperation('import');
    if (!operation) return;
    const signal = operation.controller.signal;
    let imported = [];
    try {
      showNotice(`קורא את „${file.name}”…`);
      const session = await createExcelWorkerSession(operation);
      if (Number.isFinite(file.size)) operation.workLease?.accountMemory?.(file.size, { stage: 'excel-file-read', inputBytes: file.size });
      const reading = readLocalFile(file, signal);
      const buffer = await (operation.workLease?.wait ? operation.workLease.wait(reading) : reading);
      checkExcelAbort(signal);
      await session.request('import', { buffer, filename: file.name, mediaType: file.type }, [buffer]);
      const unknownHeaders = new Set();
      while (true) {
        checkExcelAbort(signal);
        // Pull at most one batch at a time. Worker parsing never queues the
        // entire worksheet on the UI thread, and transfer detaches the input.
        const batch = await session.request('import-next');
        if (batch.done) break;
        for (const header of batch.unknownHeaders || []) unknownHeaders.add(header);
        // Parsing, alias resolution and normalization have already completed in
        // the worker. Only stage its bounded batch for the existing merge/UI.
        for (const record of batch.records) imported.push(record);
        if (operation.workLease?.checkpoint) await operation.workLease.checkpoint(); else await delay(0);
      }
      session.dispose();
      operation.session = null;
      if (!imported.length) throw new Error('לא נמצאו שורות עם שם ספר');
      const previous = state.manualBooks;
      const previousRows = previous.slice();
      const previousHost = state.hostBooks;
      const result = await mergeImportedRecords(previousRows, imported, previousHost, signal);
      imported = null;
      checkExcelAbort(signal);
      // Edits made while parsing/choosing conflicts must not be overwritten.
      if (state.manualBooks !== previous || previous.length !== previousRows.length || previousRows.some((row, i) => previous[i] !== row) || state.hostBooks !== previousHost) {
        throw new Error('נתוני הקטלוג השתנו במהלך הייבוא. יש לייבא שוב את הקובץ כדי לשמור גם את השינויים החדשים');
      }
      setExcelCommitting(operation);
      // Stage until the one storage commit succeeds; failure leaves the current
      // records intact, including personal overlays and conflict decisions.
      await persistManualBooks(result.records);
      state.manualBooks = result.records;
      invalidateCatalogDerivedData();
      rebuildTypeFilter();
      resetAndRender();
      const warning = unknownHeaders.size ? ` עמודות שלא זוהו ולא יובאו: ${[...unknownHeaders].join(', ')}.` : '';
      showNotice(`הייבוא הושלם: ${result.added.toLocaleString('he-IL')} נוספו, ${result.merged.toLocaleString('he-IL')} מוזגו ועודכנו${result.conflicts ? `, ${result.conflicts.toLocaleString('he-IL')} נשמרו בנפרד בגלל נתונים סותרים` : ''}.${warning}`, false, unknownHeaders.size > 0);
    } catch (error) {
      if (error?.name === 'AbortError') showNotice('ייבוא Excel בוטל. הנתונים הקיימים נשמרו.');
      else {
        console.error('[book-catalog] spreadsheet import failed', error);
        showNotice(`ייבוא הקובץ נכשל: ${clean(error?.message) || 'קובץ לא תקין'}.`, true);
      }
    } finally {
      imported = null;
      finishExcelOperation(operation);
    }
  }

  function excelRowToBook(row, sheetName, rowIndex) {
    const entries = Object.entries(row || {}).filter(([key]) => !String(key).startsWith('__EMPTY'));
    const fields = {};
    entries.forEach(([header, value]) => {
      const field = excelFieldName(header);
      if (field && !fields[field]) fields[field] = clean(value);
    });
    // אין ניחוש של עמודת הכותרת: השורה הראשונה חייבת להכיל כותרת מוכרת.
    if (!fields.title) return null;
    return normalizeManualBook({
      uid: `excel-${normalizeText(sheetName)}-${rowIndex + 2}-${makeId()}`,
      title: fields.title,
      path: fields.path,
      type: fields.type,
      note: fields.note,
      author: fields.author,
      topics: [fields.subject, fields.additionalSubjects].filter(Boolean).join(', '),
      repository: fields.repository,
      serialNumber: fields.serialNumber,
      publisher: fields.publisher,
      printingPlace: fields.printingPlace,
      printingYear: fields.printingYear,
      extraTitles: fields.extraTitles,
      additionalAuthors: fields.additionalAuthors,
      bookUid: fields.bookUid,
      openLink: fields.openLink,
      imported: true
    });
  }

  let excelHeaderAliases = null;
  function excelFieldName(header) {
    const key = normalizeText(header).replace(/\s/g, '');
    if (excelHeaderAliases) return excelHeaderAliases.get(key) || '';
    const aliases = {
      title: ['שםהספר', 'שםספר', 'שם', 'כותרת', 'ספר', 'title', 'book', 'bookname'],
      path: ['נתיב', 'נתיב הספרייה', 'נתיב הספריה', 'מיקום', 'קטגוריה', 'קטגוריות', 'path', 'category', 'categorypath', 'librarypath'],
      type: ['סוג', 'סוגהספר', 'פורמט', 'סיומת', 'type', 'format', 'extension'],
      note: ['הערה', 'הערות', 'note', 'notes', 'description'],
      author: ['מחבר', 'שםמחבר', 'שםהמחבר', 'מחברהספר', 'מחברראשי', 'שםהמחברים', 'author', 'authors', 'mainauthor', 'primaryauthor'],
      publisher: ['הודפס בהוצאת', 'הוצאה', 'publisher', 'publishinghouse'],
      subject: ['נושא', 'subject', 'topic'],
      additionalSubjects: ['נושאים נוספים', 'נושאיםנוספים', 'additionalsubjects', 'additionaltopics'],
      printingPlace: ['מקום הדפסה', 'מקוםהדפסה', 'printingplace', 'publicationplace'],
      printingYear: ['שנת הדפסה', 'שנתהדפסה', 'printingyear', 'publicationyear'],
      extraTitles: ['שמות נוספים', 'שמותנוספים', 'extratitles', 'alternativetitles'],
      additionalAuthors: ['מחברים נוספים', 'מחבריםנוספים', 'additionalauthors', 'extraauthors'],
      repository: ['מאגר', 'repository', 'database', 'source'],
      serialNumber: ['מספר סידורי במאגר', 'מספרסידורי', 'serialnumber', 'catalogid'],
      bookUid: ['bookuid', 'מזההקנוני', 'מזההיציב', 'מזההספריציב']
      ,openLink: ['קישור לפתיחה', 'קישור', 'לינק לפתיחה', 'לינק', 'openlink', 'url', 'link']
    };
    excelHeaderAliases = new Map();
    for (const [field, names] of Object.entries(aliases)) {
      for (const name of names) excelHeaderAliases.set(normalizeText(name).replace(/\s/g, ''), field);
    }
    return excelHeaderAliases.get(key) || '';
  }

  function normalizeImportedType(value) {
    const type = clean(value).toLowerCase().replace(/^\./, '');
    if (!type || ['ספר', 'book', 'unknown', 'לא ידוע'].includes(type)) return '';
    if (['txt', 'text', 'html', 'htm'].includes(type) || type.includes('טקסט')) return 'text';
    if (type.includes('pdf')) return 'pdf';
    if (type.includes('epub')) return 'epub';
    if (type.includes('docx') || type.includes('word')) return 'docx';
    return type;
  }

  function importedBookKey(book) {
    return book.bookUid ? `uid:${book.bookUid}` : `row:${normalizeText(book.title)}|${normalizeText(book.path)}|${normalizeText(book.type)}`;
  }

  function comparableValue(value) { return normalizeText(value); }
  function sameBookTitle(a, b) { return comparableValue(a?.title) !== '' && comparableValue(a?.title) === comparableValue(b?.title); }
  function conflictingFields(a, b) {
    return editableFields.filter(field => clean(a?.[field]) && clean(b?.[field]) && comparableValue(a[field]) !== comparableValue(b[field]));
  }
  function mergeCompatibleRecord(older, newer) {
    const merged = { ...older };
    editableFields.forEach(field => { if (clean(newer?.[field])) merged[field] = newer[field]; });
    merged.updatedAt = new Date().toISOString();
    merged.imported = older.imported === true || newer.imported === true;
    return normalizeManualBook(merged);
  }
  function hostIdentityKey(book) {
    if (clean(book?.bookUid)) return `uid:${clean(book.bookUid)}`;
    if (book?.external?.provider && clean(book.external.id)) return `external:${clean(book.external.provider)}:${clean(book.external.id)}`;
    if (book?.id !== null && book?.id !== undefined) return `id:${clean(book?.source)}:${book.id}`;
    return `host:${clean(book?.source)}:${clean(book?.type)}:${comparableValue(book?.title)}:${comparableValue(book?.path)}`;
  }
  function addIndexValue(index, key, value) {
    if (!key) return;
    const list = index.get(key);
    if (list) list.push(value); else index.set(key, [value]);
  }
  function uniqueIndexed(index, key) {
    const values = key ? index.get(key) : null;
    return values?.length === 1 ? values[0] : null;
  }
  function hostRepositorySerialKey(repository, serial) {
    return `${comparableValue(repository)}\u0000${String(serial ?? '').trim()}`;
  }
  function hostRepositoryTitleKey(repository, title) {
    return `${comparableValue(repository)}\u0000${comparableValue(title)}`;
  }
  function buildHostMatchIndexes(hosts) {
    const byUid = new Map(), byRepoSerial = new Map(), byRepoTitle = new Map(), bySerial = new Map();
    for (const host of hosts) {
      const uid = clean(host.bookUid);
      if (uid) addIndexValue(byUid, uid, host);
      const repo = repositoryKey(host);
      if (hasSerialNumber(host)) {
        addIndexValue(byRepoSerial, hostRepositorySerialKey(repo, host.id), host);
        const serial = String(host.id).trim();
        // A null value records ambiguity without retaining another host array.
        bySerial.set(serial, bySerial.has(serial) ? null : host);
      }
      addIndexValue(byRepoTitle, hostRepositoryTitleKey(repo, host.title), host);
      // Keep an index without repository too, for spreadsheets that omit it.
      addIndexValue(byRepoTitle, hostRepositoryTitleKey('', host.title), host);
    }
    return { byUid, byRepoSerial, byRepoTitle, bySerial };
  }
  function findMatchingHost(imported, indexes) {
    if (imported.bookUid) {
      const exact = uniqueIndexed(indexes.byUid, clean(imported.bookUid));
      if (exact) return exact;
    }
    const repository = clean(imported.repository);
    if (hasSerialNumber(imported)) {
      // Without a repository, only a globally unique serial may match.
      const exact = repository
        ? uniqueIndexed(indexes.byRepoSerial, hostRepositorySerialKey(repository, imported.serialNumber))
        : indexes.bySerial.get(String(imported.serialNumber).trim());
      if (exact) return exact;
    }
    const titleKey = hostRepositoryTitleKey(repository, imported.title);
    const byTitle = indexes.byRepoTitle.get(titleKey) || [];
    if (byTitle.length === 1) return byTitle[0];
    if (!repository) {
      const candidates = indexes.byRepoTitle.get(hostRepositoryTitleKey('', imported.title)) || [];
      return candidates.length === 1 ? candidates[0] : null;
    }
    return null;
  }
  function overlayFromImported(imported, host, existingOverlay) {
    const additions = {};
    editableFields.forEach(field => { if (clean(imported[field])) additions[field] = imported[field]; });
    // Keep a title override only when it differs from the current host title.
    // This lets an Excel-selected rename survive refresh without redundantly
    // pinning the host's ordinary title; an existing user rename remains intact.
    const importedTitleDiffers = clean(imported?.title) && comparableValue(imported.title) !== comparableValue(host?.title);
    const title = importedTitleDiffers ? clean(imported.title) : (existingOverlay?.title || '');
    return normalizeManualBook({ ...existingOverlay, ...additions, uid: existingOverlay?.uid || makeId(), title, targetHostKey: hostIdentityKey(host), targetBookUid: host.bookUid, imported: true, updatedAt: new Date().toISOString() });
  }
  async function mergeImportedRecords(existingRecords, importedRecords, hostBooks, signal) {
    checkExcelAbort(signal);
    // Build all match indexes once. The previous implementation scanned the
    // complete host/manual arrays for every Excel row (O(rows × catalogue)).
    const records = existingRecords.map(record => ({ ...record }));
    const hostIndexes = buildHostMatchIndexes(hostBooks);
    const overlayByTarget = new Map();
    const overlayByBookUid = new Map();
    const manualByTitle = new Map();
    const addRecordIndex = (record, index) => {
      if (record.targetHostKey) addIndexValue(overlayByTarget, record.targetHostKey, index);
      if (record.targetBookUid) addIndexValue(overlayByBookUid, record.targetBookUid, index);
      if (!record.targetHostKey && comparableValue(record.title)) addIndexValue(manualByTitle, comparableValue(record.title), index);
    };
    records.forEach(addRecordIndex);
    const findOverlayIndex = host => {
      const target = hostIdentityKey(host);
      const direct = overlayByTarget.get(target) || [];
      if (direct.length) return direct[direct.length - 1];
      const uid = clean(host.bookUid);
      const byUid = uid ? overlayByBookUid.get(uid) || [] : [];
      return byUid.length ? byUid[byUid.length - 1] : -1;
    };
    let added = 0, merged = 0, conflicts = 0;
    const conflictItems = [];
    const total = importedRecords.length;
    for (let i = 0; i < total; i += 1) {
      checkExcelAbort(signal);
      const incoming = importedRecords[i];
      const host = findMatchingHost(incoming, hostIndexes);
      if (host) {
        const target = hostIdentityKey(host);
        const index = findOverlayIndex(host);
        const hostConflicts = conflictingFields(host, incoming);
        const overlay = overlayFromImported(incoming, host, index >= 0 ? records[index] : null);
        conflictItems.push({ incoming, host, index, overlay, fields: hostConflicts });
        // Index newly created overlays immediately, so repeated rows for the
        // same host merge into one record rather than creating duplicates.
        const overlayIndex = index >= 0 ? index : records.length;
        if (index < 0) records.push(overlay); else records[index] = overlay;
        addIndexValue(overlayByTarget, target, overlayIndex);
        if (clean(host.bookUid)) addIndexValue(overlayByBookUid, clean(host.bookUid), overlayIndex);
      } else {
        const candidateIndexes = manualByTitle.get(comparableValue(incoming.title)) || [];
        const candidates = candidateIndexes.map(index => ({ record: records[index], index }))
          .filter(item => item.record && !item.record.targetHostKey);
        const compatible = candidates.filter(item => conflictingFields(item.record, incoming).length === 0)
          .sort((a, b) => clean(b.record.updatedAt).localeCompare(clean(a.record.updatedAt)))[0];
        if (compatible) {
          records[compatible.index] = mergeCompatibleRecord(compatible.record, incoming);
          merged += 1;
        } else {
          if (candidates.length) conflicts += 1;
          const newRecord = normalizeManualBook({ ...incoming, uid: incoming.uid || makeId(), updatedAt: new Date().toISOString() });
          const newIndex = records.length;
          records.push(newRecord);
          addIndexValue(manualByTitle, comparableValue(newRecord.title), newIndex);
          added += 1;
        }
      }
      if (i > 0 && i % 750 === 0) {
        showNotice(`ממזג נתוני Excel… ${Math.min(i + 1, total).toLocaleString('he-IL')} מתוך ${total.toLocaleString('he-IL')}`);
        // Yield periodically so the dialog and progress text remain responsive.
        await delay(0);
      }
    }
    const realConflicts = conflictItems.filter(item => item.fields.length);
    let preferExcel = false;
    if (realConflicts.length) {
      const sample = realConflicts.slice(0, 5).map(item => `„${item.incoming.title}” — ${item.fields.map(field => field === 'title' ? 'שם הספר' : field).join(', ')}`).join('\n');
      preferExcel = await askImportConflictChoice(realConflicts.length, sample, signal);
    }
    // Collapse conflict decisions by target record, then apply them in order.
    // Storage is still written exactly once by importExcelFile after this merge.
    for (let i = 0; i < conflictItems.length; i += 1) {
      checkExcelAbort(signal);
      const item = conflictItems[i];
      const index = findOverlayIndex(item.host);
      const preferHost = !preferExcel && item.fields.length > 0;
      const record = preferHost
        ? overlayFromImported({ ...item.incoming, ...Object.fromEntries(item.fields.map(field => [field, ''])) }, item.host, index >= 0 ? records[index] : null)
        : overlayFromImported(item.incoming, item.host, index >= 0 ? records[index] : null);
      let mergedRecord = index >= 0 ? mergeCompatibleRecord(records[index], record) : record;
      if (preferHost) {
        item.fields.forEach(field => { mergedRecord[field] = ''; });
        mergedRecord = normalizeManualBook(mergedRecord);
      }
      if (index >= 0) records[index] = mergedRecord;
      else {
        const newIndex = records.length;
        records.push(mergedRecord);
        addIndexValue(overlayByTarget, hostIdentityKey(item.host), newIndex);
        if (clean(item.host.bookUid)) addIndexValue(overlayByBookUid, clean(item.host.bookUid), newIndex);
      }
      merged += 1;
      if (item.fields.length) conflicts += 1;
      if (i > 0 && i % 1000 === 0) await delay(0);
    }
    return { records, added, merged, conflicts };
  }
  async function askImportConflictChoice(count, sample, signal) {
    checkExcelAbort(signal);
    const dialog = document.getElementById('importConflictDialog');
    if (!dialog) return false;
    const body = document.getElementById('importConflictBody');
    const excelButton = document.getElementById('importConflictExcel');
    const hostButton = document.getElementById('importConflictHost');
    body.textContent = `נמצאו ${count.toLocaleString('he-IL')} רשומות שבהן נתוני הקובץ שונים מנתוני המאגר.\n\n${sample}${count > 5 ? '\n…' : ''}\n\nאם תבחר בנתוני Excel, הם יישמרו כנתוני עריכה ויישארו גם לאחר רענון המאגר.`;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (value, error) => {
        if (settled) return;
        settled = true;
        excelButton.removeEventListener('click', onExcel);
        hostButton.removeEventListener('click', onHost);
        dialog.removeEventListener('cancel', onCancel);
        dialog.removeEventListener('close', onCancel);
        signal?.removeEventListener('abort', onCancel);
        if (typeof dialog.close === 'function') dialog.close(); else dialog.removeAttribute('open');
        if (error) reject(error); else resolve(value);
      };
      const onExcel = () => finish(true);
      const onHost = () => finish(false);
      const onCancel = () => finish(false, excelAbortError());
      excelButton.addEventListener('click', onExcel);
      hostButton.addEventListener('click', onHost);
      dialog.addEventListener('cancel', onCancel);
      dialog.addEventListener('close', onCancel);
      signal?.addEventListener('abort', onCancel, { once: true });
      if (typeof dialog.showModal === 'function') dialog.showModal(); else dialog.setAttribute('open', '');
    });
  }

  function isPersistedIndexKey(key) {
    return ['searchIndex', 'searchIndexShort', 'topicsIndex', 'authorsIndex'].includes(key) ||
      (typeof key === 'string' && key.startsWith('searchFieldIndex:') && FIELD_INDEX_FIELDS.includes(key.slice('searchFieldIndex:'.length)));
  }

  function indexRecordPersistenceEnabled(indexKey) {
    if (!state.refreshSettings.indexesEnabled || !isPersistedIndexKey(indexKey)) return false;
    const category = indexKey.startsWith('searchFieldIndex:') ? 'fieldSearch' :
      (indexKey === 'searchIndex' || indexKey === 'searchIndexShort') ? 'search' : indexKey.replace(/Index$/, '');
    return state.refreshSettings.indexes?.[category] !== false;
  }

  function indexRecordMatchesRelease(record, indexKey, { log = true, books = combinedBooks() } = {}) {
    if (!isPersistedIndexKey(indexKey) || !record) return false;
    const matches = recordMatchesCatalogSnapshot(record, books);
    if (!matches && log) {
      diagLog('index_restore_skip', { index: indexKey, reason: 'semantic-snapshot-mismatch',
        storedSchema: record.indexSchemaVersion ?? null, storedNormalization: record.normalizationVersion ?? null });
      if (typeof noteIndexReleaseMismatch === 'function') noteIndexReleaseMismatch(indexKey, record.pluginReleaseVersion, record.savedAt);
    }
    return matches;
  }

  function putIndexRecordWithRelease(store, record) {
    if (!hostCatalogSnapshotCommitted() || !indexRecordMatchesRelease(record, record?.key, { log: false })) {
      throw new Error('Refusing an index record for an obsolete catalogue snapshot: ' + String(record?.key || 'unknown'));
    }
    // The receipt is committed atomically with the actual payload. It is only
    // a lightweight maintenance hint; readers always validate the payload too.
    store.put(record);
    store.put({ key: `indexRelease:${record.key}`, indexKey: record.key,
      snapshot: record.snapshot, indexSchemaVersion: record.indexSchemaVersion, normalizationVersion: record.normalizationVersion,
      pluginReleaseVersion: record.pluginReleaseVersion, bookCount: record.bookCount, savedAt: record.savedAt });
    return true;
  }

  function indexNeedsTitleRepair(index, field = 'search') {
    return legacyTitleRepairNeeded && (field === 'search' || field === 'title') &&
      index?.sourceTitleLayout !== SOURCE_TITLE_LAYOUT;
  }

  function recordLegacyTitleRepair(restoredPhysicalTitles) {
    if (!restoredPhysicalTitles) return;
    markHostBooksDirty();
    commitHostCatalogSnapshot(state.hostBooks, { orderChanged: false });
    void persistHostBooksCache(state.hostBooks);
    legacyTitleRepairNeeded = true;
    try { localStorage.setItem(LEGACY_TITLE_REPAIR_KEY, '1'); } catch (_) { /* current session remains protected */ }
    // Warm-up can have begun before cached-host cleanup. Do not let a previously
    // loaded legacy index bypass the lazy restore/build repair gate in render().
    let searchInvalidated = false, titleInvalidated = false;
    if (indexNeedsTitleRepair(searchIndexCache.index) && (searchIndexCache.index || searchIndexCache.promise)) {
      searchIndexPersistenceGeneration += 1;
      searchIndexCache = { books: null, index: null, promise: null };
      searchInvalidated = true;
    }
    const titleOwner = fieldSearchIndexCaches.get('title');
    if (titleOwner && indexNeedsTitleRepair(titleOwner.index, 'title')) {
      fieldSearchIndexCaches.delete('title');
      titleInvalidated = true;
    }
    diagLog('legacy_title_index_repair_needed', { restoredPhysicalTitles, sourceTitleLayout: SOURCE_TITLE_LAYOUT, searchInvalidated, titleInvalidated, rebuild: 'lazy-on-use' });
  }

  function stripLegacyHostViewMetadata(book) {
    if (!book || typeof book !== 'object' ||
        (book._editionGroup === undefined && book._editionKind === undefined &&
         book._groupDisplayTitle === undefined && book._repositoryLabels === undefined)) return 0;
    // These fields are written only by catalogue grouping/row restoration. Old
    // versions attached them to host records and could later persist self-cycles.
    // A matching known-kind group title is synthetic; ordinary source titles
    // and displayTitle values remain authoritative and are preserved.
    const previousTitle = clean(book._groupDisplayTitle || book.displayTitle || book.title);
    const syntheticTitle = (book._editionKind === 'author-title-set' || book._editionKind === 'personal-folder') &&
      typeof book.displayTitle === 'string' && book.displayTitle === book._groupDisplayTitle;
    if (syntheticTitle) delete book.displayTitle;
    delete book._editionGroup;
    delete book._editionKind;
    delete book._groupDisplayTitle;
    delete book._repositoryLabels;
    return previousTitle !== clean(book.displayTitle || book.title) ? 2 : 1;
  }

  function firstPathComponent(value) {
    if (typeof value !== 'string') return null;
    // Match normalizePath's first non-empty trimmed segment; non-string
    // paths remain on the canonical normalizer.
    const parts = /[^\\/]+/g;
    let match;
    while ((match = parts.exec(value))) {
      const first = match[0].trim();
      if (first) return first;
    }
    return '';
  }

  function combinedBooks() {
    if (catalogDerivedCache.hostBooks === state.hostBooks && catalogDerivedCache.manualBooks === state.manualBooks && catalogDerivedCache.books &&
        sameCatalogSnapshot(catalogDerivedCache.snapshot, currentCatalogSnapshot())) return catalogDerivedCache.books;
    const overlays = new Map();
    state.manualBooks.filter(record => record.targetHostKey).forEach(record => overlays.set(record.targetHostKey, record));
    const personalFolderEntries = [];
    const selectedFolders = Object.entries(personalFolderSettings.folders)
      .filter(([, config]) => config?.selected === true)
      .sort((a, b) => a[0].length - b[0].length);
    const folderConfigByPath = new Map(selectedFolders);
    const selectedRoots = new Set(selectedFolders.map(([folder]) => folder.split(" / ")[0]));
    const personalFolderGroups = new Map();
    // Paths are frequently shared by hundreds of books. Cache only strings,
    // in this snapshot construction, including negative matches.
    const folderPathMemo = new Map();
    const resolveFolder = rawPath => {
      const cached = typeof rawPath === 'string' ? folderPathMemo.get(rawPath) : undefined;
      if (cached !== undefined) return cached;
      const root = firstPathComponent(rawPath);
      const path = root === null || selectedRoots.has(root) ? normalizePath(rawPath) : '';
      let folder = '', config;
      if (path) {
        let end = path.indexOf(' / ');
        while (end !== -1) {
          const ancestor = path.slice(0, end);
          if (folderConfigByPath.has(ancestor)) { folder = ancestor; break; }
          end = path.indexOf(' / ', end + 3);
        }
        if (!folder && folderConfigByPath.has(path)) folder = path;
        config = folderConfigByPath.get(folder);
      }
      let result = null;
      if (config) {
        const child = config.showFolder === true && config.childrenMode === 'separate'
          ? path.slice(folder.length).replace(/^\s*\/\s*/, '').split(' / ')[0] : '';
        result = { folder, config, groupPath: child ? folder + ' / ' + child : folder };
      }
      if (typeof rawPath === 'string' && rawPath.length <= 1024 && folderPathMemo.size < 8192) folderPathMemo.set(rawPath, result);
      return result;
    };
    const cleanLegacyViewMetadata = cachedHostBooksNeedingViewCleanup === state.hostBooks;
    let cleanedViewBooks = 0, restoredPhysicalTitles = 0;
    const copyPhysicalRows = normalizedHostSnapshots.has(state.hostBooks) && !overlays.size && !selectedFolders.length;
    const hosts = copyPhysicalRows ? state.hostBooks.slice() : [];
    if (!copyPhysicalRows) for (const host of state.hostBooks) {
      if (cleanLegacyViewMetadata) {
        const cleaned = stripLegacyHostViewMetadata(host);
        if (cleaned) cleanedViewBooks += 1;
        if (cleaned === 2) restoredPhysicalTitles += 1;
      }
      // Keep all sources in the physical cache. Only personal books are
      // subject to folder rules, even if an attached shelf has the same name.
      const excluded = selectedFolders.length && (host.source === 'user' || host.source === 'u' ||
        (!host.source && host.isUserBook !== false && !host.external && !host.attachedDatabase))
        ? resolveFolder(host.path || host.categoryPath) : null;
      if (excluded) {
        const { folder, config, groupPath } = excluded;
        if (config.showFolder === true) {
          let groups = personalFolderGroups.get(folder);
          if (!groups) personalFolderGroups.set(folder, groups = new Map());
          const entry = groups.get(groupPath);
          if (entry) entry.count++;
          else groups.set(groupPath, { host, count: 1 });
        }
        continue;
      }
      const overlay = overlays.size ? overlays.get(hostIdentityKey(host)) : null;
      const merged = overlay ? { ...host, _baseBook: host, _overlayUid: overlay.uid } : host;
      if (overlay) {
        editableFields.forEach(field => { if (clean(overlay[field])) merged[field] = overlay[field]; });
        merged.displayTitle = merged.title;
      }
      if (merged._personalFolderGroupKey !== undefined) delete merged._personalFolderGroupKey;
      if (merged._personalFolderGroupTitle !== undefined) delete merged._personalFolderGroupTitle;
      hosts.push(merged);
    }
    if (cleanLegacyViewMetadata) {
      cachedHostBooksNeedingViewCleanup = null;
      if (restoredPhysicalTitles) recordLegacyTitleRepair(restoredPhysicalTitles);
      if (cleanedViewBooks) diagLog('catalogue_legacy_view_metadata_cleaned', { books: cleanedViewBooks, restoredPhysicalTitles, catalogueBooks: state.hostBooks.length });
    }

    // Show only folder placeholders when the user enabled folder display.
    // The underlying personal books remain excluded, even when a folder row is visible.
    for (const [folder, config] of selectedFolders) {
      if (config?.showFolder !== true) continue;
      const groups = personalFolderGroups.get(folder);
      if (!groups) continue;
      let totalCount = 0;
      if (config.childrenMode === 'separate' && groups.has(folder)) for (const sample of groups.values()) totalCount += sample.count;
      for (const [groupPath, sample] of groups) {
        const title = groupPath.split(' / ').pop();
        personalFolderEntries.push({
          catalogSource: 'personal-folder',
          title,
          displayTitle: title,
          path: groupPath,
          _personalFolderPlaceholder: true,
          _personalFolderGroupKey: `personal-folder:${groupPath}`,
          _personalFolderGroupTitle: title,
          _folderPath: groupPath,
          _folderBookCount: groupPath === folder && totalCount ? totalCount : sample.count,
          _folderSample: sample.host
        });
      }
    }
    // The host array is already the new snapshot; avoid a second large copy.
    const books = hosts;
    for (const entry of personalFolderEntries) books.push(entry);
    for (const record of state.manualBooks) if (!record.targetHostKey) books.push(record);
    catalogDerivedCache.hostBooks = state.hostBooks;
    catalogDerivedCache.manualBooks = state.manualBooks;
    catalogDerivedCache.books = books;
    const snapshot = Object.freeze(currentCatalogSnapshot());
    combinedCatalogSnapshots.set(books, snapshot);
    if (!sameCatalogSnapshot(catalogDerivedCache.snapshot, snapshot)) {
      catalogDerivedCache.authorIndex = null;
      catalogDerivedCache.topicIndex = null;
    }
    catalogDerivedCache.snapshot = snapshot;
    catalogDerivedCache.bookCount = books.length;
    catalogDerivedCache.repositoryIndex = null;
    // The large inverted search index is warmed once after the complete catalogue
    // has painted; this derived-list rebuild itself never constructs the index.
    return books;
  }

  function invalidateCatalogDerivedData() {
    // Any in-place metadata enrichment invalidates cached signatures as well.
    unfilteredSignatureCache = new WeakMap();
    committedCatalogueView = null;
    catalogDerivedCache.hostBooks = null;
    catalogDerivedCache.manualBooks = null;
    catalogDerivedCache.books = null;
    // Retain related indexes only until combinedBooks checks the commit revision.
    catalogDerivedCache.repositoryIndex = null;
    if (activeColumnsCache.manualBooks !== state.manualBooks || activeColumnsCache.hostBooksRef === state.hostBooks) {
      activeColumnsCache = { source: null, sourceCount: -1, hostStamp: null, hostBooksRef: null, manualBooks: null, visibleKey: '', hiddenKey: '', columns: null };
    }
    // Metadata may be enriched in-place, so discard per-book normalized
    // documents. Inverted indexes are retained only while their O(1) snapshot
    // descriptor still matches; no catalogue fingerprint is calculated here.
    searchCache.clear();
    clearColdQueryDocuments();
    searchFieldCache.clear();
    sortCache.clear();
    clearRecentSortViews(); clearSecondarySortOrder();
    queryResultCache = null;
    exactSearchResultCache = null; clearRecentExactResults(); clearPhysicalMatchHistory(); clearLargeSearchMasks(); largeSearchAttempted = new WeakSet();
    shortQueryResultCache = null;
    fieldQueryResultCache = null;
    shortQueryRowLookupCache = null;
    numericQueryViewCache = null;
    incrementalTextMatches = null;
    authorTitleSetCache.clear();
    authorTitlePathMemo.clear(); lastOrdinaryPath = null;
    manualRepositoryNames.clear(); libraryRepositoryNames.clear();
    editionGroupKeyCache.clear();
    scheduleCatalogMemorySync();
  }

  async function loadPersistedSearchIndexRecord(options = {}) {
    const loadStartedAt = searchDiagNow();
    let db; let dbReadMs = null; let decompressMs = null; let storedRecord = null;
    try {
      db = await openCatalogCache();
      const dbReadStartedAt = searchDiagNow();
      storedRecord = await new Promise((resolve, reject) => {
        const request = db.transaction('catalogs', 'readonly').objectStore('catalogs').get('searchIndex');
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(request.error);
      });
      dbReadMs = searchDiagNow() - dbReadStartedAt;
      if (!indexRecordMatchesRelease(storedRecord, 'searchIndex')) { persistedSearchIndexRecord = null; return; }
      if (storedRecord && indexNeedsTitleRepair(storedRecord)) {
        persistedSearchIndexRecord = null;
        diagLog('index_restore_skip', { index: 'search', reason: 'legacy-source-title-repair', catalogueBooks: storedRecord.bookCount });
        return;
      }
      const decompressStartedAt = searchDiagNow();
      const decodedRecord = await decompressIndexRecord(storedRecord, '', options);
      persistedSearchIndexRecord = indexRecordMatchesRelease(decodedRecord, 'searchIndex') ? await accountStoredIndexMemory(decodedRecord, options) : null;
      decompressMs = searchDiagNow() - decompressStartedAt;
      if (persistedSearchIndexRecord?.version === 9 && Array.isArray(persistedSearchIndexRecord.data?.shortAnyBooks)) {
        scheduleSearchIndexCompaction(storedRecord, persistedSearchIndexRecord);
      } else if (storedRecord && (!storedRecord.storageFormat || storedRecord.storageFormat === 'gzip-json-v1') && persistedSearchIndexRecord) {
        scheduleIndexRecordCompression('searchIndex', persistedSearchIndexRecord);
      }
    } catch (error) {
      console.debug('[book-catalog] persisted search index unavailable', error);
      persistedSearchIndexRecord = null;
      diagLog('error', { area: 'search-index-record-load', message: String(error?.message || error), dbReadMs, decompressMs });
    } finally {
      persistedSearchIndexLoaded = true;
      diagLog('index_record_load_complete', { index: 'search', elapsedMs: +(searchDiagNow() - loadStartedAt).toFixed(3), dbReadMs: dbReadMs == null ? null : +dbReadMs.toFixed(3), decompressMs: decompressMs == null ? null : +decompressMs.toFixed(3), stored: Boolean(storedRecord), storedCompressedBytes: storedRecord?.compressedData?.byteLength ?? null, restoredRecord: Boolean(persistedSearchIndexRecord), storedBookCount: persistedSearchIndexRecord?.bookCount ?? null, recordVersion: persistedSearchIndexRecord?.version ?? null });
      try { db?.close(); } catch (_) {}
    }
  }

  let shortSearchIndexWarmupScheduled = false;
  function scheduleShortSearchIndexWarmup() {
    if (shortSearchIndexWarmupScheduled || persistedShortSearchIndexLoaded || persistedShortSearchIndexPromise || typeof Worker !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return;
    shortSearchIndexWarmupScheduled = true;
    const run = () => {
      if (document.visibilityState === 'hidden') {
        document.addEventListener('visibilitychange', function onVisible() {
          if (document.visibilityState !== 'visible') return;
          document.removeEventListener('visibilitychange', onVisible);
          void loadPersistedShortSearchIndexRecord();
        });
        return;
      }
      void loadPersistedShortSearchIndexRecord();
    };
    // Migrate the legacy monolithic index after the catalogue is visible and the
    // WebView is idle. The expensive gzip/JSON work runs in a worker where allowed.
    if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 12000 });
    else setTimeout(run, 5000);
  }

  async function saveShortSearchIndexRecord(record) {
    if (!indexRecordMatchesRelease(record, 'searchIndexShort', { log: false }) || indexNeedsTitleRepair(record)) return false;
    let db;
    const generation = searchIndexPersistenceGeneration;
    try {
      const packed = await compressIndexRecord(record);
      if (generation !== searchIndexPersistenceGeneration) return false;
      db = await openCatalogCache();
      let written = false;
      await new Promise((resolve, reject) => {
        const tx = db.transaction('catalogs', 'readwrite');
        const store = tx.objectStore('catalogs');
        const request = store.get('searchIndex');
        request.onsuccess = () => {
          const main = request.result;
          if (generation === searchIndexPersistenceGeneration && indexRecordMatchesRelease(main, 'searchIndex', { log: false }) && !indexNeedsTitleRepair(record) && state.refreshSettings.indexesEnabled && state.refreshSettings.indexes?.search !== false && main?.savedAt === record.savedAt && main?.bookCount === record.bookCount) {
            putIndexRecordWithRelease(store, packed); written = true;
          }
        };
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('short search index cache write failed'));
        tx.onabort = () => reject(tx.error || new Error('short search index cache write aborted'));
      });
      if (!written) return false;
      if (packed?.compressedData?.byteLength) {
        const previousShort = readIndexSize('search-short');
        const total = readIndexSize('search');
        saveIndexSize('search-short', packed.compressedData.byteLength, true);
        // 'search' already includes the sidecar; replace its contribution.
        if (previousShort && total?.exact && total.bytes >= previousShort.bytes) {
          saveIndexSize('search', total.bytes - previousShort.bytes + packed.compressedData.byteLength, true);
        }
      }
      persistedShortSearchIndexRecord = record;
      diagLog('short_index_persist_complete', { catalogueBooks: record.bookCount, compressedBytes: packed?.compressedData?.byteLength ?? null });
      void refreshIndexSizes();
      return true;
    } catch (error) {
      diagLog('error', { area: 'short-search-index-persist', message: String(error?.message || error) });
      return false;
    } finally { try { db?.close(); } catch (_) {} }
  }

  async function loadPersistedShortSearchIndexRecord(options = {}) {
    if (persistedShortSearchIndexLoaded && (!persistedShortSearchIndexRecord || indexRecordMatchesRelease(persistedShortSearchIndexRecord, 'searchIndexShort', { log: false }))) return persistedShortSearchIndexRecord;
    if (persistedShortSearchIndexRecord && !indexRecordMatchesRelease(persistedShortSearchIndexRecord, 'searchIndexShort', { log: false })) persistedShortSearchIndexRecord = null;
    if (persistedShortSearchIndexPromise) return persistedShortSearchIndexPromise;
    persistedShortSearchIndexPromise = (async () => {
      const startedAt = searchDiagNow();
      let db; let stored = null;
      try {
        db = await openCatalogCache();
        stored = await new Promise((resolve, reject) => {
          const request = db.transaction('catalogs', 'readonly').objectStore('catalogs').get('searchIndexShort');
          request.onsuccess = () => resolve(request.result || null);
          request.onerror = () => reject(request.error);
        });
        if (stored && indexRecordMatchesRelease(stored, 'searchIndexShort')) {
          if (indexNeedsTitleRepair(stored)) {
            diagLog('index_restore_skip', { index: 'search-short', reason: 'legacy-source-title-repair', catalogueBooks: stored.bookCount });
            return null;
          }
          const record = await decompressIndexRecord(stored, '', options);
          if (indexRecordMatchesRelease(record, 'searchIndexShort') && record?.version === 1 && record.bookCount >= 0 && Array.isArray(record.data?.shortAnyBooks)) {
            persistedShortSearchIndexRecord = await accountStoredIndexMemory(record, options);
            if (!stored.storageFormat || stored.storageFormat === 'gzip-json-v1') scheduleIndexRecordCompression('searchIndexShort', record);
            diagLog('short_index_record_load_complete', { stored: true, catalogueBooks: record.bookCount, elapsedMs: +(searchDiagNow() - startedAt).toFixed(3), compressedBytes: stored.compressedData?.byteLength ?? null, migrated: false });
            return record;
          }
        }
      } catch (error) {
        diagLog('error', { area: 'short-search-index-load', message: String(error?.message || error) });
      } finally { try { db?.close(); } catch (_) {} }

      // One-time migration for installations that still have only the v9 monolithic
      // record. Future short searches read the independent compact sidecar instead.
      await loadPersistedSearchIndexRecord(options);
      const full = persistedSearchIndexRecord;
      if (indexRecordMatchesRelease(full, 'searchIndex', { log: false }) && full?.version >= 9 && Array.isArray(full.data?.shortAnyBooks)) {
        const sidecar = { ...storedIndexSnapshotMetadata(full), key: 'searchIndexShort', version: 1, savedAt: full.savedAt || Date.now(), bookCount: full.bookCount, sourceTitleLayout: full.sourceTitleLayout, pluginReleaseVersion: full.pluginReleaseVersion, data: { shortAnyBooks: full.data.shortAnyBooks } };
        persistedShortSearchIndexRecord = sidecar;
        void saveShortSearchIndexRecord(sidecar);
        diagLog('short_index_record_load_complete', { stored: false, catalogueBooks: sidecar.bookCount, elapsedMs: +(searchDiagNow() - startedAt).toFixed(3), migrated: true });
        return sidecar;
      }
      diagLog('short_index_record_load_complete', { stored: false, catalogueBooks: null, elapsedMs: +(searchDiagNow() - startedAt).toFixed(3), migrated: false });
      return null;
    })().finally(() => { persistedShortSearchIndexLoaded = true; persistedShortSearchIndexPromise = null; });
    return persistedShortSearchIndexPromise;
  }

  async function restoreShortSearchIndexRecord(books, record, options = {}) {
    if (!options.task) {
      const key = catalogSnapshotTaskKey('restore:short', books); if (searchIndexCache.books === books) searchIndexCache.taskKey = key;
      return runCatalogHeavyTask(key, task => restoreShortSearchIndexRecord(books, record, { ...options, task }), { ...options, isCurrent: () => books === combinedBooks() });
    }
    const task = options.task;
    if (!indexRecordMatchesRelease(record, 'searchIndexShort', { books }) || indexNeedsTitleRepair(record)) return null;
    if (!record || record.version !== 1 || record.bookCount !== books.length || !Array.isArray(record.data?.shortAnyBooks)) return null;
    // Do not materialize a potentially very large Map in one main-thread task.
    // Copy postings in small batches so scrolling and input remain responsive.
    const shortAnyBooks = new Map();
    const entries = record.data.shortAnyBooks;
    const CHUNK = 400;
    for (let start = 0; start < entries.length; start += CHUNK) {
      const end = Math.min(entries.length, start + CHUNK);
      for (let i = start; i < end; i++) shortAnyBooks.set(entries[i][0], entries[i][1]);
      if (end < entries.length) await catalogTaskCheckpoint(task);
    }
    return accountSearchIndexMemory({
      fields: new Map(), grams: new Map(), shortGrams: new Map(),
      shortAnyBooks, editionGroups: new Map(),
      ...storedIndexSnapshotMetadata(record), order: null, bookCount: books.length, partial: true, pluginReleaseVersion: record.pluginReleaseVersion, sourceTitleLayout: record.sourceTitleLayout,
      storedSavedAt: record.savedAt ?? null, numericPostings: true
    }, { task });
  }

  function serializeSearchIndex(index, books) {
    // Live and restored indexes use the same numeric postings. Keep the legacy
    // conversion only for records created by an earlier running version.
    const bookToPosition = index.order || new Map(books.map((book, position) => [book, position]));
    const serializePositions = postings => postings instanceof Uint32Array ? postings :
      Uint32Array.from([...postings].map(book => typeof book === 'number' ? book : bookToPosition.get(book))
        .filter(position => Number.isInteger(position) && position >= 0 && position < books.length));
    const serializePostingMap = map => [...map.entries()].map(([key, postings]) => [key, serializePositions(postings)]);
    // Token strings occur repeatedly in trigram and short-gram posting lists.
    // Store each distinct token once and persist numeric token IDs in those lists.
    let tokenDictionary = Array.isArray(index.tokenDictionary) ? index.tokenDictionary : [];
    let tokenIds = null;
    const tokenId = token => {
      if (!tokenIds) {
        tokenDictionary = tokenDictionary.slice();
        tokenIds = new Map(tokenDictionary.map((value, id) => [value, id]));
      }
      let id = tokenIds.get(token);
      if (id === undefined) { id = tokenDictionary.length; tokenIds.set(token, id); tokenDictionary.push(token); }
      return id;
    };
    const serializeTokenMap = map => [...map.entries()].map(([key, tokens]) => {
      if (tokens instanceof Uint32Array && Array.isArray(index.tokenDictionary)) return [key, tokens];
      const ids = [...tokens].map(tokenId).sort((a, b) => a - b);
      return [key, Uint32Array.from(ids)];
    });
    const fields = [...index.fields.entries()].map(([field, map]) => [field, serializePostingMap(map)]);
    const grams = [...index.grams.entries()].map(([field, map]) => [field, serializeTokenMap(map)]);
    const shortGrams = [...index.shortGrams.entries()].map(([field, map]) => [field, serializeTokenMap(map)]);
    const shortAnyBooks = serializePostingMap(index.shortAnyBooks);
    const editionGroups = [...index.editionGroups.entries()].map(([key, members]) => [key, serializePositions(members)]);
    return { fields, grams, shortGrams, tokenDictionary, shortAnyBooks, editionGroups };
  }

  async function serializeSearchIndexCooperatively(index, books, isCurrent = () => true, options = {}) {
    if (!options.task) return runCatalogHeavyTask(catalogSnapshotTaskKey('serialize:search', books),
      task => serializeSearchIndexCooperatively(index, books, isCurrent, { ...options, task }),
      { ...options, optional: true, isCurrent }).catch(error => { if (error?.name === 'AbortError') return null; throw error; });
    const task = options.task;
    // Pre-v9 records keep string token sets. Preserve their migration path;
    // current builds/restores share typed buffers and only need cheap wrappers.
    if (!Array.isArray(index.tokenDictionary)) return isCurrent() ? serializeSearchIndex(index, books) : null;
    let count = 0;
    const serializeMap = async map => {
      const entries = [];
      for (const [key, positions] of map) {
        if (!(positions instanceof Uint32Array)) return null;
        entries.push([key, positions]);
        if (++count % 256 === 0) { await catalogTaskCheckpoint(task); if (!isCurrent()) return null; }
      }
      return entries;
    };
    const fields = [], grams = [], shortGrams = [];
    for (const [source, target] of [[index.fields, fields], [index.grams, grams], [index.shortGrams, shortGrams]]) {
      for (const [field, map] of source) {
        const entries = await serializeMap(map);
        if (!entries || !isCurrent()) return null;
        target.push([field, entries]);
      }
    }
    const shortAnyBooks = await serializeMap(index.shortAnyBooks);
    if (!shortAnyBooks || !isCurrent()) return null;
    const editionGroups = await serializeMap(index.editionGroups);
    if (!editionGroups || !isCurrent()) return null;
    return { fields, grams, shortGrams, tokenDictionary: index.tokenDictionary, shortAnyBooks, editionGroups };
  }

  async function restoreSearchIndexRecord(books, record, options = {}) {
    if (!options.task) {
      const key = catalogSnapshotTaskKey('restore:search', books); if (searchIndexCache.books === books) searchIndexCache.taskKey = key;
      return runCatalogHeavyTask(key, task => restoreSearchIndexRecord(books, record, { ...options, task }), { ...options, isCurrent: () => books === combinedBooks() });
    }
    const task = options.task;
    if (!indexRecordMatchesRelease(record, 'searchIndex', { books }) || indexNeedsTitleRepair(record)) return null;
    // Release and book count are O(1) checks; no catalogue fingerprint scan.
    if (!record || ![5, 6, 7, 8, 9, 10].includes(record.version) || record.bookCount !== books.length || !record.data ||
        (record.version >= 9 && !Array.isArray(record.data.tokenDictionary))) return null;
    let shortEntries = record.data.shortAnyBooks;
    if (record.version >= 10 && !Array.isArray(shortEntries)) {
      const shortRecord = await loadPersistedShortSearchIndexRecord({ task });
      if (!indexRecordMatchesRelease(shortRecord, 'searchIndexShort', { books }) || indexNeedsTitleRepair(shortRecord) || shortRecord.bookCount !== books.length || shortRecord.savedAt !== record.data.shortIndexSavedAt ||
          !Array.isArray(shortRecord.data?.shortAnyBooks)) {
        diagLog('index_restore_skip', { index: 'search', reason: 'short-sidecar-missing-or-stale', recordVersion: record.version });
        return null;
      }
      shortEntries = shortRecord.data.shortAnyBooks;
    }
    // A one/two-character query needs only the compact direct postings. Restoring
    // every token/trigram Map and Set first can multiply a 15MB stored record into
    // millions of JS objects and take tens of seconds. Keep numeric positions and
    // materialize only the one requested posting when the short query executes.
    if (options.shortOnly && record.version >= 9 && Array.isArray(shortEntries)) {
      return accountSearchIndexMemory({
        fields: new Map(), grams: new Map(), shortGrams: new Map(),
        shortAnyBooks: new Map(shortEntries), editionGroups: new Map(),
        ...storedIndexSnapshotMetadata(record), order: null, bookCount: books.length, partial: true, pluginReleaseVersion: record.pluginReleaseVersion, sourceTitleLayout: record.sourceTitleLayout,
        storedSavedAt: record.savedAt ?? null, numericPostings: true
      }, { task });
    }
    const index = { ...storedIndexSnapshotMetadata(record), fields: new Map(), grams: new Map(), shortGrams: new Map(), shortAnyBooks: new Map(), editionGroups: new Map(), order: new Map(), tokenDictionary: record.data.tokenDictionary || null, bookCount: books.length, partial: false, pluginReleaseVersion: record.pluginReleaseVersion, sourceTitleLayout: record.sourceTitleLayout, storedSavedAt: record.savedAt ?? null, numericPostings: true };
    const CHUNK = 400;
    for (let start = 0; start < books.length; start += CHUNK) {
      if (catalogRefreshInProgress) return null;
      const end = Math.min(books.length, start + CHUNK);
      for (let i = start; i < end; i++) index.order.set(books[i], i);
      if (end < books.length) await catalogTaskCheckpoint(task);
    }
    // Persisted postings already contain sorted catalogue positions. Keep them
    // numeric on restore instead of expanding every position into a JS Set of
    // book-object references (the dominant 80+ second startup cost in v233).
    // Query execution resolves only the matching positions to book objects.
    const restorePositionMap = async entries => {
      const result = new Map();
      const source = entries || [];
      for (let start = 0; start < source.length; start += 1200) {
        if (catalogRefreshInProgress) return null;
        const end = Math.min(source.length, start + 1200);
        for (let i = start; i < end; i++) {
          const [key, positions] = source[i];
          result.set(key, positions instanceof Uint32Array ? positions : Uint32Array.from(positions || []));
        }
        if (end < source.length) await catalogTaskCheckpoint(task);
      }
      return result;
    };
    const restoreTokenMap = async entries => {
      const result = new Map();
      const dictionary = record.version >= 9 ? (record.data.tokenDictionary || []) : null;
      const source = entries || [];
      for (let start = 0; start < source.length; start += 1200) {
        if (catalogRefreshInProgress) return null;
        const end = Math.min(source.length, start + 1200);
        for (let i = start; i < end; i++) {
          const values = source[i][1] || [];
          // Version 9 stores token IDs as sorted Uint32Array postings. Keep
          // those arrays intact; converting every ID back to a string Set was
          // another large source of restore time and memory.
          if (dictionary) result.set(source[i][0], values instanceof Uint32Array ? values : Uint32Array.from(values));
          else result.set(source[i][0], new Set(values));
        }
        if (end < source.length) await catalogTaskCheckpoint(task);
      }
      return result;
    };
    for (const [field, entries] of record.data.fields || []) { const restored = await restorePositionMap(entries); if (catalogRefreshInProgress || !restored) return null; index.fields.set(field, restored); }
    for (const [field, entries] of record.data.grams || []) { const restored = await restoreTokenMap(entries); if (catalogRefreshInProgress || !restored) return null; index.grams.set(field, restored); }
    for (const [field, entries] of record.data.shortGrams || []) { const restored = await restoreTokenMap(entries); if (catalogRefreshInProgress || !restored) return null; index.shortGrams.set(field, restored); }
    index.shortAnyBooks = await restorePositionMap(shortEntries);
    if (catalogRefreshInProgress || !index.shortAnyBooks) return null;
    index.editionGroups = await restorePositionMap(record.data.editionGroups);
    if (catalogRefreshInProgress || !index.editionGroups) return null;
    if (SEARCH_INDEX_FIELDS.some(field => !index.fields.has(field) || !index.grams.has(field) || !index.shortGrams.has(field))) return null;
    return accountSearchIndexMemory(index, { task });
  }

  // Exact index-payload bytes for persisted delta-varint column indexes.
  // IndexedDB does not expose physical page/record overhead. This counts the
  // actual UTF-8 gram keys and binary Uint8Array postings, not a JS object-size estimate.
  function measureDeltaVarintFieldRecordBytes(record) {
    if (record?.data?.format !== 'delta-varint-v1' || !Array.isArray(record.data.postings) || typeof TextEncoder !== 'function') return null;
    const encoder = new TextEncoder();
    let bytes = 0;
    for (const entry of record.data.postings) {
      if (!Array.isArray(entry) || !(entry[1] instanceof Uint8Array)) return null;
      bytes += encoder.encode(String(entry[0])).byteLength + entry[1].byteLength;
    }
    return bytes;
  }

  async function estimateStoredSizeBytes(value) {
    // Approximate structured-clone storage size; typed arrays use their exact byteLength.
    const stack = [value];
    const seen = new Set();
    let bytes = 0, visited = 0;
    while (stack.length) {
      const item = stack.pop();
      if (++visited % 6000 === 0) await delay(0);
      if (item == null) { bytes += 4; continue; }
      if (typeof item === 'string') { bytes += item.length * 2 + 8; continue; }
      if (typeof item === 'number' || typeof item === 'boolean') { bytes += 8; continue; }
      if (typeof item !== 'object' || seen.has(item)) continue;
      seen.add(item);
      if (ArrayBuffer.isView(item)) { bytes += item.byteLength + 16; continue; }
      if (item instanceof ArrayBuffer) { bytes += item.byteLength; continue; }
      if (item instanceof Map) { for (const [k, v] of item) { stack.push(k, v); bytes += 16; } }
      else if (item instanceof Set) { for (const v of item) { stack.push(v); bytes += 8; } }
      else if (Array.isArray(item)) { bytes += 16 + item.length * 8; for (const v of item) stack.push(v); }
      else { for (const [k, v] of Object.entries(item)) { bytes += k.length * 2 + 8; stack.push(v); } }
    }
    return bytes;
  }

  // Persist derived indexes as gzip-compressed JSON. The live in-memory indexes
  // are untouched, so lookup speed and result semantics remain identical; only
  // the IndexedDB representation is compressed. Uint32 and Uint8 postings are
  // base64 encoded before gzip to avoid expanding binary lists into JSON numbers.
  function uint8ToBase64(bytes) {
    let binary = '';
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length)));
    }
    return btoa(binary);
  }

  function base64ToBytes(value) {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function encodeSortedPositions(value) {
    // Posting lists are generated in catalogue order. Delta-varints store the
    // distance between adjacent positions, usually in a single byte.
    let bytes = new Uint8Array(Math.max(64, value.length));
    let offset = 0, previous = -1, sorted = true;
    for (let i = 0; i < value.length; i += 1) {
      const position = value[i];
      if (!Number.isInteger(position) || position < 0 || position < previous) { sorted = false; break; }
      let delta = position - previous;
      previous = position;
      while (delta >= 0x80) {
        if (offset >= bytes.length) { const grown = new Uint8Array(bytes.length * 2); grown.set(bytes); bytes = grown; }
        bytes[offset++] = (delta & 0x7f) | 0x80;
        delta = Math.floor(delta / 0x80);
      }
      if (offset >= bytes.length) { const grown = new Uint8Array(bytes.length * 2); grown.set(bytes); bytes = grown; }
      bytes[offset++] = delta;
    }
    return sorted ? bytes.slice(0, offset) : null;
  }

  function decodeSortedPositions(bytes) {
    const positions = new Uint32Array(bytes.length);
    let count = 0, value = 0, shift = 0, previous = -1;
    for (let i = 0; i < bytes.length; i += 1) {
      const byte = bytes[i];
      value += (byte & 0x7f) * (2 ** shift);
      if (byte & 0x80) { shift += 7; continue; }
      previous += value;
      positions[count++] = previous;
      value = 0; shift = 0;
    }
    return positions.slice(0, count);
  }

  function base64ToUint32(value) {
    const bytes = base64ToBytes(value);
    const aligned = bytes.slice();
    return new Uint32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 4);
  }

  function serializeIndexRecordJson(record) {
    return JSON.stringify(record, (_key, value) => {
      if (value instanceof Uint8Array) return { __bookCatalogTypedArray: 'u8', base64: uint8ToBase64(value) };
      if (!(value instanceof Uint32Array)) return value;
      const deltas = encodeSortedPositions(value);
      if (deltas) return { __bookCatalogTypedArray: 'u32delta', base64: uint8ToBase64(deltas) };
      return { __bookCatalogTypedArray: 'u32', base64: uint8ToBase64(new Uint8Array(value.buffer, value.byteOffset, value.byteLength)) };
    });
  }

  function indexStorageAbortError() {
    const error = new Error('index storage task cancelled');
    error.name = 'AbortError';
    return error;
  }

  function checkIndexStorageTaskCurrent(options = {}) {
    if (options.signal?.aborted || options.task?.signal?.aborted ||
        options.isCurrent?.() === false || options.task?.isCurrent?.() === false) throw indexStorageAbortError();
  }

  // One owner for the legacy related-index gzip workers. The scheduler yields
  // its CPU slot while the worker runs; cancellation still owns and settles the
  // pending message so no worker, timer or AbortSignal listener survives it.
  async function runIndexRecordWorker(source, prepareMessage, timeoutMs, label, options = {}) {
    checkIndexStorageTaskCurrent(options);
    let worker, objectUrl, timer, settled = false, finish;
    const signals = Array.from(new Set([options.signal, options.task?.signal].filter(Boolean)));
    const onAbort = () => finish(indexStorageAbortError());
    const cleanup = () => {
      clearTimeout(timer); timer = undefined;
      for (const signal of signals) signal.removeEventListener('abort', onAbort);
      if (worker) {
        worker.onmessage = worker.onerror = worker.onmessageerror = null;
        try { worker.terminate(); } catch (_) {}
        worker = null;
      }
      if (objectUrl) { try { URL.revokeObjectURL(objectUrl); } catch (_) {} objectUrl = null; }
    };
    const pending = new Promise((resolve, reject) => {
      finish = (error, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (error) reject(error); else resolve(value);
      };
      try {
        for (const signal of signals) signal.addEventListener('abort', onAbort, { once: true });
        checkIndexStorageTaskCurrent(options);
        objectUrl = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
        worker = new Worker(objectUrl);
        checkIndexStorageTaskCurrent(options);
        timer = setTimeout(() => finish(new Error(`index ${label} worker timeout`)), timeoutMs);
        worker.onmessage = event => event.data?.ok ? finish(null, event.data) : finish(new Error(event.data?.error || `index ${label} worker failed`));
        worker.onerror = error => finish(error instanceof Error ? error : new Error(error?.message || `index ${label} worker unavailable`));
        worker.onmessageerror = () => finish(new Error(`index ${label} worker message could not be decoded`));
        const message = prepareMessage();
        checkIndexStorageTaskCurrent(options);
        worker.postMessage(message.value, message.transfer || []);
      } catch (error) { finish(error); }
    });
    // A scheduler may reject its wait before the message settles. The finally
    // below settles that abandoned message, and this handler observes it too.
    pending.catch(() => {});
    try {
      const result = await (options.task?.wait ? options.task.wait(pending) : pending);
      checkIndexStorageTaskCurrent(options);
      return result;
    } finally {
      if (!settled) finish(indexStorageAbortError());
      cleanup();
    }
  }

  async function compressIndexRecordInWorker(record, options = {}) {
    checkIndexStorageTaskCurrent(options);
    if (typeof Worker !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || typeof Blob !== 'function') return null;
    const source = [uint8ToBase64.toString(), encodeSortedPositions.toString(), serializeIndexRecordJson.toString(),
      "self.onmessage = async function(event) { try {",
      "const record = event.data; const payload = new TextEncoder().encode(serializeIndexRecordJson(record));",
      "const compressedData = await new Response(new Blob([payload]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer();",
      "self.postMessage({ok:true, compressedData, rawPayloadBytes:payload.byteLength}, [compressedData]);",
      "} catch(error) { self.postMessage({ok:false,error:String(error && error.message || error)}); } };"
    ].join('\n');
    try {
      // Never transfer live posting buffers into the compression worker.
      return await runIndexRecordWorker(source, () => ({ value: record }), 120000, 'compression', options);
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      checkIndexStorageTaskCurrent(options);
      diagLog('index_compress_worker_fallback', { index: record?.key, reason: String(error?.message || error) });
      return null;
    }
  }

  async function runGeneralIndexStorageTask(record, operation, options = {}) {
    if (typeof BookCatalogIndexCodec !== 'object') throw new Error('רכיב אחסון האינדקס אינו זמין');
    const work = context => BookCatalogIndexCodec[operation](record, {
      ...options, signal: context.signal || options.signal,
      isCurrent: context.isCurrent || options.isCurrent,
      pause: () => context.checkpoint ? context.checkpoint() : delay(0),
      wait: promise => context.wait ? context.wait(promise) : promise,
      onAllocation: (bytes, detail) => { context.accountMemory?.(bytes, detail); options.onAllocation?.(bytes, detail); },
      onProfile: profile => { diagLog('index_binary_codec_profile', { index: record.key, ...profile }); options.onProfile?.(profile); },
      onWorkerFallback: error => diagLog('index_binary_worker_fallback', { index: record.key, operation, message: String(error?.message || error) })
    });
    const taskKey = `${record.key}:${operation}:${record.version}:${record.savedAt}:${record.indexSchemaVersion}:${record.normalizationVersion}:${JSON.stringify(record.snapshot || null)}`;
    return typeof runIndexStorageCodecTask === 'function'
      ? runIndexStorageCodecTask(taskKey, work, options)
      : work({ signal: options.signal, isCurrent: options.isCurrent });
  }

  async function compressIndexRecord(record, options = {}) {
    checkIndexStorageTaskCurrent(options);
    if (record?.key === 'searchIndex' || record?.key === 'searchIndexShort') {
      if (record.storageFormat) return record;
      return runGeneralIndexStorageTask(record, 'pack', options);
    }
    if (typeof CompressionStream !== 'function' || typeof DecompressionStream !== 'function' ||
        typeof TextEncoder !== 'function' || typeof TextDecoder !== 'function' ||
        typeof Blob !== 'function' || typeof Response !== 'function' ||
        typeof btoa !== 'function' || typeof atob !== 'function') return record;
    const workerResult = await compressIndexRecordInWorker(record, options);
    checkIndexStorageTaskCurrent(options);
    if (workerResult) return {
      key: record.key, version: record.version, bookCount: record.bookCount, savedAt: record.savedAt,
      snapshot: record.snapshot, indexSchemaVersion: record.indexSchemaVersion, normalizationVersion: record.normalizationVersion,
      sourceTitleLayout: record.sourceTitleLayout, pluginReleaseVersion: record.pluginReleaseVersion, storageFormat: 'gzip-json-v1', compressedData: workerResult.compressedData,
      sizeBytes: workerResult.compressedData.byteLength, rawPayloadBytes: workerResult.rawPayloadBytes
    };
    const payload = new TextEncoder().encode(serializeIndexRecordJson(record));
    const compressedStream = new Blob([payload]).stream().pipeThrough(new CompressionStream('gzip'));
    const compressedData = await new Response(compressedStream).arrayBuffer();
    return {
      key: record.key, version: record.version, bookCount: record.bookCount, savedAt: record.savedAt,
      snapshot: record.snapshot, indexSchemaVersion: record.indexSchemaVersion, normalizationVersion: record.normalizationVersion,
      sourceTitleLayout: record.sourceTitleLayout, pluginReleaseVersion: record.pluginReleaseVersion, storageFormat: 'gzip-json-v1', compressedData, sizeBytes: compressedData.byteLength, rawPayloadBytes: payload.byteLength
    };
  }

  function prepareRelatedIndexRecord(parsed, relatedIndexKey, transferables = null) {
    if (!parsed || !Array.isArray(parsed.entries)) return parsed;
    const transferEntries = [];
    let transferBytes = 0;
    for (const entry of parsed.entries) {
      if (!Array.isArray(entry)) continue;
      let posting = entry[1];
      if (posting && typeof posting.base64 === 'string') {
        if (posting.__bookCatalogTypedArray === 'u8') posting = base64ToBytes(posting.base64);
        else if (posting.__bookCatalogTypedArray === 'u32') posting = base64ToUint32(posting.base64);
        else if (posting.__bookCatalogTypedArray === 'u32delta') posting = decodeSortedPositions(base64ToBytes(posting.base64));
      } else if (Array.isArray(posting) && posting.every(pos => Number.isInteger(pos) && pos >= 0 && pos <= 0xffffffff)) {
        // Legacy v1/v2 arrays preserve their display order. Transfer valid
        // numeric postings rather than cloning hundreds of thousands of numbers.
        posting = Uint32Array.from(posting);
      }
      entry[1] = posting;
      if (!entry[2]) entry[2] = relatedIndexKey === 'topics' ? canonicalTopicKey(entry[0]) : normalizeAuthorKey(entry[0]);
      if (transferables && (posting instanceof Uint32Array || posting instanceof Uint8Array) && posting.byteLength) {
        transferEntries.push(entry);
        transferBytes += Math.ceil(posting.byteLength / 4) * 4;
      }
    }
    if (transferEntries.length === 1) transferables.push(transferEntries[0][1].buffer);
    else if (transferEntries.length > 1) {
      // A single arena avoids a large transfer list for thousands of tiny
      // author/topic postings. These views remain read-only after restoration.
      const buffer = new ArrayBuffer(transferBytes);
      let offset = 0;
      for (const entry of transferEntries) {
        const posting = entry[1];
        const view = posting instanceof Uint32Array ? new Uint32Array(buffer, offset, posting.length) : new Uint8Array(buffer, offset, posting.length);
        view.set(posting);
        entry[1] = view;
        offset += Math.ceil(posting.byteLength / 4) * 4;
      }
      transferables.push(buffer);
    }
    // Related lookup needs only membership, order and labels. Native JSON.parse
    // avoids invoking a reviver on the old duplicate metadata/fingerprints, and
    // this narrow result never clones that unused catalogue back to the UI.
    return { key: parsed.key, version: parsed.version, savedAt: parsed.savedAt,
      snapshot: parsed.snapshot, indexSchemaVersion: parsed.indexSchemaVersion, normalizationVersion: parsed.normalizationVersion,
      bookCount: parsed.bookCount, pluginReleaseVersion: parsed.pluginReleaseVersion, format: parsed.format, entries: parsed.entries };
  }

  async function decompressIndexRecordInWorker(record, relatedIndexKey = null, options = {}) {
    checkIndexStorageTaskCurrent(options);
    if (typeof Worker !== 'function' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function' || typeof Blob !== 'function') return null;
    const related = relatedIndexKey === 'topics' || relatedIndexKey === 'authors';
    const startedAt = searchDiagNow();
    const workerSource = [
      clean.toString(), normalizeText.toString(), canonicalTopicKey.toString(), normalizeAuthorKey.toString(),
      'const AUTHOR_PREFIXES = ' + JSON.stringify(AUTHOR_PREFIXES) + ';',
      'const AUTHOR_SUFFIXES = ' + JSON.stringify(AUTHOR_SUFFIXES) + ';',
      'const AUTHOR_MINOR_SUFFIXES = ' + JSON.stringify(AUTHOR_MINOR_SUFFIXES) + ';',
      base64ToBytes.toString(), base64ToUint32.toString(), decodeSortedPositions.toString(), prepareRelatedIndexRecord.toString(),
      "self.onmessage = async function(event) {",
      "  try {",
      "    const startedAt = performance.now();",
      "    const compressed = event.data;",
      "    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));",
      "    const json = await new Response(stream).text();",
      "    const inflateMs = performance.now() - startedAt;",
      "    const parseStartedAt = performance.now();",
      "    const relatedKind = " + JSON.stringify(related ? relatedIndexKey : '') + ";",
      "    let parsed; const transferables = []; let profile = null;",
      "    if (relatedKind) {",
      "      const raw = JSON.parse(json);",
      "      const parseMs = performance.now() - parseStartedAt;",
      "      const prepareStartedAt = performance.now();",
      "      parsed = prepareRelatedIndexRecord(raw, relatedKind, transferables);",
      "      profile = {inflateMs, parseMs, prepareMs:performance.now()-prepareStartedAt, processingMs:performance.now()-startedAt, legacyMetadataDropped:Boolean(raw && raw.bookMeta), transferredBuffers:transferables.length, transferredBytes:transferables.reduce((sum,buffer)=>sum+buffer.byteLength,0)};",
      "    } else parsed = JSON.parse(json, function(_key, value) {",
      "      if (!value || typeof value.base64 !== 'string') return value;",
      "      const binary = atob(value.base64);",
      "      const bytes = new Uint8Array(binary.length);",
      "      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);",
      "      if (value.__bookCatalogTypedArray === 'u8') return bytes; if (value.__bookCatalogTypedArray === 'u32') { const aligned = bytes.slice(); return new Uint32Array(aligned.buffer, aligned.byteOffset, aligned.byteLength / 4); }",
      "      if (value.__bookCatalogTypedArray === 'u32delta') { const positions = new Uint32Array(bytes.length); let count = 0, n = 0, shift = 0, previous = -1; for (let i = 0; i < bytes.length; i++) { const b = bytes[i]; n += (b & 127) * Math.pow(2, shift); if (b & 128) { shift += 7; continue; } previous += n; positions[count++] = previous; n = 0; shift = 0; } return positions.slice(0, count); }",
      "      return value;",
      "    });",
      "    self.postMessage({ ok: true, value: parsed, profile }, transferables);",
      "  } catch (error) { self.postMessage({ ok: false, error: String(error && error.message || error) }); }",
      "};"
    ].join('\n');
    try {
      const result = await runIndexRecordWorker(workerSource, () => {
        // This owned copy can be transferred; the saved payload remains usable.
        const buffer = record.compressedData.slice(0);
        return { value: buffer, transfer: [buffer] };
      }, 60000, 'decompression', options);
      if (related && result.profile) {
        const profile = result.profile;
        const roundTripMs = searchDiagNow() - startedAt;
        diagLog('related_index_decode_profile', { index: relatedIndexKey, mode: 'worker', version: record.version,
          compressedBytes: record.compressedData.byteLength, rawPayloadBytes: record.rawPayloadBytes ?? null,
          inflateMs: +profile.inflateMs.toFixed(3), parseMs: +profile.parseMs.toFixed(3), prepareMs: +profile.prepareMs.toFixed(3),
          processingMs: +profile.processingMs.toFixed(3), roundTripMs: +roundTripMs.toFixed(3),
          overheadAndWaitMs: +Math.max(0, roundTripMs - profile.processingMs).toFixed(3),
          legacyMetadataDropped: profile.legacyMetadataDropped, transferredBuffers: profile.transferredBuffers, transferredBytes: profile.transferredBytes });
      }
      return result.value;
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      checkIndexStorageTaskCurrent(options);
      diagLog('index_decompress_worker_fallback', { reason: String(error?.message || error) });
      return null;
    }
  }

  async function decompressIndexRecord(record, relatedIndexKey = null, options = {}) {
    checkIndexStorageTaskCurrent(options);
    if (record?.storageFormat === 'binary-search-v1' || record?.storageFormat === 'gzip-binary-search-v1') {
      return runGeneralIndexStorageTask(record, 'unpack', options);
    }
    if ((record?.key === 'searchIndex' || record?.key === 'searchIndexShort') && record.storageFormat === 'gzip-json-v1') {
      return runGeneralIndexStorageTask(record, 'unpack', options);
    }
    if (!record || record.storageFormat !== 'gzip-json-v1' || !record.compressedData) return record;
    const workerResult = await decompressIndexRecordInWorker(record, relatedIndexKey, options);
    checkIndexStorageTaskCurrent(options);
    if (workerResult) return workerResult;
    if (record.key === 'searchIndex' || record.key === 'searchIndexShort') {
      // Legacy gzip/JSON can require one enormous JSON.parse task. If its
      // worker is unavailable, discard only this derived cache and let the
      // normal snapshot-aware build path regenerate it cooperatively.
      throw Object.assign(new Error('יש לבנות מחדש את האינדקס הישן; פענוח ברקע אינו זמין'), { code: 'catalog_index_rebuild_required', rebuildRequired: true });
    }
    const startedAt = searchDiagNow();
    const stream = new Blob([record.compressedData]).stream().pipeThrough(new DecompressionStream('gzip'));
    const json = await new Response(stream).text();
    if (relatedIndexKey === 'topics' || relatedIndexKey === 'authors') {
      const inflateMs = searchDiagNow() - startedAt;
      const parseStartedAt = searchDiagNow();
      const raw = JSON.parse(json);
      const parseMs = searchDiagNow() - parseStartedAt;
      const prepareStartedAt = searchDiagNow();
      const parsed = prepareRelatedIndexRecord(raw, relatedIndexKey);
      diagLog('related_index_decode_profile', { index: relatedIndexKey, mode: 'fallback', version: record.version,
        compressedBytes: record.compressedData.byteLength, rawPayloadBytes: record.rawPayloadBytes ?? null,
        inflateMs: +inflateMs.toFixed(3), parseMs: +parseMs.toFixed(3), prepareMs: +(searchDiagNow() - prepareStartedAt).toFixed(3),
        processingMs: +(searchDiagNow() - startedAt).toFixed(3), legacyMetadataDropped: Boolean(raw?.bookMeta) });
      return parsed;
    }
    return JSON.parse(json, (_key, value) => {
      if (!value || typeof value.base64 !== 'string') return value;
      if (value.__bookCatalogTypedArray === 'u8') return base64ToBytes(value.base64);
      if (value.__bookCatalogTypedArray === 'u32') return base64ToUint32(value.base64);
      if (value.__bookCatalogTypedArray === 'u32delta') return decodeSortedPositions(base64ToBytes(value.base64));
      return value;
    });
  }

  function scheduleIndexRecordCompression(key, record) {
    if (!indexRecordPersistenceEnabled(key) || !indexRecordMatchesRelease(record, key, { log: false })) return;
    const schedule = callback => {
      if (typeof requestIdleCallback === 'function') requestIdleCallback(callback, { timeout: 5000 });
      else setTimeout(callback, 1800);
    };
    schedule(async () => {
      let db;
      try {
        if (!indexRecordPersistenceEnabled(key)) return;
        const packed = await compressIndexRecord(record);
        if (packed === record || !indexRecordPersistenceEnabled(key)) return;
        db = await openCatalogCache();
        let written = false;
        await new Promise((resolve, reject) => {
          const tx = db.transaction('catalogs', 'readwrite');
          const store = tx.objectStore('catalogs');
          const request = store.get(key);
          request.onsuccess = () => {
            const current = request.result;
            // Never let a delayed migration overwrite a newer index build.
            const legacySearch = (key === 'searchIndex' || key === 'searchIndexShort') && current?.storageFormat === 'gzip-json-v1';
            if (indexRecordPersistenceEnabled(key) && indexRecordMatchesRelease(current, key, { log: false }) && (!current.storageFormat || legacySearch) && current.savedAt === record.savedAt) {
              putIndexRecordWithRelease(store, packed); written = true;
            }
          };
          request.onerror = () => reject(request.error);
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('index migration aborted'));
        });
        if (!written) return;
        if (Number.isFinite(packed.sizeBytes)) saveIndexSize(key === 'searchIndex' ? 'search' : key === 'searchIndexShort' ? 'search-short' : key.replace(/Index$/, ''), packed.compressedData.byteLength, true);
        if (key === 'searchIndexShort') clearIndexSize('search');
        void refreshIndexSizes();
      } catch (error) {
        console.debug('[book-catalog] index compression migration skipped', key, error);
      } finally { try { db?.close(); } catch (_) {} }
    });
  }

  function saveIndexSize(key, bytes, exact = true) {
    if (!Number.isFinite(bytes) || bytes < 0) return;
    try {
      const current = JSON.parse(localStorage.getItem(INDEX_SIZE_META_KEY) || '{}');
      current[key] = { bytes, exact: Boolean(exact), measuredAt: Date.now() };
      localStorage.setItem(INDEX_SIZE_META_KEY, JSON.stringify(current));
    } catch (_) { /* size metadata is optional */ }
  }

  function clearIndexSize(key) {
    try { const current = JSON.parse(localStorage.getItem(INDEX_SIZE_META_KEY) || '{}'); delete current[key]; localStorage.setItem(INDEX_SIZE_META_KEY, JSON.stringify(current)); } catch (_) { /* optional metadata */ }
  }

  function readIndexSize(key) {
    try {
      const current = JSON.parse(localStorage.getItem(INDEX_SIZE_META_KEY) || '{}');
      const item = current?.[key];
      return item && Number.isFinite(item.bytes) && item.bytes >= 0
        ? { bytes: item.bytes, exact: item.exact === true, measuredAt: item.measuredAt || null }
        : null;
    } catch (_) { return null; }
  }

  function formatIndexSize(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return 'גודל לא ידוע';
    if (bytes < 1024) return `${bytes.toLocaleString('he-IL')} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  const searchIndexCompactions = new Set();
  function splitSearchIndexRecord(record) {
    const { shortAnyBooks, ...data } = record.data;
    return {
      main: { ...storedIndexSnapshotMetadata(record), key: 'searchIndex', version: 10, savedAt: record.savedAt, bookCount: record.bookCount, sourceTitleLayout: record.sourceTitleLayout, pluginReleaseVersion: record.pluginReleaseVersion,
        data: { ...data, shortIndexSavedAt: record.savedAt } },
      short: { ...storedIndexSnapshotMetadata(record), key: 'searchIndexShort', version: 1, savedAt: record.savedAt, bookCount: record.bookCount, sourceTitleLayout: record.sourceTitleLayout, pluginReleaseVersion: record.pluginReleaseVersion,
        data: { shortAnyBooks } }
    };
  }

  function scheduleSearchIndexCompaction(storedRecord, record) {
    if (!indexRecordMatchesRelease(record, 'searchIndex', { log: false }) || !indexRecordMatchesRelease(storedRecord, 'searchIndex', { log: false })) return;
    const migrationKey = `${record.savedAt}|${record.bookCount}`;
    if (searchIndexCompactions.has(migrationKey)) return;
    searchIndexCompactions.add(migrationKey);
    const generation = searchIndexPersistenceGeneration;
    const current = () => generation === searchIndexPersistenceGeneration && combinedBooks().length === record.bookCount && !indexNeedsTitleRepair(record) &&
      state.refreshSettings.indexesEnabled && state.refreshSettings.indexes?.search !== false;
    const run = async () => {
      if (!current()) { searchIndexCompactions.delete(migrationKey); return; }
      if (searchInProgress || catalogRefreshInProgress || catalogExportRunning || allIndexesWarmupRunning) { setTimeout(run, 4000); return; }
      const startedAt = searchDiagNow();
      let db;
      try {
        const split = splitSearchIndexRecord(record);
        const packedMain = await compressIndexRecord(split.main);
        const packedShort = await compressIndexRecord(split.short);
        if (!packedMain.compressedData || !packedShort.compressedData || !current()) return;
        const nextBytes = packedMain.compressedData.byteLength + packedShort.compressedData.byteLength;
        db = await openCatalogCache();
        let written = false, previousBytes = null;
        await new Promise((resolve, reject) => {
          const tx = db.transaction('catalogs', 'readwrite');
          const store = tx.objectStore('catalogs');
          const mainRequest = store.get('searchIndex');
          const shortRequest = store.get('searchIndexShort');
          let mainReady = false, shortReady = false;
          const write = () => {
            if (!mainReady || !shortReady || !current()) return;
            const main = mainRequest.result, short = shortRequest.result;
            if (!indexRecordMatchesRelease(main, 'searchIndex', { log: false }) || main?.version !== 9 || main.savedAt !== record.savedAt || main.bookCount !== record.bookCount ||
                main.storageFormat !== storedRecord?.storageFormat || (short && short.savedAt > record.savedAt)) return;
            const mainBytes = main.compressedData?.byteLength;
            const shortBytes = short?.compressedData?.byteLength || 0;
            previousBytes = Number.isFinite(mainBytes) ? mainBytes + shortBytes : null;
            const migratingBinary = !['binary-search-v1', 'gzip-binary-search-v1'].includes(main.storageFormat) || !['binary-search-v1', 'gzip-binary-search-v1'].includes(short?.storageFormat);
            if (!migratingBinary && previousBytes !== null && nextBytes >= previousBytes) return;
            putIndexRecordWithRelease(store, packedMain); putIndexRecordWithRelease(store, packedShort); written = true;
          };
          mainRequest.onsuccess = () => { mainReady = true; write(); };
          shortRequest.onsuccess = () => { shortReady = true; write(); };
          tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('search index compaction aborted'));
        });
        if (!written) return;
        saveIndexSize('search-short', packedShort.compressedData.byteLength, true);
        saveIndexSize('search', nextBytes, true);
        if (persistedSearchIndexRecord === record) persistedSearchIndexRecord = split.main;
        persistedShortSearchIndexRecord = split.short;
        persistedShortSearchIndexLoaded = true;
        diagLog('index_compaction_complete', { index: 'search', fromVersion: 9, toVersion: 10,
          bookCount: record.bookCount, previousCompressedBytes: previousBytes, compressedBytes: nextBytes,
          savedBytes: previousBytes === null ? null : previousBytes - nextBytes,
          mainCompressedBytes: packedMain.compressedData.byteLength, shortCompressedBytes: packedShort.compressedData.byteLength,
          elapsedMs: +(searchDiagNow() - startedAt).toFixed(3), validation: 'snapshot-schema-normalization', pluginReleaseVersion: PLUGIN_RELEASE_VERSION, duplicateShortPostingsRemoved: true });
        void refreshIndexSizes();
      } catch (error) { diagLog('index_compaction_failed', { index: 'search', message: String(error?.message || error) }); }
      finally { try { db?.close(); } catch (_) {} searchIndexCompactions.delete(migrationKey); }
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => { void run(); }, { timeout: 15000 });
    else setTimeout(() => { void run(); }, 6000);
  }

  async function persistSearchIndex(index, books) {
    const diagPersistStarted = searchDiagNow(); const diagPersistWall = Date.now();
    const generation = ++searchIndexPersistenceGeneration;
    // The pending writer owns this index until its payload is committed.
    const releaseIndex = catalogMemoryBudget.pin('index:search');
    await delay(0);
    let db;
    try {
      if (!indexRecordMatchesRelease(index, 'searchIndex', { log: false }) || indexNeedsTitleRepair(index)) return false;
      const isCurrent = () => generation === searchIndexPersistenceGeneration && searchIndexCache.books === books && searchIndexCache.index === index && hostCatalogSnapshotCommitted() && recordMatchesCatalogSnapshot(index);
      const data = await serializeSearchIndexCooperatively(index, books, isCurrent);
      if (!data || !isCurrent()) return false;
      const serialized = {
        ...storedIndexSnapshotMetadata(index), key: 'searchIndex', version: 9, savedAt: Date.now(), bookCount: books.length, sourceTitleLayout: index.sourceTitleLayout, pluginReleaseVersion: index.pluginReleaseVersion,
        data
      };
      const { main: record, short: shortRecord } = splitSearchIndexRecord(serialized);
      await accountStoredIndexMemory(record, { optional: true, isCurrent });
      await accountStoredIndexMemory(shortRecord, { optional: true, isCurrent });
      if (!isCurrent()) return false;
      const storedRecord = await compressIndexRecord(record, { isCurrent });
      if (!isCurrent()) return false;
      const storedShortRecord = await compressIndexRecord(shortRecord, { isCurrent });
      diagLog('index_persist_prepared', { index: 'search', catalogueBooks: books.length, recordVersion: record.version,
        rawBytes: storedRecord.rawPayloadBytes ?? null, rawBytesEncoding: 'serialized-payload', compressedBytes: storedRecord?.compressedData?.byteLength ?? null,
        shortRawPayloadBytes: storedShortRecord.rawPayloadBytes ?? null, shortCompressedBytes: storedShortRecord?.compressedData?.byteLength ?? null,
        compressionRatio: storedRecord?.rawPayloadBytes ? +(storedRecord.compressedData.byteLength / storedRecord.rawPayloadBytes).toFixed(4) : null });
      if (generation !== searchIndexPersistenceGeneration || searchIndexCache.books !== books || searchIndexCache.index !== index) return false;
      db = await openCatalogCache();
      if (generation !== searchIndexPersistenceGeneration || searchIndexCache.books !== books || searchIndexCache.index !== index || indexNeedsTitleRepair(index) ||
          !state.refreshSettings.indexesEnabled || state.refreshSettings.indexes?.search === false) return false;
      await new Promise((resolve, reject) => {
        const tx = db.transaction('catalogs', 'readwrite');
        const store = tx.objectStore('catalogs');
        putIndexRecordWithRelease(store, storedRecord);
        putIndexRecordWithRelease(store, storedShortRecord);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('search index cache write failed'));
        tx.onabort = () => reject(tx.error || new Error('search index cache write aborted'));
      });
      if (Number.isFinite(storedShortRecord.sizeBytes)) saveIndexSize('search-short', storedShortRecord.compressedData.byteLength, true);
      if (Number.isFinite(storedRecord.sizeBytes)) saveIndexSize('search', storedRecord.compressedData.byteLength + (storedShortRecord?.compressedData?.byteLength || 0), true);
      persistedShortSearchIndexRecord = shortRecord;
      persistedShortSearchIndexLoaded = true;
      persistedSearchIndexRecord = record;
      index.storedSavedAt = record.savedAt;
      index.storedPositions = null;
      index.requiresPositionSave = false;
      diagLog('index_persist_complete', { index: 'search', catalogueBooks: books.length, recordVersion: record.version,
        compressedBytes: storedRecord?.compressedData?.byteLength ?? null,
        totalCompressedBytes: storedRecord?.compressedData && storedShortRecord?.compressedData ? storedRecord.compressedData.byteLength + storedShortRecord.compressedData.byteLength : null,
        elapsedMs: +(searchDiagNow() - diagPersistStarted).toFixed(3), wallMs: Date.now() - diagPersistWall,
        compressionRatio: storedRecord?.rawPayloadBytes ? +(storedRecord.compressedData.byteLength / storedRecord.rawPayloadBytes).toFixed(4) : null });
      void refreshIndexSizes();
      return true;
    } catch (error) { diagLog('error', { area: 'search-index-persist', message: String(error?.message || error) }); console.warn('[book-catalog] search index persistence failed', error); return false; }
    finally { try { db?.close(); } catch (_) {} releaseIndex(); syncCatalogMemoryBudget(); }
  }

  const SEARCH_INDEX_FIELDS = ['title', 'author', 'topics', 'printingYear', 'repository', 'type', 'publisher', 'printingPlace', 'path', 'note', 'extraTitles', 'serialNumber'];

  function addSearchPosting(map, token, book) {
    if (!token) return;
    let postings = map.get(token);
    if (!postings) { postings = []; map.set(token, postings); }
    postings.push(book);
  }

  function searchIndexFieldValues(book) {
    return {
      title: normalizeText(clean(bookDisplayTitle(book))),
      author: normalizeText([book?.author, book?.additionalAuthors].filter(Boolean).join(' ')),
      topics: normalizeText(clean(book?.topics)),
      printingYear: normalizeText(clean(book?.printingYear)),
      repository: normalizeText([book?.repository, repositoryLabel(book)].filter(Boolean).join(' ')),
      type: normalizeText([book?.type, displayFileType(book?.type)].filter(Boolean).join(' ')),
      publisher: normalizeText(clean(book?.publisher)),
      printingPlace: normalizeText(clean(book?.printingPlace)),
      path: normalizeText(clean(book?.path)),
      note: normalizeText(clean(book?.note)),
      extraTitles: normalizeText(clean(book?.extraTitles)),
      serialNumber: normalizeText(clean(book?.serialNumber))
    };
  }

  async function buildSearchIndex(books, cacheOwner, options = {}) {
    if (!options.task) {
      const key = catalogSnapshotTaskKey('build:search', books); cacheOwner.taskKey = key;
      return runCatalogHeavyTask(key, task => buildSearchIndex(books, cacheOwner, { ...options, task }),
        { ...options, isCurrent: () => books === combinedBooks() && searchIndexCache === cacheOwner });
    }
    const task = options.task;
    const diagBuildStarted = searchDiagNow(); const diagBuildWall = Date.now();
    let diagIndexedFields = 0; let diagUniqueTokens = 0;
    diagLog('index_build_start', { index: 'search', catalogueBooks: books.length, batchSize: SEARCH_INDEX_BATCH_SIZE, fields: SEARCH_INDEX_FIELDS.slice(), reason: cacheOwner === searchIndexCache ? 'ensureSearchIndex' : 'owner-changed' });
    // Let the first render complete before doing any index work.
    await catalogTaskCheckpoint(task);
    if (searchIndexCache !== cacheOwner) return null;
    // Build positions from the outset, then compact each completed posting in
    // place. Persistence does not need a second graph of book-object postings.
    const index = { ...indexSnapshotMetadata(books), partial: false, fields: new Map(), grams: new Map(), shortGrams: new Map(), shortAnyBooks: new Map(), editionGroups: new Map(), order: new Map(), tokenDictionary: [], bookCount: books.length, pluginReleaseVersion: PLUGIN_RELEASE_VERSION, sourceTitleLayout: SOURCE_TITLE_LAYOUT };
    const tokenIds = new Map();
    const tokenId = token => {
      let id = tokenIds.get(token);
      if (id === undefined) { id = index.tokenDictionary.length; tokenIds.set(token, id); index.tokenDictionary.push(token); }
      return id;
    };
    SEARCH_INDEX_FIELDS.forEach(field => { index.fields.set(field, new Map()); index.grams.set(field, new Map()); index.shortGrams.set(field, new Map()); });
    for (let start = 0; start < books.length; start += SEARCH_INDEX_BATCH_SIZE) {
      // Finish this snapshot even if a background catalogue refresh invalidates
      // the shared cache while indexing. Aborting here caused a starvation loop:
      // every refresh discarded the partial build and search restarted from zero.
      const end = Math.min(books.length, start + SEARCH_INDEX_BATCH_SIZE);
      let deadline = searchDiagNow() + 8;
      for (let i = start; i < end; i += 1) {
        const book = books[i];
        index.order.set(book, i);
        const groupKey = editionGroupKey(book);
        if (groupKey) {
          let group = index.editionGroups.get(groupKey);
          if (!group) { group = []; index.editionGroups.set(groupKey, group); }
          group.push(i);
        }
        const fields = searchIndexFieldValues(book);
        const bookTokens = new Set();
        const bookShortGrams = new Set();
        for (const field of SEARCH_INDEX_FIELDS) {
          const value = fields[field];
          if (!value) continue;
          const fieldTokens = new Set(value.split(' ').filter(Boolean));
          const fieldIndex = index.fields.get(field);
          const gramIndex = index.grams.get(field);
          const shortGramIndex = index.shortGrams.get(field);
          diagIndexedFields += 1; diagUniqueTokens += fieldTokens.size;
          fieldTokens.forEach(token => {
            const firstFieldOccurrence = !fieldIndex.has(token);
            addSearchPosting(fieldIndex, token, i);
            const firstBookOccurrence = !bookTokens.has(token);
            if (!firstFieldOccurrence && !firstBookOccurrence) return;
            bookTokens.add(token);
            const chars = Array.from(token);
            // Dedicated unigram/bigram token maps avoid scanning every distinct token
            // for one- and two-character live queries.
            const tokenChars = chars;
            const seenShortGrams = new Set();
            for (let g = 0; g < tokenChars.length; g += 1) {
              seenShortGrams.add(tokenChars[g]);
              if (g + 1 < tokenChars.length) seenShortGrams.add(tokenChars[g] + tokenChars[g + 1]);
            }
            for (const gram of seenShortGrams) {
              if (firstBookOccurrence) bookShortGrams.add(gram);
              if (firstFieldOccurrence) {
                let tokens = shortGramIndex.get(gram);
                if (!tokens) { tokens = new Set(); shortGramIndex.set(gram, tokens); }
                tokens.add(tokenId(token));
              }
            }
            // A trigram -> token dictionary narrows substring searches without
            // scanning every distinct token on every keystroke.
            if (firstFieldOccurrence && chars.length >= 3) {
              const seenGrams = new Set();
              for (let g = 0; g <= chars.length - 3; g += 1) seenGrams.add(chars.slice(g, g + 3).join(''));
              for (const gram of seenGrams) {
                let tokens = gramIndex.get(gram);
                if (!tokens) { tokens = new Set(); gramIndex.set(gram, tokens); }
                tokens.add(tokenId(token));
              }
            }
          });
        }
        // Dictionary membership is invariant after the first occurrence of a
        // token. Direct short postings need only one insertion per gram/book,
        // even when that gram occurs in several tokens or columns.
        for (const gram of bookShortGrams) {
          let directBooks = index.shortAnyBooks.get(gram);
          if (!directBooks) { directBooks = []; index.shortAnyBooks.set(gram, directBooks); }
          directBooks.push(i);
        }
        if ((i - start) % 16 === 15 && searchDiagNow() >= deadline) {
          await catalogTaskCheckpoint(task); deadline = searchDiagNow() + 8;
        }
      }
      task.accountMemory?.(256 + end * 48 + diagIndexedFields * 128 + diagUniqueTokens * 24 + index.tokenDictionary.length * 96);
      // Small batches yield frequently so indexing cannot monopolize the UI thread.
      await catalogTaskCheckpoint(task);
    }
    let packed = 0;
    const compactMap = async (map, sort = false) => {
      for (const [key, posting] of map) {
        const values = Uint32Array.from(posting);
        if (sort) values.sort();
        map.set(key, values);
        if (++packed % 256 === 0) await catalogTaskCheckpoint(task);
      }
    };
    for (const map of index.fields.values()) await compactMap(map);
    for (const map of index.grams.values()) await compactMap(map, true);
    for (const map of index.shortGrams.values()) await compactMap(map, true);
    await compactMap(index.shortAnyBooks);
    await compactMap(index.editionGroups);
    index.numericPostings = true;
    tokenIds.clear();
    // Keep the completed index attached to its owner even if the catalogue
    // cache moved on. The caller will compare the current snapshot before using
    // it; importantly, this completed build is no longer mistaken for a failed
    // build and thrown away mid-way through a long background refresh.
    await accountSearchIndexMemory(index, { task });
    cacheOwner.index = index;
    cacheOwner.bookCount = books.length;
    syncCatalogMemoryBudget();
    const diagBuildElapsed = searchDiagNow() - diagBuildStarted;
    diagLog('index_build_complete', { index: 'search', catalogueBooks: books.length, elapsedMs: +diagBuildElapsed.toFixed(3), wallMs: Date.now() - diagBuildWall, booksPerSecond: diagBuildElapsed > 0 ? Math.round(books.length / (diagBuildElapsed / 1000)) : null, indexedBookFields: diagIndexedFields, uniqueTokenCountByBookField: diagUniqueTokens, distinctTokensByField: Object.fromEntries([...index.fields].map(([field, map]) => [field, map.size])), trigramCountByField: Object.fromEntries([...index.grams].map(([field, map]) => [field, map.size])), shortGramCountByField: Object.fromEntries([...index.shortGrams].map(([field, map]) => [field, map.size])), editionGroups: index.editionGroups.size, persistScheduled: searchIndexCache === cacheOwner });
    if (searchIndexCache === cacheOwner) {
      searchIndexPersistPromise = persistSearchIndex(index, cacheOwner.books);
      void searchIndexPersistPromise;
    }
    return index;
  }

  function shortPostingContains(postings, value) {
    // Persisted short postings are sorted Uint32Array catalogue positions.
    // Binary search keeps multi-character candidate intersection cheap without
    // restoring the much larger object-heavy inverted index.
    if (!postings) return false;
    if (postings instanceof Set) return postings.has(value);
    let low = 0, high = postings.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      const current = postings[mid];
      if (current === value) return true;
      if (current < value) low = mid + 1;
      else high = mid - 1;
    }
    return false;
  }

  function shortSearchPostingLists(query, index, textOnly = false) {
    if (!index?.shortAnyBooks || !query?.clauses?.length) return null;
    const grams = new Set();
    for (const clause of query.clauses) {
      // Numeric year ranges, exclusions and missing-value tests must be left
      // to the exact matcher; literal n-grams cannot safely narrow them.
      if ((textOnly && clause.kind !== 'text') || clause.kind === 'not' || clause.kind === 'missing' ||
          (clause.field === 'printingYear' && /^\d{3,4}\s*[-–—]\s*\d{3,4}$/.test(clause.rawValue || ''))) continue;
      for (const word of normalizeText(clause.value).split(' ').filter(Boolean)) {
        const chars = Array.from(word);
        if (chars.length <= 2) grams.add(word);
        else for (let i = 1; i < chars.length; i += 1) grams.add(chars[i - 1] + chars[i]);
      }
    }
    if (!grams.size) return null;
    const postings = [];
    for (const gram of grams) {
      const posting = index.shortAnyBooks.get(gram);
      if (!posting) return [EMPTY_SEARCH_POSITIONS];
      postings.push(posting);
    }
    return postings;
  }

  function indexedSearchCandidates(books, query, index) {
    // Compatibility adapter for callers that explicitly request book records.
    // Production query collection keeps the positions numeric through row lookup.
    if (!index || index.bookCount !== books.length || !query?.clauses?.length) return null;
    const scratch = queryScratchPool.session();
    try {
      const positions = BookCatalogQuery.runSync(numericSearchCandidatePositions(books, query, scratch, true, index));
      return positions === null ? null : new Set(Array.from(positions, position => books[position]));
    } finally { scratch.close(); scheduleCatalogMemorySync(); }
  }

  let startupIndexBuildGeneration = 0;
  function scheduleSearchIndexBuildIfEnabled() {
    if (catalogRefreshInProgress || standaloneMode || appRunMode !== 'background' || !state.refreshSettings.indexesEnabled) return;
    const books = combinedBooks();
    if (!books.length) return;
    // Never build large indexes synchronously during first paint. Restore saved indexes
    // first; missing/stale indexes are built one at a time after the UI has settled.
    const generation = ++startupIndexBuildGeneration;
    const scheduleIdle = callback => {
      if (typeof requestIdleCallback === 'function') requestIdleCallback(callback, { timeout: 2500 });
      else setTimeout(callback, 1200);
    };
    const keys = ['topics', 'authors'];
    const buildNext = index => {
      if (catalogRefreshInProgress || generation !== startupIndexBuildGeneration || !state.refreshSettings.indexesEnabled) return;
      if (index >= keys.length) {
        // Search index is restored on demand when the user submits a query.
        // Building it automatically on every startup competes with the first
        // catalogue render and makes users think the saved index is rebuilt.
        return;
      }
      const key = keys[index];
      if (state.refreshSettings.indexes[key] === false || (key === 'topics' ? catalogDerivedCache.topicIndex : catalogDerivedCache.authorIndex)) { buildNext(index + 1); return; }
      scheduleIdle(() => {
        if (generation !== startupIndexBuildGeneration) return;
        const status = el.refreshIndexList?.querySelector(`[data-index-size="${key}"]`);
        if (status) { status.textContent = 'מכין אינדקס…'; status.dataset.building = 'true'; }
        void buildAndPersistDerivedIndex(key)
          .catch(error => console.warn(`[book-catalog] ${key} index build failed`, error))
          .finally(() => {
            if (status) { delete status.dataset.building; void refreshIndexSizes(); }
            scheduleIdle(() => buildNext(index + 1));
          });
      });
    };
    scheduleIdle(() => buildNext(0));
  }

  async function searchPositionRemapping(oldBooks, newBooks) {
    if (!oldBooks || !newBooks || oldBooks.length !== newBooks.length) return null;
    let targets = positionRemapCache.get(oldBooks);
    if (targets?.has(newBooks)) return targets.get(newBooks);
    const promise = (async () => {
      const positionsByObject = new Map(), positionsByIdentity = new Map();
      let sameObjects = true;
      for (let i = 0; i < newBooks.length; i += 1) {
        const book = newBooks[i], identity = persistentBookIdentity(book);
        positionsByObject.set(book, positionsByObject.has(book) ? -1 : i);
        positionsByIdentity.set(identity, positionsByIdentity.has(identity) ? -1 : i);
        if (oldBooks[i] !== book) sameObjects = false;
        if ((i + 1) % CATALOG_PREPARE_CHUNK === 0) await yieldCatalogThread();
      }
      if (sameObjects) return { positions: null, order: positionsByObject, sameOrder: true };
      const positions = new Uint32Array(oldBooks.length), claimed = new Uint8Array(newBooks.length);
      let sameOrder = true;
      for (let i = 0; i < oldBooks.length; i += 1) {
        let next = positionsByObject.get(oldBooks[i]);
        if (next === undefined) next = positionsByIdentity.get(persistentBookIdentity(oldBooks[i]));
        // Changed/ambiguous identities cannot be rebound safely. Keep the saved
        // count-only policy; this live snapshot uses the exact fallback instead
        // of either returning a wrong book or silently rebuilding the index.
        if (!Number.isInteger(next) || next < 0 || claimed[next]) return null;
        positions[i] = next; claimed[next] = 1;
        if (next !== i) sameOrder = false;
        if ((i + 1) % CATALOG_PREPARE_CHUNK === 0) await yieldCatalogThread();
      }
      return { positions, order: positionsByObject, sameOrder };
    })();
    if (!targets) { targets = new WeakMap(); positionRemapCache.set(oldBooks, targets); }
    targets.set(newBooks, promise);
    return promise;
  }

  async function remapSearchPostingMap(map, remapping, oldBooks, oldOrder = null, numericOnly = false) {
    if (remapping.sameOrder && numericOnly) return map;
    const rebound = new Map();
    let oldPositions = oldOrder, work = 0;
    for (const [key, postings] of map) {
      if (remapping.sameOrder && postings instanceof Uint32Array) rebound.set(key, postings);
      else {
        const next = new Uint32Array(postings instanceof Set ? postings.size : postings.length);
        let count = 0;
        for (const value of postings) {
          if (typeof value !== 'number' && !oldPositions) oldPositions = new Map(oldBooks.map((book, i) => [book, i]));
          const previous = typeof value === 'number' ? value : oldPositions.get(value);
          if (Number.isInteger(previous) && previous >= 0 && previous < oldBooks.length) next[count++] = remapping.positions ? remapping.positions[previous] : previous;
          if (++work >= 16384) { await yieldCatalogThread(); work = 0; }
        }
        const positions = count === next.length ? next : next.slice(0, count);
        if (!remapping.sameOrder) positions.sort();
        rebound.set(key, positions);
      }
      if (++work >= 512) { await yieldCatalogThread(); work = 0; }
    }
    return rebound;
  }

  async function rebindSearchIndexBooks(index, oldBooks, newBooks) {
    if (!index || oldBooks === newBooks) return index;
    const remapping = await searchPositionRemapping(oldBooks, newBooks);
    if (!remapping) return null;
    const oldOrder = index.order;
    for (const [field, postings] of index.fields) index.fields.set(field, await remapSearchPostingMap(postings, remapping, oldBooks, oldOrder, index.numericPostings === true));
    index.shortAnyBooks = await remapSearchPostingMap(index.shortAnyBooks, remapping, oldBooks, oldOrder, index.numericPostings === true);
    index.editionGroups = await remapSearchPostingMap(index.editionGroups, remapping, oldBooks, oldOrder, index.numericPostings === true);
    index.numericPostings = true;
    index.requiresPositionSave ||= !remapping.sameOrder;
    if (index.storedSavedAt != null && !remapping.sameOrder) {
      const previous = index.storedPositions;
      const positions = new Uint32Array(newBooks.length);
      for (let i = 0; i < positions.length; i += 1) {
        positions[i] = remapping.positions[previous ? previous[i] : i];
        if ((i + 1) % CATALOG_PREPARE_CHUNK === 0) await yieldCatalogThread();
      }
      // Carry only the permutation, not a second catalogue, while a short
      // sidecar waits to be upgraded from the same on-disk full record.
      index.storedPositions = positions;
    }
    if (!index.partial) index.order = remapping.order;
    return index;
  }

  function ensureSearchIndex(books = combinedBooks(), options = {}) {
    if (!state.refreshSettings.indexesEnabled || state.refreshSettings.indexes?.search === false) return Promise.resolve(null);
    const existing = searchIndexCache;
    const currentCount = books.length;

    if (!options.forceRebuild && existing.promise && (existing.bookCount ?? existing.books?.length) === currentCount &&
        indexRecordMatchesRelease(existing, 'searchIndex', { log: false, books }) && (!existing.shortOnly || options.shortOnly)) {
      // Do not change a build's source array while it still produces positions.
      if (searchInProgress && existing.taskKey) catalogHeavyScheduler.promote(existing.taskKey);
      return existing.promise.then(index => existing.books === books ? index : ensureSearchIndex(books, options));
    }

    // Reuse only the committed semantic snapshot. Release/CSS changes never
    // affect this O(1) compatibility check.
    if (!options.forceRebuild && existing.index && indexRecordMatchesRelease(existing.index, 'searchIndex', { log: false, books }) && !indexNeedsTitleRepair(existing.index) &&
        (existing.index.bookCount ?? existing.books?.length) === currentCount &&
        (!existing.index.partial || options.shortOnly)) {
      if (existing.books && existing.books !== books) {
        searchIndexPersistenceGeneration += 1;
        const owner = { ...indexSnapshotMetadata(books), books, bookCount: currentCount, pluginReleaseVersion: PLUGIN_RELEASE_VERSION,
          index: null, promise: null, shortOnly: Boolean(existing.index.partial) };
        searchIndexCache = owner;
        owner.promise = rebindSearchIndexBooks(existing.index, existing.books, books).then(rebound => {
          if (searchIndexCache !== owner) return null;
          owner.index = rebound;
          if (!rebound) owner.invalidForBooks = books;
          else if (!rebound.partial && rebound.requiresPositionSave) { searchIndexPersistPromise = persistSearchIndex(rebound, books); }
          return rebound;
        }).finally(() => { owner.promise = null; });
        return owner.promise;
      }
      existing.books = books;
      catalogMemoryBudget.touch('index:search');
      return Promise.resolve(existing.index);
    }
    if (!options.forceRebuild && existing.index?.partial && existing.books !== books &&
        existing.index.bookCount === currentCount && recordMatchesCatalogSnapshot(existing.index, books) && !options.shortOnly) {
      return ensureSearchIndex(books, { ...options, shortOnly: true }).then(index => index ? ensureSearchIndex(books, options) : null);
    }
    const owner = { ...indexSnapshotMetadata(books), books, bookCount: currentCount, pluginReleaseVersion: PLUGIN_RELEASE_VERSION, index: null, promise: null, bookKeys: null, shortOnly: Boolean(options.shortOnly) };
    searchIndexCache = owner;
    owner.promise = (async () => {
      if (!options.forceRebuild) {
        searchIndexRestoreInProgress = true;
        try {
          const restoreRecord = options.shortOnly
            ? await loadPersistedShortSearchIndexRecord()
            : (persistedSearchIndexLoaded ? persistedSearchIndexRecord : (await loadPersistedSearchIndexRecord(), persistedSearchIndexRecord));
          if (searchIndexCache !== owner) return null;
          const restoreStartedAt = searchDiagNow();
          diagLog('index_restore_start', { index: options.shortOnly ? 'search-short' : 'search', catalogueBooks: books.length, storedBookCount: restoreRecord?.bookCount ?? null, recordVersion: restoreRecord?.version ?? null, compressedBytes: restoreRecord?.compressedData?.byteLength ?? null });
          searchIndexRestorePromise = Promise.resolve().then(() => options.shortOnly ? restoreShortSearchIndexRecord(books, restoreRecord) : restoreSearchIndexRecord(books, restoreRecord, options));
          const restored = await searchIndexRestorePromise;
          if (restored && existing.index?.storedPositions && existing.index.storedSavedAt === restored.storedSavedAt) {
            const remapping = { positions: existing.index.storedPositions, sameOrder: false };
            for (const [field, postings] of restored.fields) restored.fields.set(field, await remapSearchPostingMap(postings, remapping, books));
            restored.shortAnyBooks = await remapSearchPostingMap(restored.shortAnyBooks, remapping, books);
            restored.editionGroups = await remapSearchPostingMap(restored.editionGroups, remapping, books);
            restored.storedPositions = existing.index.storedPositions;
          }
          const restoreElapsedMs = searchDiagNow() - restoreStartedAt;
          if (searchIndexCache !== owner) return null;
          if (restored && indexRecordMatchesRelease(restored, 'searchIndex', { log: false, books }) && !indexNeedsTitleRepair(restored)) {
            owner.index = restored;
            owner.bookCount = restored.bookCount;
            syncCatalogMemoryBudget();
            diagLog('index_restore_complete', { index: options.shortOnly ? 'search-short' : 'search', catalogueBooks: books.length, storedBookCount: restoreRecord?.bookCount ?? null, recordVersion: restoreRecord?.version ?? null, compressedBytes: restoreRecord?.compressedData?.byteLength ?? null, restored: true, partial: Boolean(restored.partial), elapsedMs: +restoreElapsedMs.toFixed(3), postingKeyCountByField: Object.fromEntries([...restored.fields].map(([field, map]) => [field, map.size])), distinctTokensByField: Object.fromEntries([...restored.fields].map(([field, map]) => [field, map.size])), trigramCountByField: Object.fromEntries([...restored.grams].map(([field, map]) => [field, map.size])), shortPostingKeys: restored.shortAnyBooks.size });
            if (!options.shortOnly && restoreRecord.version < 9) {
              const migrate = callback => {
                if (typeof requestIdleCallback === 'function') requestIdleCallback(callback, { timeout: 5000 });
                else setTimeout(callback, 1800);
              };
              migrate(() => {
                if (searchIndexCache === owner && owner.index === restored) {
                  searchIndexPersistPromise = persistSearchIndex(restored, owner.books);
                }
              });
            }
            return restored;
          }
        } finally {
          searchIndexRestoreInProgress = false;
        }
        if (catalogRefreshInProgress) return null;
        diagLog('index_restore_miss', { index: 'search', catalogueBooks: books.length, storedBookCount: persistedSearchIndexRecord?.bookCount ?? null, storedVersion: persistedSearchIndexRecord?.version ?? null, reason: persistedSearchIndexRecord ? 'snapshot-validation-failed-or-restore-error' : 'no-persisted-record' });
      }
      return buildSearchIndex(books, owner);
    })().catch(error => {
      searchIndexRestoreInProgress = false;
      if (searchIndexCache === owner) searchIndexCache = { books: null, bookCount: null, index: null, promise: null, bookKeys: null };
      throw error;
    }).finally(() => { owner.promise = null; });
    return owner.promise;
  }

  function buildAuthorIndex(books) {
    const index = new Map(); index.estimateMemoryBytes = 256;
    index.pluginReleaseVersion = PLUGIN_RELEASE_VERSION;
    Object.assign(index, indexSnapshotMetadata(books));
    index.bookCount = books.length;
    for (const book of books) {
      const names = [clean(book?.author), ...parseCatalogList(book?.additionalAuthors)].filter(Boolean);
      const seenInBook = new Set();
      for (const name of names) {
        const key = normalizeAuthorKey(name);
        if (!key || seenInBook.has(key)) continue;
        seenInBook.add(key);
        let entry = index.get(key);
        if (!entry) { entry = { name, books: [] }; index.set(key, entry); index.estimateMemoryBytes += 160 + String(key).length * 2 + String(entry.name).length * 2; }
        entry.books.push(book); index.estimateMemoryBytes += 8;
      }
    }
    // Keep each posting list in final display order. Opening an author then only
    // filters that author's indexed books; it does not sort the list on every click.
    for (const entry of index.values()) entry.books = sortBookList(entry.books, 'title', 'asc');
    return index;
  }

  function authorIndex() {
    const books = combinedBooks();
    if (!indexRecordMatchesRelease(catalogDerivedCache.authorIndex, 'authorsIndex', { log: false })) catalogDerivedCache.authorIndex = buildAuthorIndex(books);
    return catalogDerivedCache.authorIndex;
  }

  const derivedIndexRestorePromises = new Map();
  async function ensureDerivedIndexesRestored(kind, options = {}) {
    // Restore only the requested related index. The catalogue warmup serializes
    // these large restores to avoid CPU contention with the renderer.
    if (kind !== 'topics' && kind !== 'authors') {
      await Promise.all(['topics', 'authors'].map(indexKind => ensureDerivedIndexesRestored(indexKind, options)));
      return;
    }
    const key = kind;
    if (options.optional === false) catalogHeavyScheduler.promote(catalogSnapshotTaskKey(`restore:related:${key}`, combinedBooks()));
    if (derivedIndexRestorePromises.has(key)) return derivedIndexRestorePromises.get(key);
    const promise = restoreDerivedIndexes(key, options);
    derivedIndexRestorePromises.set(key, promise);
    try { return await promise; }
    finally { if (derivedIndexRestorePromises.get(key) === promise) derivedIndexRestorePromises.delete(key); }
  }

  async function ensureRelatedIndex(kind) {
    if (!state.refreshSettings.indexesEnabled || state.refreshSettings.indexes?.[kind] === false) return null;
    const cacheKey = kind === 'topics' ? 'topicIndex' : 'authorIndex';
    if (indexRecordMatchesRelease(catalogDerivedCache[cacheKey], `${kind}Index`, { log: false })) return catalogDerivedCache[cacheKey];
    if (derivedIndexBuilds.has(kind)) return null; // foreground targeted lookup preempts optional full build
    catalogDerivedCache[cacheKey] = null;

    // Do not run a 254k-book direct scan while the persisted positional index is
    // already being decompressed/restored. That duplicated work previously made
    // the first topic dialog take ~20 seconds even though its index was ready
    // after ~10 seconds. Wait for this one index only, then use it immediately.
    const restoreStartedAt = searchDiagNow();
    await ensureDerivedIndexesRestored(kind, { optional: false, priority: 10 });
    let restored = catalogDerivedCache[cacheKey] || null;
    if (!restored && state.refreshSettings.indexesEnabled && state.refreshSettings.indexes?.[kind] !== false) {
      // The first lookup only needs a single author/topic. Show its exact
      // results before building and persisting every posting in the catalogue.
      return null;
    }
    diagLog('related_index_ready_for_dialog', {
      index: kind,
      catalogueBooks: combinedBooks().length,
      restored: Boolean(restored),
      waitMs: +(searchDiagNow() - restoreStartedAt).toFixed(3)
    });
    return restored;
  }

  // Cache only boolean decisions for repeated raw metadata during a single
  // lookup. Bound both entry count and string length; no persistent RAM cost.
  function relatedRawPredicate(test) {
    const memo = new Map(); let units = 0;
    return raw => {
      if (typeof raw !== 'string' && raw != null) return test(raw);
      const key = raw ?? '';
      if (memo.has(key)) return memo.get(key);
      const result = test(raw);
      if (memo.size < 2048 && units + key.length <= 32768) { memo.set(key, result); units += key.length; }
      return result;
    };
  }

  async function findBooksForAuthorDirect(author, generation, task = null) {
    const books = combinedBooks();
    const key = normalizeAuthorKey(author);
    if (!task) {
      try { return await runCatalogHeavyTask(catalogSnapshotTaskKey(`lookup:author:direct:${generation}:${key}`, books),
        task => findBooksForAuthorDirect(author, generation, task), { optional: false, priority: 10,
          isCurrent: () => generation === authorDialogGeneration && books === combinedBooks() }); }
      catch (error) { if (error?.name === 'AbortError') return []; throw error; }
    }
    const startedAt = searchDiagNow();
    const matches = [];
    const primaryMatches = relatedRawPredicate(raw => normalizeAuthorKey(clean(raw)) === key);
    const additionalMatches = relatedRawPredicate(raw => parseCatalogList(raw).some(name => normalizeAuthorKey(name) === key));
    let deadline = searchDiagNow() + 8;
    for (let start = 0; start < books.length; start += 5000) {
      const stop = Math.min(start + 5000, books.length);
      for (let i = start; i < stop; i++) {
        const book = books[i];
        if (primaryMatches(book?.author) || additionalMatches(book?.additionalAuthors)) matches.push(book);
        if ((i & 127) === 127 && searchDiagNow() >= deadline) { await catalogTaskCheckpoint(task, false); deadline = searchDiagNow() + 8; }
      }
      if (generation !== authorDialogGeneration) return [];
      task.accountMemory?.(512 * 1024 + matches.length * 8);
      if (stop < books.length) await catalogTaskCheckpoint(task, false);
    }
    const ordered = await sortBookListAsyncForIndex(matches, null, null, task);
    diagLog('related_direct_lookup', { index: 'authors', value: clean(author), scannedBooks: books.length, matchedBooks: ordered.length, elapsedMs: +(searchDiagNow() - startedAt).toFixed(3) });
    return ordered;
  }

  function booksForAuthor(author) {
    const key = normalizeAuthorKey(author);
    return catalogDerivedCache.authorIndex?.get(key)?.books || [];
  }

  function buildTopicIndex(books) {
    const index = new Map(); index.estimateMemoryBytes = 256;
    index.pluginReleaseVersion = PLUGIN_RELEASE_VERSION;
    Object.assign(index, indexSnapshotMetadata(books));
    index.bookCount = books.length;
    for (const book of books) {
      const seenInBook = new Set();
      for (const topic of splitTopics(book?.topics)) {
        const key = canonicalTopicKey(topic);
        if (!key || seenInBook.has(key)) continue;
        seenInBook.add(key);
        let entry = index.get(key);
        if (!entry) { entry = { name: topic, books: [] }; index.set(key, entry); index.estimateMemoryBytes += 160 + String(key).length * 2 + String(entry.name).length * 2; }
        entry.books.push(book); index.estimateMemoryBytes += 8;
      }
    }
    // Topic lists are pre-ordered once while building the index, including the
    // existing preference for titles beginning with the topic name.
    for (const entry of index.values()) entry.books = sortBooksForTopic(entry.books, entry.name);
    return index;
  }

  function topicIndex() {
    const books = combinedBooks();
    if (!indexRecordMatchesRelease(catalogDerivedCache.topicIndex, 'topicsIndex', { log: false })) catalogDerivedCache.topicIndex = buildTopicIndex(books);
    return catalogDerivedCache.topicIndex;
  }

  async function findBooksForTopicDirect(topic, generation, task = null) {
    const books = combinedBooks();
    const key = canonicalTopicKey(topic);
    if (!task) {
      try { return await runCatalogHeavyTask(catalogSnapshotTaskKey(`lookup:topic:direct:${generation}:${key}`, books),
        task => findBooksForTopicDirect(topic, generation, task), { optional: false, priority: 10,
          isCurrent: () => generation === topicDialogGeneration && books === combinedBooks() }); }
      catch (error) { if (error?.name === 'AbortError') return []; throw error; }
    }
    const startedAt = searchDiagNow();
    const matches = [];
    const topicMatches = relatedRawPredicate(raw => splitTopics(raw).some(value => canonicalTopicKey(value) === key));
    let deadline = searchDiagNow() + 8;
    for (let start = 0; start < books.length; start += 5000) {
      const stop = Math.min(start + 5000, books.length);
      for (let i = start; i < stop; i++) {
        if (topicMatches(books[i]?.topics)) matches.push(books[i]);
        if ((i & 127) === 127 && searchDiagNow() >= deadline) { await catalogTaskCheckpoint(task, false); deadline = searchDiagNow() + 8; }
      }
      if (generation !== topicDialogGeneration) return [];
      task.accountMemory?.(512 * 1024 + matches.length * 8);
      if (stop < books.length) await catalogTaskCheckpoint(task, false);
    }
    const ordered = await sortBookListAsyncForIndex(matches, topic, null, task);
    diagLog('related_direct_lookup', { index: 'topics', value: clean(topic), scannedBooks: books.length, matchedBooks: ordered.length, elapsedMs: +(searchDiagNow() - startedAt).toFixed(3) });
    return ordered;
  }

  function booksForTopic(topic) {
    return catalogDerivedCache.topicIndex?.get(canonicalTopicKey(topic))?.books || [];
  }

  // Repository postings are kept in memory beside topic/author postings. The key
  // matches the exact label used by repository visibility and the main catalogue.
  function buildRepositoryIndex(books) {
    const index = new Map(); index.estimateMemoryBytes = 256;
    for (const book of books) {
      const name = repositoryKey(book);
      let entry = index.get(name);
      if (!entry) { entry = { name, books: [] }; index.set(name, entry); index.estimateMemoryBytes += 160 + String(name).length * 4; }
      entry.books.push(book); index.estimateMemoryBytes += 8;
    }
    return index;
  }
  function repositoryIndex() {
    const books = combinedBooks();
    if (!catalogDerivedCache.repositoryIndex) catalogDerivedCache.repositoryIndex = buildRepositoryIndex(books);
    return catalogDerivedCache.repositoryIndex;
  }
  function booksForRepository(repository) {
    return repositoryIndex().get(clean(repository))?.books || [];
  }

  // Build derived indexes in short slices. Keep the previous persisted index available
  // while a newer catalogue snapshot is indexed.
  const DERIVED_INDEX_CHUNK_SIZE = 1200;
  const yieldToUi = () => new Promise(resolve => setTimeout(resolve, 0));
  async function sortBookListAsyncForIndex(books, topicName = null, sortKeys = null, task = null) {
    if (books.length < 2) return books.slice();
    task?.accountMemory?.(256 + books.length * 768);
    const decorated = new Array(books.length), repositoryMemo = new Map();
    for (let index = 0; index < books.length; index += 1) {
      const book = books[index];
      let keys = sortKeys?.get(book);
      if (!keys) {
        keys = { title: catalogSortTitle(book), identity: clean(book.bookUid || book.uid || book.id) };
        sortKeys?.set(book, keys);
      }
      decorated[index] = decorateCatalogSortRow(book, index, 'title', keys.title, repositoryMemo);
      if (index && index % 1200 === 0) await catalogTaskCheckpoint(task, false);
    }
    const compare = (a, b) => compareDecoratedCatalogRows(a, b, 1);
    // Native stable sort on bounded runs exploits already ordered input, then
    // merge only where necessary. The same comparator (including tie-breaks)
    // preserves the exact old order.
    const runSize = 1024;
    for (let start = 0; start < decorated.length; start += runSize) {
      const run = decorated.slice(start, start + runSize).sort(compare);
      for (let i = 0; i < run.length; i++) decorated[start + i] = run[i];
      if (start + runSize < decorated.length) await catalogTaskCheckpoint(task, false);
    }
    let source = decorated, target = new Array(decorated.length), operations = 0;
    for (let width = runSize; width < source.length; width *= 2) {
      for (let left = 0; left < source.length; left += width * 2) {
        const mid = Math.min(left + width, source.length), right = Math.min(left + width * 2, source.length);
        if (mid === right || compare(source[mid - 1], source[mid]) <= 0) {
          for (let p = left; p < right; p++) {
            target[p] = source[p];
            if (++operations % 5000 === 0) await catalogTaskCheckpoint(task, false);
          }
          continue;
        }
        let i = left, j = mid, out = left;
        while (i < mid && j < right) {
          target[out++] = compare(source[i], source[j]) <= 0 ? source[i++] : source[j++];
          if (++operations % 5000 === 0) await catalogTaskCheckpoint(task, false);
        }
        while (i < mid) { target[out++] = source[i++]; if (++operations % 5000 === 0) await catalogTaskCheckpoint(task, false); }
        while (j < right) { target[out++] = source[j++]; if (++operations % 5000 === 0) await catalogTaskCheckpoint(task, false); }
      }
      [source, target] = [target, source];
    }
    let ordered = source.map(item => item.book);
    if (topicName) {
      const key = canonicalTopicKey(topicName);
      const preferred = [], remainder = [];
      for (let i = 0; i < ordered.length; i += 1) {
        (key && normalizeText(ordered[i]?.title).startsWith(key) ? preferred : remainder).push(ordered[i]);
        if (i && i % 5000 === 0) await catalogTaskCheckpoint(task, false);
      }
      ordered = preferred.concat(remainder);
    }
    return ordered;
  }

  async function buildDerivedIndexChunked(kind, books, options = {}) {
    if (!options.task) return runCatalogHeavyTask(catalogSnapshotTaskKey(`build:related-map:${kind}`, books),
      task => buildDerivedIndexChunked(kind, books, { ...options, task }), { ...options, isCurrent: () => books === combinedBooks() });
    const task = options.task;
    const index = new Map(); index.estimateMemoryBytes = 256;
    index.pluginReleaseVersion = PLUGIN_RELEASE_VERSION;
    Object.assign(index, indexSnapshotMetadata(books));
    index.bookCount = books.length;
    // Catalogue labels repeat across many physical editions. These bounded,
    // build-only caches avoid repeating normalization and list parsing without
    // adding anything to the persisted index or the steady-state search cache.
    const labels = new Map(), lists = new Map();
    const remember = (cache, key, value) => {
      if (cache.size >= 4096) cache.delete(cache.keys().next().value);
      cache.set(key, value);
      return value;
    };
    const valuesFor = raw => {
      const cacheable = typeof raw === 'string' || raw == null;
      if (cacheable && lists.has(raw)) return lists.get(raw);
      const values = kind === 'topics' ? splitTopics(raw) : parseCatalogList(raw);
      return cacheable ? remember(lists, raw, values) : values;
    };
    const normalize = value => labels.has(value) ? labels.get(value) : remember(labels, value,
      kind === 'topics' ? canonicalTopicKey(value) : normalizeAuthorKey(value));
    const seen = new Set();
    for (let start = 0; start < books.length; start += DERIVED_INDEX_CHUNK_SIZE) {
      const stop = Math.min(start + DERIVED_INDEX_CHUNK_SIZE, books.length);
      for (let i = start; i < stop; i++) {
        const book = books[i];
        const values = kind === 'topics' ? valuesFor(book?.topics) : [clean(book?.author), ...valuesFor(book?.additionalAuthors)].filter(Boolean);
        seen.clear();
        for (const value of values) {
          const key = normalize(value);
          if (!key || seen.has(key)) continue;
          seen.add(key);
          let entry = index.get(key);
          if (!entry) { entry = { name: value, books: [] }; index.set(key, entry); index.estimateMemoryBytes += 160 + String(key).length * 2 + String(entry.name).length * 2; }
          entry.books.push(book); index.estimateMemoryBytes += 8;
        }
      }
      task.accountMemory?.(index.estimateMemoryBytes);
      if (stop < books.length) await catalogTaskCheckpoint(task, false);
    }
    labels.clear(); lists.clear();
    const sortKeys = new WeakMap();
    let sliceStartedAt = searchDiagNow();
    for (const entry of index.values()) {
      task.accountMemory?.(index.estimateMemoryBytes + entry.books.length * 320);
      entry.books = await sortBookListAsyncForIndex(entry.books, kind === 'topics' ? entry.name : null, sortKeys, task);
      // Hundreds of tiny lists fit in a single slice; large lists still yield
      // during decoration, comparison and the topic-prefix partition above.
      if (searchDiagNow() - sliceStartedAt >= 8) {
        await catalogTaskCheckpoint(task, false);
        sliceStartedAt = searchDiagNow();
      }
    }
    return index;
  }

  const relatedFilterCache = new Map();
  const RELATED_FILTER_CACHE_MAX_BYTES = 2 * 1024 * 1024;
  let relatedFilterCacheBytes = 0;
  let relatedFilterCacheSnapshot = null;
  const authorBiographyCacheSizes = new Map();
  const AUTHOR_BIOGRAPHY_CACHE_MAX_BYTES = 1024 * 1024;
  let authorBiographyCacheBytes = 0;
  const relatedSourceIds = new WeakMap();
  let relatedSourceSequence = 0;
  function relatedFilterCacheKey(source) {
    let id = relatedSourceIds.get(source);
    if (!id) { id = ++relatedSourceSequence; relatedSourceIds.set(source, id); }
    return `${id}|${appliedSearchQuery}|${getSelectedBookTypes().join('\\u001e')}|${[...state.hiddenRepositories].sort().join('\\u001f')}`;
  }

  const derivedIndexBuilds = new Map();
  let topicDialogGeneration = 0;
  const DERIVED_INDEX_VERSION = 3;
  let relatedIndexCompactionQueue = Promise.resolve();
  const relatedIndexCompactions = new Set();

  async function compactRelatedIndexRecord(key, record, options = {}) {
    if (!options.task) return runCatalogHeavyTask(`compact:related:${key}:${record.savedAt}`,
      task => compactRelatedIndexRecord(key, record, { ...options, task }), { ...options, optional: true, isCurrent: () => recordMatchesCatalogSnapshot(record) });
    const task = options.task;
    const entries = new Array(record.entries.length);
    for (let start = 0; start < entries.length; start += 800) {
      const end = Math.min(start + 800, entries.length);
      for (let i = start; i < end; i++) {
        const item = record.entries[i];
        const name = item?.[0] || '';
        const positions = item?.[1] || [];
        const normalized = item?.[2] || (key === 'topics' ? canonicalTopicKey(name) : normalizeAuthorKey(name));
        entries[i] = [name, positions instanceof Uint32Array ? positions : Uint32Array.from(positions), normalized];
      }
      if (end < entries.length) await catalogTaskCheckpoint(task);
    }
    // Membership and display order are sufficient to restore a related index.
    // Per-book titles, authors, topics and JSON fingerprints duplicated most of
    // the catalogue in BOTH records, despite bookCount-only cache validation.
    return { key: `${key}Index`, version: DERIVED_INDEX_VERSION, savedAt: record.savedAt,
      ...storedIndexSnapshotMetadata(record), bookCount: record.bookCount, pluginReleaseVersion: record.pluginReleaseVersion, format: 'related-positions-v3', entries };
  }

  async function buildCompactDerivedIndex(key, books, options = {}) {
    if (!options.task) return runCatalogHeavyTask(catalogSnapshotTaskKey(`build:related:${key}`, books),
      task => buildCompactDerivedIndex(key, books, { ...options, task }), { ...options, isCurrent: () => books === combinedBooks() });
    const task = options.task;
    const index = await buildDerivedIndexChunked(key, books, { task });
    const positions = new Map();
    for (let start = 0; start < books.length; start += 5000) {
      const end = Math.min(start + 5000, books.length);
      for (let i = start; i < end; i++) positions.set(books[i], i);
      if (end < books.length) await catalogTaskCheckpoint(task);
    }
    const entries = [];
    let visited = 0;
    for (const [normalized, entry] of index) {
      const posting = new Uint32Array(entry.books.length);
      for (let i = 0; i < posting.length; i++) posting[i] = positions.get(entry.books[i]);
      entries.push([entry.name, posting, normalized]);
      if (++visited % 400 === 0) await catalogTaskCheckpoint(task);
    }
    return { index, record: { key: `${key}Index`, version: DERIVED_INDEX_VERSION, savedAt: Date.now(),
      ...indexSnapshotMetadata(books), bookCount: books.length, pluginReleaseVersion: PLUGIN_RELEASE_VERSION, format: 'related-positions-v3', entries } };
  }

  function scheduleRelatedIndexCompaction(key, storedRecord, record, books, cache) {
    if (record.version >= DERIVED_INDEX_VERSION || !indexRecordMatchesRelease(record, `${key}Index`, { log: false }) || !indexRecordMatchesRelease(storedRecord, `${key}Index`, { log: false })) return;
    const migrationKey = `${key}|${record.savedAt}|${record.bookCount}`;
    if (relatedIndexCompactions.has(migrationKey)) return;
    relatedIndexCompactions.add(migrationKey);
    // Do not retain the old bookMeta while waiting for idle time.
    const source = { ...storedIndexSnapshotMetadata(record), savedAt: record.savedAt, bookCount: record.bookCount, pluginReleaseVersion: record.pluginReleaseVersion, entries: record.entries };
    const previousVersion = storedRecord.version;
    const previousFormat = storedRecord.storageFormat;
    const oldBytes = storedRecord.compressedData?.byteLength ?? null;
    const cacheKey = key === 'topics' ? 'topicIndex' : 'authorIndex';
    const current = () => combinedBooks() === books && catalogDerivedCache[cacheKey] === cache &&
      state.refreshSettings.indexesEnabled && state.refreshSettings.indexes?.[key] !== false;
    const run = () => {
      if (!current()) { relatedIndexCompactions.delete(migrationKey); return; }
      if (searchInProgress || catalogRefreshInProgress || catalogExportRunning || allIndexesWarmupRunning) { setTimeout(run, 4000); return; }
      relatedIndexCompactionQueue = relatedIndexCompactionQueue.catch(() => {}).then(async () => {
        let db;
        const startedAt = searchDiagNow();
        try {
          if (!current()) return;
          const compact = await compactRelatedIndexRecord(key, source);
          const packed = await compressIndexRecord(compact);
          const newBytes = packed.compressedData?.byteLength;
          if (!Number.isFinite(newBytes) || (oldBytes !== null && newBytes >= oldBytes) || !current()) return;
          db = await openCatalogCache();
          let written = false;
          await new Promise((resolve, reject) => {
            const tx = db.transaction('catalogs', 'readwrite');
            const store = tx.objectStore('catalogs');
            const request = store.get(`${key}Index`);
            request.onsuccess = () => {
              const latest = request.result;
              if (current() && indexRecordMatchesRelease(latest, `${key}Index`, { log: false }) && latest?.savedAt === source.savedAt && latest?.bookCount === source.bookCount &&
                  latest?.version === previousVersion && latest?.storageFormat === previousFormat) {
                putIndexRecordWithRelease(store, packed); written = true;
              }
            };
            tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error || new Error('related index compaction aborted'));
          });
          if (!written) return;
          saveIndexSize(key, newBytes, true);
          diagLog('index_compaction_complete', { index: key, fromVersion: previousVersion, toVersion: DERIVED_INDEX_VERSION,
            bookCount: books.length, previousCompressedBytes: oldBytes, compressedBytes: newBytes,
            savedBytes: oldBytes === null ? null : oldBytes - newBytes, rawPayloadBytes: packed.rawPayloadBytes ?? null,
            elapsedMs: +(searchDiagNow() - startedAt).toFixed(3), validation: 'snapshot-schema-normalization', pluginReleaseVersion: PLUGIN_RELEASE_VERSION });
          void refreshIndexSizes();
        } catch (error) { diagLog('index_compaction_failed', { index: key, message: String(error?.message || error) }); }
        finally { try { db?.close(); } catch (_) {} relatedIndexCompactions.delete(migrationKey); }
      });
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 15000 });
    else setTimeout(run, 6000);
  }

  async function buildAndPersistDerivedIndex(key, options = {}) {
    if (!state.refreshSettings.indexesEnabled || state.refreshSettings.indexes?.[key] === false) return;
    if (key === 'search') {
      const books = combinedBooks();
      if (books.length >= LARGE_SEARCH_THRESHOLD) {
        const result = await ensureLargeSearchMasks(books, LARGE_SEARCH_THRESHOLD, Boolean(options.force));
        if (options.force && !result?.persisted) throw new Error('האינדקס הקומפקטי לא נשמר עבור רשימת הספרים הנוכחית');
        return result;
      }
      await ensureSearchIndex(books, { forceRebuild: true }); return;
    }
    const cacheKey = key === 'topics' ? 'topicIndex' : 'authorIndex';
    if (derivedIndexBuilds.has(key)) return derivedIndexBuilds.get(key);
    if (!options.force && indexRecordMatchesRelease(catalogDerivedCache[cacheKey], `${key}Index`, { log: false })) return catalogDerivedCache[cacheKey];
    const promise = (async () => {
      const diagStarted = searchDiagNow(); const diagWall = Date.now();
      const books = combinedBooks();
      diagLog('index_build_start', { index: key, catalogueBooks: books.length, reason: 'buildAndPersistDerivedIndex' });
      let db;
      const updateStartedAt = searchDiagNow();
      const { index, record } = await buildCompactDerivedIndex(key, books, options);
      const updateMs = searchDiagNow() - updateStartedAt;
      const compressStartedAt = searchDiagNow();
      const storedRecord = await compressIndexRecord(record, options);
      const compressMs = searchDiagNow() - compressStartedAt;
      // Publish only after the complete new index is ready; readers keep using
      // the previous in-memory index while this transaction is being prepared.
      if (combinedBooks() !== books || !state.refreshSettings.indexesEnabled || state.refreshSettings.indexes?.[key] === false) {
        diagLog('index_build_discarded', { index: key, reason: 'catalogue-or-settings-changed', catalogueBooks: books.length });
        return null;
      }
      if (key === 'topics') catalogDerivedCache.topicIndex = index; else catalogDerivedCache.authorIndex = index;
      syncCatalogMemoryBudget();
      db = null;
      const writeStartedAt = searchDiagNow();
      try {
        db = await openCatalogCache();
        if (combinedBooks() !== books || catalogDerivedCache[cacheKey] !== index ||
            !state.refreshSettings.indexesEnabled || state.refreshSettings.indexes?.[key] === false) return null;
        await new Promise((resolve, reject) => {
          const tx = db.transaction('catalogs', 'readwrite'); putIndexRecordWithRelease(tx.objectStore('catalogs'), storedRecord);
          tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || new Error('index write aborted'));
        });
        if (Number.isFinite(storedRecord.sizeBytes)) saveIndexSize(key, storedRecord.compressedData.byteLength, true);
      } finally { try { db?.close(); } catch (_) {} }
      const writeMs = searchDiagNow() - writeStartedAt;
      void refreshIndexSizes();
      diagLog('related_index_build_stages', { index: key, catalogueBooks: books.length, updateMs: +updateMs.toFixed(3), compressMs: +compressMs.toFixed(3), writeMs: +writeMs.toFixed(3), entries: index.size, incremental: false, format: record.format });
      diagLog('index_build_complete', { index: key, catalogueBooks: books.length, elapsedMs: +(searchDiagNow() - diagStarted).toFixed(3), wallMs: Date.now() - diagWall, rawBytes: storedRecord.rawPayloadBytes ?? null, rawBytesEncoding: 'serialized-payload', compressedBytes: storedRecord?.compressedData?.byteLength ?? null, entryCount: record.entries?.length ?? null, incremental: false, format: record.format });
      return index;
    })().catch(error => { diagLog('error', { area: `${key}-index-build`, message: String(error?.message || error) }); throw error; }).finally(() => derivedIndexBuilds.delete(key));
    derivedIndexBuilds.set(key, promise); return promise;
  }
  async function rebuildDerivedIndexManually(key, label, button) {
    if (key === 'fieldSearch') { await rebuildFieldSearchIndexesManually(button); return; }
    if (catalogRefreshInProgress) return;
    catalogRefreshInProgress = true;
    await flushCatalogRestoreState();
    while (allIndexesWarmupRunning || shortSearchWarmupRunning) await delay(80);
    const status = el.refreshIndexList?.querySelector(`[data-index-size="${key}"]`);
    const previousStatus = status?.textContent || '';
    if (button) { button.disabled = true; button.textContent = '…'; }
    if (status) { status.textContent = 'ברענון…'; status.dataset.building = 'true'; }
    try { await buildAndPersistDerivedIndex(key, { force: true }); if (status) status.textContent = 'הושלם'; showNotice(`${label} נבנה מחדש.`); }
    catch (error) { if (status) status.textContent = 'הבנייה נכשלה'; showNotice(`בניית ${label} נכשלה: ${clean(error?.message || error)}`, true); }
    finally {
      if (button) { button.disabled = false; button.textContent = '↻'; }
      if (status) { delete status.dataset.building; if (status.textContent === 'הושלם') void refreshIndexSizes(); else if (status.textContent === 'ברענון…') status.textContent = previousStatus; }
      catalogRefreshInProgress = false;
      scheduleCatalogRestoreState();
      const currentBooks = combinedBooks();
      warmedAllIndexCatalogueSources.delete(currentBooks);
      warmedSearchCatalogueSources.delete(currentBooks);
      scheduleShortSearchWarmup();
    }
  }
  async function restoreDerivedIndexes(onlyKey = null, options = {}) {
    if (!options.task) {
      const source = combinedBooks();
      return runCatalogHeavyTask(catalogSnapshotTaskKey(`restore:related:${onlyKey || 'all'}`, source),
        task => restoreDerivedIndexes(onlyKey, { ...options, task }), { ...options, isCurrent: () => source === combinedBooks() });
    }
    const task = options.task;
    const restoreAllStartedAt = searchDiagNow();
    if (!state.refreshSettings.indexesEnabled) { diagLog('related_indexes_restore_skip', { reason: 'disabled' }); return; }
    const books = combinedBooks();
    if (!books.length) { diagLog('related_indexes_restore_skip', { reason: 'empty-catalogue' }); return; }
    diagLog('related_indexes_restore_start', { catalogueBooks: books.length, validation: 'snapshot-schema-normalization', pluginReleaseVersion: PLUGIN_RELEASE_VERSION });
    let db;
    try {
      db = await task.wait(openCatalogCache());
      for (const key of ['topics', 'authors']) {
        if (onlyKey && key !== onlyKey) continue;
        if (state.refreshSettings.indexes[key] === false) continue;
        const cacheKey = key === 'topics' ? 'topicIndex' : 'authorIndex';
        if (indexRecordMatchesRelease(catalogDerivedCache[cacheKey], `${key}Index`, { log: false })) continue;
        catalogDerivedCache[cacheKey] = null;
        const indexRestoreStartedAt = searchDiagNow();
        const readStartedAt = searchDiagNow();
        const storedRecord = await task.wait(new Promise((resolve, reject) => {
          const req = db.transaction('catalogs', 'readonly').objectStore('catalogs').get(`${key}Index`);
          req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
        }));
        const readMs = searchDiagNow() - readStartedAt;
        if (!indexRecordMatchesRelease(storedRecord, `${key}Index`)) continue;
        const decompressStartedAt = searchDiagNow();
        const record = await decompressIndexRecord(storedRecord, key, { task });
        const decompressMs = searchDiagNow() - decompressStartedAt;
        if (!indexRecordMatchesRelease(record, `${key}Index`)) continue;
        if (!record || ![1, 2, DERIVED_INDEX_VERSION].includes(record.version) || !Array.isArray(record.entries)) {
          diagLog('related_index_restore_skip', { index: key, reason: !storedRecord ? 'no-record' : 'invalid-record', readMs: +readMs.toFixed(3), decompressMs: +decompressMs.toFixed(3) });
          continue;
        }
        if (record.bookCount !== books.length) {
          diagLog('related_index_restore_skip', { index: key, reason: 'book-count-mismatch', storedBookCount: record.bookCount ?? null, catalogueBooks: books.length, readMs: +readMs.toFixed(3), decompressMs: +decompressMs.toFixed(3) });
          continue;
        }
        // Release and book-count validation need no catalogue identity scans.
        // Persisted numeric postings rebind directly to this catalogue snapshot.
        const map = new Map(); map.estimateMemoryBytes = 256;
        map.pluginReleaseVersion = record.pluginReleaseVersion;
        Object.assign(map, storedIndexSnapshotMetadata(record));
        map.bookCount = record.bookCount;
        // One shared prototype getter replaces tens of thousands of per-entry
        // getter closures. Numeric postings stay compact until a specific
        // author/topic is opened, when only that posting is rebound to books.
        const entryPrototype = Object.create(null);
        Object.defineProperty(entryPrototype, 'books', {
          enumerable: true,
          get() {
            const activeBooks = recordMatchesCatalogSnapshot(map) ? combinedBooks() : books;
            if (!this._resolvedBooks || this._resolvedBooksSnapshot !== activeBooks) {
              const resolved = [];
              for (const pos of this.positions || []) {
                if (Number.isInteger(pos) && pos >= 0 && pos < activeBooks.length) resolved.push(activeBooks[pos]);
              }
              map.estimateMemoryBytes += 32 + resolved.length * 8 - (this._resolvedBooks?.length || 0) * 8;
              scheduleCatalogMemorySync();
              Object.defineProperty(this, '_resolvedBooks', { value: resolved, writable: true, configurable: true });
              Object.defineProperty(this, '_resolvedBooksSnapshot', { value: activeBooks, writable: true, configurable: true });
            }
            return this._resolvedBooks;
          }
        });
        for (let start = 0; start < record.entries.length; start += 400) {
          const stop = Math.min(start + 400, record.entries.length);
          for (let i = start; i < stop; i++) {
            const item = record.entries[i];
            const name = item?.[0] || '';
            const posting = item?.[1] || [];
            // The worker adds a pre-normalized lookup key to entry[2]. Older
            // records and browsers without Worker retain the exact JS fallback.
            const normalizedKey = item?.[2] || (key === 'topics' ? canonicalTopicKey(name) : normalizeAuthorKey(name));
            if (!normalizedKey) continue;
            const entry = Object.create(entryPrototype);
            entry.name = name;
            entry.positions = posting;
            entry.bookCount = books.length;
            map.set(normalizedKey, entry);
            map.estimateMemoryBytes += 160 + (name.length + normalizedKey.length) * 2 + (posting.byteLength ?? posting.length * 8);
          }
          if (stop < record.entries.length) await catalogTaskCheckpoint(task);
        }
        if (combinedBooks() !== books || catalogDerivedCache[cacheKey] || !state.refreshSettings.indexesEnabled || state.refreshSettings.indexes?.[key] === false) continue;
        catalogDerivedCache[cacheKey] = map;
        syncCatalogMemoryBudget();
        scheduleRelatedIndexCompaction(key, storedRecord, record, books, map);
        diagLog('related_index_restore_complete', { index: key, version: record.version, catalogueBooks: books.length, storedBookCount: record.bookCount, entries: map.size, validation: 'snapshot-schema-normalization', pluginReleaseVersion: PLUGIN_RELEASE_VERSION, readMs: +readMs.toFixed(3), decompressMs: +decompressMs.toFixed(3), restoreMs: +(searchDiagNow() - decompressStartedAt - decompressMs).toFixed(3), elapsedMs: +(searchDiagNow() - indexRestoreStartedAt).toFixed(3) });
      }
    } catch (error) {
      diagLog('related_indexes_restore_failed', { message: String(error?.message || error) });
      console.debug('[book-catalog] topic/author index restore unavailable', error);
    } finally {
      try { db?.close(); } catch (_) {}
      diagLog('related_indexes_restore_complete', { catalogueBooks: books.length, topicsReady: Boolean(catalogDerivedCache.topicIndex), authorsReady: Boolean(catalogDerivedCache.authorIndex), validation: 'snapshot-schema-normalization', pluginReleaseVersion: PLUGIN_RELEASE_VERSION, elapsedMs: +(searchDiagNow() - restoreAllStartedAt).toFixed(3) });
    }
  }

  async function warmRelatedIndexesInBackground(books) {
    if (relatedWarmupScheduled || !state.refreshSettings.indexesEnabled || standaloneMode) return;
    relatedWarmupScheduled = true;
    const generationBooks = books;
    const warm = async () => {
      try {
        if (catalogRefreshInProgress || generationBooks !== combinedBooks() || searchInProgress || appliedSearchQuery.trim() || catalogExportRunning) return;
        const restoreStartedAt = searchDiagNow();
        await ensureDerivedIndexesRestored();
        diagLog('related_indexes_warm_restore', { catalogueBooks: generationBooks.length, topicsReady: Boolean(catalogDerivedCache.topicIndex), authorsReady: Boolean(catalogDerivedCache.authorIndex), elapsedMs: +(searchDiagNow() - restoreStartedAt).toFixed(3) });
        for (const key of ['topics', 'authors']) {
          if (generationBooks !== combinedBooks() || !state.refreshSettings.indexesEnabled || state.refreshSettings.indexes?.[key] === false) break;
          const cacheKey = key === 'topics' ? 'topicIndex' : 'authorIndex';
          if (catalogDerivedCache[cacheKey]) continue;
          // Start one missing index at a time after first paint. User actions join
          // this promise rather than starting a competing full-catalogue build.
          await buildAndPersistDerivedIndex(key);
        }
      } catch (error) {
        diagLog('related_indexes_warm_failed', { message: String(error?.message || error) });
      } finally { relatedWarmupScheduled = false; }
    };
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => { void warm(); }, { timeout: 2500 });
    else setTimeout(() => { void warm(); }, 1400);
  }

  async function loadPersonalFolderSettings() {
    try {
      const data = unwrap(await sdkCall('storage.get', { key: PERSONAL_FOLDER_SETTINGS_KEY }));
      const value = data?.value ?? data;
      personalFolderSettings.folders = value?.folders && typeof value.folders === 'object' ? value.folders : {};
      savedFolderPayload = Object.fromEntries(Object.entries(personalFolderSettings.folders).map(([path, config]) => [path, { ...config }]));
      folderCatalogSnapshot = validCatalogSnapshotMetadata(value?.snapshot) ? Object.freeze({ ...value.snapshot })
        : Object.keys(savedFolderPayload).length ? newSourceSnapshot() : folderCatalogSnapshot;
      if (!validCatalogSnapshotMetadata(value?.snapshot) && allowStartupMigration(Object.entries(savedFolderPayload))) {
        try { await persistPersonalFolderSettings(); }
        catch (error) { console.warn('[book-catalog] folder snapshot migration deferred', error); }
      }
    } catch (error) { console.debug('[book-catalog] personal folder settings read failed', error); }
    // The first cached render may have called combinedBooks() before these
    // settings arrived. Invalidate that temporary unfiltered snapshot so the
    // selected personal folders are excluded before restoring the saved view.
    invalidateCatalogDerivedData();
    diagLog('personal_folder_settings_loaded', {
      selectedFolders: Object.values(personalFolderSettings.folders).filter(config => config?.selected === true).length
    });
  }
  function persistPersonalFolderSettings(folders = personalFolderSettings.folders) {
    const payload = Object.fromEntries(Object.entries(folders).map(([path, config]) => [path, { ...config }]));
    const write = async () => {
      const snapshot = BookCatalogRuntime.sameStoredValue(savedFolderPayload, payload) ? folderCatalogSnapshot : newSourceSnapshot(folderCatalogSnapshot);
      const result = await sdkCall('storage.set', { key: PERSONAL_FOLDER_SETTINGS_KEY, value: { version: 2, snapshot, folders: payload } });
      if (result?.success === false) throw new Error(result?.error?.message || 'storage.set failed');
      personalFolderSettings.folders = payload;
      savedFolderPayload = payload;
      folderCatalogSnapshot = snapshot;
      invalidateCatalogDerivedData();
      return snapshot;
    };
    const pending = folderCatalogWriteQueue.then(write);
    folderCatalogWriteQueue = pending.catch(() => {});
    return pending;
  }
  function personalFolderPath(category, parentPath = '') {
    const explicit = clean(category?.path);
    if (explicit) return normalizePath(explicit);
    const title = clean(category?.title || category?.name || category?.label);
    return [parentPath, title].filter(Boolean).join(' / ');
  }
  async function openPersonalFolderPicker() {
    if (standaloneMode || !window.Otzaria) {
      el.personalFolderStatus.textContent = 'בחירת תיקיות זמינה מתוך אוצריא בלבד.';
      return;
    }
    const wasHidden = el.personalFolderPicker.classList.contains('hidden');
    el.personalFolderPicker.classList.remove('hidden');
    if (wasHidden) personalFolderPickerStack = [];
    if (personalFolderTreeLoaded && personalFolderTreeRoot) {
      renderPersonalFolderPicker(personalFolderTreeRoot);
      return;
    }
    el.personalFolderStatus.textContent = 'טוען את מבנה התיקיות…';
    el.addPersonalFolder.disabled = true;
    try {
      const libraryRoot = unwrap(await sdkCall('library.getTree', { path: '/', includeBooks: false }));
      if (!libraryRoot || typeof libraryRoot !== 'object') throw new Error('אוצריא לא החזירה מבנה תיקיות');
      const personalRoot = findPersonalBooksRoot(libraryRoot);
      if (!personalRoot) throw new Error('לא נמצאה תיקיית „ספרים אישיים” של אוצריא');
      personalFolderTreeRoot = personalRoot;
      personalFolderTreeLoaded = true;
      renderPersonalFolderPicker(personalRoot);
      el.personalFolderStatus.textContent = 'בחר תיקייה מתוך ספרים אישיים.';
    } catch (error) {
      el.personalFolderStatus.textContent = `טעינת התיקיות נכשלה: ${clean(error?.message || error)}`;
    } finally { el.addPersonalFolder.disabled = false; }
  }
  function findPersonalBooksRoot(tree) {
    const preferred = new Set([
      normalizeText('ספרים אישיים של אוצריא'),
      normalizeText('ספרים אישיים')
    ]);
    const matches = [];
    const visited = new Set();
    function walk(category, parentPath = '') {
      if (!category || typeof category !== 'object' || visited.has(category)) return;
      visited.add(category);
      const title = clean(category.title || category.name || category.label);
      const path = personalFolderPath(category, parentPath);
      const normalized = normalizeText(title);
      if (preferred.has(normalized)) matches.push({ category, path, rank: normalized === normalizeText('ספרים אישיים של אוצריא') ? 0 : 1 });
      for (const child of (Array.isArray(category.categories) ? category.categories : [])) walk(child, path);
    }
    // The API may return the library root itself as a category or as a wrapper.
    walk(tree, '');
    matches.sort((a, b) => a.rank - b.rank || a.path.length - b.path.length);
    return matches[0] || null;
  }

  function renderPersonalFolderPicker(root) {
    const container = el.personalFolderTree;
    container.replaceChildren();
    const current = personalFolderPickerStack[personalFolderPickerStack.length - 1] || null;
    const basePath = clean(root?.path) || personalFolderPath(root?.category, '');
    const parentPath = current ? personalFolderPath(current.category, current.parentPath) : basePath;
    const categories = current
      ? (Array.isArray(current.category.categories) ? current.category.categories : [])
      : (Array.isArray(root?.category?.categories) ? root.category.categories : []);

    // This is a folder browser, not a tree: show only the current directory.
    const navigation = node('div', 'personal-folder-navigation');
    const back = node('button', 'tonal-button', 'חזרה לתיקייה הקודמת');
    back.type = 'button';
    back.disabled = personalFolderPickerStack.length === 0;
    back.addEventListener('click', () => {
      if (personalFolderPickerStack.length) personalFolderPickerStack.pop();
      renderPersonalFolderPicker(root);
    });
    const location = node('span', 'dialog-hint', current
      ? ['ספרים אישיים', ...personalFolderPickerStack.map(item => clean(item.category.title || item.category.name || item.category.label)).filter(Boolean)].join(' / ')
      : 'ספרים אישיים');
    navigation.append(back, location);
    container.append(navigation);

    const fragment = document.createDocumentFragment();
    for (const category of categories) {
      if (!category || typeof category !== 'object') continue;
      const path = personalFolderPath(category, parentPath);
      const title = clean(category.title || category.name || category.label) || path.split(' / ').pop();
      const children = Array.isArray(category.categories) ? category.categories : [];
      const row = node('div', 'personal-folder-node');
      const line = node('div', 'personal-folder-line');
      const enter = node('button', 'personal-folder-enter', title);
      enter.type = 'button';
      enter.disabled = children.length === 0;
      enter.title = children.length ? `כניסה לתיקייה ${title}` : 'אין תיקיות משנה';
      enter.addEventListener('click', () => {
        personalFolderPickerStack.push({ category, parentPath });
        renderPersonalFolderPicker(root);
      });
      const choose = node('button', 'tonal-button personal-folder-choose', personalFolderSettings.folders[path]?.selected ? 'נוספה' : 'הוסף תיקייה זו');
      choose.type = 'button';
      choose.disabled = !!personalFolderSettings.folders[path]?.selected;
      choose.addEventListener('click', event => {
        event.preventDefault(); event.stopPropagation();
        void addPersonalFolder(path, title, children.length > 0);
      });
      line.append(enter, choose);
      row.append(line);
      fragment.append(row);
    }
    if (!categories.length) fragment.append(node('p', 'dialog-hint', current ? 'אין תיקיות בתוך התיקייה הזו.' : 'לא נמצאו תיקיות בספרייה.'));
    container.append(fragment);
  }

  function renderPersonalFolderSelected() {
    const container = el.personalFolderSelected;
    if (!container) return;
    container.replaceChildren();
    const entries = Object.entries(personalFolderSettings.folders).filter(([, config]) => config?.selected === true);
    if (!entries.length) { container.append(node('p', 'dialog-hint', 'עדיין לא נוספו תיקיות.')); return; }
    entries.sort((a,b) => a[0].localeCompare(b[0], 'he'));
    for (const [path, config] of entries) {
      const row = node('div', 'personal-folder-selected-row');
      const title = node('div', 'personal-folder-selected-title', path.split(' / ').pop());
      title.title = path;
      row.append(title);
      const actions = node('div', 'personal-folder-selected-actions');
      const showLabel = node('label', 'personal-folder-control');
      const show = document.createElement('input'); show.type = 'checkbox'; show.className = 'personal-folder-switch-input'; show.checked = config.showFolder === true; show.setAttribute('role', 'switch'); show.setAttribute('aria-label', 'הצג תיקייה זו בקטלוג');
      showLabel.append(show, node('span', 'personal-folder-control-text', 'הצג בקטלוג'));
      show.addEventListener('change', () => updatePersonalFolderSetting(path, 'showFolder', show.checked));
      actions.append(showLabel);
      if (show.checked && config.hasChildren === true) {
        const childLabel = node('label', 'personal-folder-control');
        const childToggle = document.createElement('input'); childToggle.type = 'checkbox'; childToggle.className = 'personal-folder-switch-input'; childToggle.checked = config.childrenMode === 'separate'; childToggle.setAttribute('role', 'switch'); childToggle.setAttribute('aria-label', 'הצג תיקיות משנה ובתוכן את הספרים');
        childLabel.append(childToggle, node('span', 'personal-folder-control-text', 'תיקיות משנה'));
        childToggle.addEventListener('change', () => updatePersonalFolderSetting(path, 'childrenMode', childToggle.checked ? 'separate' : 'together'));
        actions.append(childLabel);
      }
      const remove = node('button', 'tonal-button personal-folder-remove', 'הסר');
      remove.type = 'button'; remove.addEventListener('click', () => { void removePersonalFolder(path); });
      actions.append(remove);
      row.append(actions);
      container.append(row);
    }
  }
  async function addPersonalFolder(path, title, hasChildren) {
    if (personalFolderSettings.folders[path]?.selected) return;
    const next = { ...personalFolderSettings.folders, [path]: { selected: true, ignore: true, showFolder: false, childrenMode: 'together', hasChildren: !!hasChildren, title } };
    try {
      await persistPersonalFolderSettings(next);
      renderPersonalFolderSelected();
      renderPersonalFolderPicker(personalFolderTreeRoot);
      el.personalFolderStatus.textContent = `התיקייה „${title}” נוספה והספרים שבה הוחרגו מהתצוגה הרגילה.`;
      invalidateCatalogDerivedData(); unfilteredViewCache = { source: null, key: '', books: null }; resetAndRender();
    } catch (error) { showNotice('שמירת הגדרות התיקיות נכשלה.', true); }
  }
  async function removePersonalFolder(path) {
    const next = { ...personalFolderSettings.folders };
    delete next[path];
    try {
      await persistPersonalFolderSettings(next);
      renderPersonalFolderSelected();
      if (personalFolderTreeRoot) renderPersonalFolderPicker(personalFolderTreeRoot);
      invalidateCatalogDerivedData(); unfilteredViewCache = { source: null, key: '', books: null }; resetAndRender();
    } catch (error) { showNotice('הסרת התיקייה נכשלה.', true); }
  }
  async function updatePersonalFolderSetting(path, key, value) {
    const config = { ...(personalFolderSettings.folders[path] || {}) };
    config[key] = value;
    const next = { ...personalFolderSettings.folders, [path]: config };
    try {
      await persistPersonalFolderSettings(next);
      if (key === 'showFolder' || key === 'childrenMode') {
        invalidateCatalogDerivedData(); unfilteredViewCache = { source: null, key: '', books: null }; resetAndRender();
      }
      renderPersonalFolderSelected();
    } catch (error) {
      showNotice('שמירת הגדרות התיקיות נכשלה.', true);
      console.warn('[book-catalog] personal folder setting save failed', error);
    }
  }
  function applyPersonalFolderPresentation(book) {
    const path = normalizePath(book?.path || book?.categoryPath);
    if (!path) return;
    const candidates = Object.entries(personalFolderSettings.folders)
      .filter(([folder, config]) => config?.selected === true && config?.showFolder === true && (path === folder || path.startsWith(`${folder} /`)))
      .sort((a, b) => b[0].length - a[0].length);
    if (!candidates.length) return;
    const [folder, config] = candidates[0];
    let groupPath = folder;
    if (config.childrenMode === 'separate' && path !== folder) {
      const remainder = path.slice(folder.length).replace(/^\s*\/\s*/, '');
      const firstChild = remainder.split(' / ')[0];
      if (firstChild) groupPath = `${folder} / ${firstChild}`;
    }
    book._personalFolderGroupKey = `personal-folder:${groupPath}`;
    book._personalFolderGroupTitle = groupPath.split(' / ').pop();
  }
  function isPersonalBookIgnored(path) {
    const normalized = normalizePath(path);
    if (!normalized) return false;
    const candidates = Object.entries(personalFolderSettings.folders)
      .filter(([folder, config]) => config?.selected === true && (normalized === folder || normalized.startsWith(`${folder} /`)))
      .sort((a, b) => b[0].length - a[0].length);
    if (!candidates.length) return false;
    return candidates[0][1]?.showFolder !== true;
  }

  function normalizeRefreshSettings(value) {
    const source = value && typeof value === 'object' ? value : {};
    const sources = source.sources && typeof source.sources === 'object' ? source.sources : {};
    return {
      auto: source.auto === true,
      searchImmediate: source.searchImmediate !== false,
      showEditions: source.showEditions !== false,
      indexesEnabled: source.indexesEnabled !== false,
      indexes: { search: source.indexes?.search !== false, topics: source.indexes?.topics !== false, authors: source.indexes?.authors !== false, fieldSearch: source.indexes?.fieldSearch !== false },
      sources: { otzaria: sources.otzaria !== false, otzar: sources.otzar !== false, responsa: sources.responsa !== false, hebrewbooks: sources.hebrewbooks !== false, printing: sources.printing !== false }
    };
  }
  async function loadRefreshSettings() {
    try {
      const data = unwrap(await sdkCall('storage.get', { key: REFRESH_SETTINGS_KEY }));
      state.refreshSettings = normalizeRefreshSettings(data?.value ?? data);
    } catch (error) { console.warn('[book-catalog] refresh settings read failed', error); }
  }
  async function persistRefreshSettings() {
    await sdkCall('storage.set', { key: REFRESH_SETTINGS_KEY, value: state.refreshSettings });
  }
  let settingsView = 'main';
  function openSettingsDialog() {
    showSettingsView('main');
    scheduleIndexReleaseMaintenance('settings-opened');
    el.autoRefreshEnabled.checked = state.refreshSettings.auto;
    if (el.showEditionsEnabled) el.showEditionsEnabled.checked = state.refreshSettings.showEditions !== false;
    applySearchMode();
    rebuildRefreshSourceList();
    if (typeof el.settingsDialog.showModal === 'function') el.settingsDialog.showModal();
    else el.settingsDialog.setAttribute('open', '');
  }
  function showSettingsView(view) {
    settingsView = view;
    const views = { main: el.settingsMainView, display: el.displaySettingsView, refresh: el.refreshSettingsView, repository: el.repositorySettingsView, column: el.columnSettingsView, personalFolders: el.personalFoldersView };
    Object.entries(views).forEach(([key, section]) => section.classList.toggle('hidden', key !== view));
    el.settingsTitle.textContent = view === 'main' ? 'הגדרות' : view === 'display' ? 'הגדרות תצוגה מתקדמות' : view === 'refresh' ? 'הגדרות רענון' : view === 'repository' ? 'תצוגת מאגרים' : view === 'personalFolders' ? 'החרגת ספרים אישיים' : 'עמודות מוצגות';
    if (view === 'main') { if (el.showEditionsEnabled) el.showEditionsEnabled.checked = state.refreshSettings.showEditions !== false; applySearchMode(); }
    if (view === 'refresh') { el.autoRefreshEnabled.checked = state.refreshSettings.auto; el.indexesEnabled.checked = state.refreshSettings.indexesEnabled !== false; rebuildRefreshSourceList(); rebuildRefreshIndexList(); }
    if (view === 'repository') rebuildVisibleRepositoryList();
    if (view === 'column') rebuildVisibleColumnList();
    if (view === 'personalFolders') renderPersonalFolderSelected();
  }
  function closeSettingsDialog() {
    if (typeof el.settingsDialog.close === 'function') el.settingsDialog.close();
    else el.settingsDialog.removeAttribute('open');
  }
  function rebuildRefreshSourceList() {
    const definitions = [
      ['otzaria', 'אוצריא'],
      ['otzar', 'אוצר החכמה'],
      ['responsa', 'בר אילן'],
      ['hebrewbooks', 'HebrewBooks'],
      ['printing', 'פרטים נוספים של אוצריא']
    ];
    const fragment = document.createDocumentFragment();
    definitions.forEach(([key, label]) => {
      const row = node('label', 'export-option refresh-source-option');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox'; checkbox.value = key; checkbox.checked = state.refreshSettings.sources[key] !== false;
      row.append(checkbox, node('span', '', label));
      const refresh = node('button', 'icon-button source-refresh-now', '↻');
      refresh.type = 'button'; refresh.setAttribute('aria-label', key === 'searchIndex' ? 'בנייה מחדש של אינדקס החיפוש' : `רענון כעת: ${label}`); refresh.dataset.tooltip = key === 'searchIndex' ? 'בנה מחדש את אינדקס החיפוש' : 'רענן מאגר זה';
      refresh.addEventListener('pointerenter', () => showActionTooltip(refresh, refresh.dataset.tooltip));
      refresh.addEventListener('pointerleave', hideActionTooltip);
      refresh.addEventListener('focus', () => showActionTooltip(refresh, refresh.dataset.tooltip, 0));
      refresh.addEventListener('blur', hideActionTooltip);
      refresh.addEventListener('click', () => { hideActionTooltip(); refreshSingleSource(key, label); });
      row.append(refresh);
      fragment.append(row);
    });
    el.refreshSourceList.replaceChildren(fragment);
  }

  function rebuildRefreshIndexList() {
    const definitions = [['search', 'אינדקס חיפוש'], ['fieldSearch', 'אינדקס חיפוש עמודות'], ['topics', 'אינדקס נושאים'], ['authors', 'אינדקס מחברים']];
    const fragment = document.createDocumentFragment();
    definitions.forEach(([key, label]) => {
      const row = node('label', 'export-option refresh-source-option');
      const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.value = key; checkbox.checked = state.refreshSettings.indexes?.[key] !== false;
      const textLabel = node('span', 'refresh-index-label', label);
      const sizeLabel = node('small', 'refresh-index-size', 'גודל: ממתין…'); sizeLabel.dataset.indexSize = key;
      const refresh = node('button', 'icon-button source-refresh-now', '↻'); refresh.type = 'button'; refresh.setAttribute('aria-label', `בנייה מחדש: ${label}`); refresh.dataset.tooltip = `בנה מחדש ${label}`;
      refresh.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); if (!state.refreshSettings.indexesEnabled) { showNotice('יצירת האינדקסים כבויה בהגדרות.'); return; } void rebuildDerivedIndexManually(key, label, refresh); });
      row.append(checkbox, textLabel, sizeLabel, refresh); fragment.append(row);
    });
    el.refreshIndexList.replaceChildren(fragment);
    el.refreshIndexList.querySelectorAll('input').forEach(input => input.disabled = !el.indexesEnabled.checked);
    el.refreshIndexList.querySelectorAll('button').forEach(button => button.disabled = !el.indexesEnabled.checked);
    void refreshIndexSizes();
  }

  let indexSizeRefreshPending = false;
  async function refreshIndexSizes() {
    if (!el.refreshIndexList || settingsView !== 'refresh') return;
    if (el.settingsDialog && !el.settingsDialog.open) return;
    if (el.verifyIndexSizes?.disabled) { indexSizeRefreshPending = true; return; }
    return verifyIndexSizes({ automatic: true });
  }

  function hasStoredIndexPayload(record) {
    return Boolean(record?.compressedData && ['gzip-json-v1', 'binary-search-v1', 'gzip-binary-search-v1'].includes(record.storageFormat));
  }

  function indexSizeLabel(bytes, exact) {
    return `שמור: ${exact ? '' : '≈'}${formatIndexSize(bytes)}`;
  }

  function compactIndexAuditInfo(record, books = combinedBooks()) {
    const count = record?.bookCount;
    if (!record || record.version !== 3 || !Number.isSafeInteger(count) || count < 0 ||
        (books && (count !== books.length || !recordMatchesCatalogSnapshot(record, books))) ||
        !(record.first instanceof Uint8Array) || record.first.length !== count ||
        !(record.grams instanceof Uint32Array) || record.grams.length !== count * LARGE_GRAM_WORDS ||
        !Array.isArray(record.fields)) return null;
    const selected = ['*', ...FIELD_INDEX_FIELDS];
    if (record.fields.length !== selected.length ||
        !record.fields.every((pair, i) => Array.isArray(pair) && pair[0] === selected[i] && validLargeColumn(pair[1], count)) ||
        !(record.fields[0][1] instanceof Uint32Array)) return null;
    // Count the actual binary arrays and UTF-8 dictionary contents, without
    // invented object headers or estimated IndexedDB overhead.
    const sizes = compactPayloadBreakdown(record.fields, record.first, record.grams);
    return { short: 'search', ...sizes, exact: true, compressed: false, complete: true,
      missing: false, compact: true, fields: selected.slice(1) };
  }

  async function verifyIndexSizes({ automatic = false } = {}) {
    const button = el.verifyIndexSizes, status = el.indexSizeAuditStatus;
    if (button?.disabled) return;
    if (button) { button.disabled = true; button.textContent = 'מודד…'; }
    if (status) status.textContent = 'מודד…';
    const results = []; let db;
    const readRecord = async (key) => new Promise((resolve, reject) => {
      const request = db.transaction('catalogs', 'readonly').objectStore('catalogs').get(key);
      request.onsuccess = () => resolve(request.result || null); request.onerror = () => reject(request.error);
    });
    try {
      db = await openCatalogCache();
      const compactRecord = await readRecord(LARGE_SEARCH_RECORD_KEY);
      const compact = compactIndexAuditInfo(compactRecord, null);
      if (compact) {
        results.push({ ...compact, bytes: compact.searchBytes });
        results.push({ short: 'fieldSearch', bytes: compact.fieldBytes, exact: true, compressed: false, complete: true, missing: false, compact: true, fields: compact.fields });
        saveCompactIndexSizes(compact);
      } else { clearIndexSize('search-compact'); clearIndexSize('fieldSearch-compact'); }
      for (const [dbKey, indexShort] of [['searchIndex', 'search'], ['topicsIndex', 'topics'], ['authorsIndex', 'authors']]) {
        const short = compact && indexShort === 'search' ? 'search-legacy' : indexShort;
        let record = await readRecord(dbKey);
        if (!record) {
          if (indexShort === 'search') {
            const sidecar = await readRecord('searchIndexShort');
            if (sidecar) {
              const exact = hasStoredIndexPayload(sidecar);
              const bytes = exact ? sidecar.compressedData.byteLength : await estimateStoredSizeBytes(sidecar);
              results.push({ short, bytes, exact, compressed: exact && sidecar.storageFormat.startsWith('gzip-'), complete: false, missing: false });
              if (!compact) clearIndexSize(short);
              continue;
            }
            if (compact) continue;
          }
          clearIndexSize(short);
          results.push({ short, bytes: 0, exact: false, compressed: false, complete: false, missing: true }); continue;
        }
        let exact = hasStoredIndexPayload(record);
        if (!automatic && !exact && indexRecordPersistenceEnabled(dbKey) && indexRecordMatchesRelease(record, dbKey, { log: false })) {
          const packed = await compressIndexRecord(record);
          if (packed !== record && hasStoredIndexPayload(packed) && indexRecordPersistenceEnabled(dbKey)) {
            const writeDb = await openCatalogCache();
            try { await new Promise((resolve, reject) => {
              const tx = writeDb.transaction('catalogs', 'readwrite'), store = tx.objectStore('catalogs'), get = store.get(dbKey);
              get.onsuccess = () => { const current = get.result; if (indexRecordPersistenceEnabled(dbKey) && indexRecordMatchesRelease(current, dbKey, { log: false }) && !current.storageFormat && current.savedAt === record.savedAt) putIndexRecordWithRelease(store, packed); };
              get.onerror = () => reject(get.error); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error || new Error('index compression migration aborted'));
            }); } finally { writeDb.close(); }
            record = await readRecord(dbKey); exact = hasStoredIndexPayload(record);
          }
        }
        let bytes = exact ? record.compressedData.byteLength : await estimateStoredSizeBytes(record);
        let compressed = Boolean(exact && record.storageFormat.startsWith('gzip-'));
        let complete = true;
        if (indexShort === 'search') {
          const sidecar = await readRecord('searchIndexShort');
          if (sidecar) { const sidecarExact = hasStoredIndexPayload(sidecar); bytes += sidecarExact ? sidecar.compressedData.byteLength : await estimateStoredSizeBytes(sidecar); exact = Boolean(exact && sidecarExact); compressed = compressed && Boolean(sidecarExact && sidecar.storageFormat.startsWith('gzip-')); }
          else if (record.version >= 10) complete = false;
        }
        if (short !== 'search-legacy') { if (complete) saveIndexSize(short, bytes, Boolean(exact)); else clearIndexSize(short); }
        results.push({ short, bytes, exact: Boolean(exact), compressed, complete, missing: false, missingParts: complete ? [] : ['searchIndexShort'] });
        await delay(0);
      }
      // Column search is stored as 12 independent records; audit every one, not a
      // synthetic fieldSearchIndex key that does not exist in IndexedDB.
      let fieldTotal = 0, fieldFound = 0, fieldExact = true, fieldCompressed = true; const fieldDetails = [];
      for (const field of FIELD_INDEX_FIELDS) {
        const record = await readRecord(`searchFieldIndex:${field}`);
        if (!record) { fieldDetails.push({ field, missing: true, bytes: 0, exact: false, compressed: false, expectedBookCount: (() => { try { return combinedBooks().length; } catch (_) { return null; } })() }); continue; }
        const payloadBytes = fieldIndexStoredBytes(record);
        const exact = payloadBytes != null;
        const compressed = Boolean((record.storageFormat === 'gzip-json-v1' || record.storageFormat === 'gzip-field-binary-v1') && record.compressedData);
        const bytes = payloadBytes ?? await estimateStoredSizeBytes(record);
        fieldTotal += bytes; fieldFound += 1; fieldExact = fieldExact && exact; fieldCompressed = fieldCompressed && compressed;
        saveIndexSize(`search-field-${field}`, bytes, exact);
        fieldDetails.push({ field, missing: false, bytes, exact, compressed, storageFormat: record.storageFormat === 'gzip-json-v1' ? 'gzip-json-v1 (delta-varint payload)' : (record.data?.format || record.storageFormat || 'legacy'), binaryBytes: record.binaryBytes ?? null, uniquePostingLists: record.uniquePostingLists ?? null, sharedPostingLists: record.sharedPostingLists ?? null, shortPostingsComplete: record.shortPostingsComplete === true, bookCount: record.bookCount ?? null, version: record.version ?? null, savedAt: record.savedAt ?? null });
        await delay(0);
      }
      if (compact) clearIndexSize('fieldSearch');
      else if (fieldFound === FIELD_INDEX_FIELDS.length) saveIndexSize('fieldSearch', fieldTotal, fieldExact); else clearIndexSize('fieldSearch');
      if (!compact || fieldFound) results.push({ short: compact ? 'fieldSearch-legacy' : 'fieldSearch', bytes: fieldTotal, exact: fieldFound > 0 && fieldExact, compressed: fieldFound > 0 && fieldCompressed, complete: compact || fieldFound === FIELD_INDEX_FIELDS.length, found: fieldFound, totalFields: FIELD_INDEX_FIELDS.length, fields: fieldDetails, missing: fieldFound === 0 });
      const present = results.filter(item => !item.missing), total = present.reduce((sum, item) => sum + item.bytes, 0);
      const hasMissing = results.some(item => item.missing || item.complete === false);
      const hasEstimates = present.some(item => !item.exact);
      const allExact = present.length > 0 && !hasEstimates;
      const allCompressed = allExact && present.every(item => item.compressed);
      for (const short of ['search', 'fieldSearch', 'topics', 'authors']) {
        const target = el.refreshIndexList?.querySelector(`[data-index-size="${short}"]`);
        if (!target || target.dataset?.building) continue;
        const parts = present.filter(item => item.short === short || item.short === short + '-legacy');
        if (!parts.length) { target.textContent = 'לא נבנה'; continue; }
        const bytes = parts.reduce((sum, item) => sum + item.bytes, 0);
        const exact = parts.every(item => item.exact);
        const partial = !parts.some(item => item.complete);
        target.textContent = indexSizeLabel(bytes, exact) + (partial ? ' · חלקי' : '');
      }
      const message = present.length
        ? `סה״כ שמור: ${hasEstimates ? '≈' : ''}${formatIndexSize(total)}${compact ? ' · חיפוש ועמודות באינדקס משותף' : ''}`
        : 'לא נמצאו אינדקסים שמורים';
      if (status) status.textContent = message;
      if (!automatic) diagLog('index_size_audit_complete', { indexes: results, totalBytes: total, allExact, allCompressed, hasMissing, hasEstimates, browserStorageUsage: await (async () => { try { return (await navigator.storage?.estimate?.())?.usage ?? null; } catch (_) { return null; } })() });
    } catch (error) {
      diagLog('error', { area: 'index-size-audit', message: String(error?.message || error) });
      if (status) status.textContent = `בדיקת הגודל נכשלה: ${clean(error?.message || error)}`;
    } finally { try { db?.close(); } catch (_) {} if (button) { button.disabled = false; button.textContent = 'בדיקת גודל בפועל'; }
      if (indexSizeRefreshPending) { indexSizeRefreshPending = false; void refreshIndexSizes(); }
    }
  }

  async function clearCatalogCache() {
    const title = 'מחיקת מטמון הקטלוג';
    const message = 'האם אתה בטוח שברצונך למחוק את המטמון המקומי של קטלוג אוצריא? בפעם הבאה יהיה צורך לטעון מחדש את הקטלוג. ספרים ונתונים במאגרים עצמם לא יימחקו.';
    let confirmed = false;
    try {
      const value = unwrap(await sdkCall('ui.showWarning', { title, content: message, subtitle: 'הפעולה מוחקת רק את העותק המקומי השמור ואינה מוחקת ספרים ממאגרי המקור.' }));
      confirmed = value === true || value?.confirmed === true;
    } catch (_) {
      confirmed = window.confirm(`${title}\n\n${message}`);
    }
    if (!confirmed) return;
    if (catalogQueueRunning || catalogRefreshInProgress) { showNotice('יש להמתין לסיום הרענון לפני מחיקת המטמון.', true); return; }
    supersedeStartupScan();
    detailsEnrichmentGeneration += 1;
    await catalogCacheWriter.idle();
    let db;
    try {
      db = await openCatalogCache();
      await new Promise((resolve, reject) => {
        const tx = db.transaction('catalogs', 'readwrite');
        const store = tx.objectStore('catalogs');
        store.clear();
        store.put({ key: 'catalogSummary', version: 1, complete: false, resetRevision: newCatalogRevision(), savedAt: new Date().toISOString() });
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error || new Error('מחיקת המטמון נכשלה'));
        tx.onabort = () => reject(tx.error || new Error('מחיקת המטמון בוטלה'));
      });
      try { localStorage.removeItem(INDEX_SIZE_META_KEY); } catch (_) {}
      // Clear the in-memory catalogue too. Otherwise the visible external books
      // remain on screen and loadHostBooks() can carry them forward into the next cache.
      lastSearchRecord = null; clearTimeout(lastSearchSaveTimer);
      state.hostBooks = [];
      catalogProviderStore = null; catalogStoreBooks = null;
      catalogSourceCoordinator?.dispose(); catalogSourceCoordinator = null;
      try { catalogSnapshotChannel?.postMessage({ reset: true }); } catch (_) {}
      state.loading = false;
      completeCatalogSourceBooks = null;
      hostBooksCacheIsComplete = false; catalogSummaryReady = false;
      hostBooksCacheSignature = null; hostBooksCacheStamp = null;
      lastCatalogWrites.hostBooks = lastCatalogWrites.completeCatalog = null;
      invalidateCatalogDerivedData();
      rebuildTypeFilter();
      resetAndRender();
      setCatalogLoadingStatus(true);
      showNotice('המטמון נמחק. טוען מחדש את ספרי אוצריא ואת המאגרים החיצוניים…');

      // Clearing cache is an explicit request for a clean reload: immediately reload
      // the host catalogue, then the enabled external providers, instead of waiting
      // for the user to close and reopen the plugin.
      const hostLoaded = await loadHostBooks({ deferCommit: false });
      setCatalogLoadingStatus(false);
      if (!hostLoaded) {
        showNotice('המטמון נמחק, אך טעינת ספרי אוצריא נכשלה. אפשר לנסות שוב דרך הגדרות הרענון.', true);
        return;
      }
      await startCatalogBackgroundQueue({ onlyMissing: true });
      const failures = [...catalogSourceStatus.values()].filter(item => item.state === 'error');
      if (failures.length) {
        showNotice(`המטמון נמחק; טעינת חלק מהמאגרים נכשלה: ${failures.map(item => `${item.label}: ${item.error}`).join(' · ')}`, true);
      } else {
        showNotice(`המטמון נמחק והטעינה הושלמה. ספרי הקטלוג: ${state.hostBooks.length.toLocaleString('he-IL')}.`);
      }
    } catch (error) {
      console.error('[book-catalog] cache deletion failed', error);
      showNotice(`מחיקת המטמון נכשלה: ${clean(error?.message || error)}`, true);
    } finally {
      try { db?.close(); } catch (_) { /* no-op */ }
    }
  }


  let manualIndexBuildRunning = false;
  async function rebuildSearchIndexManually() {
    if (manualIndexBuildRunning || catalogRefreshInProgress) return;
    const button = el.refreshIndexList.querySelector('input[value="search"]')?.closest('label')?.querySelector('button');
    const books = combinedBooks();
    if (!books.length) { showNotice('אין ספרים זמינים לבניית אינדקס החיפוש.', true); return; }
    catalogRefreshInProgress = true;
    manualIndexBuildRunning = true;
    await flushCatalogRestoreState();
    if (button) { button.disabled = true; button.textContent = '…'; }
    while (allIndexesWarmupRunning || shortSearchWarmupRunning) await delay(80);
    try {
      // The large-catalogue mode must not accidentally rebuild the oversized
      // legacy inverted index when the manual refresh button is pressed.
      if (books.length >= LARGE_SEARCH_THRESHOLD) {
        const compact = await ensureLargeSearchMasks(books, LARGE_SEARCH_THRESHOLD, true);
        if (!compact?.persisted) throw new Error('האינדקס הקומפקטי לא נשמר עבור רשימת הספרים הנוכחית');
        showNotice(`אינדקס החיפוש הקומפקטי נבנה ונשמר עבור ${books.length.toLocaleString('he-IL')} ספרים.`);
        return;
      }
      // Force a fresh index even if a previous in-memory index exists.
      searchIndexPersistenceGeneration += 1;
      searchIndexCache = { books: null, index: null, promise: null };
      searchIndexRestorePromise = Promise.resolve(null);
      await ensureSearchIndex(books, { forceRebuild: true });
      // A manual rebuild is not complete until its new snapshot has actually
      // been committed to IndexedDB. Previously buildSearchIndex launched this
      // write in the background and the UI announced success immediately;
      // an immediate search/reopen could therefore validate the old record.
      await searchIndexPersistPromise;
      if (!searchIndexCache.index || searchIndexCache.index.bookCount !== books.length || persistedSearchIndexRecord?.bookCount !== books.length) {
        throw new Error('האינדקס החדש לא נשמר עבור רשימת הספרים הנוכחית');
      }
      showNotice(`אינדקס החיפוש נבנה ונשמר עבור ${books.length.toLocaleString('he-IL')} ספרים.`);
    } catch (error) {
      console.error('[book-catalog] manual search index rebuild failed', error);
      showNotice(`בניית אינדקס החיפוש נכשלה: ${clean(error?.message || error)}`, true);
    } finally {
      manualIndexBuildRunning = false;
      catalogRefreshInProgress = false;
      scheduleCatalogRestoreState();
      if (button) { button.disabled = false; button.textContent = '↻'; }
      const currentBooks = combinedBooks();
      warmedAllIndexCatalogueSources.delete(currentBooks);
      warmedSearchCatalogueSources.delete(currentBooks);
      scheduleShortSearchWarmup();
    }
  }

  let manualFieldIndexBuildRunning = false;
  async function deletePersistedFieldSearchIndexes() {
    let db;
    try {
      db = await openCatalogCache();
      await new Promise((resolve, reject) => {
        const tx = db.transaction('catalogs', 'readwrite');
        const store = tx.objectStore('catalogs');
        for (const field of FIELD_INDEX_FIELDS) { store.delete(`searchFieldIndex:${field}`); store.delete(`indexRelease:searchFieldIndex:${field}`); }
        tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); tx.onabort = () => reject(tx.error);
      });
    } finally { try { db?.close(); } catch (_) {} }
    fieldSearchIndexCaches.clear();
    clearIndexSize('fieldSearch');
  }

  async function rebuildFieldSearchIndexesManually(button = null, options = {}) {
    if (manualFieldIndexBuildRunning || (catalogRefreshInProgress && !options.allowDuringRefresh)) return;
    const books = combinedBooks();
    if (!books.length) { showNotice('אין ספרים זמינים לבניית אינדקס חיפוש העמודות.', true); return; }
    const ownsRefreshLock = !options.allowDuringRefresh;
    if (ownsRefreshLock) {
      catalogRefreshInProgress = true;
      await flushCatalogRestoreState();
      while (allIndexesWarmupRunning || shortSearchWarmupRunning) await delay(80);
    }
    manualFieldIndexBuildRunning = true;
    const originalText = button?.textContent || '↻';
    const status = el.refreshIndexList?.querySelector('[data-index-size="fieldSearch"]');
    if (button) { button.disabled = true; button.textContent = '…'; }
    if (status) { status.textContent = `ברענון… 0/${FIELD_INDEX_FIELDS.length}`; status.dataset.building = 'true'; }
    let completed = 0;
    diagLog('field_index_manual_refresh_start', { catalogueBooks: books.length, fields: FIELD_INDEX_FIELDS.slice(), validation: 'snapshot-schema-normalization', pluginReleaseVersion: PLUGIN_RELEASE_VERSION });
    try {
      if (books.length >= LARGE_SEARCH_THRESHOLD && state.refreshSettings.indexes?.search !== false) {
        const compact = await ensureLargeSearchMasks(books, LARGE_SEARCH_THRESHOLD, true);
        if (!compact?.persisted) throw new Error('אינדקס העמודות הקומפקטי לא נשמר');
        completed = FIELD_INDEX_FIELDS.length;
        if (status) status.textContent = 'הושלם — כל העמודות באינדקס הקומפקטי';
        showNotice(`אינדקס העמודות נשמר עבור ${books.length.toLocaleString('he-IL')} ספרים.`);
        return;
      }
      // Keep the last-good on-disk field indexes until each replacement is committed.
      // Clearing every persisted index up front makes a single failed write destructive.
      fieldSearchIndexCaches.clear();
      const generation = searchRunGeneration;
      for (const field of FIELD_INDEX_FIELDS) {
        if (status) status.textContent = `ברענון… ${completed}/${FIELD_INDEX_FIELDS.length} — ${field}`;
        diagLog('field_index_manual_refresh_field_start', { field, completed, total: FIELD_INDEX_FIELDS.length });
        if (books.length !== combinedBooks().length) throw new Error('הקטלוג השתנה במהלך בניית אינדקס העמודות');
        const owner = { ...indexSnapshotMetadata(books), books, bookCount: books.length, pluginReleaseVersion: PLUGIN_RELEASE_VERSION, index: null, promise: null };
        fieldSearchIndexCaches.set(field, owner);
        owner.promise = buildFieldSearchIndex(field, books, generation, { pauseForOrdinarySearch: true, skipIdlePersist: true, allowDuringRefresh: Boolean(options.allowDuringRefresh || ownsRefreshLock) });
        const index = await owner.promise;
        owner.promise = null;
        if (!index) { fieldSearchIndexCaches.delete(field); throw new Error('בניית אינדקס העמודות הופסקה עקב שינוי בקטלוג'); }
        owner.index = index; owner.bookCount = index.bookCount;
        const persisted = await persistFieldSearchIndex(index, { manual: true });
        if (!persisted) {
          const reason = !hostCatalogSnapshotCommitted() ? 'קטלוג הספרים טרם נשמר במלואו' :
            !recordMatchesCatalogSnapshot(index) ? 'נתוני הקטלוג השתנו במהלך השמירה' :
            fieldSearchIndexCaches.get(field)?.index !== index ? 'אינדקס העמודה הוחלף במהלך השמירה' :
            'שמירת הנתונים נקטעה או נכשלה; יש לבדוק את יומן האבחון ואת שטח האחסון';
          throw new Error(`שמירת אינדקס העמודה ${field} נכשלה: ${reason}`);
        }
        completed += 1;
        if (status) status.textContent = `ברענון… ${completed}/${FIELD_INDEX_FIELDS.length}`;
        diagLog('field_index_manual_refresh_field_complete', { field, completed, total: FIELD_INDEX_FIELDS.length, grams: index.postings.size });
        if (button) button.title = `נבנו ${completed}/${FIELD_INDEX_FIELDS.length} עמודות`;
      }
      diagLog('field_index_manual_refresh_complete', { catalogueBooks: books.length, completed, total: FIELD_INDEX_FIELDS.length });
      if (status) status.textContent = 'הושלם — מעדכן גודל…';
      showNotice(`אינדקס חיפוש העמודות נבנה ונשמר עבור ${books.length.toLocaleString('he-IL')} ספרים (${completed} עמודות).`);
      clearIndexSize('fieldSearch');
      await refreshIndexSizes();
    } catch (error) {
      diagLog('field_index_manual_refresh_failed', { completed, total: FIELD_INDEX_FIELDS.length, message: String(error?.message || error), preservedPreviousIndexes: true });
      if (status) status.textContent = `הרענון נכשל (${completed}/${FIELD_INDEX_FIELDS.length})`;
      console.warn('[book-catalog] field search indexes rebuild failed', error);
      showNotice(`בניית אינדקס חיפוש העמודות נכשלה: ${clean(error?.message || error)}`, true);
    } finally {
      manualFieldIndexBuildRunning = false;
      if (button) { button.disabled = false; button.textContent = originalText; button.title = ''; }
      if (status) { delete status.dataset.building; if (status.textContent.startsWith('ברענון…')) status.textContent = 'הרענון הופסק'; }
      if (ownsRefreshLock) {
        catalogRefreshInProgress = false;
        scheduleCatalogRestoreState();
        const currentBooks = combinedBooks();
        warmedAllIndexCatalogueSources.delete(currentBooks);
        warmedSearchCatalogueSources.delete(currentBooks);
        scheduleShortSearchWarmup();
      }
    }
  }

  async function deletePersistedDerivedIndex(key) {
    let db; try { db = await openCatalogCache(); await new Promise((resolve, reject) => { const tx = db.transaction('catalogs', 'readwrite'); const store = tx.objectStore('catalogs'); store.delete(`${key}Index`); store.delete(`indexRelease:${key}Index`); if (key === 'search') { store.delete('searchIndexShort'); store.delete('indexRelease:searchIndexShort'); store.delete(LARGE_SEARCH_RECORD_KEY); clearIndexSize('search-compact'); clearIndexSize('fieldSearch-compact'); clearLargeSearchMasks(); largeSearchAttempted = new WeakSet(); } tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); }); clearIndexSize(key); }
    finally { try { db?.close(); } catch (_) {} }
  }

  async function saveRefreshSettings() {
    const previousShowEditions = state.refreshSettings.showEditions !== false;
    const sources = {};
    el.refreshSourceList.querySelectorAll('input[type="checkbox"]').forEach(box => { sources[box.value] = box.checked; });
    const indexes = {}; el.refreshIndexList.querySelectorAll('input[type="checkbox"]').forEach(box => { indexes[box.value] = box.checked; });
    state.refreshSettings = normalizeRefreshSettings({ auto: el.autoRefreshEnabled.checked, searchImmediate: state.refreshSettings.searchImmediate !== false, showEditions: state.refreshSettings.showEditions !== false, indexesEnabled: el.indexesEnabled.checked, indexes, sources });
    applySearchMode();
    if (previousShowEditions !== (state.refreshSettings.showEditions !== false)) { unfilteredViewCache = { source: null, key: '', books: null }; resetAndRender(); }
    try {
      await persistRefreshSettings();
      if (!state.refreshSettings.indexesEnabled) { for (const key of ['search','topics','authors']) await deletePersistedDerivedIndex(key); await deletePersistedFieldSearchIndexes(); searchIndexPersistenceGeneration += 1; searchIndexCache = { books: null, index: null, promise: null }; }
      else { for (const key of ['search','topics','authors']) if (state.refreshSettings.indexes[key] === false) await deletePersistedDerivedIndex(key); if (state.refreshSettings.indexes.fieldSearch === false) await deletePersistedFieldSearchIndexes(); }
      scheduleIndexReleaseMaintenance('settings-saved', true);
      closeSettingsDialog();
      showNotice('הגדרות הרענון נשמרו.');
    } catch (error) {
      console.error('[book-catalog] refresh settings save failed', error);
      showNotice('שמירת הגדרות הרענון נכשלה.', true);
    }
  }
  async function refreshSingleSource(key, label) {
    if (key === 'searchIndex') { await rebuildSearchIndexManually(); return; }
    if (catalogQueueRunning) { showNotice('כבר מתבצע רענון. נסה שוב לאחר סיום השלב הנוכחי.'); return; }
    if (key === 'otzaria') {
      supersedeStartupScan();
      try {
        const previous = state.hostBooks;
        const refreshOptions = { refresh: true };
        const loaded = await loadHostBooks(refreshOptions);
        const refreshResult = refreshOptions.refreshResult || {};
        if (!loaded) throw new Error('טעינת ספריית אוצריא נכשלה');
        // Publish the complete cache without loading unrelated providers
        // from the single-source settings button.
        if (!isCompleteCatalogCacheCurrent(state.hostBooks) && !await persistCompleteCatalogCache(state.hostBooks))
          throw new Error('שמירת הקטלוג לא הושלמה. העותק הקודם נשמר.');
        const { count, added } = nativeRefreshCounts(previous, state.hostBooks);
        showNotice(`אוצריא רועננה: ${count.toLocaleString('he-IL')} ספרים${added ? ` · ${added.toLocaleString('he-IL')} חדשים` : ''}${Number(refreshResult.updatedBooks) ? ` · ${Number(refreshResult.updatedBooks).toLocaleString('he-IL')} קבצים עודכנו` : ''}.`);
      } catch (error) { showNotice(`הרענון של ${label} נכשל: ${clean(error?.message || error)}`, true); }
      return;
    }
    const snapshot = JSON.parse(JSON.stringify(state.refreshSettings.sources));
    try {
      state.refreshSettings.sources = { otzaria: false, otzar: false, responsa: false, hebrewbooks: false, printing: false, [key]: true };
      await startCatalogBackgroundQueue();
      const failed = [...catalogSourceStatus.values()].filter(item => item.state === 'error');
      if (failed.length) showNotice(`הרענון הסתיים עם שגיאה: ${failed.map(item => `${item.label}: ${item.error}`).join(' · ')}`, true);
      else showNotice(`הרענון של ${label} הסתיים.`);
    } catch (error) {
      showNotice(`הרענון של ${label} נכשל: ${clean(error?.message || error)}`, true);
    } finally {
      state.refreshSettings.sources = snapshot;
    }
  }

  function openExportDialog() {
    rebuildExportRepositoryList();
    if (typeof el.exportDialog.showModal === 'function') el.exportDialog.showModal();
    else el.exportDialog.setAttribute('open', '');
  }

  function closeExportDialog() {
    if (typeof el.exportDialog.close === 'function') el.exportDialog.close();
    else el.exportDialog.removeAttribute('open');
  }

  function openRepositoryDialog() { showSettingsView('repository'); }
  function closeRepositoryDialog() { showSettingsView('main'); }
  function openColumnDialog() { showSettingsView('column'); }
  function closeColumnDialog() { showSettingsView('main'); }

  function rebuildVisibleColumnList() {
    const books = combinedBooks().filter(book => repositoryIsVisible(book));
    const fragment = document.createDocumentFragment();
    orderedColumnDefinitions().forEach(column => {
      const hasData = columnHasData(column.key, books);
      const label = node('label', `export-option${hasData ? '' : ' unavailable-option'}`);
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox'; checkbox.checked = !state.hiddenColumns.has(column.key); checkbox.value = column.key; checkbox.disabled = !hasData;
      checkbox.addEventListener('change', updateColumnSelectAllState);
      label.append(checkbox, node('span', '', hasData ? column.label : `${column.label} — אין נתונים`));
      fragment.append(label);
    });
    el.visibleColumnList.replaceChildren(fragment);
    updateColumnSelectAllState();
  }

  function visibleColumnCheckboxes() { return [...el.visibleColumnList.querySelectorAll('input[type="checkbox"]:not(:disabled)')]; }

  function updateColumnSelectAllState() {
    const boxes = visibleColumnCheckboxes();
    const checked = boxes.filter(box => box.checked).length;
    el.selectAllVisibleColumns.checked = boxes.length > 0 && checked === boxes.length;
    el.selectAllVisibleColumns.indeterminate = checked > 0 && checked < boxes.length;
  }

  async function saveColumnVisibility() {
    const previous = state.hiddenColumns;
    state.hiddenColumns = new Set(visibleColumnCheckboxes().filter(box => !box.checked).map(box => box.value));
    try {
      await persistColumnVisibility();
      closeColumnDialog();
      refreshCatalogColumns();
      showNotice('בחירת העמודות המוצגות נשמרה.');
    } catch (error) {
      state.hiddenColumns = previous;
      console.error('[book-catalog] column visibility save failed', error);
      showNotice('שמירת בחירת העמודות נכשלה.', true);
    }
  }

  function orderedRepositoryEntries() {
    const counts = repositoryCounts();
    const names = [...counts.keys()];
    const rank = new Map(state.repositoryOrder.map((name, index) => [name, index]));
    return names.sort((a, b) => {
      const ar = rank.get(a);
      const br = rank.get(b);
      if (ar !== undefined || br !== undefined) {
        if (ar === undefined) return 1;
        if (br === undefined) return -1;
        if (ar !== br) return ar - br;
      }
      return catalogCompare(a, b);
    }).map(repository => [repository, counts.get(repository)]);
  }

  function rebuildVisibleRepositoryList() {
    const fragment = document.createDocumentFragment();
    orderedRepositoryEntries().forEach(([repository, count]) => {
      const label = node('label', 'export-option repository-order-item');
      label.draggable = true;
      label.dataset.repository = repository;
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox'; checkbox.checked = !state.hiddenRepositories.has(repository); checkbox.value = repository;
      checkbox.addEventListener('change', updateVisibleSelectAllState);
      const grip = node('span', 'repository-drag-handle', '⋮⋮');
      grip.title = 'גרור לשינוי סדר המאגרים';
      label.append(checkbox, grip, node('span', '', `${repository} (${count.toLocaleString('he-IL')})`));
      label.addEventListener('dragstart', event => {
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('text/plain', repository);
        label.classList.add('dragging');
      });
      label.addEventListener('dragend', () => label.classList.remove('dragging'));
      label.addEventListener('dragover', event => { event.preventDefault(); label.classList.add('drop-target'); });
      label.addEventListener('dragleave', () => label.classList.remove('drop-target'));
      label.addEventListener('drop', event => {
        event.preventDefault(); label.classList.remove('drop-target');
        const dragged = clean(event.dataTransfer.getData('text/plain'));
        if (!dragged || dragged === repository) return;
        const order = orderedRepositoryEntries().map(([name]) => name);
        const from = order.indexOf(dragged);
        const to = order.indexOf(repository);
        if (from < 0 || to < 0) return;
        order.splice(from, 1);
        order.splice(to, 0, dragged);
        state.repositoryOrder = order;
        rebuildVisibleRepositoryList();
      });
      fragment.append(label);
    });
    el.visibleRepositoryList.replaceChildren(fragment);
    updateVisibleSelectAllState();
  }

  function visibleRepositoryCheckboxes() { return [...el.visibleRepositoryList.querySelectorAll('input[type="checkbox"]')]; }

  function updateVisibleSelectAllState() {
    const boxes = visibleRepositoryCheckboxes();
    const checked = boxes.filter(box => box.checked).length;
    el.selectAllVisibleRepositories.checked = boxes.length > 0 && checked === boxes.length;
    el.selectAllVisibleRepositories.indeterminate = checked > 0 && checked < boxes.length;
  }

  async function saveRepositoryVisibility() {
    const previous = state.hiddenRepositories;
    state.hiddenRepositories = new Set(visibleRepositoryCheckboxes().filter(box => !box.checked).map(box => box.value));
    try {
      await persistRepositoryVisibility();
      await persistRepositoryOrder();
      closeRepositoryDialog();
      render();
      showNotice('בחירת המאגרים המוצגים נשמרה.');
    } catch (error) {
      state.hiddenRepositories = previous;
      console.error('[book-catalog] repository visibility save failed', error);
      showNotice('שמירת בחירת המאגרים נכשלה.', true);
    }
  }

  function rebuildExportRepositoryList() {
    const counts = repositoryCounts();
    const fragment = document.createDocumentFragment();
    [...counts.entries()].sort((a, b) => catalogCompare(a[0], b[0])).forEach(([repository, count]) => {
      const label = node('label', 'export-option');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox'; checkbox.checked = true; checkbox.value = repository;
      checkbox.addEventListener('change', updateSelectAllState);
      label.append(checkbox, node('span', '', `${repository} (${count.toLocaleString('he-IL')})`));
      fragment.append(label);
    });
    el.exportRepositoryList.replaceChildren(fragment);
    el.selectAllRepositories.checked = true;
    el.selectAllRepositories.indeterminate = false;
  }

  function repositoryCounts() {
    const counts = new Map();
    combinedBooks().forEach(book => {
      const key = repositoryKey(book);
      counts.set(key, (counts.get(key) || 0) + 1);
    });
    return counts;
  }

  function exportCheckboxes() { return [...el.exportRepositoryList.querySelectorAll('input[type="checkbox"]')]; }

  function updateSelectAllState() {
    const boxes = exportCheckboxes();
    const checked = boxes.filter(box => box.checked).length;
    el.selectAllRepositories.checked = boxes.length > 0 && checked === boxes.length;
    el.selectAllRepositories.indeterminate = checked > 0 && checked < boxes.length;
  }

  async function exportSelectedRepositories() {
    if (activeExcelOperation) { showNotice('פעולת Excel כבר מתבצעת.'); return; }
    const repositories = new Set(exportCheckboxes().filter(box => box.checked).map(box => box.value));
    if (!repositories.size) { showNotice('יש לבחור לפחות מאגר אחד לייצוא.', true); return; }
    const books = combinedBooks().filter(book => repositories.has(repositoryKey(book)));
    await exportExcel(books, 'קטלוג הספרים.xlsx');
  }

  // One owner for import/export, including library loading and the save dialog.
  // No workbook or worker survives a completed, failed or cancelled operation.
  let activeExcelOperation = null;
  let excelOperationSequence = 0;
  const EXCEL_WORKER_TIMEOUT_MS = 180000;

  function excelAbortError() {
    const error = new Error('פעולת Excel בוטלה');
    error.name = 'AbortError';
    return error;
  }

  function checkExcelAbort(signal) {
    if (signal?.aborted) throw excelAbortError();
  }

  function beginExcelOperation(kind) {
    if (activeExcelOperation) {
      showNotice('פעולת Excel כבר מתבצעת. אפשר להמתין לסיומה או לבטל אותה.');
      return null;
    }
    const operation = { id: ++excelOperationSequence, kind, controller: new AbortController(), session: null, buttons: [], cancellable: true };
    activeExcelOperation = operation;
    setCatalogExportRunning(true);
    if (typeof scheduleCatalogRestoreState === 'function') scheduleCatalogRestoreState();
    for (const id of ['importExcel', 'exportExcel', 'exportSearchExcel', 'exportSelected']) {
      const button = document.getElementById(id);
      if (button) { operation.buttons.push([button, button.disabled]); button.disabled = true; }
    }
    const cancel = document.getElementById('cancelExcel');
    if (cancel) {
      cancel.classList.remove('hidden');
      cancel.disabled = false;
      cancel.textContent = kind === 'import' ? 'ביטול ייבוא' : 'ביטול ייצוא';
      cancel.onclick = () => { if (operation.cancellable) operation.controller.abort(); };
    }
    return operation;
  }

  function manualWriteBlockedByExcel() {
    if (activeExcelOperation?.kind !== 'import' || activeExcelOperation.cancellable) return false;
    showNotice('מסתיימת שמירת הייבוא. אפשר לשמור או למחוק ספרים לאחר סיומה.');
    return true;
  }

  function setExcelCommitting(operation) {
    checkExcelAbort(operation.controller.signal);
    operation.cancellable = false;
    const cancel = document.getElementById('cancelExcel');
    if (cancel) cancel.disabled = true;
  }

  function finishExcelOperation(operation) {
    operation.session?.dispose();
    operation.session = null;
    operation.controller.abort();
    try { operation.workLease?.release(); } catch (error) { console.warn('[book-catalog] Excel lease release failed', error); }
    operation.workLease = null;
    if (activeExcelOperation !== operation) return;
    activeExcelOperation = null;
    for (const [button, disabled] of operation.buttons) button.disabled = disabled;
    operation.buttons.length = 0;
    const cancel = document.getElementById('cancelExcel');
    if (cancel) { cancel.onclick = null; cancel.classList.add('hidden'); cancel.disabled = false; }
    setCatalogExportRunning(false);
    if (typeof scheduleCatalogRestoreState === 'function') scheduleCatalogRestoreState();
  }

  function abortExcelOperation() {
    activeExcelOperation?.controller.abort();
    activeExcelOperation?.session?.dispose(excelAbortError());
  }

  window.addEventListener('pagehide', abortExcelOperation);

  function loadExcelResource(path, exportName, signal) {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(excelAbortError()); return; }
      const script = document.createElement('script');
      let settled = false;
      let timer = null;
      const finish = (error, factory) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        script.onload = null;
        script.onerror = null;
        script.remove();
        delete window[exportName];
        if (error) reject(error); else resolve(factory);
      };
      const onAbort = () => finish(excelAbortError());
      script.async = true;
      script.src = new URL(path, document.baseURI).href;
      script.onload = () => {
        const factory = window[exportName];
        finish(typeof factory === 'function' ? null : new Error(`רכיב Excel לא תקין: ${path}`), factory);
      };
      script.onerror = () => finish(new Error(`לא ניתן לטעון את רכיב Excel: ${path}`));
      signal.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => finish(new Error(`טעינת רכיב Excel נמשכה זמן רב מדי: ${path}`)), 30000);
      try { document.head.appendChild(script); } catch (error) { finish(error); }
    });
  }

  function waitForExcelRestoreState(signal) {
    checkExcelAbort(signal);
    if (typeof flushCatalogRestoreState !== 'function') return Promise.resolve();
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        if (error) reject(error); else resolve(value);
      };
      const onAbort = () => finish(excelAbortError());
      signal.addEventListener('abort', onAbort, { once: true });
      // A rejected setRestoreState disables host eviction even when its prior
      // snapshot remains saved. false also covers older hosts/standalone, so it
      // need not block Excel. The SDK request itself cannot be cancelled, but
      // our owner must settle promptly and consume any eventual late rejection.
      try { Promise.resolve(flushCatalogRestoreState()).then(value => finish(null, value), error => finish(error)); }
      catch (error) { finish(error); }
    });
  }

  function excelNormalizationSource() {
    // Reuse the exact editor/import normalization functions; do not maintain a
    // second set of aliases, type rules or provider-link rules in the worker.
    return [clean, normalizeText, normalizePath, normalizeImportedType, safeHttpUrl,
      hebrewBooksOpenLinkForRecord, makeId, normalizeManualBook, excelFieldName, excelRowToBook]
      .map(fn => fn.toString()).join('\n') + '\nlet excelHeaderAliases = null;\n';
  }

  async function createExcelWorkerSession(operation) {
    const signal = operation.controller.signal;
    checkExcelAbort(signal);
    if (typeof Worker !== 'function') throw new Error('הדפדפן אינו תומך בעיבוד Excel ברקע');
    await waitForExcelRestoreState(signal);
    checkExcelAbort(signal);
    if (typeof acquireCatalogHeavyOperation === 'function') {
      operation.workLease = await acquireCatalogHeavyOperation(`excel:${operation.id}`, { signal, priority: 0 });
      checkExcelAbort(signal);
    }
    let factories;
    try {
      const loading = Promise.all([
        operation.kind === 'import'
          ? loadExcelResource('xlsx.full.min.js', 'BookCatalogSheetJS', signal)
          : loadExcelResource('excel-stream-writer.js', 'BookCatalogXlsxStreamWriter', signal),
        loadExcelResource('excel-worker.js', 'BookCatalogExcelWorkerMain', signal)
      ]);
      factories = await (operation.workLease?.wait ? operation.workLease.wait(loading) : loading);
    } catch (error) {
      operation.controller.abort(); // Cancel the other resource if one failed.
      throw error;
    }
    checkExcelAbort(signal);
    const url = URL.createObjectURL(new Blob([
      operation.kind === 'import'
        ? 'const XLSX = (' + factories[0].toString() + ')();\n' + excelNormalizationSource()
        : 'const createXlsxStreamWriter = ' + factories[0].toString() + ';\n',
      '\n(', factories[1].toString(), ')();\n'
    ], { type: 'application/javascript' }));
    factories = null;
    let worker;
    try { worker = new Worker(url); }
    catch (error) { URL.revokeObjectURL(url); throw error; }
    let pending = null;
    let nextRequestId = 0;
    let closed = false;
    let failure = null;
    const dispose = error => {
      if (closed) return;
      closed = true;
      failure = error || excelAbortError();
      signal.removeEventListener('abort', onAbort);
      worker.onmessage = null;
      worker.onerror = null;
      worker.onmessageerror = null;
      try { worker.terminate(); } catch (_) { /* still settle and revoke */ }
      URL.revokeObjectURL(url);
      if (pending) {
        const request = pending;
        pending = null;
        clearTimeout(request.timer);
        request.reject(failure);
      }
    };
    const onAbort = () => dispose(excelAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    worker.onerror = event => dispose(new Error(event?.message || 'שגיאת Worker ב-Excel'));
    worker.onmessageerror = () => dispose(new Error('העברת הנתונים של Excel נכשלה'));
    worker.onmessage = event => {
      const data = event.data || {};
      if (!pending || data.operationId !== operation.id || data.requestId !== pending.id) return;
      if (data.type === 'error') { dispose(new Error(data.message || 'שגיאת Worker ב-Excel')); return; }
      if (data.profile) {
        try {
          operation.memoryProfile = data.profile;
          operation.workLease?.accountMemory?.((data.profile.peakTrackedBufferBytes || 0) + (data.profile.stagedTextCodeUnits || 0) * 2, data.profile);
          if (data.type === 'done' || data.done) diagLog('excel_worker_profile', { operation: operation.kind, ...data.profile });
        } catch (error) { dispose(error); return; }
      }
      const request = pending;
      pending = null;
      clearTimeout(request.timer);
      request.resolve(data);
    };
    const requestRaw = (type, data = {}, transfer = []) => new Promise((resolve, reject) => {
      if (closed) { reject(failure); return; }
      if (signal.aborted) { dispose(excelAbortError()); reject(failure); return; }
      if (pending) { reject(new Error('Excel worker queue is full')); return; }
      const id = ++nextRequestId;
      pending = { id, resolve, reject, timer: setTimeout(() => dispose(new Error('עיבוד Excel נמשך זמן רב מדי. אפשר לנסות שוב.')), EXCEL_WORKER_TIMEOUT_MS) };
      try { worker.postMessage({ operationId: operation.id, requestId: id, type, ...data }, transfer); }
      catch (error) { dispose(error); }
    });
    const request = (...args) => {
      const result = requestRaw(...args);
      return operation.workLease?.wait ? operation.workLease.wait(result) : result;
    };
    const session = { request, dispose };
    operation.session = session;
    return session;
  }

  async function exportExcel(books, filename, search = null) {
    if (!books.length) { showNotice('אין ספרים לייצוא בבחירה זו.', true); return; }
    const operation = beginExcelOperation('export');
    if (!operation) return;
    closeExportDialog();
    try {
      const total = books.length;
      showNotice(`מכין קובץ Excel אחד: ${total.toLocaleString('he-IL')} ספרים… הייצוא עובד ברקע ואפשר להמשיך לגלול ולחפש.`);
      const blob = await buildExportWorkbookBlob(books, 'קטלוג ספרים', operation, search);
      books = null;
      setExcelCommitting(operation);
      showNotice(`קובץ Excel מוכן (${Math.round(blob.size / 1024 / 1024)}MB); שומר קובץ אחד…`);
      await saveExportBlob(blob, filename, operation.controller.signal);
    } catch (error) {
      if (error?.name === 'AbortError') showNotice('ייצוא Excel בוטל.');
      else {
        console.error('[book-catalog] export failed', error);
        showNotice(`ייצוא הקובץ נכשל: ${clean(error?.message) || 'שגיאה לא ידועה'}.`, true);
      }
    } finally {
      books = null;
      finishExcelOperation(operation);
    }
  }

  async function buildExportWorkbookBlob(books, sheetName, operation, search = null) {
    const headers = exportHeaders();
    const session = await createExcelWorkerSession(operation);
    const signal = operation.controller.signal;
    const total = books.length;
    try {
      await session.request('start', { headers, sheetName, linkColumn: headers.indexOf('קישור לפתיחה'),
        maxOutputBytes: typeof standaloneMode !== 'undefined' && !standaloneMode && window.Otzaria ? 100 * 1024 * 1024 : 512 * 1024 * 1024 });
      let member = 0;
      for (let start = 0; start < total;) {
        checkExcelAbort(signal);
        // Bound preparation as well as the worker queue: at most 1,000 rows and
        // roughly 8ms of main-thread formatting before yielding for interaction.
        const rows = [];
        let chunkBytes = 0;
        const started = performance.now();
        let end = start;
        while (end < total && rows.length < 1000) {
          const visible = books[end];
          // Search groups keep nonmatching editions available for browsing.
          // Stream only matching physical editions, even across worker chunks.
          const group = search && visible._editionGroup?.length ? visible._editionGroup : null;
          const book = group ? group[member++] : visible;
          if (!group || member === group.length) { end++; member = 0; }
          if (group && !matchesAdvancedQuery(book, search)) {
            if ((member & 127) === 0 && performance.now() - started >= 8) break;
            continue;
          }
          const row = bookToExportArray(book);
          rows.push(row);
          for (const value of row) chunkBytes += typeof value === 'string' ? value.length * 2 : 8;
          if (chunkBytes >= 1024 * 1024 || (rows.length % 32 === 0 && performance.now() - started >= 8)) break;
        }
        if (rows.length) await session.request('rows', { rows }); // ACK before allocating the next chunk.
        if (end === total || Math.floor(end / 10000) !== Math.floor(start / 10000)) {
          showNotice(`מייצא Excel ברקע… ${end.toLocaleString('he-IL')}/${total.toLocaleString('he-IL')} ספרים`);
        }
        start = end;
        if (operation.workLease?.checkpoint) await operation.workLease.checkpoint(); else await delay(0);
      }
      const result = await session.request('finish');
      return result.blob instanceof Blob ? result.blob : new Blob([result.buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
    } finally {
      session.dispose();
      operation.session = null;
    }
  }

  function repositoryKey(book) { return clean(physicalRepositoryLabel(book)) || 'ללא מאגר'; }

  const manualRepositoryNames = new Map(), libraryRepositoryNames = new Map();
  function hasPlainRepository(book) {
    return !book._database && !book.database && !book.attachedDatabase && !book.sourceDatabase &&
      !book.repositoryMetadata && !book.databaseName && !book.database_name && !book.databaseFile &&
      !book.database_file && !book.libraryName && !book.library_name && !clean(book.bookUid).startsWith('db:');
  }
  function physicalRepositoryLabel(book) {
    // Only these plain sources have a label determined by the raw name
    // alone. Preserve the actual empty label for text searches. Never
    // retain records, paths to books, or provider-specific metadata here.
    const source = book?.source, name = book?.repository;
    const names = source === 'manual' ? manualRepositoryNames :
      source === 'library' || source === 'o' ? libraryRepositoryNames : null;
    if (!names || typeof name !== 'string' || name.length > 256 || !hasPlainRepository(book)) return repositoryLabel(book);
    const known = names.get(name);
    if (known !== undefined) return known;
    const label = repositoryLabel(book);
    if (names.size < 128) names.set(name, label);
    return label;
  }
  function ensureHiddenRepositoriesSet(value = state.hiddenRepositories) {
    if (value instanceof Set) return value;
    let normalized;
    if (Array.isArray(value)) normalized = value;
    else if (value && typeof value[Symbol.iterator] === 'function') normalized = [...value];
    else if (value && typeof value === 'object') normalized = Object.keys(value).filter(key => value[key]);
    else normalized = [];
    const result = new Set(normalized.map(clean).filter(Boolean));
    if (value === state.hiddenRepositories) state.hiddenRepositories = result;
    return result;
  }
  function repositoryIsVisible(book, hiddenRepositories = state.hiddenRepositories) {
    const hidden = ensureHiddenRepositoriesSet(hiddenRepositories);
    return !hidden.size || !hidden.has(repositoryKey(book));
  }
  function safeFilename(value) { return clean(value).replace(/[^a-zA-Z0-9\u0590-\u05ff_-]+/g, '_').replace(/^_+|_+$/g, '') || 'catalog'; }

  function exportHeaders() {
    return ['מאגר', 'הודפס בהוצאת', 'שם הספר', 'סוג הקובץ', 'שם המחבר', 'נושא', 'מקום הדפסה', 'שנת הדפסה', 'שמות נוספים', 'מחברים נוספים', 'נושאים נוספים', 'נתיב הספרייה', 'הערות', 'מספר סידורי במאגר', 'קישור לפתיחה'];
  }

  function bookToExportArray(book) {
    const [subject, ...additionalSubjects] = splitTopics(book.topics);
    return [
      repositoryLabel(book),
      book.publisher || '',
      bookDisplayTitle(book),
      displayFileType(book.type) === '—' ? '' : displayFileType(book.type),
      book.author || '',
      subject || '',
      book.printingPlace || '',
      book.printingYear || '',
      book.extraTitles || '',
      book.additionalAuthors || '',
      additionalSubjects.join(', '),
      book.path || '',
      book.note || '',
      book.serialNumber ?? '',
      openingLink(book)
    ];
  }


  async function saveExportBlob(blob, filename, signal) {
    checkExcelAbort(signal);
    if (standaloneMode || !window.Otzaria) {
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.hidden = true;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showNotice(`הקובץ „${filename}” הורד בהצלחה.`);
      return;
    }
    const MAX_BINARY_WRITE_BYTES = 100 * 1024 * 1024;
    if (blob.size > MAX_BINARY_WRITE_BYTES) {
      throw new Error('קובץ Excel מלא גדול מ־100MB. מגבלת שמירת הקבצים של Otzaria 0.9.98 היא 100MB; התוסף לא יפצל את הקובץ.');
    }
    const ticket = unwrap(await sdkCall('fs.beginBinaryWrite', { purpose: 'user-file', expectedSize: blob.size }));
    let committed = false;
    try {
      checkExcelAbort(signal);
      const upload = await fetch(ticket.uploadUrl, { method: 'PUT', headers: { 'Content-Type': blob.type }, body: blob, signal });
      if (!upload.ok) throw new Error(`העברת הקובץ נכשלה (${upload.status})`);
      checkExcelAbort(signal);
      const result = unwrap(await sdkCall('fs.commitUserFileWrite', { writeToken: ticket.writeToken, suggestedName: filename.replace(/\.xlsx$/i, ''), extension: 'xlsx', title: 'שמירת קטלוג הספרים' }));
      committed = true;
      if (result?.cancelled) { hideNotice(); return; }
      showNotice(`הקובץ „${result?.name || filename}” נשמר בהצלחה.`);
    } finally {
      if (!committed && ticket?.writeToken) {
        try { await sdkCall('fs.abortBinaryWrite', { writeToken: ticket.writeToken }); } catch (_) { /* best effort cleanup */ }
      }
    }
  }

  function persistentBookIdentity(book) {
    if (book?._overlayUid) return hostIdentityKey(book);
    if (book?.uid) return `manual:${clean(book.uid)}`;
    return hostIdentityKey(book);
  }

  function unfilteredViewBaseKey(sortKey = state.sortKey, direction = state.sortDirection) {
    // The base ordered view is independent of the selected type filter. Keeping
    // it reusable lets short searches apply type changes without sorting or
    // rebuilding the full catalogue again.
    return `${sortKey}|${direction}|${[...state.hiddenRepositories].sort().join('\\u0001')}|${state.repositoryOrder.join('\\u0001')}|${state.refreshSettings.showEditions !== false ? 'grouped' : 'flat'}`;
  }

  function unfilteredViewKey(sortKey = state.sortKey, direction = state.sortDirection) {
    return `${getSelectedBookTypes().join('\\u001e')}|${unfilteredViewBaseKey(sortKey, direction)}`;
  }

  async function unfilteredViewSignature(books, viewKey) {
    // Commit-time revisions include physical order. This signature is O(1) in
    // catalogue size and never inspects, normalizes or hashes a book at startup.
    const snapshot = viewKey === '__host_catalogue__'
      ? hostCatalogSnapshotMetadata(books) : indexSnapshotMetadata(books).snapshot;
    return JSON.stringify([INDEX_SCHEMA_VERSION, SEARCH_NORMALIZATION_VERSION, snapshot, String(viewKey)]);
  }

  function isViewPositionList(value) {
    return Array.isArray(value) || value instanceof Uint32Array;
  }

  function unfilteredViewStorageKey(viewKey) {
    // Display modes share the same sorted physical catalogue. Only runtime row
    // caches include the mode; persisted order can serve either mode safely.
    return String(viewKey).replace(/\|(grouped|flat)$/, '');
  }

  function persistedViewMatches(sourceBooks, viewKey) {
    const record = persistedUnfilteredView;
    return Boolean(record && record.viewKey === unfilteredViewStorageKey(viewKey) &&
      record.manualCount === state.manualBooks.length && record.sourceCount === sourceBooks.length && recordMatchesCatalogSnapshot(record, sourceBooks));
  }

  function flatCatalogRow(book) {
    // Source records are immutable. A physical book without view-only metadata
    // already is a flat row, so the common path needs no clone or singleton array.
    if (!book?._editionGroup && !book?._editionKind && !book?._groupDisplayTitle && !book?._repositoryLabels) return book;
    const row = { ...book, _editionGroup: [book], _repositoryLabels: [repositoryKey(book)].filter(Boolean) };
    delete row._editionKind;
    delete row._groupDisplayTitle;
    return row;
  }

  function restorePackedViewRow(packed, index, sourceBooks) {
    const start = packed.offsets[index], end = packed.offsets[index + 1];
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > packed.positions.length) return null;
    const representativePosition = packed.representatives[index];
    if (!Number.isInteger(representativePosition) || representativePosition < 0 || representativePosition >= sourceBooks.length) return null;
    const representative = sourceBooks[representativePosition];
    const meta = packed.metadata?.[index];
    if (end === start + 1 && packed.positions[start] === representativePosition && !meta) return representative;
    const members = new Array(end - start);
    for (let offset = start; offset < end; offset += 1) {
      const position = packed.positions[offset];
      if (!Number.isInteger(position) || position < 0 || position >= sourceBooks.length) return null;
      members[offset - start] = sourceBooks[position];
    }
    const row = { ...representative, _editionGroup: members, _repositoryLabels: uniqueRepositoryLabels(members) };
    if (meta?.editionKind) row._editionKind = meta.editionKind;
    if (meta?.displayTitle != null) row.displayTitle = meta.displayTitle;
    if (meta?.groupDisplayTitle) row._groupDisplayTitle = meta.groupDisplayTitle;
    return row;
  }

  function validPackedView(packed) {
    return Boolean(packed && isViewPositionList(packed.positions) && isViewPositionList(packed.offsets) &&
      isViewPositionList(packed.representatives) && packed.offsets.length === packed.representatives.length + 1 &&
      packed.offsets[0] === 0 && packed.offsets[packed.offsets.length - 1] === packed.positions.length);
  }

  function resumeStartupViewRead() {
    if (startupViewReadDeferred) {
      startupViewReadDeferred = false;
      startupViewRead = loadPersistedUnfilteredView().finally(() => { startupViewRead = null; });
    }
    return startupViewRead;
  }

  async function loadPersistedUnfilteredView() {
    const startedAt = searchDiagNow();
    let loaded = false, message = null;
    let db;
    try {
      db = await openCatalogCache();
      const record = await new Promise((resolve, reject) => {
        const request = db.transaction('catalogs', 'readonly').objectStore('catalogs').get('unfilteredView');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      if (record?.version === 6 && isViewPositionList(record.sortedPositions) && (!record.grouped || validPackedView(record.grouped)) ||
          [3, 4, 5].includes(record?.version) && Array.isArray(record.views?.flat)) {
        persistedUnfilteredView = record;
        loaded = true;
      }
    } catch (error) { message = String(error?.message || error); console.debug('[book-catalog] persisted view cache unavailable', error); }
    finally {
      try { db?.close(); } catch (_) {}
      diagLog('catalogue_view_record_load_complete', { loaded, status: message ? 'error' : 'complete',
        elapsedMs: +(searchDiagNow() - startedAt).toFixed(3),
        version: loaded ? persistedUnfilteredView.version : null,
        sourceCount: loaded ? persistedUnfilteredView.sourceCount : null, message });
    }
  }

  function restorePersistedUnfilteredView(sourceBooks, viewKey) {
    // Large restores run cooperatively below. Restoring hundreds of thousands
    // of rows synchronously here used to freeze the first paint and each toggle.
    if (sourceBooks.length > CATALOG_PREPARE_CHUNK * 4 || !persistedViewMatches(sourceBooks, viewKey)) return null;
    const record = persistedUnfilteredView;
    if (record.version !== 6) return null;
    const mode = state.refreshSettings.showEditions !== false ? 'grouped' : 'flat';
    if (mode === 'flat') {
      const restored = [];
      for (const position of record.sortedPositions) {
        if (!Number.isInteger(position) || position < 0 || position >= sourceBooks.length) return null;
        restored.push(flatCatalogRow(sourceBooks[position]));
      }
      return restored;
    }
    if (!validPackedView(record.grouped)) return null;
    const restored = [];
    for (let i = 0; i < record.grouped.representatives.length; i += 1) {
      const row = restorePackedViewRow(record.grouped, i, sourceBooks);
      if (!row) return null;
      restored.push(row);
    }
    return restored;
  }

  async function restorePersistedUnfilteredViewAsync(sourceBooks, viewKey, generation, task = null) {
    if (startupViewReadDeferred || startupViewRead) await resumeStartupViewRead();
    if (!task) {
      const queuedAt = searchDiagNow();
      return runCatalogHeavyTask(`view:restore:${++catalogHeavySequence}`, owned => {
        if (catalogueStartupMetrics.firstRowsCommittedMs === null) {
          diagLog('catalogue_startup_restore_admitted', { elapsedMs: searchDiagNow() - queuedAt });
        }
        return restorePersistedUnfilteredViewAsync(sourceBooks, viewKey, generation, owned);
      }, { optional: false, priority: 10, isCurrent: () => sourceBooks === combinedBooks() && viewKey === unfilteredViewKey() })
      .catch(error => { if (error?.name === 'AbortError') return null; throw error; });
    }
    const restoreStartedAt = searchDiagNow();
    const restoreId = ++catalogViewRestoreSequence;
    const record = persistedUnfilteredView;
    if (!persistedViewMatches(sourceBooks, viewKey)) {
      diagLog('base_view_restore_skip', { restoreId, reason: !record ? 'no-record' : record.viewKey !== unfilteredViewStorageKey(viewKey) ? 'view-key-mismatch' : record.manualCount !== state.manualBooks.length ? 'manual-count-mismatch' : 'source-count-mismatch', sourceBooks: sourceBooks.length, savedSourceCount: record?.sourceCount ?? null, manualBooks: state.manualBooks.length, savedManualCount: record?.manualCount ?? null });
      return null;
    }
    const mode = state.refreshSettings.showEditions !== false ? 'grouped' : 'flat';
    const staleReason = () => generation != null && generation !== renderGeneration ? 'render-generation-changed'
      : viewKey !== unfilteredViewKey() ? 'view-key-changed'
      : sourceBooks !== combinedBooks() ? 'source-snapshot-changed' : null;
    const stillCurrent = () => staleReason() === null;
    let processedRows = 0, yieldWaitMs = 0, yieldCount = 0, groupingMs = 0, phase = 'positions', finished = false;
    const finish = (status, details = {}) => {
      if (finished) return;
      finished = true;
      diagLog(status === 'complete' ? 'base_view_restore_complete' : 'base_view_restore_aborted', {
        restoreId, mode, sourceBooks: sourceBooks.length, generation, currentGeneration: renderGeneration,
        processedRows, phase, elapsedMs: +(searchDiagNow() - restoreStartedAt).toFixed(3),
        yieldWaitMs: +yieldWaitMs.toFixed(3), yieldCount, groupingMs: +groupingMs.toFixed(3), ...details
      });
    };
    const abort = (reason, details = {}) => { finish('aborted', { reason, ...details }); return null; };
    const yieldSlice = async () => {
      const startedAt = searchDiagNow();
      yieldCount += 1;
      try { await catalogTaskCheckpoint(task, false); }
      finally { yieldWaitMs += searchDiagNow() - startedAt; }
    };
    const savedRows = mode === 'grouped' && record.version === 6 && validPackedView(record.grouped)
      ? record.grouped.representatives.length : (record.sortedPositions?.length ?? record.views?.flat?.length ?? 0);
    diagLog('base_view_restore_start', { restoreId, generation, mode, sourceBooks: sourceBooks.length, savedRows, positional: true, packed: record.version === 6 });
    try {
      if (!stillCurrent()) return abort(staleReason());
      let sortedPositions = record.version === 6 ? record.sortedPositions : null;
      if (!sortedPositions) {
        // Legacy grouped rows may have been overwritten by a flat-mode save. The
        // old flat order is safe: migrate it and rebuild grouping only once.
        const flat = record.views?.flat;
        if (!Array.isArray(flat)) return abort('invalid-legacy-flat-view');
        let identities = null;
        if (!flat.every(row => Array.isArray(row?.positions) && row.positions.length === 1)) {
          identities = new Map();
          for (let start = 0; start < sourceBooks.length; start += CATALOG_PREPARE_CHUNK) {
            const end = Math.min(start + CATALOG_PREPARE_CHUNK, sourceBooks.length);
            for (let i = start; i < end; i += 1) identities.set(persistentBookIdentity(sourceBooks[i]), i);
            if (end < sourceBooks.length) await yieldSlice();
            if (!stillCurrent()) return abort(staleReason());
          }
        }
        sortedPositions = new Uint32Array(flat.length);
        for (let start = 0; start < flat.length; start += CATALOG_PREPARE_CHUNK) {
          const end = Math.min(start + CATALOG_PREPARE_CHUNK, flat.length);
          for (let i = start; i < end; i += 1) {
            const saved = flat[i];
            const position = saved?.positions?.[0] ?? identities?.get((Array.isArray(saved) ? saved : saved?.ids)?.[0]);
            if (!Number.isInteger(position) || position < 0 || position >= sourceBooks.length) return abort('invalid-legacy-position', { row: i });
            sortedPositions[i] = position;
          }
          if (end < flat.length) await yieldSlice();
          if (!stillCurrent()) return abort(staleReason());
        }
      }
      const packed = mode === 'grouped' && record.version === 6 && validPackedView(record.grouped) ? record.grouped : null;
      const rowCount = packed ? packed.representatives.length : sortedPositions.length;
      phase = 'rows';
      const early = generation != null && packed &&
        canShowStartupWindow(rowCount) && !parseAdvancedQuery(appliedSearchQuery).clauses.length &&
        await BookCatalogQuery.run(validStartupPositions(packed, sortedPositions, sourceBooks.length), {
          pause: yieldSlice, isCurrent: stillCurrent
        });
      if (!stillCurrent()) return abort(staleReason());
      const restored = new Array(rowCount);
      for (let start = 0; start < rowCount;) {
        const count = early && start === 0 ? STARTUP_WINDOW_ROWS : CATALOG_PREPARE_CHUNK;
        const end = Math.min(start + count, rowCount);
        for (let i = start; i < end; i += 1) {
          if (packed) {
            const row = restorePackedViewRow(packed, i, sourceBooks);
            if (!row) return abort('invalid-packed-row', { row: i });
            restored[i] = row;
          } else {
            const position = sortedPositions[i];
            if (!Number.isInteger(position) || position < 0 || position >= sourceBooks.length) return abort('invalid-position', { row: i });
            restored[i] = flatCatalogRow(sourceBooks[position]);
          }
        }
        if (early && start === 0) {
          showStartupWindow(restored.slice(0, STARTUP_WINDOW_ROWS), rowCount, record, sourceBooks, viewKey, appliedSearchQuery);
        }
        processedRows = end;
        start = end;
        if (end < rowCount) await yieldSlice();
        if (!stillCurrent()) return abort(staleReason());
      }
      let rows = restored;
      if (mode === 'grouped' && !packed) {
        phase = 'grouping';
        const groupingStartedAt = searchDiagNow();
        rows = await groupCatalogEditionsAsync(restored, generation, stillCurrent, task);
        groupingMs = searchDiagNow() - groupingStartedAt;
        if (!rows || !stillCurrent()) return abort(staleReason() || 'grouping-cancelled');
      }
      if (record.version !== 6 || mode === 'grouped' && !packed) {
        persistUnfilteredView(sourceBooks, viewKey, rows, restored);
      }
      phase = 'ready';
      finish('complete', { savedRows: rowCount, restoredRows: rows.length, migrated: record.version !== 6 });
      return rows;
    } catch (error) {
      finish('aborted', { reason: 'error', message: String(error?.message || error) });
      throw error;
    }
  }

  function serializeUnfilteredRows(rows, sourceBooks, positions) {
    return BookCatalogQuery.runSync(serializeUnfilteredRowsSteps(rows, sourceBooks, positions));
  }
  function* serializeUnfilteredRowsSteps(rows, sourceBooks, positions) {
    if (!positions) {
      positions = new Map();
      for (let i = 0; i < sourceBooks.length; i += 1) positions.set(sourceBooks[i], i);
    }
    let memberCount = 0;
    for (const row of rows) memberCount += row?._editionGroup?.length || 1;
    const packed = { positions: new Uint32Array(memberCount), offsets: new Uint32Array(rows.length + 1), representatives: new Uint32Array(rows.length), metadata: {} };
    let offset = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      const members = row?._editionGroup?.length ? row._editionGroup : [row];
      packed.offsets[i] = offset;
      let representativePosition = positions.get(row);
      let representativeId = Number.isInteger(representativePosition) ? null : persistentBookIdentity(row);
      if (representativeId != null && persistentBookIdentity(members[0]) === representativeId) {
        representativePosition = positions.get(members[0]);
        representativeId = null;
      }
      for (const member of members) {
        const position = positions.get(member);
        if (!Number.isInteger(position)) return null;
        packed.positions[offset++] = position;
        if (representativeId != null && persistentBookIdentity(member) === representativeId) representativePosition = position;
      }
      if (!Number.isInteger(representativePosition)) representativePosition = packed.positions[packed.offsets[i]];
      packed.representatives[i] = representativePosition;
      let meta = null;
      if (row?._editionKind) (meta ||= {}).editionKind = row._editionKind;
      if (row?.displayTitle != null && row.displayTitle !== sourceBooks[representativePosition]?.displayTitle) (meta ||= {}).displayTitle = row.displayTitle;
      if (row?._groupDisplayTitle) (meta ||= {}).groupDisplayTitle = row._groupDisplayTitle;
      if (meta) packed.metadata[i] = meta;
      if ((i & 4095) === 4095) yield;
    }
    packed.offsets[rows.length] = offset;
    return packed;
  }

  function persistUnfilteredView(sourceBooks, viewKey, rows, sorted) {
    if (viewKey !== unfilteredViewKey() || sourceBooks !== combinedBooks()) return;
    const mode = state.refreshSettings.showEditions !== false ? 'grouped' : 'flat';
    const previous = persistedViewMatches(sourceBooks, viewKey) && persistedUnfilteredView.version === 6 ? persistedUnfilteredView : null;
    const positions = new Map(), availableTypes = new Set();
    for (let i = 0; i < sourceBooks.length; i += 1) {
      positions.set(sourceBooks[i], i);
      if (sourceBooks[i].type) availableTypes.add(sourceBooks[i].type);
    }
    const sortedPositions = new Uint32Array(sorted.length);
    for (let i = 0; i < sorted.length; i += 1) {
      const position = positions.get(sorted[i]?._editionGroup?.length === 1 ? sorted[i]._editionGroup[0] : sorted[i]);
      if (!Number.isInteger(position)) return;
      sortedPositions[i] = position;
    }
    const grouped = mode === 'grouped' ? serializeUnfilteredRows(rows, sourceBooks, positions) : previous?.grouped || null;
    if (mode === 'grouped' && !grouped) return;
    const record = {
      ...indexSnapshotMetadata(sourceBooks), key: 'unfilteredView', version: 6, savedAt: Date.now(), viewKey: unfilteredViewStorageKey(viewKey),
      hostCacheStamp: hostBooksCacheStamp, manualCount: state.manualBooks.length,
      sourceCount: sourceBooks.length, sortedPositions, grouped, availableTypes: [...availableTypes],
      availableColumnKeys: activeColumnsCache.source === sourceBooks && activeColumnsCache.availableKeys &&
        activeColumnsCache.visibleKey === [...state.hiddenRepositories].sort().join('\u001f')
        ? [...activeColumnsCache.availableKeys] : previous?.availableColumnKeys || null
    };
    // Flat saves never replace grouped rows. Flat order is a single numeric
    // vector rather than a second array of row objects, string IDs and metadata.
    persistedUnfilteredView = record;
    const packedBytes = sortedPositions.byteLength + (grouped ? grouped.positions.byteLength + grouped.offsets.byteLength + grouped.representatives.byteLength : 0);
    diagLog('base_view_persist', { mode, sourceBooks: sourceBooks.length, flatRows: sortedPositions.length, groupedRows: grouped?.representatives.length ?? null, packedPositionBytes: packedBytes, formatVersion: 6 });
    void (async () => {
      let db;
      try {
        db = await openCatalogCache();
        if (persistedUnfilteredView !== record || sourceBooks !== combinedBooks() ||
            unfilteredViewStorageKey(unfilteredViewKey()) !== record.viewKey) return;
        await new Promise((resolve, reject) => {
          const tx = db.transaction('catalogs', 'readwrite');
          tx.objectStore('catalogs').put(record);
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('view cache write aborted'));
        });
      } catch (error) { console.debug('[book-catalog] persisted view save skipped', error); }
      finally { try { db?.close(); } catch (_) {} }
    })();
  }

  let shortQueryRowLookupCache = null;
  let shortQueryResultCache = null;
  let fieldQueryResultCache = null;

  function normalizedRawRepositoryValue(book) {
    return normalizedSearchValue(book?.repository);
  }

  function getShortQueryRowLookup(sourceBooks, viewKey, baseRows) {
    const cached = shortQueryRowLookupCache;
    if (cached && cached.source === sourceBooks && cached.viewKey === viewKey && cached.rows === baseRows) return cached.map;
    const map = new Map();
    for (let rowIndex = 0; rowIndex < baseRows.length; rowIndex += 1) {
      const row = baseRows[rowIndex];
      const members = row?._editionGroup?.length ? row._editionGroup : [row];
      for (const book of members) map.set(book, rowIndex);
    }
    shortQueryRowLookupCache = { source: sourceBooks, viewKey, rows: baseRows, map };
    return map;
  }

  function filteredBooks(sourceBooks = combinedBooks(), queryText = appliedSearchQuery, usePrefixCache = true) {
    if (!queryText) return filteredBooksUncached(sourceBooks, queryText, usePrefixCache);
    const viewKey = unfilteredViewKey(), exact = exactSearchRows(sourceBooks, queryText, viewKey);
    if (exact) return exact;
    // Check a single bounded result before intersecting postings. Array/Map
    // identity gates invalidate it after a snapshot, mode, index or view change.
    const cached = queryResultCache;
    if (cached && cached.source === sourceBooks && cached.query === queryText && cached.viewKey === viewKey) {
      catalogMemoryBudget.touch('query:sync'); return cached.rows;
    }
    const rows = filteredBooksUncached(sourceBooks, queryText, usePrefixCache);
    if (!searchInProgress) queryResultCache = { source: sourceBooks, query: queryText, viewKey, rows };
    syncCatalogMemoryBudget();
    // The common cache owns the result. Do not retain older catalogue snapshots
    // through separate short/field result caches as the user changes queries.
    shortQueryResultCache = null; fieldQueryResultCache = null;
    return rows;
  }

  function filteredBooksUncached(sourceBooks = combinedBooks(), queryText = appliedSearchQuery, usePrefixCache = true) {
    const query = parseAdvancedQuery(queryText), viewKey = unfilteredViewKey();
    if (query.clauses.length) return filteredNumericBooks(sourceBooks, query, viewKey);
    if (unfilteredViewCache.source === sourceBooks && unfilteredViewCache.key === viewKey && unfilteredViewCache.books) return unfilteredViewCache.books;
    const restored = restorePersistedUnfilteredView(sourceBooks, viewKey);
    if (restored) { unfilteredViewCache = { source: sourceBooks, key: viewKey, books: restored }; scheduleCatalogMemorySync(); return restored; }
    const selectedTypes = getSelectedBookTypesSet(), hidden = ensureHiddenRepositoriesSet();
    const visible = sourceBooks.filter(book => (!hidden.size || repositoryIsVisible(book, hidden)) && (!selectedTypes.size || selectedTypes.has(book.type)));
    const sorted = sortBookList(visible, state.sortKey, state.sortDirection), rows = groupCatalogEditions(sorted);
    unfilteredViewCache = { source: sourceBooks, key: viewKey, books: rows }; scheduleCatalogMemorySync();
    persistUnfilteredView(sourceBooks, viewKey, rows, sorted);
    return rows;
  }

  function finishPendingSearchPaint(generation, paintMetrics = {}) {
    const pending = pendingSearchPaint;
    if (!pending || pending.generation !== generation || generation !== searchRunGeneration || searchDiagnostics.generation !== generation) return;
    pendingSearchPaint = null;
    const completedAt = searchDiagNow();
    searchDiagnostics.paintMs = Math.max(0, completedAt - pending.renderEndAt);
    searchDiagnostics.totalMs = Math.max(0, completedAt - searchDiagnostics.startedAt);
    searchDiagnostics.lastUpdatedAt = completedAt;
    if (activeSearchLog && activeSearchLog.id.endsWith(`-${generation}`) &&
        lastCompletedSearchLogId !== activeSearchLog.id) {
      lastCompletedSearchLogId = activeSearchLog.id;
      const completed = {
        ...activeSearchLog,
        filterMs: searchDiagnostics.filterMs,
        renderMs: searchDiagnostics.renderMs,
        columnsMs: pending.columnsMs,
        headerMs: pending.headerMs,
        virtualSetupMs: pending.virtualSetupMs,
        rowBuildMs: paintMetrics.rowBuildMs ?? null,
        domCommitMs: paintMetrics.domCommitMs ?? null,
        paintedRows: paintMetrics.paintedRows ?? 0,
        paintWaitMs: searchDiagnostics.paintMs,
        totalUntilPaintMs: searchDiagnostics.totalMs,
        inputToPaintMs: activeSearchLog.inputDelayMs == null ? null : activeSearchLog.inputDelayMs + searchDiagnostics.totalMs,
        resultRows: searchDiagnostics.resultCount,
        completedAt: new Date().toISOString(),
        totalWallMs: Date.now() - activeSearchLog.wallStart,
        resultBytesEstimate: null
      };
      if (detailedDiagnosticsEnabled) try { completed.resultBytesEstimate = new TextEncoder().encode(JSON.stringify(renderedBooks.slice(0, 500).map(b => ({ id: b.id, title: bookDisplayTitle(b), author: b.author, repository: b.repository })))).byteLength; } catch (_) {}
      diagLog('search_complete', completed);
    }
    updateSearchDiagnosticsPanel();
  }

  function render() {
    if (appRunMode === 'background') return;
    const allBooks = combinedBooks();
    const hasSearchQuery = Boolean(appliedSearchQuery.trim());
    const queryNeedsIndex = parseAdvancedQuery(appliedSearchQuery).clauses.length > 0;
    const initialViewKey = unfilteredViewKey();
    if (searchDebounceTimer !== null && state.refreshSettings.searchImmediate !== false && el.query.value.trim() !== appliedSearchQuery) {
      // A filter/source change must use the pending draft. Resubmitting the former
      // query here would clear the timer and silently drop the user's last edit.
      if (!canHoldSearchView(allBooks, initialViewKey)) runLiveSearch();
      return;
    }
    const hasCachedInitialView = unfilteredViewCache.source === allBooks &&
      unfilteredViewCache.key === initialViewKey && unfilteredViewCache.books;
    // Multiple UI notifications for the same source/order must join the
    // in-flight first render instead of cancelling a nearly completed sort.
    const preparing = initialCatalogPreparation;
    if (!queryNeedsIndex && !hasCachedInitialView && preparing?.source === allBooks &&
        preparing.key === initialViewKey && preparing.generation === renderGeneration) {
      lastCatalogueRenderRequest = { source: allBooks, viewKey: initialViewKey, query: appliedSearchQuery, generation: renderGeneration };
      return;
    }
    const generation = ++renderGeneration;
    lastCatalogueRenderRequest = { source: allBooks, viewKey: initialViewKey, query: appliedSearchQuery, generation };
    if (!queryNeedsIndex && hasCachedInitialView) scheduleShortSearchWarmup();
    if (!queryNeedsIndex && !hasCachedInitialView) {
      const restored = restorePersistedUnfilteredView(allBooks, initialViewKey);
      if (restored) {
        unfilteredViewCache = { source: allBooks, key: initialViewKey, books: restored }; scheduleCatalogMemorySync();
        scheduleShortSearchWarmup();
      } else {
        const owner = { source: allBooks, key: initialViewKey, generation };
        initialCatalogPreparation = owner;
        owner.promise = renderInitialCatalogAsync(generation, allBooks, initialViewKey).finally(() => {
          if (initialCatalogPreparation === owner) initialCatalogPreparation = null;
        });
        return;
      }
    }
    // While an index is being restored or built, never call filteredBooks with
    // a non-empty query and no index: that path falls back to scanning the full
    // catalogue synchronously and can freeze the WebView, making Search appear
    // unresponsive. Render an empty loading view until the indexed search can run.
    // Exact prepared rows are authoritative. An index may be absent or
    // evicted without changing the correctness of an already prepared result.
    const searchIndexEnabled = state.refreshSettings.indexesEnabled && state.refreshSettings.indexes?.search !== false;
    const exactRows = queryNeedsIndex ? exactSearchRows(allBooks, appliedSearchQuery) : null;
    if (queryNeedsIndex && searchInProgress && !exactRows) {
      if ((holdingSearchView || committedCatalogueView?.partial) && !canHoldSearchView(allBooks, initialViewKey)) showSearchPendingView();
      else setCatalogLoadingStatus(true);
      return;
    }
    if (queryNeedsIndex && !exactRows && !searchIndexEnabled && !searchInProgress) {
      searchInProgress = true;
      showSearchPendingView();
      const pendingGeneration = searchRunGeneration;
      void runExactSearch(pendingGeneration).catch(error => {
        if (pendingGeneration !== searchRunGeneration) return;
        searchInProgress = false; setCatalogLoadingStatus(false);
        discardFailedSearchView();
        showNotice(`החיפוש נכשל: ${clean(error?.message || error)}`, true, true);
      });
      return;
    }
    if (queryNeedsIndex && searchIndexEnabled && !exactRows && !searchInProgress) {
      runPendingSearch(appliedSearchQuery);
      return;
    }
    const filterStartedAt = searchDiagNow();
    const books = exactRows || (queryNeedsIndex && searchInProgress ? [] : filteredBooks(allBooks));
    if (hasSearchQuery && searchDiagnostics.generation === searchRunGeneration && !searchInProgress) {
      if (searchDiagnostics.filterMs == null) searchDiagnostics.filterMs = searchDiagNow() - filterStartedAt;
      searchDiagnostics.resultCount = books.length;
    }
    const renderWorkStartedAt = searchDiagNow();
    const columnsStartedAt = searchDiagNow();
    const columns = activeColumnsForCatalogue(allBooks);
    const columnsMs = searchDiagNow() - columnsStartedAt;
    if (!columns.some(column => column.key === state.sortKey)) {
      const nextSortKey = columns.some(column => column.key === 'title') ? 'title' : (columns[0]?.key || 'title');
      const sortChanged = state.sortKey !== nextSortKey || state.sortDirection !== 'asc';
      state.sortKey = nextSortKey;
      state.sortDirection = 'asc';
      // Hiding the sorted column can invalidate the prepared order. Rebuild
      // that full-catalogue view cooperatively instead of sorting it here.
      if (!queryNeedsIndex && sortChanged) { render(); return; }
      if (queryNeedsIndex && sortChanged) { runPendingSearch(appliedSearchQuery); return; }
    }
    const replaceVisibleWindow = holdingSearchView || Boolean(committedCatalogueView?.partial);
    if (committedCatalogueView?.partial) el.bookList.removeAttribute('aria-busy');
    const reuseHeader = replaceVisibleWindow && canHoldSearchView(allBooks, initialViewKey) && columns === renderedColumns;
    const previousRows = reuseHeader ? renderedBooks : null;
    releaseHeldSearchView();
    committedCatalogueView = { source: allBooks, key: initialViewKey, query: appliedSearchQuery };
    if (!reuseHeader) clearVisibleColumnValues();
    renderedBooks = books; renderedColumns = columns; scheduleCatalogMemorySync(); renderedCount = 0;
    pendingCatalogFocusIndex = null;
    prepareCatalogSelection();
    // While the index is being restored or built, zero rows means “not ready”,
    // not “no matches”. Keep result count/export/empty-state out of the way until
    // the current query has actually been evaluated against a ready index.
    const searchAwaitingIndex = queryNeedsIndex && searchInProgress && !exactRows;
    if (el.searchResultCount) {
      const countText = hasSearchQuery && !searchAwaitingIndex ? `${books.length.toLocaleString('he-IL')} ספרים נמצאו` : '';
      if (el.searchResultCount.textContent !== countText) el.searchResultCount.textContent = countText;
      el.searchResultCount.classList.toggle('hidden', !hasSearchQuery || searchAwaitingIndex);
      el.searchResultCount.setAttribute('aria-hidden', String(!hasSearchQuery || searchAwaitingIndex));
    }
    if (el.exportSearchExcel) {
      el.exportSearchExcel.classList.toggle('hidden', !hasSearchQuery || searchAwaitingIndex);
      el.exportSearchExcel.setAttribute('aria-hidden', String(!hasSearchQuery || searchAwaitingIndex));
      el.exportSearchExcel.disabled = !hasSearchQuery || searchAwaitingIndex || books.length === 0;
      el.exportSearchExcel.title = searchAwaitingIndex ? 'ממתין לסיום הכנת אינדקס החיפוש' : (books.length === 0 ? 'אין תוצאות לייצוא' : 'ייצוא תוצאות החיפוש לאקסל');
    }
    const headerStartedAt = searchDiagNow();
    if (reuseHeader) updateCatalogSelectionHeader();
    else renderCatalogHeader(columns);
    const headerMs = searchDiagNow() - headerStartedAt;
    if (hasSearchQuery && !searchAwaitingIndex && searchDiagnostics.generation === searchRunGeneration) {
      searchDiagnostics.resultCount = books.length;
      pendingSearchPaint = { generation: searchRunGeneration, columnsMs, headerMs, virtualSetupMs: null, renderEndAt: null };
    } else pendingSearchPaint = null;
    const virtualStartedAt = searchDiagNow();
    const sameRows = previousRows === books;
    if (!sameRows) renderCatalogVirtualWindow(generation, previousRows);
    const virtualSetupMs = searchDiagNow() - virtualStartedAt;
    // Never show the “no matching books” message while the index is pending.
    el.emptyState.classList.toggle('hidden', books.length !== 0 || state.loading || searchAwaitingIndex);
    updateAutomaticLoader();
    const personal = state.manualBooks.filter(book => !book.targetHostKey).length;
    const enriched = state.manualBooks.filter(book => book.targetHostKey).length;
    updateSummary(books.length, personal, enriched);
    updateBulkActions();
    if (pendingSearchPaint && pendingSearchPaint.generation === searchRunGeneration) {
      pendingSearchPaint.virtualSetupMs = virtualSetupMs;
      pendingSearchPaint.renderEndAt = searchDiagNow();
      searchDiagnostics.renderMs = pendingSearchPaint.renderEndAt - renderWorkStartedAt;
      updateSearchDiagnosticsPanel();
      if (!books.length || sameRows) {
        const paintGeneration = searchRunGeneration;
        requestAnimationFrame(() => finishPendingSearchPaint(paintGeneration, { paintedRows: catalogRowNodes.size, domCommitMs: 0, rowBuildMs: 0 }));
      }
    }
    // Install the replacement rows before the browser can paint the empty virtual spacers.
    if (replaceVisibleWindow && books.length && catalogLayoutFrame) {
      cancelAnimationFrame(catalogLayoutFrame);
      flushCatalogLayout();
    }
    if (!books.length && !state.loading && !searchAwaitingIndex) {
      requestAnimationFrame(() => {
        if (generation === renderGeneration && !renderedBooks.length) {
          catalogRestoreScroll = null;
          recordFirstCatalogueRows({ resultRows: 0, paintedRows: 0, rowBuildMs: 0, domCommitMs: 0 });
        }
      });
    }
  }

  // Small work slices keep the WebView responsive even on 20k+ catalogues.
  // Larger preparation slices reduce the number of task hand-offs during the
  // first catalogue paint. MessageChannel avoids the 4ms+ timer clamping that
  // made large cached catalogues spend too long waiting between tiny slices.
  const CATALOG_PREPARE_CHUNK = 768;
  const CATALOG_SORT_COMPARE_BUDGET = 8192;
  const catalogYieldQueue = [];
  let catalogYieldChannel = null;
  if (typeof MessageChannel !== 'undefined') {
    catalogYieldChannel = new MessageChannel();
    catalogYieldChannel.port1.onmessage = () => catalogYieldQueue.shift()?.();
  }
  const yieldCatalogThread = () => new Promise(resolve => {
    if (catalogYieldChannel) {
      catalogYieldQueue.push(resolve);
      catalogYieldChannel.port2.postMessage(0);
    } else setTimeout(resolve, 0);
  });

  function matchingTitlePositions(books) {
    if (books !== catalogDerivedCache.books) return null;
    const owner = secondarySortOrder;
    if (owner?.source === books && owner.repositoryOrder === state.repositoryOrder) return owner;
    const record = persistedUnfilteredView;
    if (getSelectedBookTypes().length || ensureHiddenRepositoriesSet().size ||
        !record || record.version !== 6 || record.sortedPositions?.length !== books.length ||
        record.viewKey !== unfilteredViewStorageKey(unfilteredViewKey('title', 'asc')) ||
        !recordMatchesCatalogSnapshot(record, books)) return null;
    return { source: books, repositoryOrder: state.repositoryOrder, positions: record.sortedPositions, secondary: false };
  }

  async function ensureSecondarySortPositions(books, owner, current, task) {
    if (owner.secondary) return owner.positions;
    const ids = new Uint32Array(books.length), seen = new Uint8Array(books.length), groups = [], byLabel = new Map(), memo = new Map();
    // An ascending title sort has exactly the desired secondary order
    // inside each equal-repository class. Stable counting by repository
    // therefore creates the full secondary order without sorting books again.
    for (let start = 0; start < books.length; start += 3072) {
      const end = Math.min(start + 3072, books.length);
      for (let i = start; i < end; i++) {
        const position = owner.positions[i], book = books[position];
        if (!book || seen[position]) return null;
        seen[position] = 1;
        const info = book._editionGroup?.length ? repositorySortInfo(book) : physicalRepositorySortInfo(book, memo);
        const id = info.rank + '\u0000' + info.label;
        let group = byLabel.get(id);
        if (!group) {
          if (groups.length >= 8192) return null;
          group = { ...info, index: groups.length, count: 0 }; groups.push(group); byLabel.set(id, group);
        }
        group.count++; ids[i] = group.index;
      }
      if (end < books.length) await catalogTaskCheckpoint(task, false);
      if (!current()) return null;
    }
    const orderedGroups = groups.slice().sort(compareRepositorySortInfo);
    let offset = 0, last = null, shared = null;
    for (const group of orderedGroups) {
      if (!last || compareRepositorySortInfo(last, group) !== 0) shared = { offset };
      group.cursor = shared; offset += group.count; last = group;
    }
    const positions = new Uint32Array(books.length);
    for (let start = 0; start < books.length; start += 8192) {
      const end = Math.min(start + 8192, books.length);
      for (let i = start; i < end; i++) positions[groups[ids[i]].cursor.offset++] = owner.positions[i];
      if (end < books.length) await catalogTaskCheckpoint(task, false);
      if (!current()) return null;
    }
    if (books === catalogDerivedCache.books && owner.repositoryOrder === state.repositoryOrder) {
      secondarySortOrder = { source: books, repositoryOrder: owner.repositoryOrder, positions, secondary: true };
      scheduleCatalogMemorySync();
    }
    return positions;
  }

  async function sortDistinctPrimaryEntries(entries, compare, current, task) {
    // Keep a large author/publisher dictionary responsive as well. Native sort
    // only sorts bounded runs; comparisons during merging are cooperative.
    const run = 2048;
    if (entries.length <= run) return entries.slice().sort(compare);
    let source = entries.slice(), target = new Array(source.length);
    for (let start = 0; start < source.length; start += run) {
      const part = source.slice(start, start + run).sort(compare);
      for (let i = 0; i < part.length; i++) source[start + i] = part[i];
      await catalogTaskCheckpoint(task, false);
      if (!current()) return null;
    }
    for (let width = run; width < source.length; width *= 2) {
      let work = 0;
      for (let left = 0; left < source.length; left += width * 2) {
        const mid = Math.min(left + width, source.length), end = Math.min(left + width * 2, source.length);
        let a = left, b = mid;
        for (let out = left; out < end; out++) {
          target[out] = a < mid && (b >= end || compare(source[a], source[b]) <= 0) ? source[a++] : source[b++];
          if (++work >= 8192) { work = 0; await catalogTaskCheckpoint(task, false); if (!current()) return null; }
        }
      }
      [source, target] = [target, source];
      await catalogTaskCheckpoint(task, false);
      if (!current()) return null;
    }
    return source;
  }

  async function sortBySecondaryPositions(books, key, direction, owner, current, task) {
    // Rank distinct primary strings by the original locale comparator, then
    // stable-count from the secondary order. Equal collation values (not only
    // equal strings) get the same rank, preserving every legacy tie breaker.
    const ids = new Uint32Array(books.length), distinct = [], dictionary = new Map(), topics = new Map(), repoMemo = new Map();
    const topicKey = key === 'subject' || key === 'additionalSubjects';
    let dictionaryBytes = 0;
    task.accountMemory?.(books.length * 24 + 2 * 1024 * 1024);
    for (let start = 0; start < books.length; start += 3072) {
      const end = Math.min(start + 3072, books.length);
      for (let i = start; i < end; i++) {
        const book = books[i];
        let primary;
        if (key === 'repository') {
          const info = book._editionGroup?.length ? repositorySortInfo(book) : physicalRepositorySortInfo(book, repoMemo);
          primary = info.rank !== Number.MAX_SAFE_INTEGER ? `\u0000${String(info.rank).padStart(6, '0')}` : `\u0001${info.firstLabel}`;
        } else if (topicKey && !book._editionGroup?.length && !book._personalFolderPlaceholder) {
          const raw = book.topics;
          primary = topics.get(raw);
          if (primary === undefined) { primary = columnValue(book, key); if (topics.size < 8192) topics.set(raw, primary); }
        } else primary = columnValue(book, key);
        let entry = dictionary.get(primary);
        if (!entry) {
          entry = { primary, primaryBucket: languageSortBucket(primary), index: distinct.length, count: 0 };
          dictionary.set(primary, entry); distinct.push(entry);
          dictionaryBytes += 200 + primary.length * 2;
          // Bound transient accelerator memory, not the size of the catalogue
          // or search index. The exact merge path handles arbitrary cardinality.
          if (dictionaryBytes > 16 * 1024 * 1024) return null;
        }
        entry.count++; ids[i] = entry.index;
      }
      task.accountMemory?.(books.length * 24 + 2 * 1024 * 1024 + dictionaryBytes);
      if (end < books.length) await catalogTaskCheckpoint(task, false);
      if (!current()) return null;
    }
    const secondary = await ensureSecondarySortPositions(books, owner, current, task);
    if (!secondary || !current()) return null;
    const factor = direction === 'desc' ? -1 : 1;
    const ordered = await sortDistinctPrimaryEntries(distinct, (a, b) => factor * compareSortPrimary(a, b), current, task);
    if (!ordered || !current()) return null;
    let offset = 0, last = null, shared = null;
    for (const entry of ordered) {
      if (!last || compareSortPrimary(last, entry) !== 0) shared = { offset };
      entry.cursor = shared; offset += entry.count; last = entry;
    }
    const result = new Array(books.length);
    for (let start = 0; start < books.length; start += 8192) {
      const end = Math.min(start + 8192, books.length);
      for (let i = start; i < end; i++) {
        const position = secondary[i];
        result[distinct[ids[position]].cursor.offset++] = books[position];
      }
      if (end < books.length) await catalogTaskCheckpoint(task, false);
      if (!current()) return null;
    }
    return result;
  }

  async function sortCatalogAsync(books, key, direction, generation, isCurrent = () => true, task = null) {
    if (!task) return runCatalogHeavyTask(`view:sort:${++catalogHeavySequence}`,
      owned => sortCatalogAsync(books, key, direction, generation, isCurrent, owned), { optional: false, priority: 10, isCurrent })
      .catch(error => { if (error?.name === 'AbortError') return null; throw error; });
    const sortStartedAt = searchDiagNow();
    const current = () => (generation == null || generation === renderGeneration) && isCurrent();
    const titlePositions = key !== 'title' && books.length >= 4096 ? matchingTitlePositions(books) : null;
    if (titlePositions) {
      const fast = await sortBySecondaryPositions(books, key, direction, titlePositions, current, task);
      if (fast) {
        diagLog('catalogue_sort_complete', { key, direction, books: books.length, path: 'stable-position-counting', elapsedMs: +(searchDiagNow() - sortStartedAt).toFixed(3) });
        return fast;
      }
      if (!current()) return null;
    }
    task.accountMemory?.(books.length * 320);
    const factor = direction === 'desc' ? -1 : 1;
    const decorated = new Array(books.length), repositoryMemo = new Map();
    // Dictionary ranks avoid repeated locale comparisons for low-cardinality
    // columns (types, repositories, subjects, years). High-cardinality columns
    // stay on the exact comparator, with no additional retained index.
    let primaryDictionary = books.length >= 4096 ? new Map() : null;
    const dictionaryLimit = key === 'title' ? Math.min(131072, books.length >>> 1) : 8192;
    for (let start = 0; start < books.length; start += CATALOG_PREPARE_CHUNK) {
      const end = Math.min(start + CATALOG_PREPARE_CHUNK, books.length);
      for (let i = start; i < end; i += 1) {
        const book = books[i];
        const title = catalogSortTitle(book);
        const row = decorated[i] = decorateCatalogSortRow(book, i, key, title, repositoryMemo, true);
        if (primaryDictionary) {
          let entry = primaryDictionary.get(row.primary);
          if (!entry) {
            entry = { primary: row.primary, primaryBucket: row.primaryBucket, rank: 0, count: 0 };
            primaryDictionary.set(row.primary, entry);
            if (primaryDictionary.size > dictionaryLimit) primaryDictionary = null;
          }
          entry.count++;
        }
      }
      if (key === 'title' && start === 0 && primaryDictionary?.size > (end - start) * 0.75) primaryDictionary = null;
      if (end < books.length) await catalogTaskCheckpoint(task, false);
      if ((generation != null && generation !== renderGeneration) || !isCurrent()) return null;
    }
    // A large title bucket can repeat the same few locale comparisons
    // thousands of times. Rank the bounded pool once for this sort only.
    if (books.length >= 4096 && repositoryMemo.size > 1) {
      const labels = [...repositoryMemo.values()].sort(compareRepositorySortInfo);
      let order = 0;
      for (let i = 0; i < labels.length; i++) {
        if (i && compareRepositorySortInfo(labels[i - 1], labels[i]) !== 0) order++;
        labels[i].sortOrder = order;
      }
    }
    let compare = (a, b) => compareDecoratedCatalogRows(a, b, factor);
    let byTitle = null;
    if (primaryDictionary && primaryDictionary.size < books.length / 2) {
      const entries = [...primaryDictionary.values()];
      const distinct = key === 'title' ? await sortDistinctPrimaryEntries(entries, compareSortPrimary, current, task) : entries.sort(compareSortPrimary);
      if (!distinct || !current()) return null;
      let rank = 0;
      let counts = key === 'title' ? new Uint32Array(distinct.length) : null;
      for (let i = 0; i < distinct.length; i++) {
        if (i && compareSortPrimary(distinct[i - 1], distinct[i]) !== 0) rank++;
        distinct[i].rank = rank;
        // Never enter a long synchronous secondary sort for a very common title.
        if (counts && (counts[rank] += distinct[i].count) > 512) counts = null;
        if ((i & 4095) === 4095) { await catalogTaskCheckpoint(task, false); if (!current()) return null; }
      }
      // Equal collation values (including spellings such as 2 and 02) share
      // one bucket. Direction affects only the order between buckets.
      if (counts) {
        byTitle = new Array(decorated.length);
        let offset = 0;
        for (let i = 0; i <= rank; i++) {
          const r = factor === 1 ? i : rank - i, size = counts[r];
          counts[r] = offset; offset += size;
        }
      }
      for (let start = 0; start < decorated.length; start += CATALOG_PREPARE_CHUNK * 4) {
        const end = Math.min(start + CATALOG_PREPARE_CHUNK * 4, decorated.length);
        for (let i = start; i < end; i++) {
          const row = decorated[i], r = primaryDictionary.get(row.primary).rank;
          if (counts) byTitle[counts[r]++] = row;
          else row.primaryRank = r;
        }
        if (end < decorated.length) await catalogTaskCheckpoint(task, false);
        if ((generation != null && generation !== renderGeneration) || !isCurrent()) return null;
      }
      primaryDictionary = null;
      if (counts) {
        let start = 0, work = 0;
        for (let i = 0; i <= rank; i++) {
          const end = counts[factor === 1 ? i : rank - i];
          if (end - start <= 12) {
            for (let j = start + 1; j < end; j++) {
              const row = byTitle[j];
              let k = j;
              while (k > start && compareSortSecondary(byTitle[k - 1], row) > 0) {
                byTitle[k] = byTitle[k - 1]; k--;
              }
              byTitle[k] = row;
            }
          } else {
            const run = byTitle.slice(start, end).sort(compareSortSecondary);
            for (let j = 0; j < run.length; j++) byTitle[start + j] = run[j];
          }
          work += end - start; start = end;
          if (work >= 1024) { work = 0; await catalogTaskCheckpoint(task, false); if (!current()) return null; }
        }
      } else compare = (a, b) => factor * (a.primaryRank - b.primaryRank) || compareSortSecondary(a, b);
    }
    // Bottom-up stable merge sort, yielding after a bounded number of comparisons
    // rather than after an entire O(n) merge pass. This is the key to avoiding
    // multi-second UI stalls on large catalogues.
    const initialRun = 1536;
    for (let start = 0; !byTitle && start < decorated.length; start += initialRun) {
      const run = decorated.slice(start, start + initialRun).sort(compare);
      for (let i = 0; i < run.length; i++) decorated[start + i] = run[i];
      if (start + initialRun < decorated.length) {
        await catalogTaskCheckpoint(task, false);
        if ((generation != null && generation !== renderGeneration) || !isCurrent()) return null;
      }
    }
    let source = byTitle || decorated, target = byTitle ? null : new Array(decorated.length);
    for (let width = initialRun; !byTitle && width < source.length; width *= 2) {
      let work = 0;
      for (let left = 0; left < source.length; left += width * 2) {
        const mid = Math.min(left + width, source.length);
        const right = Math.min(left + width * 2, source.length);
        if (mid === right || compare(source[mid - 1], source[mid]) <= 0) {
          for (let p = left; p < right; p++) {
            target[p] = source[p];
            if (++work >= CATALOG_SORT_COMPARE_BUDGET) {
              work = 0; await catalogTaskCheckpoint(task, false);
              if (!current()) return null;
            }
          }
          continue;
        }
        let a = left, b = mid, out = left;
        while (a < mid && b < right) {
          target[out++] = compare(source[a], source[b]) <= 0 ? source[a++] : source[b++];
          if (++work >= CATALOG_SORT_COMPARE_BUDGET) {
            work = 0;
            await catalogTaskCheckpoint(task, false);
            if ((generation != null && generation !== renderGeneration) || !isCurrent()) return null;
          }
        }
        while (a < mid) {
          target[out++] = source[a++];
          if (++work >= CATALOG_SORT_COMPARE_BUDGET) { work = 0; await catalogTaskCheckpoint(task, false); if ((generation != null && generation !== renderGeneration) || !isCurrent()) return null; }
        }
        while (b < right) {
          target[out++] = source[b++];
          if (++work >= CATALOG_SORT_COMPARE_BUDGET) { work = 0; await catalogTaskCheckpoint(task, false); if ((generation != null && generation !== renderGeneration) || !isCurrent()) return null; }
        }
      }
      [source, target] = [target, source];
      if ((generation != null && generation !== renderGeneration) || !isCurrent()) return null;
      await catalogTaskCheckpoint(task, false);
    }
    const ordered = new Array(source.length);
    const titleOrder = key === 'title' && direction === 'asc' && books === catalogDerivedCache.books && books.length >= 4096
      ? new Uint32Array(source.length) : null;
    for (let start = 0; start < source.length; start += CATALOG_PREPARE_CHUNK) {
      const end = Math.min(start + CATALOG_PREPARE_CHUNK, source.length);
      for (let i = start; i < end; i += 1) {
        ordered[i] = source[i].book;
        if (titleOrder) titleOrder[i] = source[i].index;
      }
      if (end < source.length) await catalogTaskCheckpoint(task, false);
      if ((generation != null && generation !== renderGeneration) || !isCurrent()) return null;
    }
    if (titleOrder && current()) {
      secondarySortOrder = { source: books, repositoryOrder: state.repositoryOrder, positions: titleOrder, secondary: false };
      scheduleCatalogMemorySync();
    }
    diagLog('catalogue_sort_complete', { key, direction, books: books.length, path: byTitle ? 'title-buckets' : 'cooperative-merge', elapsedMs: +(searchDiagNow() - sortStartedAt).toFixed(3) });
    return ordered;
  }

  function appendCatalogGroup(book, groupedMode, result, groups, owned, knownGroup = null, previous = null) {
    const special = groupedMode ? authorTitleSetGroup(book) : null;
    let key = knownGroup || book?._personalFolderGroupKey;
    if (groupedMode && !key) {
      if (previous && !special) {
        const title = bookDisplayTitle(book), author = book.author;
        if (previous.title === title && previous.author === author) key = previous.key;
        else {
          key = editionGroupKey(book, null);
          previous.title = title; previous.author = author; previous.key = key;
        }
      } else key = editionGroupKey(book, special);
    }

    if (!key) { result.push(groupedMode ? book : flatCatalogRow(book)); return; }
    const existing = groups.get(key);
    if (existing) {
      if (!existing.members) {
        const first = result[existing.index];
        existing.members = [first, book];
        const grouped = { ...first, _editionGroup: existing.members };
        owned.add(grouped);
        result[existing.index] = grouped;
      } else existing.members.push(book);
      return;
    }
    const title = bookDisplayTitle(book), normalizedTitle = normalizedEditionTitle(title);
    const needsShell = Boolean(book?._personalFolderGroupTitle || special || normalizedTitle !== title);
    const entry = { index: result.length, members: null };
    groups.set(key, entry);
    if (!needsShell) { result.push(book); return; }
    const grouped = { ...book, _editionGroup: [book] };
    if (book?._personalFolderGroupTitle) {
      grouped._editionKind = 'personal-folder';
      grouped.displayTitle = grouped._groupDisplayTitle = book._personalFolderGroupTitle;
    } else if (special) {
      grouped._editionKind = special.kind;
      grouped.displayTitle = grouped._groupDisplayTitle = special.title;
    } else grouped._groupDisplayTitle = normalizedTitle;
    entry.members = grouped._editionGroup;
    owned.add(grouped);
    result.push(grouped);
  }

  function finalizeCatalogGroup(book, owned) {
    if (!book._editionGroup?.length) return book;
    const row = owned.has(book) ? book : { ...book, _editionGroup: [...book._editionGroup] };
    row._repositoryLabels = uniqueRepositoryLabels(row._editionGroup);
    return row;
  }

  function reusableGroupedView(books) {
    const previous = unfilteredViewCache;
    if (state.refreshSettings.showEditions === false || previous.source !== books || !previous.books ||
        previous.key === unfilteredViewKey()) return null;
    // All other elements of the key (types, repositories, repository order,
    // grouping mode) must be identical. Only the sort key/direction may differ.
    for (const column of columnDefinitions()) for (const direction of ['asc', 'desc']) {
      if (previous.key === unfilteredViewKey(column.key, direction)) return previous.books;
    }
    return null;
  }

  async function regroupCatalogueFromView(sorted, previous, generation, current, task = null) {
    if (!previous) return null;
    if (!task) return runCatalogHeavyTask(`view:regroup:${++catalogHeavySequence}`,
      owned => regroupCatalogueFromView(sorted, previous, generation, current, owned),
      { optional: false, priority: 10, isCurrent: current }).catch(error => { if (error?.name === 'AbortError') return null; throw error; });
    // Only nontrivial groups need a reverse map. Untouched physical singleton
    // rows already represent themselves and never need normalization again.
    const groupedMembers = new Map();
    let physicalCount = 0, groupMemberCount = 0;
    for (let i = 0; i < previous.length; i++) {
      const row = previous[i], members = row?._editionGroup;
      if (members?.length) {
        physicalCount += members.length;
        for (const member of members) {
          if (groupedMembers.has(member)) return null;
          groupedMembers.set(member, row);
          if (++groupMemberCount % 3072 === 0) { await catalogTaskCheckpoint(task, false); if (!current()) return null; }
        }
      } else physicalCount++;
      if ((i + 1) % 8192 === 0) { await catalogTaskCheckpoint(task, false); if (!current()) return null; }
    }
    if (physicalCount !== sorted.length) return null;
    task.accountMemory?.(groupMemberCount * 100 + sorted.length * 8);
    const result = [], groups = new Map(), owned = new WeakSet();
    let found = 0;
    for (let i = 0; i < sorted.length; i++) {
      const book = sorted[i], group = groupedMembers.get(book);
      if (!group) result.push(book);
      else {
        found++;
        if (group._editionGroup.length === 1) result.push(group);
        else appendCatalogGroup(book, true, result, groups, owned, group);
      }
      if ((i + 1) % 3072 === 0) { await catalogTaskCheckpoint(task, false); if (!current()) return null; }
    }
    if (found !== groupMemberCount || !current()) return null;
    // Only newly constructed groups need their repository labels finalized.
    let finalized = 0;
    for (const entry of groups.values()) {
      result[entry.index] = finalizeCatalogGroup(result[entry.index], owned);
      if (++finalized % 768 === 0) { await catalogTaskCheckpoint(task, false); if (!current()) return null; }
    }
    return result;
  }

  async function groupCatalogEditionsAsync(sorted, generation, isCurrent = () => true, task = null, onWindow = null) {
    if (!task) return runCatalogHeavyTask(`view:group:${++catalogHeavySequence}`,
      owned => groupCatalogEditionsAsync(sorted, generation, isCurrent, owned, onWindow), { optional: false, priority: 10, isCurrent })
      .catch(error => { if (error?.name === 'AbortError') return null; throw error; });
    const groupedMode = state.refreshSettings.showEditions !== false;
    const stillCurrent = () => groupedMode === (state.refreshSettings.showEditions !== false) && isCurrent() && (generation == null || generation === renderGeneration);
    if (!groupedMode) {
      // For ordinary physical rows, flattening is just a bounded copy.
      // Folder placeholders and legacy grouped rows still use the full path.
      let ordinary = true;
      for (let i = 0; i < sorted.length; i++) {
        const book = sorted[i];
        if (book?._personalFolderGroupKey || book?._editionGroup || book?._editionKind ||
            book?._groupDisplayTitle || book?._repositoryLabels) { ordinary = false; break; }
        if ((i + 1) % CATALOG_PREPARE_CHUNK === 0) {
          await catalogTaskCheckpoint(task, false);
          if (!stillCurrent()) return null;
        }
      }
      if (ordinary && stillCurrent()) return sorted.slice();
    }
    const groupingStart = searchDiagNow();
    const result = [], groups = new Map(), owned = new WeakSet(), previous = {};
    for (let i = 0; i < sorted.length; i++) {
      appendCatalogGroup(sorted[i], groupedMode, result, groups, owned, null, previous);
      if (i && i % CATALOG_PREPARE_CHUNK === 0) {
        await catalogTaskCheckpoint(task, false);
        if (!stillCurrent()) return null;
      }
    }
    const groupsReady = searchDiagNow();
    for (let start = 0; start < result.length; start += CATALOG_PREPARE_CHUNK) {
      const end = Math.min(start + CATALOG_PREPARE_CHUNK, result.length);
      for (let i = start; i < end; i++) result[i] = finalizeCatalogGroup(result[i], owned);
      if (onWindow && start === 0 && result.length > STARTUP_WINDOW_ROWS) {
        onWindow(result.slice(0, STARTUP_WINDOW_ROWS), result.length);
      }
      if (end < result.length) await catalogTaskCheckpoint(task, false);
      if (!stillCurrent()) return null;
    }
    diagLog('catalogue_group_complete', { sourceBooks: sorted.length, rows: result.length,
      groupingMs: +(groupsReady - groupingStart).toFixed(3), labelsMs: +(searchDiagNow() - groupsReady).toFixed(3) });
    return result;
  }

  async function renderInitialCatalogAsync(generation, allBooks, viewKey) {
    const startedAt = searchDiagNow();
    const stillCurrent = () => generation === renderGeneration && allBooks === combinedBooks() && viewKey === unfilteredViewKey();
    const finishPreparation = (source, rows) => {
      if (!stillCurrent()) return;
      const elapsedMs = searchDiagNow() - startedAt;
      diagLog('catalogue_view_prepare_complete', { source, catalogueBooks: allBooks.length, resultRows: rows.length, mode: state.refreshSettings.showEditions === false ? 'flat' : 'grouped', elapsedMs: +elapsedMs.toFixed(3), ...diagQueryInfo(appliedSearchQuery) });
      if (appliedSearchQuery.trim() && !parseAdvancedQuery(appliedSearchQuery).clauses.length && searchDiagnostics.generation === searchRunGeneration && activeSearchLog) {
        activeSearchLog.baseViewWaitMs = elapsedMs;
      }
      setCatalogLoadingStatus(false);
      // Re-enter the normal render path once the cache is ready. This also
      // completes result counts and paint diagnostics for unfinished prefixes.
      render();
    };
    // A type/mode change can enter this path from an existing result set.
    // Clear its data as well as its DOM so export cannot use stale rows while
    // the new prepared view is still being restored or built.
    releaseHeldSearchView();
    el.bookList?.removeAttribute?.('aria-busy');
    committedCatalogueView = null;
    renderedBooks = []; renderedCount = 0;
    prepareCatalogSelection(); updateCatalogSelectionHeader();
    pendingSearchPaint = null;
    if (el.searchResultCount) {
      el.searchResultCount.textContent = '';
      el.searchResultCount.classList.add('hidden');
      el.searchResultCount.setAttribute('aria-hidden', 'true');
    }
    if (el.exportSearchExcel) {
      el.exportSearchExcel.classList.add('hidden');
      el.exportSearchExcel.setAttribute('aria-hidden', 'true');
      el.exportSearchExcel.disabled = true;
    }
    el.bookList.replaceChildren();
    el.emptyState.classList.add('hidden');
    setCatalogLoadingStatus(true);
    // Never paint the raw cache/source order as a temporary preview: source order
    // puts the entire Otzaria library first and external repositories afterwards.
    // The persisted prepared view is restored below; if it is genuinely stale,
    // build the next ordered view and paint it once, rather than showing two lists.
    try {
      // Reuse the complete persisted ordering/grouping on restart, including very
      // large external-provider catalogues. Reconstruction yields in chunks so
      // it cannot monopolize Otzaria's UI thread.
      const restored = await restorePersistedUnfilteredViewAsync(allBooks, viewKey, generation);
      if (!stillCurrent()) return;
      if (restored) {
        const record = persistedViewMatches(allBooks, viewKey) ? persistedUnfilteredView : null;
        const keys = record?.availableColumnKeys;
        const defined = new Set(columnDefinitions().map(column => column.key));
        const availableKeys = Array.isArray(keys) && keys.every(key => defined.has(key))
          ? new Set(keys) : await columnDataKeysAsync(allBooks, stillCurrent);
        if (!availableKeys || !stillCurrent()) return;
        unfilteredViewCache = { source: allBooks, key: viewKey, books: restored }; scheduleCatalogMemorySync();
        if (!committedCatalogueView?.partial || activeColumnsCache.source !== allBooks) {
          const columns = columnsWithData(availableKeys);
          activeColumnsCache = { source: allBooks, sourceCount: allBooks.length, hostStamp: hostBooksCacheStamp, hostBooksRef: state.hostBooks, manualBooks: state.manualBooks, visibleKey: [...state.hiddenRepositories].sort().join('\u001f'), hiddenKey: [...state.hiddenColumns].sort().join('\u001f'), orderKey: state.columnOrder.join('\u001f'), availableKeys, columns };
        }
        finishPreparation('persisted-view', restored);
        console.info('[book-catalog perf] restored complete persisted catalogue view', { books: allBooks.length, rows: restored.length });
        return;
      }
      const selectedTypes = getSelectedBookTypesSet(), hidden = ensureHiddenRepositoriesSet();
      const visible = !selectedTypes.size && !hidden.size ? allBooks : [];
      if (visible !== allBooks) for (let start = 0; start < allBooks.length; start += CATALOG_PREPARE_CHUNK) {
        const end = Math.min(start + CATALOG_PREPARE_CHUNK, allBooks.length);
        for (let i = start; i < end; i += 1) {
          const book = allBooks[i];
          if ((!hidden.size || repositoryIsVisible(book, hidden)) && (!selectedTypes.size || selectedTypes.has(book.type))) visible.push(book);
        }
        if (end < allBooks.length) await yieldCatalogThread();
        if (!stillCurrent()) return;
      }
      const reusable = reusableGroupedView(allBooks);
      const sorted = await sortCatalogAsync(visible, state.sortKey, state.sortDirection, generation, stillCurrent);
      if (!sorted || !stillCurrent()) return;
      const visibleKey = [...state.hiddenRepositories].sort().join('\u001f');
      const availableKeys = activeColumnsCache.source === allBooks && activeColumnsCache.visibleKey === visibleKey && activeColumnsCache.availableKeys
        ? activeColumnsCache.availableKeys : await columnDataKeysAsync(allBooks, stillCurrent);
      if (!availableKeys || !stillCurrent()) return;
      const record = { ...indexSnapshotMetadata(allBooks), availableColumnKeys: [...availableKeys] };
      const onWindow = canShowStartupWindow(sorted.length) ? (rows, total) => {
        if (stillCurrent()) showStartupWindow(rows, total, record, allBooks, viewKey, appliedSearchQuery);
      } : null;
      const regrouped = reusable ? await regroupCatalogueFromView(sorted, reusable, generation, stillCurrent) : null;
      if (!stillCurrent()) return;
      const grouped = regrouped || await groupCatalogEditionsAsync(sorted, generation, stillCurrent, null, onWindow);
      if (!grouped || !stillCurrent()) return;
      unfilteredViewCache = { source: allBooks, key: viewKey, books: grouped }; scheduleCatalogMemorySync();
      useSavedSearchColumns(record, allBooks);
      finishPreparation('rebuilt-view', grouped);
      // Persist after the first paint, not in the critical rendering path.
      requestAnimationFrame(() => {
        const saveWhenIdle = () => {
          if (allBooks !== combinedBooks() || viewKey !== unfilteredViewKey() || pluginSuspended) return;
          if (searchInProgress || catalogRefreshInProgress || catalogExportRunning) { setTimeout(saveWhenIdle, 500); return; }
          persistUnfilteredView(allBooks, viewKey, grouped, sorted);
        };
        setTimeout(saveWhenIdle, 0);
      });
    } catch (error) {
      console.error('[book-catalog] async initial catalogue preparation failed', error);
      if (stillCurrent()) {
        if (committedCatalogueView?.partial) discardFailedSearchView();
        setCatalogLoadingStatus(false);
        showNotice('לא ניתן להכין את תצוגת הקטלוג. נסה לרענן את התוסף.', false, true, 5000);
      }
    }
  }

  function updateSummary(bookCount = renderedBooks.length, personal = state.manualBooks.filter(book => !book.targetHostKey).length, enriched = state.manualBooks.filter(book => book.targetHostKey).length) {
    const allCount = displayBookCount(combinedBooks());
    const displayedCount = bookCount;
    const progress = detailsEnrichmentProgress ? ` · פרטי הדפסה ${detailsEnrichmentProgress.done.toLocaleString('he-IL')}/${detailsEnrichmentProgress.total.toLocaleString('he-IL')}` : '';
    el.summary.textContent = `${allCount.toLocaleString('he-IL')} ספרים קיימים · ${displayedCount.toLocaleString('he-IL')} מוצגים · ${personal.toLocaleString('he-IL')} נוספו לתוסף${enriched ? ` · ${enriched.toLocaleString('he-IL')} ספרי מאגר עם מידע אישי` : ''}${progress}`;
  }

  // Main catalogue virtualization: the complete, already ordered result set is
  // retained in memory and represented by fixed-height spacers. Only rows near
  // the viewport are materialized, so scrollbar size is correct immediately.
  const CATALOG_ROW_HEIGHT_REM = 5.25;
  const CATALOG_ROW_GAP_REM = 0.5;
  const CATALOG_OVERSCAN = 14;
  let catalogWindowFrame = 0;
  let lastCatalogScrollTarget = null;
  let catalogWindowStart = -1;
  let catalogWindowEnd = -1;
  let catalogTopSpacer = null;
  let catalogBottomSpacer = null;
  const catalogRowNodes = new Map();
  let pendingCatalogFocusIndex = null;
  let activeColumnResizeCleanup = null;

  // Reconcile only the moving edges. Overlapping rows stay connected, retaining
  // keyboard focus and avoiding repeated cell/tooltip work on every scroll tick.
  function reconcileVirtualRows(container, rowNodes, start, end, createRow, bottomSpacer) {
    for (const [index, row] of rowNodes) {
      if (index >= start && index < end) continue;
      row.remove();
      rowNodes.delete(index);
    }
    let next = bottomSpacer;
    for (let index = end - 1; index >= start; index -= 1) {
      let row = rowNodes.get(index);
      if (!row) {
        row = createRow(index);
        rowNodes.set(index, row);
      }
      if (row.parentNode !== container || row.nextSibling !== next) container.insertBefore(row, next);
      next = row;
    }
  }

  function composedParentElement(element) {
    if (element?.parentElement) return element.parentElement;
    const root = element?.getRootNode?.();
    return root?.host instanceof Element ? root.host : null;
  }

  // One frame owns all main-catalogue geometry reads, followed by all writes.
  // Scroll offsets are read each frame; dimensions, ancestry and scroll-owner
  // discovery are cached until resize, zoom, content/layout or reparent changes.
  let catalogLayoutFrame = 0;
  let catalogLayoutPending = {};
  let catalogGeometry = null;
  let catalogGeometryDirty = true;
  let catalogAncestors = [];
  let catalogAncestorDisposers = [];
  let catalogLayoutObservers = [];
  let catalogHorizontalSource = null;
  let catalogRequestedColumns = null;
  let catalogLayoutBound = false;
  let catalogObservedAncestorsDirty = true;
  let catalogWindowRowHeight = 0;
  const catalogLayoutStats = { frames: 0, geometryReads: 0, ownerDiscoveries: 0, rowCommits: 0, createdRows: 0 };

  function catalogEventTarget(event) { return event.composedPath?.()[0] || event.target; }
  function catalogActiveElement() {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active;
  }
  function listenCatalogUi(target, type, handler, options) {
    if (!target?.addEventListener) return;
    target.addEventListener(type, handler, options);
    catalogUiDisposers.push(() => target.removeEventListener(type, handler, options));
  }
  function composedAncestors(element) {
    const result = [];
    for (let parent = composedParentElement(element); parent; parent = composedParentElement(parent)) result.push(parent);
    return result;
  }
  function scrollPositionSnapshot(element) {
    return { x: window.scrollX || 0, y: window.scrollY || 0,
      ancestors: composedAncestors(element).filter(node => node !== document.body && node !== document.documentElement).map(node => ({ node, x: node.scrollLeft, y: node.scrollTop })) };
  }
  function scrollDisplacement(snapshot) {
    let x = (window.scrollX || 0) - snapshot.x, y = (window.scrollY || 0) - snapshot.y;
    for (const value of snapshot.ancestors) { x += value.node.scrollLeft - value.x; y += value.node.scrollTop - value.y; }
    return { x, y };
  }
  function invalidateCatalogGeometry() {
    catalogGeometryDirty = true;
    requestCatalogLayout({ rows: true, sticky: true, grid: true, sync: true });
  }
  function requestCatalogLayout(work = {}) {
    if (catalogRestoreDisposed || appRunMode === 'background') return;
    Object.assign(catalogLayoutPending, work);
    if (!catalogLayoutFrame) catalogLayoutFrame = requestAnimationFrame(flushCatalogLayout);
  }
  function refreshCatalogAncestors() {
    const current = composedAncestors(el.catalogScroll);
    if (current.length === catalogAncestors.length && current.every((node, i) => node === catalogAncestors[i])) return false;
    catalogAncestors = current;
    catalogObservedAncestorsDirty = true;
    catalogAncestorDisposers.splice(0).forEach(dispose => dispose());
    const onScroll = event => {
      if (event.target instanceof Element && lastCatalogScrollTarget !== event.target) { lastCatalogScrollTarget = event.target; catalogGeometryDirty = true; }
      markCatalogInteraction(); requestCatalogLayout({ rows: true, sticky: true, sync: true });
    };
    for (const parent of current) {
      parent.addEventListener('scroll', onScroll, { passive: true, capture: true });
      catalogAncestorDisposers.push(() => parent.removeEventListener('scroll', onScroll, true));
    }
    catalogGeometryDirty = true;
    return true;
  }
  function bindCatalogLayout() {
    if (catalogLayoutBound) return;
    catalogLayoutBound = true;
    const onScroll = event => {
      const target = event.target;
      if (target instanceof Element && (target === el.catalogScroll || catalogAncestors.includes(target)) && lastCatalogScrollTarget !== target) { lastCatalogScrollTarget = target; catalogGeometryDirty = true; }
      markCatalogInteraction(); requestCatalogLayout({ rows: true, sticky: true, sync: true });
    };
    listenCatalogUi(window, 'scroll', onScroll, { passive: true });
    listenCatalogUi(document, 'scroll', onScroll, { passive: true, capture: true });
    listenCatalogUi(window, 'resize', invalidateCatalogGeometry, { passive: true });
    listenCatalogUi(document.fonts, 'loadingdone', invalidateCatalogGeometry);
    let resizeObserver = null, treeObserver = null;
    const observeGeometry = () => {
      refreshCatalogAncestors();
      resizeObserver?.disconnect();
      const targets = new Set([document.documentElement, el.catalogScroll, el.bookList, el.catalogHeaderAnchor,
        el.catalogHeaderViewport, document.querySelector('.topbar'), document.querySelector('.filters'), ...catalogAncestors]);
      for (const target of targets) if (target instanceof Element) resizeObserver?.observe(target);
      treeObserver?.disconnect();
      const roots = new Set([document, ...catalogAncestors.map(node => node.getRootNode()), el.catalogScroll.getRootNode()]);
      for (const root of roots) treeObserver?.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'] });
      catalogObservedAncestorsDirty = false;
    };
    if (typeof ResizeObserver === 'function') resizeObserver = new ResizeObserver(invalidateCatalogGeometry);
    if (typeof MutationObserver === 'function') treeObserver = new MutationObserver(records => {
      const reparented = refreshCatalogAncestors();
      if (reparented || catalogObservedAncestorsDirty) observeGeometry();
      const layoutControls = [el.notice, el.bulkActions, el.catalogHeaderViewport, document.querySelector('.topbar'), document.querySelector('.filters')];
      const relevant = records.some(record => record.type === 'childList'
        ? record.target !== el.bookList && !el.bookList.contains(record.target)
        : catalogAncestors.includes(record.target) || record.target === el.catalogScroll || record.target === document.documentElement ||
          layoutControls.some(control => control && (control === record.target || control.contains(record.target))));
      if (reparented || relevant) invalidateCatalogGeometry();
    });
    observeGeometry();
    catalogLayoutObservers.push(() => { resizeObserver?.disconnect(); treeObserver?.disconnect(); });
    invalidateCatalogGeometry();
  }
  function readCatalogGeometry() {
    if (!el.bookList || !el.catalogScroll) return null;
    refreshCatalogAncestors();
    if (!catalogGeometryDirty && catalogGeometry) return catalogGeometry;
    catalogGeometryDirty = false;
    catalogLayoutStats.geometryReads += 1;
    catalogLayoutStats.ownerDiscoveries += 1;
    const list = el.bookList.getBoundingClientRect();
    const catalog = el.catalogScroll.getBoundingClientRect();
    const anchor = el.catalogHeaderAnchor?.getBoundingClientRect();
    const topbarHeight = document.querySelector('.topbar')?.getBoundingClientRect().height || 0;
    const filtersHeight = document.querySelector('.filters')?.getBoundingClientRect().height || 0;
    const headerHeight = el.catalogHeaderViewport?.getBoundingClientRect().height || 0;
    const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
    const zoom = state.pageZoom || 1;
    const candidates = [el.catalogScroll, ...catalogAncestors];
    const isScroller = candidate => candidate instanceof Element && candidate !== document.body && candidate !== document.documentElement &&
      candidate.scrollHeight > candidate.clientHeight + 2 && ['auto', 'scroll', 'overlay', 'hidden'].includes(getComputedStyle(candidate).overflowY);
    let scroller = candidates.includes(lastCatalogScrollTarget) && isScroller(lastCatalogScrollTarget) ? lastCatalogScrollTarget : candidates.find(isScroller) || null;
    const scrollerRect = scroller ? (scroller === el.catalogScroll ? catalog : scroller.getBoundingClientRect()) : null;
    catalogGeometry = { scroller, listOffset: scroller ? list.top - scrollerRect.top + scroller.scrollTop : list.top + window.scrollY,
      viewportHeight: scroller ? Math.max(1, scroller.clientHeight) : Math.max(window.innerHeight, document.documentElement.clientHeight || 0),
      availableWidth: el.catalogScroll.clientWidth, rem, zoom, row: CATALOG_ROW_HEIGHT_REM * rem * zoom, gap: CATALOG_ROW_GAP_REM * rem * zoom,
      anchor, anchorScroll: el.catalogHeaderAnchor ? scrollPositionSnapshot(el.catalogHeaderAnchor) : null,
      catalogBottom: catalog.bottom, catalogScroll: scrollPositionSnapshot(el.catalogScroll), topbarHeight, filtersHeight, headerHeight };
    return catalogGeometry;
  }
  function catalogVirtualStep() {
    if (catalogGeometry && !catalogGeometryDirty) return { row: catalogGeometry.row, gap: catalogGeometry.gap };
    const rem = catalogGeometry?.rem || 16;
    return { row: CATALOG_ROW_HEIGHT_REM * rem * (state.pageZoom || 1), gap: CATALOG_ROW_GAP_REM * rem * (state.pageZoom || 1) };
  }
  function catalogViewportMetrics(geometry = readCatalogGeometry()) {
    if (!geometry) return { scroller: null, listOffset: 0, scrollTop: 0, viewportHeight: 1 };
    return { scroller: geometry.scroller, listOffset: geometry.listOffset, viewportHeight: geometry.viewportHeight,
      scrollTop: Math.max(0, (geometry.scroller ? geometry.scroller.scrollTop : window.scrollY) - geometry.listOffset) };
  }
  function renderCatalogVirtualWindow(generation = renderGeneration, previousRows = null) {
    if (generation !== renderGeneration) return;
    renderedCount = renderedBooks.length;
    catalogWindowStart = -1; catalogWindowEnd = -1;
    if (previousRows && renderedCount && catalogTopSpacer?.parentNode === el.bookList && catalogBottomSpacer?.parentNode === el.bookList) {
      // Keep both spacers and the old window intact until the new window is
      // ready. Read scroll position against the last displayed layout.
      requestCatalogLayout({ rows: true, sticky: true, previousRows });
    } else {
      const { row, gap } = catalogVirtualStep();
      catalogTopSpacer = node('div', 'catalog-virtual-spacer');
      catalogBottomSpacer = node('div', 'catalog-virtual-spacer');
      catalogTopSpacer.style.display = 'none';
      catalogBottomSpacer.style.height = `${Math.max(0, renderedCount * (row + gap) - gap)}px`;
      catalogRowNodes.clear();
      el.bookList.replaceChildren(catalogTopSpacer, catalogBottomSpacer);
      invalidateCatalogGeometry();
    }
    scheduleCatalogRestoreState();
  }
  function paintCatalogWindow() { requestCatalogLayout({ rows: true }); }
  function flushCatalogLayout(frameTime) {
    catalogLayoutFrame = 0;
    const work = catalogLayoutPending; catalogLayoutPending = {};
    if (catalogRestoreDisposed || !el.bookList?.isConnected) return;
    catalogLayoutStats.frames += 1;
    const geometry = readCatalogGeometry();
    if (!geometry) return;
    const metrics = catalogViewportMetrics(geometry);
    const restoring = catalogRestoreScroll !== null && !state.loading && !searchInProgress &&
      renderedBooks.length > 0 && catalogTopSpacer && el.bookList.contains(catalogTopSpacer);
    if (restoring) metrics.scrollTop = Math.min(Math.max(0, renderedBooks.length - 1), catalogRestoreScroll) * (geometry.row + geometry.gap);
    const grid = work.grid ? prepareCatalogGridTemplate(catalogRequestedColumns || renderedColumns, geometry) : null;
    const horizontalSource = catalogHorizontalSource || el.catalogScroll;
    const horizontal = horizontalSource.scrollLeft;
    const horizontalTarget = horizontalSource === el.catalogHeaderViewport ? el.catalogScroll : el.catalogHeaderViewport;
    const horizontalTargetPosition = horizontalTarget?.scrollLeft;
    const anchorDelta = geometry.anchorScroll ? scrollDisplacement(geometry.anchorScroll) : { x: 0, y: 0 };
    const catalogDelta = scrollDisplacement(geometry.catalogScroll);
    const anchor = geometry.anchor ? { top: geometry.anchor.top - anchorDelta.y, left: geometry.anchor.left - anchorDelta.x, width: geometry.anchor.width } : null;
    const stickyTop = geometry.topbarHeight + geometry.filtersHeight;
    const pin = anchor && anchor.top <= stickyTop && geometry.catalogBottom - catalogDelta.y > stickyTop + Math.max(geometry.headerHeight, 1);
    let plan = null;
    if ((work.rows || restoring) && renderedBooks.length && catalogTopSpacer && el.bookList.contains(catalogTopSpacer)) {
      const count = renderedBooks.length, step = geometry.row + geometry.gap;
      const visibleCount = Math.ceil(metrics.viewportHeight / step) + CATALOG_OVERSCAN * 2;
      const start = Math.max(0, Math.min(Math.max(0, count - visibleCount), Math.floor(metrics.scrollTop / step) - CATALOG_OVERSCAN));
      const end = Math.min(count, start + visibleCount);
      if (start !== catalogWindowStart || end !== catalogWindowEnd || geometry.row !== catalogWindowRowHeight) {
        const startedAt = searchDiagNow(), created = new Map();
        const retained = work.previousRows ? new Map() : null;
        if (retained) {
          const available = new Map();
          for (const [index, row] of catalogRowNodes) available.set(work.previousRows[index], row);
          for (let index = start; index < end; index++) {
            const book = renderedBooks[index], row = available.get(book);
            if (row) { retained.set(index, row); available.delete(book); }
          }
        }
        const existing = retained || catalogRowNodes;
        for (let index = start; index < end; index++) {
          if (!existing.has(index)) created.set(index, createBookRow(renderedBooks[index], renderedColumns, index));
        }
        plan = { count, start, end, step, created, retained, rowBuildMs: searchDiagNow() - startedAt };
      }
    }
    // No geometry reads below: shared styles, pinning, scroll and row DOM writes.
    if (grid) commitCatalogGridTemplate(grid);
    if (work.sticky || work.grid) {
      setStyleIfChanged(document.documentElement, '--topbar-height', `${geometry.topbarHeight}px`);
      setStyleIfChanged(document.documentElement, '--filters-height', `${geometry.filtersHeight}px`);
      if (geometry.headerHeight) setStyleIfChanged(document.documentElement, '--catalog-header-height', `${geometry.headerHeight}px`);
      const viewport = el.catalogHeaderViewport;
      if (viewport) {
        viewport.classList.toggle('pinned', Boolean(pin));
        for (const [property, value] of [['top', `${stickyTop}px`], ['left', `${anchor?.left || 0}px`], ['width', `${anchor?.width || 0}px`]]) {
          if (pin) setStyleIfChanged(viewport, property, value);
          else if (viewport.style.getPropertyValue(property)) viewport.style.removeProperty(property);
        }
      }
    }
    if (work.sync && el.catalogHeaderViewport) {
      if (horizontalTargetPosition !== horizontal) horizontalTarget.scrollLeft = horizontal;
    }
    catalogHorizontalSource = null;
    if (plan) {
      const { count, start, end, step, created, retained, rowBuildMs } = plan;
      const commitStartedAt = searchDiagNow();
      if (retained) {
        const keep = new Set(retained.values());
        for (const row of catalogRowNodes.values()) if (!keep.has(row)) row.remove();
        catalogRowNodes.clear();
        for (const [index, row] of retained) {
          if (row.dataset.renderedIndex !== String(index)) row.dataset.renderedIndex = String(index);
          catalogRowNodes.set(index, row);
        }
      }
      catalogWindowStart = start; catalogWindowEnd = end; catalogWindowRowHeight = geometry.row;
      catalogTopSpacer.style.display = start ? '' : 'none';
      catalogBottomSpacer.style.display = end < count ? '' : 'none';
      setStyleIfChanged(catalogTopSpacer, 'height', `${Math.max(0, start * step - (start ? geometry.gap : 0))}px`);
      setStyleIfChanged(catalogBottomSpacer, 'height', `${Math.max(0, (count - end) * step - (count > end ? geometry.gap : 0))}px`);
      reconcileVirtualRows(el.bookList, catalogRowNodes, start, end, index => created.get(index), catalogBottomSpacer);
      for (const row of catalogRowNodes.values()) {
        setStyleIfChanged(row, 'height', `${geometry.row}px`); setStyleIfChanged(row, 'min-height', `${geometry.row}px`); setStyleIfChanged(row, 'max-height', `${geometry.row}px`);
        row.style.boxSizing = 'border-box'; row.style.overflow = 'hidden';
      }
      catalogLayoutStats.rowCommits += 1; catalogLayoutStats.createdRows += created.size;
      const domCommitMs = searchDiagNow() - commitStartedAt;
      diagLog('catalog_virtual_window', { totalRows: count, start, end, scrollTop: metrics.scrollTop, viewportHeight: metrics.viewportHeight, scroller: geometry.scroller?.id || 'window' });
      scheduleCatalogRestoreState(250);
      recordFirstCatalogueRows({ resultRows: committedCatalogueView?.total ?? count, paintedRows: end - start, rowBuildMs, domCommitMs });
      const pending = pendingSearchPaint;
      if (pending) {
        const report = () => {
          if (pendingSearchPaint === pending) finishPendingSearchPaint(pending.generation, { rowBuildMs, domCommitMs, paintedRows: end - start });
        };
        // Synchronous replacement can finish between frames. Include the wait
        // for the first paint opportunity in the user's input-to-display timing.
        if (frameTime === undefined) requestAnimationFrame(report);
        else report();
      }
    }
    if (restoring) restoreCatalogueScrollIfNeeded(metrics, geometry);
    focusPendingCatalogRow();
  }
  function disposeCatalogLayout() {
    if (catalogLayoutFrame) cancelAnimationFrame(catalogLayoutFrame);
    catalogLayoutFrame = 0; catalogLayoutPending = {};
    catalogAncestorDisposers.splice(0).forEach(dispose => dispose());
    catalogLayoutObservers.splice(0).forEach(dispose => dispose());
    catalogAncestors = []; catalogGeometry = null; catalogGeometryDirty = true;
    catalogRequestedColumns = null; catalogHorizontalSource = null; lastCatalogScrollTarget = null;
    catalogLayoutBound = false; catalogObservedAncestorsDirty = true;
  }

  function recordFirstCatalogueRows(metrics) {
    if (appRunMode === 'background') return;
    if (catalogueStartupMetrics.firstRowsCommittedMs === null) {
      const elapsedMs = +(searchDiagNow() - catalogueStartupMetrics.startedAt).toFixed(3);
      catalogueStartupMetrics.firstRowsCommittedMs = elapsedMs;
      catalogueStartupMetrics.firstRows = metrics.resultRows;
      diagLog('catalogue_first_rows_committed', {
        elapsedMs, milestone: 'DOM-commit-in-animation-frame', ...metrics,
        mode: state.refreshSettings.showEditions === false ? 'flat' : 'grouped',
        catalogueBooks: combinedBooks().length, query: appliedSearchQuery
      });
    }
    const books = combinedBooks();
    // The first committed view can be empty before host loading completes.
    // Recheck once per later source snapshot, never for each scroll window.
    if (indexReleaseLastCommittedSource !== books) {
      indexReleaseLastCommittedSource = books;
      scheduleIndexReleaseMaintenance('after-first-view');
    }
  }

  function appendBookBatch(generation = renderGeneration) {
    // Compatibility for keyboard navigation and existing callers. The complete
    // logical list already exists; materialize the requested window instead.
    if (generation !== renderGeneration) return;
    paintCatalogWindow();
  }
  function updateAutomaticLoader() {
    el.showMore.classList.add('hidden');
    el.showMore.textContent = '';
    setCatalogLoadingStatus(searchInProgress);
  }
  function appendWhenNearBottom() { paintCatalogWindow(); }

  function renderCatalogHeader(columns) {
    const fragment = document.createDocumentFragment();
    columns.forEach(column => {
      const cell = node('div', 'column-header-cell');
      cell.dataset.columnKey = column.key;
      const button = node('button', `column-header${column.key === state.sortKey ? ' active' : ''}`, column.label);
      button.type = 'button'; button.dataset.sortKey = column.key;
      button.draggable = true;
      button.title = 'לחיצה למיון · גרירה לשינוי מיקום העמודה';
      if (column.key === state.sortKey) button.dataset.direction = state.sortDirection;
      button.setAttribute('aria-sort', column.key === state.sortKey ? (state.sortDirection === 'asc' ? 'ascending' : 'descending') : 'none');
      button.addEventListener('click', () => { if (!suppressSortClick) changeSort(column.key); });
      button.addEventListener('dragstart', event => beginColumnDrag(event, column.key));
      button.addEventListener('dragend', endColumnDrag);
      cell.addEventListener('dragover', event => markColumnDrop(event, cell));
      cell.addEventListener('dragleave', () => clearColumnDropMarks(cell));
      cell.addEventListener('drop', event => dropColumn(event, column.key));
      const resizer = node('span', 'column-resizer');
      resizer.title = `גרירה לשינוי רוחב · לחיצה כפולה להתאמה לתוכן`;
      resizer.addEventListener('pointerdown', event => beginColumnResize(event, column.key, cell));
      resizer.addEventListener('dblclick', event => { event.preventDefault(); event.stopPropagation(); autoFitColumn(column); });
      cell.append(button, resizer);
      fragment.append(cell);
    });
    const actionsHeader = node('span', 'actions-header');
    const selectAll = document.createElement('input');
    selectAll.type = 'checkbox'; selectAll.className = 'select-visible-books'; selectAll.title = 'בחירת כל הספרים הניתנים למחיקה';
    selectAll.addEventListener('change', () => { if (!holdingSearchView && !committedCatalogueView?.partial && !catalogSelection.pending) setCatalogSelection(catalogSelection.ids, selectAll.checked); });
    selectAll.setAttribute('aria-label', 'בחירת כל הספרים הניתנים למחיקה');
    actionsHeader.append(selectAll);
    fragment.append(actionsHeader);
    el.catalogHeader.style.setProperty('--catalog-columns', String(columns.length));
    el.bookList.style.setProperty('--catalog-columns', String(columns.length));
    applyCatalogGridTemplate(columns);
    el.catalogHeader.replaceChildren(fragment);
    updateCatalogSelectionHeader();
    syncCatalogHeader();
    scheduleStickyHeader();
  }

  function refreshCatalogColumns() {
    const columns = activeColumnsForCatalogue(combinedBooks());
    // Hiding the sort column really changes ordering; simple display/reorder
    // changes need only a new header and the current virtual rows.
    if (!columns.some(column => column.key === state.sortKey)) { render(); return; }
    const focused = catalogActiveElement()?.closest?.('[data-rendered-index]');
    if (focused && el.bookList.contains(focused)) pendingCatalogFocusIndex = Number(focused.dataset.renderedIndex);
    renderedColumns = columns;
    renderCatalogHeader(columns);
    renderCatalogVirtualWindow();
  }

  function defaultColumnWidth(key) {
    return ({ repository: 112, publisher: 168, title: 230, type: 94, author: 190, subject: 168, printingPlace: 138, printingYear: 112, extraTitles: 190, additionalAuthors: 190, additionalSubjects: 190, note: 230 })[key] || 156;
  }
  function minimumColumnWidth(key) {
    return ({ repository: 76, publisher: 96, title: 132, type: 64, author: 104, subject: 92, printingPlace: 84, printingYear: 76, extraTitles: 104, additionalAuthors: 104, additionalSubjects: 104, note: 120 })[key] || 84;
  }
  function autoFitColumn(column) {
    const longest = renderedBooks.slice(0, 5000).reduce((length, book) => Math.max(length, [...columnValue(book, column.key)].length), [...column.label].length);
    state.columnWidths[column.key] = Math.min(600, Math.max(70, Math.round(28 + longest * 7.2)));
    applyCatalogGridTemplate(renderedColumns); persistColumnWidths(); scheduleStickyHeader();
  }
  function prepareCatalogGridTemplate(columns, geometry) {
    if (!el.catalogHeader || !el.bookList || !columns?.length) return;
    const zoom = state.pageZoom || 1;
    const rootFontSize = geometry.rem;
    const actionsWidth = ACTIONS_COLUMN_BASE_WIDTH;
    const gap = 0.75 * rootFontSize * zoom;
    const horizontalPadding = 1.8 * rootFontSize * zoom;
    const availableWidth = Math.max(0, geometry.availableWidth - actionsWidth - gap * columns.length - horizontalPadding - 2);
    const desired = columns.map(column => (state.columnWidths[column.key] || defaultColumnWidth(column.key)) * zoom);
    const minimum = columns.map(column => Math.max(56, minimumColumnWidth(column.key) * zoom));
    const fitted = fitColumnWidths(desired, minimum, availableWidth);
    const pixelWidths = fitted.map(width => Math.floor(width));
    const template = pixelWidths.map(width => `${width}px`).join(' ');
    const totalWidth = pixelWidths.reduce((sum, width) => sum + width, 0) + actionsWidth + gap * columns.length + horizontalPadding + 2;
    return { template, actionsWidth, totalWidth };
  }
  function commitCatalogGridTemplate({ template, actionsWidth, totalWidth }) {
    for (const target of [el.catalogHeader, el.bookList]) {
      setStyleIfChanged(target, '--catalog-grid-template', template);
      setStyleIfChanged(target, '--catalog-actions-width', `${actionsWidth}px`);
      setStyleIfChanged(target, '--catalog-content-width', `${Math.ceil(totalWidth)}px`);
    }
  }
  function applyCatalogGridTemplate(columns = renderedColumns) {
    catalogRequestedColumns = columns;
    requestCatalogLayout({ grid: true, sticky: true, sync: true });
  }

  function setStyleIfChanged(element, property, value) {
    if (element.style.getPropertyValue(property) !== value) element.style.setProperty(property, value);
  }

  function fitColumnWidths(desiredWidths, minimumWidths, availableWidth) {
    const desired = desiredWidths.map((width, index) => Math.max(Number(minimumWidths[index]) || 0, Number(width) || 0));
    const minimum = minimumWidths.map(width => Math.max(0, Number(width) || 0));
    const desiredTotal = desired.reduce((sum, width) => sum + width, 0);
    if (desiredTotal <= availableWidth) return desired;
    const minimumTotal = minimum.reduce((sum, width) => sum + width, 0);
    if (minimumTotal >= availableWidth) return minimum;
    const ratio = (availableWidth - minimumTotal) / (desiredTotal - minimumTotal);
    return desired.map((width, index) => minimum[index] + (width - minimum[index]) * ratio);
  }

  // Retain display text only for a small recently visible working set. The
  // result snapshot clears this cache; width/order-only changes can reuse it.
  const visibleColumnCache = new Map();
  const VISIBLE_COLUMN_CACHE_MAX_ROWS = 128;
  const VISIBLE_COLUMN_CACHE_MAX_BYTES = 1024 * 1024;
  let visibleColumnCacheBytes = 0;
  function clearVisibleColumnValues() { visibleColumnCache.clear(); visibleColumnCacheBytes = 0; }
  function visibleColumnValue(book, key) {
    let entry = visibleColumnCache.get(book);
    if (entry?.values.has(key)) {
      visibleColumnCache.delete(book); visibleColumnCache.set(book, entry); catalogMemoryBudget.touch('view:visible');
      return entry.values.get(key);
    }
    const value = columnValue(book, key);
    const bytes = 64 + key.length * 2 + String(value).length * 2;
    if (bytes > VISIBLE_COLUMN_CACHE_MAX_BYTES) return value;
    if (!entry) { entry = { values: new Map(), bytes: 128 }; visibleColumnCache.set(book, entry); visibleColumnCacheBytes += 128; }
    entry.values.set(key, value); entry.bytes += bytes; visibleColumnCacheBytes += bytes;
    scheduleCatalogMemorySync();
    while (visibleColumnCache.size > VISIBLE_COLUMN_CACHE_MAX_ROWS || visibleColumnCacheBytes > VISIBLE_COLUMN_CACHE_MAX_BYTES) {
      const oldest = visibleColumnCache.keys().next().value;
      visibleColumnCacheBytes -= visibleColumnCache.get(oldest).bytes; visibleColumnCache.delete(oldest);
    }
    return value;
  }

  function createBookRow(book, columns, renderedIndex = -1) {
    const row = document.createElement('article');
    row.className = 'book-row';
    row.dataset.source = book.catalogSource;
    row.dataset.renderedIndex = String(renderedIndex);
    const canTryOpen = book.catalogSource === 'otzaria' || Boolean(book.bookUid) || Boolean(externalIdentityFromBook(book));
    const canCopySerial = hasSerialNumber(book);
    const customLink = safeHttpUrl(book.openLink);
    const interactive = !book._personalFolderPlaceholder && (Boolean(book._editionGroup?.length > 1) || Boolean(customLink) || canTryOpen || canCopySerial);
    row.dataset.openable = String(interactive);
    row.tabIndex = 0;
    const recordIds = deletableRecordIds(book);
    row._catalogRecordIds = recordIds;
    if (interactive) {
      if (!canTryOpen && !customLink && canCopySerial) row.title = 'העתקת המספר הסידורי';
      row.addEventListener('click', () => activateCatalogEntry(book, row, canTryOpen, customLink));
      row.addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); activateCatalogEntry(book, row, canTryOpen, customLink); } });
    }
    row.addEventListener('keydown', event => {
      if (event.key !== ' ' || event.target !== row || !recordIds.length) return;
      event.preventDefault();
      setCatalogSelection(recordIds, !recordIds.every(id => state.selectedManualIds.has(id)));
    });
    columns.forEach(column => {
      const value = visibleColumnValue(book, column.key);
      const className = column.key === 'title' ? 'book-title' : (column.key === 'repository' ? 'source-label' : 'catalog-value');
      const cell = node('div', className);
      if (value && !['author', 'subject', 'additionalSubjects'].includes(column.key)) cell.title = String(value);
      if (column.key === 'repository' && value) {
        const repositoryNames = String(value).split(/\n/).map(name => name.trim()).filter(Boolean);
        cell.title = repositoryNames.join('\\n');
        repositoryNames.forEach(name => {
          const line = node('span', 'repository-name-line', name);
          line.title = name;
          cell.append(line);
        });
      } else if (column.key === 'author' && value) {
        const authorButton = node('button', 'author-link', value);
        authorButton.type = 'button';
        authorButton.dataset.author = value;
        setBookHoverDetails(authorButton, book, 'authors', value);
        authorButton.setAttribute('aria-label', `הצגת כל ספרי ${value}`);
        cell.append(authorButton);
      } else if ((column.key === 'subject' || column.key === 'additionalSubjects') && value) {
        const topics = splitTopics(book.topics);
        const visibleTopics = column.key === 'subject' ? topics.slice(0, 1) : topics.slice(1);
        visibleTopics.forEach((topic, index) => {
          if (index) cell.append(document.createTextNode(', '));
          const topicButton = node('button', 'topic-link', topic);
          topicButton.type = 'button';
          topicButton.dataset.topic = topic;
          setBookHoverDetails(topicButton, book, 'topics', topic);
          topicButton.setAttribute('aria-label', `הצגת כל הספרים בנושא ${topic}`);
          cell.append(topicButton);
        });
      } else {
        cell.textContent = value || '—';
        if (column.key === 'title' && book._editionGroup?.length > 1) cell.append(node('span', 'edition-count', `${book._editionGroup.length} ${book._editionKind === 'author-title-set' ? 'ספרים' : 'מהדורות'}`));
      }
      row.append(cell);
    });
    {
      const actions = node('div', 'row-actions');
      if (recordIds.length) {
        const selector = document.createElement('input');
        selector.type = 'checkbox'; selector.className = 'row-selector'; selector.checked = recordIds.every(id => state.selectedManualIds.has(id)); selector.indeterminate = !selector.checked && recordIds.some(id => state.selectedManualIds.has(id)); selector.title = 'בחירת הספר למחיקה';
        selector.addEventListener('click', event => event.stopPropagation());
        selector.addEventListener('change', () => setCatalogSelection(recordIds, selector.checked));
        actions.append(selector);
      }
      const detailsSource = book._baseBook || book;
      if (isHebrewBooksBook(book)) {
        if (hebrewBooksPluginInstalled) {
          actions.append(actionButton('ⓘ', 'פרטים נוספים ותצוגה מקדימה', () => openBookDetails(book)));
        } else {
          actions.append(actionButton('⬇', 'הורדת הספר', () => downloadHebrewBooksBook(book), 'download-button'));
        }
      } else if (book.catalogSource === 'otzaria' && ['library', 'user'].includes(clean(detailsSource.source).toLowerCase())) {
        actions.append(actionButton('ⓘ', 'פרטים נוספים ותצוגה מקדימה', () => openBookDetails(book)));
      } else if (book.catalogSource === 'manual') {
        actions.append(actionButton('🗑', 'מחיקת הספר', () => deleteManualBook(book), 'delete-button'));
      }
      const edit = actionButton('✎', book.catalogSource === 'manual' ? 'עריכת הספר' : 'הוספת מידע אישי לספר', () => openEditor(book));
      actions.append(edit);
      row.append(actions);
    }
    return row;
  }

  function beginColumnResize(event, key, header) {
    event.preventDefault(); event.stopPropagation();
    activeColumnResizeCleanup?.();
    suppressSortClick = true;
    const zoom = state.pageZoom || 1;
    const startX = event.clientX, startWidth = header.getBoundingClientRect().width / zoom;
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch (_) { /* optional */ }
    const move = moveEvent => {
      state.columnWidths[key] = resizedColumnWidth(startWidth, (moveEvent.clientX - startX) / zoom);
      // Pointer events update only the model; the shared frame applies the
      // latest width after reading geometry once, even during rapid dragging.
      applyCatalogGridTemplate(renderedColumns);
    };
    const stop = () => {
      window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', stop); window.removeEventListener('pointercancel', stop);
      activeColumnResizeCleanup = null;
      persistColumnWidths(); setTimeout(() => { suppressSortClick = false; }, 0);
    };
    activeColumnResizeCleanup = stop;
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', stop); window.addEventListener('pointercancel', stop);
  }
  function resizedColumnWidth(startWidth, deltaX) { return Math.round(Math.min(600, Math.max(70, startWidth - deltaX))); }

  function deletableRecordId(book) { return clean(book?.catalogSource === 'manual' ? book.uid : book?._overlayUid); }
  function deletableRecordIds(book) { return [...new Set((book?._editionGroup || [book]).map(deletableRecordId).filter(Boolean))]; }
  let catalogSelection = { source: null, ids: new Set(), selectedCount: 0 };
  let manualSelectionIds = { source: null, count: -1, ids: new Set() };
  function validManualSelectionIds() {
    if (manualSelectionIds.source !== state.manualBooks || manualSelectionIds.count !== state.manualBooks.length) {
      manualSelectionIds = { source: state.manualBooks, count: state.manualBooks.length, ids: new Set(state.manualBooks.map(book => book.uid)) };
      state.selectedManualIds.forEach(id => { if (!manualSelectionIds.ids.has(id)) state.selectedManualIds.delete(id); });
    }
    return manualSelectionIds.ids;
  }
  function prepareCatalogSelection() {
    const valid = validManualSelectionIds();
    if (catalogSelection.source === renderedBooks && catalogSelection.validIds === valid) return;
    const selection = catalogSelection = { source: renderedBooks, validIds: valid, ids: new Set(), selectedCount: 0, pending: false };
    if (!valid.size || !renderedBooks.length) return;
    const rows = renderedBooks;
    let row = 0, member = 0;
    function advance() {
      const budget = selection.pending ? 2048 : 64;
      if (catalogSelection !== selection || renderedBooks !== rows) return;
      for (let work = 0; row < rows.length && selection.ids.size < valid.size; work++) {
        const editions = rows[row]._editionGroup;
        const id = deletableRecordId(editions ? editions[member] : rows[row]);
        if (id && valid.has(id)) selection.ids.add(id);
        if (!editions || ++member >= editions.length) { row++; member = 0; }
        if (work + 1 === budget && row < rows.length && selection.ids.size < valid.size) {
          selection.pending = true;
          setTimeout(advance, 0);
          return;
        }
      }
      selection.selectedCount = 0;
      for (const id of state.selectedManualIds) if (selection.ids.has(id)) selection.selectedCount++;
      if (selection.pending) {
        selection.pending = false;
        updateCatalogSelectionHeader();
      }
    }
    advance();
  }
  function setCatalogSelection(ids, selected) {
    const valid = validManualSelectionIds();
    for (const id of ids) {
      if (!valid.has(id)) continue;
      const wasSelected = state.selectedManualIds.has(id);
      if (wasSelected === selected) continue;
      if (selected) state.selectedManualIds.add(id);
      else state.selectedManualIds.delete(id);
      if (catalogSelection.ids.has(id)) catalogSelection.selectedCount += selected ? 1 : -1;
    }
    updateVisibleSelectionControls();
    updateCatalogSelectionHeader();
    updateBulkActions();
  }
  function updateVisibleSelectionControls() {
    for (const row of catalogRowNodes.values()) {
      const ids = row._catalogRecordIds || [];
      const selector = row.querySelector('.row-selector');
      if (!selector) continue;
      selector.checked = ids.length > 0 && ids.every(id => state.selectedManualIds.has(id));
      selector.indeterminate = !selector.checked && ids.some(id => state.selectedManualIds.has(id));
    }
  }
  function updateCatalogSelectionHeader() {
    const selectAll = el.catalogHeader?.querySelector('.select-visible-books');
    if (!selectAll) return;
    selectAll.checked = !catalogSelection.pending && catalogSelection.ids.size > 0 && catalogSelection.selectedCount === catalogSelection.ids.size;
    selectAll.indeterminate = !catalogSelection.pending && catalogSelection.selectedCount > 0 && !selectAll.checked;
    selectAll.inert = holdingSearchView;
    selectAll.disabled = Boolean(committedCatalogueView?.partial || catalogSelection.pending || catalogSelection.ids.size === 0);
  }
  function updateBulkActions() {
    validManualSelectionIds();
    const count = state.selectedManualIds.size;
    el.bulkActions.classList.toggle('hidden', count === 0);
    el.selectedCount.textContent = `${count.toLocaleString('he-IL')} ספרים נבחרו`;
  }
  function clearBookSelection() {
    state.selectedManualIds.clear();
    catalogSelection.selectedCount = 0;
    updateVisibleSelectionControls(); updateCatalogSelectionHeader(); updateBulkActions();
  }
  async function deleteSelectedBooks() {
    if (manualWriteBlockedByExcel()) return;
    const ids = new Set(state.selectedManualIds);
    if (!ids.size) return;
    let confirmed = false;
    const message = `למחוק ${ids.size.toLocaleString('he-IL')} רשומות שנבחרו? בספרי אוצריא יימחק רק המידע האישי שנוסף בתוסף.`;
    try {
      const value = unwrap(await sdkCall('ui.showWarning', { title: 'מחיקת ספרים', content: message, subtitle: 'לא ניתן לבטל את המחיקה לאחר אישורה.' }));
      confirmed = value === true || value?.confirmed === true;
    } catch (_) { confirmed = window.confirm(message); }
    if (!confirmed || manualWriteBlockedByExcel()) return;
    const next = state.manualBooks.filter(book => !ids.has(book.uid));
    try { await persistManualBooks(next); state.manualBooks = next; invalidateCatalogDerivedData(); state.selectedManualIds.clear(); rebuildTypeFilter(); resetAndRender(); showNotice(`${ids.size.toLocaleString('he-IL')} רשומות נמחקו.`); }
    catch (error) { showNotice(error.manualMessage || 'מחיקת הרשומות נכשלה.', true); }
  }

  async function activateBook(book, row, canTryOpen, customLink = safeHttpUrl(book.openLink)) {
    const rawProvider = clean(book?.external?.provider).toLowerCase();
    const repository = normalizeText(book?.repository).replace(/[\s_-]/g, '');
    const sourceLink = safeHttpUrl(book?.openLink);
    const hebrewBooksId = clean(book?.external?.id || book?.serialNumber)
      || (sourceLink.match(/hebrewbooks\.org\/(?:pdfpager\.aspx\?req=)?(\d+)/i) || [])[1]
      || (sourceLink.match(/[?&](?:sfid|req)=(\d+)/i) || [])[1]
      || '';
    const provider = rawProvider || (/(?:hebrewbooks|היברובוקס|הברובוקס)/i.test(repository) || /hebrewbooks\.org/i.test(sourceLink) ? 'hebrewbooks' : '');
    // Force HebrewBooks links to the beta reader, even when the source record
    // has a legacy URL and does not carry external.provider metadata.
    if (provider === 'hebrewbooks' && hebrewBooksId) {
      customLink = `https://beta.hebrewbooks.org/reader/reader.aspx?sfid=${encodeURIComponent(hebrewBooksId)}`;
    }
    if (provider === 'otzar') {
      // Prefer the host SDK path introduced by the Otzaria commit: the app
      // decides whether the desktop program is installed and the book exists
      // locally, and opens it inside the desktop program when possible.
      // Only if that path is unavailable or declines the request do we try
      // compatibility fallbacks for older Otzaria builds.
      const externalId = externalIdFromBook(book);
      if (externalId !== null && externalId !== '') {
        try {
          const nativeOpened = unwrap(await sdkCall('reader.openBook', {
            external: { provider: 'otzar', id: externalId },
            index: 0
          }));
          if (nativeOpened === true) { hideNotice(); return; }
          console.warn('[book-catalog] native Otzar open returned false; trying compatibility fallbacks', { externalId });
        } catch (error) {
          console.warn('[book-catalog] native Otzar open failed; trying compatibility fallbacks', error);
        }
      }
      // Optional bridge used by some host builds.
      const localId = numericId(book?.external?.id || book?.serialNumber);
      if (localId !== null) {
        try {
          const openedLocally = unwrap(await sdkCall('app.openOtzarLocal', { bookId: localId }));
          if (openedLocally === true || openedLocally?.opened === true) { hideNotice(); return; }
        } catch (error) {
          console.debug('[book-catalog] optional local Otzar bridge unavailable', error);
        }
      }
      const web = openingLink(book);
      if (web) {
        try {
          const opened = unwrap(await sdkCall('app.openUrl', { url: web }));
          if (opened === true || opened?.opened === true || opened?.success === true) { hideNotice(); return; }
        } catch (error) { console.warn('[book-catalog] Otzar web fallback failed', error); }
      }
    }
    if (provider === 'responsa') {
      if (await openResponsaBook(book)) return;
    }
    if (provider === 'hebrewbooks' && hebrewBooksId && window.Otzaria && typeof window.Otzaria.call === 'function') {
      try {
        const pageMatch = String(sourceLink || '').match(/[?&](?:page|pg)=(\d+)/i);
        const page = Math.max(1, Number(book?.page || pageMatch?.[1] || 1) || 1);
        const result = unwrap(await window.Otzaria.call('plugin.openOther', {
          pluginId: 'com.otzaria.hebrewbooks',
          param: { book: String(hebrewBooksId), page }
        }));
        if (result === true || result?.opened === true || result?.success === true) { hideNotice(); return; }
      } catch (error) {
        // HebrewBooks plugin may not be installed; fall through to browser.
        console.debug('[book-catalog] HebrewBooks plugin open unavailable; using browser fallback', error);
      }
    }
    if (customLink) {
      try {
        const opened = unwrap(await sdkCall('app.openUrl', { url: customLink }));
        if (opened === true || opened?.opened === true || opened?.success === true) { hideNotice(); return; }
      } catch (error) { console.warn('[book-catalog] primary browser link open failed', error); }

      // HebrewBooks: if opening the beta reader is declined or fails, retry the
      // equivalent regular-site reader URL through the exact same SDK call.
      // This keeps the user's existing fallback behavior without changing the
      // host's confirmation/security policy.
      if (provider === 'hebrewbooks' && hebrewBooksId && /(^|\.)beta\.hebrewbooks\.org\//i.test(customLink)) {
        const regularLink = `https://hebrewbooks.org/reader/reader.aspx?sfid=${encodeURIComponent(hebrewBooksId)}`;
        try {
          const openedRegular = unwrap(await sdkCall('app.openUrl', { url: regularLink }));
          if (openedRegular === true || openedRegular?.opened === true || openedRegular?.success === true) { hideNotice(); return; }
        } catch (error) { console.warn('[book-catalog] regular HebrewBooks fallback failed', error); }
      }
    }
    if (canTryOpen && await openHostBook(book, row)) return;
    if (hasSerialNumber(book)) {
      try {
        await copyText(String(book.serialNumber));
        showNotice(`המספר הסידורי ${book.serialNumber} הועתק ללוח.`);
        return;
      } catch (error) { console.warn('[book-catalog] clipboard write failed', error); }
    }
    showNotice(`לא ניתן לפתוח את הספר „${book.title}”.`, true);
  }

  async function openResponsaBook(book) {
    const key = clean(book?.external?.id || book?.serialNumber);
    if (!key) return false;
    const base = await findResponsaService();
    if (!base) return false;
    try {
      const result = await responsaRequest(base, 'POST', '/book/open', { key, notify: true }, 100000);
      showNotice(result?.message || `„${book.title}” נפתח בבר אילן.`);
      return result?.ok === true;
    } catch (error) {
      showNotice(clean(error?.message) || `לא ניתן לפתוח את „${book.title}” בבר אילן.`, true);
      return false;
    }
  }

  async function openHostBook(book, row) {
    if (row.dataset.opening === 'true') return true;
    row.dataset.opening = 'true';
    try {
      const identity = await resolveSafeIdentity(book);
      if (!identity) throw new Error('לא נמצאה זהות ספר קנונית וחד־משמעית');
      const opened = unwrap(await sdkCall('reader.openBook', { ...identity, index: 0 }));
      if (opened !== true) throw new Error('אוצריא דחתה את זהות הספר כדי למנוע פתיחת ספר שגוי');
      hideNotice();
      return true;
    } catch (error) {
      console.error('[book-catalog] open failed', error);
      return false;
    } finally { delete row.dataset.opening; }
  }

  async function resolveSafeIdentity(book) {
    if (book.bookUid) return { bookUid: book.bookUid };
    const externalIdentity = externalIdentityFromBook(book);
    if (externalIdentity) return externalIdentity;
    if (!book.type || !['library', 'user', 'external'].includes(book.source)) return null;
    const candidate = bookIdentity(book);
    try {
      const resolved = unwrap(await sdkCall('library.resolveBooks', { items: [candidate] }));
      const canonical = Array.isArray(resolved) ? resolved[0] : null;
      if (!canonical) return null;
      if (canonical.bookUid) return { bookUid: canonical.bookUid };
      if (canonical.id == null || !canonical.bookId || !canonical.type || !canonical.source) return null;
      return { id: canonical.id, bookId: canonical.bookId, type: canonical.type, source: canonical.source };
    } catch (error) {
      console.warn('[book-catalog] canonical identity resolution failed', error);
      return null;
    }
  }

  function openEditor(book) {
    el.bookForm?.querySelector?.('[data-save-error]')?.remove();
    const isHost = book && book.catalogSource !== 'manual';
    el.dialogTitle.textContent = isHost ? 'הוספת מידע אישי לספר אוצריא' : (book ? 'עריכת ספר ידני' : 'הוספת ספר ידני');
    el.editId.value = isHost ? (book._overlayUid || '') : (book?.uid || '');
    el.editTargetUid.value = isHost ? hostIdentityKey(book._baseBook || book) : '';
    el.manualTitle.value = book?.title || '';
    el.manualPath.value = book?.path || '';
    el.manualType.value = book?.type || '';
    el.manualNote.value = book?.note || '';
    el.manualAuthor.value = book?.author || '';
    const [subject, ...additionalSubjects] = splitTopics(book?.topics);
    el.manualSubject.value = subject || '';
    el.manualAdditionalSubjects.value = additionalSubjects.join(', ');
    el.manualRepository.value = book?.repository || '';
    el.manualPublisher.value = book?.publisher || '';
    el.manualPrintingPlace.value = book?.printingPlace || '';
    el.manualPrintingYear.value = book?.printingYear || '';
    el.manualExtraTitles.value = book?.extraTitles || '';
    el.manualAdditionalAuthors.value = book?.additionalAuthors || '';
    el.manualSerialNumber.value = book?.serialNumber ?? '';
    el.manualOpenLink.value = book?.openLink || '';
    el.manualOpenLink.placeholder = openingLink(book) || 'https://...';
    editorDirty = false;
    setEditorUnsavedFlag(false);
    if (typeof el.bookDialog.showModal === 'function') el.bookDialog.showModal();
    else el.bookDialog.setAttribute('open', '');
    el.manualTitle.focus();
  }

  function filterRelatedBooks(source) {
    const list = source || [];
    const snapshot = combinedBooks();
    if (relatedFilterCacheSnapshot !== snapshot) {
      relatedFilterCache.clear(); relatedFilterCacheBytes = 0;
      relatedFilterCacheSnapshot = snapshot;
    }
    const cacheKey = relatedFilterCacheKey(list);
    if (relatedFilterCache.has(cacheKey)) {
      const cached = relatedFilterCache.get(cacheKey);
      relatedFilterCache.delete(cacheKey); relatedFilterCache.set(cacheKey, cached); catalogMemoryBudget.touch('related:filtered');
      return cached.books;
    }
    const query = parseAdvancedQuery(appliedSearchQuery);
    const selectedTypes = getSelectedBookTypesSet();
    const hidden = ensureHiddenRepositoriesSet();
    if (!hidden.size && !selectedTypes.size && !query.clauses.length) return list;
    const result = list.filter(book => (!hidden.size || repositoryIsVisible(book, hidden)) &&
      (!selectedTypes.size || selectedTypes.has(book.type)) && (!query.clauses.length || matchesAdvancedQuery(book, query)));
    // Estimate the owned array/reference storage, not the shared catalogue
    // records. Entries from an old catalogue snapshot are discarded above.
    const bytes = 64 + cacheKey.length * 2 + result.length * 8;
    if (bytes <= RELATED_FILTER_CACHE_MAX_BYTES) {
      relatedFilterCache.set(cacheKey, { books: result, bytes });
      relatedFilterCacheBytes += bytes;
      scheduleCatalogMemorySync();
      while (relatedFilterCache.size > 40 || relatedFilterCacheBytes > RELATED_FILTER_CACHE_MAX_BYTES) {
        const key = relatedFilterCache.keys().next().value;
        relatedFilterCacheBytes -= relatedFilterCache.get(key).bytes;
        relatedFilterCache.delete(key);
      }
    }
    return result;
  }

  function scheduleRelatedIndexAfterDialog(kind, books) {
    if (!state.refreshSettings.indexesEnabled || state.refreshSettings.indexes?.[kind] === false || pluginSuspended || derivedIndexBuilds.has(kind)) return;
    setTimeout(() => {
      if (books !== combinedBooks() || pluginSuspended || searchInProgress || catalogRefreshInProgress ||
          !state.refreshSettings.indexesEnabled || state.refreshSettings.indexes?.[kind] === false) return;
      void buildAndPersistDerivedIndex(kind, { optional: true, priority: 40 }).catch(error =>
        diagLog('related_index_post_dialog_failed', { index: kind, message: String(error?.message || error) }));
    }, 0);
  }

  async function openAuthorDialog(author) {
    const diagStartedAt = searchDiagNow();
    disposeRelatedBooks(el.authorBookList);
    const generation = ++authorDialogGeneration;
    authorDialogBooks = [];
    el.authorTitle.textContent = `${author} — מכין רשימה מהאינדקס…`;
    el.authorBookList.replaceChildren(node('div', 'related-index-loading', 'טוען מהאינדקס…'));
    renderAuthorMeta(author, [], null, true);
    if (typeof el.authorDialog.showModal === 'function') el.authorDialog.showModal();
    else el.authorDialog.setAttribute('open', '');

    const index = await ensureRelatedIndex('authors');
    if (generation !== authorDialogGeneration) return;
    const lookupStartedAt = searchDiagNow();
    const indexedBooks = index ? index.get(normalizeAuthorKey(author))?.books || [] : await findBooksForAuthorDirect(author, generation);
    const lookupMs = searchDiagNow() - lookupStartedAt;
    const filterStartedAt = searchDiagNow();
    const books = filterRelatedBooks(indexedBooks);
    diagLog('related_dialog_results', { index: 'authors', value: clean(author), indexedBooks: indexedBooks.length, resultBooks: books.length, lookupMs: +lookupMs.toFixed(3), filterMs: +(searchDiagNow() - filterStartedAt).toFixed(3), elapsedMs: +(searchDiagNow() - diagStartedAt).toFixed(3) });
    if (generation !== authorDialogGeneration) return;
    authorDialogBooks = books;
    el.authorTitle.textContent = `${author} — ${books.length.toLocaleString('he-IL')} ספרים`;
    renderAuthorMeta(author, books, null, true);
    const listRenderStartedAt = searchDiagNow();
    renderRelatedBooks(el.authorBookList, books);
    if (!index) scheduleRelatedIndexAfterDialog('authors', combinedBooks());
    const listRenderMs = searchDiagNow() - listRenderStartedAt;
    const biographyStartedAt = searchDiagNow();
    const biography = await loadAuthorBiography(author);
    const biographyMs = searchDiagNow() - biographyStartedAt;
    if (generation !== authorDialogGeneration) return;
    renderAuthorMeta(author, books, biography, false);
    diagLog('related_dialog_render_complete', { index: 'authors', resultBooks: books.length, listRenderMs: +listRenderMs.toFixed(3), biographyMs: +biographyMs.toFixed(3), totalMs: +(searchDiagNow() - diagStartedAt).toFixed(3) });
  }

  function clearAuthorDialog() {
    authorDialogGeneration += 1;
    authorDialogBooks = [];
    disposeRelatedBooks(el.authorBookList);
    el.authorMeta?.replaceChildren();
    hideHoverInfoTooltip();
  }
  function closeAuthorDialog() {
    clearAuthorDialog();
    if (typeof el.authorDialog.close === 'function') el.authorDialog.close();
    else el.authorDialog.removeAttribute('open');
  }

  async function openTopicDialog(topic) {
    const diagStartedAt = searchDiagNow();
    disposeRelatedBooks(el.topicBookList);
    const generation = ++topicDialogGeneration;
    topicDialogBooks = [];
    el.topicTitle.textContent = `${topic} — מכין רשימה מהאינדקס…`;
    el.topicBookList.replaceChildren(node('div', 'related-index-loading', 'טוען מהאינדקס…'));
    if (typeof el.topicDialog.showModal === 'function') el.topicDialog.showModal();
    else el.topicDialog.setAttribute('open', '');

    const index = await ensureRelatedIndex('topics');
    if (generation !== topicDialogGeneration) return;
    const lookupStartedAt = searchDiagNow();
    const indexedBooks = index ? index.get(canonicalTopicKey(topic))?.books || [] : await findBooksForTopicDirect(topic, generation);
    const lookupMs = searchDiagNow() - lookupStartedAt;
    const filterStartedAt = searchDiagNow();
    const books = filterRelatedBooks(indexedBooks);
    diagLog('related_dialog_results', { index: 'topics', value: clean(topic), indexedBooks: indexedBooks.length, resultBooks: books.length, lookupMs: +lookupMs.toFixed(3), filterMs: +(searchDiagNow() - filterStartedAt).toFixed(3), elapsedMs: +(searchDiagNow() - diagStartedAt).toFixed(3) });
    if (generation !== topicDialogGeneration) return;
    topicDialogBooks = books;
    el.topicTitle.textContent = `${topic} — ${books.length.toLocaleString('he-IL')} ספרים`;
    const listRenderStartedAt = searchDiagNow();
    renderRelatedBooks(el.topicBookList, books);
    if (!index) scheduleRelatedIndexAfterDialog('topics', combinedBooks());
    diagLog('related_dialog_render_complete', { index: 'topics', resultBooks: books.length, listRenderMs: +(searchDiagNow() - listRenderStartedAt).toFixed(3), totalMs: +(searchDiagNow() - diagStartedAt).toFixed(3) });
  }

  function sortBooksForTopic(books, topic) {
    const normalizedTopic = canonicalTopicKey(topic);
    return sortBookList([...(books || [])], 'title', 'asc').sort((left, right) => {
      const leftMatches = normalizedTopic && normalizeText(left?.title).startsWith(normalizedTopic) ? 1 : 0;
      const rightMatches = normalizedTopic && normalizeText(right?.title).startsWith(normalizedTopic) ? 1 : 0;
      return rightMatches - leftMatches;
    });
  }

  function clearTopicDialog() {
    topicDialogGeneration += 1;
    topicDialogBooks = [];
    disposeRelatedBooks(el.topicBookList);
    hideHoverInfoTooltip();
  }
  function closeTopicDialog() {
    clearTopicDialog();
    if (typeof el.topicDialog.close === 'function') el.topicDialog.close();
    else el.topicDialog.removeAttribute('open');
  }

  function openEditionDialog(book) {
    editionDialogBooks = [...(book?._editionGroup || [book])];
    if (appliedSearchQuery && editionDialogBooks.length > 1) {
      const query = parseAdvancedQuery(appliedSearchQuery), hits = [], rest = [];
      for (const edition of editionDialogBooks) (matchesAdvancedQuery(edition, query) ? hits : rest).push(edition);
      editionDialogBooks = hits.concat(rest);
    }
    const countLabel = book?._editionKind === 'author-title-set' ? 'ספרים' : 'מהדורות';
    el.editionTitle.textContent = `${bookDisplayTitle(book) || 'מהדורות הספר'} — ${editionDialogBooks.length.toLocaleString('he-IL')} ${countLabel}`;
    const authorTitle = editionAuthorValue(editionDialogBooks);
    el.editionAuthorTitle.textContent = authorTitle ? `מאת ${authorTitle}` : '';
    el.editionAuthorTitle.classList.toggle('hidden', !authorTitle);
    if (typeof el.editionDialog.showModal === 'function') {
      if (!el.editionDialog.open) el.editionDialog.showModal();
    } else el.editionDialog.setAttribute('open', '');
    renderEditionDialog(editionDialogBooks);
  }

  function renderEditionDialog(editions) {
    const allColumns = renderedColumns.filter(column => !['title', 'author'].includes(column.key) && !['שם הספר', 'שם המחבר'].includes(clean(column.label)));
    // Metadata that is identical in every edition belongs in the fixed heading, not repeated in each row.
    const commonColumns = allColumns.filter(column => {
      // Only subjects/additional subjects may be inferred as shared when some editions omit them.
      if (!['subject', 'additionalSubjects'].includes(column.key)) return false;
      const values = editions.map(book => clean(columnValue(book, column.key)));
      const populated = [...new Set(values.filter(Boolean))];
      return values.length > 1 && populated.length === 1;
    });
    const commonKeys = new Set(commonColumns.map(column => column.key));
    const columns = allColumns.filter(column => !commonKeys.has(column.key));
    const commonMeta = document.createElement('div');
    commonMeta.className = 'edition-common-meta-grid';
    commonColumns.forEach(column => {
      const field = document.createElement('div');
      field.className = 'edition-common-meta-field';
      field.append(node('span', 'edition-common-meta-label', column.label), node('span', 'edition-common-meta-value', columnValue(editions[0], column.key)));
      commonMeta.append(field);
    });
    el.editionCommonMeta.replaceChildren(commonMeta);
    el.editionCommonMeta.classList.toggle('hidden', commonColumns.length === 0);

    const availableWidth = Math.max(320, Math.min(window.innerWidth * 0.84, 1450));
    const actionWidth = 26;
    const desiredWidths = columns.map(column => Math.max(62, Number(state.columnWidths[column.key] || defaultColumnWidth(column.key))));
    const usableWidth = Math.max(200, availableWidth - actionWidth - 28 - Math.max(0, columns.length - 1) * 5);
    const desiredTotal = desiredWidths.reduce((sum, width) => sum + width, 0);
    const gridTemplate = desiredWidths.map(width => `minmax(0, ${width / desiredTotal}fr)`).concat([`${actionWidth}px`]).join(' ');
    const header = node('div', 'edition-table-header');
    header.style.gridTemplateColumns = gridTemplate;
    columns.forEach(column => header.append(node('div', 'edition-table-header-cell', column.label)));
    header.append(node('div', 'edition-table-actions-header', 'פעולות'));

    const renderEditionRow = (book, index) => {
      const item = node('div', 'book-row edition-table-row');
      item.style.gridTemplateColumns = gridTemplate;
      item.dataset.relatedBookIndex = String(index);
      item.tabIndex = 0;
      item.setAttribute('role', 'button');
      item.setAttribute('aria-label', `${bookDisplayTitle(book) || 'מהדורה'} — ${repositoryLabel(book)}`);
      columns.forEach(column => {
        const cell = node('div', column.key === 'repository' ? 'book-cell edition-table-cell source-label' : 'book-cell edition-table-cell');
        const value = columnValue({ ...book, _editionGroup: [book] }, column.key);
        if (column.key === 'repository' && value) {
          String(value).split(/\n/).map(name => name.trim()).filter(Boolean).forEach(name => {
            const line = node('span', 'repository-name-line', name);
            cell.append(line);
          });
        } else if (column.key === 'author' && value) {
          const authorButton = node('button', 'author-link', value);
          authorButton.type = 'button'; authorButton.dataset.author = value; setBookHoverDetails(authorButton, book, 'authors', value);
          authorButton.setAttribute('aria-label', `הצגת כל ספרי ${value}`);
          cell.append(authorButton);
        } else if ((column.key === 'subject' || column.key === 'additionalSubjects') && value) {
          const topics = splitTopics(book.topics);
          const visibleTopics = column.key === 'subject' ? topics.slice(0, 1) : topics.slice(1);
          visibleTopics.forEach((topic, topicIndex) => {
            if (topicIndex) cell.append(document.createTextNode(', '));
            const topicButton = node('button', 'topic-link', topic);
            topicButton.type = 'button'; topicButton.dataset.topic = topic; setBookHoverDetails(topicButton, book, 'topics', topic);
            topicButton.setAttribute('aria-label', `הצגת כל הספרים בנושא ${topic}`);
            cell.append(topicButton);
          });
        } else {
          cell.textContent = value || '—';
        }
        cell.addEventListener('pointerenter', () => {
          const clipped = cell.scrollWidth > cell.clientWidth + 1;
          if (clipped && value && !['author', 'subject', 'additionalSubjects'].includes(column.key)) cell.title = value;
          else cell.removeAttribute('title');
        });
        item.append(cell);
      });
      const baseBook = book?._baseBook || book;
      const actions = node('div', 'row-actions edition-table-actions');
      if (isHebrewBooksBook(baseBook)) {
        if (hebrewBooksPluginInstalled) actions.append(actionButton('ⓘ', 'פרטים נוספים ותצוגה מקדימה', () => openBookDetails(book)));
        else actions.append(actionButton('⬇', 'הורדת הספר', () => downloadHebrewBooksBook(book), 'download-button'));
      } else if (book.catalogSource === 'otzaria' && ['library', 'user'].includes(clean(baseBook.source).toLowerCase())) {
        actions.append(actionButton('ⓘ', 'פרטים נוספים ותצוגה מקדימה', () => openBookDetails(book)));
      }
      // The row itself opens the edition; intentionally no separate open-book button.
      item.append(actions);
      return item;
    };
    editionRenderToken += 1;
    mountRelatedVirtualList(el.editionBookList, editions, header, renderEditionRow, () => {
      const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
      return Math.max(28, 2.75 * rem * (state.pageZoom || 1));
    });
  }

  function clearEditionDialog() {
    editionRenderToken++;
    editionDialogBooks = [];
    disposeRelatedBooks(el.editionBookList);
    el.editionCommonMeta?.replaceChildren();
    hideHoverInfoTooltip();
  }
  function closeEditionDialog() {
    clearEditionDialog();
    if (typeof el.editionDialog.close === 'function') el.editionDialog.close();
    else el.editionDialog.removeAttribute('open');
  }

  function activateCatalogEntry(book, row, canTryOpen, customLink) {
    if (book?._editionGroup?.length > 1) { openEditionDialog(book); return; }
    activateBook(book, row, canTryOpen, customLink);
  }

  function isTypingTarget(target) { return Boolean(target?.closest?.('input, textarea, select, [contenteditable="true"]')); }
  function nextBookIndex(current, delta, total) { return Math.max(0, Math.min(Math.max(0, total - 1), Number(current) + Number(delta))); }
  function focusBookRowByIndex(index) {
    if (!Number.isInteger(index) || index < 0 || index >= renderedBooks.length) return;
    const existing = catalogRowNodes.get(index);
    if (existing) { existing.focus({ preventScroll: true }); existing.scrollIntoView({ block: 'nearest', inline: 'nearest' }); return; }
    const { row, gap } = catalogVirtualStep();
    const { scroller, listOffset } = catalogViewportMetrics();
    pendingCatalogFocusIndex = index;
    if (scroller) scroller.scrollTop = Math.max(0, listOffset + index * (row + gap));
    else window.scrollTo({ top: Math.max(0, listOffset + index * (row + gap)), behavior: 'instant' });
    paintCatalogWindow();
  }

  function focusPendingCatalogRow() {
    if (pendingCatalogFocusIndex === null) return;
    const row = catalogRowNodes.get(pendingCatalogFocusIndex);
    if (!row) return;
    pendingCatalogFocusIndex = null;
    // Its logical scroll position was set before this row was materialized.
    row.focus({ preventScroll: true });
  }

  function renderRelatedBooks(container, books) {
    // Virtualize large author/topic lists: keep the complete result array in memory,
    // but create DOM rows only for the visible window. A fixed row height is
    // essential so the spacer heights remain exact and scrolling cannot jump.
    const columns = renderedColumns.filter(column => column.key !== 'actions');
    const widths = columns.map(column => Math.max(56, Number(state.columnWidths[column.key] || defaultColumnWidth(column.key))));
    const totalWidth = widths.reduce((sum, width) => sum + width, 0) || 1;
    const gridTemplate = widths.map(width => `minmax(0, ${width / totalWidth}fr)`).concat(['1.6rem']).join(' ');
    const header = node('div', 'related-table-header');
    header.style.gridTemplateColumns = gridTemplate;
    columns.forEach(column => header.append(node('div', 'related-table-header-cell', column.label)));
    header.append(node('div', 'related-table-actions-header', ''));

    function makeRow(book, index) {
      const item = node('div', 'book-row related-table-row');
      item.style.gridTemplateColumns = gridTemplate;
      item.dataset.relatedBookIndex = String(index);
      item.tabIndex = 0;
      item.setAttribute('role', 'button');
      item.setAttribute('aria-label', bookDisplayTitle(book) || 'פתיחת ספר');
      columns.forEach(column => {
        const cell = node('div', column.key === 'repository' ? 'book-cell related-table-cell source-label' : 'book-cell related-table-cell');
        const value = columnValue({ ...book, _editionGroup: [book] }, column.key);
        if (column.key === 'repository' && value) {
          String(value).split(/\n/).map(name => name.trim()).filter(Boolean).forEach(name => {
            const line = node('span', 'repository-name-line', name); line.title = name; cell.append(line);
          });
        } else if (column.key === 'author' && value) {
          const button = node('button', 'author-link', value); button.type = 'button'; button.dataset.author = value; setBookHoverDetails(button, book, 'authors', value);
          button.setAttribute('aria-label', `הצגת כל ספרי ${value}`); cell.append(button);
        } else if ((column.key === 'subject' || column.key === 'additionalSubjects') && value) {
          const topics = splitTopics(book.topics);
          const visibleTopics = column.key === 'subject' ? topics.slice(0, 1) : topics.slice(1);
          visibleTopics.forEach((topic, topicIndex) => {
            if (topicIndex) cell.append(document.createTextNode(', '));
            const button = node('button', 'topic-link', topic); button.type = 'button'; button.dataset.topic = topic; setBookHoverDetails(button, book, 'topics', topic);
            button.setAttribute('aria-label', `הצגת כל הספרים בנושא ${topic}`); cell.append(button);
          });
        } else { cell.textContent = value || '—'; }
        cell.addEventListener('pointerenter', () => {
          const clipped = cell.scrollWidth > cell.clientWidth + 1;
          if (clipped && value && !['author', 'subject', 'additionalSubjects'].includes(column.key)) cell.title = value;
          else cell.removeAttribute('title');
        });
        item.append(cell);
      });
      item.append(node('div', 'related-table-actions', ''));
      return item;
    }

    mountRelatedVirtualList(container, books, header, makeRow, () => 44);
  }

  async function activateRelatedBook(event, books, closeDialog) {
    // Action buttons inside an edition are independent of the card's open action.
    if (event.target.closest?.('.edition-actions, .edition-table-actions, .row-actions')) return;
    const item = event.target.closest?.('[data-related-book-index]');
    if (!item) return;
    event.stopPropagation();
    const book = books[Number(item.dataset.relatedBookIndex)];
    if (!book) return;
    const canTryOpen = book.catalogSource === 'otzaria' || Boolean(book.bookUid) || Boolean(externalIdentityFromBook(book));
    closeDialog();
    await activateBook(book, item, canTryOpen, safeHttpUrl(book.openLink));
  }

  function disposeRelatedBooks(container) {
    if (!container) return;
    relatedListViews.get(container)?.dispose();
    relatedListViews.delete(container);
    relatedRenderTokens.set(container, (relatedRenderTokens.get(container) || 0) + 1);
    container.onscroll = null;
    container.onkeydown = null;
    container.replaceChildren();
  }

  function mountRelatedVirtualList(container, books, header, makeRow, getRowHeight) {
    disposeRelatedBooks(container);
    const token = (relatedRenderTokens.get(container) || 0) + 1;
    relatedRenderTokens.set(container, token);
    const top = node('div', 'related-virtual-spacer');
    const bottom = node('div', 'related-virtual-spacer');
    const rows = new Map();
    const overscan = 12;
    let frame = 0, disposed = false, lastStart = -1, lastEnd = -1, lastHeight = 0, focusIndex = null;
    const focusPending = () => {
      const row = rows.get(focusIndex);
      if (!row) return;
      focusIndex = null;
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    const paint = () => {
      frame = 0;
      if (disposed || relatedRenderTokens.get(container) !== token) return;
      const height = getRowHeight();
      const viewportHeight = Math.max(height, container.clientHeight || height * 12);
      const visibleCount = Math.ceil(viewportHeight / height) + overscan * 2;
      const firstVisible = Math.floor(Math.max(0, container.scrollTop - header.offsetHeight) / height);
      const start = Math.max(0, Math.min(Math.max(0, books.length - visibleCount), firstVisible - overscan));
      const end = Math.min(books.length, start + visibleCount);
      if (start === lastStart && end === lastEnd && height === lastHeight) { focusPending(); return; }
      lastStart = start; lastEnd = end; lastHeight = height;
      top.style.height = `${start * height}px`;
      bottom.style.height = `${Math.max(0, books.length - end) * height}px`;
      reconcileVirtualRows(container, rows, start, end, index => makeRow(books[index], index), bottom);
      for (const row of rows.values()) {
        row.style.height = `${height}px`;
        row.style.minHeight = `${height}px`;
        row.style.maxHeight = `${height}px`;
        row.style.boxSizing = 'border-box';
        row.style.marginBlock = '0';
        row.style.overflow = 'hidden';
      }
      focusPending();
    };
    const schedule = () => { if (!frame && !disposed) frame = requestAnimationFrame(paint); };
    const focusRow = index => {
      if (index < 0 || index >= books.length) return;
      focusIndex = index;
      const row = rows.get(index);
      if (row) { focusPending(); return; }
      container.scrollTop = header.offsetHeight + index * getRowHeight();
      schedule();
    };
    container.replaceChildren(header, top, bottom);
    container.scrollTop = 0;
    container.onscroll = schedule;
    container.onkeydown = event => {
      const row = event.target.closest?.('[data-related-book-index]');
      if (!row || event.target !== row) return;
      const index = Number(row.dataset.relatedBookIndex);
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        focusRow(event.key === 'Home' ? 0 : event.key === 'End' ? books.length - 1 : nextBookIndex(index, event.key === 'ArrowDown' ? 1 : -1, books.length));
      } else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); row.click(); }
    };
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
    observer?.observe(container);
    relatedListViews.set(container, {
      refresh: schedule,
      dispose() {
        disposed = true;
        if (frame) cancelAnimationFrame(frame);
        frame = 0;
        observer?.disconnect();
        rows.clear();
        books = [];
        container.onscroll = null;
        container.onkeydown = null;
      }
    });
    schedule();
  }

  function supportsCatalogRestoreVersion(version) {
    const match = String(version || '').match(/^(\d+)\.(\d+)\.(\d+)(?:\.(\d+))?/);
    if (!match) return null;
    const current = match.slice(1).map(value => Number(value || 0));
    const minimum = [0, 9, 98, 1];
    for (let i = 0; i < minimum.length; i += 1) {
      if (current[i] !== minimum[i]) return current[i] > minimum[i];
    }
    return true;
  }

  function validateCatalogRestoreState(value) {
    if (!value || value.schemaVersion !== 1 || typeof value.query !== 'string' || typeof value.draftQuery !== 'string' || typeof value.undoQuery !== 'string') return null;
    if ([value.query, value.draftQuery, value.undoQuery].some(text => text.length > 32768)) return null;
    if (!Number.isFinite(value.scrollRow) || value.scrollRow < 0 || value.scrollRow > Number.MAX_SAFE_INTEGER) return null;
    if (!Array.isArray(value.selectedManualIds) || value.selectedManualIds.length > 4096 || value.selectedManualIds.some(id => typeof id !== 'string' || id.length > 512)) return null;
    const saved = { schemaVersion: 1, query: value.query, draftQuery: value.draftQuery, undoQuery: value.undoQuery,
      scrollRow: value.scrollRow, selectedManualIds: [...new Set(value.selectedManualIds)] };
    return new TextEncoder().encode(JSON.stringify(saved)).byteLength <= CATALOG_RESTORE_MAX_BYTES ? saved : null;
  }

  function captureCatalogRestoreBoot(payload) {
    catalogRestoreSupported = supportsCatalogRestoreVersion(payload?.app?.version);
    catalogRestorePending = validateCatalogRestoreState(payload?.restore?.state);
  }

  function applyCatalogRestorePreferences() {
    if (appRunMode === 'background' || standaloneMode || !window.Otzaria) return;
    const saved = catalogRestorePending;
    catalogRestorePending = null;
    if (saved) {
      appliedSearchQuery = saved.query;
      searchUndoQuery = saved.undoQuery;
      lastQueryInputValue = saved.draftQuery;
      if (el.query) el.query.value = saved.draftQuery;
      const valid = new Set(state.manualBooks.map(book => book.uid));
      state.selectedManualIds = new Set(saved.selectedManualIds.filter(id => valid.has(id)));
      catalogRestoreScroll = saved.scrollRow;
    }
    catalogRestoreReady = true;
    scheduleCatalogRestoreState();
  }

  function collectCatalogRestoreState() {
    // Restoring a main view cannot recover an in-progress modal or unsaved
    // import/export. null explicitly asks the host to keep this instance alive.
    if (state.loading || editorDirty || catalogExportRunning || catalogRefreshInProgress || document.querySelector('dialog[open]')) return null;
    if (state.selectedManualIds.size > 4096) return null;
    const draftQuery = String(el.query?.value || '');
    if ([appliedSearchQuery, draftQuery, searchUndoQuery].some(text => text.length > 32768)) return null;
    const selectedManualIds = [];
    let sizeEstimate = 256 + (appliedSearchQuery.length + draftQuery.length + searchUndoQuery.length) * 3;
    for (const id of state.selectedManualIds) {
      if (typeof id !== 'string' || id.length > 512) return null;
      sizeEstimate += id.length * 3 + 4;
      if (sizeEstimate > CATALOG_RESTORE_MAX_BYTES) return null;
      selectedManualIds.push(id);
    }
    let scrollRow = catalogRestoreScroll || 0;
    if (catalogRestoreScroll === null && renderedBooks.length && el.bookList?.isConnected) {
      const { row, gap } = catalogVirtualStep();
      scrollRow = Math.max(0, catalogViewportMetrics().scrollTop / (row + gap));
    }
    const snapshot = { schemaVersion: 1, query: appliedSearchQuery, draftQuery, undoQuery: searchUndoQuery, scrollRow, selectedManualIds };
    return new TextEncoder().encode(JSON.stringify(snapshot)).byteLength <= CATALOG_RESTORE_MAX_BYTES ? snapshot : null;
  }

  function scheduleCatalogRestoreState(delayMs = 0) {
    if (!catalogRestoreReady || catalogRestoreDisposed || catalogRestoreSupported === false || standaloneMode || appRunMode === 'background' || !window.Otzaria) return;
    clearTimeout(catalogRestoreTimer);
    catalogRestoreTimer = setTimeout(() => { catalogRestoreTimer = null; void flushCatalogRestoreState(); }, delayMs);
  }

  function flushCatalogRestoreState() {
    clearTimeout(catalogRestoreTimer); catalogRestoreTimer = null;
    if (!catalogRestoreReady || catalogRestoreDisposed || catalogRestoreSupported === false || standaloneMode || appRunMode === 'background' || !window.Otzaria || !sdkReady) return Promise.resolve(false);
    catalogRestoreDirty = true;
    if (catalogRestoreWrite) return catalogRestoreWrite;
    catalogRestoreWrite = (async () => {
      let saved = false;
      while (catalogRestoreDirty && !catalogRestoreDisposed && catalogRestoreSupported !== false) {
        catalogRestoreDirty = false;
        const snapshot = collectCatalogRestoreState();
        const signature = JSON.stringify(snapshot);
        if (signature === catalogRestoreLastSaved) { saved = true; continue; }
        try {
          const result = unwrap(await sdkCall('plugin.setRestoreState', { state: snapshot }));
          if (result !== true) throw new Error('Host did not accept the catalogue restore state');
          catalogRestoreLastSaved = signature;
          catalogRestoreSupported = true;
          saved = true;
        } catch (error) {
          // Hosts before 0.9.98.1 remain usable. Other failures are retried only
          // on another real state change; never poll or claim a rejected save.
          const description = `${error?.code || ''} ${error?.message || error}`;
          if (/unknown.?method|method.?not.?found|unsupported.?method|not.?implemented/i.test(description)) catalogRestoreSupported = false;
          diagLog('restore_state_save_failed', { message: String(error?.message || error), unsupported: catalogRestoreSupported === false });
          saved = false;
        }
      }
      return saved;
    })().finally(() => {
      catalogRestoreWrite = null;
      if (catalogRestoreDirty && !catalogRestoreDisposed && catalogRestoreSupported !== false) void flushCatalogRestoreState();
    });
    return catalogRestoreWrite;
  }

  function restoreCatalogueScrollIfNeeded(metrics, geometry) {
    // Preferences can finish before async ordering/grouping has any rows. Keep
    // the saved position until the prepared virtual view supplies its extent.
    if (catalogRestoreScroll === null || appRunMode === 'background' || state.loading || searchInProgress || !renderedBooks.length) return;
    const position = catalogRestoreScroll;
    catalogRestoreScroll = null;
    const { row, gap } = geometry || catalogVirtualStep();
    const { scroller, listOffset } = metrics || catalogViewportMetrics();
    const top = Math.max(0, listOffset + Math.min(renderedBooks.length - 1, position) * (row + gap));
    if (scroller) scroller.scrollTop = top;
    else window.scrollTo({ top, behavior: 'instant' });
  }

  function bindCatalogRestoreEvents() {
    if (catalogRestoreEventDisposers.length) return;
    const listen = (target, type, handler, options) => {
      target.addEventListener(type, handler, options);
      catalogRestoreEventDisposers.push(() => target.removeEventListener(type, handler, options));
    };
    const changed = () => scheduleCatalogRestoreState();
    for (const type of ['input', 'change', 'click', 'keydown']) listen(document, type, changed, true);
    listen(document, 'scroll', () => scheduleCatalogRestoreState(250), { capture: true, passive: true });
    listen(window, 'scroll', () => scheduleCatalogRestoreState(250), { passive: true });
    // close also covers Escape; observing open covers showModal on older hosts
    // where the dialog toggle event is not yet available.
    document.querySelectorAll('dialog').forEach(dialog => listen(dialog, 'close', changed));
    if (typeof MutationObserver === 'function') {
      catalogRestoreDialogObserver = new MutationObserver(changed);
      document.querySelectorAll('dialog').forEach(dialog => catalogRestoreDialogObserver.observe(dialog, { attributes: true, attributeFilter: ['open'] }));
    }
  }

  function disposeCatalogUi() {
    catalogRestoreDisposed = true;
    resumeRestoredStartup?.();
    pendingStartupScan?.cancel();
    disposeCatalogLayout();
    clearVisibleColumnValues();
    catalogUiDisposers.splice(0).forEach(dispose => dispose());
    catalogUiBound = false;
    if (el.runSearch) el.runSearch.onclick = null;
    clearTimeout(catalogRestoreTimer); catalogRestoreTimer = null;
    catalogRestoreDialogObserver?.disconnect(); catalogRestoreDialogObserver = null;
    catalogRestoreEventDisposers.splice(0).forEach(dispose => dispose());
    renderGeneration += 1;
    releaseHeldSearchView();
    el.bookList?.removeAttribute?.('aria-busy');
    committedCatalogueView = null;
    pendingSearchPaint = null;
    activeColumnResizeCleanup?.();
    if (catalogWindowFrame) cancelAnimationFrame(catalogWindowFrame);
    catalogWindowFrame = 0;
    catalogRowNodes.clear();
    pendingCatalogFocusIndex = null;
    clearAuthorDialog(); clearTopicDialog(); clearEditionDialog();
    relatedFilterCache.clear(); relatedFilterCacheBytes = 0; relatedFilterCacheSnapshot = null;
    authorBiographyCache.clear(); authorBiographyCacheSizes.clear(); authorBiographyCacheBytes = 0;
    catalogSelection = { source: null, ids: new Set(), selectedCount: 0 };
    manualSelectionIds = { source: null, count: -1, ids: new Set() };
    renderedBooks = []; renderedColumns = []; renderedCount = 0;
    el.bookList?.replaceChildren();
    hideActionTooltip(); hideHoverInfoTooltip();
  }

  function relatedBookSummaryParts(book) {
    return columnDefinitions()
      .filter(column => !['title', 'repository', 'type'].includes(column.key))
      .map(column => [column.label, columnValue(book, column.key)])
      .filter(([, value]) => Boolean(value))
      .map(([label, value]) => `${label}: ${value}`);
  }


  function renderAuthorMeta(author, books, biography, loading) {
    const localPeriods = new Set();
    for (const book of books) { const generation = clean(book.generation), era = clean(book.era); if (generation) localPeriods.add(generation); if (era) localPeriods.add(era); }
    const period = clean(biography?.generation) || [...localPeriods].join(', ');
    const parts = [];
    if (period) parts.push(`תקופה: ${period}`);
    const appellations = parseCatalogList(biography?.appelations).filter(name => normalizeAuthorKey(name) !== normalizeAuthorKey(author));
    if (appellations.length) parts.push(`שמות נוספים: ${appellations.join(', ')}`);
    const countries = parseCatalogList(biography?.countries);
    if (countries.length) parts.push(`ארצות: ${countries.join(', ')}`);
    if (loading && !period) parts.push('טוען מידע על התקופה…');
    if (!loading && !parts.length) parts.push('לא נמצא באוצריא מידע על תקופת המחבר.');
    el.authorMeta.textContent = parts.join(' · ');
  }

  function biographyForAuthor(payload, author) {
    const results = normalizeArray(payload);
    const key = normalizeAuthorKey(author);
    const exact = results.find(item => [item?.name, ...parseCatalogList(item?.appelations)].some(name => normalizeAuthorKey(name) === key));
    return exact || (Number(payload?.total) === 1 ? results[0] : null);
  }

  function loadAuthorBiography(author) {
    const key = normalizeAuthorKey(author);
    if (!key || standaloneMode || !window.Otzaria) return Promise.resolve(null);
    if (authorBiographyCache.has(key)) {
      const cached = authorBiographyCache.get(key);
      authorBiographyCache.delete(key); authorBiographyCache.set(key, cached); catalogMemoryBudget.touch('related:biographies');
      return cached;
    }
    const request = sdkCall('tools.biographies', { query: author, limit: 5 })
      .then(unwrap).then(payload => biographyForAuthor(payload, author))
      .catch(error => { console.warn('[book-catalog] author biography unavailable', error); return null; })
      .then(biography => {
        if (authorBiographyCache.get(key) === request) {
          authorBiographyCacheBytes -= authorBiographyCacheSizes.get(key) || 0;
          const bytes = estimatedUiValueBytes(biography, AUTHOR_BIOGRAPHY_CACHE_MAX_BYTES) + key.length * 2;
          authorBiographyCacheSizes.set(key, bytes);
          authorBiographyCacheBytes += bytes; scheduleCatalogMemorySync();
          trimAuthorBiographyCache();
        }
        return biography;
      });
    authorBiographyCache.set(key, request);
    authorBiographyCacheSizes.set(key, key.length * 2 + 64);
    authorBiographyCacheBytes += key.length * 2 + 64; scheduleCatalogMemorySync();
    trimAuthorBiographyCache();
    return request;
  }

  function trimAuthorBiographyCache() {
    while (authorBiographyCache.size > 64 || authorBiographyCacheBytes > AUTHOR_BIOGRAPHY_CACHE_MAX_BYTES) {
      const key = authorBiographyCache.keys().next().value;
      if (key === undefined) break;
      authorBiographyCacheBytes -= authorBiographyCacheSizes.get(key) || 0;
      authorBiographyCacheSizes.delete(key); authorBiographyCache.delete(key);
    }
  }

  function estimatedUiValueBytes(value, limit) {
    const pending = [value], seen = new Set();
    let bytes = 0, visited = 0;
    while (pending.length) {
      const item = pending.pop();
      if (typeof item === 'string') bytes += item.length * 2;
      else if (item && typeof item === 'object' && !seen.has(item)) {
        seen.add(item); bytes += 64;
        for (const key in item) {
          if (!Object.prototype.hasOwnProperty.call(item, key)) continue;
          bytes += key.length * 2 + 8; pending.push(item[key]);
          if (bytes > limit || pending.length > 4096) return limit + 1;
        }
      } else bytes += 8;
      if (bytes > limit || ++visited > 4096) return limit + 1;
    }
    return bytes;
  }

  async function openBookDetails(book) {
    const generation = ++detailsGeneration;
    const baseBook = book?._baseBook || book;
    if (isHebrewBooksBook(baseBook)) {
      openHebrewBooksDetails(book, generation);
      return;
    }
    el.detailsTitle.textContent = `תצוגה מקדימה ופרטים נוספים — ${clean(book?.title) || 'ללא שם'}`;
    el.detailsLoading.textContent = 'טוען את פרטי הספר…';
    el.detailsLoading.classList.remove('hidden');
    el.detailsBody.classList.add('hidden');
    el.detailsBody.replaceChildren();
    if (typeof el.detailsDialog.showModal === 'function') el.detailsDialog.showModal();
    else el.detailsDialog.setAttribute('open', '');
    try {
      const details = unwrap(await sdkCall('library.getBookDetails', bookIdentity(baseBook)));
      if (!details || typeof details !== 'object') throw new Error('פרטי הספר אינם זמינים');
      if (generation !== detailsGeneration) return;
      const changed = applyBookDetails(baseBook, details);
      const actions = renderBookDetails(details, book);
      el.detailsLoading.classList.add('hidden');
      el.detailsBody.classList.remove('hidden');
      if (changed) render();
      await Promise.all([
        loadBookPreviewText(baseBook).then(text => {
          if (generation !== detailsGeneration || !text) return;
          const preview = node('section', 'details-preview');
          preview.append(node('h3', 'details-preview-title', 'תצוגה מקדימה'));
          preview.append(node('p', 'details-preview-text', text));
          preview.append(node('p', 'details-preview-note', 'תוכן הספר כפי שניתן לקריאה באוצריא, ללא סימוני ממשק.'));
          actions.after(preview);
        }),
        loadBookBiographies(details.authors).then(biographies => {
          if (generation !== detailsGeneration || !biographies.length) return;
          const section = node('section', 'details-section');
          section.append(node('h3', '', 'ביוגרפיות'));
          biographies.forEach(biography => section.append(renderBiography(biography)));
          el.detailsBody.append(section);
        })
      ]);
    } catch (error) {
      if (generation !== detailsGeneration) return;
      console.error('[book-catalog] book details failed', error);
      el.detailsLoading.textContent = `טעינת פרטי הספר נכשלה: ${clean(error?.message || error) || 'שגיאה לא ידועה'}`;
    }
  }

  async function downloadHebrewBooksBook(book) {
    const base = book?._baseBook || book;
    const id = hebrewBooksIdFromBook(base);
    if (!id) {
      showNotice('לא נמצא מזהה הספר הדרוש להורדת הקובץ המלא.', true);
      return;
    }
    // Use HebrewBooks' dedicated PDF download handler. Unlike pdfpager.aspx,
    // this endpoint requests the complete book PDF, not an individual page.
    const url = `https://download.hebrewbooks.org/downloadhandler.ashx?req=${encodeURIComponent(id)}`;
    try {
      await sdkCall('app.openUrl', { url });
      showNotice('נפתחה הורדת קובץ ה-PDF המלא מ-HebrewBooks.');
    } catch (error) {
      console.error('[book-catalog] HebrewBooks full-book download failed', error);
      showNotice(`פתיחת הורדת הספר נכשלה: ${clean(error?.message || error)}`, true);
    }
  }

  function openHebrewBooksDetails(book, generation) {
    const base = book?._baseBook || book;
    const id = hebrewBooksIdFromBook(base);
    el.detailsTitle.textContent = `אודות הספר — ${clean(book?.title) || 'ללא שם'}`;
    el.detailsLoading.classList.add('hidden');
    el.detailsBody.classList.remove('hidden');
    el.detailsBody.replaceChildren();
    if (typeof el.detailsDialog.showModal === 'function') el.detailsDialog.showModal();
    else el.detailsDialog.setAttribute('open', '');

    const content = document.createDocumentFragment();
    const actions = node('div', 'details-actions');
    const openButton = node('button', 'primary-button', 'פתיחת הספר');
    openButton.type = 'button';
    openButton.addEventListener('click', async () => {
      closeBookDetails();
      await activateBook(base, null, true, openingLink(base));
    });
    actions.append(openButton);
    content.append(actions);

    const grid = node('dl', 'details-grid');
    [
      ['שם הספר', clean(base.title)], ['שם המחבר', clean(base.author)],
      ['מקום הדפסה', clean(base.printingPlace)], ['שנת הדפסה', clean(base.printingYear)],
      ['נושאים', clean(base.topics)], ['מאגר', 'HebrewBooks']
    ].forEach(([label, value]) => appendDetailsField(grid, label, value));
    content.append(grid);

    const preview = node('section', 'details-preview hebrewbooks-preview');
    preview.append(node('h3', 'details-preview-title', 'תצוגה מקדימה — ארבעת העמודים הראשונים'));
    if (id) {
      for (let page = 1; page <= 4; page += 1) {
        const pageWrap = node('section', 'hebrewbooks-preview-page');
        pageWrap.append(node('div', 'hebrewbooks-preview-page-label', `עמוד ${page}`));
        const frame = document.createElement('iframe');
        frame.className = 'hebrewbooks-preview-frame';
        frame.loading = page === 1 ? 'eager' : 'lazy';
        frame.referrerPolicy = 'no-referrer';
        frame.title = `תצוגה מקדימה של עמוד ${page} — ${clean(base.title)}`;
        frame.src = `https://beta.hebrewbooks.org/pdfpager.aspx?req=${encodeURIComponent(id)}&pgnum=${page}&fitMode=fitwidth`;
        pageWrap.append(frame);
        preview.append(pageWrap);
      }
    } else {
      preview.append(node('p', 'details-loading', 'לא נמצא מזהה ספר להצגת התצוגה המקדימה.'));
    }
    content.append(preview);
    if (generation !== detailsGeneration) return;
    el.detailsBody.replaceChildren(content);
  }

  function hebrewBooksIdFromBook(book) {
    const sourceLink = safeHttpUrl(book?.openLink);
    return clean(book?.external?.id || book?.serialNumber || book?.id)
      || (sourceLink.match(/hebrewbooks\.org\/(?:reader\/reader\.aspx\?sfid=|pdfpager\.aspx\?req=)(\d+)/i) || [])[1]
      || (sourceLink.match(/hebrewbooks\.org\/(\d+)/i) || [])[1]
      || '';
  }

  function isHebrewBooksBook(book) {
    const provider = clean(book?.external?.provider).toLowerCase();
    const repository = normalizeText(book?.repository).replace(/[\s_-]/g, '');
    const link = safeHttpUrl(book?.openLink);
    return provider === 'hebrewbooks' || /(?:hebrewbooks|היברובוקס|הברובוקס)/i.test(repository) || /hebrewbooks\.org/i.test(link);
  }

  function hebrewBooksOpenLinkForRecord(book, sourceLink = safeHttpUrl(book?.openLink), providerNames) {
    if (!book || typeof book !== 'object') return '';
    const rawProvider = clean(book?.external?.provider).toLowerCase();
    if (rawProvider !== 'hebrewbooks' && !/hebrewbooks\.org/i.test(sourceLink)) {
      // Only the name predicate is shared within a single import. Links,
      // external providers and identifiers are always resolved per record.
      const name = book.repository;
      let recognized = providerNames?.get(name);
      if (recognized === undefined) {
        recognized = /(?:hebrewbooks|היברובוקס|הברובוקס)/i.test(normalizeText(name).replace(/[\s_-]/g, ''));
        if (providerNames && providerNames.size < 128 && typeof name === 'string' && name.length <= 256)
          providerNames.set(name, recognized);
      }
      if (!recognized) return '';
    }
    const id = clean(book?.external?.id || book?.serialNumber || book?.id)
      || (sourceLink.match(/hebrewbooks\.org\/(?:reader\/reader\.aspx\?sfid=|pdfpager\.aspx\?req=)(\d+)/i) || [])[1]
      || (sourceLink.match(/hebrewbooks\.org\/(\d+)/i) || [])[1]
      || (sourceLink.match(/[?&](?:sfid|req)=(\d+)/i) || [])[1]
      || '';
    return id ? `https://beta.hebrewbooks.org/reader/reader.aspx?sfid=${encodeURIComponent(id)}` : '';
  }

  function closeBookDetails() {
    detailsGeneration += 1;
    if (typeof el.detailsDialog.close === 'function') el.detailsDialog.close();
    else el.detailsDialog.removeAttribute('open');
    el.detailsBody.replaceChildren();
  }

  function applyBookDetails(book, details, invalidate = true, overwrite = false) {
    if (!book || !details) return false;
    const originalValues = [book.author, book.additionalAuthors, book.topics, book.printingPlace, book.printingYear, book.path, book.generation, book.era];
    const authors = parseCatalogList(details.authors);
    const additions = {
      author: authors[0] || '',
      additionalAuthors: authors.slice(1).join(', '),
      topics: parseCatalogList(details.topics).join(', '),
      printingPlace: parseCatalogList(details.publicationPlaces).join(', '),
      printingYear: parseCatalogList(details.publicationDates).join(', '),
      path: normalizePath(details.libraryPath || details.categoryPath)
    };
    for (const [field, value] of Object.entries(additions)) if (clean(value) && (overwrite || !clean(book[field]))) book[field] = value;
    if (clean(details.generation) && (overwrite || !clean(book.generation))) book.generation = clean(details.generation);
    if (clean(details.era) && (overwrite || !clean(book.era))) book.era = clean(details.era);
    const changed = [book.author, book.additionalAuthors, book.topics, book.printingPlace, book.printingYear, book.path, book.generation, book.era].some((value, i) => value !== originalValues[i]);
    if (!changed) return false;
    markHostBooksDirty(state.hostBooks, book); commitHostCatalogSnapshot(state.hostBooks, { orderChanged: false });
    searchCache.delete(book);
    sortCache.delete(book);
    if (invalidate) invalidateCatalogDerivedData();
    return true;
  }

  async function loadBookPreviewText(book) {
    const type = clean(book?.type).toLowerCase();
    if (type !== 'text' || !isOtzariaMetadataBook(book)) return '';
    const bookId = clean(book?.bookId || book?.title);
    if (!bookId) return '';
    try {
      const raw = unwrap(await sdkCall('library.getBookContent', { bookId, offset: 0, limit: 1800 }));
      return clean(String(raw || '')).replace(/\u0000/g, '').replace(/<[^>]+>/g, '').replace(/\r/g, '').replace(/[ \t]+/g, ' ').trim().slice(0, 1200);
    } catch (error) {
      console.warn('[book-catalog] book preview unavailable', error);
      return '';
    }
  }

  function renderBookDetails(details, book) {
    const grid = node('dl', 'details-grid');
    const grouped = book?._editionGroup?.length > 1;
    const fields = grouped ? editionDifferenceFields(book._editionGroup) : [
      ['מחברים', parseCatalogList(details.authors).join(', ')],
      ['דור', details.generation], ['תקופה', details.era],
      ['קטגוריות', normalizePath(details.categoryPath || details.categories)],
      ['נושאים', parseCatalogList(details.topics).join(', ')],
      ['מקום חיבור', details.compositionPlace], ['תאריך חיבור', details.compositionDate],
      ['מקום פרסום', parseCatalogList(details.publicationPlaces).join(', ')],
      ['תאריך פרסום', parseCatalogList(details.publicationDates).join(', ')],
      ['הפניה', details.reference],
      ['מספר שורות', Number.isFinite(Number(details.lineCount)) ? Number(details.lineCount).toLocaleString('he-IL') : ''],
      ['נתיב בספרייה', normalizePath(details.libraryPath)],
      ['מקור הטקסט', details.textSource?.name]
    ];
    fields.forEach(([label, value]) => appendDetailsField(grid, label, value));
    const content = document.createDocumentFragment();
    const openActions = node('div', 'details-actions');
    const openBookButton = node('button', 'primary-button', 'פתיחת הספר');
    openBookButton.type = 'button';
    openBookButton.addEventListener('click', async () => {
      closeBookDetails();
      await activateBook(book || details, null, true, openingLink(book || details));
    });
    openActions.append(openBookButton);
    content.append(openActions);
    if (grid.childElementCount) content.append(grid);
    if (safeHttpUrl(details.textSource?.url)) {
      const sourceButton = node('button', 'tonal-button details-source-button', 'פתיחת מקור הטקסט');
      sourceButton.type = 'button';
      sourceButton.addEventListener('click', () => sdkCall('app.openUrl', { url: safeHttpUrl(details.textSource.url) }).catch(error => showNotice(`פתיחת הקישור נכשלה: ${clean(error?.message || error)}`, true)));
      content.append(sourceButton);
    }
    appendDetailsSection(content, 'תיאור קצר', details.shortDescription);
    if (normalizeText(details.fullDescription) !== normalizeText(details.shortDescription)) appendDetailsSection(content, 'תיאור מלא', details.fullDescription);
    el.detailsBody.replaceChildren(content);
    return openActions;
  }

  function editionFieldDefinitions() {
    return [
      ['שם הספר', item => bookDisplayTitle(item)],
      ['מאגר', item => repositoryKey(item)],
      ['שם המחבר', item => clean(item?.author)],
      ['נושאים', item => clean(item?.topics)],
      ['הודפס בהוצאת', item => clean(item?.publisher)],
      ['מקום הדפסה', item => clean(item?.printingPlace)],
      ['שנת הדפסה', item => clean(item?.printingYear)],
      ['שמות נוספים', item => clean(item?.extraTitles)],
      ['מחברים נוספים', item => clean(item?.additionalAuthors)],
      ['נושאים נוספים', item => splitTopics(item?.topics).slice(1).join(', ')],
      ['נתיב', item => clean(item?.path)],
      ['מספר סידורי במאגר', item => clean(item?.serialNumber)],
      ['כרך', item => clean(item?.volume)]
    ];
  }

  function editionFieldValueMap(editions, getter) {
    return editions.map(item => clean(getter(item)));
  }

  function sameEditionValue(label, values) {
    const nonEmpty = values.filter(Boolean);
    if (!nonEmpty.length) return false;
    if (label === 'שם המחבר') return new Set(nonEmpty.map(normalizeAuthorKey)).size === 1;
    return new Set(nonEmpty.map(normalizeText)).size === 1 && nonEmpty.length === values.length;
  }

  function commonEditionFields(editions) {
    return editionFieldDefinitions().flatMap(([label, getter]) => {
      if (label === 'מאגר' || label === 'שם המחבר') return [];
      const values = editionFieldValueMap(editions, getter);
      if (!sameEditionValue(label, values)) return [];
      if (label === 'שם המחבר') {
        return [[label, values.reduce((best, value) => value.length > best.length ? value : best, '')]];
      }
      return [[label, values[0]]];
    });
  }

  function editionDifferenceEntries(editions, book) {
    return editionFieldDefinitions().flatMap(([label, getter]) => {
      if (label === 'מאגר') return [];
      const values = editionFieldValueMap(editions, getter);
      if (sameEditionValue(label, values)) return [];
      const value = clean(getter(book));
      return value ? [[label, value]] : [];
    });
  }

  function editionDifferenceFields(editions) {
    return editionFieldDefinitions().flatMap(([label, getter]) => {
      if (label === 'מאגר') return [];
      const values = uniqueEditionValues(editionFieldValueMap(editions, getter));
      if (sameEditionValue(label, editionFieldValueMap(editions, getter))) return [];
      return values.length > 1 ? [[label, values.join('\n')]] : [];
    });
  }

  function appendDetailsField(grid, label, value) {
    const text = clean(value);
    if (!text) return;
    const field = node('div', 'details-field');
    field.append(node('dt', '', label), node('dd', '', text));
    grid.append(field);
  }

  function appendDetailsSection(parent, title, value) {
    const text = clean(value);
    if (!text) return;
    const section = node('section', 'details-section');
    section.append(node('h3', '', title), node('p', 'details-description', text));
    parent.append(section);
  }

  async function loadBookBiographies(authorsValue) {
    const authorNames = parseCatalogList(authorsValue).slice(0, 8);
    if (!authorNames.length) return [];
    const settled = await Promise.allSettled(authorNames.map(async author => {
      const payload = unwrap(await sdkCall('tools.biographies', { query: author, limit: 5 }));
      const results = normalizeArray(payload);
      const exact = results.find(item => [item?.name, ...parseCatalogList(item?.appelations)].some(name => normalizeAuthorKey(name) === normalizeAuthorKey(author)));
      return exact || (Number(payload?.total) === 1 ? results[0] : null);
    }));
    const unique = new Map();
    settled.forEach(result => {
      const biography = result.status === 'fulfilled' ? result.value : null;
      if (!biography) return;
      const key = clean(biography.id) || normalizeText(biography.name);
      if (key && !unique.has(key)) unique.set(key, biography);
    });
    return [...unique.values()];
  }

  function renderBiography(biography) {
    const card = node('article', 'biography-card');
    card.append(node('h4', '', clean(biography.name) || 'ביוגרפיה'));
    const meta = [
      biography.generation,
      parseCatalogList(biography.appelations).join(', '),
      parseCatalogList(biography.communities).join(', '),
      parseCatalogList(biography.countries).join(', '),
      [clean(biography.birth), clean(biography.death)].filter(Boolean).join('–')
    ].filter(value => clean(value));
    if (meta.length) card.append(node('p', 'biography-meta', meta.join(' · ')));
    appendDetailsSection(card, 'תקציר', biography.summary);
    if (normalizeText(biography.biographyShort) !== normalizeText(biography.summary)) appendDetailsSection(card, 'ביוגרפיה', biography.biographyShort);
    return card;
  }

  function markEditorDirty() {
    if (editorDirty) return;
    editorDirty = true;
    setEditorUnsavedFlag(true);
    void flushCatalogRestoreState();
  }

  function setEditorUnsavedFlag(hasChanges) {
    if (standaloneMode || !window.Otzaria) return;
    sdkCall('ui.setUnsavedChanges', { hasChanges, ...(hasChanges ? { message: 'השינויים בפרטי הספר טרם נשמרו' } : {}) })
      .catch(error => console.warn('[book-catalog] unsaved changes flag failed', error));
  }

  function closeEditor() {
    editorDirty = false; setEditorUnsavedFlag(false);
    if (typeof el.bookDialog.close === 'function') el.bookDialog.close(); else el.bookDialog.removeAttribute('open');
    el.bookForm.reset(); el.editId.value = ''; el.editTargetUid.value = '';
  }

  async function saveManualBook(event) {
    event.preventDefault();
    if (manualWriteBlockedByExcel()) return;
    if (manualSaving) return;
    manualSaving = true;
    const submit = el.bookForm?.querySelector?.('[type="submit"]');
    if (submit) submit.disabled = true;
    if (el.bookForm) el.bookForm.inert = true;
    try {
      if (!manualReadReady) {
        if (!await loadManualBooks()) throw manualProblem('לא ניתן לקרוא את הספרים הידניים. הטיוטה פתוחה. לחצו שוב על שמירה כדי לנסות מחדש.');
        invalidateCatalogDerivedData();
        if (el.editId.value || el.editTargetUid.value) throw manualProblem('הספרים הידניים נטענו מחדש. יש לפתוח את הספר מחדש לפני עריכה.');
      }
      await saveManualDraft();
    } catch (error) {
      const message = error.manualMessage || 'שמירת הספר הידני נכשלה. הטיוטה פתוחה. נסו שוב.';
      showNotice(error.manualMessage || 'שמירת הספר הידני נכשלה.', true);
      if (el.bookForm?.querySelector) {
        let alert = el.bookForm.querySelector('[data-save-error]');
        if (!alert) {
          alert = document.createElement('div');
          alert.dataset.saveError = 'true';
          alert.setAttribute('role', 'alert');
          el.bookForm.prepend(alert);
        }
        alert.textContent = message;
        for (const text of error.differences || []) {
          const line = document.createElement('div');
          line.textContent = text;
          alert.append(line);
        }
        alert.scrollTop = 0;
      }
      console.error('[book-catalog] save failed', error?.manualMessage || error?.message);
    } finally {
      if (submit) submit.disabled = false;
      if (el.bookForm) el.bookForm.inert = false;
      manualSaving = false;
    }
  }

  async function saveManualDraft() {
    const previousRecord = state.manualBooks.find(book => book.uid === el.editId.value);
    const targetHostKey = clean(el.editTargetUid.value);
    if (targetHostKey && !previousRecord && state.manualBooks.some(row => row.targetHostKey === targetHostKey)) {
      throw manualProblem('כבר קיימת עריכה אישית לספר זה. פתחו את הספר מחדש להשוואה.');
    }
    const entered = { title: el.manualTitle.value, path: el.manualPath.value, type: el.manualType.value, note: el.manualNote.value, author: el.manualAuthor.value, topics: [el.manualSubject.value, el.manualAdditionalSubjects.value].map(clean).filter(Boolean).join(', '), repository: el.manualRepository.value, publisher: el.manualPublisher.value, printingPlace: el.manualPrintingPlace.value, printingYear: el.manualPrintingYear.value, extraTitles: el.manualExtraTitles.value, additionalAuthors: el.manualAdditionalAuthors.value, serialNumber: el.manualSerialNumber.value, openLink: el.manualOpenLink.value };
    let values = entered;
    if (targetHostKey) {
      const base = state.hostBooks.find(book => hostIdentityKey(book) === targetHostKey);
      values = {};
      editableFields.forEach(field => {
        if (comparableValue(entered[field]) !== comparableValue(base?.[field])) values[field] = entered[field];
        else if (clean(previousRecord?.[field])) values[field] = '';
      });
    }
    const record = normalizeManualBook({ ...previousRecord, ...values, uid: el.editId.value || makeId(), targetHostKey, targetBookUid: state.hostBooks.find(book => hostIdentityKey(book) === targetHostKey)?.bookUid || '', updatedAt: new Date().toISOString() });
    if (!targetHostKey && (!record.title || !record.type)) return;
    // A timeout after a successful write must not insert a second copy on retry.
    el.editId.value = record.uid;
    const existing = state.manualBooks.findIndex(book => book.uid === record.uid);
    const next = state.manualBooks.slice();
    if (existing >= 0) next[existing] = record; else next.push(record);
    await persistManualBooks(next);
    state.manualBooks = next;
    invalidateCatalogDerivedData();
    closeEditor(); rebuildTypeFilter(); resetAndRender();
  }

  async function deleteManualBook(book) {
    if (manualWriteBlockedByExcel()) return;
    let confirmed = false;
    try {
      const value = unwrap(await sdkCall('ui.showWarning', { title: 'מחיקת ספר ידני', content: `למחוק את „${book.title}” מהקטלוג?`, subtitle: 'לא ניתן לבטל את המחיקה לאחר אישורה.' }));
      confirmed = value === true || value?.confirmed === true;
    } catch (_) { confirmed = window.confirm(`למחוק את „${book.title}” מהקטלוג?`); }
    if (!confirmed || manualWriteBlockedByExcel()) return;
    const next = state.manualBooks.filter(item => item.uid !== book.uid);
    try { await persistManualBooks(next); state.manualBooks = next; invalidateCatalogDerivedData(); rebuildTypeFilter(); resetAndRender(); }
    catch (error) { console.error('[book-catalog] delete failed', error); showNotice(error.manualMessage || 'מחיקת הספר נכשלה.', true); }
  }

  function getSelectedBookTypes() {
    return [...(el.typeFilter?.selectedOptions || [])].map(option => option.value).filter(Boolean).sort(catalogCompare);
  }
  function typeFilterPopupPlacement(rect, viewportHeight, topbarBottom = 0) {
    // Reserve the gap and viewport edge; don't place a popup beneath the
    // higher stacking context of the host-styled toolbar.
    const below = Math.max(0, viewportHeight - rect.bottom - 12);
    const above = Math.max(0, rect.top - Math.max(0, topbarBottom) - 12);
    const opensUp = below < 180 && above > below;
    return { opensUp, space: Math.max(0, opensUp ? above : below) };
  }
  function positionTypeFilterPopup() {
    if (el.typeFilterOptions.hidden) return;
    const rect = el.typeFilterButton.getBoundingClientRect();
    const topbarBottom = document.querySelector('.topbar')?.getBoundingClientRect().bottom || 0;
    const placement = typeFilterPopupPlacement(rect, window.innerHeight, topbarBottom);
    el.typeFilterOptions.classList.toggle('opens-up', placement.opensUp);
    el.typeFilterOptions.style.setProperty('--type-popup-space', placement.space + 'px');
  }
  function setTypeFilterOpen(open, restoreFocus = false) {
    el.typeFilterOptions.hidden = !open;
    el.typeFilterButton.setAttribute('aria-expanded', String(open));
    if (open) {
      hideActionTooltip();
      hideHoverInfoTooltip();
      positionTypeFilterPopup();
    }
    if (!open && restoreFocus) el.typeFilterButton.focus();
  }
  function bindTypeFilterEvents() {
    // Keep the dropdown outside a wrapping label: a click on that label's
    // empty space can otherwise activate its first checkbox.
    listenCatalogUi(el.typeFilterButton, 'click', () => setTypeFilterOpen(el.typeFilterOptions.hidden));
    listenCatalogUi(window, 'resize', positionTypeFilterPopup, { passive: true });
    listenCatalogUi(el.typeFilterButton, 'keydown', event => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      setTypeFilterOpen(true);
      const checkboxes = [...el.typeFilterOptions.querySelectorAll('input[type="checkbox"]')];
      checkboxes[event.key === 'ArrowUp' ? checkboxes.length - 1 : 0]?.focus();
    });
    listenCatalogUi(el.typeFilterOptions, 'keydown', event => {
      if (!event.target.matches?.('input[type="checkbox"]')) return;
      if (event.key === 'Enter') {
        event.preventDefault(); event.target.click(); return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const checkboxes = [...el.typeFilterOptions.querySelectorAll('input[type="checkbox"]')];
      const current = checkboxes.indexOf(event.target);
      const destination = event.key === 'Home' ? 0 : event.key === 'End' ? checkboxes.length - 1 : Math.max(0, Math.min(checkboxes.length - 1, current + (event.key === 'ArrowDown' ? 1 : -1)));
      checkboxes[destination]?.focus();
    });
    listenCatalogUi(document, 'click', event => {
      if (!el.typeFilterOptions.hidden && !el.typeFilterDropdown.contains(event.target)) setTypeFilterOpen(false);
    });
    listenCatalogUi(document, 'focusin', event => {
      if (!el.typeFilterOptions.hidden && !el.typeFilterDropdown.contains(event.target)) setTypeFilterOpen(false);
    });
    listenCatalogUi(document, 'keydown', event => {
      if (event.key !== 'Escape' || el.typeFilterOptions.hidden) return;
      // Close this popup before the catalog's Escape shortcut clears a query.
      event.preventDefault(); event.stopPropagation();
      setTypeFilterOpen(false, true);
    }, true);
  }
  async function loadSelectedBookTypesPreference() {
    try {
      const stored = unwrap(await sdkCall('storage.get', { key: BOOK_TYPE_FILTER_KEY }));
      const value = stored?.value ?? stored;
      if (Array.isArray(value)) savedSelectedBookTypes = value.filter(item => typeof item === 'string');
    } catch (error) { console.warn('[book-catalog] saved type filter unavailable; using local fallback', error); }
  }
  async function saveSelectedBookTypesPreference() {
    savedSelectedBookTypes = getSelectedBookTypes();
    try { localStorage.setItem(`book_catalog_${BOOK_TYPE_FILTER_KEY}`, JSON.stringify(savedSelectedBookTypes)); } catch (_) {}
    try { await sdkCall('storage.set', { key: BOOK_TYPE_FILTER_KEY, value: savedSelectedBookTypes }); }
    catch (error) { console.warn('[book-catalog] could not persist selected book types', error); }
  }
  function getSelectedBookTypesSet() { return new Set(getSelectedBookTypes()); }
  function updateTypeFilterLabel() {
    const selected = getSelectedBookTypes();
    el.typeFilterButton.firstElementChild.textContent = selected.length ? (selected.length <= 2 ? selected.join(' + ') : `${selected.length} סוגים נבחרו`) : 'כל הסוגים';
  }
  function clearSelectedBookTypes() {
    savedSelectedBookTypes = [];
    for (const option of el.typeFilter.options) option.selected = false;
    for (const checkbox of el.typeFilterOptions.querySelectorAll('input[type="checkbox"]')) checkbox.checked = false;
    updateTypeFilterLabel();
  }
  function rebuildTypeFilter(savedView = null) {
    if (!el.typeFilter || !el.typeFilterOptions) return;
    const currentSelection = getSelectedBookTypes();
    const selected = new Set(currentSelection.length ? currentSelection : savedSelectedBookTypes);
    const focusedType = el.typeFilterOptions.contains(document.activeElement) ? document.activeElement.value : null;
    const books = combinedBooks();
    const savedTypes = savedView?.availableTypes;
    let types;
    if (Array.isArray(savedTypes) && savedTypes.every(type => typeof type === 'string' && type) &&
        savedView.sourceCount === books.length && recordMatchesCatalogSnapshot(savedView, books)) {
      types = [...new Set(savedTypes)].sort(catalogCompare);
    } else {
      const uniqueTypes = new Set();
      for (const book of books) if (book.type) uniqueTypes.add(book.type);
      types = [...uniqueTypes].sort(catalogCompare);
    }
    el.typeFilter.replaceChildren();
    el.typeFilterOptions.replaceChildren();
    for (const type of types) {
      const option = new Option(type, type);
      option.selected = selected.has(type);
      el.typeFilter.add(option);
      const label = document.createElement('label');
      label.className = 'type-filter-option';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox'; checkbox.checked = selected.has(type); checkbox.value = type;
      checkbox.addEventListener('change', () => {
        const matching = [...el.typeFilter.options].find(item => item.value === type);
        if (matching) matching.selected = checkbox.checked;
        updateTypeFilterLabel();
        savedSelectedBookTypes = getSelectedBookTypes();
        void saveSelectedBookTypesPreference();
        resetAndRender();
      });
      const text = document.createElement('span'); text.textContent = type;
      label.append(checkbox, text); el.typeFilterOptions.append(label);
    }
    updateTypeFilterLabel();
    if (focusedType !== null && !el.typeFilterOptions.hidden) {
      const focusedCheckbox = [...el.typeFilterOptions.querySelectorAll('input[type="checkbox"]')].find(checkbox => checkbox.value === focusedType);
      (focusedCheckbox || el.typeFilterButton).focus();
    }
  }

  // Apply the host's design contract; reading settings must never scale UI controls.
  function applyTheme(theme) {
    if (!theme?.colorScheme?.primary) return;
    const root = document.documentElement.style;
    const next = new Map();
    const set = (key, value) => { if (value != null && value !== '') next.set(key, String(value)); };
    const px = (key, value) => { if (Number.isFinite(value) && value > 0) set(key, value + 'px'); };
    const kebab = key => key.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase());
    for (const [key, value] of Object.entries(theme.colorScheme)) set('--color-' + kebab(key), value);
    for (const [key, value] of Object.entries(theme.surfaces || {})) set('--surface-' + kebab(key), value);
    if (theme.surfaces && theme.surfaces.regionBorder == null) set('--surface-region-border', 'transparent');
    px('--radius', theme.radius);
    for (const [key, value] of Object.entries(theme.spacing || {})) px('--space-' + key, value);
    px('--top-bar-height', theme.density?.topBarHeight);
    px('--field-height', theme.density?.fieldHeight);
    const t = theme.typography || {};
    if (t.uiFont) set('--font-ui', t.uiFont);
    else if (t.uiFontFamily) set('--font-ui', "'" + String(t.uiFontFamily).replaceAll("'", '') + "', system-ui, sans-serif");
    if (t.fontFamily) set('--font-main', "'" + String(t.fontFamily).replaceAll("'", '') + "', serif");
    px('--font-size-reading', t.fontSize);
    set('--line-height-reading', t.lineHeight);
    for (const key of appliedThemeProperties) if (!next.has(key)) root.removeProperty(key);
    appliedThemeProperties.clear();
    for (const [key, value] of next) { root.setProperty(key, value); appliedThemeProperties.add(key); }
    root.colorScheme = theme.mode === 'dark' ? 'dark' : 'light';
    document.body.classList.toggle('dark-mode', theme.mode === 'dark');
  }

  function bookIdentity(book) {
    if (book.bookUid) return { bookUid: book.bookUid };
    const value = { bookId: book.bookId };
    if (book.type) value.type = book.type;
    if (book.source) value.source = book.source;
    if (book.id !== null && book.id !== undefined) value.id = book.id;
    return value;
  }
  function sdkCall(method, params) {
    if (method === 'library.getBookDetails' || method === 'database.query') {
      const gate = method === 'library.getBookDetails' ? metadataRequestGate : databaseRequestGate;
      return gate.run(JSON.stringify(params || {}), () => invokeSdkCall(method, params));
    }
    return invokeSdkCall(method, params);
  }
  async function invokeSdkCall(method, params) {
    if (standaloneMode || !window.Otzaria) return standaloneCall(method, params);
    let lastError;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        const response = params === undefined ? await window.Otzaria.call(method) : await window.Otzaria.call(method, params);
        sdkReady = true;
        return response;
      } catch (error) {
        lastError = error;
        const message = clean(error?.message || error?.code || error).toLowerCase();
        if (!message.includes('sdk not ready') && !message.includes('not ready yet')) throw error;
        await Promise.race([sdkReadyEvent, delay(Math.min(250 + attempt * 25, 750))]);
      }
    }
    throw lastError || new Error('Otzaria SDK did not become ready');
  }
  function readLocalFile(file, signal) {
    checkExcelAbort(signal);
    // FileReader can abort the underlying read, unlike File.arrayBuffer().
    if (typeof FileReader !== 'function' && typeof file?.arrayBuffer === 'function') return file.arrayBuffer();
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      let settled = false;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener('abort', onAbort);
        reader.onload = null;
        reader.onerror = null;
        reader.onabort = null;
        if (error) reject(error); else resolve(result);
      };
      const onAbort = () => { try { reader.abort(); } catch (_) { /* best effort */ } finish(excelAbortError()); };
      reader.onload = () => finish(null, reader.result);
      reader.onerror = () => finish(reader.error || new Error('קריאת הקובץ נכשלה'));
      reader.onabort = () => finish(excelAbortError());
      signal?.addEventListener('abort', onAbort, { once: true });
      try { reader.readAsArrayBuffer(file); } catch (error) { finish(error); }
    });
  }
  async function standaloneCall(method, params = {}) {
    if (method === 'storage.get') {
      try {
        const db = await openCatalogCache();
        const value = await new Promise((resolve, reject) => {
          const request = db.transaction('standalone', 'readonly').objectStore('standalone').get(params.key);
          request.onsuccess = () => resolve(request.result?.value ?? null);
          request.onerror = () => reject(request.error);
        });
        db.close();
        if (value !== null) return value;
      } catch (_) { /* fall through to local or in-memory storage */ }
      try {
        const stored = localStorage.getItem(`book_catalog_${params.key}`);
        if (stored !== null) return JSON.parse(stored);
      } catch (_) { /* file:// may block localStorage */ }
      return standaloneMemory.get(params.key) ?? null;
    }
    if (method === 'storage.set') {
      standaloneMemory.set(params.key, params.value);
      try {
        const db = await openCatalogCache();
        await new Promise((resolve, reject) => {
          const transaction = db.transaction('standalone', 'readwrite');
          transaction.objectStore('standalone').put({ key: params.key, value: params.value });
          transaction.oncomplete = resolve;
          transaction.onerror = () => reject(transaction.error);
          transaction.onabort = () => reject(transaction.error || new Error('standalone storage write aborted'));
        });
        db.close();
      } catch (_) {
        try { localStorage.setItem(`book_catalog_${params.key}`, JSON.stringify(params.value)); }
        catch (_) { /* keep the imported catalogue in memory for this browser session */ }
      }
      return { success: true };
    }
    if (method === 'storage.remove') {
      standaloneMemory.delete(params.key);
      try {
        const db = await openCatalogCache();
        await new Promise((resolve, reject) => {
          const transaction = db.transaction('standalone', 'readwrite');
          transaction.objectStore('standalone').delete(params.key);
          transaction.oncomplete = resolve;
          transaction.onerror = () => reject(transaction.error);
        });
        db.close();
      } catch (_) {
        try { localStorage.removeItem(`book_catalog_${params.key}`); }
        catch (_) { /* memory copy was already removed */ }
      }
      return { success: true };
    }
    if (method === 'app.getConnectivity') return { isOnline: navigator.onLine !== false };
    if (method === 'app.openUrl') {
      const url = safeHttpUrl(params.url);
      if (!url) return false;
      window.open(url, '_blank', 'noopener,noreferrer');
      return true;
    }
    throw new Error(`הפעולה ${method} זמינה רק מתוך אוצריא`);
  }
  function delay(milliseconds) { return new Promise(resolve => setTimeout(resolve, milliseconds)); }
  function unwrap(response) { if (response?.success === false) throw new Error(response?.error?.message || response?.error?.code || 'Otzaria API error'); if (response && Object.hasOwn(response, 'data')) return response.data; if (response && Object.hasOwn(response, 'value')) return response.value; return response; }
  function normalizeArray(value) { if (Array.isArray(value)) return value; for (const key of ['books', 'items', 'results', 'matches']) if (Array.isArray(value?.[key])) return value[key]; return []; }
  function numericId(value) { const result = Number(value); return Number.isInteger(result) && result >= 0 ? result : null; }
  function clean(value) { return typeof value === 'string' ? value.trim() : value === null || value === undefined ? '' : String(value).trim(); }
  function normalizeText(value) {
    // ASCII and unpointed Hebrew are already NFKD-stable. Keep the full
    // Unicode fallback for compatibility characters, marks and other scripts.
    let text = clean(value);
    if (/[^\x00-\x7f\u05d0-\u05ea]/.test(text)) {
      text = text.normalize('NFKD').replace(/[\u0591-\u05c7]/g, '');
    }
    return text.replace(/[ךםןףץ]/g, letter => 'כמנפצ'['ךםןףץ'.indexOf(letter)])
      .replace(/['"׳״.,;:()\[\]{}\-_/\\\s]+/g, ' ').trim().toLowerCase();
  }
  function normalizeAuthorKey(value) {
    if (value == null || value === '') return '';
    const raw = typeof value === 'string' ? value : String(value);
    const cached = authorKeyCache.get(raw);
    if (cached !== undefined) return cached;
    const normalized = computeAuthorKey(raw);
    authorKeyCache.set(raw, normalized);
    return normalized;
  }
  function computeAuthorKey(value) {
    const original = normalizeText(value);
    if (!original) return '';
    let name = original;
    let changed = true;
    while (changed && name) {
      changed = false;
      for (const prefix of AUTHOR_PREFIXES) {
        if (name.startsWith(`${prefix} `)) { name = name.slice(prefix.length + 1).trim(); changed = true; break; }
      }
    }
    changed = true;
    while (changed && name) {
      changed = false;
      for (const suffix of AUTHOR_SUFFIXES) {
        if (name.endsWith(` ${suffix}`)) { name = name.slice(0, -(suffix.length + 1)).trim(); changed = true; break; }
      }
    }
    // A known minor catalogue variation: an author may appear once as
    // "פלוני" and elsewhere as "פלוני בן אברהם". Treat this suffix as a
    // minor author addition for edition grouping, but do not merge blank
    // authors or unrelated names.
    for (const suffix of AUTHOR_MINOR_SUFFIXES) {
      if (name.endsWith(` ${suffix}`)) { name = name.slice(0, -(suffix.length + 1)).trim(); break; }
    }
    return name || original;
  }
  function bookDisplayTitle(book) {
    // The host's title is authoritative and already includes the volume when
    // applicable (Otzaria PR #5687). Keep volume as metadata, not a local suffix.
    return clean(book?._groupDisplayTitle || book?.displayTitle || book?.title);
  }

  function normalizedEditionTitle(value) {
    let title = clean(value);
    // These catalogue annotations describe notes attached to a work, not a
    // different work. Keep the original title on each edition record.
    if (!title.startsWith('הערות')) return title;
    title = title.replace(/^\s*(?:הערות\s+בא[וּו]?תיות\s+על|הערות\s+במספרים\s+על|הערות\s+על)\s*/u, '');
    return clean(title);
  }
  function unofficialDatabaseBook(book) {
    const identity = [book?.attachedDatabase, book?.repository, book?.databaseName, book?.database_name, book?.filePath, book?.bookUid, book?.source]
      .map(value => typeof value === 'object' ? JSON.stringify(value) : clean(value)).join(' ');
    const key = normalizeText(identity).replace(/[^a-z0-9\u0590-\u05ff]/gu, '');
    return key.includes('unofficialbooks') || key.includes('מאגרספריםלארשמי');
  }
  let authorTitleSetCache = createCatalogWeakMemo('memo:author-title');
  // Derived edition keys are expensive to normalize for hundreds of thousands of records.
  // Cache by book object and discard the cache whenever catalogue data are invalidated.
  let editionGroupKeyCache = createCatalogWeakMemo('memo:edition');
  const editionTitleCache = createSearchTextCache(1024, 128 * 1024);
  function normalizedEditionKeyTitle(raw) {
    let title = editionTitleCache.get(raw);
    if (title === undefined) {
      title = normalizeText(titleSortValue(normalizedEditionTitle(raw)));
      editionTitleCache.set(raw, title);
    }
    return title;
  }
  const authorTitlePathMemo = new Map();
  let lastOrdinaryPath = null;
  function authorTitleSetGroup(book) {
    if (!book || typeof book !== 'object') return null;
    const rawPath = clean(book.path || book.categoryPath || '');
    // Adjacent editions often share a path even after the bounded path
    // dictionary is full. Only the negative folder predicate is reusable.
    if (rawPath === lastOrdinaryPath) return null;
    // For NFKD-stable ASCII/unpointed Hebrew, a required word cannot be
    // introduced by normalization. Memoize the path predicate once for shared
    // folders, never per ordinary book. Unusual Unicode follows the exact path.
    let matchesPath = authorTitlePathMemo.get(rawPath);
    if (matchesPath === undefined) {
      matchesPath = (/גאוני[מם]/u.test(rawPath) || /[^\x00-\x7f\u05d0-\u05ea]/u.test(rawPath)) &&
        normalizeText(rawPath).includes(UNOFFICIAL_LETTER_PATH);
      if (authorTitlePathMemo.size < 4096 && rawPath.length <= 512) authorTitlePathMemo.set(rawPath, matchesPath);
    }
    if (!matchesPath) {
      if (rawPath.length <= 512) lastOrdinaryPath = rawPath;
      return null;
    }
    if (authorTitleSetCache.has(book)) return authorTitleSetCache.get(book);
    const result = computeAuthorTitleSetGroup(book, true);
    if (result) authorTitleSetCache.set(book, result);
    return result;
  }
  const UNOFFICIAL_LETTER_PATH = normalizeText('שו״ת גאונים איגרות');
  function computeAuthorTitleSetGroup(book, pathMatched = false) {
    const kind = pathMatched || normalizeText(book?.path || book?.categoryPath || '').includes(UNOFFICIAL_LETTER_PATH) ? 'letters' : '';
    if (!kind || !unofficialDatabaseBook(book)) return null;
    const author = clean(book?.author);
    const authorKey = normalizeAuthorKey(author);
    if (!authorKey) return null;
    // Only group records whose metadata other than the title is identical.
    // IDs, filenames and serial numbers are record identities, not shared metadata.
    const signature = [
      authorKey, normalizeText(book?.path), normalizeText(book?.type), normalizeText(book?.topics),
      normalizeText(book?.publisher), normalizeText(book?.printingPlace), normalizeText(book?.printingYear),
      normalizeText(book?.extraTitles), normalizeText(book?.additionalAuthors), normalizeText(book?.note),
      normalizeText(book?.source), normalizeText(repositoryKey(book)), normalizeText(book?.volume)
    ].join('\u0001');
    return { key: `author-title-set:${kind}\u0000${signature}`, title: `${kind === 'songs' ? 'שירי' : 'איגרות'} ${author}`, kind: 'author-title-set' };
  }
  function editionGroupKey(book, special = undefined) {
    if (!book || typeof book !== 'object') return '';
    if (editionGroupKeyCache.has(book)) return editionGroupKeyCache.get(book);
    if (special === undefined) special = authorTitleSetGroup(book);
    let key = '';
    if (book?._personalFolderGroupKey) key = book._personalFolderGroupKey;
    else if (special) key = special.key;
    else {
      const author = normalizeAuthorKey(book?.author);
      const title = author ? normalizedEditionKeyTitle(bookDisplayTitle(book)) : '';
      key = title && author ? `title:${title}\u0000${author}` : '';
    }
    editionGroupKeyCache.set(book, key);
    return key;
  }
  function groupCatalogEditions(books) {
    const result = [], groups = new Map(), owned = new WeakSet();
    const groupedMode = state.refreshSettings.showEditions !== false;
    for (const book of books || []) appendCatalogGroup(book, groupedMode, result, groups, owned);
    for (let i = 0; i < result.length; i++) result[i] = finalizeCatalogGroup(result[i], owned);
    return result;
  }

  let repositoryRankSource = null;
  let repositoryRankCache = new Map();
  function repositoryRanks() {
    if (repositoryRankSource !== state.repositoryOrder) {
      repositoryRankSource = state.repositoryOrder;
      repositoryRankCache = new Map(state.repositoryOrder.map((name, index) => [name, index]));
    }
    return repositoryRankCache;
  }
  function uniqueRepositoryLabels(books) {
    const unique = new Set();
    for (const book of books || []) { const value = repositoryKey(book); if (value) unique.add(value); }
    const values = [...unique];
    if (values.length < 2) return values;
    const rank = repositoryRanks();
    return values.sort((a, b) => { const ar = rank.get(a), br = rank.get(b); if (ar !== undefined || br !== undefined) { if (ar === undefined) return 1; if (br === undefined) return -1; if (ar !== br) return ar - br; } return catalogCompare(a, b); });
  }

  function repositoryDisplayValue(book) {
    if (Array.isArray(book?._repositoryLabels) && book._repositoryLabels.length) {
      return book._repositoryLabels.join('\n');
    }
    return repositoryKey(book);
  }
  function bookSearchHaystack(book) {
    // A complete first scan fills this cache only up to its byte budget.
    // Different queries then reuse the normalized text without repeating all
    // the expensive Hebrew normalization and per-book concatenation.
    let haystack = coldQueryDocs.get(book);
    if (haystack !== undefined) return haystack;
    haystack = searchCache.get(book);
    if (haystack === undefined) {
      // Normalizing the whole document once is dramatically cheaper for
      // uncached full-catalogue searches than 15 field-cache lookups per book.
      // Field-qualified searches continue using their own normalized cache.
      const lead = [bookDisplayTitle(book), book.extraTitles].join(' ');
      const shared = [book.author, book.additionalAuthors, book.topics, book.repository, repositoryLabel(book)].join(' ');
      const tail = [book.serialNumber, book.publisher, book.printingPlace, book.printingYear, book.path, book.type, displayFileType(book.type)].join(' ');
      const note = book.note;
      // Metadata repeats heavily across editions. Reuse only pure string
      // normalization of the repeated middle, using the existing bounded
      // field cache; unique serial/path strings remain uncached.
      const parts = [normalizeText(lead), normalizedSearchValue(shared), normalizeText(tail),
        typeof note === 'string' ? normalizedSearchValue(note) : normalizeText([note].join(' '))];
      haystack = parts.filter(Boolean).join(' ');
      if (coldQueryDocBytes + haystack.length * 2 + 32 > COLD_QUERY_DOC_LIMIT) searchCache.set(book, haystack);
    }
    const cost = haystack.length * 2 + 32; // string and weak-entry overhead
    if (coldQueryDocBytes + cost <= COLD_QUERY_DOC_LIMIT) {
      coldQueryDocs.set(book, haystack);
      coldQueryDocBytes += cost;
      coldQueryDocCount++;
      if ((coldQueryDocCount & 255) === 0) scheduleCatalogMemorySync();
    }
    return haystack;
  }

  function createSearchTextCache(maxEntries, maxCodeUnits, entryOverheadBytes = 256) {
    const entries = new Map();
    // Text includes both retained keys and values. The fixed charge estimates
    // Map/node/string headers and recency links; it is not a heap measurement.
    const maxBytes = maxCodeUnits * 2;
    let codeUnits = 0, oldest = null, newest = null, reads = 0;
    const unlink = entry => {
      if (entry.previous) entry.previous.next = entry.next;
      else oldest = entry.next;
      if (entry.next) entry.next.previous = entry.previous;
      else newest = entry.previous;
    };
    const append = entry => {
      entry.previous = newest; entry.next = null;
      if (newest) newest.next = entry;
      else oldest = entry;
      newest = entry;
    };
    const remove = key => {
      const entry = entries.get(key);
      if (!entry) return false;
      codeUnits -= entry.units;
      unlink(entry);
      return entries.delete(key);
    };
    return {
      get(key) {
        const entry = entries.get(key);
        if (!entry) return undefined;
        // Map delete/reinsert on every hit creates churn for repeated metadata
        // and makes oldest-key iteration walk deleted slots during broad scans.
        if (entry !== newest) { unlink(entry); append(entry); }
        if (++reads % 256 === 0) catalogMemoryBudget.touch(this === searchCache ? 'text:document' : 'text:fields');
        return entry.value;
      },
      set(key, value) {
        const valueUnits = typeof value === 'string' ? value.length :
          Object.values(value).reduce((sum, text) => sum + (typeof text === 'string' ? text.length : 0), 0);
        const units = valueUnits + (typeof key === 'string' ? key.length : 0);
        remove(key);
        if (maxEntries < 1 || units * 2 + entryOverheadBytes > maxBytes) return;
        while (entries.size && (entries.size >= maxEntries ||
            (codeUnits + units) * 2 + (entries.size + 1) * entryOverheadBytes > maxBytes)) remove(oldest.key);
        const entry = { key, value, units, previous: null, next: null };
        entries.set(key, entry); append(entry); codeUnits += units; scheduleCatalogMemorySync();
      },
      delete: remove,
      clear() { entries.clear(); codeUnits = 0; oldest = newest = null; },
      stats() { return { entries: entries.size, codeUnits, estimatedBytes: codeUnits * 2 + entries.size * entryOverheadBytes,
        maxEntries, maxCodeUnits, maxBytes, entryOverheadBytes }; }
    };
  }

  function normalizedSearchValue(value) {
    const raw = value == null ? '' : typeof value === 'string' ? value : String(value);
    // These strings are already invariant under normalizeText. In particular,
    // unique numeric serials should not displace reusable metadata from the LRU.
    if (!raw || /^[a-z0-9]+$/.test(raw)) return raw;
    let normalized = searchFieldCache.get(raw);
    if (normalized === undefined) {
      normalized = normalizeText(raw);
      searchFieldCache.set(raw, normalized);
    }
    return normalized;
  }
  function matchesBookQuery(book, normalizedQuery) {
    const haystack = bookSearchHaystack(book);
    const words = normalizedQuery.split(' ').filter(Boolean);
    return words.every(word => haystack.includes(word));
  }
  const SEARCH_FIELD_ALIASES = new Map(Object.entries({
    repository: ['מאגר', 'שם המאגר', 'ספרייה', 'מקור'],
    publisher: ['הוצאה', 'הוצאת', 'מוציא לאור', 'מו״ל'],
    bookNames: ['שם', 'ספר', 'שם הספר'],
    type: ['סוג', 'סוג קובץ', 'סוג הקובץ', 'פורמט'],
    author: ['מחבר', 'שם המחבר', 'מחבר הספר', 'מאת'],
    topics: ['נושא', 'נושאים', 'נושא הספר', 'תחום'],
    printingPlace: ['מקום', 'מקום הדפסה', 'מקום הדפוס', 'עיר הדפסה'],
    printingYear: ['שנה', 'שנת הדפסה', 'שנת הוצאה'],
    printing: ['הדפסה'],
    note: ['הערה', 'הערות'],
    path: ['נתיב', 'נתיב הקובץ', 'נתיב הספרייה', 'מיקום']
  }).flatMap(([field, names]) => names.map(name => [name, field])));
  const combinedSearchFields = new Map([
    ['bookNames', ['title', 'extraTitles']],
    ['printing', ['printingPlace', 'printingYear']]
  ]);
  function searchPrefix(text) {
    return text.trim().replace(/\s+/gu, ' ').replace(/"/g, '״');
  }
  function parseAdvancedQuery(value) {
    const clauses = [];
    for (const item of clean(value).split(',')) {
      const part = item.trim(), colon = part.indexOf(':');
      const key = colon > 0 ? searchPrefix(part.slice(0, colon)) : '';
      const field = SEARCH_FIELD_ALIASES.get(key);
      const rawValue = (colon > 0 ? part.slice(colon + 1) : part).trim().replace(/^['"]|['"]$/g, '').trim();
      if (!rawValue) continue;
      if (key === 'חסר') {
        const missing = SEARCH_FIELD_ALIASES.get(searchPrefix(rawValue)) || rawValue;
        // An explicitly missing primary title keeps its historical meaning.
        clauses.push({ kind: 'missing', field: missing === 'bookNames' ? 'title' : missing });
      } else if (field) {
        const clause = { kind: 'field', field, value: normalizeText(rawValue), rawValue };
        const fields = combinedSearchFields.get(field);
        if (fields) clause.alternatives = fields.map(member => ({ ...clause, field: member }));
        clauses.push(clause);
      } else {
        clauses.push({ kind: key === 'לא' ? 'not' : 'text', value: normalizeText(rawValue) });
      }
    }
    return { clauses };
  }
  function isRepositoryOnlySearch(queryOrText) {
    const parsed = typeof queryOrText === 'string' ? parseAdvancedQuery(queryOrText) : queryOrText;
    return Boolean(parsed?.clauses?.length) && parsed.clauses.every(clause =>
      clause.kind === 'field' && clause.field === 'repository'
    );
  }

  function repositoryOnlyCandidates(sourceBooks, parsedQuery) {
    const clauses = parsedQuery?.clauses || [];
    const candidates = new Set();
    for (const book of sourceBooks) {
      const value = advancedFieldValue(book, 'repository');
      if (clauses.every(clause => value.includes(clause.value))) candidates.add(book);
    }
    return candidates;
  }

  function advancedFieldValue(book, field) {
    let value;
    switch (field) {
      case 'printing': return advancedFieldValue(book, 'printingPlace') || advancedFieldValue(book, 'printingYear');
      case 'title': value = clean(bookDisplayTitle(book)); break;
      case 'author': value = [book?.author, book?.additionalAuthors].filter(Boolean).join(' '); break;
      case 'topics': value = clean(book?.topics); break;
      case 'printingYear': value = clean(book?.printingYear); break;
      case 'repository': value = [book?.repository, repositoryLabel(book)].filter(Boolean).join(' '); break;
      case 'type': value = [book?.type, displayFileType(book?.type)].filter(Boolean).join(' '); break;
      case 'publisher': value = clean(book?.publisher); break;
      case 'printingPlace': value = clean(book?.printingPlace); break;
      case 'path': value = clean(book?.path); break;
      case 'note': value = clean(book?.note); break;
      default: value = clean(book?.[field]); break;
    }
    return normalizedSearchValue(value);
  }
  // Mixed field + free-text queries already have a narrow candidate set from
  // the field index. Avoid constructing and normalizing one large all-fields
  // haystack for every candidate: check the existing per-field cache and stop
  // as soon as each query word is found. This adds no persisted index data.
  const MIXED_TEXT_SEARCH_FIELDS = [
    'title', 'extraTitles', 'author', 'topics', 'repository', 'serialNumber',
    'publisher', 'printingPlace', 'printingYear', 'path', 'type', 'note'
  ];
  // A parsed clause can be evaluated against hundreds of thousands of books.
  // Cache tokenization per clause, without holding old queries in memory.
  const searchClauseWordCache = new WeakMap();
  function searchClauseWords(clause) {
    const value = clause.value;
    const cached = searchClauseWordCache.get(clause);
    if (cached && cached.value === value) return cached.words;
    const words = value.split(' ').filter(Boolean);
    searchClauseWordCache.set(clause, { value, words });
    return words;
  }
  function prepareMixedFieldTextVerification(parsedQuery, shortTextIndexed) {
    const clauses = [];
    for (const clause of parsedQuery.clauses) {
      if (clause.kind === 'text') {
        const words = searchClauseWords(clause).filter(word =>
          !shortTextIndexed || Array.from(word).length > 2);
        if (words.length) clauses.push({ ...clause, words });
      } else if (clause.alternatives || clause.kind !== 'field' || Array.from(clause.value).length > 3 ||
          (clause.field === 'printingYear' && /^\d{3,4}\s*[-–—]\s*\d{3,4}$/.test(clause.rawValue || ''))) {
        clauses.push(clause);
      }
    }
    // A one/two-letter text posting and a field posting up to three characters
    // are exact. Their intersection already proved those clauses for each book.
    return { clauses };
  }

  function matchesMixedFieldTextQuery(book, parsedQuery, stats) {
    return (parsedQuery?.clauses || []).every(clause => {
      if (clause.kind === 'text') {
        const words = clause.words || searchClauseWords(clause);
        return words.every(word => {
          for (const field of MIXED_TEXT_SEARCH_FIELDS) {
            if (stats) stats.fieldChecks += 1;
            const value = advancedFieldValue(book, field);
            if (value.includes(word) || fuzzyTextContains(value, word)) return true;
          }
          return false;
        });
      }
      if (clause.alternatives) return matchesAdvancedQuery(book, { clauses: [clause] });
      if (clause.kind === 'field') {
        const value = advancedFieldValue(book, clause.field);
        if (clause.field === 'printingYear' && /^\d{3,4}\s*[-–—]\s*\d{3,4}$/.test(clause.rawValue || '')) {
          const [start, end] = clause.rawValue.split(/\s*[-–—]\s*/).map(Number);
          return (clean(value).match(/\d{3,4}/g) || []).some(year => Number(year) >= start && Number(year) <= end);
        }
        return value.includes(clause.value) || fuzzyTextContains(value, clause.value);
      }
      return matchesAdvancedQuery(book, { clauses: [clause] });
    });
  }
  // Once the bounded document cache is full, a broad scan must not repeatedly
  // allocate and evict thousands of normalized documents. For a single Hebrew
  // or ASCII word, punctuation only introduces boundaries; final letters and
  // ASCII case can be matched directly. Other Unicode uses the exact old path.
  function compileRawWordMatcher(word) {
    if (!/^[a-z0-9\u05d0-\u05ea]+$/.test(word)) return null;
    const equivalents = { 'כ': '[כך]', 'מ': '[מם]', 'נ': '[נן]', 'פ': '[פף]', 'צ': '[צץ]' };
    return new RegExp(Array.from(word, letter => equivalents[letter] || letter).join(''), 'i');
  }
  function exactOverflowWordMatch(book, matcher, word) {
    const cached = coldQueryDocs.get(book) ?? searchCache.get(book);
    if (cached !== undefined) return cached.includes(word);
    const title = bookDisplayTitle(book);
    // A field boundary is a space. An exact raw match in stable title text
    // already proves an unbroken word, regardless of Unicode in other fields.
    if (matcher.test(title)) return true;
    const raw = [title, book.extraTitles, book.author, book.additionalAuthors,
      book.topics, book.repository, repositoryLabel(book), book.serialNumber, book.publisher,
      book.printingPlace, book.printingYear, book.path, book.type, displayFileType(book.type), book.note].join(' ');
    // No compatibility characters, combining marks or non-ASCII whitespace:
    // the original normalization cannot create a new unbroken word here.
    if (!/[^\x00-\x7f\u05d0-\u05ea]/.test(raw)) return matcher.test(raw);
    return normalizeText(raw).includes(word);
  }
  function exactIndependentWordMatch(book, matcher, word) {
    const cached = coldQueryDocs.get(book) ?? searchCache.get(book);
    if (cached !== undefined) return cached.includes(word);
    const contains = value => {
      const raw = value == null ? '' : String(value);
      return matcher.test(raw) || (/[^\x00-\x7f\u05d0-\u05ea]/.test(raw) && normalizeText(raw).includes(word));
    };
    // Single words cannot cross the spaces separating fields. Check the most
    // common matches first, without allocating the combined document.
    return contains(bookDisplayTitle(book)) || contains(book.author) || contains(book.topics) ||
      contains(book.repository) || contains(repositoryLabel(book)) || contains(book.additionalAuthors) ||
      contains(book.extraTitles) || contains(book.note) || contains(book.path) || contains(book.publisher) ||
      contains(book.printingPlace) || contains(book.printingYear) || contains(book.serialNumber) ||
      contains(book.type) || contains(displayFileType(book.type));
  }
  function createRepositoryVerifier(clauses) {
    const simple = new Map(), rawMatches = new Map();
    return book => {
      const rawRepo = book.repository;
      if (typeof rawRepo === 'string' && rawRepo) {
        let hit = rawMatches.get(rawRepo);
        if (hit === undefined) { const value = normalizeText(rawRepo); hit = clauses.every(clause => value.includes(clause.value)); if (rawMatches.size < 128 && rawRepo.length <= 256) rawMatches.set(rawRepo, hit); }
        if (hit) return true;
      }
      // Attached or unusual records retain the full normalization path.
      const source = book.source, raw = book.repository || '', provider = book.external?.provider || '';
      if ((source === 'external' || source === 'manual' || source === 'library' || source === 'o' || source === 'user' || source === 'u') &&
          typeof raw === 'string' && typeof provider === 'string' && raw.length <= 256 && provider.length <= 64 &&
          hasPlainRepository(book)) {
        // Only external rows consult the provider. All admitted sources are
        // fixed tokens, so the first separator forms an unambiguous key.
        const key = source === 'external' ? JSON.stringify([source, raw, provider]) : source + '\u0000' + raw;
        const cached = simple.get(key);
        if (cached !== undefined) return cached;
        const value = advancedFieldValue(book, 'repository'), matched = clauses.every(clause => value.includes(clause.value));
        if (simple.size < 128) simple.set(key, matched);
        return matched;
      }
      const value = advancedFieldValue(book, 'repository');
      return clauses.every(clause => value.includes(clause.value));
    };
  }
  function createSingleFieldWordVerifier(clause) {
    if (clause.alternatives) {
      const checks = clause.alternatives.map(createSingleFieldWordVerifier);
      return checks.every(Boolean) ? book => checks.some(check => check(book)) : null;
    }
    if (clause.field === 'printingYear' && /^\d{3,4}\s*[-–—]\s*\d{3,4}$/.test(clause.rawValue)) return null;
    const word = clause.value, matcher = compileRawWordMatcher(word);
    if (!matcher) return null;
    const memo = new Map(); let units = 0;
    const literal = /^[\u05d0-\u05ea0-9]+$/.test(word) && !/[כמנפצ]/.test(word);
    const test = value => {
      if (value == null || value === '') return false;
      const raw = typeof value === 'string' ? value : String(value);
      const previous = memo.get(raw);
      if (previous !== undefined) return previous;
      const matched = (literal ? raw.includes(word) : matcher.test(raw)) || (/[^\x00-\x7f\u05d0-\u05ea]/.test(raw) && normalizeText(raw).includes(word));
      if (memo.size < 256 && units + raw.length <= 4096) { memo.set(raw, matched); units += raw.length; }
      return matched;
    };
    switch (clause.field) {
      case 'title': return book => test(bookDisplayTitle(book));
      case 'author': return book => test(book.author || '') || test(book.additionalAuthors || '');
      case 'repository': return book => test(book.repository || '') || test(repositoryLabel(book));
      case 'type': return book => test(book.type || '') || test(displayFileType(book.type));
      default: return book => test(book[clause.field]);
    }
  }
  function createBroadWordVerifier(matcher, word) {
    // Local, bounded memo for repeated catalogue metadata; never retains book
    // objects or survives the query. Unique titles/path strings are not cached.
    const test = value => {
      const raw = value == null ? '' : String(value);
      return matcher.test(raw) || (/[^\x00-\x7f\u05d0-\u05ea]/.test(raw) && normalizeText(raw).includes(word));
    };
    // Test consecutive identical editions once without retaining a title
    // or path dictionary. Keep the Unicode fallback for pointed text.
    const lastValue = () => {
      let previous, matched;
      return value => {
        if (typeof value !== 'string' || value.length > 1024) return test(value);
        if (value !== previous) { previous = value; matched = test(value); }
        return matched;
      };
    };
    const titleMatches = lastValue(), pathMatches = lastValue();
    const checkDocuments = coldQueryDocBytes > 0 || searchCache.stats().entries > 0;
    const repeated = new Map(); let units = 0;
    const memo = value => {
      if (value == null || value === '') return false;
      const raw = String(value);
      const cached = repeated.get(raw);
      if (cached !== undefined) return cached;
      const matched = test(raw);
      if (repeated.size < 512 && units + raw.length <= 8192) { repeated.set(raw, matched); units += raw.length; }
      return matched;
    };
    return book => {
      if (checkDocuments) {
        const cached = coldQueryDocs.get(book) ?? searchCache.get(book);
        if (cached !== undefined) return cached.includes(word);
      }
      return memo(book.repository) || memo(book.topics) || memo(book.author) ||
        titleMatches(bookDisplayTitle(book)) || memo(book.additionalAuthors) || memo(book.note) ||
        pathMatches(book.path) || memo(book.publisher) || memo(book.printingPlace) ||
        memo(book.extraTitles) || memo(book.printingYear) || test(book.serialNumber) ||
        memo(book.type) || memo(displayFileType(book.type)) || memo(physicalRepositoryLabel(book));
    };
  }
  function fuzzyEditDistanceWithin(left, right, limit) {
    const a = Array.from(left), b = Array.from(right);
    if (Math.abs(a.length - b.length) > limit) return false;
    let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
      const current = new Array(b.length + 1); current[0] = i;
      let rowMinimum = i;
      for (let j = 1; j <= b.length; j++) {
        current[j] = Math.min(previous[j] + 1, current[j - 1] + 1,
          previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        rowMinimum = Math.min(rowMinimum, current[j]);
      }
      if (rowMinimum > limit) return false;
      previous = current;
    }
    return previous[b.length] <= limit;
  }
  function fuzzyWordLimit(word) {
    // Approximate matching is for lexical words only. Numeric identifiers,
    // years and ranges must retain their exact/range semantics.
    if (!/[a-z\u05d0-\u05ea]/i.test(word)) return 0;
    const length = Array.from(word).length;
    return length >= 8 ? 2 : length >= 4 ? 1 : 0;
  }
  function fuzzyTokenMatches(candidate, queryWord) {
    const length = Array.from(queryWord).length;
    // Four-letter queries only tolerate one insertion/deletion, not
    // substitutions. This catches a duplicated/missing character while
    // avoiding broad fuzzy matches on short Hebrew words.
    if (length === 4 && Math.abs(Array.from(candidate).length - length) !== 1) return false;
    return fuzzyEditDistanceWithin(candidate, queryWord, fuzzyWordLimit(queryWord));
  }
  function fuzzyTextContains(haystack, queryValue) {
    if (haystack.includes(queryValue)) return true;
    // Callers pass already-normalized clause tokens; do not renormalize
    // the same query once per candidate book during a cold scan.
    const queryWords = String(queryValue).split(' ').filter(Boolean);
    if (!queryWords.length || queryWords.some(word => !fuzzyWordLimit(word))) return false;
    const words = haystack.split(' ').filter(Boolean);
    if (queryWords.length === 1) {
      const queryWord = queryWords[0], limit = fuzzyWordLimit(queryWord);
      // A missing space is tolerated only when adjacent catalogue words form
      // one near-exact token. This does not merge unrelated phrase clauses.
      for (let start = 0; start < words.length; start++) {
        let candidate = '';
        for (let width = 1; width <= Math.min(4, words.length - start); width++) {
          candidate += words[start + width - 1];
          if (fuzzyTokenMatches(candidate, queryWord)) return true;
          if (candidate.length > queryWord.length + limit) break;
        }
      }
      return false;
    }
    return queryWords.every(queryWord => {
      const limit = fuzzyWordLimit(queryWord);
      return words.some(word => fuzzyTokenMatches(word, queryWord));
    });
  }

  const advancedVerificationCache = new WeakMap();
  function matchesAdvancedQuery(book, parsedQuery) {
    if (!parsedQuery?.clauses?.length) return true;
    let plan = advancedVerificationCache.get(parsedQuery);
    if (!plan) {
      plan = parsedQuery.clauses.map(clause => ({
        clause, alternatives: clause.alternatives?.map(member => ({ clauses: [member] })), words: clause.kind === 'text' ? searchClauseWords(clause) : null,
        range: clause.field === 'printingYear' && /^\d{3,4}\s*[-–—]\s*\d{3,4}$/.test(clause.rawValue)
          ? clause.rawValue.split(/\s*[-–—]\s*/).map(Number) : null,
        rawMatcher: clause.kind === 'text' && searchClauseWords(clause).length === 1 ? compileRawWordMatcher(searchClauseWords(clause)[0]) :
          clause.kind === 'not' ? compileRawWordMatcher(clause.value) : null,
        cost: clause.kind === 'text' || clause.kind === 'not' ? 2 : clause.field === 'note' ? 1 : 0
      })).sort((a, b) => a.cost - b.cost);
      plan.mixedField = plan.length > 1 && plan.some(item => item.clause.kind === 'field');
      for (const item of plan) item.singleText = item.clause.kind === 'text' && item.words.length === 1;
      advancedVerificationCache.set(parsedQuery, plan);
    }
    let haystack;
    for (const { clause, alternatives, words, range, rawMatcher, singleText } of plan) {
      if (alternatives) {
        if (!alternatives.some(query => matchesAdvancedQuery(book, query))) return false;
        continue;
      }
      if (rawMatcher && !(clause.kind === 'text' && singleText && fuzzyWordLimit(words[0])) &&
          (coldQueryDocBytes >= COLD_QUERY_DOC_LIMIT - 4096 || (plan.mixedField && singleText)) && haystack === undefined) {
        const word = clause.kind === 'text' ? words[0] : clause.value;
        const found = singleText && plan.mixedField ? exactIndependentWordMatch(book, rawMatcher, word) : exactOverflowWordMatch(book, rawMatcher, word);
        if (clause.kind === 'not' ? found : !found) return false;
        continue;
      }
      if (clause.kind === 'text') {
        haystack ??= bookSearchHaystack(book);
        for (const word of words) {
          if (!haystack.includes(word) && !fuzzyTextContains(haystack, word)) return false;
        }
      } else if (clause.kind === 'not') {
        haystack ??= bookSearchHaystack(book);
        if (haystack.includes(clause.value)) return false;
      } else if (clause.kind === 'missing') {
        if (advancedFieldValue(book, clause.field)) return false;
      } else {
        const fieldValue = advancedFieldValue(book, clause.field);
        if (range) {
          // Most catalogue years are a single decimal year. Avoid allocating
          // a regex match array and callback for every record in these scans.
          const simpleYear = fieldValue.length >= 3 && fieldValue.length <= 4 && /^[0-9]+$/.test(fieldValue);
          if (simpleYear) {
            const year = Number(fieldValue);
            if (year < range[0] || year > range[1]) return false;
          } else if (!(fieldValue.match(/\d{3,4}/g) || []).some(year => Number(year) >= range[0] && Number(year) <= range[1])) return false;
        } else if (!fieldValue.includes(clause.value) && !fuzzyTextContains(fieldValue, clause.value)) return false;
      }
    }
    return true;
  }
  function titleSortValue(value) {
    const text = clean(value);
    // A leading catalogue sequence number remains visible, but does not decide
    // the book's alphabetical position. Numbers elsewhere use Explorer-style
    // natural comparison (2 before 10).
    if (!/^[0-9\s\u200e\u200f\u202a-\u202e]/u.test(text)) return text;
    return text.replace(/^[\s\u200e\u200f\u202a-\u202e]*[0-9]+\s*[-_.:–—]?\s*/u, '').trim() || text;
  }
  function inferBookType(book, path = '') {
    if ((book?.type === 'pdf' || book?.type === 'text' || book?.type === 'epub') &&
        book.bookType == null && book.format == null && book.extension == null &&
        book.fileType == null && book.contentType == null && book.mimeType == null) return book.type;
    const candidates = [book?.bookType, book?.format, book?.extension, book?.fileType, book?.contentType, book?.mimeType, book?.type];
    for (const candidate of candidates) {
      const value = clean(candidate).toLowerCase().replace(/^\./, '');
      if (!value || ['book', 'file', 'unknown', 'לא ידוע'].includes(value)) continue;
      if (value.includes('pdf')) return 'pdf';
      if (value.includes('epub')) return 'epub';
      if (value.includes('docx') || value.includes('word')) return 'docx';
      if (value.includes('text') || value.includes('txt') || value.includes('html')) return 'text';
      return value;
    }
    const match = clean(book?.filePath || book?.bookPath || path).match(/\.([a-z0-9]{2,8})(?:$|[?#])/i);
    if (!match) return '';
    const extension = match[1].toLowerCase();
    return extension === 'txt' || extension === 'html' || extension === 'htm' ? 'text' : extension;
  }
  function changeSort(key) {
    const source = combinedBooks(), previous = unfilteredViewCache;
    if (state.sortKey === key) state.sortDirection = state.sortDirection === 'asc' ? 'desc' : 'asc';
    else { state.sortKey = key; state.sortDirection = 'asc'; }
    const next = takeRecentSortView(source, unfilteredViewKey());
    if (previous.source === source && previous.key !== unfilteredViewKey()) rememberSortView(previous, source);
    if (next) { unfilteredViewCache = next; scheduleCatalogMemorySync(); }
    document.querySelectorAll('[data-sort-key]').forEach(button => {
      const active = button.dataset.sortKey === state.sortKey;
      button.classList.toggle('active', active);
      if (active) button.dataset.direction = state.sortDirection;
      else delete button.dataset.direction;
      button.setAttribute('aria-sort', active ? (state.sortDirection === 'asc' ? 'ascending' : 'descending') : 'none');
    });
    if (searchInProgress && appliedSearchQuery.trim()) runPendingSearch(appliedSearchQuery);
    else render();
    persistSortPreference();
  }
  function beginColumnDrag(event, key) {
    draggedColumnKey = key; suppressSortClick = true;
    event.currentTarget.classList.add('dragging');
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('text/plain', key);
  }
  function markColumnDrop(event, button) {
    if (!draggedColumnKey || draggedColumnKey === (button.dataset.sortKey || button.dataset.columnKey)) return;
    event.preventDefault(); event.dataTransfer.dropEffect = 'move';
    const after = event.clientX < button.getBoundingClientRect().left + button.getBoundingClientRect().width / 2;
    button.classList.toggle('drop-after', after); button.classList.toggle('drop-before', !after);
  }
  function clearColumnDropMarks(button) { button.classList.remove('drop-before', 'drop-after'); }
  function dropColumn(event, targetKey) {
    event.preventDefault();
    if (!draggedColumnKey || draggedColumnKey === targetKey) return endColumnDrag();
    const rect = event.currentTarget.getBoundingClientRect();
    const after = event.clientX < rect.left + rect.width / 2;
    state.columnOrder = reorderColumnKeys(state.columnOrder, draggedColumnKey, targetKey, after);
    endColumnDrag(); refreshCatalogColumns(); persistColumnOrder();
  }
  function endColumnDrag() {
    document.querySelectorAll('.column-header, .column-header-cell').forEach(button => { button.classList.remove('dragging', 'drop-before', 'drop-after'); });
    draggedColumnKey = '';
    setTimeout(() => { suppressSortClick = false; }, 0);
  }
  function reorderColumnKeys(order, draggedKey, targetKey, after = false) {
    const result = order.filter(key => key !== draggedKey);
    const targetIndex = result.indexOf(targetKey);
    if (targetIndex < 0) return [...result, draggedKey];
    result.splice(targetIndex + (after ? 1 : 0), 0, draggedKey);
    return result;
  }
  function sortValue(book, key) {
    let values = sortCache.get(book);
    if (!values) { values = new Map(); sortCache.set(book, values); }
    if (key === 'repository' && values.get('_repositoryOrder') !== state.repositoryOrder) {
      values.delete(key);
      values.set('_repositoryOrder', state.repositoryOrder);
    }
    if (!values.has(key)) {
      if (key === 'repository') {
        const { rank, firstLabel } = repositorySortInfo(book);
        values.set(key, rank !== Number.MAX_SAFE_INTEGER ? `\u0000${String(rank).padStart(6, '0')}` : `\u0001${firstLabel}`);
      } else values.set(key, key === 'title' ? catalogSortTitle(book) : columnValue(book, key));
      sortCache.set(book, values);
    }
    return values.get(key);
  }

  function catalogSortTitle(book) {
    // Sort retained author-grouped letter collections by their synthetic title.
    const special = authorTitleSetGroup(book);
    return titleSortValue(special?.title || bookDisplayTitle(book));
  }
  function languageSortBucket(value) {
    const text = clean(value);
    if (!text) return 2;
    return /[\u0590-\u05FF]/u.test(text) ? 0 : 1;
  }
  function catalogCompare(a, b) {
    return languageSortBucket(a) - languageSortBucket(b) || naturalCollator.compare(a, b);
  }
  function compareRepositoryOrder(a, b) {
    return compareRepositorySortInfo(repositorySortInfo(a), repositorySortInfo(b));
  }
  function repositorySortInfo(book) {
    const ranks = repositoryRanks(), label = repositoryKey(book);
    const editions = book?._editionGroup;
    if (!editions?.length) return { rank: ranks.get(label) ?? Number.MAX_SAFE_INTEGER, label, firstLabel: label };
    let rank = Number.MAX_SAFE_INTEGER, firstLabel = '';
    for (let i = 0; i < editions.length; i++) {
      const itemLabel = editions[i] === book ? label : repositoryKey(editions[i]);
      if (i === 0) firstLabel = itemLabel;
      const value = ranks.get(itemLabel);
      if (value !== undefined && value < rank) rank = value;
    }
    return { rank, label, firstLabel };
  }
  function compareRepositorySortInfo(a, b) {
    return a.rank - b.rank || (a.label === b.label ? 0 : naturalCollator.compare(a.label, b.label));
  }

  function decorateCatalogSortRow(book, index, key, title = catalogSortTitle(book), repositoryMemo = null, direct = false) {
    const repositorySort = repositoryMemo && !book?._editionGroup?.length
      ? physicalRepositorySortInfo(book, repositoryMemo) : repositorySortInfo(book);
    const primary = key === 'title' ? title : !direct ? sortValue(book, key) : key === 'repository'
      ? (repositorySort.rank !== Number.MAX_SAFE_INTEGER ? `\u0000${String(repositorySort.rank).padStart(6, '0')}` : `\u0001${repositorySort.firstLabel}`)
      : columnValue(book, key);
    const identity = clean(book.bookUid || book.uid || book.id);
    const titleBucket = languageSortBucket(title);
    return { book, index, primary, title, identity, titleBucket,
      primaryBucket: key === 'title' ? titleBucket : languageSortBucket(primary),
      identityBucket: languageSortBucket(identity), repositorySort };
  }

  function physicalRepositorySortInfo(book, memo) {
    const label = repositoryKey(book);
    let info = memo.get(label);
    if (!info) {
      info = { rank: repositoryRanks().get(label) ?? Number.MAX_SAFE_INTEGER, label, firstLabel: label };
      if (memo.size < 512) memo.set(label, info);
    }
    return info;
  }

  function compareSortPrimary(a, b) {
    return a.primaryBucket - b.primaryBucket || (a.primary === b.primary ? 0 : naturalCollator.compare(a.primary, b.primary));
  }
  function compareDecoratedCatalogRows(a, b, factor) {
    const primary = compareSortPrimary(a, b);
    if (primary) return factor * primary;
    return compareSortSecondary(a, b);
  }
  function compareSortSecondary(a, b) {
    const left = a.repositorySort, right = b.repositorySort;
    const repository = left === right ? 0 : left.sortOrder !== undefined && right.sortOrder !== undefined
      ? left.sortOrder - right.sortOrder : compareRepositorySortInfo(left, right);
    if (repository) return repository;
    return a.titleBucket - b.titleBucket || (a.title === b.title ? 0 : naturalCollator.compare(a.title, b.title)) ||
      a.identityBucket - b.identityBucket || (a.identity === b.identity ? 0 : naturalCollator.compare(a.identity, b.identity)) || a.index - b.index;
  }

  function sortBookList(books, key = 'title', direction = 'asc', inPlace = false) {
    const factor = direction === 'desc' ? -1 : 1;
    const repositoryMemo = new Map();
    const decorated = books.map((book, index) => decorateCatalogSortRow(book, index, key, catalogSortTitle(book), repositoryMemo));
    decorated.sort((a, b) => compareDecoratedCatalogRows(a, b, factor));
    const result = decorated.map(item => item.book);
    if (inPlace) {
      // Large catalogues can contain 160k+ entries. Passing the entire result
      // as spread arguments to splice exceeds the JS engine's argument limit
      // and throws 'Maximum call stack size exceeded' after a successful load.
      // Preserve the original array identity without a giant argument list.
      books.length = 0;
      for (const item of result) books.push(item);
      return books;
    }
    return result;
  }
  const TOPIC_FORBIDDEN_EXACT = new Set(['ספרים', 'ספרים אישיים', 'שונות', 'חיבורים נוספים', 'ספרים מתוך קובץ שיטות קמאי'].map(normalizeText));
  const TOPIC_FORBIDDEN_FRAGMENTS = ['מאגר', 'יאיר דניאל', 'ספרים שאינם מותאמים לאוצריא'].map(normalizeText);
  const TOPIC_GENERIC = new Set(['ספרות עזר', 'נושאים שונים'].map(normalizeText));
  function splitTopics(value) {
    const topics = clean(value).split(/[,;|]+/).map(clean).map(topic => {
      const folderMatch = topic.match(/^ספרים\s*[-–—]\s*(.+)$/u);
      return clean(folderMatch?.[1] || topic);
    }).filter(topic => {
      const normalized = normalizeText(topic);
      return normalized && !TOPIC_FORBIDDEN_EXACT.has(normalized) && !TOPIC_FORBIDDEN_FRAGMENTS.some(fragment => normalized.includes(fragment));
    });
    const specific = topics.filter(topic => !TOPIC_GENERIC.has(normalizeText(topic)));
    return specific.length ? specific : topics;
  }
  function setBookHoverDetails(target, book, kind, fallback) {
    target.title = ''; // suppress inherited native browser tooltip; only the themed tooltip is wanted
    target.dataset.hoverTooltip = fallback || '';
    bookHoverDetails.set(target, { book, kind });
  }
  function showBookHoverTooltip(target, clientX, clientY, waitMs = 220) {
    hideHoverInfoTooltip();
    hoverInfoTarget = target;
    hoverInfoTooltipTimer = setTimeout(() => {
      hoverInfoTooltipTimer = null;
      if (hoverInfoTarget !== target || !target.isConnected) return;
      const details = bookHoverDetails.get(target);
      const label = (details && hoverDetailsForBook(details.book, details.kind)) || target.dataset.hoverTooltip || '';
      if (!label) return;
      const tooltip = node('div', 'catalog-hover-tooltip', label);
      tooltip.setAttribute('role', 'tooltip');
      document.body.append(tooltip);
      hoverInfoTooltip = tooltip;
      positionHoverInfoTooltip(clientX, clientY);
    }, waitMs);
  }
  function hoverDetailsForBook(book, kind) {
    const editions = Array.isArray(book?._editionGroup) && book._editionGroup.length
      ? book._editionGroup
      : [book];
    const values = kind === 'topics'
      ? editions.flatMap(item => splitTopics(item?.topics))
      : editions.flatMap(item => [clean(item?.author), ...parseCatalogList(item?.additionalAuthors)]);
    const unique = [];
    const seen = new Set();
    for (const value of values) {
      const label = clean(value);
      const key = normalizeText(label);
      if (!label || !key || seen.has(key)) continue;
      seen.add(key);
      unique.push(label);
    }
    if (!unique.length) return '';
    const heading = kind === 'topics' ? 'כל הנושאים בספר: ' : 'כל המחברים בספר: ';
    return heading + unique.join(' · ');
  }
  function canonicalTopicKey(value) {
    const withoutQuotes = clean(value).replace(/['"׳״]/g, '');
    const genericFolder = withoutQuotes.match(/^ספרי\s+(.+?)\s+נוספים$/u);
    return normalizeText(genericFolder?.[1] || withoutQuotes);
  }
  function columnDefinitions() {
    return [
      { key: 'repository', label: 'מאגר' },
      { key: 'publisher', label: 'הודפס בהוצאת' },
      { key: 'title', label: 'שם הספר' },
      { key: 'type', label: 'סוג הקובץ' },
      { key: 'author', label: 'שם המחבר' },
      { key: 'subject', label: 'נושא' },
      { key: 'printingPlace', label: 'מקום הדפסה' },
      { key: 'printingYear', label: 'שנת הדפסה' },
      { key: 'extraTitles', label: 'שמות נוספים' },
      { key: 'additionalAuthors', label: 'מחברים נוספים' },
      { key: 'additionalSubjects', label: 'נושאים נוספים' },
      { key: 'note', label: 'הערות' }
    ];
  }
  function orderedColumnDefinitions() {
    const definitions = columnDefinitions();
    const rank = new Map((state.columnOrder.length ? state.columnOrder : definitions.map(column => column.key)).map((key, index) => [key, index]));
    return [...definitions].sort((a, b) => (rank.get(a.key) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.key) ?? Number.MAX_SAFE_INTEGER));
  }
  function columnValue(book, key) {
    if (book?._personalFolderPlaceholder) return key === 'title' ? clean(book.displayTitle || book.title) : '';
    const editions = book?._editionGroup;
    if (!editions || editions.length <= 1) {
      if (key === 'repository') return repositoryDisplayValue(book);
      if (key === 'title') return bookDisplayTitle(book);
      if (key === 'author') return clean(book?.author);
      if (key === 'type') { const type = displayFileType(book?.type); return type === '—' ? '' : type; }
      if (key === 'subject') return splitTopics(book?.topics)[0] || '';
      if (key === 'additionalSubjects') return splitTopics(book?.topics).slice(1).join(', ');
      return clean(book?.[key]);
    }

    // For a grouped book the main row contains only information shared by
    // every edition. Differences belong exclusively in the editions dialog.
    if (key === 'author') return editionAuthorValue(editions);
    // Repository is intentionally different from the other shared fields:
    // the main row always shows every repository represented by the editions.
    if (key === 'repository') return repositoryDisplayValue(book);
    if (key === 'title') return clean(book?._groupDisplayTitle) || commonEditionValue(editions, item => normalizedEditionTitle(bookDisplayTitle(item)));
    if (key === 'type') return commonEditionValue(editions, item => {
      const type = displayFileType(item?.type);
      return type === '—' ? '' : type;
    });
    // Subjects may be inferred as shared when at least one edition has them,
    // every populated edition agrees, and the remaining editions simply omit them.
    if (key === 'subject') return commonOrPartialEditionValue(editions, item => splitTopics(item?.topics)[0] || '');
    if (key === 'additionalSubjects') return commonOrPartialEditionValue(editions, item => splitTopics(item?.topics).slice(1).join(', '));
    return commonEditionValue(editions, item => clean(item?.[key]));
  }

  function commonOrPartialEditionValue(editions, getter) {
    let first = '', normalized = '';
    for (const edition of editions) {
      const value = clean(getter(edition));
      if (!value) continue;
      const key = normalizeText(value);
      if (!key || (first && key !== normalized)) return '';
      if (!first) { first = value; normalized = key; }
    }
    return first;
  }

  function commonEditionValue(editions, getter) {
    let first = '', normalized = '';
    for (const edition of editions) {
      const value = clean(getter(edition));
      if (!value) return '';
      const key = normalizeText(value);
      if (!key || (first && key !== normalized)) return '';
      if (!first) { first = value; normalized = key; }
    }
    return first;
  }

  function uniqueEditionValues(values) {
    const seen = new Map();
    values.map(clean).filter(Boolean).forEach(value => { const key = normalizeText(value); if (!seen.has(key)) seen.set(key, value); });
    return [...seen.values()];
  }

  function editionAuthorValue(editions) {
    const values = uniqueEditionValues(editions.map(item => clean(item?.author)));
    if (values.length <= 1) return values[0] || '';
    const normalized = new Set(values.map(normalizeAuthorKey).filter(Boolean));
    if (normalized.size === 1) return values.sort((a, b) => b.length - a.length)[0];
    return values.join('\n');
  }
  function columnHasData(key, books) { return books.some(book => columnValue(book, key) !== ''); }
  const CATALOG_DERIVED_COLUMN_KEYS = new Set(['repository', 'title', 'type', 'subject', 'additionalSubjects']);
  function* collectColumnDataKeys(books, visibleOnly = false) {
    const pending = new Set(columnDefinitions().map(column => column.key));
    const available = new Set();
    const hidden = visibleOnly ? ensureHiddenRepositoriesSet() : null;
    let work = 0;
    for (const book of books) {
      if (++work % CATALOG_PREPARE_CHUNK === 0) yield;
      if (hidden?.size && !repositoryIsVisible(book, hidden)) continue;
      for (const key of pending) {
        if (!book?._editionGroup?.length && !book?._personalFolderPlaceholder &&
            !CATALOG_DERIVED_COLUMN_KEYS.has(key) && !clean(book?.[key])) continue;
        if (columnValue(book, key) === '') continue;
        available.add(key); pending.delete(key);
      }
      if (!pending.size) break;
    }
    return available;
  }
  function columnDataKeys(books, visibleOnly = false) {
    return BookCatalogQuery.runSync(collectColumnDataKeys(books, visibleOnly));
  }
  async function columnDataKeysAsync(books, stillCurrent) {
    try {
      return await runCatalogHeavyTask(`view:columns:${++catalogHeavySequence}`, task =>
        BookCatalogQuery.run(collectColumnDataKeys(books, true), {
          pause: () => catalogTaskCheckpoint(task, false), isCurrent: stillCurrent
        }), { optional: false, priority: 10, isCurrent: stillCurrent });
    } catch (error) { if (error?.name === 'AbortError') return null; throw error; }
  }
  function columnsWithData(keys) { return orderedColumnDefinitions().filter(column => !state.hiddenColumns.has(column.key) && keys.has(column.key)); }
  function activeColumns(books) { return columnsWithData(columnDataKeys(books)); }
  let activeColumnsCache = { source: null, sourceCount: -1, hostStamp: null, hostBooksRef: null, manualBooks: null, visibleKey: '', hiddenKey: '', columns: null };
  function activeColumnsForCatalogue(sourceBooks) {
    const startedAt = searchDiagNow();
    if (relatedFilterCacheSnapshot && relatedFilterCacheSnapshot !== sourceBooks) {
      relatedFilterCache.clear(); relatedFilterCacheBytes = 0; relatedFilterCacheSnapshot = null;
    }
    const visibleKey = [...state.hiddenRepositories].sort().join('\u001f');
    const hiddenKey = [...state.hiddenColumns].sort().join('\u001f');
    const orderKey = state.columnOrder.join('\u001f');
    const sameSnapshot = activeColumnsCache.source === sourceBooks && activeColumnsCache.sourceCount === sourceBooks.length &&
      activeColumnsCache.hostBooksRef === state.hostBooks && activeColumnsCache.manualBooks === state.manualBooks;
    if (sameSnapshot && activeColumnsCache.visibleKey === visibleKey && activeColumnsCache.availableKeys) {
      if (activeColumnsCache.hiddenKey !== hiddenKey || activeColumnsCache.orderKey !== orderKey) {
        activeColumnsCache.columns = columnsWithData(activeColumnsCache.availableKeys);
        activeColumnsCache.hiddenKey = hiddenKey;
        activeColumnsCache.orderKey = orderKey;
      }
      diagLog('columns_cache_hit', { catalogueBooks: sourceBooks.length, columns: activeColumnsCache.columns.length, cacheReason: 'same-source', elapsedMs: +(searchDiagNow() - startedAt).toFixed(3) });
      return activeColumnsCache.columns;
    }
    const availableKeys = columnDataKeys(sourceBooks, true);
    const columns = columnsWithData(availableKeys);
    activeColumnsCache = { source: sourceBooks, sourceCount: sourceBooks.length, hostStamp: hostBooksCacheStamp, hostBooksRef: state.hostBooks, manualBooks: state.manualBooks, visibleKey, hiddenKey, orderKey, availableKeys, columns };
    diagLog('columns_cache_miss', { catalogueBooks: sourceBooks.length, columns: columns.length, elapsedMs: +(searchDiagNow() - startedAt).toFixed(3) });
    return columns;
  }
  function displayFileType(value) {
    const type = clean(value).toLowerCase();
    return !type || ['ספר', 'book', 'unknown', 'לא ידוע', 'external'].includes(type) ? '—' : type;
  }
  function hasSerialNumber(book) { return clean(book?.serialNumber) !== ''; }
  function safeHttpUrl(value) {
    const url = clean(value);
    return /^https?:\/\/[^\s]+$/i.test(url) ? url : '';
  }
  function openingLink(book, online = isOnline) {
    const sourceLink = safeHttpUrl(book?.openLink);
    const repository = normalizeText(book?.repository).replace(/[\s_-]/g, '');
    const provider = clean(book?.external?.provider).toLowerCase()
      || (/(?:hebrewbooks|היברובוקס|הברובוקס)/i.test(repository) || /hebrewbooks\.org/i.test(sourceLink) ? 'hebrewbooks' : '');
    const externalId = clean(book?.external?.id || book?.serialNumber)
      || (sourceLink.match(/hebrewbooks\.org\/(?:pdfpager\.aspx\?req=)?(\d+)/i) || [])[1]
      || (sourceLink.match(/[?&](?:sfid|req)=(\d+)/i) || [])[1]
      || '';
    // HebrewBooks uses the stable sfid in its beta reader. Prefer this provider
    // URL over any legacy/custom regular-site link so catalog entries open in beta.
    if (online && provider === 'hebrewbooks' && externalId) return `https://beta.hebrewbooks.org/reader/reader.aspx?sfid=${encodeURIComponent(externalId)}`;
    const custom = safeHttpUrl(book?.openLink);
    if (custom) return custom;
    if (online && provider === 'otzar' && externalId) return `https://tablet.otzar.org/book/book.php?book=${encodeURIComponent(externalId)}`;
    if (book?.catalogSource !== 'otzaria' || book?.source === 'external' || book?.id === null || book?.id === undefined) return '';
    const id = encodeURIComponent(String(book.id));
    if (clean(book.type).toLowerCase() === 'pdf') return `otzaria://open/pdf/${id}`;
    if (clean(book.type).toLowerCase() === 'text') return `otzaria://open/book/${id}`;
    return '';
  }
  function externalIdFromBook(book) {
    const value = clean(book?.external?.id ?? book?.serialNumber);
    if (!value) return null;
    return /^\\d+$/.test(value) ? Number(value) : value;
  }
  function externalIdentityFromBook(book) {
    if (book?.external?.provider && clean(book.external.id)) {
      const provider = clean(book.external.provider).toLowerCase();
      if (provider === 'responsa') return null;
      return { external: { provider, id: externalId(book.external.id) } };
    }
    if (!hasSerialNumber(book)) return null;
    const repository = normalizeText(book?.repository).replace(/\s/g, '');
    let provider = '';
    if (['אוצרהחכמה', 'אוצהח', 'otzar', 'otzarhachochma'].includes(repository)) provider = 'otzar';
    if (['hebrewbooks', 'היברובוקס', 'הברובוקס'].includes(repository)) provider = 'hebrewbooks';
    return provider ? { external: { provider, id: externalId(book.serialNumber) } } : null;
  }
  function externalId(value) {
    const text = clean(value);
    return /^\d+$/.test(text) ? Number(text) : text;
  }
  async function copyText(value) {
    if (navigator.clipboard?.writeText) { await navigator.clipboard.writeText(value); return; }
    const textarea = document.createElement('textarea');
    textarea.value = value;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.append(textarea);
    textarea.select();
    const copied = document.execCommand('copy');
    textarea.remove();
    if (!copied) throw new Error('clipboard unavailable');
  }
  function extractAttachedSlug(book) {
    const rawSource = clean(book?.source);
    if (rawSource.toLowerCase().startsWith('d:')) return clean(rawSource.slice(2));
    const uid = clean(book?.bookUid);
    if (!uid.startsWith('db:')) return '';
    const match = uid.match(/^db:([^:]+):/u);
    return clean(match?.[1]);
  }
  function normalizeBookSource(book) {
    const raw = clean(book?.source).toLowerCase();
    if (raw === 'u' || raw === 'user' || (!raw && book?.isUserBook === true)) return 'user';
    if (raw === 'o') return 'library';
    if (raw.startsWith('d:')) return 'attached';
    if (raw === 'manual' || raw === 'external' || raw === 'attached') return raw;
    if (extractAttachedSlug(book) || book?._database) return 'attached';
    return raw || 'library';
  }
  function normalizeAttachedDatabase(book) {
    const raw = book?._database || book?.database || book?.attachedDatabase || book?.sourceDatabase || book?.repositoryMetadata;
    if (raw && typeof raw === 'object') {
      return {
        ...raw,
        slug: clean(raw.slug || raw.libraryId || raw.databaseId || raw.id || extractAttachedSlug(book))
      };
    }
    const slug = extractAttachedSlug(book);
    return slug ? { slug } : null;
  }

  function attachedDatabaseCandidates(book, database = normalizeAttachedDatabase(book)) {
    const values = [];
    const add = value => {
      if (typeof value === 'string' || typeof value === 'number') {
        const text = clean(value);
        if (text && !values.includes(text)) values.push(text);
      }
    };
    const addMetadata = metadata => {
      if (!metadata || typeof metadata !== 'object') return;
      // Otzaria builds may expose the same database under different metadata keys.
      for (const key of [
        'displayName', 'display_name', 'libraryName', 'library_name', 'label', 'title',
        'name', 'databaseName', 'database_name', 'dbName', 'db_name', 'fileName',
        'filename', 'databaseFile', 'database_file', 'path', 'filePath', 'file_path',
        'slug', 'libraryId', 'library_id', 'databaseId', 'database_id', 'id'
      ]) add(metadata[key]);
    };
    addMetadata(database);
    add(book?.repository);
    add(book?.databaseName);
    add(book?.database_name);
    add(book?.databaseFile);
    add(book?.database_file);
    add(book?.libraryName);
    add(book?.library_name);
    add(extractAttachedSlug(book));
    return values;
  }

  function compactDatabaseIdentity(value) {
    return normalizeText(value)
      .toLocaleLowerCase()
      .replace(/[^a-z0-9\u0590-\u05ff]/gu, '')
      .replace(/(?:sqlite3?|db)$/u, '');
  }

  // Database identities repeat across hundreds of thousands of rows. Cache
  // only the pure string classification, never a mutable source/book object.
  const canonicalDatabaseLabels = new Map();
  function canonicalAttachedDatabaseLabel(...values) {
    const candidates = values.length === 1 && !Array.isArray(values[0]) ? values : values.flat();
    for (const value of candidates) {
      const candidate = clean(value);
      if (!candidate) continue;
      let label = canonicalDatabaseLabels.get(candidate);
      if (label === undefined) {
        const key = compactDatabaseIdentity(candidate);
        label = /^(?:otzaria)?(?:userbooks|userbox)$/u.test(key) ||
          /^(?:אוצריא)?(?:userbooks|userbox)$/u.test(key) ? 'אוצריא אישי' :
          key.includes('unofficialbooks') || key.includes('מאגרספריםלארשמי') ? 'אוצריא - מאגר ספרים לא רשמי' : '';
        if (candidate.length <= 512) {
          if (canonicalDatabaseLabels.size >= 512) canonicalDatabaseLabels.delete(canonicalDatabaseLabels.keys().next().value);
          canonicalDatabaseLabels.set(candidate, label);
        }
      }
      if (label) return label;
    }
    return '';
  }

  const friendlyDatabaseLabels = new Map();
  function friendlyAttachedDatabaseLabel(value) {
    const raw = clean(value);
    if (!raw) return '';
    const known = friendlyDatabaseLabels.get(raw);
    if (known !== undefined) return known;
    let label = raw;
    // When Otzaria exposes only an internal path/filename, show the database's
    // identity rather than leaking a machine-specific path or a .db filename.
    label = label.split(/[\\/]/u).filter(Boolean).pop() || label;
    label = label.replace(/\.(?:sqlite3?|db)$/iu, '');
    label = label.replace(/^אוצריא\s*[-–—:]\s*/u, '').trim();
    label = label.replace(/[_-]+/gu, ' ').replace(/\s+/gu, ' ').trim();
    if (raw.length <= 512 && friendlyDatabaseLabels.size < 512) friendlyDatabaseLabels.set(raw, label);
    return label;
  }

  function repositoryLabel(book, source = normalizeBookSource(book)) {
    const explicit = clean(book?.repository);
    if (source === 'user') return 'אוצריא אישי';
    // Most rows have only a repository string, not attached database
    // metadata. Skip building candidate arrays for those rows, but retain
    // all canonical aliases and precedence for attached databases.
    const simple = source !== 'attached' && !book?._database && !book?.database &&
      !book?.attachedDatabase && !book?.sourceDatabase && !book?.repositoryMetadata &&
      !book?.databaseName && !book?.database_name && !book?.databaseFile && !book?.database_file &&
      !book?.libraryName && !book?.library_name && !extractAttachedSlug(book);
    const database = simple ? null : book?.attachedDatabase || normalizeAttachedDatabase(book) || {};
    const canonical = simple ? (canonicalDatabaseLabels.get(explicit) ?? canonicalAttachedDatabaseLabel(explicit)) :
      canonicalAttachedDatabaseLabel(attachedDatabaseCandidates(book, database));

    // The source marker is authoritative for the personal library; attached
    // databases use their metadata/slug, not whichever raw filename is present.
    if (canonical === 'אוצריא אישי') return canonical;
    if (canonical) {
      return /^אוצריא\s*[-–—:：]/u.test(canonical)
        ? canonical.replace(/^אוצריא\s*[-–—:：]\s*/u, 'אוצריא - ')
        : `אוצריא - ${canonical}`;
    }
    if (source === 'manual') return explicit;
    if (source === 'attached') {
      const preferred = [
        database.displayName, database.display_name, database.libraryName, database.library_name,
        database.label, database.title, database.name, database.databaseName, database.database_name,
        database.dbName, database.db_name, explicit, database.slug, extractAttachedSlug(book)
      ].map(clean).filter(Boolean);
      const humanReadable = preferred.find(value => !/[\\/]/u.test(value) && !/\.(?:sqlite3?|db)$/iu.test(value));
      const fallback = humanReadable || preferred[0] || '';
      const friendlyName = friendlyAttachedDatabaseLabel(fallback) || 'מאגר אישי';
      // Apply the same Otzaria prefix to every attached external database,
      // not only to the unofficial books repository. The personal library
      // is handled above and keeps its dedicated label.
      return /^אוצריא\s*[-–—:]/u.test(friendlyName)
        ? friendlyName.replace(/^אוצריא\s*[-–—:：]\s*/u, 'אוצריא - ')
        : `אוצריא - ${friendlyName}`;
    }
    if (source === 'external') {
      const provider = clean(book?.external?.provider).toLowerCase();
      if (provider === 'hebrewbooks') return 'HebrewBooks';
      if (provider === 'otzar') return 'אוצר החכמה';
      if (provider === 'responsa') return 'בר אילן';
      return 'מאגר חיצוני';
    }
    if (explicit) {
      // Some Otzaria versions expose an attached database only as the raw
      // repository string and mark the record as a regular library source.
      // Normalize that value here too, so later reloads/renders cannot revert it.
      if (source !== 'manual' && source !== 'user' && !/^(?:אוצריא אישי|אוצריא|אוצר החכמה|בר אילן|HebrewBooks)$/iu.test(explicit)) {
        const friendly = friendlyAttachedDatabaseLabel(explicit) || explicit;
        return /^אוצריא\s*[-–—:：]/u.test(friendly)
          ? friendly.replace(/^אוצריא\s*[-–—:：]\s*/u, 'אוצריא - ')
          : `אוצריא - ${friendly}`;
      }
      return explicit;
    }
    return 'אוצריא';
  }
  function normalizePath(value) {
    if (typeof value === 'string' && !/[\\/]/.test(value)) return value.trim();
    if (Array.isArray(value)) return value.map(part => clean(part?.title || part?.name || part?.label || part)).filter(Boolean).join(' / ');
    if (value && typeof value === 'object') return normalizePath(value.path || value.parts || value.categories || value.title || value.name);
    return clean(value).split(/[\\/]+/).map(clean).filter(Boolean).join(' / ');
  }
  function makeId() { return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`; }
  function resetAndRender() { render(); }
  function showNotice(message, isError = false, isWarning = false, autoHideMs = 0) {
    clearTimeout(noticeAutoHideTimer); noticeAutoHideTimer = null;
    if (!el.notice) { diagLog('background_notice', { message, isError }); return; }
    el.notice.textContent = message; el.notice.classList.remove('hidden'); el.notice.classList.toggle('error', isError); el.notice.classList.toggle('warning', !isError && isWarning);
    if (autoHideMs > 0) noticeAutoHideTimer = setTimeout(() => { noticeAutoHideTimer = null; hideNotice(); }, autoHideMs);
  }
  function hideNotice() { clearTimeout(noticeAutoHideTimer); noticeAutoHideTimer = null; el.notice?.classList.add('hidden'); }
  function node(tag, className, text) { const item = document.createElement(tag); if (className) item.className = className; if (text !== undefined) item.textContent = text; return item; }
  function positionHoverInfoTooltip(x, y) {
    if (!hoverInfoTooltip?.isConnected) return;
    const rect = hoverInfoTooltip.getBoundingClientRect();
    const gap = 14;
    let left = x + gap;
    let top = y + gap;
    if (left + rect.width > window.innerWidth - 6) left = x - rect.width - gap;
    if (top + rect.height > window.innerHeight - 6) top = y - rect.height - gap;
    left = Math.max(6, Math.min(left, window.innerWidth - rect.width - 6));
    top = Math.max(6, Math.min(top, window.innerHeight - rect.height - 6));
    hoverInfoTooltip.style.left = `${left}px`;
    hoverInfoTooltip.style.top = `${top}px`;
  }
  function hideHoverInfoTooltip() {
    clearTimeout(hoverInfoTooltipTimer);
    hoverInfoTooltipTimer = null;
    hoverInfoTooltip?.remove();
    hoverInfoTooltip = null;
    hoverInfoTarget = null;
  }
  function positionActionTooltip() {
    if (!actionTooltip?.isConnected || !actionTooltip._button?.isConnected) return;
    const buttonRect = actionTooltip._button.getBoundingClientRect();
    const tooltipRect = actionTooltip.getBoundingClientRect();
    const gap = 6;
    let top = buttonRect.top - tooltipRect.height - gap;
    if (top < 6) top = buttonRect.bottom + gap;
    if (top + tooltipRect.height > window.innerHeight - 6) top = Math.max(6, window.innerHeight - tooltipRect.height - 6);
    const left = Math.min(window.innerWidth - tooltipRect.width - 6, Math.max(6, buttonRect.left + buttonRect.width / 2 - tooltipRect.width / 2));
    actionTooltip.style.top = `${top}px`;
    actionTooltip.style.left = `${left}px`;
  }
  function showActionTooltip(button, label, delay = 320) {
    hideActionTooltip();
    actionTooltipTimer = setTimeout(() => {
      actionTooltipTimer = null;
      if (!button.isConnected) return;
      const tooltip = node('div', 'action-tooltip', label);
      tooltip.setAttribute('role', 'tooltip');
      tooltip._button = button;
      document.body.append(tooltip);
      positionActionTooltip();
      actionTooltip = tooltip;
    }, delay);
  }
  function hideActionTooltip() {
    clearTimeout(actionTooltipTimer);
    actionTooltipTimer = null;
    actionTooltip?.remove();
    actionTooltip = null;
  }
  function actionButton(text, label, handler, extraClass = '') {
    const button = node('button', `icon-button ${extraClass}`.trim(), text);
    button.type = 'button';
    button.setAttribute('aria-label', label);
    button.dataset.tooltip = label;
    button.addEventListener('pointerenter', () => showActionTooltip(button, label));
    button.addEventListener('pointerleave', hideActionTooltip);
    button.addEventListener('focus', () => showActionTooltip(button, label, 0));
    button.addEventListener('blur', hideActionTooltip);
    button.addEventListener('click', event => { event.stopPropagation(); hideActionTooltip(); handler(); });
    return button;
  }

  // Temporary performance diagnostics: measurements only; no startup/render behavior changes.

})();
