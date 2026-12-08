'use strict';
const assert = require('node:assert/strict');
const { createServer, launch, openCatalogue, summary } = require('./helpers/browser-runtime.cjs');

async function waitForResult(page, query) {
  await page.waitForFunction(text => {
    const frame = __catalogTest.searchFrame();
    return frame.query === text && !frame.pending && (frame.mounted || frame.empty);
  }, query, { timeout: 90000 });
}

async function measure(browser, count, ref) {
  const server = await createServer({ count, grouped: true, ref });
  let session;
  try {
    session = await openCatalogue(browser, server);
    const page = session.page;
    await page.evaluate(() => __catalogTest.idle());
    const samples = await page.evaluate(async () => {
      const test = __catalogTest;
      test.state.refreshSettings.searchImmediate = true;
      const input = text => {
        test.el.query.value = text;
        test.el.query.dispatchEvent(new Event('input', { bubbles: true }));
      };
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      const results = [];
      for (const query of ['מ', 'מש', 'משה', 'מש', 'מ', 'מא', 'מאג', 'מאגר', 'מאגר:', 'מאגר:בדיקה', 'נ', 'נו', 'נושא:הלכה', 'מאגר:בדיקה א,ד', 'מאגר:בדיקה א,דו', 'הל', 'הלכה', 'זזזזזז', 'הלכה', '']) {
        let blankFrames = 0;
        const start = performance.now();
        input(query);
        for (;;) {
          await frame();
          const state = test.searchFrame();
          if (!state.mounted && !state.empty) blankFrames++;
          if (state.query === query && !state.pending && (state.mounted || state.empty)) break;
          if (performance.now() - start > 90000) throw new Error('No result for ' + query);
        }
        const ms = performance.now() - start;
        if (!test.displayedTitlesMatch()) throw new Error('Stale displayed title for ' + query);
        results.push({ query, ms, blankFrames, rows: test.snapshot().rows, digest: await test.resultDigest() });
      }
      return results;
    });
    // Force an old search to resume after a newer result is already visible.
    await page.evaluate(() => __catalogTest.delayNextSearch('משנה'));
    const input = page.locator('#query');
    await input.fill('משנה');
    await page.waitForFunction(() => typeof __releaseDelayedSearch === 'function');
    const pending = await page.evaluate(() => ({
      rows: __catalogTest.searchFrame().mounted, disabled: __catalogTest.el.bookList.inert
    }));
    await input.fill('מש');
    await input.fill('משה');
    await page.waitForFunction(() => {
      const state = __catalogTest.searchFrame();
      return state.query === 'משה' && !state.pending && (state.mounted || state.empty);
    });
    const expected = samples.find(item => item.query === 'משה');
    assert.equal(await page.evaluate(() => __catalogTest.resultDigest()), expected.digest);
    await page.evaluate(() => __releaseDelayedSearch());
    await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 350)));
    assert.equal(await page.evaluate(() => __catalogTest.resultDigest()), expected.digest);
    assert.equal(await page.evaluate(() => __catalogTest.searchFrame().query), 'משה');
    if (!ref) {
      assert.deepEqual(pending, { rows: true, disabled: true });
      // Change a filter in the same task as an input event, before its timer can fire.
      await page.evaluate(() => {
        const { el } = __catalogTest;
        el.query.value = 'מחבר:יעקב';
        el.query.dispatchEvent(new Event('input', { bubbles: true }));
        el.typeFilterOptions.querySelector('input[value="pdf"]').click();
      });
      await waitForResult(page, 'מחבר:יעקב');
      const filteredDigest = await page.evaluate(() => __catalogTest.resultDigest());
      await page.evaluate(() => __catalogTest.query('מחבר:יעקב'));
      assert.equal(await page.evaluate(() => __catalogTest.resultDigest()), filteredDigest);
      // A draft in Enter-only mode must not cancel a previously submitted search.
      await page.evaluate(() => {
        __catalogTest.state.refreshSettings.searchImmediate = false;
        __catalogTest.delayNextSearch('תורה');
      });
      await input.fill('תורה');
      await input.press('Enter');
      await page.waitForFunction(() => typeof __releaseDelayedSearch === 'function');
      await input.fill('טיוטה');
      await page.evaluate(() => __releaseDelayedSearch());
      await waitForResult(page, 'תורה');
      assert.equal(await input.inputValue(), 'טיוטה');
      const manual = await page.evaluate(() => __catalogTest.resultDigest());
      await page.evaluate(() => __catalogTest.query('תורה'));
      assert.equal(await page.evaluate(() => __catalogTest.resultDigest()), manual);
      await input.press('Escape');
      await waitForResult(page, '');
      assert.equal(samples.reduce((sum, sample) => sum + sample.blankFrames, 0), 0);
    }
    assert.deepEqual(session.errors, []);
    assert.deepEqual(server.failures, []);
    return { samples, blankFrames: samples.reduce((sum, sample) => sum + sample.blankFrames, 0),
      medianMs: summary(samples.map(sample => sample.ms)).median };
  } finally {
    await session?.context.close();
    await server.close();
  }
}

async function main() {
  const count = Number(process.argv[2] || 30000);
  const baselineRef = process.argv[3];
  const browser = await launch();
  try {
    const before = baselineRef ? await measure(browser, count, baselineRef) : null;
    if (before) console.log(JSON.stringify({ version: baselineRef, count, ...before }));
    const after = await measure(browser, count);
    if (before) {
      const ids = run => run.samples.map(({ query, rows, digest }) => ({ query, rows, digest }));
      assert.deepEqual(ids(after), ids(before), 'count, identity and order of every result');
    }
    console.log(JSON.stringify({ version: 'working-tree', count, ...after }));
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
