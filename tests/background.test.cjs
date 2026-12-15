'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../catalog-background.js'), 'utf8');
const runtime = fs.readFileSync(path.join(__dirname, '../catalog-runtime.js'), 'utf8');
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
  const timers = new Map(), events = new Map();
  let sequence = 0;
  const window = { Otzaria: sdk, addEventListener(event, fn) { events.set(event,fn); },
    removeEventListener(event) { events.delete(event); }, get indexedDB() { throw new Error('Unexpected cache read'); } };
  const document = { createElement() { return {}; }, body: { appendChild(script) {
    scripts.push(script.src); queueMicrotask(() => failScript ? script.onerror() : script.onload());
  } } };
  const context = vm.createContext({ window, document, console: { warn() {} }, Set, Promise,
    performance: { now: () => 0 },
    setTimeout(fn, ms) { timers.set(++sequence, { fn, ms }); return sequence; },
    clearTimeout(id) { timers.delete(id); } });
  vm.runInContext(runtime, context);
  vm.runInContext(source, context);
  if (readyFirst) handlers.get('plugin.ready')();
  handlers.get('plugin.boot')({ app: { runMode: 'background' }, sessionId: 'fixture' });
  if (!readyFirst) handlers.get('plugin.ready')();
  await tick(); await tick();
  async function next() {
    const [id,timer] = timers.entries().next().value;
    timers.delete(id);
    await timer.fn(); await tick();
    return timer.ms;
  }
  return { calls, scripts, handlers, window, timers, next, events };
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
    assert.deepEqual(result.scripts, ['catalog-runtime.js']);
    assert.equal(await result.next(),750);
    assert.deepEqual(result.scripts, ['catalog-runtime.js']);
    assert.equal(await result.next(),350);
    assert.equal(result.timers.size,0);
    assert.deepEqual(result.scripts, ['catalog-runtime.js', 'catalog-work.js', 'catalog-store.js', 'catalog-source-pages.js', 'catalog-query.js', 'catalog-index-codec.js', 'script.js']);
    assert.equal(result.window.__bookCatalogBackgroundBoot.boot.sessionId, 'fixture');
    assert.equal(result.window.__bookCatalogBackgroundBoot.settings.auto, true);
    result.handlers.get('plugin.ready')(); await tick();
    assert.equal(result.scripts.length, 7);
    assert.deepEqual(result.calls.map(x => x.method), ['storage.get','storage.get','storage.get']);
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

test('disabling automatic refresh during startup prevents script and data loads', async () => {
  const settings = {auto:true};
  const result = await bootstrap({settings});
  await result.next();
  settings.auto=false;
  await result.next();
  assert.deepEqual(result.scripts,['catalog-runtime.js']);
  assert.equal(result.timers.size,0);
  assert.equal(result.calls.at(-1).method,'plugin.backgroundDone');
});
test('closing the background page cancels its pending wakeup', async () => {
  const result = await bootstrap({settings:{auto:true}});
  result.events.get('pagehide')({persisted:false});
  await tick();
  assert.equal(result.timers.size,0);
  assert.deepEqual(result.scripts,['catalog-runtime.js']);
  assert.deepEqual(result.calls.map(x=>x.method),['storage.get','plugin.backgroundDone']);
});
