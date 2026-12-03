/* Keyset paging with completion proof, bounded pages, and record reuse. */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.BookCatalogSourcePages = api; if (root.BookCatalogRuntime) root.BookCatalogRuntime.pages = api; }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  function estimatePageBytes(rows) {
    let bytes = 32;
    for (const row of rows) {
      bytes += 96;
      for (const value of Object.values(row || {})) {
        if (typeof value === 'string') bytes += value.length * 2 + 24;
        else if (Array.isArray(value)) for (const item of value) bytes += typeof item === 'string' ? item.length * 2 + 24 : 64;
        else bytes += 16;
      }
    }
    return bytes;
  }
  function nextLimit(limit, bytes, elapsedMs) {
    // The external catalogue bridge limits each response to 256 KiB.
    // Keep a buffer for JSON/bridge overhead instead of retrying oversized pages.
    if (bytes > 192 * 1024 || elapsedMs > 2000) return Math.max(25, Math.floor(limit / 2));
    if (bytes < 128 * 1024 && elapsedMs < 500) return Math.min(500, Math.ceil(limit * 1.5));
    return limit;
  }
  async function load({ provider, queryPage, queryMaximum, normalize, previous = [], identity, equals,
    isTooLarge = () => false, isCurrent = () => true, checkpoint = () => Promise.resolve(),
    onProgress = () => {}, onPage = () => {}, now = () => performance.now() }) {
    const books = [], old = new Map();
    for (let i = 0; i < previous.length; i++) {
      old.set(identity(previous[i]), previous[i]);
      if ((i + 1) % 1024 === 0) await checkpoint();
    }
    let cursor = -1, limit = 250, confirmedMax = null, page = 0;
    const fail = (suffix, message) => Object.assign(new Error(message), { code: provider + '_' + suffix });
    const assertCurrent = () => { if (!isCurrent()) throw Object.assign(new Error('Catalogue paging cancelled'), { name: 'AbortError' }); };
    while (true) {
      assertCurrent(); if (page % 10 === 0) onProgress(books.length);
      const startedAt = now(), requestedLimit = limit;
      let payload;
      try { payload = await queryPage(cursor, requestedLimit); }
      catch (error) {
        if (!error?.requestPending && requestedLimit > 25 && isTooLarge(error)) { limit = Math.max(25, Math.floor(requestedLimit / 2)); continue; }
        throw error;
      }
      assertCurrent();
      if (!Array.isArray(payload?.rows)) throw fail('invalid_page', 'המאגר לא החזיר עמוד ספרים תקין');
      const rows = payload.rows;
      if (rows.length > requestedLimit) throw fail('page_limit_exceeded', 'המאגר החזיר יותר רשומות מגודל העמוד המבוקש');
      const elapsedMs = now() - startedAt, bytes = estimatePageBytes(rows);
      onPage({ provider, page, rows: rows.length, estimatedBytes: bytes, elapsedMs, limit: requestedLimit });
      if (!rows.length) {
        if (confirmedMax !== null && confirmedMax > cursor) throw fail('incomplete_paging', 'הטעינה הסתיימה לפני סוף המאגר');
        break;
      }
      let checkpointDeadline = now() + 8;
      for (let i = 0; i < rows.length; i++) {
        const rawId = rows[i]?.id, id = rawId === null || rawId === undefined || rawId === '' ? NaN : Number(rawId);
        if (!Number.isSafeInteger(id) || id <= cursor) throw fail('invalid_page_cursor', 'מזהי הספרים אינם מתקדמים באופן תקין');
        cursor = id;
        const fresh = normalize(rows[i]), saved = old.get(identity(fresh));
        books.push(saved && equals(saved, fresh) ? saved : fresh);
        // Yield when parsing actually costs a frame, not on every small batch.
        if ((i + 1) % 64 === 0 && now() >= checkpointDeadline) {
          await checkpoint(); assertCurrent(); checkpointDeadline = now() + 8;
        }
      }
      await checkpoint(); assertCurrent();
      if (rows.length < requestedLimit) {
        let maximum;
        try { maximum = await queryMaximum(); }
        catch (error) {
          if (error?.requestPending) throw error;
          throw fail('completion_check_failed', 'לא ניתן לאמת את סוף המאגר: ' + String(error?.message || error));
        }
        assertCurrent();
        const rawId = maximum?.rows?.[0]?.id;
        const maxId = rawId === null || rawId === undefined || rawId === '' ? NaN : Number(rawId);
        if (!Number.isSafeInteger(maxId)) throw fail('completion_check_invalid', 'בדיקת סוף המאגר לא החזירה מזהה תקין');
        confirmedMax = maxId;
        if (maxId <= cursor) break;
      }
      limit = nextLimit(requestedLimit, bytes, elapsedMs); page++;
    }
    return books;
  }
  return { load, estimatePageBytes, nextLimit };
});
