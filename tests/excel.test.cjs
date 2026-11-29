'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { inflateRawSync } = require('node:zlib');
const { getEventListeners } = require('node:events');
const ROOT = path.resolve(__dirname, '..');
const MAIN = fs.readFileSync(path.join(ROOT, 'script.js'), 'utf8');
const VENDOR = fs.readFileSync(path.join(ROOT, 'xlsx.full.min.js'), 'utf8');
const WORKER = fs.readFileSync(path.join(ROOT, 'excel-worker.js'), 'utf8');
const STREAM_WRITER = fs.readFileSync(path.join(ROOT, 'excel-stream-writer.js'), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

function normalizationSource() {
  const names = ['clean', 'normalizeText', 'normalizePath', 'normalizeImportedType', 'safeHttpUrl',
    'hebrewBooksOpenLinkForRecord', 'makeId', 'normalizeManualBook', 'excelFieldName', 'excelRowToBook'];
  return names.map(name => {
    const start = MAIN.indexOf(`  function ${name}(`);
    const lineEnd = MAIN.indexOf('\n', start);
    return MAIN.slice(start, MAIN.slice(start, lineEnd).endsWith('}') ? lineEnd : MAIN.indexOf('\n  }', lineEnd) + 4);
  }).join('\n') + '\nlet excelHeaderAliases = null;';
}

function spreadsheetContext() {
  const context = vm.createContext({ ArrayBuffer, Uint8Array, Int8Array, Uint16Array, Uint32Array, Int32Array, Float64Array, DataView, TextEncoder, TextDecoder, Blob, Response, CompressionStream, DecompressionStream, performance, console });
  context.self = context;
  vm.runInContext(VENDOR, context, { filename: 'xlsx.full.min.js' });
  assert.equal(context.XLSX, undefined, 'loading the factory must not evaluate SheetJS');
  context.XLSX = context.BookCatalogSheetJS();
  return context;
}

function workerRuntime() {
  const context = spreadsheetContext();
  context.Date = class extends Date { constructor(...args) { super(...(args.length ? args : ['2026-01-01T00:00:00Z'])); } static now() { return 1767225600000; } };
  vm.runInContext('Math.random = () => 0.125;\n' + normalizationSource(), context);
  vm.runInContext(STREAM_WRITER, context);
  context.createXlsxStreamWriter = context.BookCatalogXlsxStreamWriter;
  const replies = [];
  context.postMessage = message => replies.push(message);
  vm.runInContext(WORKER, context, { filename: 'excel-worker.js' });
  context.BookCatalogExcelWorkerMain();
  let requestId = 0;
  return { context, replies, async request(type, data = {}) {
    const id = ++requestId;
    await context.onmessage({ data: { operationId: 77, requestId: id, type, ...data } });
    const response = replies.find(row => row.requestId === id);
    assert.ok(response, `worker must reply to ${type}`);
    assert.equal(response.operationId, 77);
    return response;
  } };
}

function zipEntry(buffer, name) {
  const bytes = Buffer.from(buffer);
  let end = bytes.length - 22;
  while (end >= 0 && bytes.readUInt32LE(end) !== 0x06054b50) end--;
  assert.ok(end >= 0);
  let offset = bytes.readUInt32LE(end + 16);
  for (let i = 0; i < bytes.readUInt16LE(end + 10); i++) {
    const len = bytes.readUInt16LE(offset + 28);
    const entryName = bytes.subarray(offset + 46, offset + 46 + len).toString();
    if (entryName === name) {
      const local = bytes.readUInt32LE(offset + 42);
      const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
      const compressed = bytes.subarray(start, start + bytes.readUInt32LE(offset + 20));
      return { compressed, content: bytes.readUInt16LE(offset + 10) === 8 ? inflateRawSync(compressed) : compressed };
    }
    offset += 46 + len + bytes.readUInt16LE(offset + 30) + bytes.readUInt16LE(offset + 32);
  }
  throw new Error(`Missing ZIP entry: ${name}`);
}

test('Excel is absent from the startup path and the SheetJS vendor body remains intact', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /<script[^>]+src=["'](?:xlsx\.full\.min|excel-worker)\.js/);
  assert.doesNotMatch(MAIN, /const EXPORT_WORKER_SOURCE\s*=/);
  assert.equal((VENDOR.match(/xlsx\.js \(C\) 2013-present SheetJS/g) || []).length, 1);
  const body = VENDOR.slice(VENDOR.indexOf('/*! xlsx.js'), VENDOR.lastIndexOf('\nreturn XLSX;'));
  assert.equal(require('node:crypto').createHash('sha256').update(body).digest('hex'), 'c9506197caf809a075b6dee1da0d36fb19da7158ffe8a88e7b0c96c5d8623c99');
});

test('streaming XLSX roundtrip preserves Hebrew, hyperlinks, RTL, widths and frozen header without a resident SheetJS workbook', async () => {
  const runtime = workerRuntime();
  runtime.context.XLSX.write = () => { throw new Error('export must not materialize a SheetJS workbook'); };
  const headers = ['שם הספר', 'מאגר', 'קישור לפתיחה'];
  assert.equal((await runtime.request('start', { headers, linkColumn: 2, sheetName: 'קטלוג ספרים' })).type, 'ready');
  const rows = Array.from({ length: 2003 }, (_, i) => [`ספר ${i}`, 'אוצריא', `https://example.test/book/${i}`]);
  for (let start = 0; start < rows.length; start += 1000) {
    const ack = await runtime.request('rows', { rows: rows.slice(start, start + 1000) });
    assert.equal(ack.type, 'ack');
    assert.equal(ack.done, Math.min(rows.length, start + 1000));
  }
  const result = await runtime.request('finish');
  assert.equal(result.type, 'done');
  const buffer = await result.blob.arrayBuffer();
  const workbook = runtime.context.XLSX.read(buffer, { type: 'array', cellStyles: true });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  assert.deepEqual(plain(runtime.context.XLSX.utils.sheet_to_json(sheet, { header: 1 })), [headers, ...rows]);
  assert.equal(sheet.C2.l.Target, rows[0][2]);
  assert.equal(sheet.C2004.l.Target, rows[2002][2]);
  assert.ok(sheet['!cols'][2].wch >= 41);
  const xml = zipEntry(buffer, 'xl/worksheets/sheet1.xml').content.toString();
  assert.match(xml.slice(0, 1000), /rightToLeft="true"|rightToLeft="1"/);
  assert.match(xml.slice(0, 1000), /state="frozen"/);
  assert.match(xml.slice(0, 1000), /ySplit="1"/);
  assert.match(xml.slice(0, 1000), /showGridLines="0"/);
  assert.equal(result.profile.workbookCellObjects, 0);
  assert.ok(result.profile.largestXmlChunkBytes <= 65536);
  assert.ok(result.profile.peakTrackedBufferBytes >= result.blob.size);
  assert.match(zipEntry(buffer, 'xl/styles.xml').content.toString(), /<styleSheet/);
  assert.equal((await runtime.request('rows', { rows: [['after completion']] })).type, 'error', 'completed workbook must be released');
});

for (const format of ['xlsx', 'xls', 'csv']) {
  test(`worker import matches existing SheetJS conversion for ${format}, including duplicate/blank headers and sheet offsets`, async () => {
    const fixture = spreadsheetContext().XLSX;
    const book = fixture.utils.book_new();
    const data = [['שם הספר', 'מחבר', 'שם הספר', 'שם הספר_1', null, 'תאריך', 'כמות']];
    for (let i = 0; i < 701; i++) data.push(i % 59 === 0 ? [] : [`ספר ${i}`, `מחבר ${i % 7}`, `כפול ${i}`, '', 'ignored', i, i / 3]);
    const sheet = fixture.utils.aoa_to_sheet(data);
    fixture.utils.book_append_sheet(book, sheet, 'ספרים');
    const second = fixture.utils.aoa_to_sheet([]);
    fixture.utils.sheet_add_aoa(second, [['שם ספר', 'הערות'], ['ספר שני', 'ניקוד: תּוֹרָה']], { origin: 'C4' });
    fixture.utils.book_append_sheet(book, second, 'שני');
    const bytes = fixture.write(book, { type: 'array', bookType: format });
    const expectedBook = fixture.read(bytes, { type: 'array', raw: false, cellDates: false });
    const runtime = workerRuntime();
    const expected = expectedBook.SheetNames.flatMap(name => fixture.utils.sheet_to_json(expectedBook.Sheets[name], { defval: '', raw: false })
      .map((row, i) => runtime.context.excelRowToBook(row, name, i)).filter(Boolean));
    let largestHeaderRead = 0;
    const toJson = runtime.context.XLSX.utils.sheet_to_json;
    runtime.context.XLSX.utils.sheet_to_json = (ws, opts) => {
      if (opts.header === 1) largestHeaderRead = Math.max(largestHeaderRead, opts.range.e.r - opts.range.s.r + 1);
      return toJson(ws, opts);
    };
    assert.equal((await runtime.request('import', { buffer: bytes, filename: `fixture.${format}` })).type, 'ready');
    const actual = [], unknown = new Set();
    let batches = 0;
    while (true) {
      const response = await runtime.request('import-next');
      assert.notEqual(response.type, 'error', response.message);
      if (response.done) break;
      batches++;
      assert.ok(response.records.length <= 256 && response.parsedRows <= 256, 'single normalized reply is capped');
      assert.equal(response.rows, undefined, 'raw row objects must not be cloned to the UI');
      actual.push(...plain(response.records));
      response.unknownHeaders.forEach(header => unknown.add(header));
    }
    assert.ok(batches >= 3);
    assert.equal(largestHeaderRead, 1);
    assert.deepEqual(actual, plain(expected));
    assert.ok(unknown.has('תאריך') && unknown.has('כמות'));
  });
}

test('CSV worker import preserves Hebrew UTF-8 with and without BOM, by filename or media type', async () => {
  for (const bom of ['', '\ufeff']) for (const file of [{ filename: 'fixture.CSV' }, { filename: 'uploaded', mediaType: 'text/csv;charset=utf-8' }]) {
    const runtime = workerRuntime();
    const buffer = new TextEncoder().encode(bom + 'שם ספר,מחבר\nמחזור 0,בודק').buffer;
    assert.equal((await runtime.request('import', { buffer, ...file })).type, 'ready');
    const result = await runtime.request('import-next');
    assert.deepEqual(plain(result.unknownHeaders), []);
    assert.deepEqual(plain(result.records.map(({ title, author }) => ({ title, author }))), [{ title: 'מחזור 0', author: 'בודק' }]);
    assert.equal((await runtime.request('import-next')).done, true);
  }
});

test('CSV import profiles account decoded text beside input bytes and retain the largest stage', async () => {
  const runtime = workerRuntime();
  const text = 'title,ignored\nBook,' + 'א'.repeat(20000), buffer = new TextEncoder().encode(text).buffer;
  const ready = await runtime.request('import', { buffer, filename: 'large.csv' });
  assert.equal(ready.profile.decodedCsvTextCodeUnits, text.length);
  assert.equal(ready.profile.peakTrackedBufferBytes, buffer.byteLength + text.length * 2);
  const batch = await runtime.request('import-next');
  assert.equal(batch.records.length, 1);
  assert.equal(batch.profile.peakTrackedBufferBytes, ready.profile.peakTrackedBufferBytes);
});

test('CSV worker keeps SheetJS handling for legacy byte encodings and UTF-16 BOMs', async () => {
  for (const [buffer, expected] of [
    [Buffer.from('title,author\nCaf\xe9,Andr\xe9', 'latin1'), { title: 'Café', author: 'André' }],
    [Buffer.from('\ufeffשם ספר,מחבר\nמחזור 0,בודק', 'utf16le'), { title: 'מחזור 0', author: 'בודק' }]
  ]) {
    const runtime = workerRuntime();
    const input = buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength);
    assert.equal((await runtime.request('import', { buffer: input, filename: 'legacy.csv' })).type, 'ready');
    const result = await runtime.request('import-next');
    assert.deepEqual(plain(result.unknownHeaders), []);
    assert.deepEqual(plain(result.records.map(({ title, author }) => ({ title, author }))), [expected]);
  }
});

test('malformed workbook fails with an owned error response and no partial import batch', async () => {
  const runtime = workerRuntime();
  const result = await runtime.request('import', { buffer: new Uint8Array([0x50, 0x4b, 3, 4]).buffer });
  assert.equal(result.type, 'error');
  assert.equal(runtime.replies.filter(x => x.type === 'import-rows').length, 0);
});

test('streaming workbook rolls over the Excel sheet row limit with links and frozen headers on each sheet', async () => {
  const runtime = workerRuntime();
  await runtime.request('start', { headers: ['שם הספר', 'מאגר', 'קישור לפתיחה'], linkColumn: 2, sheetName: 'בדיקה', maxSheetRows: 3 });
  const rows = Array.from({ length: 5 }, (_, i) => [`ספר ${i}`, 'מאגר', `https://example.test/${i}?a=1&b=2`]);
  await runtime.request('rows', { rows });
  const result = await runtime.request('finish'), buffer = await result.blob.arrayBuffer();
  const book = runtime.context.XLSX.read(buffer, { type: 'array' });
  assert.equal(book.SheetNames.length, 3);
  assert.deepEqual(Array.from(book.SheetNames).flatMap(name => plain(runtime.context.XLSX.utils.sheet_to_json(book.Sheets[name], { header: 1 })).slice(1)), rows);
  for (let i = 0; i < 3; i++) {
    const sheet = book.Sheets[book.SheetNames[i]];
    // This bundled SheetJS version retains XML escaping in .l.Target on read
    // (its own writer has the same behavior). The relationship XML is escaped once.
    assert.equal(sheet.C2.l.Target, rows[i * 2][2].replace(/&/g, '&amp;'));
    assert.doesNotMatch(zipEntry(buffer, `xl/worksheets/_rels/sheet${i + 1}.xml.rels`).content.toString(), /&amp;amp;/);
    const xml = zipEntry(buffer, `xl/worksheets/sheet${i + 1}.xml`).content.toString();
    assert.match(xml, /rightToLeft="1"/); assert.match(xml, /state="frozen"/);
  }
});

test('streaming XLSX preserves literal text, numbers, booleans and control escapes without compression APIs', async () => {
  const runtime = workerRuntime();
  runtime.context.CompressionStream = undefined;
  await runtime.request('start', { headers: ['שם הספר', 'ערך', 'סוג'], linkColumn: -1 });
  const rows = [['  שלום & <עולם> 😀  ', 0, false], ['=1+1', '_x0041_', 'a\u0000b\r\nc'], ['ניקוד: תּוֹרָה', 1.5, true]];
  await runtime.request('rows', { rows });
  const result = await runtime.request('finish'), buffer = await result.blob.arrayBuffer();
  const book = runtime.context.XLSX.read(buffer, { type: 'array' }), sheet = book.Sheets[book.SheetNames[0]];
  assert.deepEqual(plain(runtime.context.XLSX.utils.sheet_to_json(sheet, { header: 1 })).slice(1), rows);
  assert.equal(sheet.A3.f, undefined, 'text beginning with = stays literal');
});

test('oversize cell/output fails explicitly and releases the streaming export', async () => {
  for (const kind of ['cell', 'archive']) {
    const runtime = workerRuntime();
    runtime.context.CompressionStream = undefined;
    const start = await runtime.request('start', { headers: ['שם הספר'], linkColumn: -1, maxOutputBytes: kind === 'archive' ? 2000 : 100000 });
    assert.notEqual(start.type, 'error');
    const result = await runtime.request('rows', { rows: [[kind === 'cell' ? 'א'.repeat(32768) : 'א'.repeat(2000)]] });
    assert.equal(result.type, 'error');
    assert.match(result.message, /מגבלת|ממגבלת/);
    assert.equal((await runtime.request('finish')).type, 'error');
  }
});

function clientHarness(options = {}) {
  const workers = [];
  const revoked = [];
  const buttons = new Map();
  const listeners = new Map();
  const notices = [];
  const scripts = new Set();
  const saved = [];
  let count = 0;
  let running = false;
  const context = vm.createContext({ Blob, TextEncoder, TextDecoder, AbortController, performance, setTimeout, clearTimeout, queueMicrotask, console });
  context.window = context;
  context.addEventListener = (type, callback) => listeners.set(type, callback);
  context.URL = class extends URL {
    static createObjectURL() { return `blob:excel-${++count}`; }
    static revokeObjectURL(url) { revoked.push(url); }
  };
  context.document = {
    baseURI: 'file:///test/catalog/index.html',
    getElementById(id) {
      if (!buttons.has(id)) buttons.set(id, { disabled: false, classList: { add() {}, remove() {} }, textContent: '', onclick: null });
      return buttons.get(id);
    },
    createElement() { return { remove() { scripts.delete(this); } }; },
    head: { appendChild(script) {
      scripts.add(script);
      queueMicrotask(() => {
        if (!scripts.has(script)) return;
        if (options.failResource) { script.onerror?.(); return; }
        if (script.src.endsWith('/xlsx.full.min.js')) context.BookCatalogSheetJS = function () { return {}; };
        else if (script.src.endsWith('/excel-stream-writer.js')) context.BookCatalogXlsxStreamWriter = function () { return {}; };
        else context.BookCatalogExcelWorkerMain = function () {};
        script.onload?.();
      });
    } }
  };
  class FakeWorker {
    constructor(url) { this.url = url; this.messages = []; this.terminated = 0; workers.push(this); }
    postMessage(message, transfer = []) {
      message = structuredClone(message, { transfer });
      this.messages.push(message);
      if (options.autoReply === false) return;
      queueMicrotask(() => this.reply(message, message.type === 'finish' ? 'done' : 'ack', message.type === 'finish' ? { buffer: new Uint8Array([1, 2, 3]).buffer } : {}));
    }
    reply(message, type = 'ack', extra = {}) {
      this.onmessage?.({ data: { operationId: message.operationId, requestId: message.requestId, type, ...extra } });
    }
    terminate() { this.terminated++; }
  }
  context.Worker = FakeWorker;
  context.setCatalogExportRunning = value => { running = value; };
  context.showNotice = message => notices.push(message);
  context.closeExportDialog = () => {};
  context.saveExportBlob = async blob => { saved.push(blob); };
  context.exportHeaders = () => ['שם הספר'];
  context.bookToExportArray = book => [book.title];
  context.delay = async () => {};
  context.clean = value => String(value || '');
  vm.runInContext(normalizationSource(), context);
  const start = MAIN.indexOf('  let activeExcelOperation = null;');
  const end = MAIN.indexOf('  function repositoryKey(', start);
  // The actual lifecycle/session functions, with app-only UI helpers injected.
  const code = MAIN.slice(start, end).split('  async function styleExportWorkbook')[0];
  vm.runInContext(code + '\nglobalThis.api = { beginExcelOperation, finishExcelOperation, abortExcelOperation, createExcelWorkerSession, exportExcel, getActiveOperation() { return activeExcelOperation; } };', context);
  return { context, api: context.api, workers, revoked, buttons, notices, scripts, saved, listeners, get running() { return running; } };
}

test('double export has one owner; successful repeated exports terminate workers and release scripts, handlers and URLs', async () => {
  const h = clientHarness();
  const books = Array.from({ length: 3001 }, (_, i) => ({ title: `ספר ${i}` }));
  const first = h.api.exportExcel(books, 'first.xlsx');
  const duplicate = h.api.exportExcel(books, 'duplicate.xlsx');
  await Promise.all([first, duplicate]);
  assert.equal(h.workers.length, 1);
  assert.equal(h.saved.length, 1);
  assert.equal(h.scripts.size, 0);
  assert.equal(h.running, false);
  assert.ok(h.notices.some(x => x.includes('כבר מתבצעת')));
  assert.equal(h.workers[0].terminated, 1);
  assert.equal(h.workers[0].onmessage, null);
  assert.equal(h.context.BookCatalogSheetJS, undefined);
  await h.api.exportExcel([{ title: 'שוב' }], 'again.xlsx');
  assert.equal(h.workers.length, 2);
  assert.equal(h.saved.length, 2);
  assert.equal(h.revoked.length, 2);
  assert.ok([...h.buttons.values()].every(b => !b.disabled));
});

test('Excel cooperates with the shared heavy-operation lease and bounds formatted chunk bytes', async () => {
  const h = clientHarness();
  let acquired = 0, checkpoints = 0, released = 0;
  h.context.acquireCatalogHeavyOperation = async () => { acquired++; return { checkpoint: async () => { checkpoints++; }, release() { released++; } }; };
  const books = Array.from({ length: 100 }, (_, i) => ({ title: `${i} ${'א'.repeat(32000)}` }));
  await h.api.exportExcel(books, 'large-cells.xlsx');
  assert.equal(acquired, 1); assert.equal(released, 1); assert.ok(checkpoints > 1);
  for (const message of h.workers[0].messages.filter(message => message.type === 'rows')) {
    const bytes = message.rows.reduce((sum, row) => sum + row[0].length * 2, 0);
    assert.ok(bytes <= 1024 * 1024 + 65000, 'only the final individual row may exceed the preparation byte target');
  }
});

test('ACK backpressure allows one request; abort rejects pending work and a later operation can start', async () => {
  const h = clientHarness({ autoReply: false });
  const op = h.api.beginExcelOperation('export');
  const session = await h.api.createExcelWorkerSession(op);
  const first = session.request('rows', { rows: [['one']] });
  await assert.rejects(session.request('rows', { rows: [['two']] }), /queue is full/);
  assert.equal(h.workers[0].messages.length, 1);
  op.controller.abort();
  await assert.rejects(first, error => error.name === 'AbortError');
  h.api.finishExcelOperation(op);
  assert.equal(h.workers[0].terminated, 1);
  assert.equal(h.revoked.length, 1);
  const next = h.api.beginExcelOperation('import');
  assert.ok(next);
  h.api.finishExcelOperation(next);
});

test('a worker-stage budget rejection settles Excel rather than leaving its ACK pending', async () => {
  const h = clientHarness({ autoReply: false }), operation = h.api.beginExcelOperation('export');
  let released = 0;
  operation.workLease = { accountMemory() { throw new Error('shared memory budget'); }, release() { released++; } };
  const session = await h.api.createExcelWorkerSession(operation), pending = session.request('start');
  h.workers[0].reply(h.workers[0].messages[0], 'ready', { profile: { peakTrackedBufferBytes: 100 } });
  await assert.rejects(pending, /shared memory budget/);
  h.api.finishExcelOperation(operation);
  assert.equal(released, 1); assert.equal(h.running, false); assert.equal(h.workers[0].terminated, 1);
});

for (const mode of ['cancel', 'pagehide']) test(`pending restore preflight releases Excel ownership on ${mode}, before the SDK settles`, { timeout: 2000 }, async () => {
  const h = clientHarness();
  let resolveRestore, rejectRestore;
  const restore = new Promise((resolve, reject) => { resolveRestore = resolve; rejectRestore = reject; });
  h.context.flushCatalogRestoreState = () => restore;
  const pending = h.api.exportExcel([{ title: 'ממתין' }], 'pending.xlsx');
  const operation = h.api.getActiveOperation();
  assert.ok(operation);
  assert.equal(h.workers.length, 0);
  assert.equal(h.scripts.size, 0);
  assert.equal(getEventListeners(operation.controller.signal, 'abort').length, 1);
  if (mode === 'cancel') h.buttons.get('cancelExcel').onclick();
  else h.listeners.get('pagehide')();
  await pending;
  assert.equal(h.running, false);
  assert.equal(h.api.getActiveOperation(), null);
  assert.equal(getEventListeners(operation.controller.signal, 'abort').length, 0);
  assert.equal(h.workers.length, 0);
  assert.equal(h.scripts.size, 0);
  assert.equal(h.saved.length, 0);
  assert.ok([...h.buttons.values()].every(button => !button.disabled));
  // The old SDK result cannot restart source loading or affect the next owner.
  h.context.flushCatalogRestoreState = async () => false;
  if (mode === 'cancel') resolveRestore(true);
  else rejectRestore(new Error('late host failure'));
  await Promise.resolve();
  await h.api.exportExcel([{ title: 'פעולה חדשה' }], 'next.xlsx');
  assert.equal(h.workers.length, 1);
  assert.equal(h.saved.length, 1);
  assert.equal(h.workers[0].terminated, 1);
  assert.equal(h.running, false);
});

test('settled restore preflight removes its abort listener and permits unsupported hosts', async () => {
  for (const outcome of [true, false]) {
    const h = clientHarness();
    h.context.flushCatalogRestoreState = async () => outcome;
    const operation = h.api.beginExcelOperation('import');
    const session = await h.api.createExcelWorkerSession(operation);
    // Only the live worker owns an abort listener after the preflight settles.
    assert.equal(getEventListeners(operation.controller.signal, 'abort').length, 1);
    session.dispose();
    assert.equal(getEventListeners(operation.controller.signal, 'abort').length, 0);
    h.api.finishExcelOperation(operation);
    assert.equal(h.running, false);
  }
});

test('operation/request IDs reject stale responses; importing transfers ownership of the input buffer', async () => {
  const h = clientHarness({ autoReply: false });
  const op = h.api.beginExcelOperation('import');
  const session = await h.api.createExcelWorkerSession(op);
  const buffer = new ArrayBuffer(32);
  let resolved = false;
  const pending = session.request('import', { buffer }, [buffer]).then(() => { resolved = true; });
  assert.equal(buffer.byteLength, 0, 'the main thread must release the raw workbook buffer');
  const worker = h.workers[0];
  const message = worker.messages[0];
  worker.reply({ ...message, operationId: op.id - 1 });
  await Promise.resolve();
  assert.equal(resolved, false);
  worker.reply(message);
  await pending;
  h.api.finishExcelOperation(op);
});

test('worker error, message error, pagehide and missing resource settle the promise and release resources', async () => {
  for (const mode of ['error', 'messageerror', 'pagehide']) {
    const h = clientHarness({ autoReply: false });
    const op = h.api.beginExcelOperation('export');
    const session = await h.api.createExcelWorkerSession(op);
    const pending = session.request('start');
    if (mode === 'pagehide') h.listeners.get('pagehide')();
    else h.workers[0][`on${mode}`]({ message: 'controlled failure' });
    await assert.rejects(pending);
    h.api.finishExcelOperation(op);
    assert.equal(h.workers[0].terminated, 1);
    assert.equal(h.revoked.length, 1);
    assert.equal(h.running, false);
  }
  const h = clientHarness({ failResource: true });
  const op = h.api.beginExcelOperation('export');
  await assert.rejects(h.api.createExcelWorkerSession(op), /Excel/);
  h.api.finishExcelOperation(op);
  assert.equal(h.scripts.size, 0);
  assert.equal(h.workers.length, 0);
});

test('serial matching is constant-time and ambiguous serials retain the existing title fallback', () => {
  const code = MAIN.slice(MAIN.indexOf('  function addIndexValue('), MAIN.indexOf('  function overlayFromImported('));
  const context = vm.createContext({
    clean: value => String(value ?? '').trim(),
    comparableValue: value => String(value ?? '').trim().toLowerCase(),
    repositoryKey: book => book.repository,
    hasSerialNumber: book => book.id != null || !!book.serialNumber
  });
  vm.runInContext(code + '\nglobalThis.api={buildHostMatchIndexes, findMatchingHost};', context);
  const hosts = [{ id: 1, title: 'א', repository: 'A' }, { id: 1, title: 'ב', repository: 'B' }, { id: 2, title: 'ג', repository: 'B' }];
  const indexes = context.api.buildHostMatchIndexes(hosts);
  indexes.byRepoSerial.entries = () => { throw new Error('full serial-index traversal is forbidden'); };
  assert.equal(context.api.findMatchingHost({ serialNumber: '2', title: 'another', repository: '' }, indexes), hosts[2]);
  assert.equal(context.api.findMatchingHost({ serialNumber: '1', title: 'another', repository: '' }, indexes), null);
  assert.equal(context.api.findMatchingHost({ serialNumber: '1', title: 'ב', repository: '' }, indexes), hosts[1]);
  assert.equal(context.api.findMatchingHost({ serialNumber: '1', title: '', repository: 'A' }, indexes), hosts[0]);
});

function importHarness(mode) {
  const previous = [{ uid: 'personal', title: 'הערה אישית' }];
  const state = { manualBooks: previous, hostBooks: [] };
  const writes = [], requests = [];
  const notices = [];
  let finished = 0, disposed = 0;
  let operation;
  const context = vm.createContext({ state, performance, console: { error() {} },
    checkExcelAbort(signal) { if (signal?.aborted) { const error = new Error('cancel'); error.name = 'AbortError'; throw error; } },
    beginExcelOperation() { operation = { controller: new AbortController() }; return operation; },
    finishExcelOperation() { finished++; },
    setExcelCommitting() {},
    showNotice(message) { notices.push(message); },
    readLocalFile: async () => new ArrayBuffer(8),
    createExcelWorkerSession: async () => ({
      dispose() { disposed++; },
      async request(type, data) {
        requests.push({ type, data });
        if (type === 'import') { if (mode === 'cancel') operation.controller.abort(); return {}; }
        if (!this.sentRows) { this.sentRows = true; return { records: [{ title: 'ספר חדש', uid: 'new' }], unknownHeaders: [] }; }
        return { done: true };
      }
    }),
    excelFieldName: () => 'title',
    excelRowToBook: row => ({ ...row, uid: 'new' }),
    clean: x => String(x ?? ''),
    delay: async () => {},
    async mergeImportedRecords(previousRows, imported) {
      if (mode === 'concurrent-edit') state.manualBooks.push({ title: 'עריכה במקביל' });
      return { records: [...previousRows, ...imported], added: 1, merged: 0, conflicts: 0 };
    },
    async persistManualBooks(records) {
      assert.equal(state.manualBooks, previous, 'staging must not replace live state before storage succeeds');
      writes.push(records);
      if (mode === 'quota') throw new Error('quota');
    },
    invalidateCatalogDerivedData() {}, rebuildTypeFilter() {}, resetAndRender() {}
  });
  const code = MAIN.slice(MAIN.indexOf('  async function importExcelFile('), MAIN.indexOf('  function excelRowToBook('));
  vm.runInContext(code + '\nglobalThis.run=importExcelFile;', context);
  return { state, previous, writes, requests, notices, get finished() { return finished; }, get disposed() { return disposed; },
    run(file = { name: 'test.xlsx' }) { return context.run({ target: { files: [file], value: 'selected' } }); }
  };
}

test('import uses one staged commit and retains personal records on success', async () => {
  const h = importHarness('success');
  await h.run();
  assert.equal(h.writes.length, 1);
  assert.equal(h.state.manualBooks.length, 2);
  assert.equal(h.state.manualBooks[0], h.previous[0]);
  assert.equal(h.finished, 1);
  assert.equal(h.disposed, 1);
});

test('import passes file encoding hints to its worker', async () => {
  const h = importHarness('success');
  await h.run({ name: 'hebrew.csv', type: 'text/csv' });
  assert.equal(h.requests[0].type, 'import');
  assert.equal(h.requests[0].data.filename, 'hebrew.csv');
  assert.equal(h.requests[0].data.mediaType, 'text/csv');
  assert.equal(h.writes.length, 1);
});

test('cancelled, failed and concurrently edited imports leave the live catalog intact', async () => {
  for (const mode of ['cancel', 'quota', 'concurrent-edit']) {
    const h = importHarness(mode);
    await h.run();
    assert.equal(h.state.manualBooks, h.previous, mode);
    assert.equal(h.writes.length, mode === 'quota' ? 1 : 0, mode);
    assert.equal(h.finished, 1, mode);
    assert.ok(!h.state.manualBooks.some(row => row.uid === 'new'), mode);
  }
});

test('Escape or teardown closes import conflict prompt and settles its promise', async () => {
  for (const cancelType of ['cancel', 'close', 'abort']) {
    class Control extends EventTarget {
      close() { this.open = false; this.dispatchEvent(new Event('close')); }
      showModal() { this.open = true; }
    }
    const dialog = new Control();
    const controls = { importConflictDialog: dialog, importConflictBody: {}, importConflictExcel: new Control(), importConflictHost: new Control() };
    const context = vm.createContext({ document: { getElementById: id => controls[id] },
      checkExcelAbort() {}, excelAbortError() { const e = new Error('cancel'); e.name = 'AbortError'; return e; } });
    const start = MAIN.indexOf('  async function askImportConflictChoice(');
    const end = MAIN.indexOf('\n  function ', start);
    vm.runInContext(MAIN.slice(start, end) + '\nglobalThis.ask = askImportConflictChoice;', context);
    const controller = new AbortController();
    const pending = context.ask(3, 'sample', controller.signal);
    if (cancelType === 'abort') controller.abort(); else dialog.dispatchEvent(new Event(cancelType));
    await assert.rejects(pending, error => error.name === 'AbortError');
    assert.equal(dialog.open, false);
    // A late click from the closed dialog cannot settle or mutate another import.
    controls.importConflictExcel.dispatchEvent(new Event('click'));
  }
});

test('cancelling the file read aborts FileReader and removes all callbacks', async () => {
  let reader;
  class FileReader {
    constructor() { reader = this; }
    readAsArrayBuffer() {}
    abort() { this.aborted = true; this.onabort?.(); }
  }
  const context = vm.createContext({ FileReader,
    checkExcelAbort() {}, excelAbortError() { const e = new Error('cancel'); e.name = 'AbortError'; return e; } });
  const start = MAIN.indexOf('  function readLocalFile(');
  const end = MAIN.indexOf('  async function standaloneCall(', start);
  vm.runInContext(MAIN.slice(start, end) + '\nglobalThis.read = readLocalFile;', context);
  const controller = new AbortController();
  const pending = context.read({}, controller.signal);
  controller.abort();
  await assert.rejects(pending, error => error.name === 'AbortError');
  assert.equal(reader.aborted, true);
  assert.equal(reader.onload, null);
  assert.equal(reader.onerror, null);
  assert.equal(reader.onabort, null);
});
