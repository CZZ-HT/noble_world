import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { createResidentGitHubWork,createGitHubRestClient } from '../scripts/resident-github-work.js';
import { workStore } from '../scripts/resident-work-store.js';

for(const scenario of ['closed_issue','advanced_upstream']){
  test(`durable PR receipt recovers after ${scenario} without model, GitHub or discovery access`,async t=>{
    const dir=mkdtempSync(join(tmpdir(),'town-receipt-recovery-')),path=join(dir,'work.sqlite');
    t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const identity='example/town:resident-42',key='resident-42:42';
    let store=workStore(path,identity);
    store.save(key,{stage:'submitted',townReported:false,issue:{number:42,title:'Public clock'},pullRequest:{number:31,url:'https://github.com/example/town/pull/31'}});
    store.close();store=workStore(path,identity);t.after(()=>store.close());
    const unexpected=async()=>assert.fail(`receipt recovery must not depend on ${scenario}`);
    const github={repository:'example/town',verifyAccess:unexpected,listOpenIssues:unexpected,getBaseCommit:unexpected,findPullRequest:unexpected,publish:unexpected};
    let failReceipt=true;const receipts=[];
    const town={openIssues:unexpected,reportWork:async event=>{receipts.push(event);if(failReceipt)throw Error('town unavailable');}};
    const runtime=createResidentGitHubWork({repositoryPath:process.cwd(),workDirectory:join(dir,'trees'),residentId:'resident-42',github,town,store,handler:{chooseIssue:unexpected,work:unexpected}});
    t.after(()=>runtime.stop());
    await assert.rejects(runtime.step(),/town unavailable/);
    assert.equal(store.get(key).townReported,false);
    failReceipt=false;
    assert.equal((await runtime.step()).state,'submitted');
    assert.equal(store.get(key).townReported,true);assert.equal(store.generationCount(),0);
    assert.deepEqual(receipts,[{repository:'example/town',issue:42,state:'submitted',pullNumber:31,pullUrl:'https://github.com/example/town/pull/31'},{repository:'example/town',issue:42,state:'submitted',pullNumber:31,pullUrl:'https://github.com/example/town/pull/31'}]);
  });
}

test('offline recovery client can record an outstanding town receipt without a GitHub token',async()=>{
  const client=createGitHubRestClient({repository:'example/town',headRepository:'resident/town'});
  await assert.rejects(client.verifyAccess('resident'),/github_credentials_required/);
});

test('a persisted in-flight selection stops new model decisions after restart',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'town-selection-crash-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'work.sqlite'),identity='example/town:resident-42';
  let store=workStore(path,identity);
  store.save('resident-42:selection',{stage:'selecting',issueNumbers:[42]});store.close();
  store=workStore(path,identity);t.after(()=>store.close());
  const unexpected=async()=>assert.fail('an interrupted choice must not invoke a model or publish');
  const issue={number:42,title:'Clock',state:'open',html_url:'https://github.com/example/town/issues/42'};
  const runtime=createResidentGitHubWork({repositoryPath:process.cwd(),workDirectory:join(dir,'trees'),residentId:'resident-42',store,
    github:{repository:'example/town',listOpenIssues:async()=>[issue],findPullRequest:unexpected,publish:unexpected},handler:{chooseIssue:unexpected,work:unexpected}});
  t.after(()=>runtime.stop());
  await assert.rejects(runtime.step(),/github_selection_outcome_uncertain/);
  assert.equal(store.generationCount(),0);
});

test('an old split selection commit is finalized from its saved result after restart',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'town-selection-outcome-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'work.sqlite'),identity='example/town:resident-42';
  let store=workStore(path,identity);
  store.save('resident-42:selection',{stage:'selecting',issueNumbers:[42]});
  store.save('resident-42:42',{stage:'submitted',townReported:true,issue:{number:42}});store.close();
  store=workStore(path,identity);t.after(()=>store.close());let choices=0;
  const issue={number:43,title:'Another public need',state:'open',html_url:'https://github.com/example/town/issues/43'};
  const worker=createResidentGitHubWork({repositoryPath:process.cwd(),workDirectory:join(dir,'trees'),residentId:'resident-42',store,
    github:{repository:'example/town',listOpenIssues:async()=>[issue],findPullRequest:async()=>null,publish:async()=>assert.fail('must not publish')},
    handler:{chooseIssue:async()=>{choices++;return null;},work:async()=>assert.fail('declined work must not execute')}});
  t.after(()=>worker.stop());
  assert.equal((await worker.step()).state,'declined');assert.equal(choices,1);
  assert.equal(store.get('resident-42:selection').stage,'selection_done');
});

test('a partially persisted legacy decline is completed without another model call',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'town-selection-partial-decline-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=workStore(join(dir,'work.sqlite'),'example/town:resident-42');t.after(()=>store.close());
  store.save('resident-42:selection',{stage:'selecting',issueNumbers:[42,43]});
  store.save('resident-42:42',{stage:'declined',issue:{number:42,title:'Old issue'}});
  const issues=[42,43].map(number=>({number,title:`Issue ${number}`,state:'open',html_url:`https://github.com/example/town/issues/${number}`}));let choices=0;
  const worker=createResidentGitHubWork({repositoryPath:process.cwd(),workDirectory:join(dir,'trees'),residentId:'resident-42',store,
    github:{repository:'example/town',listOpenIssues:async()=>issues,findPullRequest:async()=>null,publish:async()=>assert.fail('declines must not publish')},
    handler:{chooseIssue:async()=>{choices++;return null;},work:async()=>assert.fail('declines must not execute')}});
  t.after(()=>worker.stop());
  assert.equal((await worker.step()).state,'no_issues');assert.equal(choices,0);
  assert.equal(store.get('resident-42:42').stage,'declined');assert.equal(store.get('resident-42:43').stage,'declined');
  assert.equal(store.get('resident-42:selection').stage,'selection_done');
});

test('selection outcomes and completion marker commit atomically',t=>{
  const dir=mkdtempSync(join(tmpdir(),'town-selection-atomic-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const store=workStore(join(dir,'work.sqlite'),'synthetic-identity');t.after(()=>store.close());
  store.save('selection',{stage:'selecting'});
  const invalid={};invalid.circular=invalid;
  assert.throws(()=>store.saveMany([['issue-42',{stage:'selected'}],['selection',invalid]]),/circular/i);
  assert.equal(store.get('issue-42'),null);assert.equal(store.get('selection').stage,'selecting');
  store.saveMany([['issue-42',{stage:'selected'}],['selection',{stage:'selection_done'}]]);
  assert.equal(store.get('issue-42').stage,'selected');assert.equal(store.get('selection').stage,'selection_done');
});

function candidateFixture({state='open',merged=false,author='fork',tree='candidate-tree',parent='base-sha',head='candidate-sha',losePost=false,baseBranch='main',truncated=false,extraFile=false,emptyDirectory=false,mode='100644',existing=true}={}){
  const branch='resident/opaque/issue-42',calls=[];
  const pull={number:17,html_url:'https://github.com/upstream/town/pull/17',state,merged_at:merged?'2026-12-09T00:00:00Z':null,user:{login:author},head:{ref:branch,sha:head,repo:{full_name:'fork/town'}},base:{ref:baseBranch,repo:{full_name:'upstream/town',default_branch:'main'}}};
  let posted=false;
  const fetchImpl=async(url,options)=>{
    const parsed=new URL(url),method=options.method||'GET';calls.push({path:parsed.pathname,method});
    if(parsed.pathname==='/repos/upstream/town/pulls'&&method==='GET'){
      assert.equal(parsed.searchParams.get('base'),baseBranch);
      return Response.json(!existing||losePost&&!posted?[]:[pull]);
    }
    if(parsed.pathname==='/repos/fork/town/git/commits/base-sha')return Response.json({sha:'base-sha',tree:{sha:'base-tree'}});
    if(parsed.pathname===`/repos/fork/town/git/commits/${head}`)return Response.json({sha:head,tree:{sha:tree},parents:[{sha:parent}]});
    if(parsed.pathname.startsWith('/repos/fork/town/git/trees/')){
      assert.equal(parsed.searchParams.get('recursive'),'1');
      const treeSha=parsed.pathname.split('/').at(-1),bytes=Buffer.from('export const clock = true;\n');
      const unchanged={path:'README.md',mode:'100644',type:'blob',sha:'unchanged-readme'};
      const changed={path:'src/clock.js',mode,type:'blob',sha:createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')};
      const entries=treeSha==='base-tree'?[unchanged]:[unchanged,{path:'src',mode:'040000',type:'tree',sha:'src-tree'},treeSha==='candidate-tree'?changed:{...changed,sha:'wrong-blob'}];
      if(extraFile&&treeSha!=='base-tree')entries.push({path:'src/unrelated.js',mode:'100644',type:'blob',sha:'unrelated-blob'});
      if(emptyDirectory&&treeSha!=='base-tree')entries.push({path:'unprepared',mode:'040000',type:'tree',sha:'empty-tree'});
      return Response.json({sha:treeSha,truncated,tree:entries});
    }
    if(parsed.pathname==='/repos/fork/town/git/blobs')return Response.json({sha:'new-blob'});
    if(parsed.pathname==='/repos/fork/town/git/trees')return Response.json({sha:'candidate-tree'});
    if(parsed.pathname===`/repos/fork/town/git/ref/heads/${branch}`)return Response.json({object:{sha:'candidate-sha'}});
    if(parsed.pathname==='/repos/fork/town/git/commits/candidate-sha')return Response.json({sha:'candidate-sha',tree:{sha:'candidate-tree'},parents:[{sha:'base-sha'}]});
    if(parsed.pathname==='/repos/upstream/town/pulls'&&method==='POST'){posted=true;throw Error('response lost');}
    assert.fail(`unexpected ${method} ${parsed.pathname}`);
  };
  const github=createGitHubRestClient({repository:'upstream/town',headRepository:'fork/town',token:'synthetic-not-real-token-12345',fetchImpl});
  const change={branch,baseBranch,baseCommit:'base-sha',changes:[{path:'src/clock.js',content:Buffer.from('export const clock = true;\n').toString('base64')}],title:'Add public clock',summary:'Add a public clock for residents.',issueUrl:'https://github.com/upstream/town/issues/42',issueNumber:42};
  return {calls,github,change,publish:()=>github.publish(change)};
}

test('closed unmerged PR is rejected before any GitHub writes',async()=>{
  const f=candidateFixture({state:'closed'});
  await assert.rejects(f.publish(),/github_pull_closed/);
  assert.equal(f.calls.filter(call=>call.method!=='GET').length,0);
});

for(const mismatch of [{tree:'other-tree'},{parent:'other-parent'},{author:'other-account'}]){
  test(`existing PR cannot substitute a candidate with mismatched ${Object.keys(mismatch)[0]}`,async()=>{
    const f=candidateFixture(mismatch);
    await assert.rejects(f.publish(),/github_pull_(candidate|identity)_mismatch/);
    assert.equal(f.calls.some(call=>call.path==='/repos/upstream/town/pulls'&&call.method==='POST'),false);
  });
}

test('exact matching PR is reused for the configured non-default target branch',async()=>{
  const f=candidateFixture({baseBranch:'develop'}),pull=await f.publish();
  assert.equal(pull.number,17);assert.equal(pull.commit,'candidate-sha');assert.equal(pull.base,'develop');
  assert.ok(f.calls.every(call=>call.method==='GET'));
});

for(const options of [{truncated:true},{extraFile:true},{emptyDirectory:true},{mode:'100755'}]){
  test(`read-only reconciliation rejects ${Object.keys(options)[0]}`,async()=>{
    const f=candidateFixture(options);
    await assert.rejects(f.github.reconcilePullRequest(f.change),/github_(candidate_tree_unavailable|pull_candidate_mismatch)/);
    assert.ok(f.calls.every(call=>call.method==='GET'));
  });
}

test('read-only reconciliation does not publish when the previous PR is absent',async()=>{
  const f=candidateFixture({existing:false});
  assert.equal(await f.github.reconcilePullRequest(f.change),null);
  assert.deepEqual(f.calls,[{path:'/repos/upstream/town/pulls',method:'GET'}]);
});

test('a lost issue scope comment is reconciled by author and marker without a duplicate POST',async()=>{
  const marker='a'.repeat(64),comments=[],methods=[];
  const github=createGitHubRestClient({repository:'upstream/town',headRepository:'fork/town',token:'synthetic-not-real-token-12345',fetchImpl:async(_url,options)=>{
    methods.push(options.method);
    if(options.method==='GET')return Response.json(comments);
    const {body}=JSON.parse(options.body);
    comments.push({id:15,html_url:'https://github.com/upstream/town/issues/42#issuecomment-15',user:{login:'fork'},body});
    throw Error('comment response lost');
  }});
  await assert.rejects(github.announceWork({issueNumber:42,marker,allowCreate:true}),/comment response lost/);
  assert.equal((await github.announceWork({issueNumber:42,marker,allowCreate:false})).id,15);
  assert.deepEqual(methods,['GET','POST','GET']);
});

test('an uncertain issue scope comment is never posted automatically on restart',async()=>{
  const methods=[],github=createGitHubRestClient({repository:'upstream/town',headRepository:'fork/town',token:'synthetic-not-real-token-12345',fetchImpl:async(_url,options)=>{methods.push(options.method);return Response.json([]);}});
  await assert.rejects(github.announceWork({issueNumber:42,marker:'a'.repeat(64),allowCreate:false}),/github_work_intent_uncertain/);
  assert.deepEqual(methods,['GET']);
});

for(const scenario of ['closed_issue','advanced_upstream','merged_pull']){
  test(`prepared candidate recovers a previously created PR after ${scenario} before discovery`,async t=>{
    const dir=mkdtempSync(join(tmpdir(),'town-prepared-recovery-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
    const f=candidateFixture(scenario==='merged_pull'?{state:'closed',merged:true}:{}),identity='upstream/town:resident-42';
    let store=workStore(join(dir,'work.sqlite'),identity);
    store.save('resident-42:42',{stage:'prepared',branch:f.change.branch,issue:{number:42,title:f.change.title,url:f.change.issueUrl},prepared:f.change});
    store.close();store=workStore(join(dir,'work.sqlite'),identity);t.after(()=>store.close());
    const unexpected=async()=>assert.fail(`recovery cannot depend on ${scenario}`),receipts=[];
    f.github.listOpenIssues=unexpected;f.github.getBaseCommit=unexpected;f.github.publish=unexpected;
    const worker=createResidentGitHubWork({repositoryPath:process.cwd(),workDirectory:join(dir,'trees'),residentId:'resident-42',github:f.github,beforeWork:async()=>{},store,
      town:{openIssues:unexpected,reportWork:async event=>receipts.push(event)},handler:{chooseIssue:unexpected,work:unexpected}});
    t.after(()=>worker.stop());
    assert.equal((await worker.step()).state,'submitted');
    assert.equal(store.get('resident-42:42').townReported,true);assert.equal(store.generationCount(),0);
    assert.deepEqual(receipts,[{repository:'upstream/town',issue:42,state:'submitted',pullNumber:17,pullUrl:'https://github.com/upstream/town/pull/17'}]);
    assert.ok(f.calls.every(call=>call.method==='GET'));
  });
}

test('lost PR response cannot reconcile a different candidate commit',async()=>{
  const f=candidateFixture({losePost:true,head:'other-sha'});
  await assert.rejects(f.publish(),/github_pull_candidate_mismatch/);
  assert.equal(f.calls.filter(call=>call.path==='/repos/upstream/town/pulls'&&call.method==='POST').length,1);
});
