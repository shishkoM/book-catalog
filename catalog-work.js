/* Cooperative work ownership and a shared budget for disposable catalogue data. */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else { root.BookCatalogWork = api; if (root.BookCatalogRuntime) root.BookCatalogRuntime.work = api; }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const abortError = message => Object.assign(new Error(message || 'Catalogue task cancelled'), { name: 'AbortError' });

  function createScheduler({ sliceMs = 8, interactionMs = 200, maxRetained = 2,
    now = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    const jobs = new Map();
    let active = null, admitted = 0, optionalAdmitted = 0, suspended = false, disposed = false;
    let idleUntil = 0, timer = null, turn = 0, peakRetained = 0, completed = 0, cancelled = 0, checkpoints = 0;
    const alive = job => !job.controller.signal.aborted && (!job.isCurrent || job.isCurrent());
    function schedule(wait = 0) {
      if (disposed) return;
      if (timer !== null) { if (wait) return; clearTimer(timer); }
      timer = setTimer(() => { timer = null; pump(); }, wait);
    }
    function finish(job, error, value) {
      if (job.finished) return;
      job.finished = true;
      if (active === job) active = null;
      if (job.started) { admitted--; if (job.optional) optionalAdmitted--; }
      jobs.delete(job.key);
      job.controller.signal.removeEventListener('abort', job.onAbort);
      if (error) { if (error.name === 'AbortError') cancelled++; job.reject(error); }
      else { completed++; job.resolve(value); }
      schedule();
    }
    function pump() {
      if (disposed || active) return;
      const time = now();
      let blockedUntil = Infinity;
      const candidates = [];
      for (const job of jobs.values()) {
        if (job.finished) continue;
        if (!alive(job)) {
          // An admitted task owns buffers and pinned cache leases. Reject its
          // suspended continuation (or IO wait), not merely the public promise.
          // Only the work's finally block can release those resources.
          if (!job.controller.signal.aborted) job.controller.abort();
          continue;
        }
        if (job.status === 'running' || job.status === 'waiting') continue;
        if (job.optional && (suspended || time < idleUntil)) {
          if (!suspended) blockedUntil = Math.min(blockedUntil, idleUntil);
          continue;
        }
        if (!job.started && (admitted >= maxRetained || (job.optional && optionalAdmitted >= 1))) continue;
        candidates.push(job);
      }
      candidates.sort((a, b) => a.priority - b.priority || a.turn - b.turn);
      const job = candidates[0];
      if (!job) { if (Number.isFinite(blockedUntil)) schedule(Math.max(1, blockedUntil - time)); return; }
      active = job; job.status = 'running'; job.sliceStarted = now();
      if (job.resume) { const resume = job.resume; job.resume = null; resume.resolve(); return; }
      job.started = true; admitted++; if (job.optional) optionalAdmitted++;
      peakRetained = Math.max(peakRetained, admitted);
      const context = {
        key: job.key, signal: job.controller.signal,
        isCurrent: () => alive(job),
        async checkpoint(force = true) {
          if (!alive(job)) throw abortError();
          if (!force && now() - job.sliceStarted < sliceMs && !(job.optional && (suspended || now() < idleUntil))) return;
          checkpoints++;
          await new Promise((resolve, reject) => {
            job.resume = { resolve, reject }; job.status = 'paused'; job.turn = ++turn;
            if (active === job) active = null;
            schedule();
          });
          if (!alive(job)) throw abortError();
        },
        async wait(promise) {
          if (!alive(job)) throw abortError();
          // Worker/IO time owns its buffers but does not own the CPU turn.
          // Resume through the same priority queue before processing its result.
          job.status = 'waiting';
          if (active === job) active = null;
          schedule();
          let value, error;
          try {
            value = await consumer(Promise.resolve(promise), job.controller.signal);
          } catch (caught) { error = caught; }
          if (!alive(job)) throw abortError();
          await new Promise((resolve, reject) => {
            job.resume = { resolve, reject }; job.status = 'paused'; job.turn = ++turn; schedule();
          });
          if (!alive(job)) throw abortError();
          if (error) throw error;
          return value;
        },
        // Explicit token propagation is required for a nested phase. A global
        // "current task" would incorrectly admit unrelated asynchronous callers.
        run(_key, work) { return work(context); }
      };
      job.context = context;
      Promise.resolve().then(() => job.work(context)).then(
        value => finish(job, null, value), error => finish(job, error)
      );
    }
    function consumer(promise, signal) {
      if (!signal) return promise;
      if (signal.aborted) return Promise.reject(abortError());
      return new Promise((resolve, reject) => {
        const onAbort = () => { signal.removeEventListener('abort', onAbort); reject(abortError()); };
        signal.addEventListener('abort', onAbort, { once: true });
        promise.then(value => { signal.removeEventListener('abort', onAbort); resolve(value); },
          error => { signal.removeEventListener('abort', onAbort); reject(error); });
      });
    }
    return {
      run(key, work, options = {}) {
        if (disposed) return Promise.reject(abortError('Scheduler disposed'));
        if (options.task) return options.task.run(key, work);
        let job = jobs.get(key);
        if (!job) {
          const controller = new AbortController();
          job = { key, work, controller, optional: options.optional === true,
            priority: options.priority ?? (options.optional ? 100 : 10), isCurrent: options.isCurrent,
            started: false, finished: false, status: 'queued', turn: ++turn, resume: null };
          job.promise = new Promise((resolve, reject) => { job.resolve = resolve; job.reject = reject; });
          job.onAbort = () => {
            if (job.resume) { const resume = job.resume; job.resume = null; resume.reject(abortError()); }
            if (!job.started) finish(job, abortError());
            schedule();
          };
          controller.signal.addEventListener('abort', job.onAbort, { once: true });
          jobs.set(key, job); schedule();
        }
        // Cancelling one search consumer must not starve a shared build.
        return consumer(job.promise, options.signal);
      },
      promote(key, priority = 10) {
        const job = jobs.get(key); if (!job || job.finished) return false;
        job.priority = Math.min(job.priority, priority);
        if (job.optional) { job.optional = false; if (job.started) optionalAdmitted--; }
        schedule(); return true;
      },
      interact() { idleUntil = now() + interactionMs; schedule(); },
      suspend(value = true) { suspended = value; schedule(); },
      cancel(key) { jobs.get(key)?.controller.abort(); },
      cancelWhere(predicate) { for (const job of jobs.values()) if (predicate(job.key)) job.controller.abort(); },
      dispose() {
        disposed = true; if (timer !== null) clearTimer(timer); timer = null;
        for (const job of [...jobs.values()]) {
          job.controller.abort();
          if (job.resume) { job.resume.reject(abortError()); job.resume = null; }
          finish(job, abortError('Scheduler disposed'));
        }
      },
      stats() { return { queued: [...jobs.values()].filter(j => !j.started).length, retained: admitted,
        running: active ? 1 : 0, peakRetained, completed, cancelled, checkpoints, suspended,
        pendingTimer: timer !== null, maxRetained, sliceMs }; }
    };
  }

  function createMemoryBudget({ maxBytes = 128 * 1024 * 1024, maxEntries = 20000 } = {}) {
    const values = new Map(), leases = new Map();
    let first = null, last = null, bytes = 0, entries = 0, evictions = 0, peakBytes = 0, trimming = false;
    const unlink = item => {
      if (item.previous) item.previous.next = item.next; else first = item.next;
      if (item.next) item.next.previous = item.previous; else last = item.previous;
    };
    const append = item => {
      item.previous = last; item.next = null;
      if (last) last.next = item; else first = item;
      last = item;
    };
    const pinned = item => (leases.get(item.key) || 0) > 0 || Boolean(item.isPinned?.());
    function remove(key, evict = false) {
      const item = values.get(key); if (!item) return false;
      values.delete(key); unlink(item); bytes -= item.bytes; entries -= item.entries;
      if (evict) { evictions++; item.evict?.(); }
      return true;
    }
    function trim() {
      if (trimming) return;
      trimming = true;
      try {
        let item = first;
        while ((bytes > maxBytes || entries > maxEntries) && item) {
          const next = item.next;
          if (!pinned(item)) remove(item.key, true);
          item = next;
        }
      } finally { trimming = false; }
    }
    return {
      // Export category/size/pin facts only; omit book or query content.
      describe(limit = 20) { return [...values.values()].map(item => ({ category: String(item.key).split(':').slice(0, 2).join(':'), bytes: item.bytes, entries: item.entries, pinned: pinned(item) }))
        .sort((a, b) => b.bytes - a.bytes).slice(0, limit); },
      track(key, options) {
        remove(key);
        const item = { key, bytes: Math.max(0, Number(options.bytes) || 0),
          entries: Math.max(0, Number(options.entries ?? 1) || 0), evict: options.evict, isPinned: options.isPinned };
        values.set(key, item); append(item); bytes += item.bytes; entries += item.entries;
        peakBytes = Math.max(peakBytes, bytes); trim(); return values.has(key);
      },
      touch(key) { const item = values.get(key); if (item && item !== last) { unlink(item); append(item); } },
      pin(key) {
        leases.set(key, (leases.get(key) || 0) + 1); let released = false;
        return () => { if (released) return; released = true; const count = (leases.get(key) || 1) - 1;
          if (count) leases.set(key, count); else leases.delete(key); trim(); };
      },
      remove: key => remove(key), trim,
      clear() { for (const key of [...values.keys()]) remove(key, true); },
      stats() { let pinnedBytes = 0; for (const item of values.values()) if (pinned(item)) pinnedBytes += item.bytes;
        return { bytes, entries, owners: values.size, maxBytes, maxEntries, pinnedBytes,
          overBudget: bytes > maxBytes || entries > maxEntries, evictions, peakBytes }; }
    };
  }

  async function estimateBytes(value, { checkpoint = () => Promise.resolve(), isBook = item =>
    item && typeof item === 'object' && typeof item.title === 'string' && ('id' in item || 'bookUid' in item || 'uid' in item) } = {}) {
    const seen = new WeakSet(), stack = [[value][Symbol.iterator]()];
    let bytes = 0, processed = 0, deadline = Date.now() + 8;
    while (stack.length) {
      if (++processed % 256 === 0 && Date.now() >= deadline) { await checkpoint(); deadline = Date.now() + 8; }
      const next = stack[stack.length - 1].next();
      if (next.done) { stack.pop(); continue; }
      const item = next.value;
      if (typeof item === 'string') { bytes += item.length * 2 + 24; continue; }
      if (!item || typeof item !== 'object') { bytes += 8; continue; }
      if (seen.has(item)) continue;
      seen.add(item);
      if (ArrayBuffer.isView(item)) { bytes += 64; stack.push([item.buffer][Symbol.iterator]()); }
      else if (item instanceof ArrayBuffer) bytes += item.byteLength + 48;
      else if (isBook(item)) bytes += 8; // catalogue payload has a different owner
      else if (item instanceof Map) { bytes += 64 + item.size * 48; stack.push((function* () { for (const [key, child] of item) { yield key; yield child; } })()); }
      else if (item instanceof Set) { bytes += 64 + item.size * 24; stack.push(item.values()); }
      else if (Array.isArray(item)) { bytes += 32 + item.length * 8; stack.push(item.values()); }
      else { bytes += 64; stack.push((function* () { for (const key in item) if (Object.prototype.hasOwnProperty.call(item, key)) { bytes += key.length * 2 + 16; yield item[key]; } })()); }
    }
    return bytes;
  }
  return { createScheduler, createMemoryBudget, estimateBytes, abortError };
});
