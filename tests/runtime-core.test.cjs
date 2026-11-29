'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDiagnosticBuffer, createRequestGate, createLatestWriter, sameStoredValue, reuseUnchangedBooks } = require('../catalog-runtime.js');
const tick = () => new Promise(resolve => setImmediate(resolve));

test('diagnostics stay bounded and discard references to mutable caller data', () => {
  const log = createDiagnosticBuffer({ maxEntries: 50, maxBytes: 8000, maxEventBytes: 2000 });
  const details = { count: 1 };
  log.push('first', details); details.count = 999;
  assert.equal(log.rows()[0].count, 1);
  for (let i = 0; i < 10000; i++) log.push('action', { index: i, text: 'אבג'.repeat(20) });
  assert.ok(log.stats().entries <= 50);
  assert.ok(log.stats().estimatedBytes <= 8000);
  assert.ok(log.stats().dropped > 9900);
  assert.equal(log.rows().at(-1).index, 9999);
  log.push('large', { text: 'x'.repeat(50000) });
  assert.equal(log.rows().at(-1).detailsTruncated, true);
  log.clear(); assert.equal(log.stats().entries, 0); assert.equal(log.stats().estimatedBytes, 0);
});

test('SDK deadline keeps the real request slot until settlement and deduplicates calls', async () => {
  const gate = createRequestGate({ name: 'test', limit: 2, timeoutMs: 20 });
  let finishA, finishB, calls = 0;
  const a = gate.run('a', () => { calls++; return new Promise(resolve => { finishA = resolve; }); });
  const duplicate = gate.run('a', () => { throw new Error('must not execute'); });
  assert.equal(a, duplicate);
  const b = gate.run('b', () => { calls++; return new Promise(resolve => { finishB = resolve; }); });
  await assert.rejects(gate.run('c', () => { throw new Error('exceeded concurrency'); }), error => error.requestPending);
  const results = await Promise.allSettled([a, b]);
  assert.ok(results.every(result => result.status === 'rejected' && result.reason.requestPending));
  assert.equal(calls, 2); assert.equal(gate.stats().active, 2);
  await assert.rejects(gate.run('a', () => 123), error => error.requestPending);
  let idle = false; gate.idle().then(() => { idle = true; }); await tick();
  assert.equal(idle, false); assert.equal(gate.stats().timedOutActive, 2);
  finishA('late'); await tick(); assert.equal(idle, false);
  finishB('late'); await tick(); assert.equal(idle, true);
  assert.equal(gate.stats().active, 0);
  assert.equal(await gate.run('c', () => 'recovered'), 'recovered'); await tick();
  assert.equal(gate.stats().active, 0); assert.equal(gate.stats().peak, 2);
});

test('SDK settlement permits an immediate same-key request without reusing the finished result', async () => {
  const gate = createRequestGate({ name: 'test', limit: 1, timeoutMs: 0 });
  let calls = 0;
  assert.equal(await gate.run('a', () => ++calls), 1);
  assert.equal(await gate.run('a', () => ++calls), 2);
  assert.equal(calls, 2);
  assert.equal(gate.stats().active, 0);
});

test('SDK settlement releases capacity before an immediately awaited different request', async () => {
  const gate = createRequestGate({ name: 'test', limit: 1, timeoutMs: 0 });
  assert.equal(await gate.run('a', () => 'first'), 'first');
  assert.equal(await gate.run('b', () => 'second'), 'second');
  assert.equal(gate.stats().active, 0);
});

test('SDK failure releases its slot before an immediately awaited retry', async () => {
  const gate = createRequestGate({ name: 'test', limit: 1, timeoutMs: 50 });
  const failure = new Error('disconnected');
  let caught;
  try { await gate.run('a', () => Promise.reject(failure)); }
  catch (error) { caught = error; }
  assert.equal(caught, failure);
  assert.equal(await gate.run('a', () => 'ok'), 'ok');
  assert.equal(gate.stats().active, 0);
});

test('catalogue writer commits in order and coalesces superseded waiting snapshots', async () => {
  let release, active = 0, peak = 0;
  const committed = [];
  const write = createLatestWriter(async value => {
    active++; peak = Math.max(active, peak);
    if (value === 1) await new Promise(resolve => { release = resolve; });
    committed.push(value); active--; return value;
  });
  const first = write(1), second = write(2), third = write(3);
  release();
  assert.deepEqual(await Promise.all([first, second, third]), [1, 3, 3]);
  assert.deepEqual(committed, [1, 3]); assert.equal(peak, 1);
});

test('failed persistence does not poison the next snapshot writer', async () => {
  const write = createLatestWriter(async value => { if (value === 1) throw new Error('quota'); return value; });
  await assert.rejects(write(1), /quota/);
  assert.equal(await write(2), 2);
});

test('unchanged refresh preserves records but non-display metadata changes are retained', async () => {
  const previous = [{ id: 1, title: 'ספר א', _detailsFetchedAt: 'old', extra: { items: ['א'] } }];
  assert.equal(await reuseUnchangedBooks(previous, structuredClone(previous)), previous);
  const changed = structuredClone(previous); changed[0]._detailsFetchedAt = 'new';
  assert.equal(await reuseUnchangedBooks(previous, changed), changed);
  assert.equal(changed[0]._detailsFetchedAt, 'new');
  assert.equal(previous[0]._detailsFetchedAt, 'old');
  assert.equal(sameStoredValue({ text: 'א', tags: [1, 2] }, { tags: [1, 2], text: 'א' }), true);
  assert.equal(sameStoredValue({ tags: [1, 2] }, { tags: [2, 1] }), false);
});

test('large refresh equality comparison yields cooperatively', async () => {
  const previous = Array.from({ length: 10001 }, (_, id) => ({ id, title: `Book ${id}` }));
  let yields = 0;
  const actual = await reuseUnchangedBooks(previous, structuredClone(previous), async () => { yields++; });
  assert.equal(actual, previous); assert.equal(yields, 10);
});

test('same-identity refresh keeps persisted posting order, including metadata-only changes', async () => {
  const previous = [{ id: 'a', title: 'Alpha' }, { id: 'b', title: 'Beta' }];
  const same = await reuseUnchangedBooks(previous, structuredClone(previous).reverse(), undefined, book => book.id);
  assert.equal(same, previous);
  const changed = await reuseUnchangedBooks(previous, [{ id: 'b', title: 'Beta', _detailsFetchedAt: 'new' }, { id: 'a', title: 'Alpha' }], undefined, book => book.id);
  assert.deepEqual(changed.map(book => book.id), ['a', 'b']);
  assert.equal(changed[0], previous[0]);
  assert.equal(changed[1]._detailsFetchedAt, 'new');
  const replacement = [{ id: 'c', title: 'Gamma' }, { id: 'd', title: 'Delta' }];
  assert.equal(await reuseUnchangedBooks(previous, replacement, undefined, book => book.id), replacement);
});
