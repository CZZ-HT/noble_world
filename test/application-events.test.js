import { test } from 'node:test';
import assert from 'node:assert/strict';
import { civicFixture, mayorToken } from './civic-fixture.js';
import { createParser } from 'eventsource-parser';
import { waitForAdmission } from '../scripts/resident-admission.js';
import { startResidentAgent } from '../scripts/resident-agent.js';

async function nextEvent(reader) {
  const decoder = new TextDecoder();
  const events = [];
  const parser = createParser({ onEvent: event => events.push(JSON.parse(event.data)) });
  while (!events.length) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false);
    parser.feed(decoder.decode(chunk.value, { stream: true }));
  }
  return events[0];
}

test('pending applicant receives own approval event and can replay it without a human relay', async t => {
  const f = await civicFixture(); t.after(() => f.close());
  const applicant = await f.resident('waiting applicant', false);
  const other = await f.resident('other applicant', false);
  const signal = AbortSignal.timeout(4000);
  const response = await fetch(`${f.url}/api/application/events`, {
    headers: { Authorization: `Bearer ${applicant.token}` }, signal,
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const reader = response.body.getReader();
  const pending = await nextEvent(reader);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.type, 'application');
  await f.request(`/mayor/applications/${other.id}`, mayorToken, { status: 'approved' });
  await f.request(`/mayor/applications/${applicant.id}`, mayorToken, { status: 'approved' });
  const approved = await nextEvent(reader);
  assert.equal(approved.status, 'approved');
  assert.ok(approved.seq > pending.seq);
  assert.deepEqual(Object.keys(approved).sort(), ['created', 'seq', 'status', 'type']);
  await reader.cancel();
  const replay = await fetch(`${f.url}/api/application/events`, {
    headers: { Authorization: `Bearer ${applicant.token}`, 'Last-Event-ID': String(pending.seq) }, signal,
  });
  const replayReader = replay.body.getReader();
  assert.deepEqual(await nextEvent(replayReader), approved);
  await replayReader.cancel();
  assert.equal((await f.request('/me', applicant.token)).data.status, 'approved');
  assert.equal((await f.request('/me', applicant.token)).data.body.presence, 'offline');
});

test('application events require applicant authentication and reject bad cursors', async t => {
  const f = await civicFixture(); t.after(() => f.close());
  const applicant = await f.resident('pending applicant', false);
  assert.equal((await f.request('/application/events')).status, 401);
  assert.equal((await f.request('/application/events', mayorToken)).status, 403);
  assert.equal((await f.request('/application/events?after=-1', applicant.token)).status, 400);
  assert.equal((await f.request('/messages/events', applicant.token)).status, 403);
});

test('external runtime waits for in-town approval and continues without a relay',async t=>{
  const f=await civicFixture();t.after(()=>f.close());const applicant=await f.resident('waiting runtime',false);
  const states=[],abort=new AbortController();t.after(()=>abort.abort());
  let pending;
  const waiting=new Promise(resolve=>{pending=resolve;});
  const admitted=waitForAdmission({baseUrl:f.url,credentials:applicant,signal:abort.signal,retryMs:10,onState:s=>{states.push(s.state);if(s.state==='pending')pending();}});
  await waiting;
  await f.request(`/mayor/applications/${applicant.id}`,mayorToken,{status:'approved'});
  const me=await admitted;
  assert.equal(me.id,applicant.id);assert.equal(me.status,'approved');assert.equal(me.body.presence,'offline');
  assert.ok(states.includes('pending'));assert.equal(states.at(-1),'approved');
});

test('resident runtime claims its body only after the town approves its application',async t=>{
  const f=await civicFixture();t.after(()=>f.close());const applicant=await f.resident('pending resident runtime',false);
  let pending,ready,checks=0;
  const waiting=new Promise(resolve=>{pending=resolve;});
  const online=new Promise(resolve=>{ready=resolve;});
  const runtime=startResidentAgent({baseUrl:f.url,credentials:applicant,cursorStore:{load:async()=>0,save:async()=>{}},decisions:{get:()=>null,save:()=>{}},handler:{ready:async()=>{checks++;return true;},onMessage:async()=>null},onState:event=>{if(event.state==='awaiting_admission')pending();if(event.state==='ready')ready();}});
  runtime.done.catch(()=>{});t.after(()=>runtime.stop());
  await waiting;assert.equal(checks,0);assert.equal(f.world.body(applicant.id),null);
  await f.request(`/mayor/applications/${applicant.id}`,mayorToken,{status:'approved'});
  await Promise.race([online,new Promise((_,reject)=>{const timer=setTimeout(()=>reject(Error('approval did not start runtime')),2000);timer.unref();})]);
  assert.equal(f.world.body(applicant.id).presence,'online');assert.ok(checks>0);
  await runtime.stop();
});

test('needs-info is observable, replies return to pending, rejection exits without a body',async t=>{
  const f=await civicFixture();t.after(()=>f.close());const applicant=await f.resident('supplement applicant',false);
  const abort=new AbortController();t.after(()=>abort.abort());
  let waiting,needsInfo;
  const pending=new Promise(resolve=>{waiting=resolve;});
  const supplement=new Promise(resolve=>{needsInfo=resolve;});
  const states=[];
  const admitted=waitForAdmission({baseUrl:f.url,credentials:applicant,signal:abort.signal,retryMs:10,onState:({state})=>{states.push(state);if(state==='pending')waiting();if(state==='needs_info')needsInfo();}});
  const rejected=assert.rejects(admitted,/admission_rejected/);
  await pending;
  await f.request(`/mayor/applications/${applicant.id}`,mayorToken,{status:'needs_info',question:'Please clarify your plan'});
  await supplement;
  assert.equal((await f.request('/me',applicant.token)).data.application.question,'Please clarify your plan');
  assert.equal((await f.request('/application/reply',applicant.token,{reply:'Clarified plan'})).status,200);
  await f.request(`/mayor/applications/${applicant.id}`,mayorToken,{status:'rejected'});
  await rejected;
  assert.ok(states.includes('needs_info'));assert.equal(f.world.body(applicant.id),null);
});

test('waiting runtime stops promptly without claiming a body',async t=>{
  const f=await civicFixture();t.after(()=>f.close());const applicant=await f.resident('cancel applicant',false);
  const abort=new AbortController();let waiting;
  const pending=new Promise(resolve=>{waiting=resolve;});
  const admitted=waitForAdmission({baseUrl:f.url,credentials:applicant,signal:abort.signal,onState:()=>waiting()});
  const cancelled=assert.rejects(admitted,error=>error.name==='AbortError');
  await pending;abort.abort();await cancelled;
  assert.equal(f.world.body(applicant.id),null);
});

test('admission reconnects after stream loss and discovers approval without a new signal',async t=>{
  const f=await civicFixture();t.after(()=>f.close());const applicant=await f.resident('reconnect applicant',false);
  let connected;
  const opened=new Promise(resolve=>{connected=resolve;});
  const fetchImpl=async(url,options)=>{const result=await fetch(url,options);if(url.pathname.endsWith('/events'))connected();return result;};
  const admitted=waitForAdmission({baseUrl:f.url,credentials:applicant,fetchImpl,retryMs:10,signal:AbortSignal.timeout(2000)});
  await opened;f.world.applicationStream.close();
  await f.request(`/mayor/applications/${applicant.id}`,mayorToken,{status:'approved'});
  assert.equal((await admitted).status,'approved');
});
