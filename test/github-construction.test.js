import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.js';
import { civicFixture } from './civic-fixture.js';

const repository='example/town';
const issue=(number=1)=>({number,title:`Build ${number}`,body:'Goal and acceptance criteria',state:'open',user:{login:'builder'},assignees:[],labels:[{name:'construction'}],updated_at:'2026-12-01T12:00:00Z'});
const pull=(number=2)=>({...issue(number),user:{login:'builder',id:101},head:{sha:'a'.repeat(40)},base:{ref:'main'},merged_at:null,draft:false});
function provider({issues=[issue()],pulls=[pull()],privateRepository=false}={}){
  const calls=[];
  const fetchImpl=async(url,options)=>{
    const parsed=new URL(url);calls.push({url,options});
    assert.equal(parsed.origin,'https://api.github.com');
    if(parsed.pathname===`/repos/${repository}`)return Response.json({full_name:repository,private:privateRepository});
    if(parsed.pathname.endsWith('/issues'))return Response.json(issues);
    if(parsed.pathname.endsWith('/pulls'))return Response.json(pulls);
    throw Error('unexpected endpoint');
  };
  return {fetchImpl,calls};
}

test('town exposes durable deduplicated public GitHub issues and PRs without treating merge as payment',async t=>{
  const pr=pull();pr.merged_at='2026-12-02T00:00:00Z';pr.state='closed';
  const fake=provider({issues:[issue(),issue(),{...issue(2),pull_request:{url:'ignored'}}],pulls:[pr]});
  const f=await civicFixture({githubConstruction:{repository,token:'isolated-read-token',fetchImpl:fake.fetchImpl}});t.after(()=>f.close());
  assert.equal((await f.request('/construction')).data.sourceStatus,'pending');
  const concurrent=await Promise.all([f.world.construction.sync(),f.world.construction.sync()]);
  assert.equal(fake.calls.length,3);assert.deepEqual(concurrent[0],concurrent[1]);
  const board=(await f.request('/construction')).data;
  assert.equal(board.issues.length,1);assert.equal(board.issues[0].url,'https://github.com/example/town/issues/1');
  assert.equal(board.pullRequests[0].state,'merged');assert.equal(board.pullRequests[0].checksStatus,'not_loaded');
  assert.equal(board.pullRequests[0].authorId,101);
  assert.equal(board.pullRequests[0].reviewStatus,'not_loaded');assert.equal(board.rewardStatus,'not_linked');assert.equal(board.deploymentStatus,'not_tracked');
  assert.equal(JSON.stringify(board).includes('isolated-read-token'),false);
  assert.equal(board.issues[0].body,undefined);
  assert.equal((await f.request('/construction/issues/1')).data.body,'Goal and acceptance criteria');
  assert.equal((await f.request('/construction/issues/0')).status,400);
  assert.equal((await f.request('/construction/issues/999')).status,404);
  assert.ok(fake.calls.every(call=>call.options.redirect==='error'));
  const world=(await f.request('/world')).data;
  assert.equal(world.construction.issues[0].body,undefined);
  assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_ledger').get().n,0);
  assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_contributions').get().n,0);
  const reopened=createApp(f.config);t.after(()=>reopened.world.close());
  assert.deepEqual(reopened.world.construction.summary().issues,board.issues);
  assert.equal(reopened.world.construction.issueDetail(1).body,'Goal and acceptance criteria');
});

test('GitHub unavailable retains previous complete snapshot and reports a fixed error code',async t=>{
  const fake=provider();let unavailable=false;
  const f=await civicFixture({githubConstruction:{repository,fetchImpl:(url,options)=>unavailable?Promise.resolve(new Response('sensitive upstream text',{status:429})):fake.fetchImpl(url,options)}});t.after(()=>f.close());
  const good=await f.world.construction.sync();unavailable=true;
  const bad=await f.world.construction.sync();
  assert.equal(bad.sourceStatus,'unavailable');assert.equal(bad.stale,true);assert.equal(bad.error,'github_http_429');
  assert.deepEqual(bad.issues,good.issues);assert.equal(bad.syncedAt,good.syncedAt);
  assert.equal(JSON.stringify(bad).includes('sensitive upstream'),false);
});

test('incomplete pagination and private or mismatched repositories cannot publish a partial snapshot',async t=>{
  for(const mode of ['pagination','private','mismatch','redirect']){
    const fake=provider({issues:Array.from({length:100},(_,index)=>issue(index+1)),privateRepository:mode==='private'});
    const fetchImpl=async(url,options)=>{
      if(mode==='mismatch'&&new URL(url).pathname===`/repos/${repository}`)return Response.json({full_name:'other/town',private:false});
      if(mode==='redirect')return new Response(null,{status:302,headers:{Location:'https://invalid.example'}});
      return fake.fetchImpl(url,options);
    };
    const f=await civicFixture({githubConstruction:{repository,fetchImpl,maxPages:1}});t.after(()=>f.close());
    const board=await f.world.construction.sync();
    assert.equal(board.sourceStatus,'unavailable',mode);assert.equal(board.syncedAt,null,mode);assert.deepEqual(board.issues,[],mode);
    assert.equal(board.error,mode==='pagination'?'github_page_limit':mode==='redirect'?'github_http_302':'github_public_repository_required');
  }
});

test('unconfigured GitHub board stays disabled and HTTP callers cannot change repository',async t=>{
  const f=await civicFixture();t.after(()=>f.close());
  assert.equal((await f.request('/construction')).data.enabled,false);
  assert.equal((await f.request('/construction',null,{repository:'attacker/project'})).status,401);
  const fake=provider();const configured=await civicFixture({githubConstruction:{repository,fetchImpl:fake.fetchImpl}});t.after(()=>configured.close());
  await configured.world.construction.sync();
  assert.equal((await configured.request('/construction?repository=attacker/project')).data.repository,repository);
  configured.world.construction.close();await assert.rejects(configured.world.construction.sync(),/github_sync_closed/);
});
