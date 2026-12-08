'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createScheduler, createMemoryBudget, estimateBytes } = require('../catalog-work.js');
const tick = () => new Promise(resolve => setTimeout(resolve, 5));

test('scheduler deduplicates a shared build without cancelling it with one consumer', async () => {
  const scheduler = createScheduler(); let runs = 0, finish;
  const first = scheduler.run('build', async () => { runs++; await new Promise(resolve => { finish = resolve; }); return 42; });
  const controller = new AbortController();
  const second = scheduler.run('build', () => { throw new Error('duplicate build'); }, { signal: controller.signal });
  await tick(); controller.abort();
  await assert.rejects(second, { name: 'AbortError' }); finish();
  assert.equal(await first, 42); assert.equal(runs, 1);
  await tick(); assert.equal(scheduler.stats().pendingTimer, false);
  scheduler.dispose();
});

test('queued user work preempts optional work at a checkpoint with bounded retained jobs', async () => {
  const scheduler = createScheduler(); const order = [];
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  const background = scheduler.run('optional', async context => {
    order.push('background:start'); ready(); await tick(); await context.checkpoint(); order.push('background:end');
  }, { optional: true });
  await started;
  const foreground = scheduler.run('search', async () => { order.push('search'); });
  await Promise.all([background, foreground]);
  assert.deepEqual(order, ['background:start', 'search', 'background:end']);
  assert.ok(scheduler.stats().peakRetained <= 2); scheduler.dispose();
});

test('suspend parks optional work without polling; explicit work and resume still finish', async () => {
  const scheduler = createScheduler(); scheduler.suspend();
  let optionalRuns = 0;
  const optional = scheduler.run('idle', async () => optionalRuns++, { optional: true });
  await scheduler.run('export', async () => true);
  await tick(); assert.equal(optionalRuns, 0); assert.equal(scheduler.stats().pendingTimer, false);
  scheduler.suspend(false); await optional; assert.equal(optionalRuns, 1); scheduler.dispose();
});

test('interaction delays optional chunks, and obsolete snapshots never publish', async () => {
  const scheduler = createScheduler({ interactionMs: 25 });
  let current = true, published = false;
  const task = scheduler.run('build', async context => {
    scheduler.interact(); current = false; await context.checkpoint(); published = true;
  }, { optional: true, isCurrent: () => current });
  await assert.rejects(task, { name: 'AbortError' }); assert.equal(published, false); scheduler.dispose();
});

test('explicit nested task tokens do not deadlock and teardown settles parked work', async () => {
  const scheduler = createScheduler();
  assert.equal(await scheduler.run('outer', context => scheduler.run('inner', async () => 7, { task: context })), 7);
  scheduler.suspend();
  const pending = scheduler.run('parked', async () => 1, { optional: true });
  scheduler.dispose(); await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(scheduler.stats().retained, 0);
});

test('shared memory budget evicts across cache categories and protects active owners', () => {
  const memory = createMemoryBudget({ maxBytes: 100, maxEntries: 5 }); const evicted = [];
  const add = (key, bytes, entries = 1) => memory.track(key, { bytes, entries, evict: () => evicted.push(key) });
  add('field:title', 50); add('biography', 30);
  const release = memory.pin('field:title');
  add('related', 40);
  assert.deepEqual(evicted, ['biography']); assert.equal(memory.stats().bytes, 90);
  memory.touch('related'); add('view', 40);
  assert.deepEqual(evicted, ['biography', 'related']);
  release(); add('field:author', 70);
  assert.ok(memory.stats().bytes <= 100); assert.ok(evicted.includes('field:title'));
  memory.clear(); assert.equal(memory.stats().bytes, 0); assert.equal(memory.stats().owners, 0);
});

test('oversized active owners are reported then evicted at release; entry budget is shared', () => {
  const memory = createMemoryBudget({ maxBytes: 64, maxEntries: 4 }); let evictions = 0;
  const release = memory.pin('active');
  memory.track('active', { bytes: 128, evict() { evictions++; } });
  assert.equal(memory.stats().overBudget, true); assert.equal(memory.stats().pinnedBytes, 128);
  release(); assert.equal(memory.stats().bytes, 0); assert.equal(evictions, 1);
  memory.track('one', { bytes: 1, entries: 4, evict() { evictions++; } });
  memory.track('two', { bytes: 1, entries: 1 });
  assert.equal(evictions, 2); assert.equal(memory.stats().entries, 1);
});

test('accounting counts a shared ArrayBuffer once and excludes separately owned book payloads', async () => {
  const buffer = new ArrayBuffer(1024);
  const bytes = await estimateBytes([new Uint32Array(buffer), new Uint8Array(buffer)]);
  assert.ok(bytes >= 1024 && bytes < 1600);
  const catalogue = { id: '1', title: 'book', note: 'x'.repeat(1000000) };
  assert.ok(await estimateBytes([catalogue, catalogue]) < 1000);
});

test('worker waits release CPU ownership and resume by priority without losing retained-buffer bounds', async () => {
  const scheduler = createScheduler(), order = []; let resolveWorker, ready;
  const started = new Promise(resolve => { ready = resolve; });
  const worker = scheduler.run('codec', async task => {
    order.push('start'); ready();
    const result = await task.wait(new Promise(resolve => { resolveWorker = resolve; }));
    order.push('decoded'); return result;
  }, { optional: true });
  await started;
  await scheduler.run('search', async () => { order.push('search'); });
  resolveWorker(42); assert.equal(await worker, 42);
  assert.deepEqual(order, ['start', 'search', 'decoded']);
  assert.ok(scheduler.stats().peakRetained <= 2); scheduler.dispose();
});

test('promotion lets foreground demand finish a paused optional build during suspension', async () => {
  const scheduler = createScheduler(); scheduler.suspend(); let runs = 0;
  const build = scheduler.run('shared', async () => ++runs, { optional: true });
  await tick(); assert.equal(runs, 0);
  assert.equal(scheduler.promote('shared'), true);
  assert.equal(await build, 1); scheduler.dispose();
});

test('disposing while a worker promise never settles releases its waiting job', async () => {
  const scheduler = createScheduler(); let ready;
  const started = new Promise(resolve => { ready = resolve; });
  const pending = scheduler.run('worker', async task => { ready(); return task.wait(new Promise(() => {})); });
  await started; scheduler.dispose(); await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(scheduler.stats().retained, 0);
});

test('obsolete paused work unwinds its finally before the scheduler settles it', async () => {
  const scheduler = createScheduler(); let current = true, cleaned = false, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const task = scheduler.run('obsolete', async context => {
    try { entered(); await context.checkpoint(); } finally { cleaned = true; }
  }, { optional: true, isCurrent: () => current });
  await ready;
  current = false;
  await assert.rejects(task, { name: 'AbortError' });
  assert.equal(cleaned, true);
  assert.equal(scheduler.stats().retained, 0);
  scheduler.dispose();
});

test('invalidated worker never settling is cancelled, unwinds, and makes room for a new query', async () => {
  const scheduler = createScheduler(); let current = true, cleaned = false, entered;
  const ready = new Promise(resolve => { entered = resolve; });
  const worker = scheduler.run('worker', async ctx => {
    try { entered(); await ctx.wait(new Promise(() => {})); }
    finally { cleaned = true; }
  }, { optional: true, isCurrent: () => current });
  await ready; current = false;
  const newQuery = scheduler.run('new-query', async () => 3);
  await assert.rejects(worker, { name: 'AbortError' });
  assert.equal(cleaned, true);
  assert.equal(await newQuery, 3);
  assert.equal(scheduler.stats().retained, 0);
  scheduler.dispose();
});
