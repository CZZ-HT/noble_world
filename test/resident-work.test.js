import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { civicFixture, mayorToken, lucyToken } from './civic-fixture.js';
import { createResidentWork } from '../scripts/resident-work.js';
import { workStore } from '../scripts/resident-work-store.js';

const proposal=name=>({name,objective:'Improve a real public facility in the town for its residents.',acceptance:'An independent code contribution and verified merge improve this facility.'});

test('resident work accepts loopback HTTP and HTTPS and preserves authenticated request targets',async()=>{
  for(const baseUrl of ['http://127.0.0.1:4317','http://localhost:4317','http://localhost:43219','http://[::1]:4317','https://town.example','https://town.example:8443']){
    const calls=[],saved=new Map(),result={title:'fixture contribution',commit:'a'.repeat(40),base:'b'.repeat(40)};
    const worker=createResidentWork({baseUrl,token:'fixture-token',store:{get:key=>saved.get(key),save:(key,value)=>saved.set(key,value)},handler:{chooseTask:async()=> 'fixture-task',work:async()=>result},fetchImpl:async(url,options)=>{
      calls.push({url:String(url),options});assert.equal(url.origin,new URL(baseUrl).origin);assert.equal(options.headers.Authorization,'Bearer fixture-token');assert.equal(options.redirect,'error');
      if(url.pathname==='/api/tasks')return Response.json([{id:'fixture-task',available:true}]);
      if(url.pathname==='/api/contributions'&&options.method==='GET')return Response.json([]);
      return Response.json({id:'fixture-contribution'});
    }});
    try{await worker.step();}finally{worker.stop();}
    assert.deepEqual(calls.map(call=>new URL(call.url).pathname),['/api/tasks','/api/contributions','/api/tasks/fixture-task/accept','/api/contributions']);
    const submit=calls.at(-1);assert.equal(submit.options.method,'POST');assert.equal(submit.options.headers['Idempotency-Key'],`resident-work:fixture-task:${result.commit}`);assert.deepEqual(JSON.parse(submit.options.body),{taskId:'fixture-task',...result});
  }
});

test('resident work rejects unsafe origins before fetching and does not follow redirects',async()=>{
  const options={token:'fixture-token',handler:{chooseTask:async()=>null,work:async()=>null},store:{get:()=>null,save:()=>{}},fetchImpl:async()=>assert.fail('unsafe origin must not fetch')};
  for(const baseUrl of ['http://town.example','http://localhost.evil.example','ftp://localhost','file:///','https://user@town.example','https://user:password@town.example','https://town.example/path','https://town.example/?q=1','https://town.example/#fragment','https://town.example/?','https://town.example/#'])assert.throws(()=>createResidentWork({...options,baseUrl}),/town_secure_origin_required/);
  const calls=[],worker=createResidentWork({...options,baseUrl:'https://town.example',fetchImpl:async(url,request)=>{calls.push({url:String(url),request});return new Response(null,{status:302,headers:{Location:'https://other.example/api/tasks'}});}});
  try{await assert.rejects(worker.step(),/http_302/);}finally{worker.stop();}
  assert.equal(calls.length,2);assert.ok(calls.every(call=>new URL(call.url).origin==='https://town.example'&&call.request.redirect==='error'&&call.request.headers.Authorization==='Bearer fixture-token'));
});

test('lost submission response survives worker restart without repeating work',async t=>{
  const f=await civicFixture();t.after(()=>f.close());const resident=await f.resident();
  const task=(await f.request('/tasks',resident.token,proposal('Public facility repair'))).data;
  const version=f.version('first real contribution');let executions=0,lose=true;
  const store=workStore(join(f.dir,'work.sqlite'),`${f.url}:${resident.id}`);t.after(()=>store.close());
  const handler={chooseTask:async tasks=>tasks[0].id,work:async()=>{executions++;return version;}};
  const fetchImpl=async(url,options)=>{
    const response=await fetch(url,options);
    if(url.pathname==='/api/contributions'&&options.method==='POST'&&lose){lose=false;await response.arrayBuffer();throw Error('lost response');}
    return response;
  };
  const first=createResidentWork({baseUrl:f.url,token:resident.token,store,handler,fetchImpl});
  await assert.rejects(first.step(),/lost response/);first.stop();
  assert.equal(store.get(task.id).stage,'prepared');
  const restored=createResidentWork({baseUrl:f.url,token:resident.token,store,handler});
  await restored.step();restored.stop();
  assert.equal(executions,1);
  assert.equal((await f.request('/contributions',resident.token)).data.length,1);
});

test('uncertain work is not repeated and never submitted as a successful result',async t=>{
  const f=await civicFixture();t.after(()=>f.close());const resident=await f.resident();
  const task=(await f.request('/tasks',resident.token,proposal('Public facility recovery'))).data;
  const store=workStore(join(f.dir,'work.sqlite'),`${f.url}:${resident.id}`);t.after(()=>store.close());let executions=0;
  const worker=createResidentWork({baseUrl:f.url,token:resident.token,store,handler:{chooseTask:async tasks=>tasks[0].id,work:async()=>{executions++;throw Error('handler process failed');}}});
  await assert.rejects(worker.step(),/handler process failed/);await worker.step();worker.stop();
  assert.equal(store.get(task.id).stage,'uncertain');assert.equal(executions,1);
  assert.deepEqual((await f.request('/contributions',resident.token)).data,[]);
  assert.equal((await f.request('/account',resident.token)).data.balance,0);
});

test('after independent merge and real payment the resident continues to the next task',async t=>{
  const f=await civicFixture();t.after(()=>f.close());
  const resident=await f.resident('builder'),publisher=await f.resident('second proposer');
  const first=(await f.request('/tasks',resident.token,proposal('First public improvement'))).data;
  const second=(await f.request('/tasks',publisher.token,proposal('Second public improvement'))).data;
  const store=workStore(join(f.dir,'work.sqlite'),`${f.url}:${resident.id}`);t.after(()=>store.close());
  const executed=[];
  const worker=createResidentWork({baseUrl:f.url,token:resident.token,store,handler:{chooseTask:async tasks=>tasks.find(task=>task.id===first.id)?.id||tasks[0].id,work:async task=>{executed.push(task.id);return f.version(task.id);}}});
  await worker.step();await worker.step();assert.equal(executed.length,1);
  const contribution=(await f.request('/contributions',resident.token)).data[0];
  assert.equal((await f.request(`/contributions/${contribution.id}/review`,lucyToken,{version:1,commit:contribution.commit_sha,decision:'approved',note:'independent review'})).status,200);
  assert.equal((await f.request(`/contributions/${contribution.id}/merge`,lucyToken,{mergeCommit:f.merge(contribution.commit_sha)})).status,200);
  await worker.step();assert.equal(executed.length,1);
  await f.request('/mayor/treasury/fund',mayorToken,{amount:10,reference:'resident-work-fund',note:'isolated budget'},'fund');
  assert.equal((await f.request('/account',resident.token)).data.balance,10);
  await worker.step();worker.stop();
  assert.deepEqual(executed,[first.id,second.id]);
  assert.equal((await f.request('/contributions',resident.token)).data.length,2);
});
