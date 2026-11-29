/* Lazy OOXML writer. Retains compressed ZIP fragments, never worksheet cells or
 * a second XML document. XLSX remains the export format; SheetJS reads imports. */
globalThis.BookCatalogXlsxStreamWriter = function createXlsxStreamWriter(options) {
  'use strict';
  options = options || {};
  const encoder = new TextEncoder(), files = [], sheets = [];
  const maxBytes = options.maxBytes || 512 * 1024 * 1024;
  const maxSheetRows = options.maxSheetRows || 1048576;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isInteger(maxSheetRows) || maxSheetRows < 2 || maxSheetRows > 1048576) throw new Error('Invalid Excel writer budget');
  const headers = options.headers || [], linkColumn = options.linkColumn;
  const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const MAIN = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const REL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const PACKAGE_REL = 'http://schemas.openxmlformats.org/package/2006/relationships';
  const CRC = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let value = n; for (let i = 0; i < 8; i++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1; CRC[n] = value >>> 0; }
  let sheet, rows = 0, outputBytes = 0, largestXmlChunkBytes = 0, maxInputRows = 0, started = false, finished = false;
  let linkPositionBytes = 0, peakLinkPositionBytes = 0;
  const profile = () => ({ writer: 'streaming-ooxml-zip', rows, sheets: sheets.length, workbookCellObjects: 0,
    compressedArchiveBytes: outputBytes, maxInputRows, maxPendingChunks: 1, largestXmlChunkBytes,
    peakLinkPositionBytes, peakTrackedBufferBytes: outputBytes * 2 + largestXmlChunkBytes * 3 + peakLinkPositionBytes,
    peakDefinition: 'Conservative explicit compressed chunks + Blob copy + bounded XML chunks + link row IDs; excludes native compression and JS strings/objects. Not process RAM.' });
  const sizeCheck = extra => { if (outputBytes + extra > maxBytes) throw new Error('קובץ Excel גדול ממגבלת השמירה. יש לבחור פחות מאגרים או לצמצם את תוצאות הייצוא.'); };
  function xml(value) {
    return String(value).replace(/_x[0-9a-f]{4}_/gi, token => '_x005F_' + token.slice(1))
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, char => `_x${char.charCodeAt(0).toString(16).padStart(4, '0').toUpperCase()}_`)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
  }
  function column(index) { let name = ''; do { name = String.fromCharCode(65 + index % 26) + name; index = Math.floor(index / 26) - 1; } while (index >= 0); return name; }
  function entry(name) {
    if (files.length >= 65535) throw new Error('Excel ZIP contains too many sheets');
    const file = { name, chunks: [], bytes: 0, rawBytes: 0, crc: 0xffffffff, method: 0, error: null, writer: null, reader: null, pump: null };
    files.push(file);
    const retain = bytes => { sizeCheck(bytes.byteLength); file.chunks.push(bytes); file.bytes += bytes.byteLength; outputBytes += bytes.byteLength; };
    try {
      if (typeof CompressionStream === 'function') {
        const compression = new CompressionStream('deflate-raw'); file.method = 8;
        file.writer = compression.writable.getWriter(); file.reader = compression.readable.getReader();
        file.pump = (async () => {
          try { while (true) { const next = await file.reader.read(); if (next.done) break; retain(next.value); } }
          catch (error) { file.error = error; try { await file.reader.cancel(error); } catch (_) {} }
          finally { file.reader.releaseLock(); }
        })();
      }
    } catch (_) { file.method = 0; file.writer = null; }
    file.write = async bytes => {
      if (file.error) throw file.error;
      file.rawBytes += bytes.byteLength;
      if (file.rawBytes > 0xffffffff) throw new Error('Excel ZIP entry exceeds its format limit');
      for (const byte of bytes) file.crc = CRC[(file.crc ^ byte) & 255] ^ (file.crc >>> 8);
      if (file.writer) await file.writer.write(bytes); else retain(bytes);
      if (file.error) throw file.error;
    };
    file.close = async () => { if (file.writer) { await file.writer.close(); await file.pump; } if (file.error) throw file.error; file.crc = (~file.crc) >>> 0; };
    return file;
  }
  async function text(file, value) {
    for (let start = 0; start < value.length;) {
      let end = Math.min(start + 16384, value.length);
      if (end < value.length && /[\ud800-\udbff]/.test(value[end - 1])) end--;
      const bytes = encoder.encode(value.slice(start, end)); largestXmlChunkBytes = Math.max(largestXmlChunkBytes, bytes.byteLength);
      await file.write(bytes); start = end;
    }
  }
  async function smallFile(name, content) { const file = entry(name); await text(file, content); await file.close(); }
  function rowXml(values, row) {
    const cells = [];
    for (let c = 0; c < values.length; c++) {
      const value = values[c]; if (value === null || value === undefined) continue;
      const address = column(c) + row;
      if (typeof value === 'number' && Number.isFinite(value)) cells.push(`<c r="${address}"><v>${value}</v></c>`);
      else if (typeof value === 'boolean') cells.push(`<c r="${address}" t="b"><v>${value ? 1 : 0}</v></c>`);
      else {
        const string = String(value);
        if (string.length > 32767) throw new Error('תא בקובץ Excel חורג ממגבלת 32,767 התווים. יש לקצר את הערך לפני הייצוא.');
        cells.push(`<c r="${address}" t="inlineStr"><is><t xml:space="preserve">${xml(string)}</t></is></c>`);
      }
    }
    return `<row r="${row}">${cells.join('')}</row>`;
  }
  async function newSheet() {
    const number = sheets.length + 1, suffix = number > 1 ? ` (${number})` : '';
    const name = String(options.sheetName || 'קטלוג ספרים').slice(0, 31 - suffix.length) + suffix;
    if (/[:\\/?*\[\]]/.test(name)) throw new Error('Invalid Excel sheet name');
    const file = entry(`xl/worksheets/sheet${number}.xml`), relationships = entry(`xl/worksheets/_rels/sheet${number}.xml.rels`);
    sheet = { number, name, file, relationships, row: 1, links: [], linkCount: 0 }; sheets.push({ number, name });
    await text(relationships, `${XML}<Relationships xmlns="${PACKAGE_REL}">`);
    const cols = headers.map((header, i) => { const width = (header === 'קישור לפתיחה' ? 42 : Math.max(12, Math.min(45, String(header || '').length + 8))) + 0.7109375; return `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`; }).join('');
    await text(file, `${XML}<worksheet xmlns="${MAIN}" xmlns:r="${REL}"><sheetViews><sheetView workbookViewId="0" rightToLeft="1" showGridLines="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView></sheetViews><sheetFormatPr defaultRowHeight="15"/><cols>${cols}</cols><sheetData>${rowXml(headers, 1)}`);
  }
  async function closeSheet() {
    await text(sheet.file, '</sheetData>');
    if (sheet.linkCount) {
      await text(sheet.file, '<hyperlinks>');
      for (let i = 0; i < sheet.linkCount; i++) {
        const row = sheet.links[Math.floor(i / 4096)][i % 4096];
        await text(sheet.file, `<hyperlink ref="${column(linkColumn)}${row}" r:id="rId${i + 1}" tooltip="פתיחת הספר"/>`);
      }
      await text(sheet.file, '</hyperlinks>');
    }
    await text(sheet.file, '</worksheet>'); await sheet.file.close();
    await text(sheet.relationships, '</Relationships>'); await sheet.relationships.close();
    sheet.links.length = 0; linkPositionBytes = 0;
  }
  async function start() { if (started) throw new Error('Excel writer already started'); started = true; await newSheet(); }
  async function addRows(values) {
    if (!started || finished || values.length > 1000) throw new Error('Invalid Excel writer chunk');
    maxInputRows = Math.max(maxInputRows, values.length);
    for (const row of values) {
      if (sheet.row >= maxSheetRows) { await closeSheet(); await newSheet(); }
      sheet.row++; rows++;
      await text(sheet.file, rowXml(row, sheet.row));
      const target = row[linkColumn];
      if (linkColumn >= 0 && target && /^https?:\/\//i.test(String(target))) {
        if (sheet.linkCount % 4096 === 0) { sheet.links.push(new Uint32Array(4096)); linkPositionBytes += 16384; peakLinkPositionBytes = Math.max(peakLinkPositionBytes, linkPositionBytes); }
        sheet.links[Math.floor(sheet.linkCount / 4096)][sheet.linkCount % 4096] = sheet.row; sheet.linkCount++;
        await text(sheet.relationships, `<Relationship Id="rId${sheet.linkCount}" Type="${REL}/hyperlink" Target="${xml(target)}" TargetMode="External"/>`);
      }
    }
    return rows;
  }
  function zipBlob() {
    const parts = [], central = []; let offset = 0, centralSize = 0;
    for (const file of files) {
      const name = encoder.encode(file.name), local = new Uint8Array(30 + name.length), lv = new DataView(local.buffer);
      lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0x800, true); lv.setUint16(8, file.method, true);
      lv.setUint32(14, file.crc, true); lv.setUint32(18, file.bytes, true); lv.setUint32(22, file.rawBytes, true); lv.setUint16(26, name.length, true); local.set(name, 30);
      const directory = new Uint8Array(46 + name.length), dv = new DataView(directory.buffer);
      dv.setUint32(0, 0x02014b50, true); dv.setUint16(4, 20, true); dv.setUint16(6, 20, true); dv.setUint16(8, 0x800, true); dv.setUint16(10, file.method, true);
      dv.setUint32(16, file.crc, true); dv.setUint32(20, file.bytes, true); dv.setUint32(24, file.rawBytes, true); dv.setUint16(28, name.length, true); dv.setUint32(42, offset, true); directory.set(name, 46);
      parts.push(local); for (const chunk of file.chunks) parts.push(chunk);
      central.push(directory); centralSize += directory.length; offset += local.length + file.bytes;
    }
    if (files.length > 65535 || offset + centralSize + 22 > maxBytes) throw new Error('קובץ Excel גדול ממגבלת השמירה; יש לצמצם את הבחירה.');
    const end = new Uint8Array(22), ev = new DataView(end.buffer);
    ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, files.length, true); ev.setUint16(10, files.length, true); ev.setUint32(12, centralSize, true); ev.setUint32(16, offset, true);
    for (const item of central) parts.push(item); parts.push(end);
    return new Blob(parts, { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
  }
  async function finish() {
    if (!started || finished) throw new Error('Excel writer already finished'); finished = true; await closeSheet();
    await smallFile('[Content_Types].xml', `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets.map(s => `<Override PartName="/xl/worksheets/sheet${s.number}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}</Types>`);
    await smallFile('_rels/.rels', `${XML}<Relationships xmlns="${PACKAGE_REL}"><Relationship Id="rId1" Type="${REL}/officeDocument" Target="xl/workbook.xml"/></Relationships>`);
    await smallFile('xl/workbook.xml', `${XML}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><bookViews><workbookView/></bookViews><sheets>${sheets.map(s => `<sheet name="${xml(s.name)}" sheetId="${s.number}" r:id="rId${s.number}"/>`).join('')}</sheets></workbook>`);
    await smallFile('xl/_rels/workbook.xml.rels', `${XML}<Relationships xmlns="${PACKAGE_REL}">${sheets.map(s => `<Relationship Id="rId${s.number}" Type="${REL}/worksheet" Target="worksheets/sheet${s.number}.xml"/>`).join('')}<Relationship Id="styles" Type="${REL}/styles" Target="styles.xml"/></Relationships>`);
    await smallFile('xl/styles.xml', `${XML}<styleSheet xmlns="${MAIN}"><fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs><cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`);
    const blob = zipBlob(), metrics = { ...profile(), outputBlobBytes: blob.size };
    for (const file of files) file.chunks.length = 0;
    files.length = 0; sheet = null;
    return { blob, profile: metrics };
  }
  return { start, addRows, finish, profile };
};
