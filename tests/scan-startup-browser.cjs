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
    if(mode==='paused-restore') {
      await ui.goto(server.url);
      await ready();
      const digest=await ui.evaluate(()=>__catalogTest.resultDigest());
      await ui.evaluate(async()=>{
        // Put an unrelated record inside the first range. The reader must
        // fall back to the exact manifest keys without decoding the intruder.
        const keys=(await __catalogTest.storage.inspect()).chunkKeys.sort();
        if(keys.length<8)throw Error('expected multiple provider chunks');
        await new Promise((resolve,reject)=>{
          const open=indexedDB.open('book_catalog_cache_v1');
          open.onerror=()=>reject(open.error);
          open.onsuccess=()=>{
            const db=open.result,tx=db.transaction('catalogs','readwrite');
            tx.objectStore('catalogs').put({key:keys[0]+':interleaved',version:2,json:'invalid'});
            tx.oncomplete=()=>{db.close();resolve();};
            tx.onabort=()=>reject(tx.error);
          };
        });
      });
      await ui.addInitScript(()=>{
        const proto=IDBObjectStore.prototype,one=proto.get,many=proto.getAll;
        window.__chunkReads={ranges:0,singles:0,max:0};
        proto.get=function(key){
          if(String(key).startsWith('catalogChunk:'))__chunkReads.singles++;
          return one.apply(this,arguments);
        };
        proto.getAll=function(range,limit){
          if(String(range?.lower).startsWith('catalogChunk:')){
            __chunkReads.ranges++;
            __chunkReads.max=Math.max(__chunkReads.max,limit);
          }
          return many.apply(this,arguments);
        };
      });
      await ui.route('**/mock-sdk.js',async route=>{
        const response=await route.fetch();
        await route.fulfill({response,body:await response.text()+`
          { const on=Otzaria.on;
            Otzaria.on=(event,cb)=>on(event,payload=>{
              cb(payload);
              if(event==='plugin.boot')__host.emit('plugin.suspended');
            });
          }`});
      });
      await ui.goto(server.url+'?session');
      await ui.waitForTimeout(400);
      assert.equal(await ui.evaluate(()=>__catalogTest.state.hostBooks.length),0);
      assert.deepEqual(await ui.evaluate(()=>__chunkReads),{ranges:0,singles:0,max:0});
      await ui.evaluate(()=>__host.emit('plugin.resumed'));
      await ready();
      const reads=await ui.evaluate(()=>__chunkReads);
      assert.ok(reads.ranges>1 && reads.max<=8,JSON.stringify(reads));
      assert.ok(reads.singles>=8 && reads.singles<16,JSON.stringify(reads));
      assert.equal(await ui.evaluate(()=>__catalogTest.resultDigest()),digest);
      assert.equal((await stats(ui)).calls,0);
      const found=await ui.evaluate(()=>__catalogTest.query('ספר לבדיקה 00042'));
      assert.equal(found.rows,1);
      assert.ok(await ui.evaluate(()=>__catalogTest.displayedTitlesMatch()));
    } else if (['cached','off','background','suspended-worker','concurrent'].includes(mode)) {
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
    const modes=['paused-restore','fast','busy','now','manual','suspend','cached','off','background','concurrent','suspended-worker'];
    for(const mode of (process.argv.length>2?process.argv.slice(2):modes))
      await scenario(browser,server,mode);
    assert.deepEqual(server.failures,[]);
  }finally{await browser.close(); await server.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
