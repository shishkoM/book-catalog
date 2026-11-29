'use strict';
const assert = require('node:assert/strict');
const { openCatalogue } = require('./browser-runtime.cjs');

// Two actual tabs share IndexedDB, Web Locks and the production source refresh
// wrapper. Only the slow source payload is controlled by a test promise.
async function verifyBrowserStorage(browser, server) {
  const session = await openCatalogue(browser, server), checks = [];
  let second;
  try {
    const { page, context } = session;
    await page.evaluate(() => __catalogTest.idle());
    assert.equal(await page.evaluate(() => __catalogTest.storage.persist()), true);
    const initial = await page.evaluate(() => __catalogTest.storage.inspect());
    assert.ok(initial.chunkKeys.length >= 2, 'Fixture must span provider chunks');
    const updated = await page.evaluate(() => __catalogTest.storage.metadata('browser-dirty-metadata'));
    assert.equal(updated.saved, true); assert.equal(updated.timestamp, 'browser-dirty-metadata');
    assert.equal(updated.chunkKeys.filter((key, i) => key !== initial.chunkKeys[i]).length, 1);
    assert.deepEqual(updated.snapshot, initial.snapshot);
    checks.push('real IndexedDB metadata checkpoint replaces exactly one immutable chunk');

    const failed = await page.evaluate(() => __catalogTest.storage.metadata('browser-quota-retry', true));
    assert.equal(failed.saved, false); assert.equal(failed.timestamp, updated.timestamp);
    assert.deepEqual(failed.descriptor, updated.descriptor); assert.equal(failed.savedAt, updated.savedAt);
    const retry = await page.evaluate(() => __catalogTest.storage.persist());
    assert.equal(retry, true);
    assert.equal((await page.evaluate(() => __catalogTest.storage.inspect())).timestamp, 'browser-quota-retry');
    checks.push('injected final IndexedDB publication failure keeps last-good chunks and permits retry');

    second = await context.newPage(); second.setDefaultTimeout(180000);
    const errors = []; second.on('pageerror', error => errors.push(error.stack || error.message));
    await second.goto(server.url); await second.waitForFunction(() => window.__host?.bootPaintMs != null);
    await second.evaluate(() => __catalogTest.idle());
    assert.equal(await second.evaluate(() => __host.calls['library.getTree'] || 0), 0);
    const races = [];
    for (const fallback of [false, true]) {
      if (fallback) await Promise.all([page.evaluate(() => __catalogTest.storage.fallbackLease()), second.evaluate(() => __catalogTest.storage.fallbackLease())]);
      else assert.equal(await page.evaluate(() => typeof navigator.locks?.request), 'function');
      const label = fallback ? 'lease-shared-refresh' : 'web-lock-shared-refresh';
      const callsBefore = await page.evaluate(() => __host.sourceRefreshCalls || 0);
      const firstRun = page.evaluate(label => __catalogTest.storage.refresh(label), label);
      await Promise.race([page.waitForFunction(previous => (__host.sourceRefreshCalls || 0) === previous + 1, callsBefore),
        firstRun.then(() => { throw new Error('The source refresh finished before its controlled payload was requested'); })]);
      const secondRun = second.evaluate(label => __catalogTest.storage.refresh(label), label);
      await Promise.race([second.waitForFunction(() => __catalogTest.storage.pending() > 0),
        secondRun.then(() => { throw new Error('The second refresh did not wait for the first source commit'); })]);
      await page.evaluate(() => __host.releaseSourceRefresh());
      const [firstResult, secondResult] = await Promise.all([firstRun, secondRun]);
      assert.equal(firstResult.loaded, true); assert.equal(secondResult.shared, true);
      assert.equal(await second.evaluate(() => __host.sourceRefreshCalls || 0), 0, 'Queued tab must reuse the committed provider before requesting its SDK payload');
      const [a, b] = await Promise.all([page.evaluate(() => __catalogTest.storage.source()), second.evaluate(() => __catalogTest.storage.source())]);
      assert.equal(a.firstNote, label); assert.equal(b.firstNote, label);
      assert.equal(a.descriptor.revision, b.descriptor.revision); assert.equal(a.count, initial.count);
      races.push({ coordinator: fallback ? 'IndexedDB lease' : 'Web Locks and IndexedDB fence', first: firstResult, second: secondResult, sourceRevision: a.descriptor.revision });
    }
    checks.push('two-tab refresh deduplicates SDK payloads with native Web Locks and with IndexedDB lease fallback');
    assert.deepEqual(session.errors, []); assert.deepEqual(errors, []); assert.deepEqual(session.externalRequests, []);
    return { checks, races, hostBooks: initial.count, providerChunks: initial.chunkKeys.length };
  } finally {
    await second?.close(); await session.context.close();
  }
}
module.exports = { verifyBrowserStorage };
