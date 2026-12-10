import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createApp} from '../server/app.js';
import {civicFixture} from './civic-fixture.js';
import {prSubmissionMarkup} from '../src/construction-ui.js';

const repository='example/town',payload={issue:7,pullNumber:19};
async function fixture(t){
  const source={head:'a'.repeat(40),state:'open',mergedAt:null,authorId:101,fail:false,missing:false};let gist,gistNumber=0;
  const f=await civicFixture({githubConstruction:{repository,fetchImpl:async url=>{
    if(source.fail)return new Response(null,{status:503});
    const path=new URL(url).pathname;
    if(path===`/repos/${repository}`)return Response.json({full_name:repository,private:false});
    if(path.endsWith('/issues'))return Response.json([7,8].map(number=>({number,title:'Public clock',body:'Build clock',state:'open',assignees:[],labels:[]})));
    if(path.endsWith('/pulls'))return Response.json(source.missing?[]:[{number:19,title:'Clock',state:source.state,merged_at:source.mergedAt,user:{login:'renamed-builder',id:source.authorId},head:{sha:source.head},base:{ref:'main'}}]);
    assert.fail(`Unexpected external endpoint: ${url}`);
  }},githubIdentity:{fetchImpl:async()=>Response.json(gist)}});t.after(()=>f.close());
  async function resident(id=101){
    const person=await f.resident(`Version resident ${id}`),challenge=(await f.request('/github-identity/challenge',person.token,{})).data;
    gist={id:(++gistNumber).toString(16).padStart(32,'0'),public:true,owner:{login:`builder-${id}`,id},files:{'noble-world-identity.txt':{content:challenge.nonce}}};
    assert.equal((await f.request('/github-identity/verify',person.token,{challengeId:challenge.id,login:gist.owner.login,gistId:gist.id})).status,200);
    return person;
  }
  const owner=await resident();await f.world.construction.sync();
  return {...f,source,owner,bind:resident,submit:()=>f.request('/github-pr-submissions',owner.token,payload),board:async()=>(await f.request('/construction')).data.prSubmissions[0]};
}

test('PR state follows fresh snapshots while registered evidence and duplicate responses remain frozen',async t=>{
  const f=await fixture(t),first=await f.submit();assert.equal(first.status,200);
  const initial=await f.board();assert.equal(initial.registered_state,'open');assert.equal(initial.latest_synced_state,'open');
  f.source.state='closed';await f.world.construction.sync();assert.equal((await f.board()).latest_synced_state,'closed');
  f.source.mergedAt='2026-12-10T12:00:00Z';await f.world.construction.sync();
  const merged=await f.board();assert.equal(merged.registered_state,'open');assert.equal(merged.latest_synced_state,'merged');
  assert.deepEqual((await f.submit()).data,first.data);
  assert.equal(merged.versions.length,1);assert.equal(merged.review_status,'not_loaded');assert.equal(merged.deployment_status,'not_verified');assert.equal(merged.reward_status,'not_verified');
  assert.match(prSubmissionMarkup(merged,{esc:String}),/登记时：开放/);assert.match(prSubmissionMarkup(merged,{esc:String}),/最新已同步：已合并/);
  f.world.db.prepare('UPDATE github_construction_snapshots SET synced_at=? WHERE repository=?').run('2000-01-01T00:00:00Z',repository);
  const stale=await f.board();assert.equal(stale.latest_synced_state,null);assert.equal(stale.snapshot_status,'stale');assert.equal((await f.submit()).status,409);
  assert.match(prSubmissionMarkup(stale,{esc:String}),/最新已同步：未知/);
  f.source.fail=true;await f.world.construction.sync();assert.equal((await f.board()).snapshot_status,'unavailable');assert.equal((await f.board()).latest_synced_state,null);
  f.source.fail=false;f.source.missing=true;await f.world.construction.sync();assert.equal((await f.board()).latest_synced_state,null);assert.equal((await f.submit()).status,409);
  assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_ledger').get().n,0);
});

test('new heads append exactly one independent version across concurrent instances, and preserve ownership',async t=>{
  const f=await fixture(t),first=(await f.submit()).data;
  f.source.head='b'.repeat(40);await f.world.construction.sync();
  const second=createApp(f.config);t.after(()=>second.world.close());
  const repeated=await Promise.all([f.submit(),f.submit(),Promise.resolve({status:200,data:second.world.civic.submitGitHubPR(second.world.auth(f.owner.token),payload)})]);
  assert.ok(repeated.every(result=>result.status===200&&result.data.version===2));assert.deepEqual(repeated[0].data,repeated[2].data);
  const board=await f.board();assert.equal(board.version,2);assert.deepEqual(board.versions.map(v=>v.head_sha),[first.headSha,f.source.head]);
  assert.equal(board.versions[0].source_synced_at,first.sourceSyncedAt);assert.equal(board.versions[1].source_synced_at,f.world.construction.snapshot().syncedAt);
  assert.equal(board.review_status,'not_loaded');assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_reviews').get().n,0);
  assert.throws(()=>f.world.db.prepare('UPDATE civic_github_pr_submission_versions SET registered_state=\'merged\'').run(),/append-only/);
  assert.equal((await f.request('/github-pr-submissions',f.owner.token,{issue:8,pullNumber:19})).status,409);
  const other=await f.bind(202);f.source.authorId=202;f.source.head='c'.repeat(40);await f.world.construction.sync();
  assert.equal((await f.request('/github-pr-submissions',other.token,payload)).status,409);assert.equal((await f.submit()).status,403);
  assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_github_pr_submission_versions').get().n,2);
  f.source.authorId=101;f.source.head=first.headSha;await f.world.construction.sync();assert.deepEqual((await f.submit()).data,first);
  assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_ledger').get().n,0);
});

test('legacy PR records migrate once with unknown source time and preserve unrelated uncertain progress',async t=>{
  const f=await fixture(t),first=(await f.submit()).data;
  f.world.civic.updateGitHubWork(f.world.auth(f.owner.token),{repository,issue:7,state:'uncertain',detail:'manual_review_required'});
  const progress=f.world.civic.githubWork(f.world.auth(f.owner.token));
  f.world.db.exec('DROP TABLE civic_github_pr_submission_versions');
  const old=f.world.db.prepare('SELECT * FROM civic_github_pr_submissions').get();
  for(let i=0;i<2;i++){
    const reopened=createApp(f.config);
    try{
      assert.deepEqual(reopened.world.db.prepare('SELECT * FROM civic_github_pr_submissions').get(),old);
      const versions=reopened.world.db.prepare('SELECT * FROM civic_github_pr_submission_versions').all();assert.equal(versions.length,1);assert.equal(versions[0].head_sha,first.headSha);assert.equal(versions[0].source_synced_at,null);assert.equal(versions[0].reported_at,first.reportedAt);
      assert.deepEqual(reopened.world.civic.githubWork(reopened.world.auth(f.owner.token)),progress);
    }finally{reopened.world.close();}
  }
  f.world.db.exec('DROP TABLE github_construction_snapshots');
  const disabled=createApp({...f.config,githubConstruction:null});
  try{
    assert.deepEqual(disabled.world.db.prepare('SELECT * FROM civic_github_pr_submissions').get(),old);
    assert.equal(disabled.world.db.prepare('SELECT count(*) n FROM civic_github_pr_submission_versions').get().n,1);
    assert.deepEqual(disabled.world.civic.githubPRSubmissions(),[]);
  }finally{disabled.world.close();}
});

test('empty and GitHub-disabled databases start without depending on the construction snapshot table',async t=>{
  const f=await civicFixture({bindReviewer:false});t.after(()=>f.close());
  assert.deepEqual((await f.request('/construction')).data.prSubmissions,[]);
  assert.equal(f.world.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='github_construction_snapshots'").get().n,0);
  const reopened=createApp(f.config);try{assert.deepEqual(reopened.world.civic.githubPRSubmissions(),[]);}finally{reopened.world.close();}
});
