const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { generateFixture, parseArgs: parseFixtureArgs } = require('../scripts/generate-fixture.cjs');
const { summarizeSamples, parseArgs: parseBenchmarkArgs, rowSummary, sameMatches } = require('../scripts/benchmark.cjs');
const { loadSearchRuntime } = require('./helpers/search-runtime.cjs');

test('synthetic catalogue is deterministic, prefix-stable and has independent records', () => {
  const first = generateFixture({ count: 160, seed: 259 });
  assert.deepEqual(first, generateFixture({ count: 160, seed: 259 }));
  assert.deepEqual(first, generateFixture({ count: 500, seed: 259 }).slice(0, 160));
  assert.notDeepEqual(first, generateFixture({ count: 160, seed: 260 }));
  assert.equal(new Set(first.map(book => book.bookUid)).size, first.length);
  assert.equal(new Set(first.map(book => book.id)).size, first.length);
  assert.equal(new Set(first.slice(0, 128).map(book => `${book.title}\u0000${book.author}`)).size, 1);
  assert.ok(first.some(book => book.note.length > 1000));
  assert.ok(first.some(book => !book.publisher));
  assert.ok(first.some(book => !book.printingYear));
  const second = first[1].title;
  first[0].title = 'changed';
  assert.equal(first[1].title, second);
});

test('fixture CLI writes the same JSON as the runtime API', () => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-fixture-test-'));
  try {
    const output = path.join(temporary, 'books.json');
    execFileSync(process.execPath, [path.join(__dirname, '../scripts/generate-fixture.cjs'), '--count', '12', '--seed', '0', '--output', output]);
    assert.deepEqual(JSON.parse(fs.readFileSync(output, 'utf8')), generateFixture({ count: 12, seed: 0 }));
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});

test('fixture and benchmark reject ambiguous or invalid sizes and sample counts', () => {
  for (const count of [0, -1, 2.5, NaN, Infinity, '1e4']) assert.throws(() => generateFixture({ count }));
  for (const seed of [-1, 0x100000000, NaN]) assert.throws(() => generateFixture({ seed }));
  assert.throws(() => parseFixtureArgs(['--count']));
  assert.throws(() => parseFixtureArgs(['--count', '50k']));
  assert.throws(() => parseFixtureArgs(['--unknown']));
  assert.throws(() => parseBenchmarkArgs(['--build-samples', '5', '--query-samples', '4']));
  assert.equal(parseFixtureArgs(['--count', '50000']).count, 50000);
  assert.equal(parseBenchmarkArgs(['--count', '100000']).count, 100000);
});

test('reported statistics retain observations and do not invent P95 from five builds', () => {
  const samples = [5, 1, 4, 2, 3];
  const small = summarizeSamples(samples);
  assert.equal(small.medianMs, 3);
  assert.equal(small.minMs, 1);
  assert.equal(small.maxMs, 5);
  assert.equal(small.p95Ms, null);
  assert.deepEqual(small.samplesMs, samples);
  assert.equal(summarizeSamples([1, 4, 2, 3]).medianMs, 2.5);
  assert.equal(summarizeSamples(Array.from({ length: 30 }, (_, i) => i + 1)).p95Ms, 29);
});

test('fixture records exercise exact and indexed catalogue APIs without false control matches', async () => {
  const c = loadSearchRuntime();
  c.state.refreshSettings.showEditions = false;
  const books = c.setBooks(generateFixture({ count: 200, seed: 7 }));
  const queries = ['zzzz_catalog_absent_92831', 'א', 'הלכה', 'מחבר:יעקב', 'חסר:הוצאה', 'שנה:1900-1999'];
  const expected = queries.map(query => rowSummary(books.filter(book => c.matchesAdvancedQuery(book, c.parseAdvancedQuery(query)))));
  assert.equal(expected[0].books, 0);
  assert.ok(expected[3].books >= 128);
  c.state.refreshSettings.indexesEnabled = false;
  for (let i = 0; i < queries.length; i += 1) assert.ok(sameMatches(rowSummary(c.filteredBooks(books, queries[i])), expected[i]), queries[i]);
  c.state.refreshSettings.indexesEnabled = true;
  await c.build(books);
  for (let i = 0; i < queries.length; i += 1) assert.ok(sameMatches(rowSummary(c.filteredBooks(books, queries[i])), expected[i]), queries[i]);
});
