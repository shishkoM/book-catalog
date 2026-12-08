'use strict';
// Browser acceptance on the shipped HTML/CSS/runtime, with only Otzaria mocked.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createServer, launch, openCatalogue, frame } = require('./helpers/browser-runtime.cjs');
const { verifyBrowserStorage } = require('./helpers/store-browser.cjs');
function args() {
  const result = { count: 10000, cycles: 30, output: null };
  for (let i = 2; i < process.argv.length; i += 2) {
    const key = process.argv[i].slice(2), value = process.argv[i + 1];
    if (!['count', 'cycles', 'output'].includes(key) || !value) throw new Error('Use --count N --cycles N --output FILE');
    result[key] = key === 'output' ? value : Number(value);
  }
  if (!Number.isSafeInteger(result.count) || result.count < 1000 || !Number.isSafeInteger(result.cycles) || result.cycles < 1) throw new Error('Invalid test size');
  return result;
}
(async () => {
  const options = args(), server = await createServer(options), browser = await launch();
  let session;
  const report = { format: 'book-catalog-browser-acceptance-v1', environment: 'Chromium with mocked Otzaria SDK; not an Otzaria host test', source: server.metadata, count: options.count, cycles: options.cycles, checks: [] };
  try {
    session = await openCatalogue(browser, server);
    const { page, cdp } = session;
    report.browser = await browser.version(); report.timeDomain = cdp.timeDomain;
    report.coldBootPaintMs = await page.evaluate(() => __host.bootPaintMs);
    await page.evaluate(() => __catalogTest.idle());
    report.initial = await cdp.sample(true);
    await page.addStyleTag({ content: '#catalogScroll { height: 420px; overflow: auto !important; }' });
    await page.evaluate(() => __catalogTest.invalidateLayout()); await frame(page);
    assert.equal(await page.locator('#bookList').evaluate(node => getComputedStyle(node).direction), 'rtl');
    assert.ok((await page.evaluate(() => __catalogTest.snapshot())).mounted < 150);
    report.checks.push('real DOM bounded at startup; RTL');
    const hoverLinks = await page.evaluate(() => [...document.querySelectorAll('#bookList .author-link, #bookList .topic-link')].map(link => ({
      themed: link.hasAttribute('data-hover-tooltip'), native: link.getAttribute('title'), parent: link.parentElement.getAttribute('title')
    })));
    assert.ok(hoverLinks.length > 0, 'fixture should expose author/topic links');
    assert.ok(hoverLinks.every(link => link.themed && link.native === '' && link.parent === null), 'only the themed tooltip may appear');
    report.checks.push('author and topic links suppress native hover titles');

    // Reproduce the exact overlap from the reported narrow-window bug.
    // Force the same fixed header geometry as the layout scheduler during an
    // overlap, then verify the first checkbox actually receives pointer hits.
    for (const width of [1280, 440]) {
      await page.setViewportSize({ width, height: 900 });
      await frame(page);
      await page.locator('#typeFilterButton').click();
      const overlap = await page.evaluate(() => {
        const popup = document.getElementById('typeFilterOptions');
        const header = document.getElementById('catalogHeaderViewport');
        const checkbox = popup.querySelector('input[type="checkbox"]');
        const bounds = checkbox.getBoundingClientRect();
        const previousStyle = header.getAttribute('style');
        const wasPinned = header.classList.contains('pinned');
        try {
          header.classList.add('pinned');
          header.style.top = bounds.top + 'px';
          header.style.left = '0px';
          header.style.width = innerWidth + 'px';
          const x = bounds.left + bounds.width / 2, y = bounds.top + bounds.height / 2;
          const headerBounds = header.getBoundingClientRect();
          return { overlapping: x >= headerBounds.left && x <= headerBounds.right && y >= headerBounds.top && y <= headerBounds.bottom,
            checkboxReceivesHit: document.elementFromPoint(x, y) === checkbox };
        } finally {
          header.classList.toggle('pinned', wasPinned);
          if (previousStyle === null) header.removeAttribute('style');
          else header.setAttribute('style', previousStyle);
        }
      });
      assert.deepEqual(overlap, { overlapping: true, checkboxReceivesHit: true });
      await page.keyboard.press('Escape');
      assert.equal(await page.locator('#typeFilterOptions').isVisible(), false);
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    await frame(page);
    report.checks.push('type filter receives pointer hits above fixed catalog header at desktop and narrow widths');

    // Every actual dialog must fit narrow/short embedded windows. Check
    // visible title controls and horizontal clipping without calling SDK I/O.
    for (const viewport of [{ width: 320, height: 480 }, { width: 640, height: 360 }, { width: 1280, height: 900 }]) {
      await page.setViewportSize(viewport); await frame(page);
      const issues = await page.evaluate(() => {
        const failures = [];
        for (const dialog of document.querySelectorAll('dialog')) {
          dialog.showModal();
          try {
            const rect = dialog.getBoundingClientRect();
            if (rect.left < -1 || rect.top < -1 || rect.right > innerWidth + 1 || rect.bottom > innerHeight + 1) failures.push(dialog.id + ': outside viewport');
            const close = dialog.querySelector('.dialog-title-row button');
            if (close) {
              const b = close.getBoundingClientRect();
              if (b.left < rect.left - 1 || b.right > rect.right + 1 || b.bottom > rect.bottom + 1) failures.push(dialog.id + ': close control clipped');
            }
            const title = document.getElementById(dialog.getAttribute('aria-labelledby'));
            if (!title || !title.textContent.trim()) failures.push(dialog.id + ': missing title');
          } finally { dialog.close(); }
        }
        const controls = ['query', 'typeFilterButton', 'clearFilters'].map(id => document.getElementById(id).getBoundingClientRect());
        if (controls.some(b => b.left < -1 || b.right > innerWidth + 1 || b.width <= 0)) failures.push('filter control clipped');
        return failures;
      });
      assert.deepEqual(issues, [], JSON.stringify(viewport));
    }
    await page.setViewportSize({ width: 1280, height: 900 }); await frame(page);
    report.checks.push('all eight modal shells and filter controls fit narrow, short and desktop viewports');

    // The index-size status can be longer than the dialog width (especially
    // with incomplete column indexes). Its refresh button must remain visible
    // at narrow widths and with long Hebrew status text.
    const indexLayout = await page.evaluate(() => {
      const fixture = document.createElement('div');
      fixture.id = 'refreshIndexList';
      fixture.style.cssText = 'width:260px;max-width:260px;box-sizing:border-box;direction:rtl;position:fixed;top:0;left:0;z-index:99999;background:white';
      const row = document.createElement('label');
      row.className = 'export-option refresh-source-option';
      const checkbox = document.createElement('input'); checkbox.type = 'checkbox';
      const title = document.createElement('span'); title.className = 'refresh-index-label'; title.textContent = 'אינדקס חיפוש עמודות';
      const size = document.createElement('small'); size.className = 'refresh-index-size';
      size.textContent = 'גודל: 15.81 MB (8/12 עמודות; בתים בפועל נמדדו; חסרות עמודות נוספות ארוכות במיוחד)';
      const button = document.createElement('button'); button.className = 'icon-button source-refresh-now'; button.type = 'button'; button.textContent = '↻';
      row.append(checkbox, title, size, button); fixture.append(row); document.body.append(fixture);
      const box = node => node.getBoundingClientRect();
      const parent = box(fixture), control = box(button), status = box(size), titleBox = box(title);
      const result = { buttonInside: control.left >= parent.left - 1 && control.right <= parent.right + 1,
        statusInside: status.left >= parent.left - 1 && status.right <= parent.right + 1,
        wrapsToNextLine: status.top >= titleBox.bottom - 1,
        statusFits: size.scrollWidth <= size.clientWidth + 1,
        buttonWidth: control.width };
      fixture.remove(); return result;
    });
    assert.ok(indexLayout.buttonInside && indexLayout.statusInside && indexLayout.wrapsToNextLine && indexLayout.statusFits && indexLayout.buttonWidth >= 30, JSON.stringify(indexLayout));
    report.checks.push('long field index status wraps; refresh control remains visible at 260px');


    await page.evaluate(() => { const { scroller, listOffset } = __catalogTest.metrics(); scroller.scrollTop = listOffset + 80 * __catalogTest.snapshot().rowHeight; });
    await frame(page);
    const reuse = await page.evaluate(async () => {
      const before = [...__catalogTest.el.bookList.querySelectorAll('[data-rendered-index]')], preserved = before[20]; preserved.focus({ preventScroll: true });
      const { scroller } = __catalogTest.metrics(); scroller.scrollTop += __catalogTest.snapshot().rowHeight;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const after = [...__catalogTest.el.bookList.querySelectorAll('[data-rendered-index]')];
      return { added: after.filter(node => !before.includes(node)).length, connected: preserved.isConnected, focused: document.activeElement === preserved };
    });
    assert.deepEqual(reuse, { added: 1, connected: true, focused: true }); report.reuse = reuse;
    report.checks.push('one-row scroll preserves overlapping nodes and native focus');
    for (const zoom of [.6, 1.6, 1]) {
      await page.evaluate(zoom => __catalogTest.zoom(zoom, false, false), zoom); await frame(page);
      const geometry = await page.evaluate(() => {
        const metrics = __catalogTest.metrics(), snapshot = __catalogTest.snapshot();
        const indexes = [...__catalogTest.el.bookList.querySelectorAll('[data-rendered-index]')].map(row => Number(row.dataset.renderedIndex));
        return { first: Math.floor(metrics.scrollTop / snapshot.rowHeight), start: Math.min(...indexes), end: Math.max(...indexes), count: indexes.length, limit: Math.ceil(metrics.viewportHeight / snapshot.rowHeight) + 28 };
      });
      assert.ok(geometry.start <= geometry.first && geometry.end >= geometry.first, JSON.stringify(geometry)); assert.ok(geometry.count <= geometry.limit);
    }
    report.checks.push('zoom60–160 viewport geometry');

    // Selected records are personal records provided by the mock SDK, not a
    // replacement render pipeline. Actual Search and checkbox events run.
    await page.evaluate(() => __catalogTest.query('ספר אישי לבדיקה'));
    await page.setViewportSize({ width: 1600, height: 900 }); await frame(page);
    const countAlignment = await page.evaluate(() => {
      const input = document.getElementById('query').getBoundingClientRect();
      const count = document.getElementById('searchResultCount').getBoundingClientRect();
      return { visible: count.height > 0, delta: Math.abs((input.top + input.bottom - count.top - count.bottom) / 2) };
    });
    assert.ok(countAlignment.visible && countAlignment.delta <= 2, JSON.stringify(countAlignment));
    await page.setViewportSize({ width: 1280, height: 900 }); await frame(page);
    report.checks.push('search result count aligns to the center of its input row');
    await page.locator('#bookList .row-selector').first().check();
    assert.equal(await page.evaluate(() => __catalogTest.snapshot().selected.length), 1);
    await page.locator('.select-visible-books').check();
    assert.equal(await page.evaluate(() => __catalogTest.snapshot().selected.length), 12);
    await page.locator('#bookList [data-rendered-index]').first().focus(); await page.keyboard.press('Space');
    assert.equal(await page.evaluate(() => __catalogTest.snapshot().selected.length), 11);
    await page.evaluate(() => __catalogTest.clearSelection());
    report.checks.push('real checkbox, select-all and Space selection');

    // Protect unsaved work, and prove failed SDK storage never publishes a new
    // personal record. The UI error is intentional and must remain recoverable.
    const manualBefore = await page.evaluate(() => __catalogTest.state.manualBooks.length);
    await page.locator('#addBook').click(); await page.locator('#manualTitle').fill('טיוטה מוגנת');
    await page.locator('#manualType').fill('pdf');
    assert.equal(await page.locator('#bookForm').evaluate(form => form.checkValidity()), true, 'The storage-failure fixture must pass native form validation');
    await page.evaluate(() => __catalogTest.saveRestore());
    assert.equal(await page.evaluate(() => __host.restored), null);
    assert.equal(await page.evaluate(() => __host.unsaved), true);
    const manualWritesBefore = await page.evaluate(() => __host.calls['storage.set'] || 0);
    await page.evaluate(() => { __host.failStorage = true; });
    await page.locator('#bookForm button[type="submit"]').click();
    await page.waitForFunction(() => document.querySelector('#notice').classList.contains('error') &&
      document.querySelector('#notice').textContent === 'שמירת הספר הידני נכשלה.', null, { timeout: 10000 });
    assert.ok(await page.evaluate(before => (__host.calls['storage.set'] || 0) > before, manualWritesBefore), 'The submit must reach the injected SDK storage failure');
    assert.equal(await page.evaluate(() => __catalogTest.state.manualBooks.length), manualBefore);
    await page.evaluate(() => { __host.failStorage = false; }); await page.locator('#cancelDialog').click();
    report.checks.push('unsaved editor disables eviction; injected quota failure preserves personal records');

    report.cycleSamples = []; report.dialogPeakSamples = [];
    for (let cycle = 0; cycle < options.cycles; cycle += 1) {
      const query = cycle % 2 ? 'הלכה' : 'שנה:1900-1999';
      const queryResult = await page.evaluate(query => __catalogTest.query(query), query);
      for (const kind of ['author', 'topic', 'edition']) {
        await page.evaluate(kind => kind === 'edition' ? __catalogTest.openEditions() : __catalogTest.openRelated(kind), kind); await frame(page);
        const list = page.locator(`#${kind}BookList`);
        assert.ok(await list.locator('[data-related-book-index]').count() < 150);
        report.dialogPeakSamples.push({ cycle, kind, ...(await cdp.sample(false)) });
        await list.locator('[data-related-book-index]').first().focus(); await page.keyboard.press('End'); await frame(page);
        assert.equal(await page.evaluate(() => document.activeElement.dataset.relatedBookIndex), String(options.count + 11));
        await page.keyboard.press('Escape'); await frame(page);
        assert.equal(await list.evaluate(node => node.childElementCount), 0); assert.equal(await list.evaluate(node => node.onscroll), null);
      }
      await page.evaluate(() => { __host.emit('plugin.suspended'); __host.emit('plugin.resumed'); });
      report.cycleSamples.push({ cycle, queryMs: queryResult.elapsedMs, ...(await cdp.sample(cycle === options.cycles - 1)) });
    }
    report.checks.push(`${options.cycles} query/dialog/suspend cycles, all dialogs release DOM and scroll closures`);

    // Reparent the live catalogue under a real ShadowRoot and host scroller.
    await page.evaluate(() => {
      const host = document.createElement('div'); host.id = 'shadow-host'; document.body.append(host);
      const shadow = host.attachShadow({ mode: 'open' }), style = document.createElement('style');
      style.textContent = [...document.styleSheets].flatMap(sheet => [...sheet.cssRules].map(rule => rule.cssText)).join('\n'); shadow.append(style);
      const scroller = document.createElement('div'); scroller.id = 'real-shadow-scroller'; scroller.style.cssText = 'height:380px;overflow:auto;direction:rtl'; shadow.append(scroller);
      __catalogTest.el.catalogScroll.style.setProperty('height', 'auto', 'important'); __catalogTest.el.catalogScroll.style.setProperty('overflow', 'visible', 'important');
      scroller.append(__catalogTest.el.catalogScroll);
    });
    await frame(page); await frame(page);
    assert.equal(await page.evaluate(() => __catalogTest.metrics().scroller.id), 'real-shadow-scroller');
    await page.evaluate(() => __catalogTest.focus(0)); await frame(page);
    await page.keyboard.press('End'); await frame(page);
    assert.equal(await page.evaluate(() => __catalogTest.el.bookList.getRootNode().activeElement.dataset.renderedIndex), String((await page.evaluate(() => __catalogTest.snapshot().rows)) - 1));
    report.checks.push('actual Shadow DOM host scroller and native End focus after reparent');

    // Restore a submitted query plus an unsubmitted draft, selection and logical
    // position after a real reload. It is a simulated host eviction contract.
    await page.evaluate(() => __catalogTest.query(''));
    await page.evaluate(() => { __catalogTest.focus(100); __catalogTest.state.selectedManualIds.add('manual-3'); __catalogTest.setDraft('טיוטה שלא נשלחה'); }); await frame(page);
    await page.evaluate(() => __catalogTest.saveRestore());
    const saved = await page.evaluate(() => __host.restored);
    assert.ok(saved && saved.scrollRow > 0); assert.ok(saved.selectedManualIds.includes('manual-3'));
    await page.reload(); await page.waitForFunction(() => __host.bootPaintMs !== null); await frame(page);
    report.warmBootPaintMs = await page.evaluate(() => __host.bootPaintMs);
    const restored = await page.evaluate(() => __catalogTest.snapshot());
    assert.equal(restored.draft, saved.draftQuery); assert.equal(restored.query, saved.query); assert.deepEqual(restored.selected, saved.selectedManualIds);
    assert.ok(Math.abs(restored.scroll / restored.rowHeight - saved.scrollRow) < 2, JSON.stringify({ saved, restored }));
    assert.equal(await page.evaluate(() => __host.calls['library.getTree'] || 0), 0, 'warm restore uses the committed catalogue');
    report.checks.push('real reload restores draft/query/selection/logical scroll without a mocked host rescan');

    // Corrupt only the derived search record; the complete personal/catalogue
    // state must survive and exact search must rebuild or fall back safely.
    const expected = await page.evaluate(() => __catalogTest.query('הלכה'));
    await page.evaluate(async () => {
      await new Promise((resolve, reject) => { const request = indexedDB.open('book_catalog_cache_v1', 2); request.onsuccess = () => { const db = request.result, tx = db.transaction('catalogs', 'readwrite'); tx.objectStore('catalogs').put({ key: 'searchIndex', version: -999, data: 'deliberately-corrupt' }); tx.oncomplete = () => { db.close(); resolve(); }; tx.onerror = () => reject(tx.error); }; request.onerror = () => reject(request.error); });
      sessionStorage.removeItem('mock-restore');
    });
    await page.reload(); await page.waitForFunction(() => __host.bootPaintMs !== null);
    const recovered = await page.evaluate(() => __catalogTest.query('הלכה'));
    assert.equal(recovered.rows, expected.rows); assert.deepEqual(recovered.ids, expected.ids);
    report.checks.push('corrupt derived IndexedDB record recovers without losing result identity');

    report.final = await cdp.sample(true);
    report.observed = await page.evaluate(() => ({ longTasks: __host.longTasks, sampledHeapPeakBytes: Math.max(0, ...__host.heapSamples.map(item => item.usedJSHeapSize)), worker: __host.worker, snapshot: __catalogTest.snapshot() }));
    await page.evaluate(() => __catalogTest.dispose());
    assert.equal(await page.evaluate(() => __catalogTest.el.bookList.childElementCount), 0);
    assert.equal(await page.evaluate(() => __catalogTest.snapshot().listeners), 0);
    assert.deepEqual(session.errors, []); assert.deepEqual(session.externalRequests, []); assert.deepEqual(server.failures, []);
    report.storage = await verifyBrowserStorage(browser, server);
    report.checks.push(...report.storage.checks);
    assert.deepEqual(server.failures, []);
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed'; report.error = error.stack || error.message;
    if (session) { report.runtimeErrors = session.errors; if (options.output) await session.page.screenshot({ path: `${options.output}.png`, fullPage: true }).catch(() => {}); }
    throw error;
  } finally {
    if (options.output) { await fs.mkdir(path.dirname(path.resolve(options.output)), { recursive: true }); await fs.writeFile(options.output, JSON.stringify(report, null, 2)); }
    console.log(JSON.stringify({ status: report.status, checks: report.checks, output: options.output }));
    await session?.context.close(); await browser.close(); await server.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
