'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { instrument, mockSdkScript, summary, createServer, ROOT } = require('./helpers/browser-runtime.cjs');

test('browser instrumentation compiles both the production source and pinned baseline', () => {
  for (const source of [fs.readFileSync(`${ROOT}/script.js`, 'utf8'), execFileSync('git', ['show', '61873ffe95c67f5c26d1fabeca21cd77119accf0:script.js'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })]) {
    assert.doesNotThrow(() => new vm.Script(instrument(source)));
    assert.match(instrument(source), /__catalogTest/);
  }
  assert.doesNotThrow(() => new vm.Script(mockSdkScript()));
});

test('browser benchmark statistics retain raw observations and require30 for P95', () => {
  assert.equal(summary([1, 3]).median, 2);
  assert.equal(summary([1, 3]).p95, null);
  const samples = Array.from({ length: 30 }, (_, i) => i + 1);
  assert.equal(summary(samples).p95, 29);
  assert.deepEqual(summary(samples).samples, samples);
});

test('local browser fixture server serves shipped assets and instrumented SDK startup', async () => {
  const server = await createServer({ count: 100, seed: 259 });
  try {
    const html = await (await fetch(server.url)).text();
    assert.ok(html.indexOf('mock-sdk.js') < html.indexOf('src="script.js"'));
    const script = await (await fetch(`${server.url}script.js`)).text();
    assert.match(script, /__catalogTest/);
    assert.equal((await fetch(`${server.url}style.css`)).headers.get('content-type'), 'text/css; charset=utf-8');
    assert.match(await (await fetch(`${server.url}fixture.js`)).text(), /fixture:259:000100/);
    assert.deepEqual(server.failures, []);
  } finally { await server.close(); }
});


test('browser warm readiness spans host-only write and queue admission, and accepts an empty committed catalogue', async () => {
  const body = instrument('(() => {})();').match(/async idle\(\) \{([\s\S]*?)\n      \},\n      storage:/)[1];
  for (const hasWriter of [false, true]) {
    let predicate, ready, timeoutMessage, writerWaits = 0;
    const books = [];
    const context = vm.createContext({
      state: { loading: false, hostBooks: books }, searchInProgress: false,
      catalogQueueRunning: false, catalogRefreshInProgress: false,
      hostBooksCacheIsComplete: false, completeCatalogSourceBooks: null,
      testPaint(check, onTimeout) { predicate = check; timeoutMessage = onTimeout; return new Promise(resolve => { ready = resolve; }); },
      setTimeout(callback) { callback(); }
    });
    if (hasWriter) { context.catalogCacheWriter = () => {}; context.catalogCacheWriter.idle = async () => { writerWaits++; }; }
    vm.runInContext(`globalThis.waitForIdle = async () => {${body}}`, context);
    const waiting = context.waitForIdle();
    assert.equal(predicate(), false, 'host rows can paint before the complete queue starts');
    assert.equal(writerWaits, 0, 'a host-only writer cannot prove complete publication');
    context.catalogQueueRunning = true;
    assert.equal(predicate(), false, 'the admitted complete write is still pending');
    context.hostBooksCacheIsComplete = true; context.completeCatalogSourceBooks = books;
    assert.equal(predicate(), false, 'a published cache must also finish its queue');
    context.catalogQueueRunning = false; context.catalogRefreshInProgress = true;
    assert.equal(predicate(), false);
    context.catalogRefreshInProgress = false;
    assert.equal(predicate(), true); ready(); await waiting;
    assert.equal(writerWaits, hasWriter ? 1 : 0);
    context.hostBooksCacheIsComplete = false;
    const failed = context.waitForIdle();
    assert.equal(predicate(), false);
    assert.match(timeoutMessage(), /"cacheComplete":false/);
    // If the marker changes between the ready frame and writer completion,
    // the final guard still rejects rather than accepting a false warm sample.
    ready(); await assert.rejects(failed, /committed complete catalogue cache/);
  }
});

test('an unpublished complete cache still fails at the bounded readiness deadline', async () => {
  const expression = instrument('(() => {})();').match(/const testPaint = ([\s\S]*?)\n    const testSnapshot/)[1];
  const frames = []; let now = 0;
  const context = vm.createContext({ performance: { now: () => now }, requestAnimationFrame: callback => frames.push(callback) });
  vm.runInContext(`globalThis.waitForPaint = ${expression}`, context);
  const waiting = context.waitForPaint(() => false, () => 'Warm benchmark requires a committed complete catalogue cache');
  now = 180001; frames.shift()();
  await assert.rejects(waiting, /committed complete catalogue cache/);
  assert.equal(frames.length, 0);
});
