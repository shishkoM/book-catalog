'use strict';
// Optional browser integration: NODE_PATH=/path/to/node_modules node tests/excel-browser.cjs
// Uses a temporary file:// page and the shipped runtime files; does not need Otzaria.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { chromium } = require('playwright');

(async () => {
  const root = path.resolve(__dirname, '..');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'catalog-excel-browser-'));
  let browser;
  try {
    for (const file of ['xlsx.full.min.js', 'excel-worker.js']) await fs.copyFile(path.join(root, file), path.join(directory, file));
    let runtimeScripts = '';
    try {
      await fs.copyFile(path.join(root, 'catalog-runtime.js'), path.join(directory, 'catalog-runtime.js'));
      runtimeScripts = '<script src="catalog-runtime.js"></script>';
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    let source = await fs.readFile(path.join(root, 'script.js'), 'utf8');
    source = source.replace("  document.addEventListener('DOMContentLoaded', init);", '');
    const exposure = `
      const notices = [], saved = [], writes = [];
      showNotice = message => notices.push(message);
      closeExportDialog = () => {};
      rebuildTypeFilter = () => {};
      resetAndRender = () => {};
      saveExportBlob = async (blob, name) => saved.push({ blob, name });
      persistManualBooks = async records => { writes.push(records); if (globalThis.failImportCommit) throw new Error('storage quota'); };
      globalThis.excelTest = { state, notices, saved, writes, exportExcel, importExcelFile,
        get busy() { return catalogExportRunning; }, get operation() { return activeExcelOperation; } };
    `;
    source = source.replace(/\}\)\(\);\s*$/, exposure + '\n})();');
    await fs.writeFile(path.join(directory, 'script.js'), source);
    await fs.writeFile(path.join(directory, 'index.html'), `<!doctype html><html dir="rtl"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self' file: data: blob: 'unsafe-inline' 'unsafe-eval'"></head><body>
      ${['importExcel', 'exportExcel', 'exportSearchExcel', 'exportSelected', 'cancelExcel'].map(id => `<button id="${id}"></button>`).join('')}
      <dialog id="importConflictDialog"><p id="importConflictBody"></p><button id="importConflictExcel"></button><button id="importConflictHost"></button></dialog>
      <script>
        window.workerCounts = { created: 0, terminated: 0, active: 0, maxActive: 0 };
        const OriginalWorker = Worker;
        window.Worker = class extends OriginalWorker {
          constructor(...args) { super(...args); workerCounts.created++; workerCounts.active++; workerCounts.maxActive = Math.max(workerCounts.maxActive, workerCounts.active); }
          terminate() { if (!this.wasTerminated) { this.wasTerminated = true; workerCounts.terminated++; workerCounts.active--; } super.terminate(); }
          postMessage(...args) { super.postMessage(...args); if (window.cancelNextExport && args[0].type === 'rows') { window.cancelNextExport = false; queueMicrotask(() => document.getElementById('cancelExcel').click()); } }
        };
      </script>${runtimeScripts}<script src="script.js"></script></body></html>`);
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || chromium.executablePath(), args: ['--no-sandbox'] });
    const page = await browser.newPage();
    const requests = [];
    const errors = [];
    page.on('request', request => requests.push(request.url()));
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(pathToFileURL(path.join(directory, 'index.html')).href);
    assert.ok(!requests.some(url => /xlsx\.full\.min|excel-worker/.test(url)), 'no Excel source on startup');
    assert.equal(await page.evaluate(() => typeof XLSX), 'undefined');

    const result = await page.evaluate(async () => {
      const books = Array.from({ length: 2501 }, (_, i) => ({ title: 'ספר ' + i, author: 'מחבר ' + (i % 9), repository: 'בדיקה', type: 'text', path: '', topics: 'נושא א, נושא ב', serialNumber: String(i), openLink: 'https://example.test/book/' + i }));
      await Promise.all([excelTest.exportExcel(books, 'one.xlsx'), excelTest.exportExcel(books, 'duplicate.xlsx')]);
      const initialSaved = excelTest.saved.length;
      const file = new File([excelTest.saved[0].blob], 'import.xlsx');
      await excelTest.importExcelFile({ target: { files: [file], value: 'selected' } });
      const firstImport = { count: excelTest.state.manualBooks.length, first: excelTest.state.manualBooks[0]?.title, last: excelTest.state.manualBooks.at(-1)?.title, writes: excelTest.writes.length };
      const stable = excelTest.state.manualBooks;
      window.failImportCommit = true;
      await excelTest.importExcelFile({ target: { files: [new File(['שם ספר,מחבר\nנוסף,מחבר חדש'], 'test.csv')], value: 'selected' } });
      const retainedOnFailure = excelTest.state.manualBooks === stable;
      window.failImportCommit = false;
      window.cancelNextExport = true;
      await excelTest.exportExcel(books, 'cancel.xlsx');
      const afterCancel = excelTest.saved.length;
      await excelTest.exportExcel(books.slice(0, 2), 'again.xlsx');
      return { initialSaved, firstImport, retainedOnFailure, afterCancel, finalSaved: excelTest.saved.length,
        busy: excelTest.busy, workers: workerCounts, notices: excelTest.notices.slice(-8),
        globals: [typeof XLSX, typeof BookCatalogSheetJS, typeof BookCatalogExcelWorkerMain],
        resourceNodes: document.querySelectorAll('script[src$="xlsx.full.min.js"],script[src$="excel-worker.js"]').length };
    });
    assert.equal(result.initialSaved, 1);
    assert.deepEqual(result.firstImport, { count: 2501, first: 'ספר 0', last: 'ספר 2500', writes: 1 });
    assert.equal(result.retainedOnFailure, true);
    assert.equal(result.afterCancel, 1);
    assert.equal(result.finalSaved, 2);
    assert.equal(result.busy, false);
    assert.equal(result.workers.created, result.workers.terminated);
    assert.equal(result.workers.active, 0);
    assert.equal(result.workers.maxActive, 1);
    assert.deepEqual(result.globals, ['undefined', 'undefined', 'undefined']);
    assert.equal(result.resourceNodes, 0);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ status: 'passed', protocol: 'file:', rows: result.firstImport.count, workers: result.workers, runtimeErrors: errors.length }, null, 2));
  } finally {
    if (browser) await browser.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
