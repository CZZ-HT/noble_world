import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {civicFixture,mayorToken,lucyToken} from './civic-fixture.js';

export async function mayorCase(t){
  const f=await civicFixture({bindReviewer:false});t?.after(()=>f.close());
  const resident=await f.resident('隔离Lucy贡献者');await f.request('/tasks/build-world/accept',resident.token,{});
  const v=f.version('independently reviewed'),id=(await f.request('/contributions',resident.token,v,'first')).data.id;
  const report='隔离独立技术报告：已通过定向审核，不代表镇长批准';
  const material={contribution:id,version:1,commit:v.commit,base:v.base,report,reportHash:createHash('sha256').update(report).digest('hex'),summary:'隔离报告摘要',reviewerIdentity:'independent-test-reviewer',reviewedResidentId:resident.id};
  f.world.civic.technicalReviews=[material];
  const confirm={version:1,commit:v.commit,base:v.base,reportHash:material.reportHash,accept:true};
  return {...f,resident,v,id,material,confirm};
}
test('镇长确认独立报告和合并核验分离，保留自审拒绝并只支付一次',async t=>{
  const f=await mayorCase(t),path=`/mayor/contributions/${f.id}`;
  for(const token of [undefined,f.resident.token,lucyToken]){
    assert.ok([401,403].includes((await f.request(`${path}/material`,token)).status));
    assert.ok([401,403].includes((await f.request(`${path}/confirm`,token,f.confirm)).status));
    assert.ok([401,403].includes((await f.request(`${path}/merge`,token,{mergeCommit:f.v.commit})).status));
  }
  assert.equal((await f.request(`${path}/merge`,mayorToken,{mergeCommit:f.v.commit})).status,409);
  assert.equal((await f.request(`${path}/confirm`,mayorToken,{...f.confirm,commit:f.v.base})).status,409);
  assert.equal((await f.request(`${path}/confirm`,mayorToken,{...f.confirm,reportHash:'a'.repeat(64)})).status,409);
  assert.equal((await f.request(`${path}/confirm`,mayorToken,{...f.confirm,accept:false})).status,400);
  assert.equal((await f.request(`${path}/confirm`,mayorToken,f.confirm)).status,200);
  assert.equal((await f.request(`${path}/confirm`,mayorToken,f.confirm)).status,200);
  assert.equal((await f.request(`/contributions/${f.id}/review`,lucyToken,{version:1,commit:f.v.commit,decision:'approved',note:'self'})).status,409);
  await f.request('/mayor/reviewer-resident',mayorToken,{residentId:f.resident.id});
  assert.equal((await f.request(`/contributions/${f.id}/review`,lucyToken,{version:1,commit:f.v.commit,decision:'approved',note:'self'})).status,403);
  assert.equal((await f.request(`/contributions/${f.id}/merge`,lucyToken,{mergeCommit:f.v.commit})).status,403);
  assert.equal((await f.request(`${path}/merge`,mayorToken,{mergeCommit:f.v.commit})).status,409);
  const mergeCommit=f.merge(f.v.commit);
  await f.request('/mayor/treasury/fund',mayorToken,{amount:10,reference:'isolated',note:'isolated'},'isolated');
  for(let i=0;i<3;i++)assert.equal((await f.request(`${path}/merge`,mayorToken,{mergeCommit})).status,200);
  assert.equal((await f.request('/account',f.resident.token)).data.balance,10);
  assert.equal(f.world.db.prepare("SELECT count(*) n FROM civic_ledger WHERE kind='reward'").get().n,1);
  assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_reviews').get().n,0);
});
test('版本或目标基线改变使旧确认失效，报告哈希及审核主体必须匹配',async t=>{
  const f=await mayorCase(t),path=`/mayor/contributions/${f.id}`;
  f.material.reviewerIdentity=f.resident.id;assert.equal((await f.request(`${path}/material`,mayorToken)).status,409);f.material.reviewerIdentity='independent-test-reviewer';
  f.material.report+='changed';assert.equal((await f.request(`${path}/confirm`,mayorToken,f.confirm)).status,409);f.material.report=f.material.report.slice(0,-7);
  assert.equal((await f.request(`${path}/confirm`,mayorToken,f.confirm)).status,200);
  const v2=f.version('new version');assert.equal((await f.request(`/contributions/${f.id}/versions`,f.resident.token,v2,'v2')).status,200);
  assert.equal((await f.request(`${path}/merge`,mayorToken,{mergeCommit:v2.commit})).status,409);
  assert.equal((await f.request(`${path}/confirm`,mayorToken,f.confirm)).status,409);
  assert.equal((await f.request('/account',f.resident.token)).data.balance,0);
});
test('目标分支先发生其他提交或合并不能追认确认',async t=>{
  const f=await mayorCase(t),path=`/mayor/contributions/${f.id}`;
  f.git('commit','--allow-empty','-m','target advanced');
  assert.equal((await f.request(`${path}/confirm`,mayorToken,f.confirm)).status,409);
  assert.equal((await f.request(`${path}/material`,mayorToken)).data.ready,false);
});
test('确认后目标前移即失效，夹带其他代码的合并不结算',async t=>{
  const f=await mayorCase(t),path=`/mayor/contributions/${f.id}`;
  assert.equal((await f.request(`${path}/confirm`,mayorToken,f.confirm)).status,200);
  f.git('commit','--allow-empty','-m','target advanced after confirmation');
  assert.equal((await f.request('/contributions',mayorToken)).data[0].mayor_confirmed_by,null);
  const mergeCommit=f.merge(f.v.commit);
  assert.equal((await f.request(`${path}/merge`,mayorToken,{mergeCommit})).status,409);
  assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_completions').get().n,0);
});
