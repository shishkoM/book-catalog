'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadSearchRuntime } = require('./helpers/search-runtime.cjs');

test('cold plain-text scans reuse normalized book documents across different queries', () => {
  const c = loadSearchRuntime({
    extraExports: `
      coldStats: () => ({ entries: coldQueryDocCount, bytes: coldQueryDocBytes }),
      normalizationCalls: () => normalizeCalls,`,
    setup: `
      let normalizeCalls = 0;
      const originalNormalize = normalizeText;
      normalizeText = value => { normalizeCalls++; return originalNormalize(value); };`
  });
  c.state.refreshSettings.indexesEnabled = false;
  c.state.refreshSettings.showEditions = false;
  const books = c.setBooks(Array.from({ length: 6000 }, (_, i) => ({
    id: String(i), title: i % 3 === 0 ? 'הלכות שבת' : 'ספר עיונים',
    author: 'רבי ישראל', topics: 'תורה', type: 'text'
  })));
  const first = c.filteredBooks(books, 'הלכות');
  const afterFirst = c.normalizationCalls();
  const second = c.filteredBooks(books, 'שבת');
  const afterSecond = c.normalizationCalls();
  assert.equal(first.length, 2000);
  assert.equal(second.length, 2000);
  assert.ok(afterSecond - afterFirst < 100, 'the second search does not renormalize all six thousand books');
  assert.equal(c.coldStats().entries, 6000);
  assert.ok(c.coldStats().bytes <= 24 * 1024 * 1024);
  c.setBooks([{ id: 'new', title: 'חידושים', author: '' }]);
  assert.equal(c.coldStats().entries, 0, 'catalogue replacement must invalidate the cold search cache');
});

test('cold-query documents are cleared by memory-budget eviction', () => {
  const c = loadSearchRuntime({
    extraExports: `coldStats: () => ({ entries: coldQueryDocCount, bytes: coldQueryDocBytes }),
      clearCold: clearColdQueryDocuments,`
  });
  c.state.refreshSettings.indexesEnabled = false;
  const books = c.setBooks([{ id: '1', title: 'חידושים', author: 'רבי משה' }]);
  const original = c.bookSearchHaystack(books[0]);
  assert.ok(original.length > 0);
  assert.equal(c.coldStats().entries, 1);
  c.clearCold();
  assert.deepEqual(JSON.parse(JSON.stringify(c.coldStats())), { entries: 0, bytes: 0 });
  assert.equal(c.bookSearchHaystack(books[0]), original);
});

test('large catalogue retains byte-bounded cold documents despite 20k budget-owner entry limit', () => {
  const c = loadSearchRuntime({
    extraExports: `coldStats: () => ({ entries: coldQueryDocCount, bytes: coldQueryDocBytes }),
      syncBudget: syncCatalogMemoryBudget,
      budgetStats: () => catalogMemoryBudget.stats(),`
  });
  const books = c.setBooks(Array.from({ length: 30000 }, (_, i) => ({
    id: String(i), title: 'ספר בדיקה', author: 'רבי ישראל'
  })));
  for (const book of books) c.bookSearchHaystack(book);
  assert.equal(c.coldStats().entries, 30000);
  c.syncBudget();
  assert.equal(c.coldStats().entries, 30000,
    'aggregated weak book entries must not trip the global 20k cache-owner limit');
  assert.ok(c.coldStats().bytes <= 24 * 1024 * 1024);
  assert.ok(c.budgetStats().entries <= c.budgetStats().maxEntries);
});

test('isolated long note normalization preserves cross-field phrases and Unicode exactly', () => {
  const c=loadSearchRuntime({extraExports:'normalizeText, bookDisplayTitle, repositoryLabel, displayFileType,'});
  for (const note of ['הערה על ספר עם נִקּוּד '.repeat(8), 'ΣὈΣ \u0301 / '.repeat(12), '  '.repeat(128), 'ＡＢＣ־\u200f'.repeat(16)]) {
    const book={id:'x',title:'ספר השו״ת',type:'pdf',note,author:'רב'};
    const expected=c.normalizeText([c.bookDisplayTitle(book),book.extraTitles,book.author,book.additionalAuthors,
      book.topics,book.repository,c.repositoryLabel(book),book.serialNumber,book.publisher,book.printingPlace,
      book.printingYear,book.path,book.type,c.displayFileType(book.type),book.note].join(' '));
    assert.equal(c.bookSearchHaystack(book),expected);
  }
});

test('shared normalization preserves the entire document across metadata boundaries', () => {
  const c=loadSearchRuntime({extraExports:'normalizeText, bookDisplayTitle, repositoryLabel, displayFileType,'});
  const values=['', 'הַסֵּפֶר', 'ΣὈΣ', 'ＡＢＣ', 'ךםןףץ', '  /  ', 'א\u200fב', 'Straße', '\u0301α', 'א׳ ב', ' 123 ', null, 123];
  for (let i=0;i<values.length;i++) for(let j=0;j<values.length;j++){
    const book={id:i+':'+j,title:values[i],extraTitles:values[j],author:values[(i+2)%values.length],
      additionalAuthors:values[(j+3)%values.length],topics:values[(i+j)%values.length],repository:'בדיקה',
      serialNumber:values[j],publisher:values[i],printingPlace:values[j],printingYear:values[i],path:values[j],
      type:'pdf',note:values[(i+4)%values.length]};
    const expected=c.normalizeText([c.bookDisplayTitle(book),book.extraTitles,book.author,book.additionalAuthors,
      book.topics,book.repository,c.repositoryLabel(book),book.serialNumber,book.publisher,book.printingPlace,
      book.printingYear,book.path,book.type,c.displayFileType(book.type),book.note].join(' '));
    assert.equal(c.bookSearchHaystack(book),expected);
  }
});

test('overflow raw word verifier agrees with normalized documents across Hebrew and Unicode', () => {
  const c=loadSearchRuntime({extraExports:'compileRawWordMatcher, exactOverflowWordMatch, normalizeText,'});
  const fields=['title','extraTitles','author','additionalAuthors','topics','repository','serialNumber','publisher','printingPlace','printingYear','path','type','note'];
  const values=['מלך', 'מלכ', 'שָׁלוֹם', 'שלום', 'ＡＢＣ', 'ABC', 'ΟΣ', 'a-b', 'א״ב', 'ספרים', 'ספרימ', '\u0301אב', '  /  ', null, 123, 'abc\u200fdef'];
  for (const field of fields) for (const value of values) {
    const book={id:field+String(value), [field]:value};
    for (const rawWord of ['מלך','שלום','ABC','ab','אב','ספרים','123','def','לאנמצא']) {
      const word=c.normalizeText(rawWord), matcher=c.compileRawWordMatcher(word);
      const actual=c.exactOverflowWordMatch({...book},matcher,word);
      const expected=c.bookSearchHaystack(book).includes(word);
      assert.equal(actual,expected,field+': '+value+' / '+word);
    }
  }
});

test('cold mixed single words match the exact full document across fields and Unicode', () => {
  const c=loadSearchRuntime({extraExports:'compileRawWordMatcher, exactIndependentWordMatch, normalizeText,'});
  const fields=['title','author','additionalAuthors','topics','repository','extraTitles','note','path','publisher','printingPlace','printingYear','serialNumber','type'];
  for(const field of fields) for(const value of ['מֶלֶךְ','ךםןףץ','ＡＢＣ','a-b','a\u0301b','א״ב','אב','aΣ','123',null,42]) {
    const book={id:field+String(value),[field]:value};
    for (const raw of ['מ','לך','אב','a','ab','b','1','42','צ','מלך','abc','לאנמצא']) {
      const word=c.normalizeText(raw);
      assert.equal(c.exactIndependentWordMatch({...book},c.compileRawWordMatcher(word),word),c.bookSearchHaystack(book).includes(word),field+': '+value+' / '+word);
    }
  }
});

test('broad query verifier and raw prefix agree with exact normalization on mixed metadata', () => {
  const c=loadSearchRuntime({extraExports:'createBroadWordVerifier, compileRawWordMatcher, fastTitlePrefix, normalizeText, bookDisplayTitle,'});
  const words=['אוצ','מלך','אב','abc','1','צ','הלכה'];
  const values=['אוצר החכמה','ספר מֶלֶךְ','ךםןףץ','ＡＢＣ','a-b','a\u0301b','א״ב','אב','aΣ','123',null,42,' / הלכה','הלכה-א','\u200fהלכה'];
  const fields=['title','author','additionalAuthors','topics','repository','extraTitles','note','path','publisher','printingPlace','printingYear','serialNumber','type'];
  for(const raw of words) {
    const word=c.normalizeText(raw), matcher=c.compileRawWordMatcher(word);
    const verify=c.createBroadWordVerifier(matcher,word), prefix=new RegExp('^'+matcher.source,'i');
    for(const field of fields) for(const value of values) {
      const book={id:field+String(value),[field]:value};
      assert.equal(verify({...book}),c.bookSearchHaystack(book).includes(word),field+': '+value+' / '+word);
      const title=c.bookDisplayTitle(book);
      assert.equal(c.fastTitlePrefix(title,word,prefix),c.normalizeText(title).startsWith(word),title+' / '+word);
    }
  }
});

test('single field word verifier agrees with exact field normalization', () => {
  const c = loadSearchRuntime({extraExports:'createSingleFieldWordVerifier, advancedFieldValue, normalizeText,'});
  const values = ['', 'מֶלֶךְ', 'ךםןףץ', 'ＡＢＣ', 'a-b', 'א״ב', ' 123 ', 0, 42, null];
  for (const field of ['title','author','topics','repository','type','printingYear','publisher','printingPlace','path','note'])
    for (const value of values) for (const raw of ['מלך','אב','abc','a','1','0','42','אוצ','צ']) {
      const book = { id: 'x', [field]: value };
      const word = c.normalizeText(raw);
      const verify = c.createSingleFieldWordVerifier({kind:'field',field,value:word,rawValue:raw});
      assert.equal(verify(book), c.advancedFieldValue(book,field).includes(word), field+' / '+value+' / '+raw);
    }
});

test('repository memo handles source provider, aliases, attached metadata and cross-field phrases exactly', () => {
  const c=loadSearchRuntime({extraExports:'createRepositoryVerifier, advancedFieldValue, normalizeText,'});
  const values=['אוצר החכמה','userbooks','unofficialbooks','מאגר בדיקה','', 'מֶלֶךְ'];
  const source=['manual','external','library','user','o','u','attached','d:custom'];
  const books=[];
  for(const s of source) for(const repository of values) for(const provider of ['otzar','hebrewbooks','responsa','']) {
    books.push({source:s,repository,external:{provider},bookUid:'fixture'});
    books.push({source:s,repository,external:{provider},bookUid:'db:unofficialbooks:1',_database:{displayName:'אוצריא - אחר'}});
  }
  for(const raw of ['אוצר','אישי','חכמה אוצר','מלך','בדיקה','לא רשמי','hebrewbooks','בר אילנ']) {
    const value=c.normalizeText(raw), verify=c.createRepositoryVerifier([{kind:'field',field:'repository',value}]);
    for(const book of books) assert.equal(verify(book),c.advancedFieldValue(book,'repository').includes(value), JSON.stringify(book)+' / '+raw);
  }
});
