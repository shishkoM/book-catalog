'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const { createStartupWait } = require('../catalog-runtime.js');
function simulate(elapsedMs = 0) {
  let blocked=false, now=0, ticket=0, latency=4, calls=0;
  const queue=new Map();
  const wait=createStartupWait({
    elapsedMs, canStart:()=>!blocked, clock:()=>now,
    schedule(fn,ms){ queue.set(++ticket, {fn,ms}); return ticket; },
    unschedule(id){queue.delete(id);},
    async probe(){calls++; now+=latency; return true;}
  });
  return {wait,queue,stats:()=>({calls,now}),block(x){blocked=x;},
    async next(delay=4){
      assert.equal(queue.size,1);
      const [id,item]=queue.entries().next().value;
      queue.delete(id);
      now+=item.ms;
      latency=delay;
      await item.fn();
    }};
}
test('responsive host starts after two small reads, once',async()=>{
  const x=simulate();
  await x.next(); await x.next();
  assert.equal(await x.wait.ready,'responsive');
  assert.deepEqual(x.stats(),{calls:2,now:1108});
  x.wait.resume(); x.wait.now();
  assert.equal(x.queue.size,0);
});
test('a slow host breaks the fast streak and is rechecked with backoff',async()=>{
  const x=simulate();
  await x.next(); await x.next(350); await x.next();
  assert.equal(x.queue.size,1);
  await x.next();
  assert.equal(await x.wait.ready,'responsive');
  assert.equal(x.stats().calls,4);
  assert.ok(x.stats().now>3000);
});
test('an overloaded host has bounded reads and never authorizes a full scan',async()=>{
  const x=simulate();
  for(let i=0;i<8;i++)await x.next(360);
  assert.equal(await x.wait.ready,'busy');
  assert.equal(x.queue.size,0);
});
test('suspended tabs pause without polling, resume without timer duplication',async()=>{
  const x=simulate(); x.block(true); await x.next(); x.wait.resume();
  assert.equal(x.queue.size,0);
  assert.equal(x.stats().calls,0);
  x.block(false); x.wait.resume(); x.wait.resume();
  await x.next(); await x.next();
  assert.equal(await x.wait.ready,'responsive');
});
test('immediate load or cancellation wins even during a late SDK callback',async()=>{
  for (const manual of [true,false]) {
    let callback, finish;
    const wait=createStartupWait({probe:()=>new Promise(done=>{finish=done;}),
      schedule(fn){callback=fn;return 0;},unschedule(){}});
    const inFlight=callback();
    if(manual)wait.now();else wait.cancel();
    assert.equal(await wait.ready,manual?'requested':'cancelled');
    finish(true); await inFlight;
    assert.equal(await wait.ready,manual?'requested':'cancelled');
  }
});

test('a restored catalogue consumes only the first grace period, never either probe or a retry',async()=>{
  for(const [elapsed,expected] of [[420,688],[1200,358],[-3,1108],[NaN,1108]]) {
    const x=simulate(elapsed);
    await x.next();
    assert.equal(x.queue.size,1);
    await x.next();
    assert.equal(await x.wait.ready,'responsive');
    assert.deepEqual(x.stats(),{calls:2,now:expected});
  }
  const slow=simulate(900);
  await slow.next(250); await slow.next(); await slow.next();
  assert.equal(await slow.wait.ready,'responsive');
  assert.deepEqual(slow.stats(),{calls:3,now:2108});
});
