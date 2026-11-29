'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadSearchRuntime } = require('./helpers/search-runtime.cjs');
const tick = () => new Promise(resolve => setImmediate(resolve));

function schedulingRuntime() {
  const runtime = loadSearchRuntime({
    extraExports: `
      scheduleIndexReleaseMaintenance, runIndexReleaseMaintenance,
      scheduleRelatedIndexesRestoreAfterWarmup,
      setSuspended(value) { pluginSuspended = value; },
      setRunMode(value) { appRunMode = value; },
      emitLifecycle(event) { lifecycleHandlers.get(event)(); },
      fireTimer() { scheduledTimers.shift()(); },
      fireIdle() { scheduledIdle.shift()(); },
      holdNextAudit() { holdAudit = true; },
      releaseAudit() { finishAudit({ existingKeys: ['topicsIndex'], receipts: {} }); },
      schedulingState() { return {
        ...schedulingTrace, suspended: pluginSuspended,
        timers: scheduledTimers.length, idle: scheduledIdle.length,
        maintenanceRunning: indexReleaseMaintenanceRunning,
        maintenanceReason: indexReleaseMaintenanceState.reason,
        relatedScheduled: relatedRestoreAfterWarmupScheduled,
      }; },
    `,
    setup: `
      const schedulingTrace = { audits: 0, restores: 0, warmups: 0 };
      const scheduledTimers = [], scheduledIdle = [], lifecycleHandlers = new Map();
      let holdAudit = false, finishAudit;
      setTimeout = callback => { scheduledTimers.push(callback); return scheduledTimers.length; };
      requestIdleCallback = callback => { scheduledIdle.push(callback); return scheduledIdle.length; };
      readIndexReleaseAudit = async () => {
        schedulingTrace.audits += 1;
        if (holdAudit) {
          holdAudit = false;
          return new Promise(resolve => { finishAudit = resolve; });
        }
        return { existingKeys: [], receipts: {} };
      };
      ensureDerivedIndexesRestored = async () => { schedulingTrace.restores += 1; };
      scheduleShortSearchWarmup = () => { schedulingTrace.warmups += 1; };
      flushCatalogRestoreState = async () => {};
      catalogueStartupMetrics.firstRowsCommittedMs = 0;
      window.Otzaria = { on(event, handler) { lifecycleHandlers.set(event, handler); } };
      registerLifecycleListeners();
    `,
  });
  runtime.setBooks([{ id: 'fixture', title: 'ספר' }]);
  return runtime;
}

test('suspended release maintenance neither queues a timer nor starts a direct audit', async () => {
  const runtime = schedulingRuntime();
  runtime.setSuspended(true);
  runtime.scheduleIndexReleaseMaintenance();
  await runtime.runIndexReleaseMaintenance();
  const state = runtime.schedulingState();
  assert.equal(state.timers, 0);
  assert.equal(state.audits, 0);
  assert.equal(state.maintenanceRunning, false);
});

test('a release-maintenance timer queued before suspension does not start work', async () => {
  const runtime = schedulingRuntime();
  runtime.scheduleIndexReleaseMaintenance();
  assert.equal(runtime.schedulingState().timers, 1);
  runtime.setSuspended(true);
  runtime.fireTimer();
  await tick();
  const state = runtime.schedulingState();
  assert.equal(state.audits, 0);
  assert.equal(state.timers, 0);
  assert.equal(state.maintenanceRunning, false);
});

test('release maintenance stops after an in-flight audit when suspended and does not enqueue retries', async () => {
  const runtime = schedulingRuntime();
  runtime.holdNextAudit();
  const running = runtime.runIndexReleaseMaintenance();
  assert.equal(runtime.schedulingState().audits, 1);
  runtime.setSuspended(true);
  runtime.releaseAudit();
  await running;
  const state = runtime.schedulingState();
  assert.equal(state.audits, 1, 'no per-index or final audit follows the suspended checkpoint');
  assert.equal(state.timers, 0);
  assert.equal(state.maintenanceRunning, false);
});

test('delayed related-index restore rechecks suspension and can be scheduled after resume', async () => {
  const runtime = schedulingRuntime();
  const books = runtime.combinedBooks();
  runtime.scheduleRelatedIndexesRestoreAfterWarmup(books);
  assert.equal(runtime.schedulingState().idle, 1);
  runtime.setSuspended(true);
  runtime.fireIdle();
  await tick();
  assert.equal(runtime.schedulingState().restores, 0);
  assert.equal(runtime.schedulingState().relatedScheduled, false);
  runtime.setSuspended(false);
  runtime.scheduleRelatedIndexesRestoreAfterWarmup(books);
  runtime.fireIdle();
  await tick();
  assert.equal(runtime.schedulingState().restores, 1);
  assert.equal(runtime.schedulingState().relatedScheduled, false);
});

test('foreground resume schedules release maintenance again with short-index warmup', () => {
  const runtime = schedulingRuntime();
  runtime.setSuspended(true);
  runtime.emitLifecycle('plugin.resumed');
  const state = runtime.schedulingState();
  assert.equal(state.suspended, false);
  assert.equal(state.warmups, 1);
  assert.equal(state.timers, 1);
  assert.equal(state.maintenanceReason, 'plugin-resumed');
});

test('background resume does not schedule foreground index work', () => {
  const runtime = schedulingRuntime();
  runtime.setRunMode('background');
  runtime.setSuspended(true);
  runtime.emitLifecycle('plugin.resumed');
  const state = runtime.schedulingState();
  assert.equal(state.suspended, false);
  assert.equal(state.warmups, 0);
  assert.equal(state.timers, 0);
});
