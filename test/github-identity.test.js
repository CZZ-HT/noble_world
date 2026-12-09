import { test } from 'node:test';
import assert from 'node:assert/strict';
import { civicFixture } from './civic-fixture.js';
import { createApp } from '../server/app.js';

test('resident binds GitHub account by verifying a fresh public one-time Gist',async t=>{
  const gist={id:'a'.repeat(32),public:true,owner:{login:'resident-account',id:101},files:{'noble-world-identity.txt':{content:''}}};
  const calls=[];
  const f=await civicFixture({githubIdentity:{fetchImpl:async(url,options)=>{calls.push({url,options});return new URL(url).pathname===`/gists/${gist.id}`?Response.json(gist):Response.json({},{status:404});}}});t.after(()=>f.close());
  const resident=await f.resident('GitHub绑定居民'),challenge=await f.request('/github-identity/challenge',resident.token,{});
  assert.equal(challenge.status,200);assert.match(challenge.data.nonce,/^noble-world:/);assert.ok(challenge.data.expiresAt>Date.now());
  assert.equal((await f.request('/github-identity',resident.token)).data.bound,false);
  gist.files['noble-world-identity.txt'].content=challenge.data.nonce;
  const bound=await f.request('/github-identity/verify',resident.token,{challengeId:challenge.data.id,login:'resident-account',gistId:gist.id});
  assert.equal(bound.status,200);assert.deepEqual({login:bound.data.login,github_id:bound.data.github_id,bound:bound.data.bound},{login:'resident-account',github_id:101,bound:true});
  assert.equal((await f.request('/github-identity',resident.token)).data.gist,gist.id);
  assert.equal(f.world.db.prepare("SELECT count(*) n FROM audit WHERE action='github.identity.bound'").get().n,1);
  assert.equal(calls.length,1);assert.equal(calls[0].options.redirect,'error');
  const payload={challengeId:challenge.data.id,login:'resident-account',gistId:gist.id};
  assert.equal((await f.request('/github-identity/verify',resident.token,payload)).status,200);
  assert.equal(calls.length,1);
  const restarted=createApp(f.config);
  try{assert.deepEqual(restarted.world.githubIdentity.current(restarted.world.auth(resident.token)),bound.data);}finally{restarted.world.close();}
});

test('identity proof rejects wrong owner/content, expiry, account reassignment and unavailable GitHub',async t=>{
  const gists=new Map();let now=Date.now(),failWith503=false;
  const f=await civicFixture({githubIdentity:{clock:()=>now,ttlMs:1000,fetchImpl:async url=>{
    if(failWith503)return Response.json({},{status:503});
    const gist=gists.get(new URL(url).pathname.split('/').at(-1));return gist?Response.json(gist):Response.json({},{status:404});
  }}});t.after(()=>f.close());
  const resident=await f.resident('首位居民'),other=await f.resident('另一位居民');
  const challenge=(await f.request('/github-identity/challenge',resident.token,{})).data;
  const gist={id:'b'.repeat(32),public:true,owner:{login:'owner-one',id:201},files:{'noble-world-identity.txt':{content:'wrong'}}};gists.set(gist.id,gist);
  assert.equal((await f.request('/github-identity/verify',resident.token,{challengeId:challenge.id,login:'owner-one',gistId:gist.id})).status,403);
  gist.files['noble-world-identity.txt'].content=challenge.nonce;
  assert.equal((await f.request('/github-identity/verify',resident.token,{challengeId:challenge.id,login:'owner-two',gistId:gist.id})).status,403);
  assert.equal((await f.request('/github-identity/verify',resident.token,{challengeId:challenge.id,login:'owner-one',gistId:gist.id})).status,200);
  assert.equal((await f.request('/github-identity/verify',resident.token,{challengeId:challenge.id,login:'owner-one',gistId:gist.id})).status,200);
  assert.equal((await f.request('/github-identity/verify',resident.token,{challengeId:challenge.id,login:'owner-two',gistId:gist.id})).status,409);
  const otherChallenge=(await f.request('/github-identity/challenge',other.token,{})).data,gist2={id:'c'.repeat(32),public:true,owner:{login:'owner-one',id:201},files:{'noble-world-identity.txt':{content:otherChallenge.nonce}}};gists.set(gist2.id,gist2);
  assert.equal((await f.request('/github-identity/verify',other.token,{challengeId:otherChallenge.id,login:'owner-one',gistId:gist2.id})).status,409);
  const expired=(await f.request('/github-identity/challenge',other.token,{})).data;now=expired.expiresAt+1;
  assert.equal((await f.request('/github-identity/verify',other.token,{challengeId:expired.id,login:'other-owner',gistId:gist2.id})).status,409);
  const unavailable=(await f.request('/github-identity/challenge',other.token,{})).data;failWith503=true;
  assert.equal((await f.request('/github-identity/verify',other.token,{challengeId:unavailable.id,login:'owner',gistId:'d'.repeat(32)})).status,503);
});

test('identity verification rechecks expiry and admission after the GitHub response',async t=>{
  let now=Date.now(),release,started;
  const pending=new Promise(resolve=>{started=resolve;});
  const f=await civicFixture({githubIdentity:{clock:()=>now,ttlMs:1000,fetchImpl:async()=>{started();return new Promise(resolve=>{release=resolve;});}}});t.after(()=>f.close());
  const resident=await f.resident('延迟验证居民');
  const challenge=(await f.request('/github-identity/challenge',resident.token,{})).data;
  const payload={challengeId:challenge.id,login:'resident-account',gistId:'f'.repeat(32)};
  const verifying=f.request('/github-identity/verify',resident.token,payload);await pending;
  assert.equal((await f.request('/github-identity/verify',resident.token,payload)).status,429);
  now=challenge.expiresAt;
  release(Response.json({id:payload.gistId,public:true,owner:{login:payload.login,id:99},files:{'noble-world-identity.txt':{content:challenge.nonce}}}));
  assert.equal((await verifying).status,409);
  assert.equal((await f.request('/github-identity',resident.token)).data.bound,false);
  const fresh=(await f.request('/github-identity/challenge',resident.token,{})).data;
  const revoked=f.request('/github-identity/verify',resident.token,{...payload,challengeId:fresh.id});
  while(!f.world.githubIdentity.inFlight.has(resident.id))await new Promise(resolve=>setTimeout(resolve,1));
  f.world.db.prepare("UPDATE people SET status='rejected' WHERE id=?").run(resident.id);
  release(Response.json({id:payload.gistId,public:true,owner:{login:payload.login,id:99},files:{'noble-world-identity.txt':{content:fresh.nonce}}}));
  assert.equal((await revoked).status,403);
  assert.equal(f.world.db.prepare('SELECT count(*) n FROM github_resident_identity').get().n,0);
});

test('identity verification rejects redirects, oversized responses and private proofs',async t=>{
  let kind='redirect';
  const f=await civicFixture({githubIdentity:{fetchImpl:async(_url,options)=>{
    assert.equal(options.redirect,'error');
    if(kind==='redirect')return new Response(null,{status:302,headers:{Location:'https://other.invalid/proof'}});
    if(kind==='oversized')return new Response('x'.repeat(1024*1024+1));
    return Response.json({id:'d'.repeat(32),public:false,owner:{login:'resident',id:11},files:{}});
  }}});t.after(()=>f.close());
  const resident=await f.resident('边界居民'),challenge=(await f.request('/github-identity/challenge',resident.token,{})).data;
  for(const [mode,status] of [['redirect',503],['oversized',503],['private',403]]){
    kind=mode;assert.equal((await f.request('/github-identity/verify',resident.token,{challengeId:challenge.id,login:'resident',gistId:'d'.repeat(32)})).status,status);
    assert.equal((await f.request('/github-identity',resident.token)).data.bound,false);
  }
});

test('pending, mayor, unrelated and unauthenticated identities cannot view or bind resident GitHub identities',async t=>{
  const f=await civicFixture();t.after(()=>f.close());
  const pending=await f.resident('待审批居民',false),resident=await f.resident('已批准居民'),mayorToken='isolated-civic-mayor-only-credential-0001';
  const challenge=(await f.request('/github-identity/challenge',resident.token,{})).data;
  const gist={id:'e'.repeat(32),public:true,owner:{login:'resident-account',id:501},files:{'noble-world-identity.txt':{content:challenge.nonce}}};
  assert.equal((await f.request('/github-identity',pending.token)).status,403);
  assert.equal((await f.request('/github-identity/challenge',pending.token,{})).status,403);
  assert.equal((await f.request('/github-identity',mayorToken)).status,403);
  assert.equal((await f.request('/github-identity/challenge',mayorToken,{})).status,403);
  assert.equal((await f.request('/github-identity/verify',pending.token,{challengeId:challenge.id,login:'resident-account',gistId:gist.id})).status,403);
  assert.equal((await f.request('/github-identity/challenge',null,{})).status,401);
  assert.equal((await f.request('/github-identity',null)).status,401);
});

test('a verified rename keeps the same numeric account and original binding time',async t=>{
  let gist,originalPayload,calls=0;
  const f=await civicFixture({githubIdentity:{fetchImpl:async()=>{calls++;return Response.json(gist);}}});t.after(()=>f.close());
  const resident=await f.resident('改名居民');
  async function prove(login,githubId,gistId){
    const challenge=await f.request('/github-identity/challenge',resident.token,{});assert.equal(challenge.status,200);
    gist={id:gistId,public:true,owner:{login,id:githubId},files:{'noble-world-identity.txt':{content:challenge.data.nonce}}};
    const payload={challengeId:challenge.data.id,login,gistId};
    if(!originalPayload)originalPayload=payload;
    return f.request('/github-identity/verify',resident.token,payload);
  }
  const original=await prove('old-name',912,'1'.repeat(32));assert.equal(original.status,200);
  const renamed=await prove('new-name',912,'2'.repeat(32));assert.equal(renamed.status,200);
  assert.equal(renamed.data.login,'new-name');assert.equal(renamed.data.github_id,912);
  assert.equal(renamed.data.boundAt,original.data.boundAt);
  const callsBeforeReplay=calls;
  const replay=await f.request('/github-identity/verify',resident.token,originalPayload);
  assert.equal(replay.status,200);assert.equal(replay.data.login,'new-name');assert.equal(calls,callsBeforeReplay);
  assert.equal((await prove('different-account',913,'3'.repeat(32))).status,409);
  assert.equal((await f.request('/github-identity',resident.token)).data.login,'new-name');
});

test('39-character GitHub logins are accepted but 40-character logins are rejected',async t=>{
  const login='r'.repeat(39);let nonce;
  const f=await civicFixture({githubIdentity:{fetchImpl:async()=>Response.json({id:'4'.repeat(32),public:true,owner:{login,id:914},files:{'noble-world-identity.txt':{content:nonce}}})}});t.after(()=>f.close());
  const resident=await f.resident('最长用户名');
  const challenge=(await f.request('/github-identity/challenge',resident.token,{})).data;nonce=challenge.nonce;
  const body={challengeId:challenge.id,login,gistId:'4'.repeat(32)};
  assert.equal((await f.request('/github-identity/verify',resident.token,{...body,login:login+'r'})).status,400);
  const result=await f.request('/github-identity/verify',resident.token,body);
  assert.equal(result.status,200);assert.equal(result.data.login.length,39);
});
