'use strict';
// Optional browser integration: NODE_PATH=/path/to/node_modules node tests/excel-browser.cjs
// Uses a temporary file:// page and the shipped runtime files; does not need Otzaria.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { playwright } = require('./helpers/browser-runtime.cjs');
const { chromium } = playwright();
const cyclesFlag = process.argv.indexOf('--cycles');
const cycles = Number(cyclesFlag >= 0 ? process.argv[cyclesFlag + 1] : process.env.CATALOG_EXCEL_CYCLES || 30);
if (!Number.isInteger(cycles) || cycles < 1 || cycles > 1000) throw new Error('--cycles must be an integer from1 to1000');

(async () => {
  const root = path.resolve(__dirname, '..');
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'catalog-excel-browser-'));
  let browser;
  try {
    for (const file of ['xlsx.full.min.js', 'excel-worker.js', 'excel-stream-writer.js']) await fs.copyFile(path.join(root, file), path.join(directory, file));
    const html = await fs.readFile(path.join(root, 'index.html'), 'utf8');
    const eager = [...html.matchAll(/<script\b[^>]*src=["']([^"']+)["'][^>]*>/g)].map(match => match[1]).filter(file => file !== 'script.js');
    let runtimeScripts = '';
    for (const file of eager) { await fs.copyFile(path.join(root, file), path.join(directory, file)); runtimeScripts += `<script src="${file}"></script>`; }
    let source = await fs.readFile(path.join(root, 'script.js'), 'utf8');
    source = source.replace(/^  if \(document\.readyState[^\n]*\n  else document\.addEventListener\('DOMContentLoaded', init\);/m, '')
      .replace("  document.addEventListener('DOMContentLoaded', init);", '');
    assert.doesNotMatch(source, /\.then\(init\)|addEventListener\('DOMContentLoaded', init\)/, 'harness must suppress the application boot');
    const exposure = `
      const notices = [], saved = [], writes = [], profiles = [];
      diagLog = (type, profile) => { if (type === 'excel_worker_profile') { profiles.push(profile); if (profiles.length > 10) profiles.shift(); } };
      showNotice = message => notices.push(message);
      closeExportDialog = () => {};
      rebuildTypeFilter = () => {};
      resetAndRender = () => {};
      saveExportBlob = async (blob, name) => saved.push({ blob, name });
      persistManualBooks = async records => { writes.push(records); if (globalThis.failImportCommit) throw new Error('storage quota'); };
      globalThis.excelTest = { state, notices, saved, writes, profiles, exportExcel, importExcelFile,
        get busy() { return catalogExportRunning; }, get operation() { return activeExcelOperation; } };
    `;
    source = source.replace(/\}\)\(\);\s*$/, exposure + '\n})();');
    await fs.writeFile(path.join(directory, 'script.js'), source);
    await fs.writeFile(path.join(directory, 'index.html'), `<!doctype html><html dir="rtl"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self' file: data: blob: 'unsafe-inline' 'unsafe-eval'"></head><body>
      ${['importExcel', 'exportExcel', 'exportSearchExcel', 'exportSelected', 'cancelExcel'].map(id => `<button id="${id}"></button>`).join('')}
      <dialog id="importConflictDialog"><p id="importConflictBody"></p><button id="importConflictExcel"></button><button id="importConflictHost"></button></dialog>
      <script>
        window.workerCounts = { created: 0, terminated: 0, active: 0, maxActive: 0, importCancelRequests: 0, exportCancelRequests: 0 };
        const OriginalWorker = Worker;
        window.Worker = class extends OriginalWorker {
          constructor(...args) { super(...args); workerCounts.created++; workerCounts.active++; workerCounts.maxActive = Math.max(workerCounts.maxActive, workerCounts.active); }
          terminate() { if (!this.wasTerminated) { this.wasTerminated = true; workerCounts.terminated++; workerCounts.active--; } super.terminate(); }
          postMessage(...args) { super.postMessage(...args); if ((window.cancelNextExport && args[0].type === 'rows') || (window.cancelNextImport && args[0].type === 'import-next')) { if (args[0].type === 'import-next') workerCounts.importCancelRequests++; else workerCounts.exportCancelRequests++; window.cancelNextExport = false; window.cancelNextImport = false; queueMicrotask(() => document.getElementById('cancelExcel').click()); } }
        };
      </script>${runtimeScripts}<script src="script.js"></script></body></html>`);
    browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || chromium.executablePath(), args: ['--no-sandbox'] });
    const page = await browser.newPage();
    const requests = [];
    const errors = [];
    const forbiddenNetwork = [];
    await page.context().setOffline(true);
    await page.route(/^https?:/, route => { forbiddenNetwork.push(route.request().url()); return route.abort(); });
    page.on('request', request => requests.push(request.url()));
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(pathToFileURL(path.join(directory, 'index.html')).href);
    assert.ok(!requests.some(url => /xlsx\.full\.min|excel-worker|excel-stream-writer/.test(url)), 'no Excel source on startup');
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
      const writesBeforeFailure = excelTest.writes.length;
      await excelTest.importExcelFile({ target: { files: [new File(['שם ספר,מחבר\nנוסף,מחבר חדש'], 'test.csv')], value: 'selected' } });
      const retainedOnFailure = excelTest.state.manualBooks === stable;
      const failedWriteAttempted = excelTest.writes.length === writesBeforeFailure + 1;
      window.failImportCommit = false;
      window.cancelNextExport = true;
      await excelTest.exportExcel(books, 'cancel.xlsx');
      const afterCancel = excelTest.saved.length;
      await excelTest.exportExcel(books.slice(0, 2), 'again.xlsx');
      return { initialSaved, firstImport, retainedOnFailure, failedWriteAttempted, afterCancel, finalSaved: excelTest.saved.length,
        busy: excelTest.busy, workers: workerCounts, notices: excelTest.notices.slice(-8),
        globals: [typeof XLSX, typeof BookCatalogSheetJS, typeof BookCatalogExcelWorkerMain, typeof BookCatalogXlsxStreamWriter],
        resourceNodes: document.querySelectorAll('script[src$="xlsx.full.min.js"],script[src$="excel-worker.js"],script[src$="excel-stream-writer.js"]').length };
    });
    assert.equal(result.initialSaved, 1);
    assert.deepEqual(result.firstImport, { count: 2501, first: 'ספר 0', last: 'ספר 2500', writes: 1 });
    assert.equal(result.retainedOnFailure, true);
    assert.equal(result.failedWriteAttempted, true);
    assert.equal(result.afterCancel, 1);
    assert.equal(result.finalSaved, 2);
    assert.equal(result.busy, false);
    assert.equal(result.workers.created, result.workers.terminated);
    assert.equal(result.workers.active, 0);
    assert.equal(result.workers.maxActive, 1);
    assert.deepEqual(result.globals, ['undefined', 'undefined', 'undefined', 'undefined']);
    assert.equal(result.resourceNodes, 0);
    assert.deepEqual(errors, []);
    const repeated = await page.evaluate(async cycles => {
      const baseline = excelTest.state.manualBooks, books = baseline.slice(0, 24);
      let failuresPreserved = 0, cancellationsPreserved = 0, peakTrackedBufferBytes = 0;
      // These CSV fixtures deliberately use common UTF-8 text without a BOM.
      const importFile = file => excelTest.importExcelFile({ target: { files: [file], value: 'selected' } });
      for (let cycle = 0; cycle < cycles; cycle++) {
        excelTest.saved.length = 0; excelTest.writes.length = 0; excelTest.notices.length = 0;
        await excelTest.exportExcel(books, `cycle-${cycle}.xlsx`);
        if (excelTest.saved.length !== 1) throw new Error(`cycle${cycle}: export failed`);
        await importFile(new File([`שם ספר,מחבר\nמחזור ${cycle},בודק`], `cycle-${cycle}.csv`));
        if (excelTest.state.manualBooks.length !== baseline.length + 1) throw new Error(`cycle${cycle}: import failed (${JSON.stringify({ rows: excelTest.state.manualBooks.length, notices: excelTest.notices.slice(-3) })})`);
        excelTest.state.manualBooks = baseline;
        await importFile(new File([new Uint8Array([0x50, 0x4b, 3, 4])], 'corrupt.xlsx'));
        if (excelTest.state.manualBooks !== baseline) throw new Error('corrupt import changed records'); failuresPreserved++;
        window.failImportCommit = true;
        const writesBeforeQuota = excelTest.writes.length;
        await importFile(new File(['שם ספר\nכשל אחסון'], 'quota.csv'));
        if (excelTest.writes.length !== writesBeforeQuota + 1) throw new Error('quota fixture never reached storage');
        window.failImportCommit = false;
        if (excelTest.state.manualBooks !== baseline) throw new Error('quota failure changed records'); failuresPreserved++;
        window.cancelNextImport = true;
        const importCancelRequests = workerCounts.importCancelRequests, writesBeforeCancel = excelTest.writes.length;
        await importFile(new File(['שם ספר\nייבוא מבוטל'], 'cancel.csv'));
        if (workerCounts.importCancelRequests !== importCancelRequests + 1 || !excelTest.notices.some(text => text.includes('ייבוא Excel בוטל'))) throw new Error('import cancellation was not exercised');
        if (excelTest.writes.length !== writesBeforeCancel) throw new Error('cancelled import reached storage');
        if (excelTest.state.manualBooks !== baseline) throw new Error('cancelled import changed records'); cancellationsPreserved++;
        const saved = excelTest.saved.length;
        window.cancelNextExport = true;
        const exportCancelRequests = workerCounts.exportCancelRequests;
        await excelTest.exportExcel(books, 'cancel.xlsx');
        if (workerCounts.exportCancelRequests !== exportCancelRequests + 1 || !excelTest.notices.some(text => text.includes('ייצוא Excel בוטל'))) throw new Error('export cancellation was not exercised');
        if (excelTest.saved.length !== saved) throw new Error('cancelled export was saved'); cancellationsPreserved++;
        await excelTest.exportExcel(books.slice(0, 1), 'after-cancel.xlsx');
        if (workerCounts.active || excelTest.busy || excelTest.operation) throw new Error(`cycle${cycle}: operation leaked`);
        for (const profile of excelTest.profiles) peakTrackedBufferBytes = Math.max(peakTrackedBufferBytes, profile.peakTrackedBufferBytes || 0);
      }
      excelTest.saved.length = 0; excelTest.writes.length = 0; excelTest.notices.length = 0;
      return { cycles, failuresPreserved, cancellationsPreserved, workers: workerCounts, peakTrackedBufferBytes,
        resourceNodes: document.querySelectorAll('script[src$="xlsx.full.min.js"],script[src$="excel-worker.js"],script[src$="excel-stream-writer.js"]').length };
    }, cycles);
    assert.equal(repeated.failuresPreserved, cycles * 2);
    assert.equal(repeated.cancellationsPreserved, cycles * 2);
    assert.equal(repeated.workers.active, 0); assert.equal(repeated.workers.created, repeated.workers.terminated);
    assert.equal(repeated.workers.maxActive, 1); assert.equal(repeated.resourceNodes, 0);
    assert.deepEqual(forbiddenNetwork, []); assert.deepEqual(errors, []);
    console.log(JSON.stringify({ status: 'passed', protocol: 'file:', offline: true, rows: result.firstImport.count, repeated, runtimeErrors: errors.length }, null, 2));
  } finally {
    if (browser) await browser.close();
    await fs.rm(directory, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
