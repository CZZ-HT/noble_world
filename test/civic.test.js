import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createApp} from '../server/app.js';
import {spawn} from 'node:child_process';
import {writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {civicFixture,mayorToken,lucyToken} from './civic-fixture.js';
import {createResidentWork} from '../scripts/resident-work.js';
import {workStore} from '../scripts/resident-work-store.js';

test('建设任务可由居民提出、公开领取、绑定贡献并在真实合并后完成',async t=>{
  const f=await civicFixture();t.after(()=>f.close());const a=await f.resident('建设居民'),b=await f.resident('另一建设居民');
  const proposal={name:'改善居民接入',objective:'让小镇居民能够稳定接入消息并自主处理居民任务。',acceptance:'覆盖接入成功、重复领取拒绝及独立运行回归测试。'};
  const created=await f.request('/tasks',a.token,proposal);assert.equal(created.status,200);assert.equal(created.data.state,'open');
  const publicWorld=(await f.request('/world')).data;assert.equal(publicWorld.tasks.find(task=>task.id===created.data.id).claimant,undefined);
  const catalog=(await f.request('/tasks',b.token)).data;assert.ok(catalog.some(task=>task.id===created.data.id&&task.available));
  const claims=await Promise.all([f.request(`/tasks/${created.data.id}/accept`,a.token,{}),f.request(`/tasks/${created.data.id}/accept`,b.token,{})]);
  assert.equal(claims.filter(result=>result.status===200).length,1);assert.equal(claims.filter(result=>result.status===409).length,1);
  const owner=claims[0].status===200?a:b,other=owner===a?b:a,v=f.version('task contribution');
  assert.equal((await f.request(`/tasks/${created.data.id}/accept`,owner.token,{})).status,200);
  assert.equal((await f.request('/contributions',other.token,{...v,taskId:created.data.id},'wrong-owner')).status,409);
  const contribution=await f.request('/contributions',owner.token,{...v,taskId:created.data.id},'right-owner');assert.equal(contribution.status,200);
  const otherVersion=f.version('duplicate open contribution');
  assert.equal((await f.request('/contributions',owner.token,{...otherVersion,taskId:created.data.id},'duplicate-open')).status,409);
  assert.equal((await f.request(`/tasks/${created.data.id}/release`,owner.token,{})).status,409);
  const id=contribution.data.id;
  assert.equal((await f.request(`/contributions/${id}/review`,lucyToken,{version:1,commit:v.commit,decision:'approved',note:'任务目标及验收条件符合'})).status,200);
  assert.equal((await f.request(`/contributions/${id}/merge`,lucyToken,{mergeCommit:f.merge(v.commit)})).status,200);
  const completed=(await f.request('/tasks',owner.token)).data.find(task=>task.id===created.data.id);
  assert.equal(completed.state,'completed');assert.equal(completed.available,false);
  const activity=(await f.request('/activity?limit=100')).data;
  assert.deepEqual(activity.map(row=>row.kind).reverse(),['task_proposed','task_claimed','contribution_submitted','contribution_completed']);
  assert.equal(JSON.stringify(activity).includes(v.commit),false);
});

test('居民自治工作循环会发现、领取和提交任务，不执行审核或合并',async t=>{
  const f=await civicFixture();t.after(()=>f.close());const a=await f.resident('自治循环居民');
  const proposal={name:'维护公共空间',objective:'补齐公共空间的可用性检查，便于居民正常访问。',acceptance:'提交独立代码版本并通过隔离服务接口测试。'};
  const events=[],value=f.version('resident work');
  const store=workStore(join(f.dir,'work.sqlite'),`${f.url}:${a.id}`);t.after(()=>store.close());
  const work=createResidentWork({baseUrl:f.url,token:a.token,store,intervalMs:1000,onState:event=>events.push(event.state),handler:{proposeTask:async()=>proposal,chooseTask:async tasks=>tasks[0].id,work:async()=>({title:'维护公共空间检查',commit:value.commit,base:value.base})}});
  await work.step();
  const tasks=(await f.request('/tasks',a.token)).data,task=tasks.find(item=>item.name===proposal.name);
  assert.equal(task.state,'claimed');assert.equal(task.claimedByMe,true);
  const contributions=(await f.request('/contributions',a.token)).data;assert.equal(contributions.length,1);assert.equal(contributions[0].task,task.id);
  assert.deepEqual(events,['working','submitted']);
  assert.equal((await f.request(`/contributions/${contributions[0].id}/review`,a.token,{version:1,commit:value.commit,decision:'approved',note:'不能自审'})).status,403);
  work.stop();
});

test('市政权限：未批准、越权、伪造审核者、居民自审和任意 Git 参数被拒绝',async t=>{
  const f=await civicFixture();t.after(()=>f.close());const pending=await f.resident('未批准',false),a=await f.resident(),b=await f.resident('无关居民');
  assert.equal((await f.request('/tasks')).status,401);
  assert.equal((await f.request('/tasks/build-world/accept',pending.token,{})).status,403);
  assert.equal((await f.request('/contributions',a.token,f.version('first'),'first')).status,409);
  await f.request('/tasks/build-world/accept',a.token,{});
  const v=f.version('second'),c=await f.request('/contributions',a.token,v,'second');assert.equal(c.status,200);
  const review={version:1,commit:v.commit,decision:'approved',note:'隔离审核'};
  for(const token of [a.token,b.token,mayorToken])assert.equal((await f.request(`/contributions/${c.data.id}/review`,token,{...review,reviewer:'lucy',role:'reviewer'})).status,403);
  assert.equal((await f.request(`/contributions/${c.data.id}/versions`,b.token,{...v,title:'冒名'},'other')).status,409);
  assert.equal((await f.request('/mayor/treasury/fund',a.token,{amount:10,reference:'bad',note:'test'},'fund')).status,403);
  assert.equal((await f.request('/contributions',a.token,{...v,commit:'--help; touch /tmp/unsafe'},'inject')).status,400);
  assert.equal((await f.request(`/contributions/${c.data.id}/diff`,b.token)).status,403);
  assert.deepEqual((await f.request('/contributions',b.token)).data,[]);
  assert.equal((await f.request('/body/claim',lucyToken,{clientId:'lucy'})).status,403);
  assert.equal((await f.request('/mayor/treasury/fund',lucyToken,{amount:10,reference:'bad',note:'test'},'fund')).status,403);
  const fabricated={id:'lucy',role:'reviewer',status:'approved'};
  f.world.db.prepare('UPDATE civic_contributions SET person=? WHERE id=?').run('lucy',c.data.id);
  assert.throws(()=>f.world.civic.review(fabricated,c.data.id,review),/本人/);
});

test('代码版本更新使旧审核失效；未合并和关闭不完成也不支付',async t=>{
  const f=await civicFixture();t.after(()=>f.close());const a=await f.resident();await f.request('/tasks/build-world/accept',a.token,{});
  const v1=f.version('one'),c=(await f.request('/contributions',a.token,v1,'create')).data;
  assert.equal((await f.request(`/contributions/${c.id}/review`,lucyToken,{version:1,commit:v1.commit,decision:'approved',note:'隔离审核'})).status,200);
  assert.equal((await f.request(`/contributions/${c.id}/merge`,lucyToken,{mergeCommit:v1.commit,merged:true})).status,409);
  const v2=f.version('two');assert.equal((await f.request(`/contributions/${c.id}/versions`,a.token,v2,'update')).status,200);
  const list=(await f.request('/contributions',a.token)).data;assert.equal(list[0].decision,null);assert.equal(list[0].current_version,2);
  assert.equal((await f.request(`/contributions/${c.id}/review`,lucyToken,{version:1,commit:v1.commit,decision:'approved',note:'旧版本'})).status,409);
  const merge=f.merge(v2.commit);
  assert.equal((await f.request(`/contributions/${c.id}/merge`,lucyToken,{mergeCommit:merge})).status,409);
  assert.equal((await f.request(`/contributions/${c.id}/close`,a.token,{})).status,200);
  assert.equal((await f.request(`/contributions/${c.id}/merge`,lucyToken,{mergeCommit:merge})).status,409);
  assert.equal((await f.request('/account',a.token)).data.balance,0);
  assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_completions').get().n,0);
});

test('真实合并、并发重试、资金不足清偿与重启持久化',async t=>{
  const f=await civicFixture();t.after(()=>f.close());const a=await f.resident();await f.request('/tasks/build-world/accept',a.token,{});
  const v=f.version('merged'),created=await Promise.all(Array.from({length:5},()=>f.request('/contributions',a.token,v,'same')));
  assert.ok(created.every(c=>c.status===200&&c.data.id===created[0].data.id));const id=created[0].data.id;
  assert.equal((await f.request('/contributions',a.token,{...v,title:'renamed'},'another')).status,409);
  assert.equal((await f.request(`/contributions/${id}/review`,lucyToken,{version:1,commit:v.commit,decision:'approved',note:'仅隔离测试审核'})).status,200);
  const mergeCommit=f.merge(v.commit);
  const completed=await Promise.all(Array.from({length:6},()=>f.request(`/contributions/${id}/merge`,lucyToken,{mergeCommit,merged:true,repoPath:'/tmp/ignored'})));
  assert.ok(completed.every(r=>r.status===200&&r.data.payment==='pending'));
  assert.equal((await f.request('/account',a.token)).data.balance,0);
  const funds=await Promise.all(Array.from({length:6},()=>f.request('/mayor/treasury/fund',mayorToken,{amount:10,reference:'owner-001',note:'隔离注资'},'fund-001')));
  assert.ok(funds.every(r=>r.status===200));
  assert.equal((await f.request('/mayor/treasury/fund',mayorToken,{amount:10,reference:'owner-001',note:'隔离注资'},'different-key')).status,409);
  assert.equal((await f.request('/account',a.token)).data.balance,10);
  assert.equal((await f.request('/mayor/treasury',mayorToken)).data.balance,0);
  assert.equal((await f.request(`/contributions/${id}/merge`,lucyToken,{mergeCommit})).data.payment,'paid');
  assert.equal((await f.request('/contributions',a.token,v,'same')).data.id,id);
  assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_ledger').get().n,2);
  assert.throws(()=>f.world.db.prepare('UPDATE civic_ledger SET amount=20').run(),/append-only/);
  assert.throws(()=>f.world.db.prepare('DELETE FROM civic_ledger').run(),/append-only/);
  const reopened=createApp(f.config);t.after(()=>reopened.world.close());
  assert.equal(reopened.world.civic.account(reopened.world.auth(a.token)).balance,10);
  assert.equal(reopened.world.civic.overview(reopened.world.auth(a.token)).accepted,true);
  assert.equal(reopened.world.civic.history(reopened.world.auth(a.token),id)[0].decision,'approved');
  assert.equal(reopened.world.civic.status(id).payment,'paid');
  assert.equal(reopened.world.civic.treasuryBalance(),0);
  const cli=spawn(process.execPath,['scripts/civic-client.js','account'],{env:{...process.env,TOWN_URL:f.url,TOWN_TOKEN:a.token},stdio:['ignore','pipe','pipe']});
  const result=await new Promise((resolve,reject)=>{let output='';cli.stdout.on('data',d=>output+=d);cli.on('error',reject);cli.on('close',code=>code===0?resolve(JSON.parse(output)):reject(new Error('接入示例失败')));});
  assert.equal(result.balance,10);
});

test('独立新贡献各结算一次，两个服务实例竞争不得超支，旧代码和错误仓库身份拒绝',async t=>{
  const f=await civicFixture();t.after(()=>f.close());const a=await f.resident();await f.request('/tasks/build-world/accept',a.token,{});
  const ids=[];
  for(const content of ['A','B']){
    const v=f.version(content),c=(await f.request('/contributions',a.token,v,content)).data;ids.push(c.id);
    assert.equal((await f.request(`/contributions/${c.id}/review`,lucyToken,{version:1,commit:v.commit,decision:'approved',note:'隔离审核'})).status,200);
    assert.equal((await f.request(`/contributions/${c.id}/merge`,lucyToken,{mergeCommit:f.merge(v.commit)})).status,200);
  }
  const second=createApp(f.config);t.after(()=>second.world.close());
  const server=second.app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));t.after(()=>new Promise(r=>server.close(r)));
  const endpoint=`http://127.0.0.1:${server.address().port}/api/mayor/treasury/fund`;
  await Promise.all([f.request('/mayor/treasury/fund',mayorToken,{amount:10,reference:'one',note:'test'},'one'),fetch(endpoint,{method:'POST',headers:{Authorization:`Bearer ${mayorToken}`,'Content-Type':'application/json','Idempotency-Key':'one'},body:JSON.stringify({amount:10,reference:'one',note:'test'})})]);
  assert.equal((await f.request('/account',a.token)).data.balance,10);
  assert.equal((await f.request('/mayor/treasury',mayorToken)).data.pending,1);
  for(let i=0;i<5;i++)await f.request('/mayor/treasury/settle',mayorToken,{});
  assert.equal((await f.request('/account',a.token)).data.balance,10);
  await f.request('/mayor/treasury/fund',mayorToken,{amount:10,reference:'two',note:'test'},'two');
  assert.equal((await f.request('/account',a.token)).data.balance,20);
  assert.equal((await f.request('/mayor/treasury',mayorToken)).data.balance,0);
  assert.throws(()=>createApp({...f.config,repoPath:process.cwd(),targetBranch:'main'}),/配置仓库/);
  const prior=(await f.request(`/contributions/${ids[0]}/versions`,a.token)).data[0];
  assert.equal((await f.request('/contributions',a.token,{title:'old',commit:prior.commit_sha,base:prior.base_sha},'old')).status,409);
});

test('审核前已合并、伪合并、代码树被改写和补丁改名不能领奖',async t=>{
  const f=await civicFixture();t.after(()=>f.close());const a=await f.resident();await f.request('/tasks/build-world/accept',a.token,{});
  const v=f.version('content'),id=(await f.request('/contributions',a.token,v,'new')).data.id;
  f.git('checkout','-b','rename',v.commit);f.git('commit','--amend','-m','rename only');const renamed=f.git('rev-parse','HEAD');f.git('checkout','main');
  assert.equal((await f.request('/contributions',a.token,{...v,commit:renamed,title:'renamed'},'renamed')).status,409);
  await f.request(`/contributions/${id}/review`,lucyToken,{version:1,commit:v.commit,decision:'approved',note:'隔离审核'});
  assert.equal((await f.request(`/contributions/${id}/merge`,lucyToken,{mergeCommit:v.base,merged:true})).status,409);
  f.git('merge','--no-ff','--no-commit',v.commit);f.git('checkout','HEAD','--','world.txt');f.git('commit','-m','discard contribution');
  assert.equal((await f.request(`/contributions/${id}/merge`,lucyToken,{mergeCommit:f.git('rev-parse','HEAD')})).status,409);
  assert.equal((await f.request('/account',a.token)).data.balance,0);
});

test('审核不能追认已有合并',async t=>{
  const f=await civicFixture();t.after(()=>f.close());const a=await f.resident();await f.request('/tasks/build-world/accept',a.token,{});
  const v=f.version('early'),id=(await f.request('/contributions',a.token,v,'early')).data.id,mergeCommit=f.merge(v.commit);
  assert.equal((await f.request(`/contributions/${id}/review`,lucyToken,{version:1,commit:v.commit,decision:'approved',note:'过晚审核'})).status,409);
  assert.equal((await f.request(`/contributions/${id}/merge`,lucyToken,{mergeCommit})).status,409);
  assert.equal((await f.request('/account',a.token)).data.balance,0);
});

test('真实独立进程并发清偿只支付一次；稳定补丁去重跨基线生效',async t=>{
  const f=await civicFixture();t.after(()=>f.close());const a=await f.resident();await f.request('/tasks/build-world/accept',a.token,{});
  const v=f.version('first'),id=(await f.request('/contributions',a.token,v,'first')).data.id;
  await f.request(`/contributions/${id}/review`,lucyToken,{version:1,commit:v.commit,decision:'approved',note:'隔离审核'});
  await f.request(`/contributions/${id}/merge`,lucyToken,{mergeCommit:f.merge(v.commit)});
  const childScript=`import {createApp} from './server/app.js'; const i=createApp(JSON.parse(process.env.CIVIC_TEST_CONFIG)); const p=i.world.person('mayor'); setTimeout(()=>{i.world.civic.fund(p,{amount:10,reference:'cross-process',note:'isolated'},'cross-process');i.world.close();},100);`;
  const children=Array.from({length:4},()=>spawn(process.execPath,['--input-type=module','-e',childScript],{cwd:process.cwd(),env:{...process.env,CIVIC_TEST_CONFIG:JSON.stringify(f.config)},stdio:['ignore','pipe','pipe']}));
  await Promise.all(children.map(child=>new Promise((resolve,reject)=>{let error='';child.stderr.on('data',d=>error+=d);child.on('error',reject);child.on('close',code=>code===0?resolve():reject(new Error(error)));})));
  assert.equal((await f.request('/account',a.token)).data.balance,10);
  assert.equal((await f.request('/mayor/treasury',mayorToken)).data.balance,0);
  assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_ledger').get().n,2);
  f.git('checkout','main');writeFileSync(join(f.repo,'other.txt'),'new unrelated base\n');f.git('add','.');f.git('commit','-m','unrelated base');
  const base=f.git('rev-parse','HEAD');f.git('checkout','-b','same-patch-new-base');
  writeFileSync(join(f.repo,'world.txt'),'initial\n');f.git('add','.');f.git('commit','-m','revert for test');
  f.git('checkout','main');f.git('merge','--no-ff','same-patch-new-base','-m','return initial');
  const same=f.version('first');assert.notEqual(same.base,v.base);
  assert.equal((await f.request('/contributions',a.token,same,'same-patch')).status,409);
});

test('Lucy 居民与审核凭据绑定同一主体后，不能换凭据自审或核验',async t=>{
  const f=await civicFixture({bindReviewer:false});t.after(()=>f.close());const a=await f.resident('隔离 Lucy 居民'),b=await f.resident('另一居民');
  await f.request('/tasks/build-world/accept',a.token,{});const v=f.version('lucy work'),id=(await f.request('/contributions',a.token,v,'lucy')).data.id;
  assert.equal((await f.request(`/contributions/${id}/review`,lucyToken,{version:1,commit:v.commit,decision:'approved',note:'未绑定审核'})).status,409);
  assert.equal((await f.request('/mayor/reviewer-resident',a.token,{residentId:a.id})).status,403);
  assert.equal((await f.request('/mayor/reviewer-resident',mayorToken,{residentId:a.id})).status,200);
  assert.equal((await f.request('/mayor/reviewer-resident',mayorToken,{residentId:b.id})).status,409);
  assert.equal((await f.request(`/contributions/${id}/review`,lucyToken,{version:1,commit:v.commit,decision:'approved',note:'不同凭据仍是本人'})).status,403);
  assert.equal((await f.request(`/contributions/${id}/merge`,lucyToken,{mergeCommit:v.commit})).status,403);
  const reopened=createApp(f.config);t.after(()=>reopened.world.close());
  assert.throws(()=>reopened.world.civic.review(reopened.world.auth(lucyToken),id,{version:1,commit:v.commit,decision:'approved',note:'重启仍是本人'}),/同一主体/);
});
