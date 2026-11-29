'use strict';

// Optional real-DOM smoke test: node tests/ui-browser.cjs (requires Playwright).
// CHROMIUM_PATH can select an installed browser without downloading one.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = require(require.resolve('playwright', { paths: [process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES || '', process.cwd()] }));
const root = path.join(__dirname, '..');
let source = fs.readFileSync(path.join(root, 'script.js'), 'utf8');
source = source.replace("document.addEventListener('DOMContentLoaded', init);", '/* startup controlled by browser test */');
source = source.replace(/\}\)\(\);\s*$/, `
  globalThis.__renderCalls = 0;
  render = () => { globalThis.__renderCalls += 1; };
  recordFirstCatalogueRows = () => {};
  finishPendingSearchPaint = () => {};
  globalThis.__ui = {
    state, el,
    setup(count = 10000) {
      for (const element of document.querySelectorAll('[id]')) el[element.id] = element;
      standaloneMode = true; state.loading = false;
      bindEvents();
      state.manualBooks = Array.from({ length: count }, (_, index) => ({
        uid: String(index), title: 'ספר ' + index, author: 'מחבר', topics: 'הלכה, תורה',
        repository: 'ספרים אישיים', type: 'pdf', catalogSource: 'manual'
      }));
      renderedBooks = state.manualBooks;
      renderedColumns = columnDefinitions().filter(column => ['title', 'author', 'subject', 'type'].includes(column.key));
      prepareCatalogSelection(); renderCatalogHeader(renderedColumns); renderCatalogVirtualWindow();
    },
    metrics: catalogViewportMetrics, step: catalogVirtualStep,
    focusBookRowByIndex, setCatalogZoom, openEditionDialog, closeEditionDialog,
    renderRelatedBooks, closeAuthorDialog, closeTopicDialog, clearBookSelection,
    openEditions(count = 10000) { openEditionDialog({ ...state.manualBooks[0], _editionGroup: state.manualBooks.slice(0, count) }); },
    openRelated(kind) {
      if (kind === 'author') { authorDialogBooks = state.manualBooks; el.authorDialog.showModal(); renderRelatedBooks(el.authorBookList, authorDialogBooks); }
      else { topicDialogBooks = state.manualBooks; el.topicDialog.showModal(); renderRelatedBooks(el.topicBookList, topicDialogBooks); }
    },
    snapshot() { return { selected: state.selectedManualIds.size, selectedInView: catalogSelection.selectedCount, rows: catalogRowNodes.size, author: authorDialogBooks.length, topic: topicDialogBooks.length, editions: editionDialogBooks.length }; },
  };
})();`);

(async () => {
  const executablePath = process.env.CHROMIUM_PATH || (fs.existsSync('/usr/bin/chromium') ? '/usr/bin/chromium' : undefined);
  const browser = await chromium.launch({ headless: true, executablePath, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('http://catalog.test/**', async route => {
      const filename = new URL(route.request().url()).pathname.replace(/^\//, '') || 'index.html';
      if (filename === 'script.js') return route.fulfill({ contentType: 'application/javascript', body: source });
      if (filename === 'index.html') {
        const html = fs.readFileSync(path.join(root, filename), 'utf8').replace(/<script[^>]*xlsx\.full\.min\.js[^>]*><\/script>/, '');
        return route.fulfill({ contentType: 'text/html', body: html });
      }
      const target = path.join(root, filename);
      if (!fs.existsSync(target)) return route.fulfill({ status: 404, body: '' });
      return route.fulfill({ contentType: filename.endsWith('.css') ? 'text/css' : 'application/javascript', body: fs.readFileSync(target) });
    });
    await page.goto('http://catalog.test/');
    await page.addStyleTag({ content: '#catalogScroll { height: 420px; overflow: auto !important; }' });
    await page.evaluate(() => __ui.setup());
    await page.waitForFunction(() => __ui.snapshot().rows > 0);
    const frame = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));

    await page.locator('.row-selector').first().check();
    assert.equal(await page.evaluate(() => __ui.snapshot().selected), 1);
    await page.locator('.select-visible-books').check();
    assert.equal(await page.evaluate(() => __ui.snapshot().selected), 10000);
    await page.locator('.book-row[data-rendered-index="0"]').focus();
    await page.keyboard.press('Space');
    assert.equal(await page.evaluate(() => __ui.snapshot().selected), 9999);
    await page.evaluate(() => __ui.clearBookSelection());
    assert.equal(await page.evaluate(() => __renderCalls), 0, 'selection must not call the query/render pipeline');

    await page.evaluate(() => {
      const { scroller, listOffset } = __ui.metrics(), { row, gap } = __ui.step();
      scroller.scrollTop = listOffset + 80 * (row + gap);
    });
    await frame();
    const reuse = await page.evaluate(async () => {
      const { scroller } = __ui.metrics(), { row, gap } = __ui.step();
      const nodes = [...document.querySelectorAll('#bookList [data-rendered-index]')];
      const preserved = nodes[20]; preserved.focus({ preventScroll: true });
      scroller.scrollTop += row + gap;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const after = [...document.querySelectorAll('#bookList [data-rendered-index]')];
      return { added: after.filter(node => !nodes.includes(node)).length, connected: preserved.isConnected, focused: document.activeElement === preserved, count: after.length };
    });
    assert.equal(reuse.added, 1); assert.equal(reuse.connected, true); assert.equal(reuse.focused, true); assert.ok(reuse.count < 100);

    for (const zoom of [0.6, 1.6, 1]) {
      await page.evaluate(zoom => __ui.setCatalogZoom(zoom, false, false), zoom);
      await frame();
      const geometry = await page.evaluate(() => {
        const { scrollTop, viewportHeight } = __ui.metrics(), { row, gap } = __ui.step();
        const indexes = [...document.querySelectorAll('#bookList [data-rendered-index]')].map(node => Number(node.dataset.renderedIndex));
        return { start: Math.min(...indexes), end: Math.max(...indexes), firstVisible: Math.floor(scrollTop / (row + gap)), limit: Math.ceil(viewportHeight / (row + gap)) + 28, count: indexes.length };
      });
      assert.ok(geometry.start <= geometry.firstVisible && geometry.end >= geometry.firstVisible, JSON.stringify(geometry));
      assert.ok(geometry.count <= geometry.limit);
    }
    await page.evaluate(() => __ui.focusBookRowByIndex(9999));
    await frame();
    assert.equal(await page.evaluate(() => document.activeElement.dataset.renderedIndex), '9999', 'End navigation materializes destination before focusing');

    await page.evaluate(() => __ui.openEditions());
    await page.waitForFunction(() => document.querySelectorAll('#editionBookList [data-related-book-index]').length > 0);
    assert.ok(await page.locator('#editionBookList [data-related-book-index]').count() < 100, '10k editions retain only a viewport');
    await page.locator('#editionBookList [data-related-book-index]').first().focus();
    await page.keyboard.press('End');
    await frame();
    assert.equal(await page.evaluate(() => document.activeElement.dataset.relatedBookIndex), '9999');
    await page.keyboard.press('Escape');
    await frame();
    assert.equal(await page.evaluate(() => __ui.snapshot().editions), 0);
    assert.equal(await page.locator('#editionBookList').evaluate(node => node.childElementCount), 0);
    assert.equal(await page.locator('#editionBookList').evaluate(node => node.onscroll), null);

    for (const kind of ['author', 'topic']) {
      for (let i = 0; i < 5; i += 1) {
        await page.evaluate(kind => __ui.openRelated(kind), kind);
        await frame();
        await page.keyboard.press('Escape');
        await frame();
        assert.equal(await page.evaluate(kind => __ui.snapshot()[kind], kind), 0);
        assert.equal(await page.locator(`#${kind}BookList`).evaluate(node => node.childElementCount), 0);
        assert.equal(await page.locator(`#${kind}BookList`).evaluate(node => node.onscroll), null);
      }
    }
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ browser: await browser.version(), records: 10000, overlap: reuse, passed: ['selection-no-query', 'row-reuse-and-focus', 'zoom-60-160', 'keyboard-end', 'edition-virtualization', 'native-escape-teardown', 'repeated-related-dialog-teardown'] }, null, 2));
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
