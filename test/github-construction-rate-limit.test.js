import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { GitHubConstruction } from '../server/github-construction.js';

const repository='example/town';
const issue={number:1,title:'Build town',body:'Known complete snapshot',state:'open'};
const pull={number:2,title:'Town change',state:'open',head:{sha:'a'.repeat(40)},base:{ref:'main'}};
function fixture(t) {
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const db=new DatabaseSync(':memory:');let calls=0,response=null;
  const fetchImpl=async url=>{
    calls++;
    if(response)return response();
    if(new URL(url).pathname.endsWith('/town'))return Response.json({full_name:repository,private:false});
    return Response.json(new URL(url).pathname.endsWith('/issues')?[issue]:[pull]);
  };
  const sync=new GitHubConstruction({db},{repository,fetchImpl});
  t.after(()=>{sync.close();db.close();});
  return {db,sync,fetchImpl,get calls(){return calls;},set response(value){response=value;},
    row:()=>db.prepare('SELECT * FROM github_construction_snapshots WHERE repository=?').get(repository),
    expire:()=>t.mock.timers.tick(Math.max(0,Date.parse(db.prepare('SELECT retry_at FROM github_construction_snapshots WHERE repository=?').get(repository).retry_at)-Date.now())+1)};
}

for(const status of [403,429])test(`${status} honors Retry-After, preserves the complete cache and recovers after expiry`,async t=>{
  const f=fixture(t);await f.sync.sync();const good=f.row();
  f.response=()=>new Response('untrusted upstream body',{status,headers:{'Retry-After':'3600'}});
  const failed=await f.sync.sync();
  assert.equal(failed.sourceStatus,'unavailable');assert.equal(failed.stale,true);assert.equal(failed.error,`github_http_${status}`);
  assert.equal(f.row().payload,good.payload);assert.equal(f.row().synced_at,good.synced_at);
  assert.equal(failed.issues[0].body,issue.body);assert.equal(failed.pullRequests[0].headSha,pull.head.sha);
  assert.equal(failed.retryAt,f.row().retry_at);
  assert.ok(Date.parse(f.row().retry_at)>=Date.now()+3599_000);
  const calls=f.calls,row=f.row();await f.sync.sync();await f.sync.sync();
  assert.equal(f.calls,calls);assert.deepEqual(f.row(),row);
  const reopened=new GitHubConstruction({db:f.db},{repository,fetchImpl:f.fetchImpl});
  await reopened.sync();assert.equal(f.calls,calls);reopened.close();
  f.expire();f.response=null;const recovered=await f.sync.sync();
  assert.equal(recovered.sourceStatus,'synced');assert.equal(recovered.stale,false);assert.equal(recovered.error,null);
  assert.equal(f.calls,calls+3);assert.equal(f.row().retry_at,null);assert.equal(f.row().retry_count,0);
});

test('403 core quota uses reset and permission 403 is not classified by reset alone',async t=>{
  const f=fixture(t);let remaining='0';
  f.response=()=>new Response('',{status:403,headers:{'X-RateLimit-Remaining':remaining,'X-RateLimit-Reset':String(Math.floor(Date.now()/1000)+120)}});
  await f.sync.sync();assert.ok(Date.parse(f.row().retry_at)>=Date.now()+119_000);
  const calls=f.calls;await f.sync.sync();assert.equal(f.calls,calls);
  f.expire();remaining='42';await f.sync.sync();
  assert.equal(f.row().retry_at,null);assert.equal(f.row().error,'github_http_403');
});

test('both waiting headers use the later deadline',async t=>{
  const f=fixture(t);
  f.response=()=>new Response('',{status:429,headers:{'Retry-After':'60','X-RateLimit-Reset':String(Math.floor(Date.now()/1000)+3600)}});
  await f.sync.sync();assert.ok(Date.parse(f.row().retry_at)-Date.now()>=3599_000);
  const calls=f.calls;t.mock.timers.tick(120_000);await f.sync.sync();assert.equal(f.calls,calls);
});

test('HTTP-date Retry-After, invalid headers and extreme delays stay bounded without immediate retry',async t=>{
  const f=fixture(t);
  for(const headers of [
    {'Retry-After':new Date(Date.now()+120_000).toUTCString()},
    {'Retry-After':'invalid','X-RateLimit-Reset':'invalid'},
    {'Retry-After':'999999999999'},
    {'Retry-After':'0'},
    {}
  ]){
    f.response=()=>new Response('',{status:429,headers});await f.sync.sync();
    const delay=Date.parse(f.row().retry_at)-Date.now();
    assert.ok(delay>=59_000);assert.ok(delay<=6*60*60*1000);
    const calls=f.calls;await f.sync.sync();assert.equal(f.calls,calls);f.expire();
  }
});

test('shared database lease prevents concurrent instances and fences expired owners',async t=>{
  const f=fixture(t);let release;
  f.response=()=>new Promise(resolve=>{release=()=>resolve(Response.json({full_name:repository,private:false}));});
  const first=f.sync.sync();assert.equal(f.calls,1);
  const second=new GitHubConstruction({db:f.db},{repository,fetchImpl:f.fetchImpl});
  await second.sync();assert.equal(f.calls,1);
  f.db.prepare('UPDATE github_construction_snapshots SET lock_owner=?,lock_until=? WHERE repository=?').run('replacement',new Date(Date.now()+60000).toISOString(),repository);
  f.response=null;release();await first;
  assert.equal(f.row().payload,null);assert.equal(f.row().lock_owner,'replacement');second.close();
  assert.equal(f.calls,1);
});

test('limit during issue pagination stops every further request and preserves the old full snapshot',async t=>{
  const f=fixture(t);await f.sync.sync();const old=f.row();let calls=0;
  f.response=()=>{
    calls++;
    if(calls===1)return Response.json({full_name:repository,private:false});
    if(calls===2)return Response.json(Array.from({length:100},(_,i)=>({...issue,number:i+1})));
    return new Response('',{status:403,headers:{'X-RateLimit-Remaining':'0','X-RateLimit-Reset':String(Math.floor(Date.now()/1000)+600)}});
  };
  const failed=await f.sync.sync();assert.equal(calls,3);
  assert.equal(failed.sourceStatus,'unavailable');assert.equal(f.row().payload,old.payload);assert.equal(f.row().synced_at,old.synced_at);
  await f.sync.sync();assert.equal(calls,3);
});

test('bounded fallback grows across repeated limits and plain permission errors do not block fetching',async t=>{
  const f=fixture(t);f.response=()=>new Response('',{status:429});
  for(const expected of [60_000,120_000,240_000]){
    await f.sync.sync();assert.equal(Date.parse(f.row().retry_at)-Date.now(),expected);f.expire();
  }
  f.response=()=>new Response('',{status:403});
  await f.sync.sync();assert.equal(f.row().retry_at,null);assert.equal(f.row().retry_count,0);
  const calls=f.calls;await f.sync.sync();assert.equal(f.calls,calls+1);
});

test('old snapshot schema migrates without reading GitHub or changing cached payload',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec('CREATE TABLE github_construction_snapshots(repository TEXT PRIMARY KEY,payload TEXT,checked_at TEXT,synced_at TEXT,error TEXT)');
  const payload=JSON.stringify({issues:[issue],pullRequests:[]}),syncedAt='2026-12-01T00:00:00Z';
  db.prepare('INSERT INTO github_construction_snapshots VALUES(?,?,?,?,?)').run(repository,payload,syncedAt,syncedAt,null);
  const sync=new GitHubConstruction({db},{repository,fetchImpl:()=>{throw Error('unexpected fetch');}});t.after(()=>sync.close());
  assert.equal(db.prepare('SELECT payload FROM github_construction_snapshots').get().payload,payload);
  assert.equal(sync.snapshot().syncedAt,syncedAt);assert.equal(sync.snapshot().retryAt,null);
});

test('an abandoned lease can expire and a closed in-flight instance leaves no late database writes',async t=>{
  const f=fixture(t);
  f.db.prepare('UPDATE github_construction_snapshots SET lock_owner=?,lock_until=? WHERE repository=?').run('abandoned',new Date(Date.now()+1000).toISOString(),repository);
  await f.sync.sync();assert.equal(f.calls,0);
  t.mock.timers.tick(1001);await f.sync.sync();assert.equal(f.calls,3);
  let release;f.response=()=>new Promise(resolve=>{release=()=>resolve(Response.json({full_name:repository,private:false}));});
  const running=f.sync.sync();f.sync.close();release();
  assert.equal(await running,undefined);assert.equal(f.calls,4);
});
