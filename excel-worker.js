/* Lazy worker factory. Loaded as a classic script so file:// WebViews do not
 * require fetch(file:) or importScripts(file:). SheetJS is evaluated only in
 * the Blob worker created by script.js. */
globalThis.BookCatalogExcelWorkerMain = function bookCatalogExcelWorkerMain() {
  'use strict';
  const MAX_IMPORT_ROWS = 256;
  let operationId = null;
  let workbook = null;
  let worksheet = null;
  let exportStream = null;
  let importSheet = 0;
  let importCursor = 0;
  let importRange = null;
  let importHeaders = null;
  let importRawHeaders = null;
  let importRowOffset = 0;
  let mode = '';
  let busy = false;
  let importProfile = null;

  function release() {
    workbook = null;
    worksheet = null;
    exportStream = null;
    importRange = null;
    importHeaders = null;
    importRawHeaders = null;
    mode = '';
  }

  function reply(request, type, extra = {}, transfer = []) {
    self.postMessage({ operationId: request.operationId, requestId: request.requestId, type, ...extra }, transfer);
  }

  async function startExport(data) {
    exportStream = createXlsxStreamWriter({ headers: data.headers, sheetName: data.sheetName,
      linkColumn: Number(data.linkColumn), maxBytes: data.maxOutputBytes, maxSheetRows: data.maxSheetRows });
    await exportStream.start();
    mode = 'export';
  }

  function prepareImportSheet() {
    while (importSheet < workbook.SheetNames.length) {
      const sheetName = workbook.SheetNames[importSheet];
      worksheet = workbook.Sheets[sheetName];
      if (!worksheet?.['!ref']) { importSheet += 1; continue; }
      importRange = XLSX.utils.decode_range(worksheet['!ref']);
      // Read one header row, never an entire second matrix of the worksheet.
      const headerRange = { s: importRange.s, e: { r: importRange.s.r, c: importRange.e.c } };
      importRawHeaders = XLSX.utils.sheet_to_json(worksheet, { header: 1, range: headerRange, defval: '', raw: false })[0] || [];
      // Match SheetJS' default object-header naming, including duplicate and
      // missing headers. Chunk conversion then uses this exact header array.
      const used = Object.create(null);
      importHeaders = [];
      for (let c = importRange.s.c; c <= importRange.e.c; c += 1) {
        const cell = worksheet[XLSX.utils.encode_cell({ r: importRange.s.r, c })];
        const base = cell == null ? '__EMPTY' : XLSX.utils.format_cell(cell);
        let name = base;
        let suffix = used[base] || 0;
        if (!suffix) used[base] = 1;
        else {
          do { name = base + '_' + suffix++; } while (used[name]);
          used[base] = suffix;
          used[name] = 1;
        }
        importHeaders.push(name);
      }
      importCursor = importRange.s.r + 1;
      importRowOffset = 0;
      return true;
    }
    return false;
  }

  function nextImportRows() {
    if (!importRange && !prepareImportSheet()) { release(); return { done: true, profile: importProfile }; }
    const sheetName = workbook.SheetNames[importSheet];
    const headers = importRawHeaders;
    importRawHeaders = null;
    const end = Math.min(importRange.e.r, importCursor + MAX_IMPORT_ROWS - 1);
    const rows = importCursor <= end ? XLSX.utils.sheet_to_json(worksheet, {
      header: importHeaders,
      range: { s: { r: importCursor, c: importRange.s.c }, e: { r: end, c: importRange.e.c } },
      defval: '', raw: false
    }) : [];
    const rowOffset = importRowOffset;
    importRowOffset += rows.length;
    importCursor = end + 1;
    if (importCursor > importRange.e.r) {
      delete workbook.Sheets[sheetName];
      worksheet = null;
      importRange = null;
      importHeaders = null;
      importSheet += 1;
    }
    const records = [];
    let textCodeUnits = 0;
    for (let i = 0; i < rows.length; i += 1) {
      const record = excelRowToBook(rows[i], sheetName, rowOffset + i);
      if (record) {
        records.push(record);
        for (const value of Object.values(record)) if (typeof value === 'string') textCodeUnits += value.length;
      }
    }
    const unknownHeaders = (headers || []).map(clean).filter(header => header && !excelFieldName(header));
    importProfile.normalizedRecords += records.length;
    importProfile.stagedTextCodeUnits += textCodeUnits;
    importProfile.maxNormalizedBatchRows = Math.max(importProfile.maxNormalizedBatchRows, records.length);
    importProfile.peakTrackedBufferBytes = Math.max(importProfile.peakTrackedBufferBytes, importProfile.inputBytes + textCodeUnits * 2);
    return { done: false, records, unknownHeaders, parsedRows: rows.length, profile: { ...importProfile } };
  }

  self.onmessage = async event => {
    const data = event.data || {};
    if (busy) { reply(data, 'error', { message: 'Excel worker already has a pending request' }); return; }
    if (operationId !== null && operationId !== data.operationId) return;
    operationId = data.operationId;
    busy = true;
    try {
      if (data.type === 'start' && !mode) {
        await startExport(data);
        reply(data, 'ready', { profile: exportStream.profile() });
      } else if (data.type === 'rows' && mode === 'export') {
        const done = await exportStream.addRows(Array.isArray(data.rows) ? data.rows : []);
        reply(data, 'ack', { done, profile: exportStream.profile() });
      } else if (data.type === 'finish' && mode === 'export') {
        const result = await exportStream.finish();
        release();
        reply(data, 'done', { blob: result.blob, size: result.blob.size, profile: result.profile });
      } else if (data.type === 'import' && !mode) {
        const inputBytes = data.buffer.byteLength, startedAt = performance.now();
        let input = data.buffer, inputType = 'array';
        const csv = /\.csv$/i.test(data.filename || '') || /^(?:text|application)\/csv(?:;|$)/i.test(data.mediaType || '');
        if (csv && typeof TextDecoder === 'function') {
          // Unmarked UTF-8 is common for CSV. Decode strictly so legacy byte
          // encodings and UTF-16 BOMs keep SheetJS' original detection path.
          try { input = new TextDecoder('utf-8', { fatal: true }).decode(input); inputType = 'string'; }
          catch (_) { /* SheetJS handles non-UTF-8 CSV and its encoding BOM. */ }
        }
        const decodedCsvTextCodeUnits = inputType === 'string' ? input.length : 0;
        workbook = XLSX.read(input, { type: inputType, raw: false, cellDates: false });
        input = null;
        data.buffer = null;
        importProfile = { parser: 'sheetjs-worker', parseMs: performance.now() - startedAt, inputBytes,
          inputBufferRetained: false, extraHeaderMatrixRows: 1, normalizedRecords: 0, stagedTextCodeUnits: 0,
          decodedCsvTextCodeUnits, maxNormalizedBatchRows: 0, peakTrackedBufferBytes: inputBytes + decodedCsvTextCodeUnits * 2,
          peakDefinition: 'Conservative maximum of transferred file bytes plus decoded CSV text or the current normalized batch, at two bytes per code unit; excludes SheetJS worksheet objects and native/JS overhead. Not total import RAM.' };
        importSheet = 0;
        mode = 'import';
        reply(data, 'ready', { profile: { ...importProfile } });
      } else if (data.type === 'import-next' && mode === 'import') {
        reply(data, 'import-rows', nextImportRows());
      } else {
        throw new Error('Unexpected Excel worker request');
      }
    } catch (error) {
      release();
      reply(data, 'error', { message: error?.message || String(error) });
    } finally {
      busy = false;
    }
  };
};
