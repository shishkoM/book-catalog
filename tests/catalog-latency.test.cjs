'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSearchRuntime } = require('./helpers/search-runtime.cjs');

test('repeated-title sorting preserves natural ties, repository order and the fallback for huge groups', async () => {
  const c = loadSearchRuntime({
    extraExports: 'sortCatalogAsync, catalogHeavyScheduler, paths: () => paths,',
    setup: "const paths = []; diagLog = (type, d) => { if (type === 'catalogue_sort_complete') paths.push(d.path); };"
  });
  try {
    c.state.repositoryOrder = ['ידני', 'מאגר ג'];
    for (const heavy of [false, true]) {
      const books = c.setBooks(Array.from({ length: 8100 }, (_, i) => ({
        id: i, bookUid: 'uid' + (i % 127), source: 'manual',
        title: heavy && i < 520 ? 'כרך מיוחד' :
          (i % 7 === 0 ? 'Book ' : 'ספר ') + (i % 3 ? '0' : '') + (i % 83),
        repository: ['ידני', 'מאגר 2', 'מאגר 02', 'מאגר 10', 'מאגר ג', 'Archive'][i % 6]
      })));
      for (const direction of ['asc', 'desc']) {
        const expected = c.sortBookList(books, 'title', direction);
        const actual = await c.sortCatalogAsync(books, 'title', direction, null);
        assert.ok(actual.every((book, i) => book === expected[i]));
        assert.equal(actual.length, expected.length);
        assert.equal(c.paths().at(-1), heavy ? 'cooperative-merge' : 'title-buckets');
      }
    }
  } finally { c.catalogHeavyScheduler.dispose(); }
});

test('a cancelled title sort does not publish an incomplete order', async () => {
  const c = loadSearchRuntime({ extraExports: 'sortCatalogAsync, matchingTitlePositions, catalogHeavyScheduler,' });
  try {
    const books = c.setBooks(Array.from({ length: 9000 }, (_, i) => ({ id: i, title: 'ספר ' + (i % 250) })));
    let steps = 0;
    const result = await c.sortCatalogAsync(books, 'title', 'asc', null, () => steps < 16,
      { checkpoint() { steps++; } });
    assert.equal(result, null);
    assert.equal(c.matchingTitlePositions(books), null);
  } finally { c.catalogHeavyScheduler.dispose(); }
});

test('cold word and exclusion scans match the complete document including Hebrew, aliases and attached rows', async () => {
  const c = loadSearchRuntime({ extraExports: 'prepareExactSearchResults, catalogHeavyScheduler, normalizeText,' });
  try {
    c.state.refreshSettings.showEditions = false;
    c.setTypes([]);
    const cases = [
      { title: 'נְדִירָה', path: 'קובץ' }, { title: 'ספר', additionalAuthors: 'נדירה' },
      { title: 'ספר', note: 'נדירה מאוד' }, { title: 'ספר', source: 'library', repository: 'אוסף' },
      { title: 'ספר', source: 'manual', repository: 'אוסף' }, { title: 'דפוס', author: 'מלך' },
      { title: 'דפוס', source: 'manual', repository: 'אוסף', attachedDatabase: { slug: 'userbooks' } },
      { title: 'דפוס', source: 'external', external: { provider: 'hebrewbooks' } },
      { title: 'דפוס', path: 'נדירה' }, { title: 'דפוס', source: 'o', repository: 'אוסף' },
      { title: 'ספר', serialNumber: 0 }, { title: 'ספר', extraTitles: 'Others' }
    ];
    const docs = cases.map(book => c.bookSearchHaystack(book));
    const books = c.setBooks(Array.from({ length: 20040 }, (_, i) => ({ ...cases[i % cases.length], id: i })));
    c.setBase(books, books);
    for (const q of ['לא:נדירה', 'לא:מלכ', 'לא:אוצריא', 'לא:0', 'לא:hebrewbooks', 'נדירה', 'לא:נדירה מאוד']) {
      const clause = c.parseAdvancedQuery(q).clauses[0];
      const expected = books.filter((_, i) => docs[i % docs.length].includes(clause.value) !== (clause.kind === 'not'));
      const actual = await c.prepareExactSearchResults(books, q, c.setQuery(q), { useIndexes: false });
      assert.deepEqual(Array.from(actual, row => row.id).sort((a,b) => a-b), Array.from(expected, row => row.id));
    }
  } finally { c.catalogHeavyScheduler.dispose(); }
});

test('neighbouring source rows share only path strings and repository detection, never links or IDs', () => {
  const c = loadSearchRuntime({ extraExports: 'normalizeHostBook,' });
  const names = new Map(), shelf = {};
  const cases = [
    { id: 1, repository: 'אוסף', path: 'א / ב' },
    { id: 2, repository: 'אוסף', path: 'א / ב', openLink: 'https://hebrewbooks.org/2' },
    { id: 3, repository: 'אוסף', path: 'א / ב', external: { provider: 'hebrewbooks', id: '3' } },
    { id: 4, repository: 'אוסף', path: 'א/ג' },
    { id: 5, repository: 'Hebrew Books', path: 'א/ג' },
    { id: 6, repository: 'Hebrew Books', path: ['א', 'ד'] }
  ];
  for (const book of cases) {
    const actual = c.normalizeHostBook(book, [], '', undefined, names, shelf);
    assert.deepEqual(actual, c.normalizeHostBook(book));
    assert.equal(actual.openLink, [1,4].includes(book.id) ? '' :
      'https://beta.hebrewbooks.org/reader/reader.aspx?sfid=' + book.id);
  }
  cases[5].path[1] = 'ה';
  assert.equal(c.normalizeHostBook(cases[5], [], '', undefined, names, shelf).path, 'א / ה');
  assert.equal(names.size, 2);
});

test('repository memoization isolates manual, library, attached, personal and external names', () => {
  const c = loadSearchRuntime({ extraExports: 'repositoryLabel, physicalRepositoryLabel, repositoryKey,' });
  const cases = [
    { source: 'manual' }, { source: 'library' }, { source: 'o' }, { source: 'user' },
    { source: 'manual', bookUid: 'db:userbooks:12' },
    { source: 'library', attachedDatabase: { slug: 'unofficialbooks' } },
    { source: 'attached', database: { name: 'ספריית בדיקה' } },
    { source: 'external', external: { provider: 'otzar' } },
    { source: 'external', external: { provider: 'responsa' } }
  ];
  for (const repository of ['', 'ספרייה', 'userbooks', 'מ'.repeat(260)]) {
    for (const item of cases.concat(cases.slice().reverse())) {
      const book = { repository, ...item };
      const expected = c.repositoryLabel(book);
      assert.equal(c.physicalRepositoryLabel(book), expected);
      assert.equal(c.repositoryKey(book), expected.trim() || 'ללא מאגר');
    }
  }
});

test('a partial group retains group metadata and exposes the first included edition', () => {
  const c = loadSearchRuntime({ extraExports: 'filteredEditionRow,' });
  const first = { id: 1, title: 'ספר א', repository: 'א', note: 'א' };
  const second = { id: 2, title: 'ספר ב', repository: 'ב', note: 'ב' };
  const selected = [second], labels = ['ב'];
  for (const metadata of [{}, { _groupDisplayTitle: 'מדף', _editionKind: 'personal-folder', extra: 'test' }]) {
    const row = { ...first, ...metadata, _editionGroup: [first, second], _repositoryLabels: ['א', 'ב'] };
    const actual = c.filteredEditionRow(row, selected, labels);
    assert.deepEqual({ ...actual }, { ...row, ...second, _editionGroup: selected, _repositoryLabels: labels });
    assert.equal(row.id, 1);
    assert.equal(row._editionGroup.length, 2);
  }
});
