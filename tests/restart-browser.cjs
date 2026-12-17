'use strict';
// Run from the checkout root with Playwright and Chromium available.
// node tests/restart-browser.cjs 100000 5 session
// Each trial launches a new process with a private copy of the same 304
// profile. Only the mock SDK is present. No installed Otzaria data is read.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { ROOT, playwright, createServer, mockSdkScript, instrument, summary } = require('./helpers/browser-runtime.cjs');
const count = Number(process.argv[2] || 100000), trials = Number(process.argv[3] || 5);
const mode = process.argv[4] || 'session';
const base = 'e52dbcbede7b2cf9db726b301a24a44319d53807';
assert.ok(Number.isSafeInteger(count) && count > 0 && Number.isSafeInteger(trials) && trials > 0);
assert.ok(['session', 'saved', 'auto'].includes(mode));

function resources(ref) {
  const files = new Map();
  for (const name of ['script.js', 'catalog-store.js', 'catalog-runtime.js']) {
    const source = ref ? execFileSync('git', ['show', ref + ':' + name], { cwd: ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
      : fs.readFileSync(path.join(ROOT, name), 'utf8');
    files.set(name, name === 'script.js' ? instrument(source).replace('function diagLog(type, details = {}) {', `function diagLog(type, details = {}) {
      if (type === 'catalogue_warmup_start' || type === 'large_search_masks_ready') window.__restart.speculativeWork++;
      if (type === 'catalogue_cache_read_complete') window.__restart.readMs = details.elapsedMs;
      if (type === 'catalogue_queue_complete') window.__restart.queueMs = performance.now() - __host.bootAt;`) : source);
  }
  return files;
}

function sdk(seed) {
  const mock = mockSdkScript({ grouped: true }).replace("sessionStorage.getItem('mock-restore')", 'localStorage.savedSearch');
  if (seed) return mock;
  return mock.replace("reason: 'test-eviction'", "reason: 'session'") + `
    { const call = Otzaria.call;
      Otzaria.call = async function(method, args = {}) {
        if (method === 'storage.get' && args.key === 'refresh_settings_v1') {
          const settings = await call(method, args);
          settings.auto = ${mode === 'auto'};
          return settings;
        }
        if (method !== 'library.getBooksPage') return call(method, args);
        const start = Number(args.cursor || 0), end = Math.min(start + 500, __catalogFixture.length);
        const books = __catalogFixture.slice(start, end).map(b => ({ ...b, categoryPath: b.path }));
        const hasMore = end < __catalogFixture.length;
        __restart.pages++;
        return { success: true, data: { books, hasMore, nextCursor: hasMore ? String(end) : null } };
      };
    }`;
}

function observe() {
  const m = window.__restart = { pages: 0, peakMiB: 0, speculativeWork: 0 };
  function frame() {
    const test = window.__catalogTest;
    m.peakMiB = Math.max(m.peakMiB, performance.memory.usedJSHeapSize / 1048576);
    if (!m.fullMs && test?.el.bookList && !test.el.bookList.inert &&
        test.el.bookList.querySelector('[data-rendered-index]') && test.displayedTitlesMatch()) {
      m.firstMs ??= performance.now() - __host.bootAt;
      if (test.fullViewReady()) m.fullMs = performance.now() - __host.bootAt;
    }
    if (!m.done) requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

async function prepare(page) {
  await page.evaluate(() => __catalogTest.idle());
  const waitFor = async key => {
    for (let attempt = 0; attempt < 400; attempt++) {
      if (await page.evaluate(name => __catalogTest.startupRecordReady(name), key)) return;
      await page.waitForTimeout(150);
    }
    throw Error('Missing committed record ' + key);
  };
  await waitFor('unfilteredView');
  if (mode === 'saved') {
    await page.evaluate(async () => {
      await __catalogTest.query('מאגר:בדיקה');
      await __catalogTest.saveRestore();
      localStorage.savedSearch = sessionStorage.getItem('mock-restore');
    });
    await waitFor('lastExactSearch');
  }
}

async function trial(server, files, profile, seed = false) {
  const { chromium } = playwright();
  const context = await chromium.launchPersistentContext(profile, {
    headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || process.env.CHROMIUM_PATH,
    args: ['--no-sandbox', '--enable-precise-memory-info'], viewport: { width: 1280, height: 900 }, locale: 'he-IL'
  });
  try {
    const page = context.pages()[0], client = await context.newCDPSession(page), errors = [];
    page.setDefaultTimeout(120000);
    page.on('pageerror', error => errors.push(error.message));
    await client.send('Performance.enable', { timeDomain: 'threadTicks' });
    const cpu = async () => (await client.send('Performance.getMetrics')).metrics.find(m => m.name === 'ThreadTime').value;
    await page.addInitScript(observe);
    await page.route('**/*', route => {
      const url = route.request().url();
      if (!url.startsWith(server.url)) return route.abort();
      const name = url.slice(server.url.length);
      const js = body => route.fulfill({ contentType: 'application/javascript', body });
      if (name === 'fixture.js' && !seed && mode !== 'auto') return js('window.__catalogFixture=[];');
      if (name === 'mock-sdk.js') return js(sdk(seed));
      return files.has(name) ? js(files.get(name)) : route.continue();
    });
    const start = await cpu();
    await page.goto(server.url);
    await page.waitForFunction(() => window.__restart?.fullMs > 0);
    if (seed) await prepare(page);
    else if (mode === 'auto') {
      await page.waitForFunction(() => __restart.queueMs > 0 && __restart.pages > 0);
      await page.evaluate(() => __catalogTest.idle());
    } else await page.waitForFunction(() => performance.now() - __host.bootAt >= Math.max(900, __restart.fullMs + 200));
    const cpuMs = ((await cpu()) - start) * 1000;
    const metrics = await page.evaluate(() => {
      const m = { ...__restart, rows: __catalogTest.snapshot().rows };
      __restart.done = true;
      return m;
    });
    await client.send('HeapProfiler.collectGarbage');
    const heap = await client.send('Runtime.getHeapUsage');
    const digest = await page.evaluate(() => __catalogTest.resultDigest());
    if (!seed) {
      assert.equal(metrics.pages, mode === 'auto' ? Math.ceil(count / 500) : 0);
      if (mode === 'saved') assert.ok(await page.evaluate(() => __catalogTest.restoredSearch()));
    }
    assert.deepEqual(errors, []);
    return { digest, metrics: { ...metrics, cpuMs, heapMiB: (heap.usedSize + heap.backingStorageSize) / 1048576 } };
  } finally { await context.close(); }
}

(async () => {
  const versions = [resources(base), resources(null)], samples = [[], []];
  const server = await createServer({ count, grouped: true });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalogue-restart-'));
  const profile = path.join(dir, 'seed'), copy = path.join(dir, 'trial');
  try {
    const seed = await trial(server, versions[0], profile, true);
    console.log(JSON.stringify({ mode, count, trials, base, expected: seed.digest }));
    for (let i = 0; i < trials; i++) for (const version of i % 2 ? [1, 0] : [0, 1]) {
      fs.cpSync(profile, copy, { recursive: true });
      const result = await trial(server, versions[version], copy);
      fs.rmSync(copy, { recursive: true, force: true });
      assert.equal(result.digest, seed.digest);
      if (version === 1) assert.equal(result.metrics.speculativeWork, 0);
      samples[version].push(result.metrics);
      console.log(JSON.stringify({ i, version, ...result.metrics }));
    }
    for (const [version, rows] of samples.entries()) {
      const median = Object.fromEntries(Object.keys(rows[0]).map(key => [key, +summary(rows.map(row => row[key])).median.toFixed(1)]));
      console.log(JSON.stringify({ version, median }));
    }
    assert.deepEqual(server.failures, []);
  } finally {
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
