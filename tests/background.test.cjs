'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../catalog-background.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
const fixed = { sourceFormats: { otzar: 1 }, sourceCompleteness: { otzar: true, responsa: true, hebrewbooks: true } };

async function bootstrap({ settings = {}, summary, otzarCompletion = { complete: true }, failOtzarCompletion = false, failScript = false, readyFirst = false } = {}) {
  const handlers = new Map(), calls = [], reads = [], scripts = [];
  const sdk = {
    on(event, callback) { handlers.set(event, callback); },
    async call(method, args) {
      calls.push({ method, args });
      if (method !== 'storage.get') return true;
      if (args.key === 'otzar_catalogue_complete_v1') {
        if (failOtzarCompletion) throw new Error('completion marker unavailable');
        return { data: otzarCompletion };
      }
      return { data: settings };
    }
  };
  const indexedDB = { open() {
    const request = {};
    queueMicrotask(() => {
      request.result = { close() {}, transaction() {
        const tx = { objectStore: () => ({ get(key) {
          reads.push(key); const read = {};
          queueMicrotask(() => { read.result = summary; read.onsuccess(); tx.oncomplete(); });
          return read;
        } }) }; return tx;
      } };
      request.onsuccess();
    });
    return request;
  } };
  const window = { Otzaria: sdk, indexedDB };
  const document = { createElement() { return {}; }, body: { appendChild(script) {
    scripts.push(script.src); queueMicrotask(() => failScript ? script.onerror() : script.onload());
  } } };
  vm.runInNewContext(source, { window, indexedDB, document, console: { warn() {} }, Set, Promise });
  if (readyFirst) handlers.get('plugin.ready')();
  handlers.get('plugin.boot')({ app: { runMode: 'background' }, sessionId: 'fixture' });
  if (!readyFirst) handlers.get('plugin.ready')();
  await tick(); await tick();
  return { calls, reads, scripts, handlers, window };
}

test('background auto-off + complete sources reads only small metadata and finishes', async () => {
  const result = await bootstrap({ summary: { version: 1, complete: true, providers: ['otzar', 'responsa', 'hebrewbooks'], ...fixed } });
  assert.deepEqual(result.reads, ['catalogSummary']);
  assert.deepEqual(result.scripts, []);
  assert.deepEqual(result.calls.map(x => x.method), ['storage.get', 'plugin.backgroundDone']);
  assert.deepEqual(result.calls.filter(x => x.method === 'storage.get').map(x => x.args.key), ['refresh_settings_v1']);
});

test('disabled providers do not force background catalogue/UI loading', async () => {
  const result = await bootstrap({ settings: { auto: false, sources: { responsa: false } }, summary: { version: 1, complete: true, providers: ['otzar', 'hebrewbooks'], ...fixed }, readyFirst: true });
  assert.deepEqual(result.scripts, []);
  assert.equal(result.calls.at(-1).method, 'plugin.backgroundDone');
});

for (const otzarCompletion of [null, false, { complete: false }]) {
  test(`background retries present but incomplete Otzar data: ${JSON.stringify(otzarCompletion)}`, async () => {
    const result = await bootstrap({ otzarCompletion, summary: { version: 1, complete: true, providers: ['otzar', 'responsa', 'hebrewbooks'] } });
    assert.deepEqual(result.scripts, ['catalog-runtime.js', 'catalog-work.js', 'catalog-store.js', 'catalog-source-pages.js', 'catalog-query.js', 'catalog-index-codec.js', 'script.js']);
    assert.equal(result.calls.filter(x => x.method === 'plugin.backgroundDone').length, 0);
  });
}

test('background rejects a legacy boolean Otzar completion marker without the display revision', async () => {
  const result = await bootstrap({ otzarCompletion: true, summary: { version: 1, complete: true, providers: ['otzar', 'responsa', 'hebrewbooks'] } });
  assert.equal(result.scripts.length, 7);
});

test('disabled Otzar does not require a completion marker', async () => {
  const result = await bootstrap({ settings: { sources: { otzar: false } }, otzarCompletion: null, summary: { version: 1, complete: true, providers: ['responsa', 'hebrewbooks'] } });
  assert.deepEqual(result.scripts, []);
  assert.equal(result.calls.at(-1).method, 'plugin.backgroundDone');
});

test('unavailable Otzar completion marker delegates rather than assuming completion', async () => {
  const result = await bootstrap({ failOtzarCompletion: true, summary: { version: 1, complete: true, providers: ['otzar', 'responsa', 'hebrewbooks'] } });
  assert.deepEqual(result.scripts, ['catalog-runtime.js', 'catalog-work.js', 'catalog-store.js', 'catalog-source-pages.js', 'catalog-query.js', 'catalog-index-codec.js', 'script.js']);
  assert.equal(result.calls.filter(x => x.method === 'plugin.backgroundDone').length, 0);
});

for (const scenario of ['missing cache', 'missing source', 'auto enabled']) {
  test(`background lazily delegates data work for ${scenario}`, async () => {
    const result = await bootstrap({ settings: { auto: scenario === 'auto enabled' }, summary: scenario === 'missing cache' ? null : { version: 1, complete: true, providers: scenario === 'missing source' ? [] : ['otzar', 'responsa', 'hebrewbooks'] } });
    assert.deepEqual(result.scripts, ['catalog-runtime.js', 'catalog-work.js', 'catalog-store.js', 'catalog-source-pages.js', 'catalog-query.js', 'catalog-index-codec.js', 'script.js']);
    assert.equal(result.window.__bookCatalogBackgroundBoot.boot.sessionId, 'fixture');
    assert.equal(result.calls.filter(x => x.method === 'plugin.backgroundDone').length, 0, 'data runtime owns completion');
    result.handlers.get('plugin.ready')(); await tick();
    assert.equal(result.scripts.length, 7, 'repeated lifecycle events do not start duplicate jobs');
  });
}

test('background resource failure still calls backgroundDone', async () => {
  const result = await bootstrap({ failScript: true });
  assert.equal(result.calls.at(-1).method, 'plugin.backgroundDone');
});

test('background manifest uses supported contributes entry and an interface-free page', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../manifest.json'), 'utf8'));
  assert.equal(manifest.contributes.background.entrypoint, 'background.html');
  assert.equal(manifest.minAppVersion, '0.9.98');
  const html = fs.readFileSync(path.join(__dirname, '../background.html'), 'utf8');
  assert.doesNotMatch(html, /stylesheet|xlsx|<dialog|<button/);
});

test('background retries a complete legacy source even with a legacy positive marker', async () => {
  const result = await bootstrap({ summary: { version: 1, complete: true, providers: ['otzar', 'responsa', 'hebrewbooks'], sourceCompleteness: fixed.sourceCompleteness } });
  assert.equal(result.scripts.length, 7);
});
test('revision alone is insufficient when the source is incomplete', async () => {
  const result = await bootstrap({ summary: { version: 1, complete: true, providers: ['otzar', 'responsa', 'hebrewbooks'], ...fixed, sourceCompleteness: { ...fixed.sourceCompleteness, otzar: false } } });
  assert.equal(result.scripts.length, 7);
});
