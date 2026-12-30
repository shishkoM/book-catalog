const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSearchRuntime } = require('./helpers/search-runtime.cjs');

function ids(rows) {
  return Array.from(rows).flatMap(row => Array.from(row._editionGroup || [row], book => book.id)).sort();
}
function orderedIds(rows) {
  return Array.from(rows).flatMap(row => Array.from(row._editionGroup || [row], book => book.id));
}

for (const disable of ['all', 'search']) test(`plain search is exact with ${disable} indexes disabled`, () => {
  const c = loadSearchRuntime();
  c.state.refreshSettings.showEditions = false;
  if (disable === 'all') c.state.refreshSettings.indexesEnabled = false;
  else c.state.refreshSettings.indexes.search = false;
  const books = c.setBooks([{ id: 'a', title: 'aaaa' }, { id: 'b', title: 'bbbb' }]);
  assert.deepEqual(ids(c.filteredBooks(books, 'zzzz')), []);
  assert.deepEqual(ids(c.filteredBooks(books, 'aaaa')), ['a']);
});

test('live numeric postings still refer to the same books after a same-count reorder', async () => {
  const c = loadSearchRuntime();
  const oldBooks = c.setBooks([{ id: 'a', title: 'aaaa' }, { id: 'b', title: 'bbbb' }]);
  const built = await c.build(oldBooks);
  const record = { ...c.indexSnapshotMetadata(oldBooks), version: 9, pluginReleaseVersion: '0.1.0', bookCount: 2,
    sourceTitleLayout: 1, data: c.serializeSearchIndex(built, oldBooks) };
  const restored = await c.restoreSearchIndexRecord(oldBooks, record);
  const reordered = [oldBooks[1], oldBooks[0]];
  const rebound = await c.rebindSearchIndexBooks(restored, oldBooks, reordered);
  assert.ok(rebound);
  assert.deepEqual(ids(c.indexedSearchCandidates(reordered, c.parseAdvancedQuery('a'), rebound)), ['a']);
});

const fixture = () => [
  { id: 'a1', source: 'manual', title: 'גָּאוֹן יעקב', author: 'רבי יעקב', topics: 'תורה, הלכה', type: 'pdf', repository: 'מאגר א', printingYear: '1901', note: 'ראשון' },
  { id: 'a2', source: 'manual', title: 'גאון יעקב', author: 'יעקב', topics: 'תורה', type: 'text', repository: 'מאגר ב', printingYear: '1950', note: '' },
  { id: 'b', source: 'manual', title: 'ספר יעקב מחבר: ישראל', author: 'ישראל', topics: 'היסטוריה', type: 'pdf', repository: 'מאגר א', printingYear: '2005', publisher: 'דפוס חדש' },
  { id: 'c', source: 'manual', title: 'Alpha beta', author: 'Other', extraTitles: 'Gamma', type: 'epub', repository: 'Hidden', printingYear: '1850' },
  { id: 'd', source: 'manual', title: 'beta alpha', author: '', topics: '', type: 'text', repository: 'מאגר א', printingYear: '' },
];
const queries = ['zzzz', 'א', 'יע', 'יעקב', 'גאון יעקב', 'Alpha', 'מאגר:מאגר א', 'ספר:גאון יעקב',
  'מחבר:יעקב', 'נושא:תורה', 'לא:היסטוריה', 'חסר:הוצאה', 'שנה:1900-1999', 'מאגר:מאגר א, יעקב',
  'נושא:תורה, לא:ראשון', 'סוג:pdf', 'ספר:ספר יעקב מחבר: ישראל', 'שנה:1900-1999, מחבר:יעקב', 'לא:zzzz, חסר:מחבר'];

for (const grouped of [false, true]) for (const prepared of [false, true]) {
  test(`cooperative fallback preserves grammar/visibility/types/editions (grouped=${grouped}, prepared=${prepared})`, async () => {
    const c = loadSearchRuntime({ extraExports: 'prepareExactSearchResults, exactSearchRows,' });
    c.state.refreshSettings.indexesEnabled = false;
    c.state.refreshSettings.showEditions = grouped;
    c.state.hiddenRepositories.add('Hidden');
    c.setTypes(['pdf', 'text']);
    const books = c.setBooks(fixture());
    if (prepared) c.setBase(books, c.filteredBooks(books, ''));
    for (const query of queries) {
      const expected = orderedIds(c.filteredBooks(books, query));
      const generation = c.setQuery(query);
      const actual = await c.prepareExactSearchResults(books, query, generation);
      assert.deepEqual(orderedIds(actual), expected, query);
      assert.equal(c.exactSearchRows(books, query), actual);
    }
  });
}

test('old exact queries yield and cannot publish after cancellation or same-count snapshot replacement', async () => {
  let yields = 0;
  const c = loadSearchRuntime({ extraExports: 'prepareExactSearchResults, exactSearchRows,',
    setTimeout(callback) { yields += 1; return setImmediate(callback); } });
  c.state.refreshSettings.indexesEnabled = false;
  c.state.refreshSettings.showEditions = false;
  const books = c.setBooks(Array.from({ length: 5000 }, (_, i) => ({ id: String(i), title: 'aaaa' })));
  const generation = c.setQuery('aaaa');
  const first = c.prepareExactSearchResults(books, 'aaaa', generation);
  c.setQuery('zzzz');
  assert.equal(await first, null);
  assert.ok(yields > 0);
  assert.equal(c.exactSearchRows(books, 'aaaa'), null);
  const nextGeneration = c.setQuery('aaaa');
  const second = c.prepareExactSearchResults(books, 'aaaa', nextGeneration);
  c.setBooks(Array.from({ length: 5000 }, (_, i) => ({ id: String(i), title: 'bbbb' })));
  assert.equal(await second, null);
});

test('fresh and restored indexes use numeric postings and return the same exact matches', async () => {
  const c = loadSearchRuntime();
  c.state.refreshSettings.showEditions = false;
  const books = c.setBooks(fixture());
  c.state.refreshSettings.indexesEnabled = false;
  const expected = new Map(queries.map(query => [query, ids(c.filteredBooks(books, query))]));
  c.state.refreshSettings.indexesEnabled = true;
  const built = await c.build(books);
  for (const map of [...built.fields.values(), ...built.grams.values(), ...built.shortGrams.values(), built.shortAnyBooks, built.editionGroups]) {
    for (const posting of map.values()) assert.ok(posting instanceof Uint32Array);
  }
  for (const query of queries) assert.deepEqual(ids(c.filteredBooks(books, query)), expected.get(query), `built ${query}`);
  const data = c.serializeSearchIndex(built, books);
  assert.equal(data.shortAnyBooks[0][1], built.shortAnyBooks.get(data.shortAnyBooks[0][0]), 'serialization shares numeric buffers');
  const restored = await c.restoreSearchIndexRecord(books, { ...c.indexSnapshotMetadata(books), version: 9, pluginReleaseVersion: '0.1.0', sourceTitleLayout: 1, bookCount: books.length, data });
  c.setIndex(books, restored);
  for (const query of queries) assert.deepEqual(ids(c.filteredBooks(books, query)), expected.get(query), `restored ${query}`);
});

test('partial and field indexes rebuild against a changed same-count live snapshot', async () => {
  const c = loadSearchRuntime();
  const books = c.setBooks(fixture());
  const built = await c.build(books);
  const partial = { ...built, fields: new Map(), grams: new Map(), shortGrams: new Map(), editionGroups: new Map(), order: null, partial: true };
  const fieldIndex = await c.buildFieldSearchIndex('title', books, 0);
  c.setFieldIndex('title', books, fieldIndex);
  c.setIndex(books, partial);
  const reordered = c.setBooks(books.slice().reverse().map(book => ({ ...book })));
  const rebound = await c.ensureSearchIndex(reordered, { shortOnly: true });
  assert.ok(rebound);
  assert.deepEqual(ids(c.indexedSearchCandidates(reordered, c.parseAdvancedQuery('ג'), rebound)), ['a1', 'a2', 'b', 'd']);
  const field = await c.ensureFieldSearchIndex('title', reordered, 0);
  const clause = c.parseAdvancedQuery('ספר:גאון').clauses[0];
  assert.deepEqual(ids(c.fieldIndexCandidates(reordered, clause, field)), ['a1', 'a2']);
});

test('same-count replacement with different identities invalidates and rebuilds the index', async () => {
  const c = loadSearchRuntime();
  const books = c.setBooks([{ id: 'a', title: 'aaaa' }, { id: 'b', title: 'bbbb' }]);
  await c.build(books);
  const replacement = c.setBooks([{ id: 'c', title: 'cccc' }, { id: 'd', title: 'dddd' }]);
  const rebuilt = await c.ensureSearchIndex(replacement);
  assert.ok(rebuilt);
  assert.equal(await c.ensureSearchIndex(replacement), rebuilt);
  assert.deepEqual(ids(c.indexedSearchCandidates(replacement, c.parseAdvancedQuery('cccc'), rebuilt)), ['c']);
  const sameCount = c.setBooks(replacement.map(book => ({ ...book })));
  const next = await c.ensureSearchIndex(sameCount);
  assert.ok(next);
  assert.notEqual(next, rebuilt);
});

test('normalized text caches evict within entry and byte budgets without changing matching', () => {
  const c = loadSearchRuntime({ extraExports: 'createSearchTextCache,' });
  const cache = c.createSearchTextCache(2, 8, 0), a = {}, b = {}, d = {};
  cache.set(a, 'aaaa'); cache.set(b, 'bb');
  assert.equal(cache.get(a), 'aaaa');
  cache.set(d, 'dd');
  assert.equal(cache.get(b), undefined, 'least recently used value is evicted');
  cache.set(d, 'too-long-for-budget');
  assert.equal(cache.get(d), undefined);
  assert.ok(cache.stats().codeUnits <= 8);
  const fields = { title: 'a' };
  cache.set(b, fields); fields.author = 'long author'; cache.set(b, fields);
  assert.equal(cache.get(b), undefined, 'growth of cached field objects is accounted for');
});

test('text-cache recency handles overwrite, delete and clear within metadata-inclusive byte caps', () => {
  const c = loadSearchRuntime({ extraExports: 'createSearchTextCache,' });
  const cache = c.createSearchTextCache(3, 1000), a = {}, b = {}, d = {}, e = {};
  cache.set(a, 'a'); cache.set(b, 'bb'); cache.set(d, 'ccc');
  assert.equal(cache.get(a), 'a');
  cache.set(e, 'dddd');
  assert.equal(cache.get(b), undefined, 'the least recently used entry is evicted');
  cache.set(d, 'changed');
  assert.equal(cache.get(d), 'changed');
  assert.equal(cache.delete(a), true);
  assert.equal(cache.delete(a), false);
  assert.equal(cache.stats().entries, 2);
  assert.equal(cache.stats().codeUnits, 11);
  assert.equal(cache.stats().estimatedBytes, 22 + 2 * cache.stats().entryOverheadBytes);
  cache.clear();
  assert.equal(cache.stats().entries, 0);
  assert.equal(cache.stats().estimatedBytes, 0);
  cache.set(a, 'reused');
  assert.equal(cache.get(a), 'reused');
  const bytesLimited = c.createSearchTextCache(100, 300);
  bytesLimited.set('a', 'b'); bytesLimited.set('c', 'd'); bytesLimited.set('e', 'f');
  assert.equal(bytesLimited.get('a'), undefined, 'node/key/value overhead triggers byte eviction before the entry cap');
  assert.equal(bytesLimited.stats().entries, 2);
  assert.ok(bytesLimited.stats().estimatedBytes <= bytesLimited.stats().maxBytes);
});

test('shared field normalization avoids sequential-scan cache thrashing without growing budgets', () => {
  const c = loadSearchRuntime({
    extraExports: `normalizationCalls() { return normalizeCalls; }, fieldCacheStats() { return searchFieldCache.stats(); },`,
    setup: `let normalizeCalls = 0; const normalizeOriginal = normalizeText;
      normalizeText = value => { normalizeCalls += 1; return normalizeOriginal(value); };`
  });
  const books = Array.from({ length: 10000 }, (_, i) => ({ publisher: i % 2 ? 'הוצאת בּדיקה' : 'דפוס חדש', printingYear: String(1900 + i % 100) }));
  for (let pass = 0; pass < 2; pass++) {
    for (const book of books) c.advancedFieldValue(book, 'publisher');
    for (const book of books) c.advancedFieldValue(book, 'printingYear');
  }
  assert.ok(c.normalizationCalls() <= 102, 'normalization follows distinct metadata values, not catalog length');
  const stats = c.fieldCacheStats();
  assert.ok(stats.entries <= 102);
  assert.equal(stats.maxEntries, 8192);
  assert.equal(stats.maxCodeUnits, 4 * 1024 * 1024);
  assert.ok(stats.codeUnits <= stats.maxCodeUnits);
  assert.ok(stats.estimatedBytes <= stats.maxBytes);
  books[0].publisher = 'מהדורה חדשה';
  assert.equal(c.advancedFieldValue(books[0], 'publisher'), 'מהדורה חדשה', 'raw text keys do not retain a stale per-book field value');
});

test('text-key cache budgets include retained keys as well as normalized values', () => {
  const c = loadSearchRuntime({ extraExports: 'createSearchTextCache,' });
  const cache = c.createSearchTextCache(2, 10, 0);
  cache.set('long-key', 'value');
  assert.equal(cache.get('long-key'), undefined);
  cache.set('raw', 'text');
  assert.equal(cache.stats().codeUnits, 7);
  cache.set('next', 'one');
  assert.equal(cache.get('raw'), undefined);
  assert.equal(cache.stats().codeUnits, 7);
});

test('component-normalized haystacks preserve whole-string and cross-field phrase semantics', () => {
  const c = loadSearchRuntime({ extraExports: `
    referenceHaystack(book) {
      return normalizeText([bookDisplayTitle(book), book.extraTitles, book.author, book.additionalAuthors,
        book.topics, book.repository, repositoryLabel(book), book.serialNumber, book.publisher,
        book.printingPlace, book.printingYear, book.path, book.type, displayFileType(book.type), book.note].join(' '));
    },
  ` });
  const books = [
    { title: '  אָב־ \n', extraTitles: ' [ג] ', author: 'Σ', additionalAuthors: ' Ａ', repository: 'מאגר', type: 'PDF', note: 'בּדיקה' },
    { title: 'Alpha', extraTitles: 'beta', author: null, printingYear: '１９９０', serialNumber: 123, type: '', note: '... ' },
    { title: 'a\u0301', extraTitles: '\u0301 b', author: 'İΣ', path: 'a/b_c\\d', type: 'text', note: '״׳--\t' },
  ];
  for (const book of books) assert.equal(c.bookSearchHaystack(book), c.referenceHaystack(book));
  assert.equal(c.matchesAdvancedQuery(books[1], c.parseAdvancedQuery('לא:alpha beta')), false);
  assert.equal(c.matchesAdvancedQuery(books[1], c.parseAdvancedQuery('לא:beta gamma')), true);
});

test('broad prepared-view queries skip repository checks when no repository is hidden', () => {
  const c = loadSearchRuntime({ extraExports: `
    rejectVisibilityChecks() { repositoryIsVisible = () => { throw new Error('unexpected repository scan'); }; },
  ` });
  c.state.refreshSettings.indexesEnabled = false;
  c.state.refreshSettings.showEditions = false;
  const books = c.setBooks(fixture());
  c.setBase(books, c.filteredBooks(books, ''));
  const expected = new Map(['חסר:הוצאה', 'שנה:1900-1999', 'לא:ראשון'].map(query => [query, orderedIds(c.filteredBooks(books, query))]));
  c.rejectVisibilityChecks();
  for (const [query, rows] of expected) assert.deepEqual(orderedIds(c.filteredBooks(books, query)), rows);
});

test('repeating the same query uses the result before intersecting postings', async () => {
  const c = loadSearchRuntime();
  c.state.refreshSettings.showEditions = false;
  const books = c.setBooks(fixture());
  const index = await c.build(books);
  const rows = c.filteredBooks(books, 'גאון');
  index.fields.values = () => { throw new Error('candidate intersection should not repeat'); };
  assert.equal(c.filteredBooks(books, 'גאון'), rows);
});

test('a reordered short sidecar can upgrade to its saved full index without reverting positions', async () => {
  const c = loadSearchRuntime({ extraExports: `restoreShortSearchIndexRecord,
    setPersisted(record) { persistedSearchIndexRecord = record; persistedSearchIndexLoaded = true; },` });
  const books = c.setBooks([{ id: 'a', title: 'aaaa' }, { id: 'b', title: 'bbbb' }]);
  const built = await c.build(books);
  const record = { ...c.indexSnapshotMetadata(books), version: 9, savedAt: 1234, pluginReleaseVersion: '0.1.0', sourceTitleLayout: 1,
    bookCount: 2, data: c.serializeSearchIndex(built, books) };
  const short = await c.restoreShortSearchIndexRecord(books, { ...record, version: 1, data: { shortAnyBooks: record.data.shortAnyBooks } });
  c.setIndex(books, short); c.setPersisted(record);
  const reversed = c.setBooks([books[1], books[0]]);
  assert.ok(await c.ensureSearchIndex(reversed, { shortOnly: true }));
  const full = await c.ensureSearchIndex(reversed);
  assert.equal(full.partial, false);
  assert.deepEqual(ids(c.indexedSearchCandidates(reversed, c.parseAdvancedQuery('aaaa'), full)), ['a']);
});

test('concurrent field requests serialize actual restore/build work', async () => {
  const c = loadSearchRuntime({
    extraExports: 'getPeakFieldWork() { return peakWork; },',
    setup: `let activeWork = 0, peakWork = 0;
      loadFieldSearchIndex = async (field, books) => {
        activeWork += 1; peakWork = Math.max(peakWork, activeWork);
        await delay(1); activeWork -= 1;
        return { field, bookCount: books.length, postings: new Map(), pluginReleaseVersion: '0.1.0', sourceTitleLayout: 1 };
      };`
  });
  const books = c.setBooks(fixture());
  const indexes = await Promise.all(['title', 'author', 'topics'].map(field => c.ensureFieldSearchIndex(field, books, 0)));
  assert.equal(indexes.length, 3);
  assert.equal(c.getPeakFieldWork(), 1);
});

test('numeric serialization yields, shares live buffers and stops when its owner is replaced', async () => {
  let yields = 0;
  const c = loadSearchRuntime({ extraExports: 'serializeSearchIndexCooperatively,',
    setTimeout(callback) { yields += 1; return setImmediate(callback); } });
  const books = c.setBooks(Array.from({ length: 1000 }, (_, i) => ({ id: String(i), title: `book${i}` })));
  const index = await c.build(books);
  const before = yields;
  let current = true;
  const pending = c.serializeSearchIndexCooperatively(index, books, () => current);
  current = false;
  assert.equal(await pending, null);
  assert.ok(yields > before);
  const data = await c.serializeSearchIndexCooperatively(index, books);
  assert.equal(data.tokenDictionary, index.tokenDictionary);
  assert.equal(data.fields[0][1][0][1], index.fields.get(data.fields[0][0]).get(data.fields[0][1][0][0]));
  assert.ok(data.fields[0][1][0][1].byteLength > 0, 'serialization never detaches live search buffers');
});

test('search dispatch completes through the exact path when indexing is disabled or fails', async () => {
  for (const mode of ['disabled', 'failed']) {
    const c = loadSearchRuntime({
      extraExports: 'ensureSearchIndexForSearch, exactSearchRows, getRenderCount() { return renderCount; },',
      setup: `let renderCount = 0; resetAndRender = () => { renderCount += 1; };
        setCatalogLoadingStatus = () => {}; hideNotice = () => {}; showNotice = () => {};
        ${mode === 'failed' ? 'ensureSearchIndex = async () => { throw new Error("unavailable"); };' : ''}`,
      setTimeout(callback) { return setImmediate(callback); }
    });
    c.state.refreshSettings.indexesEnabled = mode !== 'disabled';
    c.state.refreshSettings.showEditions = false;
    const books = c.setBooks([{ id: 'a', title: 'aaaa' }, { id: 'b', title: 'bbbb' }]);
    const generation = c.setQuery('zzzz');
    await c.ensureSearchIndexForSearch(generation);
    assert.deepEqual(ids(c.exactSearchRows(books, 'zzzz')), []);
    assert.equal(c.getRenderCount(), 1);
  }
});


test('Otzar SQL rows display the volume once while retaining the catalogue identity', () => {
  const c = loadSearchRuntime({ extraExports: 'otzarRowToBook, normalizeHostBook, bookDisplayTitle,' });
  const first = c.otzarRowToBook({ id: 123, title: 'אור החיים', volume: 'חלק ב', authors: '[]' });
  assert.equal(first.bookId, 'אור החיים');
  assert.equal(first.title, 'אור החיים – חלק ב');
  assert.equal(first.volume, 'חלק ב');
  const alreadyJoined = c.otzarRowToBook({ id: 124, title: 'אור החיים – חלק ב', volume: 'חלק ב' });
  assert.equal(alreadyJoined.title, 'אור החיים – חלק ב');
  const oldCatalogue = c.otzarRowToBook({ id: 125, title: 'אור החיים' });
  assert.equal(oldCatalogue.title, 'אור החיים');
  // A host-provided BookMeta title has already been joined by Otzaria itself.
  const fromHost = c.normalizeHostBook({ id: 126, title: 'אור החיים – חלק ג', volume: 'חלק ג' });
  assert.equal(fromHost.title, 'אור החיים – חלק ג');
  c.state.refreshSettings.indexesEnabled = false;
  c.state.refreshSettings.showEditions = false;
  const books = c.setBooks([first, alreadyJoined, oldCatalogue]);
  assert.deepEqual(ids(c.filteredBooks(books, 'חלק ב')), [123, 124]);
  assert.deepEqual(ids(c.filteredBooks(books, 'אור החיים')), [123, 124, 125]);
});

test('tokenized query words are reused per clause, and mutating a clause invalidates them', () => {
  const c = loadSearchRuntime({ extraExports: 'searchClauseWords,' });
  const clause = { kind: 'text', value: 'הלכות שבת' };
  const original = c.searchClauseWords(clause);
  assert.deepEqual(Array.from(original), ['הלכות', 'שבת']);
  assert.equal(c.searchClauseWords(clause), original, 'repeat matching should reuse tokens');
  clause.value = 'הלכות תפילה';
  assert.deepEqual(Array.from(c.searchClauseWords(clause)), ['הלכות', 'תפילה']);
  assert.notEqual(c.searchClauseWords(clause), original);
});

test('fast normalizer retains old Hebrew and multilingual search semantics', () => {
  const c = loadSearchRuntime({extraExports: 'normalizeText,'});
  const original = value => String(value ?? '').trim().normalize('NFKD')
    .replace(/[\u0591-\u05c7]/g, '')
    .replace(/[ךםןףץ]/g, letter => ({ ך: 'כ', ם: 'מ', ן: 'נ', ף: 'פ', ץ: 'צ' })[letter])
    .replace(/['"׳״.,;:()\[\]{}\-_/\\]+/g, ' ')
    .replace(/\s+/g, ' ').trim().toLocaleLowerCase('he');
  const examples = ['שָׁלוֹם ךםןףץ', 'İ I ı Σ ΟΣ', 'ＡＢＣ ﬃ', '  A/B\nC״ד  ', 'ספר–א', '\u200fabc', 'שָׁלוֹם', ''];
  for (let cp = 0; cp < 0x10000; cp += 7) examples.push(String.fromCodePoint(cp) + ' Σ ' + String.fromCodePoint(cp));
  for (const value of examples) assert.equal(c.normalizeText(value), original(value), value);
});

test('incremental text search narrows physical candidates and handles edits, backspace and filters', () => {
  const c = loadSearchRuntime({
    extraExports: 'incrementalMatches: () => incrementalTextMatches, calls: () => calls,',
    setup: 'let calls = 0; const original = matchesAdvancedQuery; matchesAdvancedQuery = (...args) => { calls++; return original(...args); };'
  });
  c.state.refreshSettings.indexesEnabled = false;
  c.state.refreshSettings.showEditions = false;
  const books = c.setBooks(Array.from({length: 12000}, (_, i) => ({
    id: String(i), title: i % 10 === 0 ? 'הלכה למעשה' : 'ספר אחר', type: i % 2 ? 'pdf' : 'text'
  })));
  assert.equal(c.filteredBooks(books, 'הלכ').length, 1200);
  const before = c.calls();
  assert.equal(c.filteredBooks(books, 'הלכה למ').length, 1200);
  assert.equal(c.calls() - before, 1200);
  assert.equal(c.filteredBooks(books, 'הלכה למשה').length, 0);
  assert.equal(c.filteredBooks(books, 'הלכה').length, 1200, 'backspace must expand again');
  c.setTypes(['pdf']);
  assert.equal(c.filteredBooks(books, 'הלכה למ').length, 0, 'view filter invalidates incremental candidates');
  const replacement = c.setBooks([{id:'new',title:'הלכה למעשה',type:'pdf'}]);
  assert.equal(c.filteredBooks(replacement,'הלכה למ').length,1, 'snapshot replacement invalidates candidates');
});

test('optimized Hebrew/ASCII normalization exactly matches the prior Unicode rules', () => {
  const runtime = loadSearchRuntime({ extraExports: 'normalizeText,' });
  const legacy = value => String(value ?? '').trim().normalize('NFKD')
    .replace(/[\u0591-\u05c7]/g, '')
    .replace(/[ךםןףץ]/g, letter => 'כמנפצ'['ךםןףץ'.indexOf(letter)])
    .replace(/['"׳״.,;:()\[\]{}\-_/\\]+/g, ' ')
    .replace(/\s+/g, ' ').trim().toLowerCase();
  for (let cp = 0; cp <= 0x10ffff; cp += 119) {
    const sample = '  אֶבך-\t' + String.fromCodePoint(cp) + ' / ΣὈΣ \n';
    assert.equal(runtime.normalizeText(sample), legacy(sample), 'code point ' + cp);
  }
  for (const sample of ['A b C_  D', 'ספרים. מלך / אבץ', 'א״ב-ג׳', 'ﬁ Ａ שׁ', 'א\u05b0\t/ ב']) {
    assert.equal(runtime.normalizeText(sample), legacy(sample));
  }
});

test('ordinary singleton editions remain original source rows while actual groups are isolated', async () => {
  const runtime = loadSearchRuntime({ extraExports: 'groupCatalogEditionsAsync, catalogRowsMemoryBytes,' });
  runtime.state.refreshSettings.showEditions = true;
  const books = runtime.setBooks([
    { id: 'a', title: 'יחיד', author: 'משה' },
    { id: 'b', title: 'כפול', author: 'משה' },
    { id: 'c', title: 'כפול', author: 'משה' }
  ]);
  const sync = runtime.groupCatalogEditions(books);
  const asyncRows = await runtime.groupCatalogEditionsAsync(books, null);
  for (const rows of [sync, asyncRows]) {
    assert.equal(rows[0], books[0]);
    assert.deepEqual(Array.from(rows[1]._editionGroup, book => book.id), ['b', 'c']);
    assert.equal(books[1]._editionGroup, undefined);
    assert.ok(runtime.catalogRowsMemoryBytes(rows) < 1500);
  }
});

test('recent exact searches switch back without rechecking catalogue records', async () => {
  const c = loadSearchRuntime({
    extraExports: 'prepareExactSearchResults, exactSearchRows, calls: () => calls, recentStats: () => ({ bytes: recentExactBytes, entries: recentExactResults.size }),',
    setup: 'let calls = 0; const original = matchesAdvancedQuery; matchesAdvancedQuery = (...args) => { calls++; return original(...args); };'
  });
  c.state.refreshSettings.showEditions = false;
  const books = c.setBooks(Array.from({length: 10000}, (_,i) => ({id: String(i),title: i%2 ? 'הלכה' : 'משנה'})));
  c.setBase(books,c.filteredBooks(books,''));
  const first = await c.prepareExactSearchResults(books,'הלכה',c.setQuery('הלכה'));
  await c.prepareExactSearchResults(books,'משנה',c.setQuery('משנה'));
  const calls = c.calls();
  const again = await c.prepareExactSearchResults(books,'הלכה',c.setQuery('הלכה'));
  assert.equal(again,first); assert.equal(c.calls(),calls);
  assert.ok(c.recentStats().bytes >= 0 && c.recentStats().bytes <= 12*1024*1024);
  const replacement = c.setBooks([{id:'new',title:'משנה'}]);
  assert.deepEqual(Array.from(await c.prepareExactSearchResults(replacement,'הלכה',c.setQuery('הלכה')),row=>row.id),[]);
  assert.equal(c.recentStats().entries,0);
});

test('physical match history safely narrows added clauses, field substrings and backspacing', () => {
  const c = loadSearchRuntime({
    extraExports: 'calls: () => calls, history: () => ({ entries: physicalMatchHistory.size, bytes: physicalMatchHistoryBytes }),',
    setup: 'let calls = 0; const original = matchesAdvancedQuery; matchesAdvancedQuery = (...args) => { calls++; return original(...args); };'
  });
  c.state.refreshSettings.showEditions = false;
  c.state.refreshSettings.indexesEnabled = false;
  const books = c.setBooks(Array.from({length: 10000}, (_,i)=>({id:String(i),title:i%4===0?'הלכה שבת':'משנה',author:i%10===0?'רבי משה':'רבי דוד', repository:i%2?'א':'ב',printingYear:String(1800+i%200)})));
  const run = q => c.filteredBooks(books,q).map(b=>b.id);
  const first=run('מחבר:מש'); assert.equal(first.length,1000);
  let before=c.calls();
  assert.equal(run('מחבר:משה,הלכה').length,500);
  assert.equal(c.calls()-before,1000);
  before=c.calls();
  assert.deepEqual(run('מחבר:מש'),first);
  assert.equal(c.calls()-before,0);
  assert.equal(run('שנה:1900-1999').length,5000);
  assert.equal(run('שנה:1800-1899').length,5000);
  assert.equal(run('לא:הלכה').length,7500);
  assert.equal(run('לא:הלכה שבת').length,7500);
  assert.ok(c.history().entries<=12 && c.history().bytes<=8*1024*1024);
  c.setTypes(['pdf']); assert.equal(run('מחבר:מש').length,0);
});

test('approved Hebrew column prefixes resolve to their intended fields', () => {
  const c = loadSearchRuntime();
  const groups = {
    repository: ['מאגר', 'שם המאגר', 'ספרייה', 'מקור'],
    publisher: ['הוצאה', 'הוצאת', 'מוציא לאור', 'מו״ל', 'מו"ל'],
    bookNames: ['שם', 'ספר', 'שם הספר'],
    type: ['סוג', 'סוג קובץ', 'סוג הקובץ', 'פורמט'],
    author: ['מחבר', 'שם המחבר', 'מחבר הספר', 'מאת'],
    topics: ['נושא', 'נושאים', 'נושא הספר', 'תחום'],
    printingPlace: ['מקום', 'מקום הדפסה', 'מקום הדפוס', 'עיר הדפסה'],
    printingYear: ['שנה', 'שנת הדפסה', 'שנת הוצאה'],
    printing: ['הדפסה'],
    note: ['הערה', 'הערות'],
    path: ['נתיב', 'נתיב הקובץ', 'נתיב הספרייה', 'מיקום']
  };
  for (const [field, prefixes] of Object.entries(groups)) {
    for (const prefix of prefixes) {
      const clause = c.parseAdvancedQuery(prefix + ' : ערך').clauses[0];
      assert.equal(clause.kind, 'field', prefix);
      assert.equal(clause.field, field, prefix);
      assert.equal(c.parseAdvancedQuery(prefix + ':').clauses.length, 0);
    }
  }
  for (const prefix of ['כותרת', 'שנת הדפסה עברית', 'מיקום הקובץ', 'toString']) {
    assert.equal(c.parseAdvancedQuery(prefix + ':ערך').clauses[0].kind, 'text');
  }
  assert.equal(c.parseAdvancedQuery('שם הספר:א מקום:ב, שנת הדפסה:1900').clauses[0].rawValue, 'א מקום:ב');
});

for (const mode of ['cold', 'one column', 'columns', 'full', 'compact']) {
  test('title and printing searches use either physical field with ' + mode, async () => {
    const c = loadSearchRuntime({ extraExports: 'prepareExactSearchResults, ensureLargeSearchMasks, catalogHeavyScheduler,' });
    const input = [
      {id:'a', title:'אור גדול', printingPlace:'וילנה', printingYear:'1920', author:'דוד'},
      {id:'b', title:'דרך', extraTitles:'אור גדול', printingPlace:'1920', printingYear:'תרנא', additionalAuthors:'דוד'},
      {id:'c', title:'אור גדול ג', extraTitles:'אור גדול', printingPlace:'1920', printingYear:'1920'},
      {id:'d', title:'אחר', note:'אור גדול וילנה 1920'},
      {id:'e', title:'אור', extraTitles:'גדול', printingPlace:'דפוס', printingYear:'חדש'}
    ];
    c.state.refreshSettings.showEditions = false;
    const books = c.setBooks(input.map(b => ({source:'manual', type:'pdf', ...b})));
    c.setBase(books, c.filteredBooks(books, ''));
    try {
      if (mode === 'full') await c.build(books);
      if (mode === 'compact') await c.ensureLargeSearchMasks(books, 0);
      if (mode === 'columns' || mode === 'one column') {
        const fields = mode === 'one column' ? ['title', 'printingYear'] : ['title', 'extraTitles', 'printingPlace', 'printingYear'];
        for (const field of fields) c.setFieldIndex(field, books, await c.buildFieldSearchIndex(field, books, 0));
      }
      const cases = [
        ['שם הספר:אור גדול', ['a','b','c']], ['ספר:אור גדול, מאת:דוד', ['a','b']],
        ['הדפסה:וילנה', ['a']], ['הדפסה:1920', ['a','b','c']], ['הדפסה:תרנא', ['b']],
        ['הדפסה:1900-1950', ['a','c']], ['הדפסה:דפוס חדש', []], ['הדפסה:תרנא, שם:אור גדול', ['b']],
        ['עיר הדפסה:1920', ['b','c']], ['שנת הוצאה:1920', ['a','c']],
        ['שם:א', ['a','b','c','d','e']], ['הדפסה:1920,הדפסה:וילנה', ['a']],
        ['הדפסה:1', ['a','b','c']], ['הדפסה:1910-1940', ['a','c']], ['חסר:הדפסה', ['d']]
      ];
      for (const [q, expected] of cases) {
        const actual = await c.prepareExactSearchResults(books, q, c.setQuery(q), {useIndexes:mode !== 'cold'});
        assert.deepEqual(ids(actual), expected, q);
      }
    } finally { c.catalogHeavyScheduler.dispose(); }
  });
}


test('Hebrew search tolerates bounded spelling errors without losing indexed candidates', async () => {
  const c = loadSearchRuntime();
  c.state.refreshSettings.showEditions = false;
  const books = c.setBooks([
    { id: 'exact', title: 'בראשית ברא' },
    { id: 'vav', title: 'ספר יעקב' },
    { id: 'typo', title: 'הלכות שבת' },
    { id: 'other', title: 'מסכת ברכות' }
  ]);
  const index = await c.build(books);
  c.setIndex(books, index);
  assert.deepEqual(ids(c.filteredBooks(books, 'בראשית ברא')), ['exact']);
  assert.deepEqual(ids(c.filteredBooks(books, 'בראשית בראא')), ['exact'], 'one extra letter');
  assert.deepEqual(ids(c.filteredBooks(books, 'יעקוב')), ['vav'], 'full/defective spelling');
  assert.deepEqual(ids(c.filteredBooks(books, 'הלכות שבתת')), ['typo'], 'one-letter typo');
  assert.deepEqual(ids(c.filteredBooks(books, 'בראשיתברא')), ['exact'], 'missing space');
  assert.deepEqual(ids(c.filteredBooks(books, 'מסכת ברכותת')), ['other']);
  assert.deepEqual(ids(c.filteredBooks(books, 'הדפסה:1900-1950')), [], 'numeric ranges never use fuzzy matching');
});

test('short words and negative clauses stay exact while field typo fallback works', async () => {
  const c = loadSearchRuntime();
  c.state.refreshSettings.showEditions = false;
  const books = c.setBooks([
    { id: 'a', title: 'אב גאון', author: 'רבי יעקב' },
    { id: 'b', title: 'אם גאון', author: 'רבי יעקב' }
  ]);
  const index = await c.build(books);
  c.setIndex(books, index);
  assert.deepEqual(ids(c.filteredBooks(books, 'אב')), ['a'], 'short words do not become fuzzy');
  assert.deepEqual(ids(c.filteredBooks(books, 'לא:יעקב')), [], 'negative clauses remain exact');
  assert.deepEqual(ids(c.filteredBooks(books, 'מחבר:יעקוב')), ['a', 'b'], 'field search accepts a small typo');
});
