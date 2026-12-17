const test = require('node:test');
const assert = require('node:assert/strict');
const Q = require('../catalog-query.js');
const { loadSearchRuntime } = require('./helpers/search-runtime.cjs');
const { generateFixture } = require('../scripts/generate-fixture.cjs');

function list(values) { return Uint32Array.from([...new Set(values)].sort((a, b) => a - b)); }
const output = rows => Array.from(rows).flatMap(row => Array.from(row._editionGroup || [row], book => book.id)).sort();

test('numeric sparse and bitmap unions/intersections match an independent set oracle', () => {
  const pool = Q.createScratchPool();
  for (const universe of [1, 32, 33, 100, 10000]) for (const density of [1, 7, 35]) {
    const lists = [0, 1, 2].map(seed => list(Array.from({ length: Math.ceil(universe / density) }, (_, i) => (i * (seed + 1) * density + seed) % universe)));
    const copies = lists.map(value => value.slice()), session = pool.session(), oracleSets = lists.map(value => new Set(value));
    try {
      assert.deepEqual(Array.from(Q.runSync(Q.union(lists, universe, session))), [...new Set(lists.flatMap(value => Array.from(value)))].sort((a, b) => a - b));
      assert.deepEqual(Array.from(Q.runSync(Q.intersect(lists, session))), Array.from(lists[0]).filter(value => oracleSets.slice(1).every(items => items.has(value))));
      assert.deepEqual(lists, copies, 'shared index postings are never mutated');
    } finally { session.close(); }
  }
  assert.equal(pool.stats().activeBytes, 0);
  assert.ok(pool.stats().retainedBytes <= pool.stats().maxRetainedBytes);
});

test('numeric membership switches by cardinality and handles signed bit boundaries', () => {
  const pool = Q.createScratchPool(), session = pool.session();
  try {
    const small = Q.runSync(Q.membership(list([0, 31, 32, 63, 99]), 10000, session));
    const dense = Q.runSync(Q.membership(list(Array.from({ length: 100 }, (_, i) => i)), 100, session));
    assert.equal(small.kind, 'sparse'); assert.equal(dense.kind, 'bitmap');
    for (const n of [0, 31, 32, 63, 99]) { assert.equal(small.has(n), true); assert.equal(dense.has(n), true); }
    assert.equal(small.has(98), false); assert.equal(dense.has(100), false); assert.equal(dense.has(-1), false);
  } finally { session.close(); }
});

test('scratch leases isolate concurrent operations, cap active and retained memory, and reuse released buffers', async () => {
  const pool = Q.createScratchPool({ maxRetainedBytes: 256, maxActiveBytes: 512 });
  const first = pool.session(), second = pool.session(), a = first.take(64), b = second.take(64);
  a.fill(123); b.fill(456);
  assert.notEqual(a.buffer, b.buffer);
  assert.throws(() => first.take(1), Q.ScratchLimitError);
  assert.equal(second.release(a), false);
  first.close(); assert.equal(pool.stats().activeBytes, 256);
  const third = pool.session(), c = third.take(64);
  assert.equal(c.buffer, a.buffer); assert.equal(b[0], 456);
  second.close(); third.close();
  assert.equal(pool.stats().activeBytes, 0); assert.equal(pool.stats().retainedBytes, 256);
  pool.trim(); assert.equal(pool.stats().retainedBytes, 0);
  assert.throws(() => first.take(1), /Closed/);
});

test('cooperative operations cancel before publishing results and release owned scratch', async () => {
  const pool = Q.createScratchPool(), session = pool.session(); let current = true, yields = 0;
  try {
    const posting = Uint32Array.from({ length: 15000 }, (_, i) => i);
    await assert.rejects(Q.run(Q.union([posting, posting], 15000, session), { isCurrent: () => current, pause: async () => { yields++; current = false; } }), { name: 'AbortError' });
    assert.ok(yields > 0);
  } finally { session.close(); }
  assert.equal(pool.stats().activeBytes, 0);
});

for (const mode of ['full', 'short', 'fields']) test(`numeric ${mode} candidate pipeline preserves all query grammar`, async () => {
  const c = loadSearchRuntime({ extraExports: 'prepareExactSearchResults, queryScratchPool,' });
  c.state.refreshSettings.showEditions = false;
  const books = c.setBooks(generateFixture({ count: 1000, seed: 13579 }));
  c.state.hiddenRepositories.add(books[7].repository);
  c.setTypes(['pdf', 'text']);
  c.setBase(books, c.filteredBooks(books, ''));
  const queries = ['א', 'הל', 'הלכה', 'שערי הלכה', 'מחבר:יעקב', 'נושא:תורה, הלכה', 'חסר:הוצאה', 'שנה:1900-1999', 'לא:נדירה', 'סוג:pdf', 'לא:הוצאה חדשה', 'zzzz_no_match'];
  const expected = new Map();
  for (const query of queries) {
    c.state.refreshSettings.indexesEnabled = false;
    expected.set(query, output(c.filteredBooks(books, query)));
  }
  c.state.refreshSettings.indexesEnabled = true;
  if (mode !== 'fields') {
    const index = await c.build(books);
    c.setIndex(books, mode === 'short' ? { ...index, partial: true, fields: new Map(), grams: new Map(), shortGrams: new Map(), order: null } : index);
  } else for (const field of ['author', 'topics', 'type', 'printingYear', 'publisher']) c.setFieldIndex(field, books, await c.buildFieldSearchIndex(field, books, 0));
  for (const query of queries) {
    const rows = await c.prepareExactSearchResults(books, query, c.setQuery(query), { useIndexes: true });
    assert.deepEqual(output(rows), expected.get(query), query);
    assert.equal(c.queryScratchPool.stats().activeBytes, 0);
  }
});

test('one/two character postings do not normalize the full document again', async () => {
  const c = loadSearchRuntime({ extraExports: 'prepareExactSearchResults, forbidDocuments() { bookSearchHaystack = () => { throw new Error("document scan"); }; },' });
  c.state.refreshSettings.showEditions = false;
  const books = c.setBooks([{ id: 'yes', title: 'alpha' }, { id: 'no', title: 'beta' }]);
  c.setBase(books, c.filteredBooks(books, '')); await c.build(books); c.forbidDocuments();
  assert.deepEqual(output(await c.prepareExactSearchResults(books, 'al', c.setQuery('al'), { useIndexes: true })), ['yes']);
});

test('field type text does not index the JavaScript object coercion string', async () => {
  const c = loadSearchRuntime({ extraExports: 'prepareExactSearchResults,' });
  c.state.refreshSettings.showEditions = false;
  const books = c.setBooks([{ id: 'a', title: 'alpha', type: 'pdf' }]); await c.build(books);
  assert.deepEqual(output(await c.prepareExactSearchResults(books, 'ob', c.setQuery('ob'), { useIndexes: true })), []);
  assert.deepEqual(output(c.filteredBooks(books, 'סוג:object')), []);
});

test('broad indexed query yields during row collection and cannot publish after source revision changes', async () => {
  let yields = 0;
  const c = loadSearchRuntime({ extraExports: 'prepareExactSearchResults, exactSearchRows, queryScratchPool,', setTimeout(callback) { yields++; return setImmediate(callback); } });
  c.state.refreshSettings.showEditions = false;
  const books = c.setBooks(Array.from({ length: 12000 }, (_, i) => ({ id: i, title: `Volume ${i}`, printingYear: '1950' })));
  c.setBase(books, c.filteredBooks(books, '')); await c.build(books);
  const before = yields, generation = c.setQuery('שנה:1900-1999');
  const pending = c.prepareExactSearchResults(books, 'שנה:1900-1999', generation, { useIndexes: true });
  c.setBooks(books.map(book => ({ ...book, printingYear: '2050' })));
  assert.equal(await pending, null);
  assert.ok(yields > before);
  assert.equal(c.queryScratchPool.stats().activeBytes, 0);
  assert.equal(c.exactSearchRows(books, 'שנה:1900-1999'), null);
});

test('scratch exhaustion selects an exact cooperative streaming fallback', async () => {
  const c = loadSearchRuntime({ extraExports: `prepareExactSearchResults,
    constrainScratch() { const tiny = BookCatalogQuery.createScratchPool({ maxActiveBytes: 16, maxRetainedBytes: 16 }); queryScratchPool.session = tiny.session; return tiny; },` });
  c.state.refreshSettings.showEditions = false;
  const books = c.setBooks(Array.from({ length: 200 }, (_, i) => ({ id: i, title: 'Shared', publisher: i % 2 ? 'Press' : '' })));
  c.setBase(books, c.filteredBooks(books, '')); const pool = c.constrainScratch();
  const rows = await c.prepareExactSearchResults(books, 'חסר:הוצאה', c.setQuery('חסר:הוצאה'), { useIndexes: true });
  assert.deepEqual(output(rows), Array.from(books).filter(book => !book.publisher).map(book => book.id).sort());
  assert.equal(pool.stats().activeBytes, 0);
});

test('adaptive intersection agrees for dense, skewed and repeated multi-way postings', () => {
  const pool=Q.createScratchPool(), session=pool.session();
  try {
    for(const sizes of [[260339,250000,170000],[39,260339,120000],[130000,130001,260339]]) {
      const lists=sizes.map((size,i)=>Uint32Array.from({length:size},(_,j)=>j*(i+1)));
      const snapshots=lists.map(l=>l.slice());
      const expected=Array.from(lists[0]).filter(n=>lists.slice(1).every(l=>Q.contains(l,n)));
      assert.deepEqual(Array.from(Q.runSync(Q.intersect(lists,session))),expected);
      assert.deepEqual(lists,snapshots);
    }
  } finally {session.close();}
  assert.equal(pool.stats().activeBytes,0);
});

test('mixed field and one-letter searches use exact short postings without document scans', async () => {
  const c = loadSearchRuntime({ extraExports: 'prepareExactSearchResults, forbidDocuments() { bookSearchHaystack = () => { throw new Error("document scan"); }; },' });
  c.state.refreshSettings.showEditions = false;
  const books = c.setBooks([{ id: 'yes', title: 'z אלף', author: 'רבי דוד' }, { id: 'wrong-field', title: 'z אלף', author: 'משה' }, { id: 'wrong-letter', title: 'ספר', author: 'רבי דוד' }]);
  c.setBase(books, c.filteredBooks(books, '')); await c.build(books); c.forbidDocuments();
  assert.deepEqual(output(await c.prepareExactSearchResults(books, 'מחבר:דוד,z', c.setQuery('מחבר:דוד,z'), { useIndexes: true })), ['yes']);
});

test('mapped sparse and dense row ids preserve order, missing rows and deduplication', () => {
  const pool = Q.createScratchPool(), scratch = pool.session();
  try {
    for (const n of [20, 15000]) {
      const mapping = Int32Array.from({ length: n }, (_, i) => i % 7 ? (i * 13) % 4000 : -1);
      const positions = Uint32Array.from({ length: n }, (_, i) => i);
      const oracle = [...new Set(Array.from(mapping).filter(i => i >= 0 && i < 4000))].sort((a, b) => a - b);
      assert.deepEqual(Array.from(Q.runSync(Q.mapUnique(positions, mapping, 4000, scratch))), oracle);
    }
  } finally { scratch.close(); }
  assert.equal(pool.stats().activeBytes, 0);
});

test('exact field short and trigram postings do not re-normalize candidates', async () => {
  const c = loadSearchRuntime({ extraExports: 'prepareExactSearchResults, forbidFields() { advancedFieldValue = () => { throw new Error("field rescan"); }; },' });
  c.state.refreshSettings.showEditions = false;
  const books = c.setBooks([{ id: 'yes', title: 'one', author: 'רבי דוד' }, { id: 'no', title: 'two', author: 'משה' }]);
  c.setBase(books, c.filteredBooks(books, ''));
  c.setFieldIndex('author', books, await c.buildFieldSearchIndex('author', books, 0));
  c.forbidFields();
  for (const q of ['מחבר:דו', 'מחבר:דוד']) assert.deepEqual(output(await c.prepareExactSearchResults(books, q, c.setQuery(q), { useIndexes: true })), ['yes']);
});

test('narrowed history proves unchanged clauses but not newly tightened clauses', async () => {
  const c = loadSearchRuntime({ extraExports: 'prepareExactSearchResults,' });
  c.state.refreshSettings.showEditions = false; c.state.refreshSettings.indexesEnabled = false;
  const books = c.setBooks([{ id: 'yes', title: 'הלכות שבת', author: 'דוד' }, { id: 'badtitle', title: 'הלכה פסח', author: 'דוד' }, { id: 'badauthor', title: 'הלכות שבת', author: 'משה' }]);
  c.setBase(books, c.filteredBooks(books, ''));
  for (const [q, expected] of [['מחבר:דוד,הלכ',['badtitle','yes']], ['מחבר:דוד,הלכות',['yes']]]) assert.deepEqual(output(await c.prepareExactSearchResults(books, q, c.setQuery(q), { useIndexes: false })), expected);
});

test('equivalent queries reuse exactly the same rendered result without rescanning', async () => {
  const c = loadSearchRuntime({extraExports:'prepareExactSearchResults, exactSearchRows,'});
  c.state.refreshSettings.showEditions = true;
  const books = c.setBooks([{id:'a',title:'אוצר',repository:'מאגר בדיקה',author:'דוד'}, {id:'b',title:'ספר',repository:'מאגר אחר',author:'משה'}]);
  c.setBase(books,c.filteredBooks(books,''));
  const q='מאגר:בדיקה';
  const rows=await c.prepareExactSearchResults(books,q,c.setQuery(q),{useIndexes:false});
  assert.equal(c.exactSearchRows(books,'מאגר:בדיקה,'),rows);
  assert.equal(c.exactSearchRows(books,'מאגר:אחר'),null);
  const q2='מאגר:בדיקה,מחבר:דוד';
  const rows2=await c.prepareExactSearchResults(books,q2,c.setQuery(q2),{useIndexes:false});
  assert.equal(c.exactSearchRows(books,'מחבר:דוד,מאגר:בדיקה'),rows2);
  assert.equal(c.exactSearchRows(books,'מאגר:בדיקה,'),rows);
});

test('large compact signatures preserve exact Unicode, field, mixed and prefix ordering', async () => {
  const c = loadSearchRuntime({extraExports:'ensureLargeSearchMasks, largeSearchMasks, prepareExactSearchResults, catalogHeavyScheduler,'});
  c.state.refreshSettings.showEditions = false;
  c.state.refreshSettings.indexesEnabled = true;
  const fixture = [
    {id:'a',title:'אור התורה',author:'רבי דוד',topics:'הלכה',repository:'אוצר החכמה',source:'manual',note:'אב גד'},
    {id:'b',title:'  שַׁעֲרֵי הלכה',author:'רבי יעקב',topics:'תפילה',repository:'ספרייה מקומית',source:'manual'},
    {id:'c',title:'שָׁלוֹם',author:'מֶלֶךְ',additionalAuthors:'דוד',topics:'משנה',repository:'אוצר החכמה',source:'manual',note:'１２３'},
    {id:'d',title:'ABC נון',author:'משה',topics:'הלכה',repository:'מקורות',source:'manual',printingYear:'1900'},
    {id:'e',title:'גַּן',author:'דוד',topics:'פסח',repository:'מאגר',source:'manual',path:'a/b-c',note:'אבג'},
    {id:'f',title:'(שבת)',author:'נח',topics:'שבת',repository:'מאגר',source:'manual',printingYear:'2020'},
  ];
  const queries = ['א','ש','כ','מ','נ','פ','צ','3','9','אב','אבג','abc','הלכה','שם:ש','מחבר:כ','מחבר:דוד','מאגר:אוצר','מאגר:אוצר,ד','נושא:ה','שנה:1800-1950','חסר:הערה','-אבג','שם:ש,מחבר:דוד','שם:ש,א'];
  const expected = {};
  let books = c.setBooks(fixture);
  c.setBase(books,c.filteredBooks(books,''));
  for(const q of queries) expected[q] = Array.from(await c.prepareExactSearchResults(books,q,c.setQuery(q),{useIndexes:false}),r=>r.id);
  books = c.setBooks(fixture.map(b=>({...b})));
  c.setBase(books,c.filteredBooks(books,''));
  await c.ensureLargeSearchMasks(books,0);
  assert.ok(c.largeSearchMasks.bytes < 16384);
  for(const q of queries) assert.deepEqual(Array.from(await c.prepareExactSearchResults(books,q,c.setQuery(q),{useIndexes:true}),r=>r.id),expected[q],q);
  c.setBooks([{id:'changed',title:'ג'}]);
  assert.equal(c.largeSearchMasks.fields.size,0);
  c.catalogHeavyScheduler.dispose();
});

test('large compact signatures are restored only for the complete matching snapshot and checksum', async () => {
  const c = loadSearchRuntime({
    extraExports:`ensureLargeSearchMasks, largeSearchMasks, catalogHeavyScheduler,
      resetCompact() { clearLargeSearchMasks(); largeSearchAttempted=new WeakSet(); },
      forbidDocs() { const old=bookSearchHaystack; bookSearchHaystack=()=>{throw Error('unexpected rebuild')}; return ()=>{bookSearchHaystack=old}; },
      corruptCompact() { disk.fields[0][1][0]^=1; },`,
    setup:`let disk=null;
      window.indexedDB={};
      openCatalogCache=async()=>({close(){},transaction(_,mode){
        const tx={objectStore(){return {get(){const req={result:disk};queueMicrotask(()=>req.onsuccess?.());return req;},
          put(record){disk=record;queueMicrotask(()=>tx.oncomplete?.());}}}};return tx;
      }});
      function queueMicrotask(fn){Promise.resolve().then(fn);}`
  });
  c.state.refreshSettings.indexesEnabled=true;
  const books=c.setBooks([{id:'a',title:'אור'}, {id:'b',title:'שבת'}]);
  await c.ensureLargeSearchMasks(books,0);
  assert.equal(c.largeSearchMasks.persisted,true);
  const expected=Array.from(c.largeSearchMasks.fields.get('*'));
  c.resetCompact();
  const restore=c.forbidDocs();
  await c.ensureLargeSearchMasks(books,0);
  assert.deepEqual(Array.from(c.largeSearchMasks.fields.get('*')),expected);
  restore();
  c.corruptCompact(); c.resetCompact();
  await c.ensureLargeSearchMasks(books,0);
  assert.deepEqual(Array.from(c.largeSearchMasks.fields.get('*')),expected);
  c.catalogHeavyScheduler.dispose();
});

test('dictionary columns prove complete multi-character and Unicode matches without reading book documents', async () => {
  const c=loadSearchRuntime({extraExports:'ensureLargeSearchMasks, largeSearchMasks, prepareExactSearchResults, catalogHeavyScheduler, forbidFields() { advancedFieldValue=()=>{throw Error("field scan")}; },'});
  c.state.refreshSettings.showEditions=false;
  c.state.refreshSettings.indexesEnabled=true;
  const books=c.setBooks(Array.from({length:2048},(_,i)=>({id:i,title:'ספר '+i,author:i%2?'רבי דּוֹד':'רבי משה',publisher:i%3?'דפוס ABC':'דפוס אחר',repository:'מאגר',source:'manual',printingYear:i%2?'1900':'2000'})));
  c.setBase(books,c.filteredBooks(books,''));
  await c.ensureLargeSearchMasks(books,0);
  assert.equal(c.largeSearchMasks.fields.size,13);
  assert.ok(c.largeSearchMasks.fields.get('author').codes instanceof Uint8Array);
  c.forbidFields();
  for(const [q,predicate] of [['מחבר:דוד',b=>b.id%2===1],['הוצאה:abc',b=>b.id%3!==0],['שנה:1900',b=>b.id%2===1],['מאגר:מאגר,מחבר:משה',b=>b.id%2===0]]) {
    const rows=await c.prepareExactSearchResults(books,q,c.setQuery(q),{useIndexes:true});
    assert.deepEqual(output(rows),Array.from(books).filter(predicate).map(b=>b.id).sort(),q);
  }
  c.catalogHeavyScheduler.dispose();
});

test('trigram fingerprint rejects separated bigrams without excluding any exact matches', async () => {
  const c=loadSearchRuntime({extraExports:'ensureLargeSearchMasks, largeMaskCandidates, catalogHeavyScheduler,'});
  c.state.refreshSettings.indexesEnabled=true;
  const books=c.setBooks(Array.from({length:512},(_,i)=>({id:i,title:i%8===0?'אבג '+i:'אב בג '+i,source:'manual',repository:'מאגר'})));
  await c.ensureLargeSearchMasks(books,0);
  const session=Q.createScratchPool().session();
  try {
    const candidates=Q.runSync(c.largeMaskCandidates(books,c.parseAdvancedQuery('אבג'),session)).positions;
    const membership=new Set(candidates);
    for(let i=0;i<books.length;i+=8) assert.ok(membership.has(i));
    assert.ok(candidates.length < books.length/2, 'separated bigram false positives must be reduced');
  } finally { session.close(); c.catalogHeavyScheduler.dispose(); }
});

test('size audit counts shared compact search and all columns exactly once', async () => {
  const c=loadSearchRuntime({
    extraExports:'ensureLargeSearchMasks, largeSearchMasks, compactIndexAuditInfo, verifyIndexSizes, catalogHeavyScheduler, storedCompact() { return disk; }, setExtra(key, bytes, format) { extra.set(key, {storageFormat:format, compressedData:new Uint8Array(bytes)}); },',
    setup:`let disk=null; const extra=new Map(); window.indexedDB={};
      openCatalogCache=async()=>({close(){},transaction(_,mode){
        const tx={objectStore(){return {get(key){const req={result:key==='searchCompactSignatures'?disk:extra.get(key)||null};Promise.resolve().then(()=>req.onsuccess?.());return req;},
          put(record){disk=record;Promise.resolve().then(()=>tx.oncomplete?.());}}}};return tx;
      }});`
  });
  c.state.refreshSettings.indexesEnabled=true;
  const books=c.setBooks([{id:'a',title:'אור',author:'דוד'},{id:'b',title:'שבת',author:'משה'}]);
  await c.ensureLargeSearchMasks(books,0);
  const info=c.compactIndexAuditInfo(c.storedCompact(),books);
  assert.equal(info.fields.length,12);
  const record=c.storedCompact();
  const expected=record.first.byteLength+record.grams.byteLength+record.fields.reduce((n,[,col])=>n+(col.byteLength??(col.codes.byteLength+col.values.reduce((sum,v)=>sum+Buffer.byteLength(v,'utf8'),0))),0);
  assert.equal(info.bytes,expected);
  assert.equal(info.searchBytes,record.first.byteLength+record.grams.byteLength+record.fields[0][1].byteLength);
  assert.equal(info.fieldBytes,expected-info.searchBytes);
  assert.ok(info.fieldBytes>0);
  assert.equal(info.exact,true);
  assert.ok(info.bytes<c.largeSearchMasks.bytes);
  const targets={search:{},fieldSearch:{},topics:{},authors:{}};
  c.el.refreshIndexList={querySelector(selector){return targets[selector.match(/"([^"]+)"/)[1]] || null;}};
  c.el.indexSizeAuditStatus={};
  await c.verifyIndexSizes();
  assert.match(c.el.indexSizeAuditStatus.textContent,/^סה״כ שמור: /);
  assert.equal(c.el.indexSizeAuditStatus.textContent, 'סה״כ שמור: '+expected.toLocaleString('he-IL')+' B · חיפוש ועמודות באינדקס משותף');
  assert.equal(targets.search.textContent,'שמור: '+info.searchBytes.toLocaleString('he-IL')+' B');
  assert.equal(targets.fieldSearch.textContent,'שמור: '+info.fieldBytes.toLocaleString('he-IL')+' B');
  assert.doesNotMatch(targets.search.textContent,/≈|אומדן/);
  c.setExtra('searchIndex', 10, 'gzip-json-v1');
  c.setExtra('searchFieldIndex:title', 20, 'gzip-field-binary-v1');
  c.setExtra('topicsIndex', 30, 'gzip-json-v1');
  c.setExtra('authorsIndex', 40, 'gzip-json-v1');
  await c.verifyIndexSizes({automatic:true});
  assert.equal(targets.search.textContent,'שמור: '+(info.searchBytes+10)+' B');
  assert.equal(targets.fieldSearch.textContent,'שמור: '+(info.fieldBytes+20)+' B');
  assert.equal(targets.topics.textContent,'שמור: 30 B');
  assert.equal(targets.authors.textContent,'שמור: 40 B');
  assert.equal(c.el.indexSizeAuditStatus.textContent,'סה״כ שמור: '+(expected+100)+' B · חיפוש ועמודות באינדקס משותף');
  assert.equal(c.compactIndexAuditInfo({...c.storedCompact(),version:2},books),null);
  c.catalogHeavyScheduler.dispose();
});

test('native refresh count excludes unrelated cached providers', () => {
  const c=loadSearchRuntime({extraExports:'nativeRefreshCounts,'});
  const native={id:'a',title:'אור',source:'internal'};
  const external={id:'x',title:'ספר',source:'external',external:{provider:'otzar'}};
  const before=[native,external];
  const after=[native,external,{id:'b',title:'חדש',source:'internal'},{id:'y',title:'נוסף',source:'external',external:{provider:'responsa'}}];
  assert.equal(c.nativeRefreshCounts(before,after).count,2);
  assert.equal(c.nativeRefreshCounts(before,after).added,1);
  assert.equal(c.nativeRefreshCounts(before,before).added,0);
});

test('direct compact results preserve sorted rows, edition groups, visibility and strict provider filters', async () => {
  const c=loadSearchRuntime({extraExports:'ensureLargeSearchMasks, directCompactSearchRows, prepareExactSearchResults, catalogHeavyScheduler, liveSearchDelay,'});
  c.state.refreshSettings.indexesEnabled=true;
  const fixture=generateFixture({count:1500,seed:1122});
  ['','תשסו 1950','1870/1960','1901','1999','2000','980'].forEach((printingYear,i)=>fixture[i].printingYear=printingYear);
  const queries=['שנה:1900-1999','שנה:980–1901','שנה:1970—1900','שנה:1900-1999,מאגר:בדיקה א','לא:נדירה','לא:א','לא:בדיקה','א','ש','3','מחבר:רבי','נושא:ת','שם:ש','מאגר:אוצר','מאגר:בדיקה א','מאגר:בדיקה א,בא','מאגר:בדיקה א,בד','מאגר:בדיקה א,בדיקה','מאגר:בדיקה א,בדיקה א','סוג:pdf,pdf','סוג:pdf','הלכה','שערי הלכה'];
  for(const grouped of [false,true]) {
    c.state.refreshSettings.showEditions=grouped;
    let books=c.setBooks(fixture.map(b=>({...b})));
    c.state.hiddenRepositories.add(books[7].repository);
    c.setTypes(['pdf','text']);
    c.setBase(books,c.filteredBooks(books,''));
    const expected=new Map();
    c.state.refreshSettings.indexesEnabled=false;
    for(const q of queries) expected.set(q,JSON.stringify(await c.prepareExactSearchResults(books,q,c.setQuery(q),{useIndexes:false})));
    books=c.setBooks(fixture.map(b=>({...b})));
    c.setBase(books,c.filteredBooks(books,''));
    c.state.refreshSettings.indexesEnabled=true;
    assert.equal(c.liveSearchDelay(),45);
    await c.ensureLargeSearchMasks(books,0);
    assert.equal(c.liveSearchDelay(),4);
    const direct=Q.runSync(c.directCompactSearchRows(books,c.parseAdvancedQuery('א'),c.unfilteredViewKey(),true));
    assert.equal(direct.membership,'direct-compact');
    assert.equal(JSON.stringify(direct.rows),expected.get('א'));
    const provider=Q.runSync(c.directCompactSearchRows(books,c.parseAdvancedQuery('מאגר:בדיקה א'),c.unfilteredViewKey(),true));
    assert.equal(provider.membership,'direct-compact');
    assert.equal(JSON.stringify(provider.rows),expected.get('מאגר:בדיקה א'));
    for(const q of queries) assert.equal(JSON.stringify(await c.prepareExactSearchResults(books,q,c.setQuery(q),{useIndexes:true})),expected.get(q),q);
  }
  c.catalogHeavyScheduler.dispose();
});

test('seeded compact candidate scan matches full posting intersection and never mutates prior matches', async () => {
  const c=loadSearchRuntime({extraExports:'ensureLargeSearchMasks, largeMaskCandidates, catalogHeavyScheduler,'});
  c.state.refreshSettings.indexesEnabled=true;
  const books=c.setBooks(generateFixture({count:3000,seed:42}));
  await c.ensureLargeSearchMasks(books,0);
  const scratch=Q.createScratchPool().session();
  try {
    const seed=Uint32Array.from({length:1000},(_,i)=>i*3), copy=seed.slice();
    for(const q of ['א','אב','נו','מא','הלכה','מחבר:יעקב','מאגר:בדיקה א','נושא:ת,א','שם:שערי','חסר:הערה']) {
      const full=Q.runSync(c.largeMaskCandidates(books,c.parseAdvancedQuery(q),scratch));
      const narrowed=Q.runSync(c.largeMaskCandidates(books,c.parseAdvancedQuery(q),scratch,seed));
      const accepted=new Set(full.positions);
      assert.deepEqual(Array.from(narrowed.positions),Array.from(seed).filter(p=>accepted.has(p)),q);
      assert.deepEqual(seed,copy);
      scratch.release(full.positions);scratch.release(narrowed.positions);
    }
  } finally {scratch.close();c.catalogHeavyScheduler.dispose();}
});

test('compact field masks plus raw verification preserve global word matches', async () => {
  const c=loadSearchRuntime({extraExports:'ensureLargeSearchMasks, largeExactWordVerifier, bookSearchHaystack, catalogHeavyScheduler,'});
  c.state.refreshSettings.indexesEnabled=true;
  const fixture=generateFixture({count:3000,seed:1729});
  fixture.push({id:'unicode',title:'בָּא',author:'אַב',topics:'קָד',repository:'אוצר',note:'ג״ה',extraTitles:'אב',serialNumber:'12345'});
  const books=c.setBooks(fixture);
  await c.ensureLargeSearchMasks(books,0);
  for(const word of ['בא','אב','קד','גה','אוצר','תורה','רבי','123','12','הלכה','נושא','כמון']) {
    const verify=Q.runSync(c.largeExactWordVerifier(books,word));
    assert.equal(typeof verify,'function');
    for(let i=0;i<books.length;i++) assert.equal(verify(books[i],i),c.bookSearchHaystack(books[i]).includes(word),word+' '+i);
  }
  c.catalogHeavyScheduler.dispose();
});

test('single-word compact search uses exact field proofs for short global queries without changing results', async () => {
  const c=loadSearchRuntime({extraExports:`ensureLargeSearchMasks, prepareExactSearchResults, catalogHeavyScheduler,
    trackProof() { const previous=largeExactWordVerifier; let calls=0;
      largeExactWordVerifier=function*(...args){calls++;return yield* previous(...args)};return ()=>calls; },`});
  let books=c.setBooks(Array.from({length:6000},(_,i)=>({
    id:String(i), title:i%3===0?'אור אב '+i:'אביב '+i, author:i%7===0?'רבי שָׁלוֹם '+i:'רבי משה '+i,
    topics:i%5===0?'תורה':'הלכה', publisher:i%3?'דפוס':'אב', path:'ספרייה '+i,
    type:'pdf', repository:'מאגר', printingYear:'1900', note:i%11===0?'אב':''
  })));
  c.state.refreshSettings.showEditions=false;
  c.state.refreshSettings.indexesEnabled=false;
  c.setBase(books,c.filteredBooks(books,''));
  const queries=['אב','אבי','הל','מש','של','19','מאגר:מאגר,אב','אב הלכה','מש אב','אב של','שם:אור,אב','שם:אביב,מש','שם:אור,אב,לא:שלום','חסר:הערה,אב','חסר:הערה','חסר:מוציא לאור,שם:אור'];
  const expected=queries.map(q=>output(c.filteredBooks(books,q)));
  books=c.setBooks(Array.from(books, book=>({...book})));
  c.setBase(books,c.filteredBooks(books,''));
  c.state.refreshSettings.indexesEnabled=true;
  await c.ensureLargeSearchMasks(books,0);
  const calls=c.trackProof();
  try {
    for(let i=0;i<queries.length;i++){
      const q=queries[i], rows=await c.prepareExactSearchResults(books,q,c.setQuery(q),{useIndexes:true});
      assert.deepEqual(output(rows),expected[i],q);
    }
    assert.ok(calls()>0,'a broad single word uses the exact compact verifier');
  } finally {c.catalogHeavyScheduler.dispose();}
});

test('saved exact search restores grouped rows in the same order and rejects changed snapshot, query or view', async () => {
  const c = loadSearchRuntime({ extraExports: 'restoreLastSearchRows, serializeUnfilteredRows, physicalQuerySignature, unfilteredViewKey, prepareExactSearchResults,' });
  const fixture = generateFixture({ count: 1500, seed: 1729 });
  const books = c.setBooks(fixture);
  c.state.refreshSettings.showEditions = true;
  const query = 'מאגר:אוצריא';
  const rows = await c.prepareExactSearchResults(books, query, c.setQuery(query), { useIndexes: false });
  const key = c.unfilteredViewKey(), signature = c.physicalQuerySignature(c.parseAdvancedQuery(query));
  const record = { version: 1, ...c.indexSnapshotMetadata(books), sourceCount: books.length, viewKey: key,
    querySignature: signature, rows: c.serializeUnfilteredRows(rows, books) };
  assert.ok(record.rows);
  const restored = Q.runSync(c.restoreLastSearchRows(record, books, key, signature));
  const rowIds = rows => Array.from(rows, r => [r.id, Array.from(r._editionGroup || [r], b => b.id), r.displayTitle]);
  assert.deepEqual(rowIds(restored), rowIds(rows));
  assert.equal(Q.runSync(c.restoreLastSearchRows(record, books, key + 'x', signature)), null);
  assert.equal(Q.runSync(c.restoreLastSearchRows(record, books, key, signature + 'x')), null);
  const changed = c.setBooks(fixture.slice().reverse());
  assert.equal(Q.runSync(c.restoreLastSearchRows(record, changed, key, signature)), null);
});

test('startup saved search bypasses numeric scan and returns authoritative exact rows', async () => {
  const c = loadSearchRuntime({ extraExports: `prepareExactSearchResults, serializeUnfilteredRows, physicalQuerySignature, catalogHeavyScheduler,
    seedSaved(record) { lastSearchRecord = record; collectNumericSearchRows = function*() { throw Error('unexpected rescan'); }; },` });
  const books = c.setBooks(generateFixture({ count: 2000, seed: 1729 }));
  c.state.refreshSettings.showEditions = false;
  c.state.refreshSettings.indexesEnabled = true;
  const q = 'אב';
  const expected = c.filteredBooks(books,q);
  const record = {version:1, ...c.indexSnapshotMetadata(books), sourceCount: books.length, viewKey:c.unfilteredViewKey(),
    querySignature:c.physicalQuerySignature(c.parseAdvancedQuery(q)), rows:c.serializeUnfilteredRows(expected,books)};
  assert.ok(record.rows);
  c.seedSaved(record);
  try {
    const rows = await c.prepareExactSearchResults(books,q,c.setQuery(q),{useIndexes:true});
    assert.deepEqual(Array.from(rows,r=>r.id),Array.from(expected,r=>r.id));
  } finally { c.catalogHeavyScheduler.dispose(); }
});

test('merged compact letter masks and seeded single-mask scans preserve all candidates', async () => {
  const c = loadSearchRuntime({ extraExports: 'ensureLargeSearchMasks, largeMaskCandidates, queryScratchPool, catalogHeavyScheduler,' });
  const books = c.setBooks(generateFixture({count: 6000,seed:1729}));
  c.state.refreshSettings.indexesEnabled = true;
  await c.ensureLargeSearchMasks(books,0);
  const session = c.queryScratchPool.session();
  try {
    for (const query of ['א,ב,ג,ד,ה,ו,ז,ח,ט,י','א,ב','שם:א,שם:ב','א,שם:ב']) {
      const parsed=c.parseAdvancedQuery(query);
      const expected = Array.from(books,(book,i)=>c.matchesAdvancedQuery(book,parsed)?i:-1).filter(i=>i>=0);
      const full=Q.runSync(c.largeMaskCandidates(books,parsed,session));
      assert.deepEqual(Array.from(full.positions),expected,query);
      const seed=Uint32Array.from(Array.from({length:3000},(_,i)=>i*2));
      const narrowed=Q.runSync(c.largeMaskCandidates(books,parsed,session,seed));
      assert.deepEqual(Array.from(narrowed.positions),expected.filter(i=>i%2===0),query);
    }
  } finally { session.close(); c.catalogHeavyScheduler.dispose(); }
});

test('precomputed compact gram factors preserve original signatures for all character classes', () => {
  const c = loadSearchRuntime({extraExports:'largeGramSignatureAndMask, largeCharacterMask, largeLetterBit,'});
  function reference(value) {
    const out = new Uint32Array(6);
    let prev = 0, prev2 = 0, mask = 0;
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i), letter = c.largeLetterBit(code);
      mask |= letter;
      const supported = letter || (code >= 97 && code <= 122);
      if (supported && prev) {
        const h = Math.imul(prev,0x9e3779b1)^Math.imul(code,0x85ebca6b);
        const bit = (h^(h>>>16))&127;
        out[bit>>>5] |= 1<<(bit&31);
      }
      if (supported && prev && prev2) {
        const h = Math.imul(prev2,0x85ebca6b)^Math.imul(prev,0xc2b2ae35)^Math.imul(code,0x9e3779b1);
        const bit = (h^(h>>>16))&63;
        out[4+(bit>>>5)] |= 1<<(bit&31);
      }
      prev2=prev; prev=supported?code:0;
    }
    return [mask>>>0, Array.from(out)];
  }
  let seed=1729;
  const alphabet='אבגדהוזחטיךכלםמןנסעףפץצקרשת0123456789abcdefghijklmnopqrstuvwxyz ABC é שָׁ 𐀀\u0000\uffff';
  for(let i=0;i<1500;i++){
    let value='';
    for(let j=0;j<i%83;j++){seed=(Math.imul(seed,1664525)+1013904223)>>>0;value+=alphabet[seed%alphabet.length];}
    const expected=reference(value), out=new Uint32Array(6);
    assert.deepEqual([c.largeGramSignatureAndMask(value,out),Array.from(out)],expected);
    assert.equal(c.largeCharacterMask(value),expected[0]);
  }
});

test('negated queries preserve every result and edition in order, including signature collisions', async () => {
  const fixture = generateFixture({ count: 6000 });
  const queries = ['לא:נדירה', 'לא:בדיקה', 'הלכה,לא:נדירה', 'לא:נדירה,לא:משה', 'מאגר:בדיקה,לא:נדירה', 'לא:רבי יעקב', 'לא:שַׁעֲרֵי', 'לא:!'];
  const encode = rows => Array.from(rows, row => Array.from(row._editionGroup || [row], book => book.id));
  for (const grouped of [false, true]) {
    async function search(indexed, collisions = false) {
      const c = loadSearchRuntime({ extraExports: 'ensureLargeSearchMasks, largeSearchMasks, prepareExactSearchResults, catalogHeavyScheduler,' });
      try {
        c.state.refreshSettings.showEditions = grouped;
        const books = c.setBooks(fixture.map(book => ({ ...book })));
        c.setBase(books, c.filteredBooks(books, ''));
        if (indexed) await c.ensureLargeSearchMasks(books, 0);
        if (collisions) c.largeSearchMasks.grams.fill(0xffffffff);
        const results = [];
        for (const query of queries) results.push(encode(await c.prepareExactSearchResults(books, query, c.setQuery(query), { useIndexes: indexed })));
        return results;
      } finally { c.catalogHeavyScheduler.dispose(); }
    }
    const expected = await search(false);
    assert.deepEqual(await search(true), expected);
    assert.deepEqual(await search(true, true), expected);
  }
});

test('readers see complete compact masks before storage settles, while refresh reports the durable result', async () => {
  for (const outcome of ['saved', 'failed', 'replaced']) {
    const c = loadSearchRuntime({
      extraExports: 'ensureLargeSearchMasks, largeSearchMasks, catalogHeavyScheduler, whenWriting() { return writing; }, finish(value) { release(value); },',
      setup: `let started, release;
        const writing = new Promise(resolve => { started = resolve; });
        writeLargeSignatureRecord = () => new Promise(resolve => { release = resolve; started(); });`
    });
    try {
      const books = c.setBooks([{ id: 'one', title: 'הלכה' }, { id: 'two', title: 'אמת' }]);
      const build = c.ensureLargeSearchMasks(books, 0);
      await c.whenWriting();
      assert.equal(c.largeSearchMasks.fields.size, 13);
      assert.equal(c.largeSearchMasks.persisted, false);
      let refreshDone = false;
      const refresh = c.ensureLargeSearchMasks(books, 0, true).then(result => { refreshDone = true; return result; });
      const current = await c.ensureLargeSearchMasks(books, 0);
      assert.equal(current.grams.length, 12);
      assert.equal(refreshDone, false);
      if (outcome === 'replaced') c.setBooks([{ id: 'other', title: 'חדש' }]);
      c.finish(outcome !== 'failed');
      const result = await build;
      assert.equal(await refresh, result);
      if (outcome === 'replaced') {
        assert.equal(result, null);
        assert.equal(c.largeSearchMasks.fields.size, 0);
      } else {
        assert.equal(result, current);
        assert.equal(result.persisted, outcome === 'saved');
        assert.equal(result.writing, null);
      }
    } finally { c.catalogHeavyScheduler.dispose(); }
  }
});

test('opening a saved search reuses its first physical rows and rejects damaged positions before publishing any', () => {
  const c = loadSearchRuntime({
    extraExports: 'serializeUnfilteredRows, restoreLastSearchRows, physicalQuerySignature, catalogHeavyScheduler,',
    setup: 'canShowStartupWindow = () => true;'
  });
  try {
    const books = c.setBooks(generateFixture({ count: 5000 }));
    const viewKey = c.unfilteredViewKey(), query = c.physicalQuerySignature(c.parseAdvancedQuery('מאגר:בדיקה'));
    const rows = [ { ...books[0], _editionGroup: [books[0], books[1]] }, ...books.slice(2) ];
    const record = { version: 1, ...c.indexSnapshotMetadata(books), sourceCount: books.length,
      viewKey, querySignature: query, rows: c.serializeUnfilteredRows(rows, books) };
    let first;
    function restore() {
      return Q.runSync(c.restoreLastSearchRows(record, books, viewKey, query, (prefix, total) => {
        first = prefix; assert.equal(total, rows.length);
      }));
    }
    const result = restore();
    assert.ok(first.length > 1 && first.length < result.length);
    first.forEach((row, i) => assert.equal(row, result[i]));
    assert.deepEqual(Array.from(first[0]._editionGroup, b => b.id), [books[0].id, books[1].id]);
    first = null;
    record.rows.positions[record.rows.positions.length - 1] = books.length;
    assert.equal(restore(), null);
    assert.equal(first, null);
  } finally { c.catalogHeavyScheduler.dispose(); }
});


test('a saved flat result restores the exact physical order and rejects damage or a grouped view', () => {
  const c = loadSearchRuntime({ extraExports: 'restoreLastSearchRows, catalogHeavyScheduler,' });
  try {
    const books = c.setBooks(generateFixture({ count: 300 }));
    c.state.refreshSettings.showEditions = false;
    const key = c.unfilteredViewKey();
    const record = { ...c.indexSnapshotMetadata(books), version: 2, viewKey: key, sourceCount: books.length,
      querySignature: 'example', flatPositions: [237, 2, 166] };
    const read = () => Q.runSync(c.restoreLastSearchRows(record, books, key, 'example'));
    assert.deepEqual(Array.from(read(), book => book.id), [books[237].id, books[2].id, books[166].id]);
    record.flatPositions[2] = books.length;
    assert.equal(read(), null);
    record.flatPositions = [];
    assert.equal(read().length, 0);
    c.state.refreshSettings.showEditions = true;
    assert.equal(read(), null);
  } finally { c.catalogHeavyScheduler.dispose(); }
});
