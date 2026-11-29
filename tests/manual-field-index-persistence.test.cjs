'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const source = fs.readFileSync(path.join(__dirname, '../script.js'), 'utf8');
function bodyBetween(start, end) {
  const begin = source.indexOf(start);
  assert.ok(begin >= 0, `missing ${start}`);
  const finish = source.indexOf(end, begin + start.length);
  assert.ok(finish > begin, `missing boundary ${end}`);
  return source.slice(begin, finish);
}

test('manual field index refresh persists as non-optional foreground work', () => {
  const manual = bodyBetween('async function rebuildFieldSearchIndexesManually(', '\n  async function deletePersistedDerivedIndex(');
  const persist = bodyBetween('async function persistFieldSearchIndexNow(', '\n  async function persistFieldSearchIndex(');
  assert.match(manual, /persistFieldSearchIndex\(index, \{ manual: true \}\)/);
  assert.match(persist, /optional: options\.manual !== true/);
  assert.match(persist, /priority: options\.manual === true \? 10/);
  assert.match(persist, /isCurrent: \(\) => fieldSearchIndexCaches\.get\(index\.field\)\?\.index === index/);
});

test('a failed manual rebuild does not delete the last-good persisted field indexes', () => {
  const manual = bodyBetween('async function rebuildFieldSearchIndexesManually(', '\n  async function deletePersistedDerivedIndex(');
  assert.doesNotMatch(manual, /await deletePersistedFieldSearchIndexes\(/);
  assert.match(manual, /fieldSearchIndexCaches\.clear\(\)/);
  assert.match(manual, /preservedPreviousIndexes: true/);
  assert.match(manual, /קטלוג הספרים טרם נשמר במלואו/);
});
