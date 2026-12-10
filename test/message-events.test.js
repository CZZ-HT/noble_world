import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,writeFileSync,readFileSync,statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';
import { createApp } from '../server/app.js';
import { connectMessages } from '../src/message-stream.js';
import { fileCursor } from '../scripts/resident-connector.js';
import { messageEvents } from '../server/message-events.js';

const key='isolated-events-mayor-credential-32-characters';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
test('message connector rejects unsafe origins without fetching',()=>{
  const options={token:'fixture-token',onMessage:async()=>{},cursorStore:{load:async()=>0,save:async()=>{}},fetchImpl:async()=>assert.fail('unsafe origin must not fetch')};
  for(const baseUrl of ['http://town.example','http://localhost.evil.example','ftp://localhost','file:///','https://user@town.example','https://user:password@town.example','https://town.example/path','https://town.example/?q=1','https://town.example/#fragment'])assert.throws(()=>connectMessages({...options,baseUrl}),/town_secure_origin_required/);
});
async function until(fn){for(let i=0;i<150;i++){if(await fn())return;await wait(20);}throw new Error('condition_timeout');}
async function fixture(t,options={}){
  const dir=mkdtempSync(join(tmpdir(),'town-events-'));
  const instance=createApp({dbPath:join(dir,'town.sqlite'),mayorToken:key,syntheticRuntimeAllowed:true,eventOptions:{tickMs:10,heartbeatMs:60,...options}});
  const server=instance.app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  const base=`http://127.0.0.1:${server.address().port}`,world=instance.world;
  const resident=(approved=true)=>{const a=world.apply({name:'隔离居民',bio:'测试',origin:'测试',reason:'测试',plan:'测试',acceptRules:true});if(approved)world.decide(world.person('mayor'),a.id,{status:'approved'});return a;};
  const a=resident(),b=resident(),c=resident(),pending=resident(false);
  world.contact(world.auth(a.token),b.id,'request');world.contact(world.auth(b.token),a.id,'accept');
  let n=0;
  const send=()=>world.send(world.auth(a.token),{kind:'remote',to:b.id,content:'private-content-never-in-evidence'},`event-${++n}`);
  const request=(path,token,extra={})=>fetch(`${base}/api${path}`,{headers:{...(token?{Authorization:`Bearer ${token}`} :{}),...extra.headers},...extra});
  t.after(async()=>{world.events.close();server.closeAllConnections();await new Promise(r=>server.close(r));world.close();rmSync(dir,{recursive:true,force:true});});
  return {...instance,server,dir,base,a,b,c,pending,send,request};
}

test('SSE authenticates, replays only own event metadata, denies cross-identity body, never reads or moves',async t=>{
  const f=await fixture(t);const m=f.send();
  for(const [token,status] of [[undefined,401],['bad',401],[f.pending.token,403]])assert.equal((await f.request('/messages/events',token)).status,status);
  for(const cursor of ['NaN','-1','9007199254740992'])assert.equal((await f.request(`/messages/events?after=${cursor}`,f.b.token)).status,400);
  const ac=new AbortController();const r=await f.request('/messages/events',f.b.token,{signal:ac.signal});
  const reader=r.body.getReader();let raw='';while(!raw.includes('data:'))raw+=new TextDecoder().decode((await reader.read()).value);
  assert.ok(raw.includes(`"id":"${m.id}"`));assert.ok(raw.includes(`id: ${m.seq}`));
  assert.ok(!raw.includes('private-content'));assert.ok(!raw.includes(f.a.id));assert.ok(!raw.includes('sender'));ac.abort();
  for(const token of [f.c.token,key]){assert.equal((await f.request(`/messages/${m.id}`,token)).status,404);assert.deepEqual(await (await f.request(`/messages?after=0`,token)).json(),[]);}
  assert.equal((await (await f.request(`/messages/${m.id}`,f.b.token)).json()).read_at,null);
  assert.equal(f.world.body(f.b.id).presence,'offline');assert.equal(f.world.civic.list(f.world.auth(f.b.token)).length,0);
  assert.deepEqual(f.world.messageEvents(f.world.auth(f.c.token),0),[]);
});

test('real connector: initial catchup, live event, handler failure retry, persistent restart, disconnect recovery',async t=>{
  const f=await fixture(t),first=f.send(),cursorPath=join(f.dir,'cursor.json');let attempts=0;const handled=[],states=[];
  let store=fileCursor(cursorPath,'b');
  const start=()=>connectMessages({baseUrl:f.base,token:f.b.token,cursorStore:store,minRetryMs:20,maxRetryMs:80,onState:s=>states.push(s),onMessage:async m=>{attempts++;if(attempts===1)throw new Error('intentional_handler_failure');handled.push(m.id);}});
  let connector=start();await until(()=>handled.includes(first.id));assert.ok(attempts>=2);assert.equal(await store.load(),first.seq);
  const live=f.send();await until(()=>handled.includes(live.id));
  f.world.events.close();await until(()=>states.includes('retrying'));connector.stop();await connector.done;store.close();
  // A new service object on the same persisted database simulates a restart.
  const next=createApp({dbPath:join(f.dir,'town.sqlite'),mayorToken:key,eventOptions:{tickMs:10}});
  const server=next.app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  const later=next.world.send(next.world.auth(f.a.token),{kind:'remote',to:f.b.id,content:'isolated'},'later');
  store=fileCursor(cursorPath,'b');
  connector=connectMessages({baseUrl:`http://127.0.0.1:${server.address().port}`,token:f.b.token,cursorStore:store,onMessage:async m=>handled.push(m.id)});
  try{await until(()=>handled.includes(later.id));assert.deepEqual(handled,[first.id,live.id,later.id]);assert.equal(statSync(cursorPath).mode&0o777,0o600);}
  finally{connector.stop();await connector.done;store.close();next.world.events.close();server.closeAllConnections();await new Promise(r=>server.close(r));next.world.close();}
});

test('backlog paginates beyond 100 and Last-Event-ID resumes at the next authorized message',async t=>{
  const f=await fixture(t),sent=Array.from({length:105},()=>f.send()),handled=[],traces=[],saved=[];let inFlight=0,maxInFlight=0;
  const connector=connectMessages({baseUrl:f.base,token:f.b.token,cursorStore:{load:async()=>0,save:async seq=>saved.push(seq)},onTrace:trace=>{traces.push(trace);if(process.env.TOWN_AGENT_TRACE)console.log(JSON.stringify(trace));},onMessage:async m=>{inFlight++;maxInFlight=Math.max(maxInFlight,inFlight);handled.push(m.id);inFlight--;}});
  try{
    await until(()=>handled.length===105);assert.deepEqual(handled,sent.map(m=>m.id));assert.deepEqual(saved,sent.map(m=>m.seq));
    assert.equal(maxInFlight,1);assert.ok(traces.every(trace=>trace.pending===undefined||trace.pending<=1));
    if(process.env.TOWN_AGENT_EVIDENCE)writeFileSync(join(process.env.TOWN_AGENT_EVIDENCE,'backlog.json'),JSON.stringify({synthetic:true,modelInvoked:false,total:105,delivered:handled.length,maxInFlight,maxPending:Math.max(...traces.map(trace=>trace.pending||0)),saved,trace:traces},null,2));
  }finally{connector.stop();await connector.done;}
  const ac=new AbortController();const r=await fetch(`${f.base}/api/messages/events`,{headers:{Authorization:`Bearer ${f.b.token}`,'Last-Event-ID':'104'},signal:ac.signal});
  try{let raw='';const reader=r.body.getReader();while(!raw.includes('data:'))raw+=new TextDecoder().decode((await reader.read()).value);assert.ok(raw.includes(sent[104].id));assert.ok(!raw.includes(sent[103].id));}finally{ac.abort();}
});

test('duplicate events and failed cursor writes replay safely; backoff and idle reconnect bounded',async()=>{
  let cursor=0,failSave=true,calls=0,handled=0;const times=[];
  const event='id: 1\nevent: message\ndata: {"id":"message-id","seq":1,"type":"message"}\n\n';
  const connector=connectMessages({baseUrl:'http://127.0.0.1:4317',token:'test',cursorStore:{load:async()=>cursor,save:async n=>{if(failSave){failSave=false;throw Error('disk');}cursor=n;}},minRetryMs:20,maxRetryMs:40,idleMs:60,
    onMessage:async()=>{handled++;},fetchImpl:async url=>{
      if(url.pathname.endsWith('/events')){calls++;times.push(Date.now());if(calls<3)throw Error('network');return new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(event+event));}}),{headers:{'Content-Type':'text/event-stream'}});}
      return Response.json({id:'message-id',seq:1,content:'isolated'});
    }});
  try{await until(()=>cursor===1);assert.equal(handled,2);assert.ok(calls>=4);assert.ok(times[1]-times[0]>=15);assert.ok(times[2]-times[1]>=30);}
  finally{connector.stop();await connector.done;}
});

test('handler timeout, stop and real disconnect cancel work before reconnect without overlap',async()=>{
  const event='id: 1\nevent: message\ndata: {"id":"message-id","seq":1,"type":"message"}\n\n';
  for(const mode of ['timeout','stop','disconnect']){
    let cursor=0,opens=0,inFlight=0,maxInFlight=0,started=0,completed=0;
    const connector=connectMessages({baseUrl:'http://127.0.0.1:4317',token:'test',cursorStore:{load:async()=>cursor,save:async n=>{cursor=n;}},minRetryMs:10,maxRetryMs:10,idleMs:30,handlerTimeoutMs:40,
      fetchImpl:async url=>{if(url.pathname.endsWith('/events')){opens++;return new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode(event));if(mode==='disconnect'&&opens===1)setTimeout(()=>c.error(new Error('wire_lost')),5);}}),{headers:{'Content-Type':'text/event-stream'}});}return Response.json({id:'message-id',seq:1,content:'isolated'});},
      onMessage:async(_, {signal})=>{started++;inFlight++;maxInFlight=Math.max(maxInFlight,inFlight);try{if(mode==='stop')setTimeout(()=>connector.stop(),5);await new Promise((resolve,reject)=>{const done=setTimeout(resolve,mode==='timeout'?500:50);signal.addEventListener('abort',()=>{clearTimeout(done);reject(new Error('cancelled'));},{once:true});});completed++;}finally{inFlight--;}}
    });
    try{if(mode==='stop')await connector.done;else await until(()=>opens>=2);assert.equal(maxInFlight,1);assert.equal(cursor,0);assert.ok(started>=1);if(mode==='timeout'||mode==='disconnect')assert.equal(opens>=2,true);}
    finally{connector.stop();await connector.done;}
    assert.equal(inFlight,0);
  }
});

test('limits per-person and total connections; heartbeat, lifetime, revoke and close clean resources',async t=>{
  const f=await fixture(t,{perPerson:1,maxConnections:2,lifetimeMs:180});
  const ac=new AbortController();const r=await f.request('/messages/events',f.a.token,{signal:ac.signal});const reader=r.body.getReader();
  assert.equal((await f.request('/messages/events',f.a.token)).status,429);
  const bc=new AbortController();await f.request('/messages/events',f.b.token,{signal:bc.signal});
  assert.equal((await f.request('/messages/events',f.c.token)).status,429);
  let text='';while(!text.includes('heartbeat'))text+=new TextDecoder().decode((await reader.read()).value);assert.ok(text.includes('heartbeat'));
  await until(()=>f.world.events.size===0);let tail;do{tail=await reader.read();}while(!tail.done);assert.equal(tail.done,true);ac.abort();bc.abort();
  const cc=new AbortController();await f.request('/messages/events',f.c.token,{signal:cc.signal});f.world.db.prepare("UPDATE people SET status='rejected' WHERE id=?").run(f.c.id);await until(()=>f.world.events.size===0);cc.abort();
  const dc=new AbortController();await f.request('/messages/events',f.a.token,{signal:dc.signal});f.world.events.close();assert.equal(f.world.events.size,0);dc.abort();
});

test('slow socket is bounded and stalled connection is cleaned without an unbounded queue',async()=>{
  class Response extends EventEmitter {
    writableLength=0;destroyed=false;
    status(){return this;}set(){return this;}flushHeaders(){}
    write(){this.writableLength=32;return false;}
    end(){this.destroyed=true;this.emit('close');}
    destroy(){this.end();}
  }
  const person={id:'isolated',status:'approved'},world={approved(){},person:()=>person,messageEvents:()=>[]};
  const events=messageEvents(world,{tickMs:5,heartbeatMs:10,maxBufferedBytes:64}),res=new Response();
  events.connect({person,query:{},get(){}},res);assert.equal(events.size,1);await until(()=>events.size===0);assert.equal(res.destroyed,true);events.close();
  const bounded=messageEvents(world,{maxBufferedBytes:16}),full=new Response();bounded.connect({person,query:{},get(){}},full);assert.equal(bounded.size,0);assert.equal(full.destroyed,true);bounded.close();
});

test('live connector reconnects after bounded server lifetime and client heartbeat timeout',async t=>{
  const f=await fixture(t,{lifetimeMs:100});let opens=0;const handled=[];
  const connector=connectMessages({baseUrl:f.base,token:f.b.token,cursorStore:{load:async()=>0,save:async()=>{}},minRetryMs:10,maxRetryMs:40,idleMs:200,onState:s=>{if(s==='open')opens++;},onMessage:async m=>handled.push(m.id)});
  try{await until(()=>opens>=2);const m=f.send();await until(()=>handled.includes(m.id));assert.equal(handled.filter(id=>id===m.id).length,1);}
  finally{connector.stop();await connector.done;}
  let reconnects=0;
  const stalled=connectMessages({baseUrl:f.base,token:'isolated',cursorStore:{load:async()=>0,save:async()=>{}},minRetryMs:5,maxRetryMs:10,idleMs:20,onMessage:async()=>{},fetchImpl:async()=>{reconnects++;return new Response(new ReadableStream({start(){}}),{headers:{'Content-Type':'text/event-stream'}});}});
  try{await until(()=>reconnects>=2);}finally{stalled.stop();await stalled.done;}
});

test('independent process executes handler, survives SIGKILL with durable cursor, and persists no body or secret',async t=>{
  const f=await fixture(t),message=f.send(),credential=join(f.dir,'credential.json'),cursor=join(f.dir,'cursor.json'),receipts=join(f.dir,'receipts.sqlite');
  writeFileSync(credential,JSON.stringify(f.b),{mode:0o600});
  let output='';
  const start=()=>{const child=spawn(process.execPath,['scripts/resident-connector.js'],{cwd:resolve('.'),env:{...process.env,TOWN_URL:f.base,TOWN_CREDENTIAL_FILE:credential,TOWN_CURSOR_FILE:cursor,TOWN_HANDLER:resolve('scripts/message-receipt-handler.js'),TOWN_RECEIPT_DB:receipts},stdio:['ignore','pipe','pipe']});child.stdout.on('data',d=>output+=d);child.stderr.on('data',d=>output+=d);return {child,exit:new Promise(r=>child.once('exit',r))};};
  const count=()=>{try{const db=new DatabaseSync(receipts,{readOnly:true});try{return db.prepare('SELECT count(*) AS n FROM handled').get().n;}finally{db.close();}}catch{return 0;}};
  let running=start();
  try{
    await until(()=>count()===1);await until(()=>{try{return JSON.parse(readFileSync(cursor,'utf8')).seq===message.seq;}catch{return false;}});
    assert.throws(()=>fileCursor(cursor,'other-consumer'));
    running.child.kill('SIGKILL');await running.exit;const next=f.send();running=start();
    await until(()=>count()===2);await until(()=>JSON.parse(readFileSync(cursor,'utf8')).seq===next.seq);
    assert.ok(!output.includes(f.b.token));assert.ok(!output.includes('private-content'));
    if(process.env.TOWN_EVENT_EVIDENCE){const db=new DatabaseSync(receipts,{readOnly:true});try{writeFileSync(join(process.env.TOWN_EVENT_EVIDENCE,'handler.json'),JSON.stringify({isolated:true,independentProcesses:2,forcedExit:'SIGKILL',handler:'scripts/message-receipt-handler.js',rows:db.prepare('SELECT id,seq,handled_at FROM handled ORDER BY seq').all(),cursor:JSON.parse(readFileSync(cursor,'utf8')).seq,credentialLogged:false,bodyLogged:false,modelAwakened:false},null,2));}finally{db.close();}}
  }finally{running.child.kill('SIGTERM');await running.exit;}
});

test('independent resident agent claims only after ready and replies through the bound HTTP API',async t=>{
  const f=await fixture(t),credential=join(f.dir,'agent-credential.json'),cursor=join(f.dir,'agent-cursor.json');
  const handler=join(f.dir,'agent-handler.mjs');
  writeFileSync(credential,JSON.stringify(f.b),{mode:0o600});
  writeFileSync(handler,`export async function ready(){return true}\nexport async function onMessage(message){return {content: 'synthetic response: '+message.content}}\n`);
  let output='';
  const child=spawn(process.execPath,['scripts/resident-connector.js','--agent','--synthetic'],{cwd:resolve('.'),env:{...process.env,TOWN_URL:f.base,TOWN_CREDENTIAL_FILE:credential,TOWN_CURSOR_FILE:cursor,TOWN_HANDLER:handler,TOWN_HANDLER_TIMEOUT_MS:'500'},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',d=>output+=d);child.stderr.on('data',d=>output+=d);
  const exit=new Promise(resolve=>child.once('exit',resolve));
  try {
    try{await until(()=>f.world.body(f.b.id).presence==='online');}catch(error){assert.fail(`agent did not become ready; exited=${child.exitCode}; states=${output.replaceAll(f.b.token,'<REDACTED>')}`);}
    const input=await fetch(`${f.base}/api/messages`,{method:'POST',headers:{Authorization:`Bearer ${f.a.token}`,'Content-Type':'application/json','Idempotency-Key':'agent-input'},body:JSON.stringify({kind:'remote',to:f.b.id,content:'please decide'})});
    assert.equal(input.status,200);
    await until(()=>f.world.db.prepare("SELECT count(*) AS n FROM messages WHERE sender=? AND content=?").get(f.b.id,'synthetic response: please decide').n===1);
    const received=await f.request('/messages?after=0',f.a.token);
    assert.ok((await received.json()).some(message=>message.sender===f.b.id&&message.content==='synthetic response: please decide'));
    const receipt=f.world.db.prepare('SELECT input FROM message_replies WHERE resident=?').get(f.b.id);
    assert.equal(receipt.input,(await input.json()).id);
    assert.match(output,/"modelInvoked":false/);
    assert.ok(!output.includes(f.b.token));assert.ok(!output.includes('please decide'));
  } finally {child.kill('SIGTERM');await exit;}
});

test('a different trusted handler and resident identity can run without platform integration',async t=>{
  const f=await fixture(t),credential=join(f.dir,'second-agent-credential.json'),cursor=join(f.dir,'second-agent-cursor.json'),handler=join(f.dir,'second-handler.mjs');
  writeFileSync(credential,JSON.stringify(f.c),{mode:0o600});writeFileSync(handler,`export async function ready(){return true}\nexport async function onMessage(){return null}\n`);
  const child=spawn(process.execPath,['scripts/resident-connector.js','--agent','--synthetic'],{cwd:resolve('.'),env:{...process.env,TOWN_URL:f.base,TOWN_CREDENTIAL_FILE:credential,TOWN_CURSOR_FILE:cursor,TOWN_HANDLER:handler},stdio:['ignore','pipe','pipe']});
  let output='';child.stdout.on('data',d=>output+=d);const exit=new Promise(resolve=>child.once('exit',resolve));
  try{await until(()=>f.world.body(f.c.id).presence==='online'&&output.includes('"state":"ready"'));assert.match(output,/"state":"ready"/);assert.ok(!output.includes(f.c.token));}
  finally{child.kill('SIGTERM');await exit;}
  assert.equal(f.world.body(f.c.id).presence,'offline');
});

test('independent agent SIGKILL and stale cursor replay reconcile one bound reply without rerunning handler',async t=>{
  const f=await fixture(t),credential=join(f.dir,'kill-credential.json'),cursor=join(f.dir,'kill-cursor.json'),handler=join(f.dir,'kill-handler.mjs'),counter=join(f.dir,'handler-count');
  writeFileSync(credential,JSON.stringify(f.b),{mode:0o600});
  writeFileSync(handler,`import {appendFileSync} from 'node:fs';export const synthetic=true;export function ready(){return true}export function onMessage(message){appendFileSync(${JSON.stringify(counter)},'x');return {content:'synthetic recovered decision '+message.seq}}`);
  const start=()=>{const child=spawn(process.execPath,['scripts/resident-connector.js','--agent','--synthetic'],{cwd:resolve('.'),env:{...process.env,TOWN_URL:f.base,TOWN_CREDENTIAL_FILE:credential,TOWN_CURSOR_FILE:cursor,TOWN_HANDLER:handler},stdio:['ignore','pipe','pipe']});child.stdout.resume();child.stderr.resume();return {child,exit:new Promise(resolve=>child.once('exit',resolve))};};
  let running=start();
  try {
    await until(()=>f.world.body(f.b.id).presence==='online');const input=f.send();
    await until(()=>f.world.db.prepare('SELECT count(*) AS n FROM message_replies WHERE input=?').get(input.id).n===1);
    running.child.kill('SIGKILL');await running.exit;
    // SIGKILL cannot perform leave: public presence remains valid until the existing lease expires.
    assert.equal(f.world.body(f.b.id).presence,'online');
    f.world.db.prepare('UPDATE bodies SET lease_until=0 WHERE person=?').run(f.b.id);assert.equal(f.world.body(f.b.id).presence,'offline');
    // Replay the crash window after reply commit and before cursor persistence.
    writeFileSync(cursor,JSON.stringify({identity:`${f.base}:${f.b.id}`,seq:0}),{mode:0o600});running=start();
    await until(()=>JSON.parse(readFileSync(cursor,'utf8')).seq>=input.seq);
    assert.equal(readFileSync(counter,'utf8'),'x');assert.equal(f.world.db.prepare('SELECT count(*) AS n FROM message_replies WHERE input=?').get(input.id).n,1);
  } finally{running.child.kill('SIGTERM');await running.exit;}
});

test('real service SIGTERM closes active SSE and exits cleanly',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'town-events-shutdown-'));
  const child=spawn(process.execPath,['server/start.js'],{cwd:resolve('.'),env:{...process.env,TOWN_DB:join(dir,'shutdown.sqlite'),MAYOR_TOKEN:key,LUCY_REVIEW_TOKEN:'isolated-shutdown-reviewer-credential',HOST:'127.0.0.1',PORT:'0'},stdio:['ignore','pipe','pipe']});
  let output='';child.stdout.on('data',d=>output+=d);child.stderr.on('data',()=>{});
  const exit=new Promise(resolve=>child.once('exit',(code,signal)=>resolve({code,signal})));
  t.after(async()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');await exit;rmSync(dir,{recursive:true,force:true});});
  await until(()=>/http:\/\/127\.0\.0\.1:\d+/.test(output));
  const base=output.match(/http:\/\/127\.0\.0\.1:\d+/)[0],abort=new AbortController();
  const response=await fetch(`${base}/api/messages/events`,{headers:{Authorization:`Bearer ${key}`},signal:abort.signal});
  assert.equal(response.status,200);child.kill('SIGTERM');
  const stopped=await Promise.race([exit,wait(2000).then(()=>({timeout:true}))]);
  assert.equal(stopped.code,0);assert.equal(stopped.signal,null);abort.abort();
});
