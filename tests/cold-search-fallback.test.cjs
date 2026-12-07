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

test('a cold field query finishes exact matching before warming its column index', async () => {
  const runtime = loadSearchRuntime({
    extraExports: 'ensureIndexedSearchForSearch, getColdSearchTrace() { return coldSearchTrace; },',
    setup: `
      const coldSearchTrace = [];
      runExactSearch = async (_, options) => { coldSearchTrace.push(options.useIndexes ? 'exact-with-ready-indexes' : 'exact'); };
      ensureRequestedFieldIndexes = async () => { coldSearchTrace.push('field'); return []; };
    `,
  });
  runtime.state.refreshSettings.indexesEnabled = true;
  runtime.state.refreshSettings.indexes.search = true;
  runtime.setBooks([{ id: 'one', title: 'הלכות שבת', author: 'רבי משה' }]);
  const generation = runtime.setQuery('מחבר:משה');
  await runtime.ensureIndexedSearchForSearch(generation);
  assert.deepEqual(Array.from(runtime.getColdSearchTrace()), ['exact-with-ready-indexes']);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(Array.from(runtime.getColdSearchTrace()), ['exact-with-ready-indexes', 'field']);
});

test('cold mixed query does not wait for either a field build or an unprepared base view', async () => {
  const runtime = loadSearchRuntime({
    extraExports: 'ensureIndexedSearchForSearch, trace: () => trace,',
    setup: `
      const trace = [];
      runExactSearch = async (_, options) => { trace.push(['exact', options.useIndexes]); };
      ensureRequestedFieldIndexes = async fields => { trace.push(['field', ...fields]); return []; };
      ensureShortQueryBaseView = async () => { throw new Error('must not block on base view'); };
    `,
  });
  runtime.state.refreshSettings.indexesEnabled = true;
  runtime.setBooks([{ id: 'one', title: 'הלכות שבת', author: 'משה' }]);
  const generation = runtime.setQuery('מחבר:משה שבת');
  await runtime.ensureIndexedSearchForSearch(generation);
  assert.deepEqual(JSON.parse(JSON.stringify(runtime.trace())), [['exact', true]]);
  runtime.setQuery('תורה');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(JSON.parse(JSON.stringify(runtime.trace())), [['exact', true]], 'stale input cannot enqueue its indexes');
});
