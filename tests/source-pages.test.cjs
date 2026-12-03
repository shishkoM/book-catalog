'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const pages = require('../catalog-source-pages.js');
const { sameStoredValue } = require('../catalog-runtime.js');
function options(extra = {}) {
  return { provider: 'fixture', normalize: row => ({ ...row }), identity: row => row.id,
    equals: sameStoredValue, now: () => 0, ...extra };
}
test('keyset pages adapt within bounds and reuse unchanged records while detecting same-count edits', async () => {
  const previous = Array.from({ length: 1001 }, (_, i) => ({ id: i + 1, title: 'ספר ' + i }));
  const incoming = structuredClone(previous); incoming[510].title = 'ספר חדש';
  const requests = [], observed = [];
  const result = await pages.load(options({ previous,
    queryPage: async (cursor, limit) => { requests.push({ cursor, limit }); return { rows: incoming.filter(row => row.id > cursor).slice(0, limit) }; },
    queryMaximum: async () => ({ rows: [{ id: 1001 }] }), onPage: value => observed.push(value)
  }));
  assert.equal(result.length, 1001); assert.equal(result[0], previous[0]);
  assert.notEqual(result[510], previous[510]); assert.equal(result[510].title, 'ספר חדש');
  assert.deepEqual(requests.map(x => x.limit), [250, 375, 500]);
  assert.ok(observed.every(x => x.estimatedBytes > 0 && x.elapsedMs === 0));
});
test('a failed maximum-ID probe cannot mark a short page complete', async () => {
  await assert.rejects(pages.load(options({ queryPage: async () => ({ rows: [{ id: 1 }] }),
    queryMaximum: async () => { throw new Error('offline'); }
  })), error => error.code === 'fixture_completion_check_failed');
});
test('an empty later page is rejected after the source proved more IDs exist', async () => {
  let count = 0;
  await assert.rejects(pages.load(options({ queryPage: async () => ({ rows: ++count === 1 ? [{ id: 1 }] : [] }),
    queryMaximum: async () => ({ rows: [{ id: 50 }] })
  })), error => error.code === 'fixture_incomplete_paging');
});
test('duplicate, regressing, and missing cursors are rejected before publication', async () => {
  for (const rows of [[{ id: 1 }, { id: 1 }], [{ id: 2 }, { id: 1 }], [{ id: null }]]) {
    await assert.rejects(pages.load(options({ queryPage: async () => ({ rows }), queryMaximum: async () => ({ rows: [] }) })),
      error => error.code === 'fixture_invalid_page_cursor');
  }
});
test('response-size failure shrinks a page while an actual pending request never retries', async () => {
  let calls = 0;
  const result = await pages.load(options({ isTooLarge: () => true,
    queryPage: async (_cursor, limit) => { if (++calls === 1) throw new Error('too large'); assert.equal(limit, 125); return { rows: [] }; }
  }));
  assert.equal(result.length, 0); assert.equal(calls, 2);
  calls = 0;
  await assert.rejects(pages.load(options({ isTooLarge: () => true, queryPage: async () => {
    calls++; throw Object.assign(new Error('still running'), { requestPending: true });
  } })), error => error.requestPending);
  assert.equal(calls, 1);
});
test('cancellation stops publication and further paging at the next checkpoint', async () => {
  let current = true, queries = 0;
  await assert.rejects(pages.load(options({ isCurrent: () => current,
    queryPage: async () => { queries++; return { rows: [{ id: 1 }] }; }, checkpoint: async () => { current = false; }
  })), error => error.name === 'AbortError');
  assert.equal(queries, 1);
});
test('page planner uses both latency and byte observations with explicit bounds', () => {
  assert.equal(pages.nextLimit(250, 1024 * 1024, 20), 125);
  assert.equal(pages.nextLimit(250, 1000, 3000), 125);
  assert.equal(pages.nextLimit(25, 1024 * 1024, 20), 25);
  assert.equal(pages.nextLimit(500, 1000, 20), 500);
});


test('page planner shrinks the next request before reaching the host 256 KiB cap', () => {
  assert.equal(pages.nextLimit(500, 200 * 1024, 10), 250);
  assert.equal(pages.nextLimit(250, 192 * 1024, 10), 250);
});
