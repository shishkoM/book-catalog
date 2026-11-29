#!/usr/bin/env node
'use strict';

// Node/VM microbenchmarks, not an Otzaria/WebView benchmark. No browser, SDK,
// persistence, DOM, paint, long-task, CPU-utilization or memory measurements.
// Examples:
//   node scripts/benchmark.cjs --output /tmp/catalog-10k.json
//   node scripts/benchmark.cjs --count 50000 --output /tmp/catalog-50k.json
//   node scripts/benchmark.cjs --count 100000 --output /tmp/catalog-100k.json
// Use --help for sampling definitions and a shorter smoke run.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, execFileSync } = require('node:child_process');
const { performance } = require('node:perf_hooks');
const { promisify } = require('node:util');
const { generateFixture, integer, FIXTURE_VERSION, DEFAULT_COUNT, DEFAULT_SEED } = require('./generate-fixture.cjs');
const { loadSearchRuntime } = require('../tests/helpers/search-runtime.cjs');

const runFile = promisify(execFile);
const REPOSITORY = path.resolve(__dirname, '..');
const BASELINE_REF = '61873ffe95c67f5c26d1fabeca21cd77119accf0';
const QUERIES = Object.freeze([
  'zzzz_catalog_absent_92831', 'א', 'הל', 'הלכה', 'שערי הלכה',
  'מחבר:יעקב', 'נושא:תורה, הלכה', 'חסר:הוצאה', 'שנה:1900-1999', 'לא:נדירה',
]);

const sha256 = value => crypto.createHash('sha256').update(value).digest('hex');
const round = value => Number(value.toFixed(6));

function summarizeSamples(values) {
  const sorted = values.slice().sort((a, b) => a - b);
  const count = sorted.length;
  if (!count) return { count: 0, medianMs: null, p95Ms: null, minMs: null, maxMs: null, samplesMs: [] };
  return {
    count,
    medianMs: round(count % 2 ? sorted[(count - 1) / 2] : (sorted[count / 2 - 1] + sorted[count / 2]) / 2),
    // Five heavy-operation samples do not support a credible P95. Keep every
    // observation; only report the empirical nearest-rank P95 with >=30 samples.
    p95Ms: count >= 30 ? round(sorted[Math.ceil(count * 0.95) - 1]) : null,
    minMs: round(sorted[0]), maxMs: round(sorted[count - 1]),
    samplesMs: values.map(round),
  };
}

function rowSummary(rows) {
  const ids = [];
  for (const row of rows) for (const book of row._editionGroup || [row]) ids.push(String(book.id));
  return { rows: rows.length, books: ids.length, orderedIdsSha256: sha256(JSON.stringify(ids)), idsSha256: sha256(JSON.stringify(ids.slice().sort())) };
}
function sameMatches(a, b) { return a.books === b.books && a.idsSha256 === b.idsSha256; }
function sameRows(a, b) { return sameMatches(a, b) && a.rows === b.rows && a.orderedIdsSha256 === b.orderedIdsSha256; }
function wallTime(work) {
  const start = performance.now();
  const value = work();
  return { value, milliseconds: performance.now() - start };
}
async function wallTimeAsync(work) {
  const start = performance.now();
  const value = await work();
  return { value, milliseconds: performance.now() - start };
}

async function measureTrial(options) {
  const records = generateFixture(options);
  const fixtureSha256 = sha256(JSON.stringify(records));
  const c = loadSearchRuntime({ file: options.file });
  c.state.refreshSettings.showEditions = false;
  c.state.refreshSettings.indexesEnabled = true;
  c.state.refreshSettings.indexes.search = true;
  c.state.refreshSettings.indexes.fieldSearch = false;
  c.setTypes([]);
  const books = c.setBooks(records);
  if (books.length !== records.length) throw new Error('The runtime changed the fixture record count');

  const build = await wallTimeAsync(() => c.build(books));
  if (!build.value || build.value.bookCount !== books.length) throw new Error('Index build did not complete');
  const preparedView = wallTime(() => c.filteredBooks(books, ''));
  c.setBase(books, preparedView.value);

  // Reference matching runs outside all timed regions. It bypasses candidate
  // indexes and filteredBooks, so the known baseline no-index bug is visible.
  const cases = QUERIES.map(query => {
    const parsed = c.parseAdvancedQuery(query);
    const oracle = rowSummary(books.filter(book => c.matchesAdvancedQuery(book, parsed)));
    const built = rowSummary(c.filteredBooks(books, query));
    return { query, oracle, built, switchingMs: [], repeatedMs: [] };
  });
  c.state.refreshSettings.indexesEnabled = false;
  for (const item of cases) item.withoutIndex = rowSummary(c.filteredBooks(books, item.query));
  c.state.refreshSettings.indexesEnabled = true;

  // A full fixed-query warmup is excluded. Then alternate the starting query
  // each pass, and measure both query switches and immediate identical repeats.
  // Default runtime caches are enabled; these are not claimed to be uncached.
  for (const item of cases) c.filteredBooks(books, item.query);
  for (let pass = 0; pass < options.queryPasses; pass += 1) {
    for (let offset = 0; offset < cases.length; offset += 1) {
      const item = cases[(offset + pass) % cases.length];
      const switching = wallTime(() => c.filteredBooks(books, item.query));
      const repeated = wallTime(() => c.filteredBooks(books, item.query));
      if (switching.value.length !== item.built.rows || repeated.value.length !== item.built.rows) {
        throw new Error(`Result row count changed during timed query: ${item.query}`);
      }
      item.switchingMs.push(switching.milliseconds);
      item.repeatedMs.push(repeated.milliseconds);
    }
  }
  for (const item of cases) item.afterWarm = rowSummary(c.filteredBooks(books, item.query));

  // These API timings are deliberately separate from disk/codec/structured
  // clone. restore reads the in-memory format-9 object returned by serialize.
  const serialized = wallTime(() => c.serializeSearchIndex(build.value, books));
  const record = { ...c.indexSnapshotMetadata(books), version: 9, bookCount: books.length, pluginReleaseVersion: build.value.pluginReleaseVersion,
    sourceTitleLayout: build.value.sourceTitleLayout, data: serialized.value };
  const restored = await wallTimeAsync(() => c.restoreSearchIndexRecord(books, record));
  if (!restored.value) throw new Error('In-memory index restore did not complete');
  c.setIndex(books, restored.value);
  for (const item of cases) {
    item.restored = rowSummary(c.filteredBooks(books, item.query));
    item.correct = {
      builtMatchesOracle: sameMatches(item.built, item.oracle),
      withoutIndexMatchesOracle: sameMatches(item.withoutIndex, item.oracle),
      warmRowsStable: sameRows(item.afterWarm, item.built),
      restoredRowsEqualBuilt: sameRows(item.restored, item.built),
    };
  }
  return {
    trial: options.trial, fixtureSha256,
    timingsMs: { build: build.milliseconds, prepareBaseView: preparedView.milliseconds,
      serializeInMemory: serialized.milliseconds, restoreInMemory: restored.milliseconds },
    queries: cases,
  };
}

function git(args, encoding = 'utf8') {
  return execFileSync('git', args, { cwd: REPOSITORY, encoding, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

function describeStartup(reader) {
  let html;
  try { html = reader('index.html').toString('utf8'); }
  catch (_) { return { available: false, reason: 'No index.html beside the selected script' }; }
  const assets = [], inline = [];
  for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const src = match[1].match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1];
    if (!src) { inline.push(Buffer.byteLength(match[2])); continue; }
    if (/^(?:[a-z]+:|\/\/)/i.test(src)) { assets.push({ src, bytes: null, reason: 'external or host resource' }); continue; }
    try {
      const bytes = reader(src.replace(/[?#].*$/, ''));
      assets.push({ src, bytes: bytes.length, sha256: sha256(bytes) });
    } catch (_) { assets.push({ src, bytes: null, reason: 'file not available' }); }
  }
  return {
    available: true, htmlSha256: sha256(html), assets,
    inlineJavaScriptBytes: inline.reduce((sum, bytes) => sum + bytes, 0),
    knownExternalJavaScriptBytes: assets.reduce((sum, asset) => sum + (asset.bytes || 0), 0),
    knownDeclaredJavaScriptBytes: assets.reduce((sum, asset) => sum + (asset.bytes || 0), 0) + inline.reduce((sum, bytes) => sum + bytes, 0),
    complete: assets.every(asset => asset.bytes !== null),
    definition: 'UTF-8 source bytes of scripts explicitly declared by index.html; includes embedded worker text, excludes CSS, host SDK injection, runtime compilation and lazy scripts.',
  };
}

function snapshotSource(directory, label, reader, metadata) {
  const target = path.join(directory, label);
  fs.mkdirSync(target);
  const script = reader('script.js');
  fs.writeFileSync(path.join(target, 'script.js'), script);
  const dependencies = [];
  for (const file of ['catalog-runtime.js', 'catalog-work.js', 'catalog-store.js', 'catalog-source-pages.js', 'catalog-query.js', 'catalog-index-codec.js']) {
    try {
      const runtime = reader(file);
      fs.writeFileSync(path.join(target, file), runtime);
      dependencies.push({ file, bytes: runtime.length, sha256: sha256(runtime) });
    } catch (_) { /* Older pinned baselines may not have an optional runtime module. */ }
  }
  return { label, file: path.join(target, 'script.js'), trials: [], source: {
    ...metadata, scriptBytes: script.length, scriptSha256: sha256(script), dependencies,
    startup: describeStartup(reader),
  } };
}

function summarizeVersion(version) {
  const phaseNames = ['build', 'prepareBaseView', 'serializeInMemory', 'restoreInMemory'];
  const timings = Object.fromEntries(phaseNames.map(phase => [phase, summarizeSamples(version.trials.map(trial => trial.timingsMs[phase]))]));
  const queries = QUERIES.map((query, i) => {
    const values = version.trials.map(trial => trial.queries[i]);
    const first = values[0];
    return {
      query,
      oracle: first.oracle, built: first.built, withoutIndex: first.withoutIndex, restored: first.restored,
      correct: Object.fromEntries(Object.keys(first.correct).map(key => [key, values.every(value => value.correct[key])])),
      consistentAcrossTrials: values.every(value => ['oracle', 'built', 'withoutIndex', 'restored'].every(key => sameRows(value[key], first[key]))),
      switching: summarizeSamples(values.flatMap(value => value.switchingMs)),
      immediateRepeat: summarizeSamples(values.flatMap(value => value.repeatedMs)),
    };
  });
  return {
    label: version.label, source: version.source,
    fixtureHashes: [...new Set(version.trials.map(trial => trial.fixtureSha256))],
    timings, queries,
    allIndexedChecksPassed: queries.every(q => q.correct.builtMatchesOracle && q.correct.warmRowsStable && q.correct.restoredRowsEqualBuilt && q.consistentAcrossTrials),
    allWithoutIndexChecksPassed: queries.every(q => q.correct.withoutIndexMatchesOracle),
  };
}

function parseArgs(args) {
  const options = { count: DEFAULT_COUNT, seed: DEFAULT_SEED, buildSamples: 5, querySamples: 30,
    baselineRef: BASELINE_REF, currentFile: path.join(REPOSITORY, 'script.js'), output: null };
  const valued = new Set(['--count', '--seed', '--build-samples', '--query-samples', '--baseline-ref', '--current', '--output']);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--no-baseline') { options.baselineRef = null; continue; }
    if (!valued.has(arg)) throw new Error(`Unknown option: ${arg}`);
    const value = args[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    if (arg === '--count') options.count = integer(value, 'count', 1);
    else if (arg === '--seed') options.seed = integer(value, 'seed', 0, 0xffffffff);
    else if (arg === '--build-samples') options.buildSamples = integer(value, 'build-samples', 1);
    else if (arg === '--query-samples') options.querySamples = integer(value, 'query-samples', 1);
    else if (arg === '--baseline-ref') options.baselineRef = value;
    else if (arg === '--current') options.currentFile = path.resolve(value);
    else options.output = path.resolve(value);
  }
  if (options.querySamples < options.buildSamples) throw new Error('query-samples must be at least build-samples');
  return options;
}

async function main(args = process.argv.slice(2)) {
  if (args[0] === '--worker') {
    const options = JSON.parse(fs.readFileSync(args[1], 'utf8'));
    const result = await measureTrial(options);
    fs.writeFileSync(options.resultPath, JSON.stringify(result));
    return;
  }
  const options = parseArgs(args);
  if (options.help) {
    process.stdout.write(`Usage: node scripts/benchmark.cjs [--count 10000] [--seed 259]\n  [--build-samples 5] [--query-samples 30] [--baseline-ref ${BASELINE_REF}]\n  [--no-baseline] [--current /path/to/script.js] [--output /tmp/catalog-report.json]\n\nEach build sample runs in a fresh Node process. Baseline/current order alternates.\nThe total query samples are split across those processes after an excluded warmup.\nReports raw wall times, median and empirical P95 only for >=30 samples.\nCompares direct matching, fresh index, restored index and no-index results.\nNo-index baseline errors are reported, never treated as a speed improvement.\nNo timings are browser startup, input-to-paint, CPU utilization or RAM metrics.\n\nSmoke run: --count 100 --build-samples 1 --query-samples 2\nSizes: --count 10000, --count 50000 or --count 100000\n`);
    return;
  }
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'book-catalog-benchmark-'));
  try {
    const currentDirectory = path.dirname(options.currentFile);
    const current = snapshotSource(temporary, 'current', name => fs.readFileSync(name === 'script.js' ? options.currentFile : path.join(currentDirectory, name)), {
      kind: 'working-tree', path: options.currentFile,
      repositoryHead: git(['rev-parse', 'HEAD']).trim(),
      trackedWorkingTreeDirty: Boolean(git(['status', '--porcelain', '--untracked-files=no']).trim()),
    });
    const versions = [];
    if (options.baselineRef) {
      let commit;
      try { commit = git(['rev-parse', '--verify', `${options.baselineRef}^{commit}`]).trim(); }
      catch (_) { throw new Error(`Baseline ${options.baselineRef} is unavailable locally. Fetch its history or use --no-baseline.`); }
      versions.push(snapshotSource(temporary, 'baseline', name => git(['show', `${commit}:${name}`], null), { kind: 'git-commit', commit }));
    }
    versions.push(current);
    const executionOrder = [];
    for (let trial = 0; trial < options.buildSamples; trial += 1) {
      const queryPasses = Math.floor(options.querySamples / options.buildSamples) + (trial < options.querySamples % options.buildSamples ? 1 : 0);
      const order = trial % 2 ? versions.slice().reverse() : versions;
      for (const version of order) {
        const name = `${trial + 1}-${version.label}`;
        const configPath = path.join(temporary, `${name}.config.json`);
        const resultPath = path.join(temporary, `${name}.result.json`);
        fs.writeFileSync(configPath, JSON.stringify({ count: options.count, seed: options.seed, trial: trial + 1, queryPasses, file: version.file, resultPath }));
        process.stderr.write(`[${trial + 1}/${options.buildSamples}] ${version.label}: ${options.count} synthetic records, ${queryPasses} query passes\n`);
        const child = await runFile(process.execPath, [__filename, '--worker', configPath], { maxBuffer: 1024 * 1024 });
        if (child.stderr) process.stderr.write(child.stderr);
        version.trials.push(JSON.parse(fs.readFileSync(resultPath, 'utf8')));
        executionOrder.push(name);
      }
    }
    const results = versions.map(summarizeVersion);
    const currentResult = results.find(result => result.label === 'current');
    const baseline = results.find(result => result.label === 'baseline');
    const report = {
      format: 'book-catalog-microbenchmark-v1', generatedAt: new Date().toISOString(),
      environment: { node: process.version, v8: process.versions.v8, platform: process.platform, architecture: process.arch, cpuModel: os.cpus()[0]?.model || null, logicalCpus: os.cpus().length },
      fixture: { version: FIXTURE_VERSION, count: options.count, seed: options.seed, sha256: currentResult.fixtureHashes[0],
        definition: 'Synthetic Hebrew metadata; first 128 rows share title/author, later editions occur in groups of four, sparse long notes and missing fields, unique ids and serial numbers. A fixed seed has identical prefixes across counts.' },
      method: {
        harness: 'tests/helpers/search-runtime.cjs', helperSha256: sha256(fs.readFileSync(path.join(REPOSITORY, 'tests/helpers/search-runtime.cjs'))),
        buildSamples: options.buildSamples, querySamplesPerQuery: options.querySamples, executionOrder,
        settings: { showEditions: false, sortKey: 'title', sortDirection: 'asc', selectedTypes: [], hiddenRepositories: [], fieldIndexes: false },
        timing: 'Elapsed wall milliseconds using performance.now(); async build/restore includes their own setTimeout yields. Each build sample uses a fresh Node process and VM. Fixture generation, verification hashes and child-process startup are excluded.',
        queryTiming: 'Synchronous filteredBooks on a freshly built full search index and prepared sorted base view, after a complete warmup pass. Fixed queries rotate; immediate repeats use the same query. Normal caches remain enabled. Query samples are split across fresh-process trials.',
        serialization: 'serializeSearchIndex and restoreSearchIndexRecord against an in-memory version-9 record. No storage, compression, JSON encode/decode or structured-clone timing.',
        correctness: 'Exact physical-record ID membership from matchesAdvancedQuery is the oracle. Fresh/warm/restored display order is checked separately. No-index correctness is reported separately from indexed query timings.',
        statistics: 'All raw samples are retained in execution order; median, min and max are reported. P95 is nearest-rank and omitted below 30 samples. These are local observations, not acceptance thresholds or stable platform claims.',
        limitations: ['No DOM or painting', 'No Otzaria/WebView or SDK', 'No database or disk startup', 'No UI long-task measurements', 'No CPU-utilization or RAM measurements', 'Synthetic data is not a production-library distribution'],
      },
      results,
      comparison: baseline ? QUERIES.map((query, i) => ({
        query,
        directMatcherAgreement: sameMatches(baseline.queries[i].oracle, currentResult.queries[i].oracle),
        indexedRowsAgreement: sameRows(baseline.queries[i].built, currentResult.queries[i].built),
        restoredRowsAgreement: sameRows(baseline.queries[i].restored, currentResult.queries[i].restored),
        baselineWithoutIndexCorrect: baseline.queries[i].correct.withoutIndexMatchesOracle,
        currentWithoutIndexCorrect: currentResult.queries[i].correct.withoutIndexMatchesOracle,
      })) : null,
      currentChecksPassed: currentResult.allIndexedChecksPassed && currentResult.allWithoutIndexChecksPassed,
    };
    const json = `${JSON.stringify(report, null, 2)}\n`;
    if (options.output) { fs.writeFileSync(options.output, json); process.stderr.write(`Report: ${options.output}\n`); }
    else process.stdout.write(json);
    if (!report.currentChecksPassed) process.exitCode = 1;
    return report;
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

module.exports = { BASELINE_REF, QUERIES, summarizeSamples, rowSummary, sameMatches, sameRows, parseArgs, measureTrial, main };
if (require.main === module) main().catch(error => { process.stderr.write(`${error.stack || error}\n`); process.exitCode = 1; });
