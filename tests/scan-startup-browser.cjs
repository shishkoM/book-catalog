'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {createServer,launch}=require('./helpers/browser-runtime.cjs');
const {installNativeFixture}=require('./native-startup-browser.cjs');
async function scenario(browser,server,mode) {
  const context=await browser.newContext({locale:'he-IL'});
  const errors=[];
  try {
    await context.addInitScript(installNativeFixture);
    await context.route('**/*',r=>r.request().url().startsWith(server.url)?r.continue():r.abort());
    const ui=await context.newPage();
    const check=page=>{
      page.setDefaultTimeout(30000);
      page.on('pageerror',e=>errors.push(e.message.slice(0,240)));
    };
    check(ui);
    const stats=p=>p.evaluate(()=>({...__bridgeStats}));
    const ready=async()=>{
      await ui.waitForFunction(()=>window.__catalogTest?.fullViewReady() && __catalogTest.state.hostBooks.length===27700);
      await ui.evaluate(()=>__catalogTest.idle());
    };
    const worker=async()=>{
      const bg=await context.newPage();
      check(bg);
      await bg.route('**/background.html*',r=>r.fulfill({contentType:'text/html',body:fs.readFileSync('background.html','utf8').replace('<body>','<body><script src="fixture.js"></script><script src="mock-sdk.js"></script>')}));
      await bg.route('**/script.js',r=>r.fulfill({contentType:'application/javascript',body:fs.readFileSync('script.js','utf8')}));
      await bg.goto(server.url+'background.html?auto&pdf');
      await bg.waitForFunction(()=>window.__host?.calls['plugin.backgroundDone']===1);
      return bg;
    };
    if (['cached','off','background','suspended-worker','concurrent'].includes(mode)) {
      await ui.goto(server.url);
      await ready();
      await ui.goto(server.url+'?session'+(['cached','suspended-worker','concurrent'].includes(mode)?'&auto&pdf':''));
      if (mode==='suspended-worker') await ui.evaluate(()=>__host.emit('plugin.suspended'));
      await ui.waitForFunction(()=>window.__host?.bootPaintMs>0);
      assert.equal((await stats(ui)).calls,0);
      if(mode==='suspended-worker') {
        const bg=await worker();
        assert.equal((await stats(bg)).calls,12);
        assert.equal((await stats(ui)).calls,0);
        await ui.evaluate(()=>__host.emit('plugin.resumed'));
        await ui.waitForFunction(()=>__catalogTest.state.hostBooks.filter(b=>b.type==='pdf').length===19296);
        await ui.waitForTimeout(1800);
        assert.equal((await stats(ui)).calls,0);
      } else if(mode==='concurrent') {
        const bg=await worker();
        await ui.waitForFunction(()=>__catalogTest.state.hostBooks.filter(b=>b.type==='pdf').length===19296);
        await ready();
        assert.equal((await stats(bg)).calls+(await stats(ui)).calls,12);
      } else if(mode==='cached') {
        await ui.waitForFunction(()=>__bridgeStats.calls===12 && __catalogTest.state.hostBooks.filter(b=>b.type==='pdf').length===19296);
        await ready();
        const bg=await worker();
        assert.equal((await stats(bg)).calls,0);
        assert.equal((await stats(ui)).calls,12);
      } else if(mode==='background') {
        const bg=await worker();
        assert.equal((await stats(bg)).calls,12);
        await ui.waitForFunction(()=>__catalogTest.state.hostBooks.filter(b=>b.type==='pdf').length===19296);
        assert.equal((await stats(ui)).calls,0);
      } else {
        await ui.waitForTimeout(1500);
        assert.equal((await stats(ui)).calls,0);
      }
    } else {
      await ui.goto(server.url+'?session&pdf'+(mode==='busy'?'&busy':''));
      await ui.waitForSelector('#startCatalogNow',{state:'visible'});
      assert.equal((await stats(ui)).calls,0);
      if (mode==='now') await ui.click('#startCatalogNow');
      if (mode==='manual') await ui.click('#refreshLibraries');
      if (mode==='suspend') {
        await ui.evaluate(()=>__host.emit('plugin.suspended'));
        await ui.waitForTimeout(1500);
        assert.equal((await stats(ui)).calls,0);
        await ui.evaluate(()=>__host.emit('plugin.resumed'));
      }
      await ready();
      if(mode==='manual'||mode==='now') await ui.waitForTimeout(1300);
      const result=await stats(ui);
      assert.equal(result.calls,12);
      assert.equal(result.peak,1);
      assert.equal(result.records,27700);
      assert.equal(result.largestRecords,19296);
      assert.equal(await ui.locator('#startupWait').isVisible(),false);
      if(mode==='manual'||mode==='now')assert.equal(result.preferenceReads,1);
      if(mode==='fast')assert.ok(result.firstRequestMs>=1050);
      if(mode==='busy')assert.ok(result.firstRequestMs>=2800);
    }
    assert.deepEqual(errors,[]);
    const {firstRequestMs,calls,preferenceReads}=await stats(ui);
    console.log(JSON.stringify({mode,firstRequestMs,calls,preferenceReads,paintMs:await ui.evaluate(()=>__host.bootPaintMs)}));
  }finally{await context.close();}
}
(async()=>{
  const server=await createServer({count:10}),browser=await launch();
  try{
    const modes=['fast','busy','now','manual','suspend','cached','off','background','concurrent','suspended-worker'];
    for(const mode of (process.argv.length>2?process.argv.slice(2):modes))
      await scenario(browser,server,mode);
    assert.deepEqual(server.failures,[]);
  }finally{await browser.close(); await server.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
