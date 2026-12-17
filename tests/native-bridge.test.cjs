'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSearchRuntime } = require('./helpers/search-runtime.cjs');

function runtime(call, version = '0.9.98.3') {
  const c = loadSearchRuntime({ extraExports: `
    fetchLibraryBooks, extractBooks, enrichCategoryPaths, loadManualBooks, nativeBridgeStats,
    install(sdk, version) { sdkCall = sdk; hostVersion = version; },
    dispose() { catalogRestoreDisposed = true; }
  ` });
  // These fixtures model older SDKs, including vendors with a newer version string.
  c.install((method, args) => method === 'library.getBooksPage'
    ? { success: false, error: { code: 'error.unknown_method' } }
    : call(method, args), version);
  return c;
}
function category(title, books, categories = [], parent = '') {
  return { title, path: parent + '/' + title, books, categories };
}
function byType(node, types, includeBooks, top = false) {
  const categories = node.categories.map(child => byType(child, types, includeBooks)).filter(Boolean);
  const books = types ? node.books.filter(b => types.includes(b.type)) : node.books;
  if (types && !top && !(categories.length || books.length)) return null;
  return { path: node.path, title: node.title, categories, ...(includeBooks ? { books } : {}) };
}
function mockTree(root, stats = {}) {
  Object.assign(stats, { peak: 0, active: 0, largest: 0, calls: 0 });
  return async (method, { path, includeBooks, types }) => {
    assert.equal(method, 'library.getTree');
    const node = path === '/' ? root : root.categories.find(x => x.path === path);
    assert.ok(node);
    stats.peak = Math.max(stats.peak, ++stats.active);
    stats.calls++;
    try {
      const result = byType(node, types, includeBooks, true);
      const size = n => (n.books?.length || 0) + n.categories.reduce((k, sub) => k + size(sub), 0);
      stats.largest = Math.max(stats.largest, size(result));
      await new Promise(resolve => setImmediate(resolve));
      return { success: true, data: result };
    } finally { stats.active--; }
  };
}
const book = (i, type = 'text') => ({ id: i, title: 'ספר ' + i, type, bookUid: 'id-' + i, source: 'user' });

test('27,700 books, 19,296 personal, loose files and deeply nested folders, one tree in flight', async () => {
  let id = 0;
  const make = (n, mixed) => Array.from({ length: n }, () => book(++id, mixed ? ['pdf','doc','docx','text'][id % 4] : 'text'));
  const personal = 'ספרים אישיים', path = '/' + personal;
  const root = category('', [], [
    category(personal, make(296,true), [category('ראשית',make(7000,true), [category('משנה',make(12000,true), [], path + '/ראשית')],path)]),
    ...Array.from({length: 6}, (_, i) => category('נושא' + i, make(i === 5 ? 1404 : 1400,false)))
  ]);
  const stats = {}, c = runtime(mockTree(root, stats));
  const expected = await c.extractBooks(root);
  const rows = await c.fetchLibraryBooks();
  assert.equal(rows.length, 27700);
  assert.equal(new Set(rows.map(b => b.bookUid)).size, rows.length);
  assert.equal(stats.peak, 1);
  assert.equal(stats.largest, 4824);
  assert.equal(c.nativeBridgeStats.largestTreeBooks, stats.largest);
  assert.equal(c.nativeBridgeStats.treeBooks, rows.length);
  const byId = (a, b) => a.id - b.id;
  assert.deepEqual(rows.sort(byId), expected.sort(byId));
});
test('all SDK identity formats are preserved, including documents, attached books and root-only trees', async () => {
  const types = 'pdf text docx doc epub docm dotx dotm dot wbk xml rtf odt html htm xhtml external'.split(' ');
  const raw = types.map((type,i) => book(i+1,type));
  for (const root of [category('', raw),category('', [], [category('ספרים אישיים',[],[
    category('מאגר בדיקה',raw.map(b => ({ ...b, source: 'd:test' })), [], '/ספרים אישיים')
  ])])]) {
    const c=runtime(mockTree(root));
    const rows = await c.fetchLibraryBooks(), original = await c.extractBooks(root);
    assert.equal(rows.length, types.length);
    const byId = (a,b) => a.id - b.id;
    assert.deepEqual(rows.sort(byId),original.sort(byId));
  }
});
test('a host with unknown book formats is never type-filtered', async () => {
  const root = category('', [], [category('ספרים אישיים', [book(7,'future')])]);
  for (const version of ['', '0.9.98', '0.9.99.4']) {
    const stats = {}, c = runtime(mockTree(root, stats),version);
    assert.equal((await c.fetchLibraryBooks())[0].type,'future');
    assert.equal(stats.calls,2);
  }
});
test('a missing branch or a failed type rejects the whole read and never retries with a larger tree', async () => {
  for (const failure of [null,{success:false,error:{message:'interrupted'}},{}, {books:[],categories:[{path:'/a/b'}]}]) {
    let calls = 0;
    const c = runtime(async (method, args) => {
      calls++;
      if (!args.includeBooks) return {categories:[{path:'/ספרים אישיים'}]};
      if (calls === 2) return {books:[book(1,'pdf')],categories:[]};
      return failure;
    });
    await assert.rejects(c.fetchLibraryBooks());
    assert.equal(calls,3);
    assert.equal(c.nativeBridgeStats.active,0);
  }
});
test('only a rejected rate-limited read retries and closing the plugin stops the next request', async () => {
  let calls = 0;
  const c = runtime(async () => {
    if (++calls === 1) return {success:false,error:{code:'error.rate_limited'}};
    if (calls === 2) return {categories:[{path:'/a'},{path:'/b'}]};
    c.dispose();
    return {books:[book(1)]};
  });
  await assert.rejects(c.fetchLibraryBooks(), {name:'AbortError'});
  assert.equal(c.nativeBridgeStats.rateLimitWaits,1);
  assert.equal(calls,3);
});
test('path requests are bounded, keep nulls aligned, and continue past 20,000 records', async () => {
  const rows = Array.from({ length: 21000 }, (_, i) => ({ ...book(i), catalogSource:'otzaria' }));
  const sizes = [], c = runtime(async (method, {ids}) => {
    assert.equal(method,'library.resolveCategoryPaths');
    sizes.push(ids.length);
    return ids.map(id => id%17 ? '/group/' + id : null);
  });
  const changed = await c.enrichCategoryPaths(rows);
  assert.equal(sizes.length, Math.ceil(rows.length / 512));
  assert.equal(Math.max(...sizes),512);
  assert.equal(changed.length,rows.filter(b=>b.id%17).length);
  for (const row of rows) assert.equal(row.path, row.id%17 ? 'group / ' + row.id : undefined);
});
test('large legacy imports and individual huge notes are never echoed back to storage on startup', async () => {
  for (const rows of [Array.from({ length:3000 }, (_, i) => book(i)), [{ ...book(1), note:'א'.repeat(150000) }]]) {
    const calls = [], c = runtime(async (method, args) => { calls.push([method,args.key]); return rows; });
    await c.loadManualBooks();
    assert.equal(c.state.manualBooks.length,rows.length);
    assert.deepEqual(calls,[['storage.get','manual_books_v1']]);
    assert.equal(c.nativeBridgeStats.deferredMigration,true);
  }
});

test('an unfiltered response without a book list cannot be committed as an empty source', async () => {
  const c = runtime(async (_, args) => args.includeBooks ? {categories:[]} : {categories:[{path:'/a'}]});
  await assert.rejects(c.fetchLibraryBooks(), /ענף ספרייה/);
});
test('the Windows build number and the canonical release both use filtered reads', async () => {
  for (const version of ['0.9.98+99803', '0.9.98.3']) {
    const root = category('', [], [category('ספרים אישיים', [book(1,'pdf'), book(2,'docx')])]);
    const stats = {}, c = runtime(mockTree(root, stats), version);
    assert.equal((await c.fetchLibraryBooks()).length,2);
    assert.equal(stats.largest,1);
    assert.equal(stats.peak,1);
  }
});
