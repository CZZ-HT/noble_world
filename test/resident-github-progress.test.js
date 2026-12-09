import { test } from 'node:test';
import assert from 'node:assert/strict';
import { civicFixture } from './civic-fixture.js';

const repository='example/town';
function provider(){return async url=>{
  const path=new URL(url).pathname;
  if(path===`/repos/${repository}`)return Response.json({full_name:repository,private:false});
  if(path.endsWith('/issues'))return Response.json([{number:7,title:'Build a clock',body:'Build a public clock for residents.',state:'open',user:{login:'builder'},assignees:[],labels:[],updated_at:'2026-12-09T00:00:00Z'}]);
  if(path.endsWith('/pulls'))return Response.json([]);
  throw Error(`unexpected ${path}`);
};}

test('approved resident progress is private by identity and exposes only sanitized public activity',async t=>{
  const f=await civicFixture({githubConstruction:{repository,fetchImpl:provider()}});t.after(()=>f.close());await f.world.construction.sync();
  const resident=await f.resident('外部建设居民'),other=await f.resident('另一位居民');
  assert.equal((await f.request('/github-work',resident.token)).status,200);
  const started=await f.request('/github-work',resident.token,{repository,issue:7,state:'working'});
  assert.equal(started.status,200);assert.equal(started.data.state,'working');
  const invalid=await f.request('/github-work',resident.token,{repository,issue:7,state:'working',detail:'模型隐私推理正文'});
  assert.equal(invalid.status,400);
  const submitted=await f.request('/github-work',resident.token,{repository,issue:7,state:'submitted',pullNumber:19,pullUrl:'https://github.com/example/town/pull/19'});
  assert.equal(submitted.status,200);
  const duplicate=await f.request('/github-work',resident.token,{repository,issue:7,state:'submitted',pullNumber:19,pullUrl:'https://github.com/example/town/pull/19'});
  assert.equal(duplicate.status,200);
  assert.equal((await f.request('/github-work',other.token)).data.length,0);
  assert.equal((await f.request('/github-work',resident.token,{repository,issue:7,state:'submitted',pullNumber:19,pullUrl:'https://evil.example/pull/19'})).status,400);
  const activity=(await f.request('/activity?limit=20')).data.filter(row=>row.resident==='外部建设居民');
  assert.deepEqual(activity.map(row=>row.kind),['github_pr_reported','github_work_working']);
  assert.equal(JSON.stringify(activity).includes('模型隐私推理正文'),false);
  const noRepository=await f.request('/github-work',resident.token,{repository:'evil/town',issue:8,state:'working'});
  assert.equal(noRepository.status,409);
});

test('pending residents cannot publish work status and missing repositories are not hidden as empty snapshots',async t=>{
  const f=await civicFixture({githubConstruction:{repository,fetchImpl:provider()}});t.after(()=>f.close());const pending=await f.resident('待审批居民',false);
  assert.equal((await f.request('/github-work',pending.token,{repository,issue:7,state:'working'})).status,403);
  const invalidRepository=await f.request('/github-work',pending.token,{repository:'other/town',issue:7,state:'working'});assert.equal(invalidRepository.status,403);
});
