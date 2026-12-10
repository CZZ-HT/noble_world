import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';
import { startResidentAgent } from '../scripts/resident-agent.js';
import { createModuleHandler } from '../scripts/resident-handler.js';
import { decisionStore } from '../scripts/resident-agent-store.js';
import { fileCursor } from '../scripts/resident-connector.js';
import { waitForAdmission } from '../scripts/resident-admission.js';

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const unsafeOrigins=['http://town.example','http://localhost.evil.example','ftp://localhost','file:///','https://user@town.example','https://user:password@town.example','https://town.example/path','https://town.example/?q=1','https://town.example/#fragment','https://town.example/?','https://town.example/#'];

test('resident agent rejects unsafe origins before sending credentials',async()=>{
  const options={credentials:{id:'resident-test',token:'fixture-token'},decisions:{get:()=>null,save:()=>{}},cursorStore:{load:async()=>0,save:async()=>{}},handler:{onMessage:async()=>null},fetchImpl:async()=>assert.fail('invalid origin must not fetch')};
  for(const baseUrl of unsafeOrigins){
    assert.throws(()=>startResidentAgent({...options,baseUrl}),/town_secure_origin_required/);
    await assert.rejects(waitForAdmission({...options,baseUrl}),/town_secure_origin_required/);
  }
});

test('loopback HTTP and trusted HTTPS retain one authenticated origin through admission and message SSE',async()=>{
  for(const baseUrl of ['http://127.0.0.1:4317','http://localhost:4317','http://localhost:43219','http://[::1]:4317','https://town.example','https://town.example:8443']){
    const calls=[],credentials={id:'resident-test',token:'fixture-token'},approved={id:credentials.id,status:'approved',body:{}},decisions=new Map();
    let checks=0,cursor=0;
    const fetchImpl=async(url,options)=>{
      calls.push({url:String(url),options});
      assert.equal(url.origin,new URL(baseUrl).origin);assert.equal(options.headers.Authorization,'Bearer fixture-token');assert.equal(options.redirect,'error');
      if(url.pathname==='/api/me')return Response.json(++checks<3?{id:credentials.id,status:'pending'}:approved);
      if(url.pathname==='/api/application/events')return new Response('id: 1\nevent: application\ndata: {"type":"application","seq":1}\n\n',{headers:{'Content-Type':'text/event-stream'}});
      if(url.pathname==='/api/messages/events')return new Response(new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('id: 1\nevent: message\ndata: {"type":"message","id":"input","seq":1}\n\n'));}}),{headers:{'Content-Type':'text/event-stream'}});
      if(url.pathname==='/api/messages/input')return Response.json({id:'input',seq:1,sender:'other',content:'fixture input'});
      if(url.pathname==='/api/messages/input/reply')return Response.json({id:'reply'});
      return Response.json({});
    };
    const runtime=startResidentAgent({baseUrl,credentials,fetchImpl,cursorStore:{load:async()=>cursor,save:async value=>{cursor=value;}},decisions:{get:key=>decisions.get(key),save:(key,seq,kind,content,receipt)=>decisions.set(key,{seq,kind,content,receipt})},handler:{onMessage:async()=>({content:'fixture reply'})}});
    runtime.done.catch(()=>{});
    try{await until(()=>cursor===1);}finally{await runtime.stop();}
    for(const path of ['/api/application/events','/api/messages/events','/api/body/claim','/api/messages/input/reply','/api/body/leave'])assert.ok(calls.some(call=>new URL(call.url).pathname===path),path);
    const reply=calls.find(call=>new URL(call.url).pathname==='/api/messages/input/reply');
    assert.equal(reply.options.method,'POST');assert.equal(reply.options.headers['Idempotency-Key'],'town-reply:resident-test:input');
    assert.deepEqual(JSON.parse(reply.options.body),{seq:1,content:'fixture reply'});
  }
});

test('resident agent rejects a redirect response without forwarding its token',async()=>{
  const calls=[];
  const runtime=startResidentAgent({baseUrl:'https://town.example',credentials:{id:'resident-test',token:'fixture-token'},decisions:{get:()=>null,save:()=>{}},cursorStore:{load:async()=>0,save:async()=>{}},handler:{onMessage:async()=>null},fetchImpl:async(url,options)=>{calls.push({url:String(url),options});return new Response(null,{status:302,headers:{Location:'https://other.example/api/me'}});}});
  await assert.rejects(runtime.done,/http_302/);assert.equal(calls.length,1);assert.equal(calls[0].url,'https://town.example/api/me');assert.equal(calls[0].options.redirect,'error');
});
async function until(fn){for(let i=0;i<150;i++){if(await fn())return;await wait(10);}throw Error('condition_timeout');}
async function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'town-agent-'));
  const {app,world}=createApp({dbPath:join(dir,'town.sqlite'),mayorToken:'isolated-runtime-mayor-key-123456789',syntheticRuntimeAllowed:true,eventOptions:{tickMs:5,heartbeatMs:15}});
  const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
  const baseUrl=`http://127.0.0.1:${server.address().port}`;
  const resident=()=>{const a=world.apply({name:'隔离运行时居民',bio:'synthetic',origin:'test',reason:'test',plan:'test',acceptRules:true});world.decide(world.person('mayor'),a.id,{status:'approved'});return a;};
  const a=resident(),b=resident();world.contact(world.auth(a.token),b.id,'request');world.contact(world.auth(b.token),a.id,'accept');
  const identity=`${baseUrl}:${b.id}`,decisions=decisionStore(join(dir,'decisions.sqlite'),identity),cursor=fileCursor(join(dir,'cursor.json'),identity);
  const running=[];
  const start=(handler,options={})=>{const runtime=startResidentAgent({baseUrl,credentials:b,cursorStore:cursor,decisions,handler,synthetic:true,heartbeatMs:20,readyTtlMs:40,readyTimeoutMs:80,handlerTimeoutMs:100,requestTimeoutMs:200,streamOptions:{idleMs:60,minRetryMs:5,maxRetryMs:10},...options});runtime.done.catch(()=>{});running.push(runtime);return runtime;};
  let serial=0;
  const send=()=>world.send(world.auth(a.token),{kind:'remote',to:b.id,content:'synthetic-only-input'},`test-${++serial}`);
  t.after(async()=>{for(const runtime of running)await runtime.stop();cursor.close();decisions.close();world.events.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));world.close();rmSync(dir,{recursive:true,force:true});});
  return {dir,world,a,b,decisions,cursor,start,send,baseUrl};
}

test('ready failure never claims; periodic health failure leaves the body',async t=>{
  const f=await fixture(t);const failed=f.start({ready:async()=>false,onMessage:async()=>null});
  await assert.rejects(failed.done,/handler_not_ready/);assert.equal(f.world.body(f.b.id).presence,'offline');
  let checks=0;const healthy=f.start({ready:async()=>++checks<3,onMessage:async()=>null});
  await until(()=>f.world.body(f.b.id).presence==='online');
  await assert.rejects(healthy.done);assert.ok(checks>=3);assert.equal(f.world.body(f.b.id).presence,'offline');
});

test('noncooperative CPU worker deadline terminates and releases its lease',async t=>{
  const f=await fixture(t),path=join(f.dir,'cpu-handler.mjs');
  writeFileSync(path,'export function ready(){return true}\nexport function onMessage(){while(true){}}\n');
  const handler=createModuleHandler(path),runtime=f.start(handler);await until(()=>f.world.body(f.b.id).presence==='online');const input=f.send();
  await assert.rejects(runtime.done);assert.equal(f.world.body(f.b.id).presence,'offline');assert.equal(await f.cursor.load(),0);
  assert.equal(f.decisions.get(input.id).kind,'uncertain');assert.equal(f.world.db.prepare('SELECT count(*) AS n FROM message_replies').get().n,0);
});

test('no-reply decision survives failed cursor persistence without invoking handler again',async t=>{
  const f=await fixture(t);let calls=0,fail=true;
  const cursor={load:()=>f.cursor.load(),save:seq=>{if(fail){fail=false;throw Error('disk');}return f.cursor.save(seq);}};
  const runtime=f.start({ready:async()=>true,onMessage:async()=>{calls++;return null;}},{cursorStore:cursor});
  await until(()=>f.world.body(f.b.id).presence==='online');const input=f.send();
  await until(async()=>await f.cursor.load()===input.seq);assert.equal(calls,1);assert.equal(f.decisions.get(input.id).kind,'no-reply');await runtime.stop();
});

test('reply-result reconciles a lost reply response and cursor crash without repeated model invocation',async t=>{
  const f=await fixture(t);let calls=0,lose=true,failSave=true;
  const fetchImpl=async(url,options)=>{const result=await fetch(url,options);if(options.method==='POST'&&url.pathname.endsWith('/reply')&&lose){lose=false;await result.arrayBuffer();throw Error('lost_reply_response');}return result;};
  const cursor={load:()=>f.cursor.load(),save:seq=>{if(failSave){failSave=false;throw Error('disk');}return f.cursor.save(seq);}};
  const runtime=f.start({ready:async()=>true,onMessage:async m=>{calls++;return {content:`synthetic decision ${m.seq}`};}},{fetchImpl,cursorStore:cursor});
  await until(()=>f.world.body(f.b.id).presence==='online');const input=f.send();
  await until(async()=>await f.cursor.load()>=input.seq);assert.equal(calls,1);assert.equal(f.world.db.prepare('SELECT count(*) AS n FROM message_replies').get().n,1);await runtime.stop();
});

test('slow handler continuously receives SSE heartbeats; real stream loss cancels and leaves',async t=>{
  const f=await fixture(t);let started=false,cancelled=false;
  const runtime=f.start({ready:async()=>true,onMessage:async(_, {signal})=>{started=true;return new Promise((resolve,reject)=>{const timer=setTimeout(()=>resolve(null),500);signal.addEventListener('abort',()=>{clearTimeout(timer);cancelled=true;reject(Error('cancelled'));},{once:true});});}},{handlerTimeoutMs:700});
  await until(()=>f.world.body(f.b.id).presence==='online');f.send();await until(()=>started);await wait(120);
  assert.equal(cancelled,false);assert.equal(f.world.body(f.b.id).presence,'online');
  f.world.events.close();await assert.rejects(runtime.done);assert.equal(cancelled,true);assert.equal(f.world.body(f.b.id).presence,'offline');assert.equal(await f.cursor.load(),0);
});

test('crash marker requires explicit operator recovery, never calls handler again automatically',async t=>{
  const f=await fixture(t),input=f.send();f.decisions.save(input.id,input.seq,'handling');let calls=0;
  const runtime=f.start({ready:async()=>true,onMessage:async()=>{calls++;return null;}});
  await assert.rejects(runtime.done,/handler_outcome_uncertain/);assert.equal(calls,0);assert.equal(await f.cursor.load(),0);assert.equal(f.world.body(f.b.id).presence,'offline');
});

test('quarantined uncertain message is retained without replay and later messages are processed',async t=>{
  const f=await fixture(t),first=f.send();f.decisions.save(first.id,first.seq,'quarantined');let calls=0;
  const runtime=f.start({ready:async()=>true,onMessage:async()=>{calls++;return null;}});
  await until(async()=>await f.cursor.load()>=first.seq);
  const second=f.send();await until(async()=>await f.cursor.load()>=second.seq);
  assert.equal(calls,1);assert.equal(f.decisions.get(first.id).kind,'quarantined');
  assert.equal(f.decisions.get(second.id).kind,'no-reply');await runtime.stop();
});

test('synthetic mode refuses ordinary town service and readiness cannot wait forever',async t=>{
  const f=await fixture(t);
  const runtime=f.start({ready:()=>new Promise(()=>{}),onMessage:async()=>null},{readyTimeoutMs:20});
  await assert.rejects(runtime.done,/handler_(deadline|unresponsive)/);assert.equal(f.world.body(f.b.id).presence,'offline');
  const rejected=f.start({onMessage:async()=>null},{fetchImpl:async(url,options)=>url.pathname==='/api/public'?Response.json({syntheticRuntimeAllowed:false}):fetch(url,options)});
  await assert.rejects(rejected.done,/synthetic_requires_isolated_server/);assert.equal(f.world.body(f.b.id).presence,'offline');
});

test('existing valid body owner is not preempted and mismatched identity is rejected',async t=>{
  const f=await fixture(t);f.world.claim(f.world.auth(f.b.token),{clientId:'existing-owner'});
  const runtime=f.start({ready:async()=>true,onMessage:async()=>null});await assert.rejects(runtime.done,/body_owned_elsewhere/);
  assert.equal(f.world.db.prepare('SELECT controller FROM bodies WHERE person=?').get(f.b.id).controller,'existing-owner');
  const wrong=f.start({onMessage:async()=>null},{credentials:{id:f.a.id,token:f.b.token}});await assert.rejects(wrong.done,/identity_rejected/);
});

test('resident receives and decides a town contact request without any external relay',async t=>{
  const f=await fixture(t);
  f.world.db.prepare('DELETE FROM contacts').run();
  let contactCalls=0,messageCalls=0;
  const runtime=f.start({ready:async()=>true,onContactRequest:async request=>{
    contactCalls++;assert.equal(request.id,f.a.id);assert.equal(request.name,'隔离运行时居民');return 'accept';
  },onMessage:async()=>{messageCalls++;return {content:'town-only response'};}},{contactIntervalMs:20});
  await until(()=>f.world.body(f.b.id).presence==='online');
  f.world.contact(f.world.auth(f.a.token),f.b.id,'request');
  await until(()=>f.world.connections(f.world.auth(f.a.token))[0]?.state==='accepted');
  const message=f.send();
  await until(()=>f.world.replies.result(f.world.auth(f.b.token),message.id).id);
  assert.equal(f.world.inbox(f.world.auth(f.a.token)).at(-1).content,'town-only response');
  assert.equal(contactCalls,1);assert.equal(messageCalls,1);await runtime.stop();
});

test('contact request remains pending without a resident decision and blocked requests are hidden',async t=>{
  const f=await fixture(t);f.world.db.prepare('DELETE FROM contacts').run();
  const runtime=f.start({ready:async()=>true,onMessage:async()=>null},{contactIntervalMs:20});
  await until(()=>f.world.body(f.b.id).presence==='online');
  f.world.contact(f.world.auth(f.a.token),f.b.id,'request');
  await wait(80);assert.equal(f.world.connections(f.world.auth(f.a.token))[0].state,'pending');
  assert.equal(f.world.incomingContacts(f.world.auth(f.b.token))[0].id,f.a.id);
  f.world.block(f.world.auth(f.b.token),f.a.id,true);
  assert.deepEqual(f.world.incomingContacts(f.world.auth(f.b.token)),[]);await runtime.stop();
});

test('resident deferral is visible in town and is not retried as another model invocation',async t=>{
  const f=await fixture(t);f.world.db.prepare('DELETE FROM contacts').run();let calls=0;
  const runtime=f.start({ready:async()=>true,onContactRequest:async()=>{calls++;return null;},onMessage:async()=>null},{contactIntervalMs:20});
  await until(()=>f.world.body(f.b.id).presence==='online');
  f.world.contact(f.world.auth(f.a.token),f.b.id,'request');
  await until(()=>f.world.connections(f.world.auth(f.a.token))[0]?.state==='deferred');
  await wait(80);assert.equal(calls,1);assert.deepEqual(f.world.incomingContacts(f.world.auth(f.b.token)),[]);
  assert.throws(()=>f.send(),/接受联系/);
  f.world.contact(f.world.auth(f.b.token),f.a.id,'accept');
  assert.equal(f.world.connections(f.world.auth(f.a.token))[0].state,'accepted');await runtime.stop();
});

test('persisted pre-protocol deferral is synchronized to town without calling model again',async t=>{
  const f=await fixture(t);f.world.db.prepare('DELETE FROM contacts').run();
  f.world.contact(f.world.auth(f.a.token),f.b.id,'request');
  const key=`contact:${f.a.id}:${f.b.id}`;f.decisions.save(key,0,'contact-deferred');let modelCalls=0;
  let releaseResponse,responseHeld=false;
  const responseGate=new Promise(resolve=>{releaseResponse=resolve;});
  const fetchImpl=async(url,options)=>{
    const response=await fetch(url,options);
    if(options.method==='POST'&&url.pathname===`/api/contacts/${f.a.id}`){responseHeld=true;await responseGate;}
    return response;
  };
  const runtime=f.start({ready:async()=>true,onContactRequest:async()=>{modelCalls++;return 'accept';},onMessage:async()=>null},{contactIntervalMs:20,fetchImpl});
  t.after(releaseResponse);
  await until(()=>f.world.body(f.b.id).presence==='online');
  await until(()=>responseHeld);
  assert.equal(f.world.connections(f.world.auth(f.a.token))[0]?.state,'deferred');
  assert.equal(f.decisions.get(key).kind,'contact-deferred');assert.equal(modelCalls,0);
  releaseResponse();
  await until(()=>f.decisions.get(key)?.kind==='contact-done');
  assert.equal(f.decisions.get(key).kind,'contact-done');assert.equal(modelCalls,0);
  assert.equal(f.world.connections(f.world.auth(f.b.token))[0].state,'deferred');await runtime.stop();
});

test('autonomous turns run without an incoming message and serialize with chat',async t=>{
  const f=await fixture(t);let turns=0,messages=0,active=0,maximum=0,finishTurn;
  const turnGate=new Promise(resolve=>{finishTurn=resolve;});t.after(finishTurn);
  const runtime=f.start({ready:async()=>true,onTick:async({perception})=>{
    turns++;active++;maximum=Math.max(maximum,active);assert.equal(perception.self.id,f.b.id);
    await turnGate;active--;return {summary:'Observed public tasks; waiting for new work.'};
  },onMessage:async()=>{messages++;active++;maximum=Math.max(maximum,active);active--;return null;}},{contactIntervalMs:10,handlerTimeoutMs:800});
  await until(()=>turns===1);assert.equal(messages,0);assert.equal(f.world.body(f.b.id).autonomy_state,'processing');
  const input=f.send();await wait(30);assert.equal(messages,0);
  finishTurn();await until(()=>f.decisions.get(`autonomy:${f.b.id}`)?.kind==='autonomy-done');
  await until(()=>f.decisions.get(input.id)?.kind==='no-reply');
  assert.equal(turns,1);assert.equal(messages,1);assert.equal(maximum,1);await until(()=>f.world.body(f.b.id).autonomy_state==='enabled');
  await runtime.stop();
  const resumed=f.start({ready:async()=>true,onTick:async()=>{turns++;return null;},onMessage:async()=>null},{contactIntervalMs:10});
  await until(()=>f.world.body(f.b.id).presence==='online');await wait(50);assert.equal(turns,1);await resumed.stop();
});

test('an interrupted autonomous turn never invokes the model again on restart',async t=>{
  const f=await fixture(t),key=`autonomy:${f.b.id}`;let calls=0,messages=0;
  f.decisions.save(key,0,'autonomy-handling');
  const runtime=f.start({ready:async()=>true,onTick:async()=>{calls++;return null;},onMessage:async(_message,{runtime})=>{
    assert.deepEqual({...runtime,observedAt:null},{observedAt:null,messageSource:'authenticated-town-delivery',connection:'connected',leaseRenewedBy:'resident-runtime',heartbeatMs:20,autonomy:'paused-uncertain',lifetime:'until-runtime-stop-or-health-failure'});
    assert.ok(Number.isFinite(Date.parse(runtime.observedAt)));messages++;return null;
  }},{contactIntervalMs:10});
  await until(()=>f.world.body(f.b.id).presence==='online');
  assert.equal(f.world.body(f.b.id).autonomy_state,'paused-uncertain');
  const input=f.send();await until(()=>f.decisions.get(input.id)?.kind==='no-reply');
  assert.equal(calls,0);assert.equal(messages,1);assert.equal(f.decisions.get(key).kind,'autonomy-handling');
  assert.equal(f.world.body(f.b.id).autonomy_state,'paused-uncertain');
  await runtime.stop();
});

test('explicit quarantine archives the unknown outcome and passes reconciliation into the next turn',async t=>{
  const f=await fixture(t),key=`autonomy:${f.b.id}`,note='已核验简介更新；旧回合工具结果未知，勿重复更新简介或伪称任务完成。';
  f.decisions.save(key,0,'autonomy-uncertain',null,null);
  assert.deepEqual(f.decisions.quarantineAutonomy(key,note),{kind:'autonomy-quarantined',previousKind:'autonomy-uncertain'});
  assert.throws(()=>f.decisions.quarantineAutonomy(key,note),/autonomy_recovery_state_required/);
  let calls=0;
  const runtime=f.start({ready:async()=>true,onTick:async({recoveryNote})=>{calls++;assert.equal(recoveryNote,note);return {summary:'核对当前任务后等待。'};},onMessage:async()=>null},{contactIntervalMs:10});
  await until(()=>f.decisions.get(key)?.kind==='autonomy-done');
  assert.equal(calls,1);await runtime.stop();
  const {DatabaseSync}=await import('node:sqlite'),db=new DatabaseSync(join(f.dir,'decisions.sqlite'));
  try{
    const history=db.prepare('SELECT * FROM decision_recoveries').all();assert.equal(history.length,1);
    assert.equal(JSON.parse(history[0].original).kind,'autonomy-uncertain');assert.equal(history[0].note,note);
    assert.throws(()=>db.exec('DELETE FROM decision_recoveries'),/append-only recovery/);
  }finally{db.close();}
});

test('stream disconnect cancels an autonomous turn and preserves uncertain outcome',async t=>{
  const f=await fixture(t);let started=false,cancelled=false;
  const runtime=f.start({ready:async()=>true,onTick:async({signal})=>{
    started=true;return new Promise((_,reject)=>signal.addEventListener('abort',()=>{cancelled=true;reject(Error('cancelled'));},{once:true}));
  },onMessage:async()=>null},{contactIntervalMs:10,handlerTimeoutMs:800});
  await until(()=>started);f.world.events.close();await until(()=>f.decisions.get(`autonomy:${f.b.id}`)?.kind==='autonomy-uncertain');await runtime.stop();
  assert.equal(cancelled,true);assert.equal(f.decisions.get(`autonomy:${f.b.id}`).kind,'autonomy-uncertain');assert.equal(f.world.body(f.b.id).presence,'offline');
});

test('autonomous timeout waits for cancellation cleanup, pauses only autonomy and still handles chat',async t=>{
  const f=await fixture(t);let calls=0,messages=0,active=false,cleaned=false;
  const runtime=f.start({ready:async()=>!active,onTick:async({signal})=>{
    calls++;active=true;
    return new Promise((_,reject)=>signal.addEventListener('abort',()=>setTimeout(()=>{active=false;cleaned=true;reject(Error('cancelled'));},40),{once:true}));
  },onMessage:async()=>{assert.equal(active,false);messages++;return {content:'仍能回应'};}},{contactIntervalMs:10,handlerTimeoutMs:60,handlerCancellationGraceMs:200});
  await until(()=>cleaned);await until(()=>f.decisions.get(`autonomy:${f.b.id}`)?.kind==='autonomy-uncertain');
  const input=f.send();await until(()=>f.decisions.get(input.id)?.kind==='replied');
  assert.equal(calls,1);assert.equal(messages,1);assert.equal(f.world.body(f.b.id).presence,'online');
  await runtime.stop();
});

test('autonomous handler that ignores cancellation still stops the resident',async t=>{
  const f=await fixture(t);let messages=0;
  const runtime=f.start({ready:async()=>true,onTick:()=>new Promise(()=>{}),onMessage:async()=>{messages++;return null;}},
    {contactIntervalMs:10,handlerTimeoutMs:30,handlerCancellationGraceMs:30});
  await assert.rejects(runtime.done,/handler_unresponsive/);
  assert.equal(messages,0);assert.equal(f.world.body(f.b.id).presence,'offline');
  assert.equal(f.decisions.get(`autonomy:${f.b.id}`).kind,'autonomy-uncertain');
});

test('module worker receives host runtime facts independently of message content',async t=>{
  const f=await fixture(t),path=join(f.dir,'runtime-context.mjs');
  writeFileSync(path,'export function ready(){return true}\nexport function onMessage(message,{runtime}){return {content:JSON.stringify({source:runtime.messageSource,autonomy:runtime.autonomy,renewal:runtime.leaseRenewedBy})}}\n');
  const handler=createModuleHandler(path),runtime=f.start(handler);
  await until(()=>f.world.body(f.b.id).presence==='online');const message=f.send();
  await until(()=>f.world.replies.result(f.world.auth(f.b.token),message.id).id);
  const received=f.world.inbox(f.world.auth(f.a.token)).at(-1);
  assert.deepEqual(JSON.parse(received.content),{source:'authenticated-town-delivery',autonomy:'disabled',renewal:'resident-runtime'});
  await runtime.stop();
});

test('failed health verification after an autonomous error keeps the resident offline',async t=>{
  const f=await fixture(t);let failed=false;
  const runtime=f.start({ready:async()=>!failed,onTick:async()=>{failed=true;throw Object.assign(Error('provider timeout'),{code:'model_timeout'});},onMessage:async()=>assert.fail('unhealthy handler must not receive messages')},
    {contactIntervalMs:10});
  await assert.rejects(runtime.done,/handler_not_ready/);
  assert.equal(f.world.body(f.b.id).presence,'offline');
  assert.equal(f.decisions.get(`autonomy:${f.b.id}`).kind,'autonomy-uncertain');
});

for(const error of [{code:'http_401',status:401,fatal:true},{code:'ECONNRESET',fatal:true},{code:'unknown_handler_failure',fatal:true}]){
  test(`autonomous ${error.code} remains a terminal resident failure`,async t=>{
    const f=await fixture(t);let messages=0;
    const runtime=f.start({ready:async()=>true,onTick:async()=>{throw Object.assign(Error(error.code),error);},onMessage:async()=>{messages++;return null;}},{contactIntervalMs:10});
    await assert.rejects(runtime.done,caught=>caught.code===error.code);
    assert.equal(messages,0);assert.equal(f.world.body(f.b.id).presence,'offline');
    assert.equal(f.decisions.get(`autonomy:${f.b.id}`).kind,'autonomy-uncertain');
  });
}

test('disconnect during perception does not start an autonomous callback or save an unknown action',async t=>{
  const f=await fixture(t);let perceptionStarted=false,releasePerception,calls=0,eventSignal;
  const gate=new Promise(resolve=>{releasePerception=resolve;});t.after(releasePerception);
  const fetchImpl=async(url,options)=>{
    if(url.pathname==='/api/messages/events')eventSignal=options.signal;
    const response=await fetch(url,options);
    if(url.pathname==='/api/perception'){perceptionStarted=true;await gate;}
    return response;
  };
  const runtime=f.start({ready:async()=>true,onTick:async()=>{calls++;return null;},onMessage:async()=>null},{contactIntervalMs:10,fetchImpl});
  await until(()=>perceptionStarted);f.world.events.close();await until(()=>eventSignal.aborted);releasePerception();
  await until(()=>f.world.body(f.b.id).presence==='offline');
  await runtime.stop();assert.equal(calls,0);assert.equal(f.decisions.get(`autonomy:${f.b.id}`),undefined);
});

test('a queued chat retains its full model deadline after a long autonomous turn',async t=>{
  const f=await fixture(t);let started=false,messages=0;
  const runtime=f.start({ready:async()=>true,onTick:async()=>{started=true;await wait(320);return null;},onMessage:async()=>{messages++;await wait(320);return null;}},
    {contactIntervalMs:10,handlerTimeoutMs:400,requestTimeoutMs:50,readyTtlMs:1000,streamOptions:{idleMs:100,minRetryMs:5,maxRetryMs:10}});
  await until(()=>started);const input=f.send();
  await until(()=>f.decisions.get(input.id)?.kind==='no-reply');
  assert.equal(messages,1);assert.equal(f.decisions.get(`autonomy:${f.b.id}`).kind,'autonomy-done');await runtime.stop();
});

test('a queued chat runs between recovery of legacy deferred contacts',async t=>{
  const f=await fixture(t);let recovering=false,contactsBeforeChat=0,messages=0;
  const people=[];
  for(let index=0;index<16;index++){
    const person=f.world.apply({name:`测试联系人${index}`,bio:'synthetic',origin:'test',reason:'test',plan:'test',acceptRules:true});
    f.world.decide(f.world.person('mayor'),person.id,{status:'approved'});
    f.world.contact(f.world.auth(person.token),f.b.id,'request');
    f.decisions.save(`contact:${person.id}:${f.b.id}`,0,'contact-deferred');people.push(person.id);
  }
  const fetchImpl=async(url,options)=>{
    const response=await fetch(url,options);
    if(options.method==='POST'&&people.some(id=>url.pathname===`/api/contacts/${id}`)){
      if(!messages)contactsBeforeChat++;recovering=true;await wait(40);
    }
    return response;
  };
  const runtime=f.start({ready:async()=>true,onContactRequest:async()=>assert.fail('saved decisions must not call the model'),onMessage:async()=>{messages++;return null;}},
    {contactIntervalMs:10,handlerTimeoutMs:200,requestTimeoutMs:100,fetchImpl});
  await until(()=>recovering);const message=f.send();
  await until(()=>f.decisions.get(message.id)?.kind==='no-reply');
  assert.equal(messages,1);assert.equal(contactsBeforeChat,1);await runtime.stop();
});
