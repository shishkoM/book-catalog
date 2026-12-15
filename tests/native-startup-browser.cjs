'use strict';
const assert = require('node:assert/strict');
const { createServer, launch, openCatalogue } = require('./helpers/browser-runtime.cjs');

// Match the shape of library.getTree on Otzaria 0.9.98.3. The type mix is
// synthetic. Count bytes on the mock side only, never in the shipped plugin.
function installNativeFixture() {
  const flags = new URLSearchParams(location.search);
  if (flags.has('auto')) sessionStorage.setItem('auto','worker');
  if (flags.has('pdf')) sessionStorage.setItem('pdf-only','yes');
  Object.defineProperty(window, 'Otzaria', { configurable: true, set(sdk) {
    const allPdf = sessionStorage.getItem('pdf-only') === 'yes';
    const stats = window.__bridgeStats = { calls: 0, inflight: 0, peak: 0, largestBytes: 0,
      largestRecords: 0, records: 0, providerCalls: 0 };
    stats.preferenceReads = 0;
    const call = sdk.call.bind(sdk), on = sdk.on.bind(sdk);
    sdk.on = (name, cb) => on(name, data => {
      if (name === 'plugin.boot') {
        data.app.version = '0.9.98.3';
        delete data.sessionId;
        if (flags.has('session')) data.restore = {reason:'session',state:data.restore?.state};
        if (location.pathname.endsWith('background.html')) data.app.runMode='background';
        data.permissions = sessionStorage.getItem('auto') === 'no-worker' ? [] : ['app.run_on_startup'];
      }
      cb(data);
    });
    sdk.call = async (method, args = {}) => {
      if (method === 'library.refreshUserBooks') return { success: true, data: {} };
      if (method === 'storage.get' && args.key === 'manual_books_v1') return { success: true, data: [] };
      if (method === 'storage.get' && args.key === 'refresh_settings_v1') {
        if (++stats.preferenceReads === 2 && flags.has('busy'))
          await new Promise(done=>setTimeout(done,320));
        const settings = await call(method, args);
        settings.auto = !!sessionStorage.getItem('auto');
        settings.sources.hebrewbooks = sessionStorage.getItem('missing-optional') === 'yes';
        return {success:true, data:settings};
      }
      if (/^(database\.|network\.|settings.getMany)/.test(method)) stats.providerCalls++;
      if (method !== 'library.getTree') return call(method,args);
      if (!stats.calls) stats.firstRequestMs = performance.now() - window.__host.bootAt;
      const folders = ['ספרים אישיים','א','ב','ג','ד','ה','ו'];
      const make = (title,parent='') => ({ title, path:parent+'/'+title, categories:[], ...(args.includeBooks ? {books:[]} : {}) });
      const root = make('');
      root.categories = folders.map(t=>make(t));
      const personal = root.categories[0];
      for (let i=0;i<12;i++) personal.categories.push(make('תיקיה '+i,personal.path));
      const part = args.path === '/' ? root : root.categories.find(c=>c.path===args.path);
      stats.calls++; stats.peak = Math.max(stats.peak,++stats.inflight);
      try {
        await new Promise(resolve=>setTimeout(resolve,4));
        if (args.includeBooks && args.path===personal.path && sessionStorage.getItem('interrupt')==='yes' &&
            (!args.types || args.types.includes('docx'))) return {success:false,error:{code:'error.timeout',message:'synthetic timeout'}};
        let count = 0;
        if (args.includeBooks) {
          const index = root.categories.indexOf(part);
          const start = index === 0 ? 0 : 19296 + (index-1)*1400;
          const end = index === 0 ? 19296 : index === 6 ? 27700 : start+1400;
          for (let i=start; i<end; i++) {
            const type=index ? 'text' : allPdf ? 'pdf' : ['pdf','doc','docx','text'][i%4];
            if (args.types && !args.types.includes(type)) continue;
            const title = 'ספר לבדיקה ' + String(i).padStart(5,'0');
            const dest = index || i < 96 ? part : personal.categories[Math.floor((i-96)/1600)];
            dest.books.push({id:i+1, title, bookId:title, bookUid:'fixture-'+i, source:index?'library':'user', type,author:'מחבר בדיקה',topics:['נושא','בדיקה']});
            count++;
          }
        }
        const json = JSON.stringify({success:true,data:part,error:null});
        stats.largestBytes=Math.max(stats.largestBytes,new TextEncoder().encode(json).byteLength);
        stats.largestRecords=Math.max(stats.largestRecords,count);
        stats.records+=count;
        return JSON.parse(json);
      } finally { stats.inflight--; }
    };
    Object.defineProperty(window,'Otzaria',{value:sdk,configurable:true,writable:true});
  }});
}

async function trial(browser, ref) {
  const server = await createServer({ count: 10, ref });
  let session;
  try {
    session = await openCatalogue(browser, server, installNativeFixture);
    const { page } = session;
    page.setDefaultTimeout(30000);
    const measure = async () => {
      await page.waitForFunction(() => window.__catalogTest?.fullViewReady() && __catalogTest.state.hostBooks.length===27700);
      await page.evaluate(()=>__catalogTest.idle());
      return page.evaluate(async () => ({
        ...__bridgeStats, digest:await __catalogTest.resultDigest(),
        unique:new Set(__catalogTest.state.hostBooks.map(b=>b.bookUid)).size, count:__catalogTest.snapshot().rows
      }));
    };
    const cold = await measure();
    assert.equal(cold.unique,27700);
    assert.equal(cold.count,27700);
    if (!ref) {
      assert.equal(cold.peak,1);
      assert.equal(cold.largestRecords,4824);
    }
    await page.evaluate(()=>sessionStorage.setItem('missing-optional','yes'));
    await page.reload();
    const warm = await measure();
    assert.equal(warm.digest,cold.digest);
    assert.equal(warm.calls,0);
    if (!ref) {
      assert.equal(warm.providerCalls,0);
      await page.evaluate(()=>sessionStorage.setItem('interrupt','yes'));
      await page.click('#refreshLibraries');
      await page.waitForFunction(()=>__bridgeStats.calls>=4 && !document.querySelector('#refreshLibraries').disabled);
      assert.equal(await page.evaluate(()=>__catalogTest.state.hostBooks.length),27700);
      await page.reload();
      const recovered=await measure();
      assert.equal(recovered.calls,0);
      assert.equal(recovered.digest,cold.digest);
      await page.evaluate(()=>{sessionStorage.removeItem('interrupt');sessionStorage.setItem('pdf-only','yes');sessionStorage.removeItem('missing-optional');});
      await page.reload();
      await measure();
      await page.click('#refreshLibraries');
      await page.waitForFunction(()=>__bridgeStats.calls>0 && !document.querySelector('#refreshLibraries').disabled);
      const singleType=await measure();
      assert.equal(singleType.unique,27700);
      assert.equal(await page.evaluate(()=>__catalogTest.state.hostBooks.filter(b=>b.type==='pdf').length),19296);
      await page.reload();
      assert.equal((await measure()).calls,0);
      assert.equal(await page.evaluate(()=>__catalogTest.state.hostBooks.filter(b=>b.type==='pdf').length),19296);
      // The per-source refresh in settings must also republish the
      // complete cache. Change the data without changing its row count.
      await page.evaluate(()=>sessionStorage.removeItem('pdf-only'));
      await page.reload();
      await measure();
      await page.click('#settingsButton');
      await page.click('#refreshSettingsRow');
      await page.click('#refreshSourceList .source-refresh-now');
      await page.waitForFunction(()=>document.querySelector('#notice').textContent.includes('אוצריא רועננה'));
      await page.reload();
      assert.equal((await measure()).calls,0);
      assert.equal(await page.evaluate(()=>__catalogTest.state.hostBooks.filter(b=>b.type==='pdf').length),4824);
      await page.evaluate(()=>sessionStorage.setItem('auto','worker'));
      await page.reload();
      assert.equal((await measure()).calls,0);
      await page.evaluate(()=>sessionStorage.setItem('auto','no-worker'));
      await page.reload();
      await page.waitForFunction(()=>__bridgeStats.records===27700);
      assert.equal((await measure()).peak,1);
      console.log(JSON.stringify({singleType}));
    }
    assert.deepEqual(session.errors,[]);
    assert.deepEqual(session.externalRequests,[]);
    assert.deepEqual(server.failures,[]);
    console.log(JSON.stringify({ref:ref||'current',cold,warm}));
    return cold.digest;
  } finally { await session?.context.close(); await server.close(); }
}

module.exports = {installNativeFixture};
if (require.main === module) (async()=>{
  const browser=await launch();
  try {
    const before=process.argv[2]?await trial(browser,process.argv[2]):null;
    const after=await trial(browser,null);
    if (before) assert.equal(after,before);
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
