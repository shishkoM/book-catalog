/* Small runtime utilities shared by the catalogue and its regression tests. */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BookCatalogRuntime = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // Store detached records, never references to a catalogue or a workbook.
  // The byte budget is a conservative UTF-16 estimate, including entry overhead.
  function createDiagnosticBuffer({ maxEntries = 1500, maxBytes = 2 * 1024 * 1024, maxEventBytes = 16 * 1024 } = {}) {
    const slots = new Array(maxEntries);
    let start = 0, size = 0, bytes = 0, dropped = 0, sequence = 0;
    const evict = () => {
      bytes -= slots[start].bytes;
      slots[start] = undefined;
      start = (start + 1) % maxEntries;
      size -= 1;
      dropped += 1;
    };
    return {
      push(type, details = {}) {
        let record = { ...details, seq: ++sequence, time: new Date().toISOString(), epochMs: Date.now(), type };
        let json;
        try { json = JSON.stringify(record); }
        catch (_) { record = { seq: sequence, time: record.time, type, detailsUnavailable: true }; json = JSON.stringify(record); }
        if (json.length * 2 + 128 > maxEventBytes) {
          record = { seq: sequence, time: record.time, type, detailsTruncated: true };
          json = JSON.stringify(record);
        }
        const entryBytes = json.length * 2 + 128;
        if (entryBytes > maxBytes || maxEntries < 1) { dropped += 1; return; }
        while (size && (size >= maxEntries || bytes + entryBytes > maxBytes)) evict();
        slots[(start + size) % maxEntries] = { value: JSON.parse(json), bytes: entryBytes };
        size += 1; bytes += entryBytes;
      },
      rows() { return Array.from({ length: size }, (_, i) => slots[(start + i) % maxEntries].value); },
      clear() { slots.fill(undefined); start = size = bytes = dropped = sequence = 0; },
      stats() { return { entries: size, estimatedBytes: bytes, dropped, maxEntries, maxBytes }; }
    };
  }

  // A consumer deadline does not cancel SDK work. Keep the slot and identity
  // until the original promise settles, even after all consumers time out.
  function createRequestGate({ limit, name, timeoutMs }) {
    const pending = new Map();
    const idleWaiters = [];
    let peak = 0, started = 0, timeouts = 0;
    const pendingError = message => Object.assign(new Error(message), {
      code: 'catalog_request_pending', requestPending: true, retryable: false, source: name
    });
    function run(key, work, options = {}) {
      const timeout = options.timeoutMs ?? timeoutMs;
      let entry = pending.get(key);
      if (entry?.timedOut) return Promise.reject(pendingError(`${name}: הבקשה הקודמת עדיין פעילה במארח`));
      if (entry) return entry.consumer;
      if (pending.size >= limit) return Promise.reject(pendingError(`${name}: ממתין לסיום בקשות קודמות במארח`));
      entry = { timedOut: false, timer: null, consumer: null };
      pending.set(key, entry);
      peak = Math.max(peak, pending.size); started += 1;
      const actual = Promise.resolve().then(work);
      entry.consumer = new Promise((resolve, reject) => {
        if (timeout > 0) entry.timer = setTimeout(() => {
          entry.timedOut = true; timeouts += 1;
          reject(pendingError(options.message || `${name}: המארח לא השיב בזמן; הבקשה עדיין פעילה`));
        }, timeout);
        const settle = (complete, value) => {
          clearTimeout(entry.timer);
          if (pending.get(key) === entry) pending.delete(key);
          if (!pending.size) idleWaiters.splice(0).forEach(done => done());
          // An awaiting consumer may issue its next request immediately. Release
          // the settled operation before making that continuation runnable.
          complete(value);
        };
        actual.then(value => settle(resolve, value), error => settle(reject, error));
      });
      return entry.consumer;
    }
    return { run, idle: () => pending.size ? new Promise(resolve => idleWaiters.push(resolve)) : Promise.resolve(),
      stats: () => ({ name, limit, active: pending.size, timedOutActive: [...pending.values()].filter(entry => entry.timedOut).length, peak, started, timeouts }) };
  }

  // One active write and one latest pending snapshot. Superseded callers wait
  // for that latest snapshot; older writes can never commit after newer ones.
  function createLatestWriter(write) {
    let active = false, pending = null;
    const idleWaiters = [];
    async function drain() {
      if (active) return;
      active = true;
      try {
        while (pending) {
          const batch = pending; pending = null;
          try {
            const result = await write(batch.value);
            batch.waiters.forEach(waiter => waiter.resolve(result));
          } catch (error) { batch.waiters.forEach(waiter => waiter.reject(error)); }
        }
      } finally { active = false; idleWaiters.splice(0).forEach(resolve => resolve()); }
    }
    const enqueue = value => new Promise((resolve, reject) => {
      if (pending) { pending.value = value; pending.waiters.push({ resolve, reject }); }
      else pending = { value, waiters: [{ resolve, reject }] };
      void drain();
    });
    enqueue.idle = () => !active && !pending ? Promise.resolve() : new Promise(resolve => idleWaiters.push(resolve));
    return enqueue;
  }

  // Compare persisted values during a source refresh, never during startup or
  // a search. Metadata such as _detailsFetchedAt is deliberately included.
  function sameStoredValue(left, right) {
    if (left === right) return true;
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
    if (Array.isArray(left) !== Array.isArray(right)) return false;
    const keys = Object.keys(left);
    if (keys.length !== Object.keys(right).length) return false;
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
      const a = left[key], b = right[key];
      if (a !== b && !sameStoredValue(a, b)) return false;
    }
    return true;
  }

  async function reuseUnchangedBooks(previous, incoming, yieldToUi = () => Promise.resolve(), getIdentity = null) {
    if (previous === incoming) return previous;
    if (!Array.isArray(previous) || previous.length !== incoming.length) return incoming;
    // Saved postings are positional and intentionally validated by bookCount.
    // Keep the established physical order when a provider returns the same IDs
    // in a different order. This work happens at refresh commit, never at boot.
    if (getIdentity) {
      const byIdentity = new Map();
      for (let i = 0; i < incoming.length; i++) {
        const key = getIdentity(incoming[i]);
        if (!key || byIdentity.has(key)) { byIdentity.clear(); break; }
        byIdentity.set(key, incoming[i]);
        if ((i + 1) % 1000 === 0) await yieldToUi();
      }
      if (byIdentity.size === previous.length) {
        const ordered = new Array(previous.length);
        let matched = true;
        for (let i = 0; i < previous.length; i++) {
          const key = getIdentity(previous[i]);
          if (!byIdentity.has(key)) { matched = false; break; }
          ordered[i] = byIdentity.get(key); byIdentity.delete(key);
          if ((i + 1) % 1000 === 0) await yieldToUi();
        }
        if (matched) incoming = ordered;
      }
    }
    let unchanged = true;
    for (let i = 0; i < incoming.length; i++) {
      if (sameStoredValue(previous[i], incoming[i])) incoming[i] = previous[i];
      else unchanged = false;
      if ((i + 1) % 1000 === 0) await yieldToUi();
    }
    return unchanged ? previous : incoming;
  }

  // plugin.ready only signals SDK availability. Time two small round trips
  // through the actual host, not an idle callback inside Chromium alone.
  function createStartupWait({ probe, canStart = () => true, clock = () => performance.now(),
      schedule = setTimeout, unschedule = clearTimeout, elapsedMs = 0 }) {
    // The foreground may have already spent part of the grace period
    // reading a saved catalogue. Never skip either probe or shorten retries.
    let credit = canStart() && Number.isFinite(elapsedMs) ? Math.max(0, Math.min(750, elapsedMs)) : 0;
    let resolve, timer = null, active = false, settled = false, fast = 0, attempts = 0;
    const ready = new Promise(done => { resolve = done; });
    function finish(reason) {
      if (settled) return;
      settled = true;
      if (timer !== null) unschedule(timer);
      resolve(reason);
    }
    function resume() {
      if (settled || active || timer !== null || !canStart()) return;
      const delay = fast ? 350 : Math.min(2400, 750 * (1 + attempts));
      timer = schedule(check, delay - credit);
      credit = 0;
    }
    async function check() {
      timer = null;
      if (settled || !canStart()) { fast = 0; return; }
      active = true;
      const start = clock();
      let enabled;
      try { enabled = await probe(); }
      catch (_) { enabled = null; }
      active = false;
      if (settled) return;
      if (enabled === false) return finish('cancelled');
      if (!canStart()) { fast = 0; return; }
      attempts++;
      fast = enabled === true && clock() - start < 150 ? fast + 1 : 0;
      if (fast >= 2) return finish('responsive');
      // No permanent polling, and never force a heavy read into a busy host.
      if (attempts >= 8) return finish('busy');
      resume();
    }
    resume();
    return { ready, resume, now: () => finish('requested'), cancel: () => finish('cancelled') };
  }

  // A foreground action may precede the startup worker by several seconds.
  // Store just a timestamp, never a book, path, query or other user content.
  const foregroundReadKey = 'book-catalog:foreground-read-v1';
  function noteForegroundRead() {
    try { localStorage.setItem(foregroundReadKey, String(Date.now())); } catch (_) {}
  }
  function foregroundReadSince(started) {
    try {
      const at = Number(localStorage.getItem(foregroundReadKey));
      return at > 0 && at >= started - 15_000 && at <= Date.now();
    } catch (_) { return false; }
  }

  const api = { createDiagnosticBuffer, createRequestGate, createLatestWriter, sameStoredValue, reuseUnchangedBooks,
    createStartupWait, noteForegroundRead, foregroundReadSince };
  // Node regression harnesses load the same modules as the classic-script HTML.
  if (typeof module === 'object' && module.exports && typeof require === 'function') {
    for (const [key, file] of [['work', './catalog-work.js'], ['store', './catalog-store.js'], ['pages', './catalog-source-pages.js']]) {
      try { api[key] = require(file); } catch (error) { if (error.code !== 'MODULE_NOT_FOUND') throw error; }
    }
  }
  return api;
});
