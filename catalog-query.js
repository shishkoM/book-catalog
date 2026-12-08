/* Numeric posting operations. No catalogue records or DOM references are retained. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.BookCatalogQuery = api;
})(typeof globalThis === 'object' ? globalThis : this, function () {
  'use strict';
  const EMPTY = new Uint32Array(0), SLICE = 2048;
  function abortError(message = 'Search snapshot changed') { const error = new Error(message); error.name = 'AbortError'; return error; }
  class ScratchLimitError extends Error { constructor() { super('Numeric query scratch budget exceeded'); this.name = 'ScratchLimitError'; } }
  function createScratchPool({ maxRetainedBytes = 4 * 1024 * 1024, maxActiveBytes = 32 * 1024 * 1024 } = {}) {
    const free = [], active = new Map();
    let retainedBytes = 0, activeBytes = 0, peakActiveBytes = 0, reused = 0, allocated = 0;
    function take(length, owner) {
      if (!Number.isSafeInteger(length) || length < 0 || length > 0xffffffff) throw new RangeError('Invalid numeric scratch length');
      if (!length) return EMPTY;
      const bytes = length * 4;
      if (bytes > maxActiveBytes - activeBytes) throw new ScratchLimitError();
      let selected = -1;
      for (let i = 0; i < free.length; i++) if (free[i].byteLength >= bytes && free[i].byteLength <= bytes * 2 &&
          free[i].byteLength <= maxActiveBytes - activeBytes && (selected < 0 || free[i].byteLength < free[selected].byteLength)) selected = i;
      let buffer;
      if (selected >= 0) { buffer = free.splice(selected, 1)[0]; retainedBytes -= buffer.byteLength; reused++; }
      else { buffer = new ArrayBuffer(bytes); allocated++; }
      active.set(buffer, owner); activeBytes += buffer.byteLength; peakActiveBytes = Math.max(peakActiveBytes, activeBytes);
      return new Uint32Array(buffer, 0, length);
    }
    function release(array, owner) {
      const buffer = array?.buffer;
      if (!buffer || active.get(buffer) !== owner) return false;
      active.delete(buffer); activeBytes -= buffer.byteLength;
      if (buffer.byteLength <= maxRetainedBytes) {
        while (free.length && retainedBytes + buffer.byteLength > maxRetainedBytes) retainedBytes -= free.shift().byteLength;
        free.push(buffer); retainedBytes += buffer.byteLength;
      }
      return true;
    }
    return {
      session() {
        const owner = {}, held = new Set(); let closed = false;
        return {
          take(length) { if (closed) throw new Error('Closed query scratch session'); const array = take(length, owner); if (array.length) held.add(array); return array; },
          release(array) { if (!release(array, owner)) return false; for (const value of held) if (value.buffer === array.buffer) held.delete(value); return true; },
          close() { if (closed) return; closed = true; for (const array of held) release(array, owner); held.clear(); }
        };
      },
      trim() { free.length = 0; retainedBytes = 0; },
      stats() { return { retainedBytes, activeBytes, peakActiveBytes, reused, allocated, maxRetainedBytes, maxActiveBytes, retainedBuffers: free.length, activeBuffers: active.size }; }
    };
  }
  function contains(positions, value) {
    let low = 0, high = positions.length - 1;
    while (low <= high) { const mid = (low + high) >>> 1, found = positions[mid]; if (found === value) return true; if (found < value) low = mid + 1; else high = mid - 1; }
    return false;
  }
  function* intersect(lists, scratch) {
    if (!lists.length) return null;
    const ordered = lists.slice().sort((a, b) => a.length - b.length);
    if (!ordered[0].length) return EMPTY;
    if (ordered.length === 1) return ordered[0];
    const seed = ordered[0], output = scratch.take(seed.length);
    let current = seed, length = seed.length, work = 0;
    for (let j = 1; j < ordered.length && length; j++) {
      const other = ordered[j]; let count = 0;
      // Dense similarly sized postings are cheaper to merge sequentially than
      // performing a binary search for each value. Sparse seeds still use
      // binary lookup to avoid walking a catalogue-wide posting.
      if (other.length > length * 16) {
        for (let i = 0; i < length; i++) {
          const value = current[i];
          if (contains(other, value)) output[count++] = value;
          if (++work % SLICE === 0) yield;
        }
      } else {
        let i = 0, k = 0;
        while (i < length && k < other.length) {
          const a = current[i], b = other[k];
          if (a === b) { output[count++] = a; i++; k++; }
          else if (a < b) i++;
          else k++;
          if (++work % SLICE === 0) yield;
        }
      }
      current = output; length = count;
    }
    return output.subarray(0, length);
  }
  function* zero(array) { for (let offset = 0; offset < array.length; offset += SLICE) { array.fill(0, offset, Math.min(array.length, offset + SLICE)); if (offset + SLICE < array.length) yield; } }
  function* bitmapPositions(bits, universe, capacity, scratch) {
    const output = scratch.take(capacity); let count = 0;
    for (let word = 0; word < bits.length; word++) {
      let value = bits[word];
      while (value) { const bit = 31 - Math.clz32(value & -value), position = word * 32 + bit; if (position < universe) output[count++] = position; value = (value & (value - 1)) >>> 0; }
      if ((word + 1) % SLICE === 0) yield;
    }
    return output.subarray(0, count);
  }
  function* unique(values, universe, scratch) {
    if (!values.length) return EMPTY;
    if (values.length <= Math.min(2048, Math.max(64, Math.ceil(universe / 64)))) {
      const result = scratch.take(values.length); result.set(values); result.sort();
      let count = 0;
      for (let i = 0; i < result.length; i++) if (result[i] < universe && (!count || result[i] !== result[count - 1])) result[count++] = result[i];
      return result.subarray(0, count);
    }
    const bits = scratch.take(Math.ceil(universe / 32)); yield* zero(bits);
    for (let i = 0; i < values.length; i++) { const value = values[i]; if (value < universe) bits[value >>> 5] |= 1 << (value & 31); if ((i + 1) % SLICE === 0) yield; }
    const result = yield* bitmapPositions(bits, universe, Math.min(values.length, universe), scratch);
    scratch.release(bits); return result;
  }
  // Map physical positions to sorted unique view rows without allocating an
  // intermediate catalogue-sized array on dense searches.
  function* mapUnique(positions, mapping, universe, scratch) {
    if (!positions.length) return EMPTY;
    if (positions.length <= Math.min(2048, Math.max(64, Math.ceil(universe / 64)))) {
      const mapped = scratch.take(positions.length); let count = 0;
      for (let i = 0; i < positions.length; i++) {
        const row = mapping[positions[i]];
        if (row >= 0 && row < universe) mapped[count++] = row;
        if ((i + 1) % SLICE === 0) yield;
      }
      const result = yield* unique(mapped.subarray(0, count), universe, scratch);
      scratch.release(mapped); return result;
    }
    const bits = scratch.take(Math.ceil(universe / 32)); yield* zero(bits);
    for (let i = 0; i < positions.length; i++) {
      const row = mapping[positions[i]];
      if (row >= 0 && row < universe) bits[row >>> 5] |= 1 << (row & 31);
      if ((i + 1) % SLICE === 0) yield;
    }
    const result = yield* bitmapPositions(bits, universe, Math.min(positions.length, universe), scratch);
    scratch.release(bits); return result;
  }
  function* union(lists, universe, scratch) {
    if (!lists.length) return EMPTY;
    if (lists.length === 1) return lists[0];
    let total = 0;
    for (let i = 0; i < lists.length; i++) { total += lists[i].length; if ((i + 1) % SLICE === 0) yield; }
    if (!total) return EMPTY;
    if (total <= Math.min(2048, Math.max(64, Math.ceil(universe / 64)))) {
      const collected = scratch.take(total); let offset = 0;
      for (const list of lists) { collected.set(list, offset); offset += list.length; }
      const result = yield* unique(collected, universe, scratch); scratch.release(collected); return result;
    }
    const bits = scratch.take(Math.ceil(universe / 32)); yield* zero(bits);
    let work = 0;
    for (const list of lists) for (let i = 0; i < list.length; i++) {
      const value = list[i]; if (value < universe) bits[value >>> 5] |= 1 << (value & 31);
      if (++work % SLICE === 0) yield;
    }
    const result = yield* bitmapPositions(bits, universe, Math.min(total, universe), scratch);
    scratch.release(bits); return result;
  }
  function* membership(positions, universe, scratch) {
    if (positions.length <= Math.max(64, Math.ceil(universe / 64))) return { kind: 'sparse', has: value => contains(positions, value) };
    const bits = scratch.take(Math.ceil(universe / 32)); yield* zero(bits);
    for (let i = 0; i < positions.length; i++) { const value = positions[i]; if (value < universe) bits[value >>> 5] |= 1 << (value & 31); if ((i + 1) % SLICE === 0) yield; }
    return { kind: 'bitmap', bits, has: value => value >= 0 && value < universe && Boolean(bits[value >>> 5] & (1 << (value & 31))) };
  }
  function runSync(iterator) { let step; do { step = iterator.next(); } while (!step.done); return step.value; }
  async function run(iterator, { pause = () => new Promise(resolve => setTimeout(resolve, 0)), isCurrent = () => true } = {}) {
    try {
      if (!isCurrent()) throw abortError();
      for (;;) {
        const step = iterator.next();
        if (step.done) { if (!isCurrent()) throw abortError(); return step.value; }
        await pause(); if (!isCurrent()) throw abortError();
      }
    } finally { if (typeof iterator.return === 'function') iterator.return(); }
  }
  return { EMPTY, ScratchLimitError, createScratchPool, contains, intersect, union, unique, mapUnique, membership, run, runSync };
});
