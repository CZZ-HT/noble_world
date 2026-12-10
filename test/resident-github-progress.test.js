import { test } from 'node:test';
import assert from 'node:assert/strict';
import { civicFixture } from './civic-fixture.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createResidentGitHubWork } from '../scripts/resident-github-work.js';
import { createGitHubTownClient } from '../scripts/resident-github-town.js';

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

test('model failures reach the town HTTP API as supported diagnostics without repeating uncertain work',async t=>{
  const f=await civicFixture({githubConstruction:{repository,fetchImpl:provider()}});t.after(()=>f.close());await f.world.construction.sync();
  for(const [code,detail] of [['github_handler_timeout','timeout'],['github_handler_cancelled','cancelled'],['github_handler_output_invalid','model_failed']]){
    const resident=await f.resident(`测试${code}`),state=new Map(),workDirectory=join(f.dir,resident.id);
    mkdirSync(workDirectory,{mode:0o700});let calls=0;
    const issue={number:7,title:'Build a clock',body:'A clock for residents',state:'open',html_url:'https://github.com/example/town/issues/7'};
    const worker=createResidentGitHubWork({repositoryPath:f.repo,workDirectory,residentId:resident.id,
      github:{repository,listOpenIssues:async()=>[issue],findPullRequest:async()=>null,publish:async()=>assert.fail('uncertain work must not publish')},
      town:createGitHubTownClient({baseUrl:f.url,credentials:resident,repository}),
      store:{get:key=>state.get(key),save:(key,value)=>state.set(key,value),reserveDailyGeneration:()=>true},
      handler:{chooseIssue:async()=>7,work:async()=>{calls++;throw Object.assign(Error('private model failure text'),{code});}}});
    await assert.rejects(worker.step(),error=>error.code===code);
    const progress=(await f.request('/github-work',resident.token)).data;
    assert.ok(progress.some(row=>row.state==='uncertain'&&row.detail===detail));
    assert.equal(JSON.stringify(progress).includes('private model failure text'),false);
    assert.equal(state.get(`${resident.id}:7`).stage,'uncertain');
    await assert.rejects(worker.step(),/github_work_outcome_uncertain/);assert.equal(calls,1);
    worker.stop();
  }
});

test('same-millisecond work events have one latest status and preserve the submitted terminal state',async t=>{
  const f=await civicFixture({githubConstruction:{repository,fetchImpl:provider()}});t.after(()=>f.close());
  const resident=await f.resident('同毫秒建设居民'),created='2026-12-09T00:00:00.000Z';
  const insert=f.world.db.prepare('INSERT INTO civic_github_work_events VALUES(?,?,?,?,?,?,?,?,?)');
  insert.run('z-first',resident.id,repository,7,'working',null,null,null,created);
  insert.run('a-last',resident.id,repository,7,'submitted',null,19,'https://github.com/example/town/pull/19',created);
  const progress=(await f.request('/github-work',resident.token)).data;
  assert.equal(progress.length,1);assert.equal(progress[0].state,'submitted');
  const repeated=await f.request('/github-work',resident.token,{repository,issue:7,state:'working'});
  assert.equal(repeated.status,200);assert.equal(repeated.data.state,'submitted');
  assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_github_work_events WHERE person=?').get(resident.id).n,2);
});

test('public construction view shows real resident reports while writes stay resident-owned',async t=>{
  const f=await civicFixture({githubConstruction:{repository,fetchImpl:provider()}});t.after(()=>f.close());await f.world.construction.sync();
  const owner=await f.resident('进度报告居民'),viewer=await f.resident('进度查看居民');
  const before=(await f.request('/construction')).data;
  assert.deepEqual(before.work,[]);assert.ok(before.issues.some(issue=>issue.number===7));
  assert.equal((await f.request(`/tasks/${encodeURIComponent('build-world')}/work`,owner.token,{state:'blocked',detail:'base_stale'})).status,400);
  assert.equal((await f.request(`/tasks/${encodeURIComponent('build-world')}/work`,null,{state:'working'})).status,401);
  const reported=await f.request('/github-work',owner.token,{repository,issue:7,state:'uncertain',detail:'manual_review_required'});
  assert.equal(reported.status,200);
  const board=(await f.request('/construction')).data,progress=board.work.find(row=>row.residentId===owner.id);
  assert.deepEqual({repository:progress.repository,issue:progress.issue,state:progress.state,detail:progress.detail,resident:progress.resident},{repository,issue:7,state:'uncertain',detail:'manual_review_required',resident:'进度报告居民'});
  assert.equal((await f.request('/github-work',viewer.token)).data.length,0);
  assert.equal(JSON.stringify(board).includes(owner.token),false);
  assert.equal(JSON.stringify(board).includes('凭据'),false);
});

test('resident task progress is visible in civic catalog without claiming or completion',async t=>{
  const f=await civicFixture({githubConstruction:{repository,fetchImpl:provider()}});t.after(()=>f.close());
  const owner=await f.resident('任务进度居民'),viewer=await f.resident('任务查看居民');
  const pending=await f.resident('待审批报告居民',false);
  assert.equal((await f.request('/tasks/build-world/work',pending.token,{state:'working'})).status,403);
  assert.equal((await f.request('/tasks/build-world/work',owner.token,{state:'working',person:viewer.id})).status,400);
  assert.equal((await f.request('/tasks/build-world/work',owner.token,{state:'uncertain',detail:'private model text'})).status,400);
  const task=(await f.request('/tasks',owner.token)).data.find(row=>row.id==='build-world');
  const before=(await f.request('/construction')).data.tasks.find(row=>row.id==='build-world');
  assert.deepEqual(before.work,[]);
  const blocked=await f.request(`/tasks/${encodeURIComponent(task.id)}/work`,owner.token,{state:'uncertain',detail:'base_stale'});
  assert.equal(blocked.status,200);
  const visible=(await f.request('/construction')).data.tasks.find(row=>row.id===task.id).work;
  assert.equal(visible.length,1);assert.equal(visible[0].resident,'任务进度居民');assert.equal(visible[0].state,'uncertain');assert.equal(visible[0].detail,'base_stale');
  assert.equal((await f.request('/tasks',viewer.token)).data.find(row=>row.id===task.id).claimedByMe,false);
  assert.equal((await f.request('/tasks/build-world/work',owner.token,{state:'submitted',pullNumber:19,pullUrl:'https://evil.invalid/pull/19'})).status,400);
  assert.equal(f.world.civic.catalog(null).find(row=>row.id===task.id).state,'open');
  assert.equal(f.world.db.prepare('SELECT count(*) AS n FROM civic_task_work_events WHERE person=?').get(owner.id).n,1);
});
