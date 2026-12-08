'use strict';
// Browser acceptance of the real diagnostics panel against a local mock SDK.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { gunzipSync } = require('node:zlib');
const { createServer, launch, openCatalogue } = require('./helpers/browser-runtime.cjs');
(async () => {
  const server = await createServer({ count: 1200 });
  let browser, session;
  try {
    browser = await launch();
    session = await openCatalogue(browser, server);
    const { page, context } = session;
    await context.grantPermissions(['clipboard-read','clipboard-write']);
    const panel = page.locator('#book-catalog-search-diagnostics');
    await page.locator('#query').focus();
    await page.keyboard.press('Control+Shift+F12');
    await panel.waitFor({ state: 'visible' });
    assert.equal(await page.locator('#query').evaluate(e => document.activeElement === e), true, 'nonmodal panel preserves search focus');
    assert.equal(await panel.locator('[data-diag-stat]').count(), 7);
    assert.equal(await panel.locator('[data-diag-enabled]').isChecked(), false);
    await panel.locator('[data-diag-enabled]').check();
    await page.evaluate(() => __catalogTest.query('ספר'));
    await page.waitForFunction(() => document.querySelector('[data-diag-total]').textContent.includes('ms'));
    assert.equal(await panel.locator('[data-diag-query]').textContent(), 'ספר');
    assert.notEqual(await panel.locator('[data-diag-count]').textContent(), '—');
    assert.ok(Number((await panel.locator('[data-diag-stat="searches"]').textContent()).replaceAll(',', '')) >= 1);
    const downloadEvent = page.waitForEvent('download');
    await panel.locator('[data-diag-export]').click();
    const download = await downloadEvent;
    const raw = await fs.readFile(await download.path());
    const payload = JSON.parse(download.suggestedFilename().endsWith('.gz') ? gunzipSync(raw) : raw);
    assert.equal(payload.format, 'book-catalog-diagnostics-v2');
    assert.ok(Number.isInteger(payload.build.trackingId));
    assert.ok((await panel.locator('.diagnostics-title p').textContent()).includes('Build '+payload.build.trackingId));
    assert.equal(payload.session.detailed, true);
    assert.ok(payload.events.length > 0);
    await panel.locator('[data-diag-copy]').click();
    const summary = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()));
    assert.equal(summary.format, 'book-catalog-diagnostics-summary-v2');
    await page.evaluate(() => {
      document.documentElement.style.setProperty('--color-surface', '#201c18');
      document.documentElement.style.setProperty('--color-on-surface', '#f4e9df');
      document.documentElement.style.setProperty('--color-primary', '#ebc187');
      document.documentElement.style.setProperty('--color-surface-container-high', '#342d25');
      document.documentElement.style.setProperty('--color-surface-container-low', '#29231d');
    });
    assert.equal(await panel.evaluate(e => getComputedStyle(e).backgroundColor), 'rgb(32, 28, 24)');
    for (const {width,height} of [{width:1280,height:900},{width:460,height:730},{width:320,height:520},{width:600,height:350}]) {
      await page.setViewportSize({width,height});
      const fits = await panel.evaluate(e => {
        const r=e.getBoundingClientRect(), footer=e.querySelector('.diagnostics-footer').getBoundingClientRect();
        return r.left>=0 && r.right<=innerWidth+1 && r.top>=0 && r.bottom<=innerHeight+1 && footer.bottom<=r.bottom+1 && e.scrollWidth<=e.clientWidth+1;
      });
      assert.ok(fits, 'panel and actions must stay within viewport '+width+'×'+height);
      if (height >= 730) assert.ok(await panel.locator('.diagnostics-body').evaluate(e => e.scrollHeight <= e.clientHeight+1), 'normal viewport should show all diagnostic metrics without scrolling');
    }
    await page.setViewportSize({width:1280,height:900});
    page.once('dialog', d => d.accept());
    await panel.locator('[data-diag-clear]').click();
    assert.equal(await panel.locator('[data-diag-stat="searches"]').textContent(), '0');
    await panel.locator('[data-diag-close]').click();
    await panel.waitFor({state:'hidden'});
    await page.keyboard.press('Control+Shift+F12');
    await panel.waitFor({state:'visible'});
    assert.equal(await panel.locator('[data-diag-enabled]').isChecked(), true);
    assert.equal(await panel.count(), 1);
    assert.deepEqual(session.errors, []);
    console.log('Diagnostics browser acceptance: passed (RTL, metrics, export, clipboard, clear, theme, viewport, nonmodal, toggle).');
  } finally { await session?.context.close(); await browser?.close(); await server.close(); }
})().catch(e => {console.error(e); process.exitCode=1;});
