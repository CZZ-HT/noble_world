import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

function candidateFixture({state='open',merged=false,author='fork',tree='candidate-tree',parent='base-sha',head='candidate-sha',losePost=false,baseBranch='main'}={}){
  const branch='resident/opaque/issue-42',calls=[];
  const pull={number:17,html_url:'https://github.com/upstream/town/pull/17',state,merged_at:merged?'2026-12-09T00:00:00Z':null,user:{login:author},head:{ref:branch,sha:head,repo:{full_name:'fork/town'}},base:{ref:baseBranch,repo:{full_name:'upstream/town',default_branch:'main'}}};
  let posted=false;
  const fetchImpl=async(url,options)=>{
    const parsed=new URL(url),method=options.method||'GET';calls.push({path:parsed.pathname,method});
    if(parsed.pathname==='/repos/upstream/town/pulls'&&method==='GET'){
      assert.equal(parsed.searchParams.get('base'),baseBranch);
      return Response.json(losePost&&!posted?[]:[pull]);
    }
    if(parsed.pathname==='/repos/fork/town/git/commits/base-sha')return Response.json({sha:'base-sha',tree:{sha:'base-tree'}});
    if(parsed.pathname===`/repos/fork/town/git/commits/${head}`)return Response.json({sha:head,tree:{sha:tree},parents:[{sha:parent}]});
    if(parsed.pathname==='/repos/fork/town/git/blobs')return Response.json({sha:'new-blob'});
    if(parsed.pathname==='/repos/fork/town/git/trees')return Response.json({sha:'candidate-tree'});
    if(parsed.pathname===`/repos/fork/town/git/ref/heads/${branch}`)return Response.json({object:{sha:'candidate-sha'}});
    if(parsed.pathname==='/repos/fork/town/git/commits/candidate-sha')return Response.json({sha:'candidate-sha',tree:{sha:'candidate-tree'},parents:[{sha:'base-sha'}]});
    if(parsed.pathname==='/repos/upstream/town/pulls'&&method==='POST'){posted=true;throw Error('response lost');}
    assert.fail(`unexpected ${method} ${parsed.pathname}`);
  };
  const github=createGitHubRestClient({repository:'upstream/town',headRepository:'fork/town',token:'synthetic-not-real-token-12345',fetchImpl});
  return {calls,publish:()=>github.publish({branch,baseBranch,baseCommit:'base-sha',changes:[{path:'src/clock.js',content:Buffer.from('export const clock = true;\n').toString('base64')}],title:'Add public clock',summary:'Add a public clock for residents.',issueUrl:'https://github.com/upstream/town/issues/42',issueNumber:42})};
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
  assert.equal(f.calls.some(call=>call.path==='/repos/upstream/town/pulls'&&call.method==='POST'),false);
});

test('lost PR response cannot reconcile a different candidate commit',async()=>{
  const f=candidateFixture({losePost:true,head:'other-sha'});
  await assert.rejects(f.publish(),/github_pull_candidate_mismatch/);
  assert.equal(f.calls.filter(call=>call.path==='/repos/upstream/town/pulls'&&call.method==='POST').length,1);
});
