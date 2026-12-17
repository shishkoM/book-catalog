'use strict';
const assert = require('node:assert/strict');
const { createServer, launch, openCatalogue, summary } = require('./helpers/browser-runtime.cjs');

// Install before any app scripts. Measure the first frame containing actionable
// rows and keep their actual book identities for comparison after hydration.
function watchFirstFrame() {
  function observe() {
    const test = window.__catalogTest;
    if (!test || test.el.bookList?.inert || !test.el.bookList?.firstElementChild) return requestAnimationFrame(observe);
    const entries = [...test.mountedBooks()].slice(0, 8);
    if (!entries.length || !test.displayedTitlesMatch()) return requestAnimationFrame(observe);
    window.__firstBooks = entries;
    window.__firstFrame = { ms: performance.now() - window.__host.bootAt, query: test.snapshot().query,
      partial: !test.fullViewReady(), ids: entries.map(([book]) => (book._editionGroup || [book]).map(b => b.bookUid || b.uid || b.id)) };
  }
  requestAnimationFrame(observe);
}

async function readResult(page, query) {
  await page.waitForFunction(() => window.__firstFrame && __catalogTest.fullViewReady());
  const result = await page.evaluate(async () => {
    const mounted = [...__catalogTest.mountedBooks()].slice(0, __firstBooks.length);
    return { ...__firstFrame, finalQuery: __catalogTest.snapshot().query,
      finalIds: mounted.map(([book]) => (book._editionGroup || [book]).map(b => b.bookUid || b.uid || b.id)),
      retainedRows: mounted.every(([book, row], i) => book === __firstBooks[i][0] && row === __firstBooks[i][1]),
      digest: await __catalogTest.resultDigest() };
  });
  assert.equal(result.query, query);
  assert.equal(result.finalQuery, query);
  assert.deepEqual(result.ids, result.finalIds);
  if (result.partial) assert.ok(result.retainedRows, 'The first actionable rows must survive completion');
  return result;
}

// A Promise returned by a polling predicate may itself be treated as truthy.
// Check the resolved IndexedDB result before reloading for a saved-view trial.
async function waitForRecord(page, key) {
  const deadline = Date.now() + 90000;
  do {
    if (await page.evaluate(name => __catalogTest.startupRecordReady(name), key)) return;
    await page.waitForTimeout(250);
  } while (Date.now() < deadline);
  throw new Error('Timed out waiting for the committed catalogue record ' + key);
}

async function trial(browser, count, grouped, ref) {
  const server = await createServer({ count, grouped, ref });
  let session;
  try {
    session = await openCatalogue(browser, server, watchFirstFrame);
    const { page } = session;
    const cold = await readResult(page, '');
    await page.evaluate(() => __catalogTest.idle());
    await waitForRecord(page, 'unfilteredView');
    await page.evaluate(() => sessionStorage.removeItem('mock-restore'));
    await page.reload();
    const warm = await readResult(page, '');
    assert.equal(warm.digest, cold.digest);
    await page.evaluate(() => __catalogTest.idle());
    const query = 'מאגר:בדיקה';
    const expected = await page.evaluate(async text => {
      await __catalogTest.query(text);
      await __catalogTest.saveRestore();
      return __catalogTest.resultDigest();
    }, query);
    await waitForRecord(page, 'lastExactSearch');
    await page.reload();
    const search = await readResult(page, query);
    assert.equal(search.digest, expected);
    if (!ref) assert.equal(await page.evaluate(() => __catalogTest.restoredSearch()), true, 'saved search was rescanned');
    if (!ref && count === 24000) {
      // Simulate closing before the next result has been committed. A matching
      // catalogue revision alone must never admit rows from an older query.
      const next = 'תורה';
      const nextDigest = await page.evaluate(async text => {
        await __catalogTest.query(text);
        await __catalogTest.saveRestore();
        return __catalogTest.resultDigest();
      }, next);
      await page.reload();
      const reopened = await readResult(page, next);
      assert.equal(reopened.digest, nextDigest);
      assert.notEqual(reopened.digest, expected);
      // Exercise a deliberately slow restore from the top of a settled catalogue.
      // A previous reload may legitimately leave an in-progress host restore
      // state or a nonzero scroll position, both of which preclude this window.
      await page.evaluate(() => __catalogTest.idle());
      await waitForRecord(page, 'unfilteredView');
      await page.evaluate(() => sessionStorage.setItem('hold-startup-window', 'yes'));
      await page.reload();
      await page.waitForFunction(() => window.__firstFrame);
      const frame = await page.evaluate(() => ({ ...__firstFrame, inert: __catalogTest.el.bookList.inert }));
      assert.equal(frame.query, '');
      assert.equal(frame.partial, true);
      assert.equal(frame.inert, false);
      const rows = page.locator('#bookList [data-rendered-index]');
      const title = await page.evaluate(() => __firstBooks[1][0].title);
      await page.evaluate(() => {
        const call = window.Otzaria.call;
        window.Otzaria.call = function(method, args) {
          if (method === 'library.getBookDetails') return Promise.resolve({ authors: [] });
          return call.call(this, method, args);
        };
      });
      await rows.nth(1).getByRole('button', { name: 'פרטים נוספים ותצוגה מקדימה' }).click();
      assert.ok((await page.locator('#detailsTitle').innerText()).includes(title));
      await page.locator('#closeDetailsDialog').click();
      await page.evaluate(() => {
        __catalogTest.state.refreshSettings.searchImmediate = true;
        const input = __catalogTest.el.query;
        input.value = 'זזזזזז'; input.dispatchEvent(new Event('input', { bubbles: true }));
        __releaseStartupWindow();
      });
      await page.waitForFunction(() => __catalogTest.fullViewReady() && __catalogTest.snapshot().query === 'זזזזזז');
      assert.equal(await page.evaluate(() => __catalogTest.snapshot().rows), 0);
    }
    assert.deepEqual(session.errors, []);
    assert.deepEqual(server.failures, []);
    return { cold, warm, search };
  } finally {
    await session?.context.close();
    await server.close();
  }
}

(async () => {
  const count = Number(process.argv[2] || 24000), samples = Number(process.argv[3] || 1);
  const baseline = process.argv[4], grouped = process.argv[5] !== 'flat';
  const refs = baseline ? [baseline, null] : [null], times = new Map(refs.map(ref => [ref, []]));
  const browser = await launch();
  try {
    for (let i = 0; i < samples; i++) for (const ref of i % 2 ? refs.slice().reverse() : refs) {
      const result = await trial(browser, count, grouped, ref);
      times.get(ref).push(result);
    }
    for (const [ref, trials] of times) {
      const metrics = {};
      for (const key of ['cold', 'warm', 'search']) {
        metrics[key] = summary(trials.map(x => x[key].ms)).median;
        for (const x of trials) assert.equal(x[key].digest, times.get(refs[0])[0][key].digest);
      }
      console.log(JSON.stringify({ build: ref || 'current', count, grouped, samples, medianFirstActionableMs: metrics,
        earlyWindows: trials.map(x => [x.warm.partial, x.search.partial]) }));
    }
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
