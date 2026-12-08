#!/usr/bin/env node
'use strict';
// Actual Chromium paint opportunities, long tasks and CDP resource metrics.
// Otzaria is mocked; these results never represent a native Otzaria host run.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createServer, launch, openCatalogue, summary, playwright } = require('../tests/helpers/browser-runtime.cjs');
const DEFAULT_BASELINE = '61873ffe95c67f5c26d1fabeca21cd77119accf0';
function parseArgs() {
  const result = { count: 10000, cycles: 30, bootSamples: 3, seed: 259, output: 'artifacts/browser-benchmark.json', baselineRef: DEFAULT_BASELINE };
  const names = { '--count': 'count', '--cycles': 'cycles', '--boot-samples': 'bootSamples', '--seed': 'seed', '--output': 'output', '--baseline-ref': 'baselineRef' };
  for (let i = 2; i < process.argv.length; i += 1) {
    const arg = process.argv[i];
    if (arg === '--grouped') { result.grouped = true; continue; }
    if (arg === '--no-baseline') { result.baselineRef = null; continue; }
    const key = names[arg], value = process.argv[++i];
    if (!key || value === undefined) throw new Error('Use --count N --cycles N --boot-samples N --output FILE [--baseline-ref REF | --no-baseline]');
    result[key] = ['count', 'cycles', 'bootSamples', 'seed'].includes(key) ? Number(value) : value;
  }
  for (const key of ['count', 'cycles', 'bootSamples']) if (!Number.isSafeInteger(result[key]) || result[key] < 1) throw new Error(`Invalid ${key}`);
  return result;
}
const queries = ['הלכה', 'שנה:1900-1999', 'לא:נדירה', 'מאגר:בדיקה,הלכה', 'הלכה,מחבר:יעקב', 'מאגר:בדיקה ב,הלכה'];
const mixedShortQueries = ['מאגר:בדיקה ב,א', 'מחבר:יעקב,ה', 'נושא:תורה,מ', 'שם:סדרה,א', 'בדי', 'בדיקה', 'א'];
const metricDelta = (before, after) => Object.fromEntries(['TaskDuration', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration', 'LayoutCount', 'RecalcStyleCount'].map(name => [name, Math.max(0, (after.metrics[name] || 0) - (before.metrics[name] || 0))]));
(async () => {
  const options = parseArgs(), browser = await launch(), servers = [], versions = [];
  const report = { format: 'book-catalog-chromium-benchmark-v1', generatedAt: new Date().toISOString(),
    environment: { browser: await browser.version(), node: process.version, os: `${process.platform} ${process.arch}`, cpu: os.cpus()[0]?.model, logicalCpus: os.cpus().length },
    method: { sdk: 'Mocked local Otzaria0.9.98.1 contract; actual Chromium DOM, IndexedDB and workers', fixture: { count: options.count, seed: options.seed, grouped: Boolean(options.grouped) }, bootSamples: options.bootSamples, queryCycles: options.cycles,
      paint: 'Two animation-frame boundaries after committed rows and completed search; a paint opportunity, not a compositor presentation timestamp.', cold: 'Fresh browser context, empty IndexedDB. Synthetic SDK fixture loading occurs before boot timestamp.', warm: 'Same origin/context after committed cache, real page reload.',
      memory: 'Runtime.getHeapUsage is main-isolate heap/backing storage only. Retained samples follow HeapProfiler.collectGarbage. Peak is the maximum of actual100ms performance.memory samples, not a guaranteed process peak.',
      cpu: 'Performance metrics use threadTicks when supported; otherwise timeTicks active-task duration. Does not include all native-host/worker CPU or process RSS.',
      longTasks: 'PerformanceObserver longtask entries, capped at10,000 per page; duration is reported without inferring total CPU.', statistics: 'All samples retained; nearest-rank P95 is omitted for fewer than30 samples; no invented performance threshold.',
      limits: ['SDK IPC/network cost is mocked', 'Synthetic data distribution', 'Shared CI runner variability', 'Browser instrumentation overhead', 'No actual Otzaria lifecycle eviction or native CSP verification'] }, results: [], order: [] };
  try {
    for (const [label, ref] of options.baselineRef ? [['baseline', options.baselineRef], ['current', null]] : [['current', null]]) {
      const server = await createServer({ ...options, ref }); servers.push(server);
      versions.push({ label, server, cold: [], warm: [], bootRuns: [], queries: Object.fromEntries(queries.map(query => [query, { switching: [], repeat: [], indexReady: [], rows: null, ids: null, digest: null }])) });
    }
    for (let sample = 0; sample < options.bootSamples; sample += 1) {
      const order = sample % 2 ? versions.slice().reverse() : versions;
      for (const version of order) {
        report.order.push(`${sample + 1}-${version.label}`);
        const session = await openCatalogue(browser, version.server), { page, cdp } = session;
        try {
          const cold = await page.evaluate(() => __host.bootPaintMs);
          await page.evaluate(() => __catalogTest.idle());
          const retainedCold = await cdp.sample(true);
          const coldObservation = await page.evaluate(() => ({ longTasks: __host.longTasks, heapSamples: __host.heapSamples, worker: __host.worker, layout: __catalogTest.snapshot().layout }));
          await page.evaluate(() => sessionStorage.removeItem('mock-restore'));
          await page.reload(); await page.waitForFunction(() => __host.bootPaintMs !== null);
          const warm = await page.evaluate(() => __host.bootPaintMs); await page.evaluate(() => __catalogTest.idle());
          const retainedWarm = await cdp.sample(true);
          version.cold.push(cold); version.warm.push(warm);
          version.bootRuns.push({ coldMs: cold, warmMs: warm, retainedCold, retainedWarm, coldObservation,
            warmObservation: await page.evaluate(() => ({ longTasks: __host.longTasks, heapSamples: __host.heapSamples, calls: __host.calls })) });
          if (sample === 0) {
            // Warm each query once outside the repeated measurements. First
            // index build latency is reported separately rather than hidden.
            version.firstQuery = await page.evaluate(query => __catalogTest.query(query), queries[0]);
            version.firstPass = { [queries[0]]: version.firstQuery.elapsedMs };
            for (const query of queries.slice(1)) version.firstPass[query] = (await page.evaluate(query => __catalogTest.query(query), query)).elapsedMs;
            const before = await cdp.sample(true);
            const longTaskStart = await page.evaluate(() => __host.longTasks.length);
            const startedAt = Date.now();
            for (let cycle = 0; cycle < options.cycles; cycle += 1) for (let offset = 0; offset < queries.length; offset += 1) {
              const query = queries[(cycle + offset) % queries.length];
              const switching = await page.evaluate(query => __catalogTest.query(query), query);
              const repeat = await page.evaluate(query => __catalogTest.query(query), query);
              const result = version.queries[query];
              if (result.rows !== null && (result.rows !== switching.rows || JSON.stringify(result.ids) !== JSON.stringify(switching.ids))) throw new Error(`${version.label}: result identity changed for ${query}`);
              if (result.digest === null) result.digest = await page.evaluate(() => __catalogTest.resultDigest());
              result.rows = switching.rows; result.ids = switching.ids;
              result.switching.push(switching.elapsedMs); result.repeat.push(repeat.elapsedMs); result.indexReady.push({ switching: switching.indexReady, repeat: repeat.indexReady });
            }
            version.mixedShort = {};
            for (const query of mixedShortQueries) { const result = await page.evaluate(query => __catalogTest.query(query), query);
              version.mixedShort[query] = { ms: result.elapsedMs, rows: result.rows, digest: await page.evaluate(() => __catalogTest.resultDigest()) }; }
            const after = await cdp.sample(true);
            await page.evaluate(() => __catalogTest.query(''));
            version.related = {};
            for (const [kind, value] of [['author', 'רבי יעקב הבודק'], ['topic', 'הלכה']]) {
              version.related[kind] = await page.evaluate(([kind, value]) => __catalogTest.relatedLookup(kind, value), [kind, value]);
            }
            version.resources = { timeDomain: cdp.timeDomain, wallMs: Date.now() - startedAt, before, after, deltas: metricDelta(before, after),
              observations: await page.evaluate(start => ({ longTasks: __host.longTasks.slice(start), heapSamples: __host.heapSamples, worker: __host.worker, layout: __catalogTest.snapshot().layout, mountedRows: __catalogTest.snapshot().mounted }), longTaskStart) };
          }
          if (session.errors.length || session.externalRequests.length || version.server.failures.length) throw new Error(JSON.stringify({ errors: session.errors, externalRequests: session.externalRequests, server: version.server.failures }));
        } finally { await session.context.close(); }
      }
    }
    for (const version of versions) {
      const resources = version.resources;
      report.results.push({ label: version.label, source: version.server.metadata, coldBootToPaintMs: summary(version.cold), warmBootToPaintMs: summary(version.warm), bootRuns: version.bootRuns,
        firstQuery: version.firstQuery, firstPassMs: version.firstPass, mixedShort: version.mixedShort, related: version.related, queries: Object.fromEntries(Object.entries(version.queries).map(([query, result]) => [query, { rows: result.rows, firstIds: result.ids, orderedPhysicalDigest: result.digest, switchingToPaintMs: summary(result.switching), repeatToPaintMs: summary(result.repeat), indexReady: result.indexReady }])),
        resources: { ...resources, sampledMainHeapPeakBytes: Math.max(0, ...(resources?.observations.heapSamples || []).map(item => item.usedJSHeapSize)), longTaskDurationsMs: summary((resources?.observations.longTasks || []).map(item => item.duration)) } });
    }
    report.resultAgreement = report.results.length < 2 ? null : queries.every(query => {
      const [a, b] = report.results.map(version => version.queries[query]); return a.rows === b.rows && a.orderedPhysicalDigest === b.orderedPhysicalDigest && JSON.stringify(a.firstIds) === JSON.stringify(b.firstIds);
    });
    if (report.results.length === 2 && mixedShortQueries.some(q => report.results[0].mixedShort[q].digest !== report.results[1].mixedShort[q].digest)) throw new Error('Mixed short query result mismatch');
    if (report.results.length === 2 && ['author', 'topic'].some(kind => report.results[0].related[kind].digest !== report.results[1].related[kind].digest)) throw new Error('Related lookup result mismatch');
    if (report.resultAgreement === false) throw new Error('Compared versions produced different result rows/leading IDs');
    report.status = 'passed';
  } catch (error) { report.status = 'failed'; report.error = error.stack || error.message; throw error; }
  finally {
    await fs.mkdir(path.dirname(path.resolve(options.output)), { recursive: true }); await fs.writeFile(options.output, JSON.stringify(report, null, 2));
    await browser.close(); await Promise.all(servers.map(server => server.close()));
    console.log(JSON.stringify({ status: report.status, output: options.output, versions: report.results.map(row => ({ label: row.label, coldMedianMs: row.coldBootToPaintMs.median, warmMedianMs: row.warmBootToPaintMs.median, firstQueryMs: row.firstQuery?.elapsedMs, firstPassMs: row.firstPassMs, mixedShortMs: Object.fromEntries(Object.entries(row.mixedShort || {}).map(([q,v]) => [q,v.ms])), related: row.related, switchingMedianMs: Object.fromEntries(Object.entries(row.queries).map(([q, m]) => [q,m.switchingToPaintMs.median])) })) }));
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
