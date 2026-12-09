import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInbox } from '../src/inbox.js';
import { createApp } from '../server/app.js';
import { requestJSON } from '../src/json-request.js';

const message=seq=>({id:`message-${seq}`,seq,read_at:null});
test('history is fetched once, concurrent refreshes serialize and explicit read survives sync',async()=>{
  const calls=[],data=Array.from({length:205},(_,i)=>message(i+1));
  const inbox=createInbox(async after=>{calls.push(after);return data.filter(m=>m.seq>after).slice(0,100);});
  assert.equal((await inbox.sync()).length,205);assert.deepEqual(calls,[0,100,200]);calls.length=0;
  data.push(message(206));const [a,b]=await Promise.all([inbox.sync(),inbox.sync()]);
  assert.deepEqual(calls,[205,206]);assert.equal(a.length,206);assert.deepEqual(a,b);
  inbox.markRead('message-1');assert.ok((await inbox.sync())[0].read_at);
});
test('failed catchup does not skip earlier pages, and separate identities start empty',async()=>{
  let fail=true;const calls=[];
  const inbox=createInbox(async after=>{calls.push(after);if(after===100&&fail)throw Error('offline');return after===0?Array.from({length:100},(_,i)=>message(i+1)):[];});
  await assert.rejects(inbox.sync(),/offline/);fail=false;assert.equal((await inbox.sync()).length,100);
  assert.deepEqual(calls,[0,100,0,100]);assert.deepEqual(await createInbox(async()=>[]).sync(),[]);
});
test('read receipts update cached messages without refetching bodies',async()=>{
  const calls=[];let receipts=[];
  const inbox=createInbox(async after=>{calls.push(after);return after?[]:[message(1)];},async()=>receipts);
  await inbox.sync();receipts=[{id:'message-1',read_at:'2026-12-08T12:00:00.000Z'}];
  assert.equal((await inbox.sync())[0].read_at,receipts[0].read_at);assert.deepEqual(calls,[0,1]);
});
test('receipt 503 preserves old read state while new bodies commit and receipts retry independently',async()=>{
  const calls=[],data=[message(1)];let fail=false,receipts=[];
  const inbox=createInbox(async after=>{calls.push(after);return data.filter(m=>m.seq>after);},async()=>{
    if(fail)throw Object.assign(new Error('receipts unavailable'),{status:503});return receipts;
  });
  await inbox.sync();inbox.markRead('message-1');data.push(message(2));fail=true;
  const during=await inbox.sync();assert.equal(during.length,2);assert.ok(during[0].read_at);assert.equal(during[1].read_at,null);
  fail=false;receipts=[{id:'message-2',read_at:'2026-12-08T12:00:00.000Z'}];
  const recovered=await inbox.sync();assert.equal(recovered.length,2);assert.equal(recovered[1].read_at,receipts[0].read_at);
  assert.deepEqual(calls,[0,1,2]);
});
test('receipt authorization errors propagate and cannot publish a newly fetched body',async()=>{
  for(const status of [401,403]){
    let fail=true;const calls=[];
    const inbox=createInbox(async after=>{calls.push(after);return after?[]:[message(1)];},async()=>{
      if(fail)throw Object.assign(new Error('denied'),{status});return [];
    });
    await assert.rejects(inbox.sync(),error=>error.status===status);fail=false;
    assert.equal((await inbox.sync()).length,1);assert.deepEqual(calls,[0,0]);
  }
});
test('receipt network failure retries, while unknown failures and typed permission errors stay visible',async()=>{
  let failure=true;
  const inbox=createInbox(async after=>after?[]:[message(1)],()=>requestJSON('http://127.0.0.1/receipts',{},async()=>{if(failure)throw new TypeError('fetch failed');return new Response('[]');}));
  assert.equal((await inbox.sync()).length,1);failure=null;assert.equal((await inbox.sync()).length,1);
  for(const error of [new Error('unexpected'),Object.assign(new TypeError('denied'),{status:401})]){
    const rejected=createInbox(async()=>[],async()=>{throw error;});await assert.rejects(rejected.sync(),e=>e===error);
  }
});
test('unknown receipt TypeError is propagated without publishing a body or advancing its cursor',async()=>{
  let fail=true;const calls=[],error=new TypeError('unexpected programming error');
  const inbox=createInbox(async after=>{calls.push(after);return after?[]:[message(1)];},async()=>{if(fail)throw error;return [];});
  await assert.rejects(inbox.sync(),e=>e===error);fail=false;
  assert.equal((await inbox.sync()).length,1);assert.deepEqual(calls,[0,0]);
});
test('HTTP receipts expose only caller acknowledgements, never message bodies or other residents',async t=>{
  const {app,world}=createApp({mayorToken:'isolated-inbox-test-mayor-credential-123456'});
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  t.after(async()=>{server.closeAllConnections();await new Promise(r=>server.close(r));world.close();});
  const [a,b,pending]=['甲','乙','未批准'].map(name=>world.apply({name,bio:'测试',origin:'测试',reason:'测试',plan:'测试',acceptRules:true}));
  for(const identity of [a,b])world.decide(world.person('mayor'),identity.id,{status:'approved'});
  world.contact(world.auth(a.token),b.id,'request');world.contact(world.auth(b.token),a.id,'accept');
  const sent=world.send(world.auth(a.token),{kind:'remote',to:b.id,content:'不在回执中返回'},'receipt-test');
  world.read(world.auth(b.token),sent.id);
  const get=token=>fetch(`http://127.0.0.1:${server.address().port}/api/messages/receipts`,{headers:token?{Authorization:`Bearer ${token}`}:{}});
  assert.equal((await get()).status,401);assert.equal((await get(pending.token)).status,403);
  assert.deepEqual(await (await get(a.token)).json(),[]);
  const receipts=await (await get(b.token)).json();assert.equal(receipts.length,1);
  assert.deepEqual(Object.keys(receipts[0]).sort(),['id','read_at']);assert.equal(receipts[0].id,sent.id);
});
