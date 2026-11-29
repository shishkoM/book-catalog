'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSearchRuntime } = require('./helpers/search-runtime.cjs');

test('first plain-text search can start exact matching without awaiting a cold index', async () => {
  const runtime = loadSearchRuntime({
    extraExports: 'ensureIndexedSearchForSearch, getColdSearchTrace() { return coldSearchTrace; },',
    setup: `
      const coldSearchTrace = [];
      runExactSearch = async generation => { coldSearchTrace.push(['exact', generation]); };
      ensureSearchIndex = async () => { coldSearchTrace.push(['index']); throw new Error('Cold index should not block'); };
    `,
  });
  runtime.state.refreshSettings.indexesEnabled = true;
  runtime.state.refreshSettings.indexes.search = true;
  runtime.setBooks([{ id: 'one', title: 'הלכות שבת' }, { id: 'two', title: 'תורה' }]);
  const generation = runtime.setQuery('הלכה');
  await runtime.ensureIndexedSearchForSearch(generation);
  assert.deepEqual(JSON.parse(JSON.stringify(runtime.getColdSearchTrace())), [['exact', generation]]);
});

test('a field search does not bypass its column-specific search path', async () => {
  const runtime = loadSearchRuntime({
    extraExports: 'ensureIndexedSearchForSearch, getColdSearchTrace() { return coldSearchTrace; },',
    setup: `
      const coldSearchTrace = [];
      runExactSearch = async () => { coldSearchTrace.push('exact'); };
      ensureRequestedFieldIndexes = async () => { coldSearchTrace.push('field'); return []; };
    `,
  });
  runtime.state.refreshSettings.indexesEnabled = true;
  runtime.state.refreshSettings.indexes.search = true;
  runtime.setBooks([{ id: 'one', title: 'הלכות שבת', author: 'רבי משה' }]);
  const generation = runtime.setQuery('מחבר:משה');
  await runtime.ensureIndexedSearchForSearch(generation);
  assert.ok(runtime.getColdSearchTrace().includes('field'));
});
