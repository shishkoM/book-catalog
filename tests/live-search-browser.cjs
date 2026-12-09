'use strict';
const assert = require('node:assert/strict');
const { createServer, launch, openCatalogue, summary } = require('./helpers/browser-runtime.cjs');

async function waitForResult(page, query) {
  await page.waitForFunction(text => {
    const frame = __catalogTest.searchFrame();
    return frame.query === text && !frame.pending && (frame.mounted || frame.empty);
  }, query, { timeout: 90000 });
}

async function measureEdits(queries) {
  const test = __catalogTest;
  test.state.refreshSettings.searchImmediate = true;
  const input = text => {
    test.el.query.value = text;
    test.el.query.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
  // Measure geometry at paint opportunities as well as at the end of each edit.
  function searchControlPositions() {
    return ['query', 'catalogHeaderAnchor', 'typeFilterButton'].flatMap(id => {
      const rect = document.getElementById(id).getBoundingClientRect();
      return [rect.x, rect.y, rect.width, rect.height];
    });
  }
  const results = [];
  for (const query of queries) {
    const before = test.mountedBooks(), geometry = searchControlPositions();
    let blankFrames = 0, movedPixels = 0;
    let sharedRows = 0, reusedRows = 0;
    const start = performance.now();
    input(query);
    for (;;) {
      await frame();
      const state = test.searchFrame();
      const positions = searchControlPositions();
      for (let i = 0; i < positions.length; i++) movedPixels = Math.max(movedPixels, Math.abs(positions[i] - geometry[i]));
      if (!state.mounted && !state.empty) blankFrames++;
      if (state.query === query && !state.pending && (state.mounted || state.empty)) break;
      if (performance.now() - start > 90000) throw new Error('No result for ' + query);
    }
    const ms = performance.now() - start;
    if (!test.displayedTitlesMatch()) throw new Error('Stale displayed title for ' + query);
    for (const [book, row] of test.mountedBooks()) {
      if (!before.has(book)) continue;
      sharedRows++;
      if (before.get(book) === row) reusedRows++;
    }
    results.push({ query, ms, blankFrames, movedPixels, sharedRows, reusedRows, rows: test.snapshot().rows, digest: await test.resultDigest() });
  }
  return results;
}

async function measure(browser, count, ref, queries) {
  const server = await createServer({ count, grouped: true, ref });
  let session;
  try {
    session = await openCatalogue(browser, server);
    const page = session.page;
    await page.evaluate(() => __catalogTest.idle());
    const samples = await page.evaluate(measureEdits, queries);
    // Force an old search to resume after a newer result is already visible.
    await page.evaluate(() => __catalogTest.query('הלכה'));
    const countBefore = await page.locator('#searchResultCount').innerText();
    await page.evaluate(() => __catalogTest.delayNextSearch('משנה'));
    const input = page.locator('#query');
    await input.fill('משנה');
    await page.waitForFunction(() => typeof __releaseDelayedSearch === 'function');
    const pending = await page.evaluate(() => ({
      rows: __catalogTest.searchFrame().mounted, disabled: __catalogTest.el.bookList.inert
    }));
    if (!ref) {
      assert.equal(await page.locator('#searchResultCount').innerText(), countBefore);
      assert.equal(await page.locator('#exportSearchExcel').evaluate(button => button.inert), true);
      assert.equal(await page.locator('#catalogLoadingStatus').isVisible(), false);
      await page.locator('.search-progress').waitFor({ state: 'visible' });
    }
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
      for (const sample of samples) {
        assert.ok(sample.movedPixels <= 1, 'Search controls moved: ' + JSON.stringify(sample));
        assert.equal(sample.reusedRows, sample.sharedRows, 'Remounted surviving rows: ' + sample.query);
      }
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
      assert.equal(await page.locator('#notice').isVisible(), false, 'The submitted query must not shift the table with a temporary notice');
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
      for (const width of [320, 1024]) {
        await page.setViewportSize({ width, height: 720 });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        const narrow = await page.evaluate(measureEdits, ['הלכה', 'זזזזזז', '']);
        assert.ok(narrow.every(edit => edit.movedPixels <= 1 && edit.blankFrames === 0), JSON.stringify({ width, narrow }));
      }
      // Narrow a personal-book list so surviving rows move to different logical indices.
      await page.evaluate(() => __catalogTest.query('ספר אישי לבדיקה'));
      const moved = await page.evaluate(async () => {
        const previous = __catalogTest.mountedBooks();
        const indices = new Map([...previous].map(([book, row]) => [book, row.dataset.renderedIndex]));
        await __catalogTest.query('ספר אישי לבדיקה 1');
        const rows = [...__catalogTest.mountedBooks()];
        const shifted = rows.find(([book, row]) => previous.has(book) && indices.get(book) !== row.dataset.renderedIndex);
        if (!shifted) return null;
        const [book, row] = shifted;
        row.querySelector('.row-selector').click();
        return { sameNode: row === previous.get(book), selected: __catalogTest.state.selectedManualIds.has(book.uid) };
      });
      assert.deepEqual(moved, { sameNode: true, selected: true });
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

async function verifyActionablePrefix(browser) {
  const server = await createServer({ count: 24000, grouped: false });
  let session;
  try {
    session = await openCatalogue(browser, server);
    const { page } = session, input = page.locator('#query');
    const query = 'מאגר:בדיקה';
    await page.evaluate(async query => {
      await __catalogTest.idle();
      __catalogTest.state.refreshSettings.searchImmediate = true;
      __catalogTest.delayNextSearch(query);
    }, query);
    await input.fill(query);
    await page.waitForFunction(() => typeof __releaseDelayedSearch === 'function' && !__catalogTest.el.bookList.inert &&
      __catalogTest.el.searchResultCount.textContent === 'סופר…', null, { timeout: 15000 });
    const prefix = await page.evaluate(() => {
      const entries = [...__catalogTest.mountedBooks()];
      globalThis.__prefixRows = entries;
      const call = window.Otzaria.call;
      window.Otzaria.call = function(method, args) {
        if (method === 'library.getBookDetails') return Promise.resolve({ authors: [] });
        return call.call(this, method, args);
      };
      return { count: entries.length, title: entries[1][0].title, exact: __catalogTest.displayedTitlesMatch(),
        exportDisabled: __catalogTest.el.exportSearchExcel.disabled,
        selectAllDisabled: document.querySelector('.select-visible-books').disabled };
    });
    assert.ok(prefix.count > 2);
    assert.ok(prefix.exact && prefix.exportDisabled && prefix.selectAllDisabled);
    const row = page.locator('#bookList [data-rendered-index="1"]');
    // A real pointer action while the remainder of the search is paused.
    await row.getByRole('button', { name: 'פרטים נוספים ותצוגה מקדימה' }).click();
    assert.ok((await page.locator('#detailsTitle').innerText()).includes(prefix.title));
    await page.locator('#detailsBody .details-actions button').waitFor({ state: 'visible' });
    await page.locator('#closeDetailsDialog').click();
    assert.ok(await sameMountedPrefix(page), 'the clicked rows still refer to the same books');
    await page.evaluate(() => __releaseDelayedSearch());
    await waitForResult(page, query);
    assert.ok(await sameMountedPrefix(page), 'the final result retained every initially mounted book and DOM node');
    assert.equal(await page.locator('#exportSearchExcel').isDisabled(), false);
    assert.ok(await page.evaluate(() => __catalogTest.snapshot().rows) > prefix.count);
    await page.evaluate(() => __catalogTest.delayNextSearch('סוג:pdf'));
    await input.fill('סוג:pdf');
    await page.waitForFunction(() => __catalogTest.el.searchResultCount.textContent === 'סופר…' && !__catalogTest.el.bookList.inert);
    await input.fill('זזזזזז');
    await waitForResult(page, 'זזזזזז');
    await page.evaluate(() => __releaseDelayedSearch());
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal(await page.evaluate(() => __catalogTest.snapshot().rows), 0);
    // Closing an old text preview must also invalidate its outstanding SDK call.
    await page.evaluate(async () => {
      await __catalogTest.query('סוג:text');
      const call = window.Otzaria.call;
      window.Otzaria.call = function(method, args) {
        if (method === 'library.getBookContent') return new Promise(resolve => { globalThis.__finishPreview = resolve; });
        return call.call(this, method, args);
      };
    });
    const infoButtons = page.locator('#bookList').getByRole('button', { name: 'פרטים נוספים ותצוגה מקדימה' });
    await infoButtons.first().click();
    await page.waitForFunction(() => typeof __finishPreview === 'function');
    await page.locator('#detailsBody .details-actions button').waitFor({ state: 'visible' });
    await page.evaluate(() => { globalThis.__finishPreviousPreview = __finishPreview; delete globalThis.__finishPreview; });
    await page.keyboard.press('Escape');
    await infoButtons.nth(1).click();
    await page.waitForFunction(() => typeof __finishPreview === 'function');
    await page.evaluate(() => { __finishPreviousPreview('תוכן קודם'); __finishPreview('תוכן עדכני'); });
    await page.locator('#detailsBody .details-preview-text').waitFor({ state: 'visible' });
    assert.equal(await page.locator('#detailsBody .details-preview-text').allTextContents().then(items => items.join('')), 'תוכן עדכני');
    await page.locator('#closeDetailsDialog').click();
    await page.evaluate(() => __catalogTest.failSearch('חיפוש בדיקת תקלה'));
    await input.fill('חיפוש בדיקת תקלה');
    await page.waitForFunction(() => __catalogTest.el.notice.textContent.includes('החיפוש נכשל'));
    assert.equal(await page.locator('#bookList [data-rendered-index]').count(), 0);
    assert.equal(await page.locator('#exportSearchExcel').isDisabled(), true);
    assert.deepEqual(session.errors, []);
    assert.deepEqual(server.failures, []);
  } finally {
    await session?.context.close();
    await server.close();
  }
}

async function sameMountedPrefix(page) {
  return page.evaluate(() => {
    const rows = [...__catalogTest.mountedBooks()];
    return __prefixRows.every(([book, node], i) => rows[i]?.[0] === book && rows[i]?.[1] === node);
  });
}

async function main() {
  const count = Number(process.argv[2] || 30000);
  const baselineRef = process.argv[3];
  const queries = ['מ', 'מש', 'משה', 'מש', 'מ', 'מא', 'מאג', 'מאגר', 'מאגר:', 'מאגר:בדיקה', 'נ', 'נו', 'נושא:הלכה', 'מאגר:בדיקה א,ד', 'מאגר:בדיקה א,דו', 'הל', 'הלכה', 'זזזזזז', 'הלכה', ''];
  const browser = await launch();
  try {
    await verifyActionablePrefix(browser);
    const before = baselineRef ? await measure(browser, count, baselineRef, queries) : null;
    if (before) console.log(JSON.stringify({ version: baselineRef, count, ...before }));
    const after = await measure(browser, count, null, queries);
    if (before) {
      const ids = run => run.samples.map(({ query, rows, digest }) => ({ query, rows, digest }));
      assert.deepEqual(ids(after), ids(before), 'count, identity and order of every result');
    }
    console.log(JSON.stringify({ version: 'working-tree', count, ...after }));
  } finally { await browser.close(); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
