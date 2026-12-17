'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSearchRuntime } = require('./helpers/search-runtime.cjs');

function plugin(call) {
  const c = loadSearchRuntime({ extraExports: `
    fetchLibraryBooks, nativeBridgeStats, loadConfiguredExternalBooks,
    install(fn) { sdkCall = fn; hostVersion = '0.9.98+99803'; },
    close() { catalogRestoreDisposed = true; }
  ` });
  c.install(call);
  return c;
}

const pdf = id => ({
  id, bookUid: 'uid:' + id, bookId: 'ספר', title: 'ספר',
  type: 'pdf', source: 'user', categoryPath: '/ספרים אישיים/אוסף'
});
const ok = (books, nextCursor = null) => ({ success: true, data: { books, nextCursor } });
const fail = (code, message = code) => ({ success: false, error: { code, message } });

test('19,296 personal PDFs in one folder arrive in 39 sequential reads with no tree request', async () => {
  let requests = 0, active = 0, offset = 0;
  const c = plugin(async (method, { source, cursor, limit }) => {
    assert.equal(method, 'library.getBooksPage');
    assert.equal(source, undefined);
    assert.equal(cursor, offset ? 'position-' + offset : null);
    assert.equal(limit, 500);
    assert.equal(++active, 1);
    requests++;
    const books = Array.from({ length: Math.min(limit, 19296 - offset) }, (_, i) => pdf(offset + i));
    offset += books.length;
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return ok(books, offset === 19296 ? null : 'position-' + offset);
  });
  const rows = await c.fetchLibraryBooks();
  assert.equal(rows.length, 19296);
  assert.equal(requests, 39);
  assert.equal(c.nativeBridgeStats.largestPageBooks, 500);
  assert.equal(c.nativeBridgeStats.treeRequests, 0);
  assert.ok(rows.every((book, i) => book.bookUid === 'uid:' + i && book.path === 'ספרים אישיים / אוסף'));
});

test('short pages, personal books on official shelves, attached names, throttling and a full final page', async () => {
  const cursors = [];
  let lookups = 0;
  const c = plugin(async (method, args) => {
    if (method === 'library.listAttachedDatabases') {
      lookups++;
      return { success: true, data: [{ slug: 'lib', displayName: 'ספריית הישיבה' }] };
    }
    assert.equal(method, 'library.getBooksPage');
    cursors.push(args.cursor);
    if (cursors.length === 1) return ok([
      { ...pdf(1), categoryPath: '/הלכה', source: 'library', bookUid: 'id:1' },
      { ...pdf(1), categoryPath: '/הלכה' }
    ], 'short');
    if (cursors.length === 2) return fail('error.rate_limited');
    return ok(Array.from({ length: 500 }, (_, i) => ({
      ...pdf(i), bookUid: 'db:lib:' + i, source: 'attached', categoryPath: '/ספרים אישיים/ספריית הישיבה'
    })));
  });
  const books = await c.fetchLibraryBooks();
  assert.deepEqual(cursors, [null, 'short', 'short']);
  assert.equal(books.length, 502);
  assert.equal(books[0].source, 'library');
  assert.equal(books[1].source, 'user');
  assert.equal(books[1].path, 'הלכה');
  assert.equal(books[2].attachedDatabase.displayName, 'ספריית הישיבה');
  assert.equal(lookups, 1);
});

test('a changed library discards all previous rows and restarts at most once', async () => {
  const cursors = [];
  const c = plugin(async (method, args) => {
    assert.equal(method, 'library.getBooksPage');
    cursors.push(args.cursor);
    if (cursors.length === 1) return ok([pdf(1)], 'old');
    if (args.cursor === 'old') return fail('error.invalid_params');
    return ok([pdf(2)]);
  });
  const books = await c.fetchLibraryBooks();
  assert.deepEqual(cursors, [null, 'old', null]);
  assert.deepEqual(Array.from(books, b => b.id), [2]);
  let attempts = 0;
  const changing = plugin(async () => { attempts++; return fail('error.invalid_params'); });
  await assert.rejects(changing.fetchLibraryBooks(), { code: 'error.invalid_params' });
  assert.equal(attempts, 2);
});

test('a malformed page, a cursor cycle or a bridge failure cannot fall back to a full tree', async () => {
  for (const bad of [
    ok([pdf(2)], 'same'), ok([], 'more'), ok([]), ok([{}]), { books: [pdf(2)] },
    ok([pdf(2)], 32), ok(Array.from({ length: 501 }, (_, i) => pdf(i))),
    fail('error.unknown_method'), fail('error.timeout'), fail('error.payload_too_large')
  ]) {
    let calls = 0;
    const c = plugin(async method => {
      assert.equal(method, 'library.getBooksPage');
      if (++calls > 2) throw new Error('unexpected retry');
      return calls === 1 ? ok([pdf(1)], 'same') : bad;
    });
    await assert.rejects(c.fetchLibraryBooks());
    assert.equal(calls, 2);
    assert.equal(c.nativeBridgeStats.active, 0);
  }
  const denied = plugin(async () => fail('error.permission_denied'));
  await assert.rejects(denied.fetchLibraryBooks(), { code: 'error.permission_denied' });
  assert.equal(denied.nativeBridgeStats.treeRequests, 0);
  const closed = plugin(async () => { closed.close(); return ok([pdf(1)]); });
  await assert.rejects(closed.fetchLibraryBooks(), { name: 'AbortError' });
  assert.equal((await plugin(async () => ok([])).fetchLibraryBooks()).length, 0);
});

test('only an unknown first method selects the legacy reader for this session', async () => {
  let probes = 0;
  const c = plugin(async (method, args) => {
    if (method === 'library.getBooksPage') { probes++; return fail('error.unknown_method'); }
    assert.equal(method, 'library.getTree');
    if (!args.includeBooks) return { categories: [{ path: '/הלכה' }] };
    return { books: [pdf(3)], categories: [] };
  });
  for (let i = 0; i < 2; i++) assert.equal((await c.fetchLibraryBooks())[0].id, 3);
  assert.equal(probes, 1);
});

function otzar({ exposed = true, missing = false, failure } = {}) {
  const reads = [];
  const columns = ['book_id', 'title', 'authors', 'places', 'from_year', 'to_year', 'subjects', 'pages'];
  if (exposed) columns.push('volume');
  const c = plugin(async (method, args) => {
    if (method === 'settings.getMany') return { 'key-show-external-books': true, 'key-show-otzar-hachochma': true };
    if (method === 'database.listSources') return { sources: [{ id: 'external_catalog', available: true }] };
    if (method === 'database.describeSource')
      return { schema: { tables: [{ name: 'otzar_hahochma', columns }] } };
    assert.equal(method, 'database.query');
    const select = Array.from(args.select, item => item.as);
    reads.push(select);
    assert.ok(select.length <= 8);
    if (select.length === 1 && select[0] === 'volume') {
      assert.equal(args.limit, 1);
      if (failure) return failure;
      if (missing) return fail('database.query_failed', 'Database query failed: no such column: b.volume');
      return { rows: [{ volume: null }] };
    }
    if (select.length === 1) return { rows: [{ id: 2 }] };
    assert.equal(select.includes('volume'), exposed && !missing);
    return { rows: [
      { id: 1, title: 'אור החיים', ...(select.includes('volume') ? { volume: 'חלק א' } : {}) },
      { id: 2, title: 'בראשית', ...(select.includes('volume') ? { volume: null } : {}) }
    ] };
  });
  return { reads, load: (upgradeOnly = false) => c.loadConfiguredExternalBooks(['otzar'], { upgradeOnly }) };
}

test('Otzar reads all eight fields and upgrades the display title without changing bookId', async () => {
  const db = otzar();
  const rows = await db.load(true);
  assert.deepEqual(db.reads[1], ['id', 'title', 'volume', 'authors', 'places', 'from_year', 'to_year', 'subjects']);
  assert.equal(rows[0].title, 'אור החיים – חלק א');
  assert.equal(rows[0].bookId, 'אור החיים');
  assert.equal(rows[1].title, 'בראשית');
  assert.equal(rows.otzarDisplayRevision, 1);
});

test('older hosts and older databases avoid repeated migrations and never mark missing volumes as loaded', async () => {
  for (const options of [{ exposed: false }, { missing: true }]) {
    const db = otzar(options);
    assert.equal(await db.load(true), null);
    assert.ok(db.reads.length <= 1);
    const rows = await db.load();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].title, 'אור החיים');
    assert.equal(rows.otzarDisplayRevision, undefined);
  }
  const db = otzar({ failure: fail('database.query_failed', 'database is locked') });
  await assert.rejects(db.load(), /database is locked/);
  assert.equal(db.reads.length, 1);
});
