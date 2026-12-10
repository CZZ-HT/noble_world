import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {execFileSync,spawn} from 'node:child_process';
import {createResidentGitHubWork,createGitHubRestClient} from '../scripts/resident-github-work.js';
import {createResidentGitHubHandler} from '../scripts/resident-github-handler.js';
import {workStore} from '../scripts/resident-work-store.js';

function fixture(t){
  const dir=mkdtempSync(join(tmpdir(),'resident-local-code-')),repo=join(dir,'repo');mkdirSync(repo);
  t.after(()=>{if(!process.env.TOWN_LOCAL_WORK_EVIDENCE)rmSync(dir,{recursive:true,force:true});});
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false',...args],{cwd:repo,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git('init','--initial-branch=main');git('config','user.name','Isolated Resident');git('config','user.email','isolated@example.invalid');
  mkdirSync(join(repo,'src'));writeFileSync(join(repo,'src','clock.cjs'),'module.exports = false;\n');writeFileSync(join(repo,'src','unrelated.cjs'),'module.exports = 1;\n');git('add','.');git('commit','-m','isolated initial source');
  const base=git('rev-parse','HEAD'),workDirectory=join(dir,'work'),artifactDirectory=join(dir,'artifacts');
  const store=workStore(join(dir,'state.sqlite'),'example/town:local:isolated-resident');t.after(()=>store.close());
  const issue={number:42,title:'Enable the public clock',body:'Set the public clock to enabled and add a source note.',state:'open',html_url:'https://github.com/example/town/issues/42'};
  return {dir,repo,git,base,store,issue,workDirectory,artifactDirectory};
}

test('local resident CLI edits, checks, commits and exports a patch without touching original index or publishing',async t=>{
  const f=fixture(t);
  writeFileSync(join(f.repo,'src','unrelated.cjs'),'module.exports = 2;\n');f.git('add','src/unrelated.cjs');
  writeFileSync(join(f.repo,'src','unrelated.cjs'),'module.exports = 3;\n');
  const originalStatus=f.git('status','--porcelain'),originalIndex=readFileSync(join(f.repo,'.git','index'));
  const cli=join(f.dir,'trusted-coding-fixture.cjs'),calls=[];
  writeFileSync(cli,`const fs=require('node:fs');let data='';process.stdin.on('data',part=>data+=part);process.stdin.on('end',()=>{const input=JSON.parse(data);if(input.issues){console.log(JSON.stringify({structured_output:{issueNumber:input.issues[0].number}}));return;}fs.writeFileSync('src/clock.cjs','module.exports = true;\\n');fs.mkdirSync('docs',{recursive:true});fs.writeFileSync('docs/clock.md','The public clock is enabled.\\n');console.log(JSON.stringify({structured_output:{title:'Enable public clock',summary:'Enables the public clock and adds a short source note.'}}));});`);
  const selectionDirectory=join(f.dir,'selection');mkdirSync(selectionDirectory,{mode:0o700});
  const handler=createResidentGitHubHandler({executable:process.execPath,selectionDirectory,spawnImpl:(_exe,args,options)=>{calls.push({args,hasGitHubToken:!!options.env.GITHUB_TOKEN});return spawn(process.execPath,[cli,...args],options);}});
  const github=createGitHubRestClient({repository:'example/town',fetchImpl:async(url,options)=>{
    assert.equal(options.method,'GET');assert.equal(options.headers.Authorization,undefined);
    return Response.json(new URL(url).pathname.endsWith('/issues/42')?f.issue:[f.issue]);
  }});
  const checks=[{executable:process.execPath,args:['--check','src/clock.cjs'],timeoutMs:3000},{executable:process.execPath,args:['-e',"require('node:assert/strict').equal(require('./src/clock.cjs'),true)"],timeoutMs:3000}];
  const makeWorker=()=>createResidentGitHubWork({repositoryPath:f.repo,workDirectory:f.workDirectory,artifactDirectory:f.artifactDirectory,residentId:'isolated-resident',github,handler,store:f.store,deliveryMode:'local',checks});
  const worker=makeWorker(),result=await worker.step();worker.stop();
  assert.equal(result.state,'committed');assert.equal(result.pullRequest,null);assert.equal(result.checks.length,2);assert.ok(result.checks.every(check=>check.passed));
  assert.equal(f.git('show','-s','--format=%P',result.commit),f.base);
  assert.deepEqual(f.git('diff-tree','--no-commit-id','--name-only','-r',result.commit).split('\n'),['docs/clock.md','src/clock.cjs']);
  assert.equal(f.git('show',`${result.commit}:src/clock.cjs`),'module.exports = true;');
  assert.equal(f.git('show',`${result.commit}:src/unrelated.cjs`),'module.exports = 1;');
  assert.equal(f.git('rev-parse','HEAD'),f.base);assert.deepEqual(readFileSync(join(f.repo,'.git','index')),originalIndex);assert.equal(f.git('status','--porcelain'),originalStatus);
  const apply=join(f.dir,'apply');execFileSync('git',['clone','--quiet',f.repo,apply]);
  execFileSync('git',['-C',apply,'-c','core.hooksPath=/dev/null','apply','--check',result.patchPath]);
  assert.match(readFileSync(result.patchPath,'utf8'),/Refs #42/);assert.equal(calls.length,2);assert.ok(calls.every(call=>!call.hasGitHubToken));
  const resumed=makeWorker(),resumedResult=await resumed.step();resumed.stop();assert.equal(resumedResult.state,'no_issues');assert.equal(calls.length,2);
  const issueKey='isolated-resident:42',saved=f.store.get(issueKey);f.store.save(issueKey,{...saved,stage:'prepared'});
  const resumedCommit=makeWorker(),commitReceipt=await resumedCommit.step();resumedCommit.stop();
  assert.equal(commitReceipt.state,'committed');assert.equal(commitReceipt.commit,result.commit);assert.ok(existsSync(commitReceipt.patchPath));assert.equal(calls.length,2);
  if(process.env.TOWN_LOCAL_WORK_EVIDENCE){
    const evidence=resolve(process.env.TOWN_LOCAL_WORK_EVIDENCE);mkdirSync(evidence,{recursive:true,mode:0o700});
    writeFileSync(join(evidence,'result.json'),JSON.stringify({synthetic:true,modelInvoked:false,codingCLI:'trusted test fixture using the production CLI adapter',repository:f.repo,base:f.base,commit:result.commit,branch:result.branch,patch:result.patchPath,checks:result.checks,indexByteIdentical:true,sourceHeadUnchanged:true,patchApplyCheck:true,githubPublished:false},null,2));
  }
});

test('restarting a local commit with missing state receipt reuses the same branch commit without coding again',async t=>{
  const f=fixture(t);let edits=0,commits=0,failSave=false;
  const cli=join(f.dir,'idempotent-cli.cjs');writeFileSync(cli,`const fs=require('node:fs');let text='';process.stdin.on('data',chunk=>text+=chunk);process.stdin.on('end',()=>{const input=JSON.parse(text);if(input.issues){console.log(JSON.stringify({structured_output:{issueNumber:42}}));return;}fs.writeFileSync('src/clock.cjs','module.exports = true;\\n');console.log(JSON.stringify({structured_output:{title:'Enable public clock',summary:'Enables the public clock from an isolated selected issue.'}}));});`);
  const selectionDirectory=join(f.dir,'selection');mkdirSync(selectionDirectory,{mode:0o700});
  const handler=createResidentGitHubHandler({executable:process.execPath,selectionDirectory,spawnImpl:(_exe,args,options)=>{if(args.some(arg=>arg==='Read,Edit,Write,Grep,Glob'))edits++;return spawn(process.execPath,[cli,...args],options);}});
  const github={repository:'example/town',listOpenIssues:async()=>[f.issue],getIssue:async()=>f.issue};
  const store={get:key=>f.store.get(key),entries:()=>f.store.entries(),reserveDailyGeneration:limit=>f.store.reserveDailyGeneration(limit),save:(key,value)=>{if(key==='isolated-resident:42'&&value.stage==='committed'&&failSave){failSave=false;throw Error('synthetic_state_write_crash');}return f.store.save(key,value);},saveMany:entries=>f.store.saveMany(entries)};
  const worker=()=>createResidentGitHubWork({repositoryPath:f.repo,workDirectory:f.workDirectory,artifactDirectory:f.artifactDirectory,residentId:'isolated-resident',github,handler,store,deliveryMode:'local',checks:[{executable:process.execPath,args:['--check','src/clock.cjs'],timeoutMs:3000}]});
  failSave=true;const first=worker();await assert.rejects(first.step(),/synthetic_state_write_crash/);first.stop();
  const key='isolated-resident:42',prepared=f.store.get(key);assert.equal(prepared.stage,'prepared');
  const residentBranch=`resident/${(await import('node:crypto')).createHash('sha256').update('isolated-resident').digest('hex').slice(0,16)}/issue-42`;
  const committed=f.git('show-ref','--verify','--hash',`refs/heads/${residentBranch}`);assert.match(committed,/^[a-f0-9]{40}$/);
  const second=worker(),result=await second.step();second.stop();assert.equal(result.state,'committed');assert.equal(result.commit,committed);
  const third=worker(),idle=await third.step();third.stop();assert.equal(idle.state,'no_issues');
  assert.equal(f.store.get(key).commit,committed);assert.equal(edits,1);assert.equal(f.git('rev-list','--count',`${f.base}..${residentBranch}`),'1');
});

test('failed local checks retain uncertain work and never invoke the coding handler again',async t=>{
  const f=fixture(t);let calls=0;
  const options={repositoryPath:f.repo,workDirectory:f.workDirectory,artifactDirectory:f.artifactDirectory,residentId:'isolated-resident',github:{repository:'example/town',listOpenIssues:async()=>[f.issue]},store:f.store,deliveryMode:'local',checks:[{executable:process.execPath,args:['-e','process.exit(1)'],timeoutMs:3000}],handler:{chooseIssue:async()=>42,work:async(_,context)=>{calls++;writeFileSync(join(context.workDirectory,'src','clock.cjs'),'invalid for target\n');return {title:'Enable public clock',summary:'Enables the clock using this isolated test edit.'};}}};
  const worker=createResidentGitHubWork(options);await assert.rejects(worker.step(),/code_check_failed/);worker.stop();
  const saved=f.store.get('isolated-resident:42');assert.equal(saved.stage,'uncertain');assert.ok(existsSync(saved.worktree));
  const next=createResidentGitHubWork(options);await assert.rejects(next.step(),/github_work_outcome_uncertain/);next.stop();assert.equal(calls,1);
});

test('anonymous public reads do not enable authenticated publication',async()=>{
  let calls=0;const github=createGitHubRestClient({repository:'example/town',fetchImpl:async()=>{calls++;return Response.json([]);}});
  assert.deepEqual(await github.listOpenIssues(),[]);await assert.rejects(github.verifyAccess('resident'),/github_credentials_required/);await assert.rejects(github.publish({}),/github_credentials_required/);assert.equal(calls,1);
});
