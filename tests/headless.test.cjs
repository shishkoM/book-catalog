'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSearchRuntime } = require('./helpers/search-runtime.cjs');

function backgroundRuntime({ fail = false, auto = false, cached = true } = {}) {
  const runtime = loadSearchRuntime({
    extraExports: 'init, render, finishBackgroundStartup, getTrace() { return trace; },',
    setup: `
      const trace = [];
      window.__bookCatalogBackgroundBoot = {};
      window.Otzaria = {};
      appBootSeen = true; sdkReady = true; appRunMode = 'background';
      resolvePluginBoot({ app: { runMode: 'background' } }); resolveSdkReady();
      state.refreshSettings = normalizeRefreshSettings({ auto: ${auto} });
      loadCachedHostBooks = async () => { trace.push('cache'); state.hostBooks = ${cached ? "[{ id: 'fixture', title: 'ספר' }]" : "[]"}; };
      loadManualBooks = async () => { trace.push('personal'); };
      loadPersonalFolderSettings = async () => { trace.push('folders'); };
      loadHostBooks = async () => { trace.push('host'); };
      startCatalogBackgroundQueue = async options => { trace.push({ queue: options }); ${fail ? "throw new Error('source unavailable');" : ""} };
      sdkCall = async method => { trace.push(method); return true; };
      bindEvents = () => { throw new Error('Background attempted UI binding'); };
      // No getElementById or catalog DOM is provided, so foreground work fails.
    `
  });
  return runtime;
}

test('background runtime initializes only data work and completes exactly once', async () => {
  const runtime = backgroundRuntime();
  await runtime.init();
  runtime.render();
  await runtime.finishBackgroundStartup();
  const trace = JSON.parse(JSON.stringify(runtime.getTrace()));
  assert.deepEqual(trace, ['cache', 'personal', 'folders', { queue: { onlyMissing: true } }, 'plugin.backgroundDone']);
  assert.equal(runtime.state.loading, false);
  assert.equal(Object.keys(runtime.el).length, 0);
});

test('background auto refresh requests host data and still completes on provider failure', async () => {
  const runtime = backgroundRuntime({ fail: true, auto: true });
  await runtime.init();
  const trace = JSON.parse(JSON.stringify(runtime.getTrace()));
  assert.deepEqual(trace, ['cache', 'personal', 'folders', 'host', { queue: { onlyMissing: false } }, 'plugin.backgroundDone']);
});
