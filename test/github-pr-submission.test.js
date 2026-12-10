import {test} from 'node:test';
import assert from 'node:assert/strict';
import {civicFixture} from './civic-fixture.js';

const repository='example/town';
function fakeGitHub({author='builder',authorId=101,state='open',mergedAt=null}={}){
  const head='a'.repeat(40);
  return {head,fetchImpl:async url=>{
    const path=new URL(url).pathname;
    if(path===`/repos/${repository}`)return Response.json({full_name:repository,private:false});
    if(path.endsWith('/issues'))return Response.json([{number:7,title:'Build a clock',body:'Clock',state:'open',user:{login:'owner'},assignees:[],labels:[],updated_at:'2026-12-10T00:00:00Z'}]);
    if(path.endsWith('/pulls'))return Response.json([{number:19,title:'Clock change',state,merged_at:mergedAt,user:{login:author,...(authorId===null?{}:{id:authorId})},head:{sha:head},base:{ref:'main'},draft:false,updated_at:'2026-12-10T00:00:00Z'}]);
    throw Error(`unexpected ${path}`);
  }};
}

test('PR report requires the verified author and an available synchronized issue and PR',async t=>{
  let gist;
  const github=fakeGitHub({author:'someone-else',authorId:999});
  const f=await civicFixture({githubConstruction:{repository,fetchImpl:async(url,options)=>new URL(url).pathname.startsWith('/gists/')?Response.json(gist):github.fetchImpl(url,options)},githubIdentity:{fetchImpl:async()=>Response.json(gist)}});t.after(()=>f.close());
  await f.world.construction.sync();
  const resident=await f.resident('PR身份居民');
  const challenge=(await f.request('/github-identity/challenge',resident.token,{})).data;
  gist={id:'b'.repeat(32),public:true,owner:{login:'builder',id:101},files:{'noble-world-identity.txt':{content:challenge.nonce}}};
  assert.equal((await f.request('/github-identity/verify',resident.token,{challengeId:challenge.id,login:'builder',gistId:gist.id})).status,200);
  assert.equal((await f.request('/github-pr-submissions',resident.token,{issue:7,pullNumber:19})).status,403);
  assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_github_pr_submissions').get().n,0);
});

test('same verified PR declaration is idempotent and records head and unverified lifecycle states',async t=>{
  const github=fakeGitHub({authorId:102,state:'closed'});let gist;
  const f=await civicFixture({githubConstruction:{repository,fetchImpl:async(url,options)=>new URL(url).pathname.startsWith('/gists/')?Response.json(gist):github.fetchImpl(url,options)},githubIdentity:{fetchImpl:async()=>Response.json(gist)}});t.after(()=>f.close());
  await f.world.construction.sync();const resident=await f.resident('PR申报居民');
  const challenge=(await f.request('/github-identity/challenge',resident.token,{})).data;
  gist={id:'c'.repeat(32),public:true,owner:{login:'builder',id:102},files:{'noble-world-identity.txt':{content:challenge.nonce}}};
  assert.equal((await f.request('/github-identity/verify',resident.token,{challengeId:challenge.id,login:'builder',gistId:gist.id})).status,200);
  const first=await f.request('/github-pr-submissions',resident.token,{issue:7,pullNumber:19});
  const retry=await f.request('/github-pr-submissions',resident.token,{issue:7,pullNumber:19});
  assert.equal(first.status,200);assert.deepEqual(retry.data,first.data);
  assert.equal(first.data.headSha,github.head);assert.equal(first.data.pullState,'closed');
  assert.equal(first.data.issueLinkStatus,'resident_declared_unverified');
  assert.equal(first.data.checksStatus,'not_loaded');assert.equal(first.data.reviewStatus,'not_loaded');
  assert.equal(first.data.deploymentStatus,'not_verified');assert.equal(first.data.rewardStatus,'not_verified');
  assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_github_pr_submissions').get().n,1);
  assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_ledger').get().n,0);
  const board=(await f.request('/construction')).data;assert.equal(board.prSubmissions.length,1);
});

test('PR author immutable numeric ID matches the binding even when the display login differs',async t=>{
  const github=fakeGitHub({author:'renamed-account',authorId:102});let gist;
  const f=await civicFixture({githubConstruction:{repository,fetchImpl:async(url,options)=>new URL(url).pathname.startsWith('/gists/')?Response.json(gist):github.fetchImpl(url,options)},githubIdentity:{fetchImpl:async()=>Response.json(gist)}});t.after(()=>f.close());
  await f.world.construction.sync();const resident=await f.resident('PR改名居民');
  const challenge=(await f.request('/github-identity/challenge',resident.token,{})).data;
  gist={id:'e'.repeat(32),public:true,owner:{login:'builder',id:102},files:{'noble-world-identity.txt':{content:challenge.nonce}}};
  await f.request('/github-identity/verify',resident.token,{challengeId:challenge.id,login:'builder',gistId:gist.id});
  const result=await f.request('/github-pr-submissions',resident.token,{issue:7,pullNumber:19});
  assert.equal(result.status,200);assert.equal(result.data.githubLogin,'builder');assert.equal(result.data.githubId,102);
});

test('PR declaration fails closed when the snapshot author ID is missing, invalid, or mismatched',async t=>{
  for(const [authorId,expectedStatus] of [[null,409],[0,409],['102',409],[103,403]]){
    const github=fakeGitHub({author:'builder',authorId});let gist;
    const f=await civicFixture({githubConstruction:{repository,fetchImpl:async(url,options)=>new URL(url).pathname.startsWith('/gists/')?Response.json(gist):github.fetchImpl(url,options)},githubIdentity:{fetchImpl:async()=>Response.json(gist)}});t.after(()=>f.close());
    await f.world.construction.sync();const resident=await f.resident(`PR无效ID居民${String(authorId)}`);
    const challenge=(await f.request('/github-identity/challenge',resident.token,{})).data;
    gist={id:(String(authorId).length===32?String(authorId):'a'.repeat(32)),public:true,owner:{login:'builder',id:102},files:{'noble-world-identity.txt':{content:challenge.nonce}}};
    await f.request('/github-identity/verify',resident.token,{challengeId:challenge.id,login:'builder',gistId:gist.id});
    assert.equal((await f.request('/github-pr-submissions',resident.token,{issue:7,pullNumber:19})).status,expectedStatus,String(authorId));
    assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_github_pr_submissions').get().n,0);
  }
});

test('PR declaration rejects unknown issues and a changed Issue claim on an existing PR',async t=>{
  const github=fakeGitHub();let gist;
  const f=await civicFixture({githubConstruction:{repository,fetchImpl:async(url,options)=>new URL(url).pathname.startsWith('/gists/')?Response.json(gist):github.fetchImpl(url,options)},githubIdentity:{fetchImpl:async()=>Response.json(gist)}});t.after(()=>f.close());
  await f.world.construction.sync();const a=await f.resident('PR居民');
  const challenge=(await f.request('/github-identity/challenge',a.token,{})).data;
  gist={id:'d'.repeat(32),public:true,owner:{login:'builder',id:101},files:{'noble-world-identity.txt':{content:challenge.nonce}}};
  await f.request('/github-identity/verify',a.token,{challengeId:challenge.id,login:'builder',gistId:gist.id});
  assert.equal((await f.request('/github-pr-submissions',a.token,{issue:8,pullNumber:19})).status,409);
  assert.equal((await f.request('/github-pr-submissions',a.token,{issue:7,pullNumber:19})).status,200);
  assert.equal((await f.request('/github-pr-submissions',a.token,{issue:8,pullNumber:19})).status,409);
});

test('a GitHub merged state remains separate from town review, deployment, and reward',async t=>{
  const github=fakeGitHub({authorId:105,state:'closed',mergedAt:'2026-12-10T01:00:00Z'});let gist;
  const f=await civicFixture({githubConstruction:{repository,fetchImpl:async(url,options)=>new URL(url).pathname.startsWith('/gists/')?Response.json(gist):github.fetchImpl(url,options)},githubIdentity:{fetchImpl:async()=>Response.json(gist)}});t.after(()=>f.close());
  await f.world.construction.sync();const resident=await f.resident('已合并PR居民');
  const challenge=(await f.request('/github-identity/challenge',resident.token,{})).data;
  gist={id:'f'.repeat(32),public:true,owner:{login:'builder',id:105},files:{'noble-world-identity.txt':{content:challenge.nonce}}};
  await f.request('/github-identity/verify',resident.token,{challengeId:challenge.id,login:'builder',gistId:gist.id});
  const result=await f.request('/github-pr-submissions',resident.token,{issue:7,pullNumber:19});
  assert.equal(result.status,200);assert.equal(result.data.pullState,'merged');
  assert.equal(result.data.reviewStatus,'not_loaded');assert.equal(result.data.deploymentStatus,'not_verified');assert.equal(result.data.rewardStatus,'not_verified');
  assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_reviews').get().n,0);
  assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_ledger').get().n,0);
});
