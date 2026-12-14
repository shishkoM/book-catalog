'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../catalog-background.js'), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
async function bootstrap({ settings = {}, failScript = false, failSettings = false, readyFirst = false } = {}) {
  const handlers = new Map(), calls = [], scripts = [];
  const sdk = {
    on(event, callback) { handlers.set(event, callback); },
    async call(method, args) {
      calls.push({ method, args });
      if (method !== 'storage.get') return true;
      if (failSettings) throw new Error('settings unavailable');
      return { data: settings };
    }
  };
  const window = { Otzaria: sdk, get indexedDB() { throw new Error('Unexpected cache read'); } };
  const document = { createElement() { return {}; }, body: { appendChild(script) {
    scripts.push(script.src); queueMicrotask(() => failScript ? script.onerror() : script.onload());
  } } };
  vm.runInNewContext(source, { window, document, console: { warn() {} }, Set, Promise });
  if (readyFirst) handlers.get('plugin.ready')();
  handlers.get('plugin.boot')({ app: { runMode: 'background' }, sessionId: 'fixture' });
  if (!readyFirst) handlers.get('plugin.ready')();
  await tick(); await tick();
  return { calls, scripts, handlers, window };
}

for (const settings of [{}, null, { auto: false }, { auto: false, sources: { otzar: true } }, { auto: 'true' }]) {
  test('no implicit background scan on startup: ' + JSON.stringify(settings), async () => {
    const result = await bootstrap({ settings });
    assert.deepEqual(result.scripts, []);
    assert.deepEqual(result.calls.map(x => x.method), ['storage.get', 'plugin.backgroundDone']);
    assert.equal(result.calls[0].args.key, 'refresh_settings_v1');
  });
}

for (const readyFirst of [true, false]) {
  test('explicit auto refresh starts once, readyFirst=' + readyFirst, async () => {
    const result = await bootstrap({ settings: { auto: true }, readyFirst });
    assert.deepEqual(result.scripts, ['catalog-runtime.js', 'catalog-work.js', 'catalog-store.js', 'catalog-source-pages.js', 'catalog-query.js', 'catalog-index-codec.js', 'script.js']);
    assert.equal(result.window.__bookCatalogBackgroundBoot.boot.sessionId, 'fixture');
    assert.equal(result.window.__bookCatalogBackgroundBoot.settings.auto, true);
    result.handlers.get('plugin.ready')(); await tick();
    assert.equal(result.scripts.length, 7);
    assert.deepEqual(result.calls.map(x => x.method), ['storage.get']);
  });
}

for (const fault of ['failScript', 'failSettings']) {
  test('background completion on ' + fault, async () => {
    const result = await bootstrap({ settings: { auto: true }, [fault]: true });
    assert.deepEqual(result.calls.map(x => x.method), ['storage.get', 'plugin.backgroundDone']);
    assert.equal(result.scripts.length, fault === 'failScript' ? 1 : 0);
  });
}

test('background manifest uses supported contributes entry and an interface-free page', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../manifest.json'), 'utf8'));
  assert.equal(manifest.contributes.background.entrypoint, 'background.html');
  assert.equal(manifest.minAppVersion, '0.9.98');
  const html = fs.readFileSync(path.join(__dirname, '../background.html'), 'utf8');
  assert.doesNotMatch(html, /stylesheet|xlsx|<dialog|<button/);
});
