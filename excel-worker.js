/* Lazy worker factory. Loaded as a classic script so file:// WebViews do not
 * require fetch(file:) or importScripts(file:). SheetJS is evaluated only in
 * the Blob worker created by script.js. */
globalThis.BookCatalogExcelWorkerMain = function bookCatalogExcelWorkerMain() {
  'use strict';
  const MAX_IMPORT_ROWS = 256;
  let operationId = null;
  let workbook = null;
  let worksheet = null;
  let exportRows = 0;
  let linkColumn = -1;
  let importSheet = 0;
  let importCursor = 0;
  let importRange = null;
  let importHeaders = null;
  let importRawHeaders = null;
  let importRowOffset = 0;
  let mode = '';
  let busy = false;

  function release() {
    workbook = null;
    worksheet = null;
    importRange = null;
    importHeaders = null;
    importRawHeaders = null;
    mode = '';
  }

  function reply(request, type, extra = {}, transfer = []) {
    self.postMessage({ operationId: request.operationId, requestId: request.requestId, type, ...extra }, transfer);
  }

  function u16(b,o){return b[o]|(b[o+1]<<8);} function u32(b,o){return (b[o]|(b[o+1]<<8)|(b[o+2]<<16)|(b[o+3]<<24))>>>0;}
  function w16(b,o,v){b[o]=v&255;b[o+1]=(v>>>8)&255;} function w32(b,o,v){b[o]=v&255;b[o+1]=(v>>>8)&255;b[o+2]=(v>>>16)&255;b[o+3]=(v>>>24)&255;}
  function crc32(bytes){let crc=0xffffffff;for(let i=0;i<bytes.length;i+=1){crc^=bytes[i];for(let bit=0;bit<8;bit+=1)crc=(crc>>>1)^((crc&1)?0xedb88320:0);}return(~crc)>>>0;}
  function readZipEntries(bytes){let eocd=-1;for(let i=bytes.length-22;i>=0;i-=1){if(u32(bytes,i)===0x06054b50){eocd=i;break;}}if(eocd<0)throw new Error('קובץ Excel אינו ZIP תקין');const count=u16(bytes,eocd+10),centralOffset=u32(bytes,eocd+16);let cursor=centralOffset;const entries=[];for(let i=0;i<count;i+=1){if(u32(bytes,cursor)!==0x02014b50)throw new Error('מבנה Excel פנימי לא תקין');const nlen=u16(bytes,cursor+28),xlen=u16(bytes,cursor+30),clen=u16(bytes,cursor+32),name=new TextDecoder().decode(bytes.slice(cursor+46,cursor+46+nlen)),localOffset=u32(bytes,cursor+42),dn=u16(bytes,localOffset+26),de=u16(bytes,localOffset+28);entries.push({name,flags:u16(bytes,cursor+8),method:u16(bytes,cursor+10),crc:u32(bytes,cursor+16),compressedSize:u32(bytes,cursor+20),size:u32(bytes,cursor+24),versionNeeded:u16(bytes,cursor+6),centralOffset:cursor,localOffset,dataOffset:localOffset+30+dn+de});cursor+=46+nlen+xlen+clen;}return entries;}
  async function unzipEntry(bytes,name){const entry=readZipEntries(bytes).find(e=>e.name===name);if(!entry)throw new Error(`קובץ Excel פנימי חסר: ${name}`);const data=bytes.subarray(entry.dataOffset,entry.dataOffset+entry.compressedSize);if(entry.method===0)return data;if(entry.method!==8||typeof DecompressionStream==='undefined')throw new Error(`לא ניתן לעבד את קובץ Excel הפנימי: ${name}`);return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());}
  async function deflate(bytes){if(typeof CompressionStream==='undefined')return bytes;return new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());}
  async function rebuildZipCompressed(bytes,replacements){const entries=readZipEntries(bytes),chunks=[];let offset=0;for(const entry of entries){const replacement=replacements[entry.name];let local,meta;const nameBytes=new TextEncoder().encode(entry.name);if(replacement instanceof Uint8Array){const compressed=await deflate(replacement),useCompressed=compressed.length<replacement.length,data=useCompressed?compressed:replacement;local=new Uint8Array(30+nameBytes.length+data.length);w32(local,0,0x04034b50);w16(local,4,20);w16(local,6,0);w16(local,8,useCompressed?8:0);w16(local,10,0);w16(local,12,0);const crc=crc32(replacement);w32(local,14,crc);w32(local,18,data.length);w32(local,22,replacement.length);w16(local,26,nameBytes.length);w16(local,28,0);local.set(nameBytes,30);local.set(data,30+nameBytes.length);meta={method:useCompressed?8:0,crc,compressedSize:data.length,size:replacement.length};}else{local=bytes.subarray(entry.localOffset,entry.dataOffset+entry.compressedSize);w16(local,6,u16(local,6)&~0x0008);w32(local,14,entry.crc);w32(local,18,entry.compressedSize);w32(local,22,entry.size);meta={method:entry.method,crc:entry.crc,compressedSize:entry.compressedSize,size:entry.size};}chunks.push({local,offset,entry,meta});offset+=local.length;}const centralParts=[];let centralSize=0;for(const item of chunks){const{entry,meta}=item,nameBytes=new TextEncoder().encode(entry.name),header=bytes.slice(entry.centralOffset,entry.centralOffset+46);w16(header,8,entry.flags&~0x0008);w16(header,10,meta.method);w32(header,16,meta.crc);w32(header,20,meta.compressedSize);w32(header,24,meta.size);w16(header,28,nameBytes.length);w16(header,30,0);w16(header,32,0);w32(header,42,item.offset);const part=new Uint8Array(46+nameBytes.length);part.set(header);part.set(nameBytes,46);centralParts.push(part);centralSize+=part.length;}const out=new Uint8Array(offset+centralSize+22);let cursor=0;chunks.forEach(item=>{out.set(item.local,cursor);cursor+=item.local.length;});const centralOffset=cursor;centralParts.forEach(part=>{out.set(part,cursor);cursor+=part.length;});w32(out,cursor,0x06054b50);w16(out,cursor+4,0);w16(out,cursor+6,0);w16(out,cursor+8,entries.length);w16(out,cursor+10,entries.length);w32(out,cursor+12,centralSize);w32(out,cursor+16,centralOffset);w16(out,cursor+20,0);return out;}

  // Only the view XML needs a patch. Preserve every other ZIP entry, including
  // styles.xml, byte-for-byte instead of decompressing and compressing it again.
  async function freezeHeader(bytes) {
    const path = 'xl/worksheets/sheet1.xml';
    const xml = new TextDecoder().decode(await unzipEntry(bytes, path));
    const patched = xml.replace(/<sheetView([^>]*)\/>/, '<sheetView$1 showGridLines="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/></sheetView>');
    if (patched === xml) return bytes;
    return rebuildZipCompressed(bytes, { [path]: new TextEncoder().encode(patched) });
  }

  function startExport(data) {
    const headers = Array.isArray(data.headers) ? data.headers : [];
    workbook = XLSX.utils.book_new();
    worksheet = XLSX.utils.aoa_to_sheet([headers]);
    worksheet['!cols'] = headers.map(header => ({ wch: header === 'קישור לפתיחה' ? 42 : Math.max(12, Math.min(45, String(header || '').length + 8)) }));
    XLSX.utils.book_append_sheet(workbook, worksheet, String(data.sheetName || 'קטלוג ספרים').slice(0, 31));
    exportRows = 1;
    linkColumn = Number(data.linkColumn);
    mode = 'export';
  }

  function addExportRows(data) {
    const rows = Array.isArray(data.rows) ? data.rows : [];
    if (rows.length > 1000) throw new Error('Excel chunk is too large');
    XLSX.utils.sheet_add_aoa(worksheet, rows, { origin: { r: exportRows, c: 0 } });
    if (linkColumn >= 0) {
      for (let i = 0; i < rows.length; i += 1) {
        const target = rows[i][linkColumn];
        if (!target || !/^https?:\/\//i.test(String(target))) continue;
        const address = XLSX.utils.encode_cell({ r: exportRows + i, c: linkColumn });
        if (worksheet[address]) worksheet[address].l = { Target: target, Tooltip: 'פתיחת הספר' };
      }
    }
    exportRows += rows.length;
    return exportRows - 1;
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
    if (!importRange && !prepareImportSheet()) { release(); return { done: true }; }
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
    return { done: false, rows, sheetName, rowOffset, headers: headers || [] };
  }

  self.onmessage = async event => {
    const data = event.data || {};
    if (busy) { reply(data, 'error', { message: 'Excel worker already has a pending request' }); return; }
    if (operationId !== null && operationId !== data.operationId) return;
    operationId = data.operationId;
    busy = true;
    try {
      if (data.type === 'start' && !mode) {
        startExport(data);
        reply(data, 'ready');
      } else if (data.type === 'rows' && mode === 'export') {
        reply(data, 'ack', { done: addExportRows(data) });
      } else if (data.type === 'finish' && mode === 'export') {
        workbook.Workbook = { ...(workbook.Workbook || {}), Views: [{ RTL: true }] };
        let bytes = new Uint8Array(XLSX.write(workbook, { bookType: 'xlsx', type: 'array', compression: true, bookSST: false }));
        release();
        bytes = await freezeHeader(bytes);
        reply(data, 'done', { buffer: bytes.buffer, size: bytes.byteLength }, [bytes.buffer]);
      } else if (data.type === 'import' && !mode) {
        workbook = XLSX.read(data.buffer, { type: 'array', raw: false, cellDates: false });
        data.buffer = null;
        importSheet = 0;
        mode = 'import';
        reply(data, 'ready');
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
