# Chromium integration and measurement

These tools run the packaged HTML, CSS and JavaScript in real Chromium. They use
synthetic Hebrew catalogue records and a local mock of the Otzaria SDK. DOM,
focus, Shadow DOM, ResizeObserver, IndexedDB, animation frames and Blob workers
are browser features under test. They do **not** prove behavior inside a native
Otzaria installation, its WebView/CSP, or its operating-system process memory.

## Reproducible CI commands

Use Node22 or newer, Python3 for the existing package builder, and Playwright:

```sh
npm install --no-save --package-lock=false playwright@1.62.1
npx playwright install --with-deps chromium
node --test tests/*.test.cjs
node tests/ui-browser.cjs --count 10000 --cycles 30 --output artifacts/ui-browser.json
node tests/excel-browser.cjs --cycles 30
node scripts/browser-benchmark.cjs --count 10000 --cycles 30 --boot-samples 3 --output artifacts/browser-10k.json
```

`PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` or `CHROMIUM_PATH` may select an existing
browser. Otherwise the Playwright-managed Chromium binary is used. The suite does
not attempt a browser download itself. Keep the JSON report and failure PNG as
CI artifacts even when an assertion fails.

The comparison reads pinned baseline commit
`61873ffe95c67f5c26d1fabeca21cd77119accf0` from Git. Checkout full history in CI.
`--baseline-ref REF` selects another source snapshot; `--no-baseline` measures
only the current files. The report records source SHA-256, byte length, fixture
SHA-256, seed, browser version and environment. Both sources use the same SDK
fixture and browser instrumentation.

Run the larger cases in a dedicated/manual performance workflow:

```sh
node scripts/browser-benchmark.cjs --count 100000 --cycles 30 --boot-samples 3 --output artifacts/browser-100k.json
node scripts/browser-benchmark.cjs --count 300000 --cycles 30 --boot-samples 3 --output artifacts/browser-300k.json
```

Large catalogues need a runner with sufficient RAM and a longer job timeout.
Do not convert an unrun case into a passing result. The report retains every
observation; P95 is emitted only for a series with at least30 samples.

## What is checked

The UI acceptance run uses actual event handlers and rendered controls to check:

- Bounded main-list DOM, one-row edge reuse and native focus preservation.
- Hebrew RTL, zoom60–160%, current viewport coverage and keyboard navigation.
- A live catalogue moved under a real ShadowRoot and a separate host scroller;
  ancestry/scroll-owner rediscovery and End navigation after reparenting.
- Checkbox, select-all and Space selection over personal records.
- Thirty query/author/topic/edition/suspend-resume cycles, bounded modal DOM and
  release of closed modal nodes/scroll callbacks.
- An unsaved editor snapshot that disables simulated eviction, and injected SDK
  storage quota failure that leaves personal records unchanged.
- Real reload with query, unsent input draft, selected IDs and logical row position
  restored; the mocked host tree is not rescanned when the committed cache exists.
- Corruption of a derived IndexedDB search record followed by valid result
  recovery. The primary catalogue and personal records remain available.
- Real IndexedDB chunk reuse for a timestamp-only edit, followed by an injected
  final-publication quota failure and retry. The browser executes actual atomic
  transactions; quota exhaustion itself is deliberately injected at the put.
- Two tabs refreshing the same source concurrently, first with native Web Locks
  and then with the IndexedDB lease fallback. The waiting tab must adopt the
  committed provider without invoking its simulated SDK payload loader.
- Final disposal of UI listeners, observers, pending frames, rows and display cache.

The Excel browser harness has its own file-origin setup and actual workers. It is
run separately to cover offline bundled resource loading, import/export,
cancellation, worker/message failures and cleanup. Its SDK save operation is
mocked; a real operating-system Save dialog is outside browser automation here.

## What is measured

| Output | Meaning and limit |
|---|---|
| Cold boot to paint opportunity | Fresh browser context and IndexedDB; starts before application scripts, after the synthetic SDK fixture is prepared. |
| Warm boot to paint opportunity | Real reload after a committed catalogue/cache in the same context. |
| Query to paint opportunity | Actual search launch through the production coordinator, followed by animation-frame boundaries after result DOM commitment. This is not a compositor presentation timestamp. |
| Long tasks | Browser `PerformanceObserver` entries, including start time/duration, capped at10,000 entries per page. |
| Retained JS heap | `Runtime.getHeapUsage` after `HeapProfiler.collectGarbage`; main JavaScript isolate only. The mock SDK fixture is also retained in this isolate in both versions. |
| Sampled peak heap | Maximum actual `performance.memory.usedJSHeapSize` observed every100ms with precise-memory info enabled. Shorter peaks can be missed; it is not process RSS or a guaranteed maximum. |
| DOM/listeners | Actual `Memory.getDOMCounters` and mounted-row counts; acceptance also samples while dialogs are open. |
| Task/layout/style work | `Performance.getMetrics` deltas. `threadTicks` is requested for CPU-time accounting; fallback `timeTicks` is labeled in the report. Neither is total native-host/worker CPU. |
| Workers | Actual worker construction/termination counters around the shipped worker path, with active and maximum counts. |

The benchmark alternates baseline/current boot order between trials, separates
first-query/index preparation from repeated queries, and checks result counts and
leading identities. Absolute elapsed times on shared CI runners are observations,
not acceptance thresholds. Use the same runner/browser/fixture when comparing
revisions. The Node-only microbenchmark remains useful for exact full-result
identity checks and isolated algorithms; it does not replace this browser run.

## Layout ownership

The main catalogue uses one pending frame for row, header, grid and horizontal
synchronization work. Geometry is read before writes. Ordinary scrolling reads
scroll offsets while cached dimensions and scroll-owner discovery are reused.
Resize, font load, zoom, relevant layout/style changes and composed-ancestor
reparenting invalidate that cache. Persistent listeners and observers have a
single teardown owner. Display strings are limited to128 recently visible rows
and1MiB of estimated owned text/entry storage and are cleared for a new result
snapshot; the complete catalogue is never preformatted into a cell matrix.

Production-code unit tests verify the read/write order, one-frame coalescing,
geometry reuse over20 scroll frames, reparent invalidation, bounded display cache
and disposal. Real-browser results are produced only by the commands above.

## Protocol references

- [Playwright CDPSession](https://playwright.dev/docs/api/class-cdpsession)
- [Chrome DevTools Runtime.getHeapUsage](https://chromedevtools.github.io/devtools-protocol/tot/Runtime/#method-getHeapUsage)
- [Chrome DevTools Performance domain](https://chromedevtools.github.io/devtools-protocol/tot/Performance/)
- [Chrome DevTools Memory.getDOMCounters](https://chromedevtools.github.io/devtools-protocol/tot/Memory/#method-getDOMCounters)
- [Chrome DevTools HeapProfiler.collectGarbage](https://chromedevtools.github.io/devtools-protocol/tot/HeapProfiler/#method-collectGarbage)
