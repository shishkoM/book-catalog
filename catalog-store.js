/* Immutable provider chunks, atomic manifests, and fenced cross-view leases. */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.BookCatalogStore = api; if (root.BookCatalogRuntime) root.BookCatalogRuntime.store = api; }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  let sequence = 0;
  const unique = () => typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID()
    : Date.now().toString(36) + '-' + (++sequence).toString(36) + '-' + Math.random().toString(36).slice(2);
  const staleError = message => Object.assign(new Error(message || 'Catalogue snapshot changed'), { code: 'catalog_snapshot_conflict' });
  const abortError = () => Object.assign(new Error('Catalogue operation cancelled'), { name: 'AbortError' });
  const sourceRecordKey = (key, revision) => 'catalogSource:' + key + ':' + revision;
  const sourcePointerKey = key => 'catalogSourceLatest:' + key;
  const manifestKeys = ['completeCatalog', 'hostBooks', 'catalogSummary', 'catalogSourceRegistry'];

  // Chromium deserializes large object graphs on the UI thread for IDB reads.
  // Plain JSON records can instead be cloned as a single string and parsed by
  // the engine's optimized JSON parser. Never silently coerce non-JSON values.
  const normalizedBookKeys = ["id", "bookId", "bookUid", "title", "volume", "displayTitle", "author", "topics", "type", "source", "attachedDatabase", "external", "repository", "serialNumber", "catalogSource", "path", "filePath", "ref", "index", "note", "publisher", "printingPlace", "printingYear", "extraTitles", "additionalAuthors", "openLink", "_detailsFetchedAt"];
  const sameKeys = (a, b) => a.length === b.length && a.every((key, i) => key === b[i]);
  // JSON can allocate up to three copies of the same title per book.
  // Reuse a matching value only within this record. Distinct IDs and
  // display titles (including empty ones) must round-trip unchanged.
  function normalizedBookFromValues(r) {
    return {
      id: r[0], bookId: r[1] === r[3] ? r[3] : r[1], bookUid: r[2], title: r[3],
      volume: r[4], displayTitle: r[5] === r[3] ? r[3] : r[5], author: r[6], topics: r[7],
      type: r[8], source: r[9], attachedDatabase: r[10], external: r[11], repository: r[12],
      serialNumber: r[13], catalogSource: r[14], path: r[15], filePath: r[16], ref: r[17],
      index: r[18], note: r[19], publisher: r[20], printingPlace: r[21], printingYear: r[22],
      extraTitles: r[23], additionalAuthors: r[24], openLink: r[25], _detailsFetchedAt: r[26]
    };
  }
  function encodeBooks(books) {
    const seen = new Set();
    function safe(value) {
      if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
      if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
      if (!value || typeof value !== 'object' || seen.has(value)) return false;
      seen.add(value);
      if (Array.isArray(value)) {
        if (Object.keys(value).length !== value.length || Object.getOwnPropertySymbols(value).length || Object.hasOwn(value, 'toJSON')) return false;
        for (let i = 0; i < value.length; i++) { const d = Object.getOwnPropertyDescriptor(value, i); if (!d || !('value' in d) || !safe(d.value)) return false; }
        return true;
      }
      if (Object.getPrototypeOf(value) !== Object.prototype || Object.getOwnPropertySymbols(value).length) return false;
      for (const key of Object.keys(value)) {
        const d = Object.getOwnPropertyDescriptor(value, key);
        if (key === 'toJSON' || !d || !('value' in d) || !safe(d.value)) return false;
      }
      return true;
    }
    try {
      if (!safe(books) || !books.length) return null;
      const keys = Object.keys(books[0]);
      if (!keys.length || keys.includes('__proto__') || !books.every(book => book && !Array.isArray(book) && sameKeys(Object.keys(book), keys))) return null;
      return { keys, json: JSON.stringify(books.map(book => Object.values(book))) };
    } catch (_) { return null; }
  }
  const normalizedChunk = Symbol('normalized provider records');
  function decodeCompactBooks(record, expectedCount) {
    const keys = record.columns;
    if (!Array.isArray(keys) || !keys.length || keys.some(key => typeof key !== 'string' || key === '__proto__') || new Set(keys).size !== keys.length || typeof record.json !== 'string') throw new Error('Invalid compact provider schema');
    const rows = JSON.parse(record.json);
    if (!Array.isArray(rows) || (expectedCount !== undefined && rows.length !== expectedCount)) throw new Error('Invalid compact provider rows');
    const normalized = sameKeys(keys, normalizedBookKeys), width = keys.length;
    const books = new Array(rows.length);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (!Array.isArray(row) || row.length !== width) throw new Error('Invalid compact provider rows');
      if (normalized) books[i] = normalizedBookFromValues(row);
      else { const book = {}; for (let k = 0; k < width; k++) book[keys[k]] = row[k]; books[i] = book; }
    }
    return books;
  }
  function storedBooks(record, count) {
    const books = record?.version === 2 ? decodeCompactBooks(record, count) : record?.books;
    if (!Array.isArray(books) || books.length !== count) throw new Error('Invalid provider chunk');
    return books;
  }
  // Decode each delivered chunk while other reads are still in flight. The
  // manifest reader validates every descriptor and count before exposing books.
  function materializeChunk(key, record) {
    if (!key.startsWith('catalogChunk:') || record?.version !== 2) return record;
    const books = decodeCompactBooks(record);
    return { version: 1, books, codecChecked: true, [normalizedChunk]: sameKeys(record.columns, normalizedBookKeys) };
  }
  function encodeChunk(record) {
    const encoded = encodeBooks(record.books);
    if (encoded === null) return { ...record, codecChecked: true };
    const { books, ...header } = record;
    return { ...header, version: 2, columns: encoded.keys, json: encoded.json };
  }

  function createIdbBackend(openDb) {
    return {
      async transact(keys, update, { write = false, expand = null, readValue = null } = {}) {
        const db = await openDb();
        try {
          return await new Promise((resolve, reject) => {
            const tx = db.transaction('catalogs', write ? 'readwrite' : 'readonly'), store = tx.objectStore('catalogs');
            const values = new Map(), requested = new Set(); let pending = 0, result, failure = null, applied = false;
            const fail = error => { failure = error; try { tx.abort(); } catch (_) { reject(error); } };
            const singles = names => {
              for (const key of names) {
                if (requested.has(key)) continue;
                requested.add(key); pending++;
                const read = store.get(key);
                read.onsuccess = () => {
                  if (failure) return;
                  try { values.set(key, readValue ? readValue(key, read.result || null) : read.result || null); }
                  catch (error) { fail(error); return; }
                  pending--;
                  if (!pending) apply();
                };
                read.onerror = () => fail(read.error || new Error('Catalogue record read failed'));
              }
            };
            // Contiguous chunks of one committed revision usually occupy
            // adjacent IDB keys. Read a small bounded group per round trip.
            // A concurrent writer or retained old chunk may interleave keys.
            // On any mismatch use the original exact gets in this transaction.
            const request = names => {
              if (!readValue || names.length < 4 || typeof store.getAll !== 'function' ||
                  typeof IDBKeyRange === 'undefined') return singles(names);
              const sorted = [...new Set(names)].filter(key => !requested.has(key)).sort();
              for (let i = 0; i < sorted.length;) {
                const start = i++;
                const revision = /^catalogChunk:\d+:([^:]+):\d+$/.exec(sorted[start])?.[1];
                if (revision) while (i < sorted.length && i - start < 8 &&
                    /^catalogChunk:\d+:([^:]+):\d+$/.exec(sorted[i])?.[1] === revision) i++;
                const batch = sorted.slice(start, i);
                if (batch.length < 4) { singles(batch); continue; }
                const read = store.getAll(IDBKeyRange.bound(batch[0], batch[batch.length - 1]), batch.length);
                pending++;
                read.onsuccess = () => {
                  if (failure) return;
                  try {
                    const records = read.result;
                    if (records.length !== batch.length || !records.every((record, j) => record.key === batch[j])) {
                      singles(batch);
                    } else for (let j = 0; j < batch.length; j++) {
                      requested.add(batch[j]);
                      values.set(batch[j], readValue(batch[j], records[j]));
                    }
                  } catch (error) { fail(error); return; }
                  if (!--pending) apply();
                };
                read.onerror = () => fail(read.error || new Error('Catalogue chunk read failed'));
              }
            };
            const apply = () => {
              if (applied || failure) return;
              try {
                const next = expand ? expand(values).filter(key => !requested.has(key)) : [];
                if (next.length) { request(next); return; }
                applied = true;
                const output = update(values) || {};
                if (output && typeof output.then === 'function') throw new Error('IndexedDB updater must be synchronous');
                for (const record of output.puts || []) store.put(record);
                for (const key of output.deletes || []) store.delete(key);
                result = output.value;
              } catch (error) { fail(error); }
            };
            tx.oncomplete = () => resolve(result);
            tx.onerror = tx.onabort = () => reject(failure || tx.error || new Error('Catalogue transaction failed'));
            request(keys); if (!pending) apply();
          });
        } finally { db.close(); }
      },
      async keys() {
        const db = await openDb();
        try { return await new Promise((resolve, reject) => {
          const tx = db.transaction('catalogs', 'readonly'), request = tx.objectStore('catalogs').getAllKeys();
          request.onsuccess = () => resolve(request.result || []); request.onerror = () => reject(request.error);
        }); } finally { db.close(); }
      }
    };
  }

  function createCoordinator({ backend, owner = unique(), ttlMs = 120000, renewMs = 20000,
    locks = null, now = Date.now, onPending = null } = {}) {
    const running = new Map(), held = new Set(), serialTails = new Map();
    let disposed = false, queuedJobs = 0;
    const wait = (ms, signal) => new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(abortError()); return; }
      const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(abortError()); };
      const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, ms);
      signal?.addEventListener('abort', abort, { once: true });
    });
    async function withLease(key, work, options) {
      const leaseKey = 'catalogLease:' + key, token = unique(), startedAt = now();
      let renewal = null, lost = false, released = false;
      const validate = values => {
        const record = values.get(leaseKey);
        return !lost && record?.owner === owner && record.token === token && record.expiresAt > now();
      };
      for (let attempt = 0; ; attempt++) {
        if (disposed || options.signal?.aborted) throw abortError();
        const claimed = await backend.transact([leaseKey], values => {
          const previous = values.get(leaseKey);
          if (previous && previous.expiresAt > now()) return { value: false };
          return { puts: [{ key: leaseKey, owner, token, expiresAt: now() + ttlMs }], value: true };
        }, { write: true });
        if (claimed) break;
        if (now() - startedAt >= (options.waitMs ?? 120000)) throw Object.assign(new Error('A catalogue refresh is already active in another view'), { code: 'catalog_refresh_busy' });
        await wait(Math.min(1500, 100 * (attempt + 1)), options.signal);
      }
      held.add(key);
      const renew = async () => {
        if (released || lost) return;
        try {
          const okay = await backend.transact([leaseKey], values => {
            if (!validate(values)) return { value: false };
            return { puts: [{ ...values.get(leaseKey), expiresAt: now() + ttlMs }], value: true };
          }, { write: true });
          if (!okay) lost = true;
        } catch (_) { lost = true; }
        if (!lost && !released) renewal = setTimeout(renew, renewMs);
      };
      renewal = setTimeout(renew, renewMs);
      const release = async () => {
        if (released) return; released = true; held.delete(key); clearTimeout(renewal);
        try { await backend.transact([leaseKey], values => {
          const record = values.get(leaseKey);
          return { deletes: record?.owner === owner && record.token === token ? [leaseKey] : [] };
        }, { write: true }); } catch (_) { /* expiry recovers a closed view */ }
      };
      let deferred = null;
      try {
        return await work({ key, leaseKey, token, owner, validate, signal: options.signal,
          async assert() {
            if (disposed || options.signal?.aborted) throw abortError();
            const valid = await backend.transact([leaseKey], values => ({ value: validate(values) }));
            if (!valid) throw staleError('Catalogue refresh lease was superseded');
          } });
      } catch (error) {
        if (error?.requestPending && onPending) deferred = onPending(error);
        throw error;
      } finally {
        // A consumer timeout did not cancel its real SDK request. Preserve the
        // lease until that work settles; another view must not amplify it.
        if (deferred) Promise.resolve(deferred).then(release, release);
        else await release();
      }
    }
    function start(key, work, options) {
      if (disposed) return Promise.reject(abortError());
      if (running.has(key)) return running.get(key);
      if (held.has(key)) return Promise.reject(Object.assign(new Error('The previous host request is still running'), { code: 'catalog_refresh_busy' }));
      const run = async () => {
        if (!locks?.request) return withLease(key, work, options);
        let entered = false;
        try { return await locks.request('book-catalog:' + key,
          { mode: 'exclusive', ...(options.signal ? { signal: options.signal } : {}) },
          () => { entered = true; return withLease(key, work, options); }); }
        catch (error) { if (entered || options.signal?.aborted) throw error; return withLease(key, work, options); }
      };
      const promise = run().finally(() => running.delete(key)); running.set(key, promise); return promise;
    }
    return {
      run(key, work, options = {}) {
        if (disposed) return Promise.reject(abortError());
        if (options.deduplicate !== false) return serialTails.get(key) || start(key, work, options);
        // Refreshes may share one result. Different commit/GC operations must
        // instead keep every callback, in arrival order, under the same fence.
        const previous = serialTails.get(key) || running.get(key) || Promise.resolve();
        queuedJobs++;
        const execution = previous.catch(() => {}).then(() => { queuedJobs--; return start(key, work, options); });
        const promise = execution.finally(() => { if (serialTails.get(key) === promise) serialTails.delete(key); });
        serialTails.set(key, promise); return promise;
      },
      dispose() { disposed = true; },
      stats() { return { running: running.size, queued: queuedJobs, held: held.size, owner }; }
    };
  }

  function createProviderStore({ backend, sourceKey, identity, equals, checkpoint = () => Promise.resolve(),
    chunkSize = 512, newRevision = unique, onCommitted = null } = {}) {
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > 8192) throw new RangeError('Provider chunkSize must be between 1 and 8192');
    const sources = new Map();
    let cachedBooks = null, mutation = 0, writes = 0, stagedBytes = 0;
    const sourceOrder = () => [...sources.keys()].sort((a, b) => a === 'otzaria' ? -1 : b === 'otzaria' ? 1 : a.localeCompare(b));
    function books() {
      if (!cachedBooks) { cachedBooks = []; for (const key of sourceOrder()) for (const book of sources.get(key).books) cachedBooks.push(book); }
      return cachedBooks;
    }
    function replace(key, incoming, { complete = true, descriptor = null, formatRevision } = {}) {
      const previous = sources.get(key);
      const format = descriptor ? descriptor.formatRevision ?? null : formatRevision !== undefined ? formatRevision : previous?.formatRevision ?? null;
      if (previous?.books === incoming && previous.complete === complete && previous.formatRevision === format && (!descriptor || previous.descriptor === descriptor)) return false;
      const baseDescriptor = descriptor || previous?.baseDescriptor || previous?.descriptor || null;
      const baseBooks = descriptor ? incoming : previous?.baseBooks || (previous?.descriptor ? previous.books : null);
      sources.set(key, { key, books: incoming, complete, descriptor, formatRevision: format,
        baseDescriptor, baseBooks, baseRevision: baseDescriptor?.revision || previous?.baseRevision || null,
        dirty: !descriptor, dirtyRows: descriptor ? new Set() : new Set(previous?.dirtyRows || []),
        allRowsDirty: descriptor ? false : Boolean(previous?.allRowsDirty || !baseDescriptor),
        generation: (previous?.generation || 0) + 1 });
      cachedBooks = null; mutation++; return true;
    }
    function ingest(allBooks, { descriptors = null, complete = true, providerRows = null } = {}) {
      if (cachedBooks === allBooks && !descriptors) return books();
      const groups = providerRows || new Map();
      if (!providerRows) for (const book of allBooks) { const key = sourceKey(book); if (!groups.has(key)) groups.set(key, []); groups.get(key).push(book); }
      if (descriptors) for (const [key, descriptor] of descriptors) if (!groups.has(key) && descriptor.bookCount === 0) groups.set(key, []);
      // Preserve each known source's committed base when callers adopt a new
      // combined array. This costs one partition pass, with no startup hash or
      // duplicate payload traversal, and permits chunk reuse on the next save.
      for (const key of sources.keys()) if (!groups.has(key)) { sources.delete(key); mutation++; }
      for (const [key, rows] of groups) replace(key, rows, { complete: descriptors?.get(key)?.complete ?? complete, descriptor: descriptors?.get(key) || null });
      cachedBooks = providerRows && sourceOrder().every((key, i) => key === [...providerRows.keys()][i]) ? allBooks : null;
      return books();
    }
    async function compareAndReplace(key, incoming, options = {}) {
      const previous = sources.get(key);
      if (!previous) { replace(key, incoming, options); return true; }
      // Most combined-catalogue updates leave all other providers unchanged.
      // Avoid allocating a large identity map or comparing their payloads.
      if (incoming.length === previous.books.length && incoming.every((book, i) => book === previous.books[i])) {
        if ((typeof options.complete === 'boolean' && options.complete !== previous.complete) ||
            (options.formatRevision !== undefined && options.formatRevision !== previous.formatRevision)) {
          previous.complete = options.complete ?? previous.complete;
          if (options.formatRevision !== undefined) previous.formatRevision = options.formatRevision;
          previous.dirty = true; previous.generation++; mutation++;
        }
        return false;
      }
      const previousGeneration = previous.generation;
      // The common restart refresh returns the same records in the same
      // order. Compare aligned rows directly. Only a changed sequence needs
      // an identity map, built in slices without a temporary array of pairs.
      let prior = null;
      let unchanged = incoming.length === previous.books.length;
      for (let i = 0; i < incoming.length; i++) {
        const next = incoming[i], aligned = previous.books[i];
        if (!prior && aligned && (aligned === next || equals(aligned, next))) {
          incoming[i] = aligned;
        } else if (!prior && aligned && identity(aligned) === identity(next)) {
          unchanged = false;
        } else {
          if (!prior) {
            prior = new Map();
            for (let j = 0; j < previous.books.length; j++) {
              const book = previous.books[j];
              prior.set(identity(book), book);
              if ((j + 1) % 1024 === 0) await checkpoint();
            }
          }
          const old = prior.get(identity(next));
          if (old && (old === next || equals(old, next))) incoming[i] = old;
          else unchanged = false;
        }
        if (unchanged && incoming[i] !== previous.books[i]) unchanged = false;
        if ((i + 1) % 512 === 0) await checkpoint();
      }
      if (sources.get(key) !== previous || previous.generation !== previousGeneration)
        throw staleError('Provider changed while preparing replacement: ' + key);
      if (unchanged) {
        if ((typeof options.complete === 'boolean' && options.complete !== previous.complete) ||
            (options.formatRevision !== undefined && options.formatRevision !== previous.formatRevision)) {
          previous.complete = options.complete ?? previous.complete;
          if (options.formatRevision !== undefined) previous.formatRevision = options.formatRevision;
          previous.dirty = true; previous.generation++; mutation++;
        }
        return false;
      }
      replace(key, incoming, { ...options, complete: options.complete ?? previous.complete }); return true;
    }
    function dirty(book = null) {
      if (book) {
        const source = sources.get(sourceKey(book));
        if (source) { source.dirty = true; source.dirtyRows.add(book); source.generation++; }
      } else for (const source of sources.values()) { source.dirty = true; source.dirtyRows.clear(); source.allRowsDirty = true; source.generation++; }
      mutation++;
    }
    // Reconcile one provider against a newer, already published revision.
    // Never overwrite concurrent edits: merge only changes that can be proven
    // non-conflicting against the original published baseline.
    async function rebasePublished(key, publishedBooks, descriptor) {
      if (!descriptor || descriptor.source !== key || !Array.isArray(publishedBooks))
        throw staleError('Invalid published provider revision');
      const local = sources.get(key);
      if (!local || !local.dirty) {
        replace(key, publishedBooks, { complete: descriptor.complete, descriptor });
        return { mode: 'adopted', changed: true };
      }
      const localGeneration = local.generation;
      const changedWhileBuilding = () => sources.get(key) !== local || local.generation !== localGeneration;
      const indexed = (rows, label) => {
        const index = new Map();
        for (const book of rows) {
          const id = identity(book);
          if (id == null || id === '' || index.has(id))
            throw staleError('Cannot reconcile a provider with missing or duplicated book identities: ' + label);
          index.set(id, book);
        }
        return index;
      };
      const localIndex = indexed(local.books, 'local');
      const publishedIndex = indexed(publishedBooks, 'published');
      // In-place metadata edits share references with baseBooks, so they
      // cannot serve as immutable historical values. Reload the original
      // descriptor's chunks when needed for a genuine three-way merge.
      let baseline = local.baseBooks;
      if (baseline && local.baseDescriptor && (local.dirtyRows.size || local.allRowsDirty)) {
        const refs = local.baseDescriptor.chunks;
        baseline = await backend.transact(refs.map(chunk => chunk.key), values => {
          const rows = [];
          for (const ref of refs) {
            const chunk = values.get(ref.key);
            let baselineRows;
            try { baselineRows = storedBooks(chunk, ref.count); }
            catch (_) { throw staleError('Immutable provider baseline is unavailable: ' + key); }
            for (const book of baselineRows) rows.push(book);
          }
          return { value: rows };
        });
      }
      const baseIndex = baseline ? indexed(baseline, 'baseline') : null;
      // Without a common published baseline, only exact equivalence is
      // provable. Do not silently discard a refresh or resurrect old books.
      if (!baseIndex) {
        if (localIndex.size !== publishedIndex.size ||
            [...localIndex].some(([id, book]) => !publishedIndex.has(id) || !equals(book, publishedIndex.get(id))))
          throw staleError('Provider ' + key + ' has no common baseline; refresh its latest revision');
        if (changedWhileBuilding()) throw staleError();
        replace(key, publishedBooks, { complete: descriptor.complete, descriptor });
        return { mode: 'identical', changed: true };
      }
      const hasChanged = (before, presentBefore, after, presentAfter) =>
        presentBefore !== presentAfter || (presentBefore && !equals(before, after));
      // Merge distinct metadata edits within the same book as well; a title
      // written differently by two views is an actual conflict, not a reason
      // to pick an arbitrary winner.
      function mergeFields(before, left, right) {
        if (!before || !left || !right || before === left ||
            typeof before !== 'object' || typeof left !== 'object' || typeof right !== 'object' ||
            Array.isArray(before) || Array.isArray(left) || Array.isArray(right)) return null;
        const merged = {};
        const names = new Set([...Object.keys(before), ...Object.keys(left), ...Object.keys(right)]);
        for (const name of names) {
          const had = Object.prototype.hasOwnProperty.call(before, name);
          const hasLeft = Object.prototype.hasOwnProperty.call(left, name);
          const hasRight = Object.prototype.hasOwnProperty.call(right, name);
          const leftChanged = had !== hasLeft || (had && !equals(before[name], left[name]));
          const rightChanged = had !== hasRight || (had && !equals(before[name], right[name]));
          if (leftChanged && rightChanged &&
              (hasLeft !== hasRight || (hasLeft && !equals(left[name], right[name])))) return null;
          const source = leftChanged ? left : right;
          if (Object.prototype.hasOwnProperty.call(source, name)) merged[name] = source[name];
        }
        return merged;
      }
      const merged = [], seen = new Set();
      let localChanges = 0, conflicts = 0, processed = 0;
      for (const publishedBook of publishedBooks) {
        const id = identity(publishedBook), hasBase = baseIndex.has(id), hasLocal = localIndex.has(id);
        const before = baseIndex.get(id), localBook = localIndex.get(id);
        const leftChanged = hasChanged(before, hasBase, localBook, hasLocal);
        const rightChanged = hasChanged(before, hasBase, publishedBook, true);
        let chosen = publishedBook;
        if (leftChanged && rightChanged && (!hasLocal || !equals(localBook, publishedBook))) {
          chosen = mergeFields(before, localBook, publishedBook);
          if (!chosen) conflicts += 1;
        } else if (leftChanged) {
          chosen = hasLocal ? localBook : null;
        }
        if (chosen) {
          merged.push(chosen);
          if (!equals(chosen, publishedBook)) localChanges += 1;
        } else localChanges += 1;
        seen.add(id);
        if (++processed % 4096 === 0) await checkpoint();
      }
      for (const book of local.books) {
        const id = identity(book);
        if (seen.has(id)) continue;
        seen.add(id);
        if (baseIndex.has(id)) {
          const old = baseIndex.get(id);
          if (!equals(book, old))
            conflicts += 1; // The published revision deleted a locally modified book.
          // A published deletion of an unchanged local book needs no new write.
        } else { merged.push(book); localChanges += 1; }
        if (++processed % 4096 === 0) await checkpoint();
      }
      if (changedWhileBuilding()) throw staleError('Provider changed while reconciling');
      if (conflicts) throw staleError('Concurrent edits conflict in ' + key + ': ' + conflicts + ' books');
      if (!localChanges && local.complete === descriptor.complete && local.formatRevision === (descriptor.formatRevision ?? null)) {
        replace(key, publishedBooks, { complete: descriptor.complete, descriptor });
        return { mode: 'identical', changed: true };
      }
      sources.set(key, { key, books: merged, complete: local.complete,
        formatRevision: local.formatRevision === descriptor.formatRevision ? local.formatRevision : null,
        descriptor: null, baseDescriptor: descriptor, baseBooks: publishedBooks,
        baseRevision: descriptor.revision, dirty: true, dirtyRows: new Set(),
        allRowsDirty: false, generation: local.generation + 1 });
      cachedBooks = null;
      mutation++;
      return { mode: 'merged', changed: true, localChanges };
    }
    function expandManifest(values, key) {
      const record = values.get(key), names = [];
      if (record?.ref) names.push(record.ref);
      if (record?.version === 3) for (const source of record.sources || []) {
        names.push(source.recordKey);
        const descriptor = values.get(source.recordKey);
        if (descriptor) names.push(...(descriptor.chunks || []).map(chunk => chunk.key));
      }
      return names;
    }
    async function read({ source = null, preferComplete = true } = {}) {
      const keys = source ? [sourcePointerKey(source)] : ['completeCatalog', 'hostBooks', 'catalogSummary'];
      return backend.transact(keys, values => {
        let record, complete = false;
        if (source) {
          const pointer = values.get(sourcePointerKey(source)); record = pointer && values.get(pointer.recordKey);
          if (!record) return { value: null };
          if (record.version !== 1 || record.source !== source || record.revision !== pointer.revision || !Array.isArray(record.chunks)) throw new Error('Invalid provider descriptor');
          const rows = [];
          for (const chunk of record.chunks || []) {
            const stored = values.get(chunk.key);
            for (const book of storedBooks(stored, chunk.count)) rows.push(book);
          }
          if (rows.length !== record.bookCount) throw new Error('Incomplete provider snapshot');
          return { value: { books: rows, descriptor: record } };
        }
        const savedComplete = values.get('completeCatalog'), fallback = values.get('hostBooks');
        record = preferComplete && savedComplete ? savedComplete : fallback?.ref ? values.get(fallback.ref) : fallback;
        complete = record?.key === 'completeCatalog';
        if (!record) return { value: null };
        if (record.version === 1 && Array.isArray(record.books)) return { value: { ...record, complete, legacy: true, summary: values.get('catalogSummary') } };
        if (record.version !== 3 || !Array.isArray(record.sources)) throw new Error('Unsupported catalogue manifest');
        // Bound preallocation to the declared safe integer length; malformed
        // counts fail the same snapshot validation before allocating memory.
        if (!Number.isSafeInteger(record.bookCount) || record.bookCount < 0) throw new Error('Invalid catalogue snapshot count');
        const rows = [], descriptors = new Map(), providerRows = new Map(), legacyChunks = [];
        let normalizedChunksOnly = true;
        for (const ref of record.sources) {
          const descriptor = values.get(ref.recordKey);
          if (!descriptor || descriptor.revision !== ref.revision || !Array.isArray(descriptor.chunks)) throw new Error('Missing provider snapshot');
          if (descriptors.has(ref.key) || descriptor.source !== ref.key) throw new Error('Invalid provider source');
          descriptors.set(ref.key, descriptor);
          const sourceRows = record.sources.length === 1 ? rows : [];
          providerRows.set(ref.key, sourceRows);
          let count = 0;
          for (const chunk of descriptor.chunks) {
            const stored = values.get(chunk.key);
            const chunkBooks = storedBooks(stored, chunk.count);
            if (!stored[normalizedChunk] && !(stored.version === 2 && sameKeys(stored.columns, normalizedBookKeys))) normalizedChunksOnly = false;
            if (stored.version === 1 && !stored.codecChecked) legacyChunks.push(chunk.key);
            // A bounded chunk is safe to append in bulk. Avoid two JS calls
            // plus an identity branch per physical book.
            // A custom chunk size is capped at 8192 at write time.
            if (chunkBooks.length <= 8192) {
              rows.push(...chunkBooks);
              if (sourceRows !== rows) sourceRows.push(...chunkBooks);
            } else for (const book of chunkBooks) { rows.push(book); if (sourceRows !== rows) sourceRows.push(book); }
            count += chunkBooks.length;
          }
          if (count !== descriptor.bookCount) throw new Error('Provider snapshot count mismatch');
        }
        if (rows.length !== record.bookCount) throw new Error('Catalogue snapshot count mismatch');
        return { value: { ...record, books: rows, descriptors, providerRows, legacyChunks, normalizedChunksOnly, complete, legacy: false, summary: values.get('catalogSummary') } };
      }, { readValue: materializeChunk, expand: values => {
        if (source) {
          const pointer = values.get(sourcePointerKey(source)), descriptor = pointer && values.get(pointer.recordKey);
          return [...(pointer ? [pointer.recordKey] : []), ...(descriptor?.chunks || []).map(chunk => chunk.key)];
        }
        // Only hydrate the selected manifest. The old path decoded both
        // full snapshots even when one of them would never be returned.
        const selected = preferComplete && values.get('completeCatalog') ? 'completeCatalog' : 'hostBooks';
        const record = values.get(selected);
        return record?.ref ? [record.ref, ...expandManifest(values, record.ref)] : expandManifest(values, selected);
      } });
    }
    async function save({ complete = true, snapshot, signature = null, savedAt = new Date().toISOString(),
      fence = null, isCurrent = () => true, task = null, sourceOnly = null } = {}) {
      // A source refresh must commit only its own immutable chunks and latest
      // pointer. Rewriting the combined manifest here forced every other dirty
      // provider (which may have no common baseline) through reconciliation.
      if (sourceOnly && (!sources.has(sourceOnly) || typeof sourceOnly !== 'string'))
        throw new Error('A provider-specific save requires a known source');
      const pause = task ? () => task.checkpoint() : checkpoint;
      const generation = mutation, candidates = [], captured = [];
      const unchanged = () => sourceOnly
        ? captured.every(([key, source, version]) => sources.get(key) === source && source.generation === version)
        : mutation === generation;
      // Only keys staged by this attempt may be rolled back. Published or
      // previously committed catalogue chunks must never be touched.
      const stagedChunks = [];
      let published = false;
      try {
        for (const key of (sourceOnly ? [sourceOnly] : sourceOrder())) {
          const source = sources.get(key); captured.push([key, source, source.generation]);
          if (!source.dirty && source.descriptor) { candidates.push(source.descriptor); continue; }
          const revision = newRevision(), chunks = [];
          const oldChunks = new Map(); let oldOffset = 0;
          for (const chunk of source.baseDescriptor?.chunks || []) { oldChunks.set(oldOffset, chunk); oldOffset += chunk.count; }
          for (let offset = 0; offset < source.books.length; offset += chunkSize) {
            if (!unchanged() || !isCurrent()) throw staleError();
            const count = Math.min(chunkSize, source.books.length - offset), old = oldChunks.get(offset);
            let reuse = !source.allRowsDirty && old?.count === count && source.baseBooks;
            if (reuse) for (let index = offset; index < offset + count; index++) {
              const book = source.books[index];
              if (book !== source.baseBooks[index] || source.dirtyRows.has(book)) { reuse = false; break; }
            }
            if (reuse) chunks.push(old);
            else {
              const chunk = source.books.slice(offset, offset + count);
              const key = 'catalogChunk:' + Date.now() + ':' + revision + ':' + offset;
              const chunkBytes = chunk.reduce((sum, book) => sum + Object.values(book).reduce((size, value) => size + (typeof value === 'string' ? value.length * 2 : 16), 64), 0);
              task?.accountMemory?.(chunkBytes + count * 8);
              stagedChunks.push(key);
              const writing = backend.transact([], () => ({ puts: [encodeChunk({ key, version: 1, createdAt: Date.now(), books: chunk })] }), { write: true });
              if (task?.wait) await task.wait(writing); else await writing;
              writes++; stagedBytes += chunkBytes;
              chunks.push({ key, count });
            }
            await pause();
          }
          candidates.push({ key: sourceRecordKey(source.key, revision), source: source.key, version: 1, revision,
            complete: source.complete, formatRevision: source.formatRevision, bookCount: source.books.length, chunks, savedAt });
        }
        const latestKeys = candidates.map(source => sourcePointerKey(source.source));
        const requiredKeys = sourceOnly ? ['catalogSourceRegistry'] : manifestKeys;
        const result = await backend.transact([...requiredKeys, ...latestKeys, ...(fence ? [fence.leaseKey] : [])], values => {
          if (!unchanged() || !isCurrent() || (fence && !fence.validate(values))) throw staleError();
          const puts = [], refs = [], sourceCompleteness = {}, sourceFormats = {};
          const registry = new Set(values.get('catalogSourceRegistry')?.sources || []);
          // A local view may predate a provider committed by another view. Never
          // assemble a complete manifest that silently drops that provider; its
          // snapshot token/count also needs reloading before this save can retry.
          if (!sourceOnly) {
            const publishedComplete = values.get('completeCatalog');
            const publishedHost = values.get('hostBooks');
            const publishedKeys = new Set([...registry, ...(publishedComplete?.sources || []).map(ref => ref.key), ...(publishedHost?.sources || []).map(ref => ref.key)]);
            if (complete && [...publishedKeys].some(key => !sources.has(key)))
              throw staleError('Reload providers committed by another view before assembling the catalogue');
          }
          for (const descriptor of candidates) {
            const local = sources.get(descriptor.source), latest = values.get(sourcePointerKey(descriptor.source));
            const latestRevision = latest?.revision || null;
            if (local.dirty && latestRevision !== (local.baseRevision || null)) throw staleError('Another view committed or cleared this source');
            if (!local.dirty && latestRevision !== descriptor.revision) throw staleError('Reload the newly committed or cleared source before assembling the catalogue');
            if (local.dirty) {
              puts.push(descriptor, { key: sourcePointerKey(descriptor.source), recordKey: descriptor.key,
                revision: descriptor.revision, complete: descriptor.complete, bookCount: descriptor.bookCount, savedAt });
            }
            refs.push({ key: descriptor.source, recordKey: descriptor.key, revision: descriptor.revision, bookCount: descriptor.bookCount });
            sourceCompleteness[descriptor.source] = descriptor.complete;
            sourceFormats[descriptor.source] = descriptor.formatRevision ?? null;
          }
          if (sourceOnly) {
            // Leave completeCatalog, hostBooks and catalogSummary untouched.
            // The full catalogue queue publishes those only after all sources
            // have finished successfully. The last good view stays readable.
            if (!puts.length) return { value: { manifest: null, written: false, sourceOnly } };
            registry.add(sourceOnly);
            puts.push({ key: 'catalogSourceRegistry', version: 1, sources: [...registry].sort() });
            return { puts, value: { manifest: null, written: true, sourceOnly } };
          }
          const old = values.get(complete ? 'completeCatalog' : 'hostBooks');
          const same = old?.version === 3 && JSON.stringify(old.sources) === JSON.stringify(refs)
            && JSON.stringify(old.snapshot) === JSON.stringify(snapshot);
          if (same) return { value: { manifest: old, written: false } };
          const manifest = { key: complete ? 'completeCatalog' : 'hostBooks', version: 3, savedAt, signature,
            snapshot, sources: refs, bookCount: candidates.reduce((n, source) => n + source.bookCount, 0) };
          for (const key of sourceOrder()) registry.add(key);
          puts.push(manifest, { key: 'catalogSourceRegistry', version: 1, sources: [...registry].sort() });
          if (complete) puts.push({ key: 'hostBooks', version: 2, ref: 'completeCatalog', savedAt },
            { key: 'catalogSummary', version: 1, complete: true, savedAt, snapshot,
              bookCount: manifest.bookCount, providers: refs.filter(ref => ref.key !== 'otzaria').map(ref => ref.key), sourceCompleteness, sourceFormats });
          return { puts, value: { manifest, written: true } };
        }, { write: true });
        published = true;
        for (const [key, source, sourceGeneration] of captured) if (sources.get(key) === source && source.generation === sourceGeneration) {
          const descriptor = candidates.find(item => item.source === key);
          source.descriptor = descriptor; source.baseDescriptor = descriptor; source.baseBooks = source.books; source.baseRevision = descriptor.revision; source.dirty = false; source.dirtyRows.clear(); source.allRowsDirty = false;
        }
        if (result.written && result.manifest) onCommitted?.(result.manifest);
        return result;
      } catch (error) {
        if (!published && stagedChunks.length) {
          // Commit is atomic: if it failed, none of these new keys is reachable.
          // Roll back in small write transactions to avoid leaving many orphan
          // copies after a quota error or interrupted large catalogue refresh.
          for (let offset = 0; offset < stagedChunks.length; offset += 64) {
            try {
              const keys = stagedChunks.slice(offset, offset + 64);
              await backend.transact([], () => ({ deletes: keys }), { write: true });
            } catch (cleanupError) {
              // Preserve the original failure; the background orphan collector
              // can reclaim any remaining unreferenced chunks.
              if (typeof console !== 'undefined') console.warn('[book-catalog] staged chunk rollback failed', cleanupError);
              break;
            }
          }
        }
        throw error;
      }
    }
    async function compactLegacyChunk(key) {
      return backend.transact([key], values => {
        const record = values.get(key);
        if (record?.version !== 1 || record.codecChecked || !Array.isArray(record.books)) return { value: false };
        const encoded = encodeChunk(record);
        return { puts: [encoded], value: encoded.version === 2 };
      }, { write: true });
    }
    async function collectGarbage({ graceMs = 3600000, task = null } = {}) {
      if (!backend.keys) return 0;
      const pause = task ? () => task.checkpoint() : checkpoint;
      const allKeys = await backend.keys();
      const keys = [...manifestKeys, ...allKeys.filter(key => String(key).startsWith('catalogSourceLatest:'))];
      // Only manifests/descriptors are read. Loading every live chunk here would
      // clone the complete catalogue merely to decide which keys to retain.
      const live = await backend.transact(keys, values => {
        const names = new Set(values.keys());
        for (const [key, value] of values) if (String(key).startsWith('catalogSource:'))
          for (const chunk of value?.chunks || []) names.add(chunk.key);
        return { value: names };
      }, { expand: values => {
        const refs = [];
        for (const [key, value] of values) {
          if (value?.ref) refs.push(value.ref);
          if (value?.version === 3) for (const source of value.sources || []) refs.push(source.recordKey);
          if (String(key).startsWith('catalogSourceLatest:') && value) refs.push(value.recordKey);
        }
        return refs;
      } });
      let removed = 0, batch = [];
      const flush = async () => {
        if (!batch.length) return;
        const deletes = batch; batch = [];
        await backend.transact([], () => ({ deletes }), { write: true }); removed += deletes.length;
        await pause();
      };
      for (const key of allKeys) {
        if (!/^(catalogChunk:|catalogSource:)/.test(String(key)) || live.has(key)) continue;
        // New chunk keys contain their creation time, so garbage collection need
        // not deserialize abandoned payloads. Old keys are inspected singly.
        const stamp = String(key).match(/^catalogChunk:([0-9]{13}):/);
        let time = stamp ? Number(stamp[1]) : null;
        if (time === null) time = await backend.transact([key], values => {
          const value = values.get(key);
          return { value: value?.createdAt || Date.parse(value?.savedAt || '') || Date.now() };
        });
        if (Date.now() - time >= graceMs) batch.push(key);
        if (batch.length >= 128 || time === null) await flush();
        if (!stamp) await pause();
      }
      await flush(); return removed;
    }
    return { sources, source: key => sources.get(key) || null, books, ingest, replace, compareAndReplace, rebasePublished, dirty, read, save, compactLegacyChunk, collectGarbage,
      stats: () => ({ sources: sources.size, dirtySources: [...sources.values()].filter(source => source.dirty).length,
        mutation, chunkWrites: writes, estimatedStagedBytes: stagedBytes }) };
  }
  return { createIdbBackend, createCoordinator, createProviderStore, unique, staleError, sourcePointerKey };
});
