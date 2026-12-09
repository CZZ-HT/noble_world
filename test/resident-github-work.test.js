import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createGitHubRestClient,createResidentGitHubWork } from '../scripts/resident-github-work.js';
import { createGitHubTownClient } from '../scripts/resident-github-town.js';

test('resident selects a public issue, edits an isolated worktree and opens a linked PR without exposing credentials', async t => {
  const dir=mkdtempSync(join(tmpdir(),'resident-github-work-')),repositoryPath=join(dir,'repo'),workDirectory=join(dir,'work');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));mkdirSync(repositoryPath);
  const git=(...args)=>execFileSync('git',args,{cwd:repositoryPath,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git('init','--initial-branch=main');git('config','user.name','Resident Test');git('config','user.email','resident@example.invalid');
  mkdirSync(join(repositoryPath,'src'));writeFileSync(join(repositoryPath,'src','bench.js'),'export const bench = false;\n');git('add','.');git('commit','-m','initial');
  const base=git('rev-parse','HEAD'),seen=[],townEvents=[],issue={number:42,title:'Add a public bench',body:'Add a bench and verify its public appearance.',state:'open',html_url:'https://github.com/example/town/issues/42',labels:['construction']};
  const github={repository:'example/town',listOpenIssues:async()=>[issue],getIssue:async number=>{assert.equal(number,42);return issue;},findPullRequest:async()=>null,
    publish:async change=>{seen.push(change);return {number:9,url:'https://github.com/example/town/pull/9',head:change.branch,base:change.baseBranch};}};
  const handler={chooseIssue:async issues=>issues[0].number,work:async(input,{workDirectory:cwd})=>{
    assert.equal(input.issue.number,42);assert.equal(input.baseCommit,base);assert.equal(JSON.stringify(input).includes('resident-secret'),false);
    writeFileSync(join(cwd,'src','bench.js'),'export const bench = true;\n');return {title:'Add a public bench',summary:'Adds and documents a public bench for residents.'};
  }};
  const values=new Map(),states=[],store={value:null,count:0,get:key=>values.get(key),save:(key,value)=>{values.set(key,value);store.value=value;},reserveDailyGeneration(limit){if(store.count>=limit)return false;store.count++;return true;}};
  const runtime=createResidentGitHubWork({repositoryPath,baseBranch:'main',workDirectory,residentId:'resident-42',github,handler,store,credential:'resident-secret',town:{openIssues:async()=>[issue],reportWork:async event=>townEvents.push(event)},onState:state=>states.push(state)});
  const result=await runtime.step();
  assert.equal(result.state,'submitted');assert.equal(result.issue.number,42);assert.equal(result.pullRequest.number,9);
  assert.equal(seen.length,1);assert.equal(seen[0].issueUrl,issue.html_url);assert.equal(seen[0].baseCommit,base);
  assert.deepEqual(seen[0].changes.map(file=>({path:file.path,content:Buffer.from(file.content,'base64').toString('utf8')})),[{path:'src/bench.js',content:'export const bench = true;\n'}]);
  assert.equal(readFileSync(join(repositoryPath,'src','bench.js'),'utf8'),'export const bench = false;\n');
  assert.equal(store.value.stage,'submitted');assert.ok(states.some(state=>state.state==='submitted'));
  assert.deepEqual(townEvents.map(event=>event.state),['selected','working','submitted']);
});

test('GitHub REST adapter pushes to the resident fork and links a PR to the configured upstream issue',async()=>{
  const requests=[],state={ref:null,pull:null,losePullResponse:true};
  const fetchImpl=async(url,options)=>{
    const parsed=new URL(url),path=parsed.pathname,body=options.body?JSON.parse(options.body):null;requests.push({path,method:options.method,body,authorization:options.headers.Authorization});
    const json=value=>Response.json(value);
    if(path==='/repos/upstream/town/pulls'&&options.method==='GET')return json(state.pull?[state.pull]:[]);
    if(path==='/repos/fork/town/git/commits/base-sha')return json({sha:'base-sha',tree:{sha:'tree-base'}});
    if(path==='/repos/fork/town/git/commits/commit-new')return json({sha:'commit-new',tree:{sha:'tree-new'},parents:[{sha:'base-sha'}]});
    if(path==='/repos/fork/town/git/trees/tree-base')return json({sha:'tree-base',truncated:false,tree:[]});
    if(path==='/repos/fork/town/git/trees/tree-new'){
      const bytes=Buffer.from('export const bench = true;\n'),sha=createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      return json({sha:'tree-new',truncated:false,tree:[{path:'src',mode:'040000',type:'tree',sha:'src-tree'},{path:'src/bench.js',mode:'100644',type:'blob',sha}]});
    }
    if(path==='/repos/fork/town/git/blobs')return json({sha:'blob-new'});
    if(path==='/repos/fork/town/git/trees')return json({sha:'tree-new'});
    if(path==='/repos/fork/town/git/commits')return json({sha:'commit-new'});
    if(path==='/repos/fork/town/git/ref/heads/resident/abcdef0123456789/issue-42')return json(state.ref?{object:{sha:state.ref}}:null);
    if(path==='/repos/fork/town/git/refs'&&options.method==='POST'){state.ref=body.sha;return json({ref:body.ref,object:{sha:body.sha}});}
    if(path==='/repos/upstream/town/pulls'&&options.method==='POST'){
      assert.equal(body.head,'fork:resident/abcdef0123456789/issue-42');assert.equal(body.base,'main');
      state.pull={number:17,html_url:'https://github.com/upstream/town/pull/17',user:{login:'fork'},head:{ref:'resident/abcdef0123456789/issue-42',sha:'commit-new',repo:{full_name:'fork/town'}},base:{ref:'main',repo:{full_name:'upstream/town',default_branch:'main'}},state:'open'};
      if(state.losePullResponse){state.losePullResponse=false;throw Error('response_lost');}
      return json(state.pull);
    }
    throw Error(`unexpected ${options.method} ${path}`);
  };
  const client=createGitHubRestClient({repository:'upstream/town',headRepository:'fork/town',token:'resident-github-private-token-long',fetchImpl});
  const change={title:'Add a public bench',summary:'Adds and documents a public bench for residents.',changes:[{path:'src/bench.js',content:Buffer.from('export const bench = true;\n').toString('base64')}],baseCommit:'base-sha',branch:'resident/abcdef0123456789/issue-42',baseBranch:'main',issueUrl:'https://github.com/upstream/town/issues/42',issueNumber:42};
  const pull=await client.publish(change);const repeated=await client.publish(change);
  assert.equal(pull.number,17);assert.equal(repeated.number,17);assert.equal(state.ref,'commit-new');
  const commit=requests.find(row=>row.path==='/repos/fork/town/git/commits'&&row.method==='POST').body;
  assert.match(commit.message,/Refs #42/);assert.doesNotMatch(commit.message,/Closes #42/);
  assert.equal(requests.some(row=>row.path==='/repos/fork/town/git/refs'&&row.body.ref==='refs/heads/resident/abcdef0123456789/issue-42'),true);
  assert.ok(requests.every(row=>row.authorization==='Bearer resident-github-private-token-long'));
  assert.equal(requests.filter(row=>row.path==='/repos/upstream/town/pulls'&&row.method==='POST').length,1);
});

test('GitHub REST adapter resumes an already-created branch without creating another commit',async()=>{
  const requests=[],branch='resident/abcdef0123456789/issue-42';let refExists=true;
  const fetchImpl=async(url,options)=>{
    const parsed=new URL(url),path=parsed.pathname,body=options.body?JSON.parse(options.body):null;requests.push({path,method:options.method,body});
    if(path==='/repos/upstream/town/pulls'&&options.method==='GET')return Response.json([]);
    if(path==='/repos/fork/town/git/commits/base-sha')return Response.json({sha:'base-sha',tree:{sha:'tree-base'}});
    if(path==='/repos/fork/town/git/blobs')return Response.json({sha:'blob-new'});
    if(path==='/repos/fork/town/git/trees')return Response.json({sha:'tree-new'});
    if(path===`/repos/fork/town/git/ref/heads/${branch}`)return refExists?Response.json({object:{sha:'already-pushed'}}):new Response(null,{status:404});
    if(path==='/repos/fork/town/git/commits/already-pushed')return Response.json({sha:'already-pushed',tree:{sha:'tree-new'},parents:[{sha:'base-sha'}]});
    if(path==='/repos/upstream/town/pulls'&&options.method==='POST')return Response.json({number:18,html_url:'https://github.com/upstream/town/pull/18',head:{ref:branch,repo:{full_name:'fork/town'}},base:{ref:'main',repo:{full_name:'upstream/town',default_branch:'main'}},state:'open'});
    throw Error(`unexpected ${options.method} ${path}`);
  };
  const client=createGitHubRestClient({repository:'upstream/town',headRepository:'fork/town',token:'resident-github-private-token-long',fetchImpl});
  const pull=await client.publish({title:'Add a public bench',summary:'Adds and documents a public bench for residents.',changes:[{path:'src/bench.js',content:Buffer.from('export const bench = true;\n').toString('base64')}],baseCommit:'base-sha',branch,baseBranch:'main',issueUrl:'https://github.com/upstream/town/issues/42',issueNumber:42});
  assert.equal(pull.number,18);assert.equal(pull.commit,'already-pushed');
  assert.equal(requests.some(row=>row.path==='/repos/fork/town/git/commits'&&row.method==='POST'),false);
  assert.equal(requests.some(row=>row.path==='/repos/fork/town/git/refs'&&row.method==='POST'),false);
});

test('resident refuses issue URLs from other repositories and changes outside the source allowlist',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'resident-github-boundaries-')),repositoryPath=join(dir,'repo');t.after(()=>rmSync(dir,{recursive:true,force:true}));mkdirSync(repositoryPath);
  const git=(...args)=>execFileSync('git',args,{cwd:repositoryPath,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();git('init','--initial-branch=main');git('config','user.name','Boundary Test');git('config','user.email','boundary@example.invalid');mkdirSync(join(repositoryPath,'src'));writeFileSync(join(repositoryPath,'src','file.js'),'safe\n');git('add','.');git('commit','-m','initial');
  const issue={number:8,title:'Unsafe request',body:'',state:'open',html_url:'https://github.com/other/project/issues/8'},store={get:()=>null,save(){}};
  const github={repository:'example/town',listOpenIssues:async()=>[issue],findPullRequest:async()=>null,publish:async()=>assert.fail('must not publish')};
  const runtime=createResidentGitHubWork({repositoryPath,workDirectory:join(dir,'work'),residentId:'resident-safe',github,store:{...store,reserveDailyGeneration:()=>true},handler:{chooseIssue:async()=>8,work:async()=>assert.fail('foreign repository issue must not reach handler')}});
  assert.deepEqual(await runtime.step(),{state:'no_issues'});
});

test('GitHub identity verification requires the resident-owned writable fork of the selected upstream',async()=>{
  const fetchImpl=async url=>{
    const path=new URL(url).pathname;
    if(path==='/user')return Response.json({login:'resident-account',id:112});
    if(path==='/repos/resident-account/town')return Response.json({private:false,full_name:'resident-account/town',owner:{login:'resident-account',id:112},permissions:{push:true},fork:true,parent:{full_name:'CZZ-HT/noble_world'}});
    if(path==='/repos/CZZ-HT/noble_world')return Response.json({private:false,full_name:'CZZ-HT/noble_world'});
    throw Error(`unexpected ${path}`);
  };
  const client=createGitHubRestClient({repository:'CZZ-HT/noble_world',headRepository:'resident-account/town',token:'resident-github-private-token-long',fetchImpl});
  assert.deepEqual(await client.verifyAccess('resident-account'),{login:'resident-account',githubId:112,headRepository:'resident-account/town',permission:'write'});
  await assert.rejects(client.verifyAccess('somebody-else'),/github_identity_mismatch/);
});

test('town task discovery requires this approved resident and a fresh matching construction snapshot',async()=>{
  let response={self:{id:'resident-42',status:'approved',role:'resident'},construction:{enabled:true,repository:'CZZ-HT/noble_world',sourceStatus:'synced',stale:false,issues:[{number:42,state:'open'}]}};
  const client=createGitHubTownClient({baseUrl:'http://127.0.0.1:4317',credentials:{id:'resident-42',token:'town-private-token'},repository:'CZZ-HT/noble_world',fetchImpl:async(url,options)=>{assert.equal(new URL(url).pathname,'/api/perception');assert.equal(options.headers.Authorization,'Bearer town-private-token');return Response.json(response);}});
  assert.deepEqual(await client.openIssues(),[{number:42,state:'open'}]);
  response={...response,self:{...response.self,status:'pending'}};await assert.rejects(client.openIssues(),/town_identity_rejected/);
  response={self:{id:'resident-42',status:'approved',role:'resident'},construction:{enabled:true,repository:'CZZ-HT/noble_world',sourceStatus:'unavailable',stale:true,issues:[]}};await assert.rejects(client.openIssues(),/town_construction_unavailable/);
});

test('prepared work resumes publishing without invoking the model a second time',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'resident-github-resume-')),repositoryPath=join(dir,'repo');t.after(()=>rmSync(dir,{recursive:true,force:true}));mkdirSync(repositoryPath);
  const git=(...args)=>execFileSync('git',args,{cwd:repositoryPath,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();git('init','--initial-branch=main');git('config','user.name','Resume Test');git('config','user.email','resume@example.invalid');mkdirSync(join(repositoryPath,'src'));writeFileSync(join(repositoryPath,'src','x.js'),'x\n');git('add','.');git('commit','-m','initial');
  const issue={number:42,title:'Add a public bench',state:'open',html_url:'https://github.com/example/town/issues/42'},residentId='resident-42',key=`${residentId}:42`,base=git('rev-parse','HEAD');
  const saved={stage:'prepared',branch:'resident/abcdef0123456789/issue-42',issue:{number:42,title:issue.title,url:issue.html_url},prepared:{title:'Add a public bench',summary:'Adds a bench for local residents to use.',baseCommit:base,changes:[{path:'src/bench.js',content:Buffer.from('export const bench = true;\n').toString('base64')}]}};
  const store={get:id=>id===key?saved:null,save:(id,value)=>{assert.equal(id,key);Object.assign(saved,value);},reserveDailyGeneration:()=>true};let modelCalls=0,published=0;
  const github={repository:'example/town',listOpenIssues:async()=>[issue],findPullRequest:async()=>null,publish:async()=>{published++;return {number:9,url:'https://github.com/example/town/pull/9'};}};
  const runtime=createResidentGitHubWork({repositoryPath,workDirectory:join(dir,'work'),residentId,github,store,handler:{chooseIssue:async()=>{modelCalls++;return 42;},work:async()=>{modelCalls++;throw Error('must not regenerate prepared work');}}});
  assert.equal((await runtime.step()).state,'submitted');assert.equal(modelCalls,0);assert.equal(published,1);assert.equal(saved.stage,'submitted');
});

test('published PR retries only the town receipt after a town API failure',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'resident-github-town-receipt-')),repositoryPath=join(dir,'repo');t.after(()=>rmSync(dir,{recursive:true,force:true}));mkdirSync(repositoryPath);
  const git=(...args)=>execFileSync('git',args,{cwd:repositoryPath,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();git('init','--initial-branch=main');git('config','user.name','Receipt Test');git('config','user.email','receipt@example.invalid');mkdirSync(join(repositoryPath,'src'));writeFileSync(join(repositoryPath,'src','x.js'),'x\n');git('add','.');git('commit','-m','initial');
  const issue={number:42,title:'Add a public bench',state:'open',html_url:'https://github.com/example/town/issues/42'},residentId='resident-42',key=`${residentId}:42`,state={};let selections=0,modelCalls=0,publishes=0,receipts=0;
  const store={get:id=>state[id]||null,save:(id,value)=>{state[id]=value;},reserveDailyGeneration:()=>true};
  const github={repository:'example/town',listOpenIssues:async()=>[issue],getBaseCommit:async()=>git('rev-parse','HEAD'),getIssue:async()=>issue,findPullRequest:async()=>null,publish:async()=>{publishes++;return {number:31,url:'https://github.com/example/town/pull/31'};}};
  const town={openIssues:async()=>[issue],reportWork:async()=>{receipts++;if(receipts===3)throw Error('town temporarily unavailable');}};
  const handler={chooseIssue:async()=>{selections++;return issue.number;},work:async(_input,{workDirectory:cwd})=>{modelCalls++;writeFileSync(join(cwd,'src','x.js'),'changed\n');return {title:'Change source file',summary:'Changes a source file to implement this public issue.'};}};
  const runtime=createResidentGitHubWork({repositoryPath,workDirectory:join(dir,'work'),residentId,github,town,store,handler});
  await assert.rejects(runtime.step(),/town temporarily unavailable/);
  assert.equal(state[key].stage,'submitted');assert.equal(state[key].townReported,undefined);
  assert.equal((await runtime.step()).state,'submitted');
  assert.equal(selections,1);assert.equal(modelCalls,1);assert.equal(publishes,1);assert.equal(receipts,4);assert.equal(state[key].townReported,true);
});

test('selected issue survives restart without invoking the selection model twice',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'resident-github-selected-')),repositoryPath=join(dir,'repo');t.after(()=>rmSync(dir,{recursive:true,force:true}));mkdirSync(repositoryPath);
  const git=(...args)=>execFileSync('git',args,{cwd:repositoryPath,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();git('init','--initial-branch=main');git('config','user.name','Selected Test');git('config','user.email','selected@example.invalid');mkdirSync(join(repositoryPath,'src'));writeFileSync(join(repositoryPath,'src','x.js'),'x\n');git('add','.');git('commit','-m','initial');
  const issue={number:42,title:'Add a public bench',state:'open',html_url:'https://github.com/example/town/issues/42'},residentId='resident-42',key=`${residentId}:42`,state={};let choices=0;
  const store={get:id=>state[id]||null,save:(id,value)=>{state[id]=value;},reserveDailyGeneration:()=>true};
  const github={repository:'example/town',listOpenIssues:async()=>[issue],getBaseCommit:async()=>git('rev-parse','HEAD'),findPullRequest:async()=>null,publish:async()=>assert.fail('must not publish')};
  const handler={chooseIssue:async()=>{choices++;return 42;},work:async()=>{throw Error('interrupted after durable selection');}};
  let runtime=createResidentGitHubWork({repositoryPath,workDirectory:join(dir,'work'),residentId,github,store,handler});
  await assert.rejects(runtime.step(),/interrupted after durable selection/);assert.equal(state[key].stage,'uncertain');
  state[key]={stage:'selected',issue:state[key].issue};runtime=createResidentGitHubWork({repositoryPath,workDirectory:join(dir,'work-2'),residentId,github,store,handler});
  await assert.rejects(runtime.step(),/interrupted after durable selection/);assert.equal(choices,1);
});

test('uncertain model work preserves its isolated worktree for explicit recovery',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'resident-github-uncertain-')),repositoryPath=join(dir,'repo');t.after(()=>rmSync(dir,{recursive:true,force:true}));mkdirSync(repositoryPath);
  const git=(...args)=>execFileSync('git',args,{cwd:repositoryPath,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();git('init','--initial-branch=main');git('config','user.name','Uncertain Test');git('config','user.email','uncertain@example.invalid');mkdirSync(join(repositoryPath,'src'));writeFileSync(join(repositoryPath,'src','x.js'),'x\n');git('add','.');git('commit','-m','initial');
  const issue={number:7,title:'Build a clock',state:'open',html_url:'https://github.com/example/town/issues/7'},state={};
  const github={repository:'example/town',listOpenIssues:async()=>[issue],getIssue:async()=>issue,findPullRequest:async()=>null,publish:async()=>assert.fail('uncertain work must not publish')};
  const store={get:key=>state[key]||null,save:(key,value)=>{state[key]=value;},reserveDailyGeneration:()=>true};
  const runtime=createResidentGitHubWork({repositoryPath,workDirectory:join(dir,'work'),residentId:'resident-7',github,store,handler:{chooseIssue:async()=>7,work:async()=>{throw Error('handler outcome unknown');}}});
  await assert.rejects(runtime.step(),/handler outcome unknown/);
  const saved=state['resident-7:7'];assert.equal(saved.stage,'uncertain');assert.ok(saved.worktree);assert.equal(readFileSync(join(saved.worktree,'src','x.js'),'utf8'),'x\n');
  await assert.rejects(runtime.step(),/github_work_outcome_uncertain/);
});
