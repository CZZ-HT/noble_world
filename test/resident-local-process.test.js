import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync,readFileSync,existsSync,chmodSync,copyFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {spawn,execFileSync} from 'node:child_process';
import {once as onceEvent} from 'node:events';
import {civicFixture} from './civic-fixture.js';
import {workStore} from '../scripts/resident-work-store.js';
import {DatabaseSync} from 'node:sqlite';

const repository='example/town';
const issue={number:42,title:'Enable the public clock',body:'Enable the clock and keep unrelated files unchanged.',state:'open',html_url:`https://github.com/${repository}/issues/42`,assignees:[],labels:[]};

for(const scenarioName of ['commit','failed-check','unauthenticated','once-commit','once-no-issues','once-failed-check','once-unauthenticated','once-limit'])test(`setup local config and independent agent process: ${scenarioName}`,{timeout:20000},async t=>{
  const once=scenarioName.startsWith('once-'),scenario=once?scenarioName.slice(5):scenarioName;
  const secondIssue={...issue,number:43,html_url:`https://github.com/${repository}/issues/43`};
  const f=await civicFixture({bindReviewer:false,githubConstruction:{repository,fetchImpl:async url=>{
    const path=new URL(url).pathname;
    return Response.json(path===`/repos/${repository}`?{full_name:repository,private:false}:path.endsWith('/issues')?[issue]:[]);
  }}});t.after(()=>f.close());await f.world.construction.sync();
  if(once){const snapshot=f.world.construction.snapshot();snapshot.issues=scenario==='no-issues'?[]:[issue,secondIssue];f.world.db.prepare('UPDATE github_construction_snapshots SET payload=? WHERE repository=?').run(JSON.stringify({issues:snapshot.issues,pullRequests:[]}),repository);}
  const resident=await f.resident('Isolated coding process');
  const requests=[];
  f.world.state=((original)=>person=>{if(person)requests.push({path:'/api/perception',identity:person.id});return original.call(f.world,person);})(f.world.state);
  const checkout=join(f.dir,'independent-checkout');mkdirSync(checkout,{mode:0o700});
  const git=(...args)=>execFileSync('git',['-c','core.hooksPath=/dev/null','-c','commit.gpgsign=false','-C',checkout,...args],{encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git('init','--initial-branch=main');git('config','user.name','Isolated coding resident');git('config','user.email','isolated@example.invalid');
  mkdirSync(join(checkout,'src'));writeFileSync(join(checkout,'src/clock.cjs'),'module.exports = false;\n');writeFileSync(join(checkout,'src/unrelated.cjs'),'module.exports = 1;\n');git('add','.');git('commit','-m','isolated initial code');
  const base=git('rev-parse','HEAD');
  writeFileSync(join(checkout,'src/unrelated.cjs'),'module.exports = 2;\n');git('add','src/unrelated.cjs');
  const indexBefore=readFileSync(join(checkout,'.git/index'));
  const credentialFile=join(f.dir,'resident.private.json'),configFile=join(f.dir,'local.private.json'),callsFile=join(f.dir,'cli-calls.txt'),cli=join(f.dir,'trusted-fixture-cli'),cliScript=join(f.dir,'trusted-fixture-cli.cjs');
  writeFileSync(credentialFile,JSON.stringify({id:resident.id,token:scenario==='unauthenticated'?'invalid-isolated-token':resident.token}),{mode:0o600});
  writeFileSync(cliScript,`const fs=require('node:fs');let text='';process.stdin.on('data',chunk=>text+=chunk);process.stdin.on('end',()=>{const input=JSON.parse(text),selection=Array.isArray(input.issues);fs.appendFileSync(${JSON.stringify(callsFile)},selection?'selection\\n':'edit\\n');if(selection){console.log(JSON.stringify({structured_output:{issueNumber:input.issues[0].number}}));return;}fs.writeFileSync('src/clock.cjs','module.exports = true;\\n');console.log(JSON.stringify({structured_output:{title:'Enable public clock',summary:'Enables the clock in the isolated resident checkout.'}}));});\n`);
  writeFileSync(cli,`#!/bin/sh\nexec ${process.execPath} ${JSON.stringify(cliScript)}\n`,{mode:0o700});chmodSync(cli,0o700);
  const stateFile=join(f.dir,'local-state.sqlite'),workDirectory=join(f.dir,'work'),artifactDirectory=join(f.dir,'artifacts');
  const checks=[{executable:process.execPath,args:['--check','src/clock.cjs'],timeoutMs:3000},{executable:process.execPath,args:['-e',scenario==='failed-check'?'process.exit(1)':"require('node:assert/strict').equal(require('./src/clock.cjs'),true)"],timeoutMs:3000}];
  execFileSync(process.execPath,[resolve('scripts/setup-resident-github-work.js'),configFile],{env:{PATH:process.env.PATH,HOME:f.dir,TOWN_CODE_DELIVERY:'local',TOWN_GITHUB_REPOSITORY:repository,TOWN_RESIDENT_ID:resident.id,TOWN_URL:f.url,TOWN_CREDENTIAL_FILE:credentialFile,TOWN_GITHUB_CHECKOUT:checkout,TOWN_GITHUB_WORK_DIRECTORY:workDirectory,TOWN_GITHUB_WORK_STATE:stateFile,TOWN_MODEL_EXECUTABLE:cli,TOWN_CODE_ARTIFACT_DIRECTORY:artifactDirectory,TOWN_CODE_CHECKS:JSON.stringify(checks),TOWN_GITHUB_INTERVAL_MS:'60000'},stdio:['ignore','pipe','pipe']});
  const config=JSON.parse(readFileSync(configFile,'utf8'));
  assert.equal(config.deliveryMode,'local');assert.equal(config.headRepository,undefined);assert.equal(config.expectedLogin,undefined);assert.deepEqual(config.checks,checks);
  const preload=join(f.dir,'isolated-fetch.mjs');
  writeFileSync(preload,`const nativeFetch=globalThis.fetch;globalThis.fetch=async(url,options={})=>{const parsed=new URL(url);if(parsed.origin===${JSON.stringify(f.url)}){if(parsed.pathname!=='/api/perception'||options.method!=='GET')throw Error('unexpected_town_operation');return nativeFetch(url,options);}if(parsed.origin==='https://api.github.com'){if(options.method!=='GET'||options.headers.Authorization)throw Error('unexpected_github_write_or_auth');if(parsed.pathname==='/repos/example/town/issues/42')return Response.json(${JSON.stringify(issue)});if(parsed.pathname==='/repos/example/town/issues')return Response.json(${JSON.stringify(once?[issue,secondIssue]:[issue])});}throw Error('unexpected_network_request');};`);
  async function runOnce(){
    const child=spawn(process.execPath,['--import',preload,resolve('scripts/resident-github-agent.js'),'--once'],{cwd:process.cwd(),env:{PATH:process.env.PATH,HOME:f.dir,TMPDIR:f.dir,TOWN_GITHUB_WORK_CONFIG:configFile},stdio:['ignore','pipe','pipe']});
    const exit=onceEvent(child,'exit');let output='',stderr='',timer;
    child.stdout.on('data',chunk=>output+=chunk);child.stderr.on('data',chunk=>stderr+=chunk);
    try{
      const [code,signal]=await Promise.race([exit,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(`single_round_did_not_exit: ${output} ${stderr}`)),8000);})]);
      assert.equal(signal,null);assert.equal((output+stderr).includes(resident.token),false);
      const lock=new DatabaseSync(`${stateFile}.lock.sqlite`);try{lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE; ROLLBACK');}finally{lock.close();}
      const parseLines=text=>text.trim().split('\n').filter(Boolean).flatMap(line=>{try{return [JSON.parse(line)];}catch{return [];}});
      return {code,events:parseLines(output),errors:parseLines(stderr)};
    }finally{clearTimeout(timer);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exit;}}
  }
  if(once){
    if(scenario==='limit'){const state=workStore(stateFile,`${repository}:local:${resident.id}`);try{for(let i=0;i<10;i++)state.reserveDailyGeneration(10);}finally{state.close();}}
    const result=await runOnce();
    if(scenario==='unauthenticated'){assert.equal(result.code,1);assert.equal(result.errors[0].code,'town_http_401');assert.equal(existsSync(callsFile),false);}
    else if(scenario==='no-issues'||scenario==='limit'){assert.equal(result.code,0);assert.equal(result.events[0].state,scenario==='limit'?'daily_generation_limit':'no_issues');assert.equal(existsSync(callsFile),false);}
    else if(scenario==='failed-check'){assert.equal(result.code,1);assert.equal(result.errors[0].code,'code_check_failed');const again=await runOnce();assert.equal(again.code,1);assert.equal(again.errors[0].code,'github_work_outcome_uncertain');assert.equal(readFileSync(callsFile,'utf8'),'selection\nedit\n');}
    else{
      assert.equal(result.code,0);const committed=result.events.find(event=>event.state==='committed');assert.ok(committed);assert.equal(readFileSync(callsFile,'utf8'),'selection\nedit\n');assert.equal(git('rev-list','--all','--count'),'2');
      const state=workStore(stateFile,`${repository}:local:${resident.id}`);try{assert.equal(state.get(`${resident.id}:42`).commit,committed.commit);assert.equal(state.get(`${resident.id}:43`),null);}finally{state.close();}
      const snapshot=f.world.construction.snapshot();f.world.db.prepare('UPDATE github_construction_snapshots SET payload=? WHERE repository=?').run(JSON.stringify({issues:snapshot.issues.filter(row=>row.number===42),pullRequests:[]}),repository);
      const repeated=await runOnce();assert.equal(repeated.code,0);assert.equal(repeated.events[0].state,'no_issues');assert.equal(readFileSync(callsFile,'utf8'),'selection\nedit\n');assert.equal(git('rev-list','--all','--count'),'2');
      const restored=workStore(stateFile,`${repository}:local:${resident.id}`);try{assert.equal(restored.get(`${resident.id}:42`).stage,'committed');assert.equal(restored.get(`${resident.id}:42`).commit,committed.commit);}finally{restored.close();}
      execFileSync('git',['-C',checkout,'apply','--check',committed.patchPath]);
    }
    assert.deepEqual(readFileSync(join(checkout,'.git/index')),indexBefore);assert.equal(f.world.body(resident.id).presence,'offline');assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_github_work_events').get().n,0);return;
  }
  async function runUntil(expected,expectedCode){
    const child=spawn(process.execPath,['--import',preload,resolve('scripts/resident-github-agent.js')],{cwd:process.cwd(),env:{PATH:process.env.PATH,HOME:f.dir,TMPDIR:f.dir,TOWN_GITHUB_WORK_CONFIG:configFile},stdio:['ignore','pipe','pipe']});
    const exit=onceEvent(child,'exit');let timer,stopTimer,output='',stderr='',buffer='';
    child.stderr.on('data',chunk=>stderr+=chunk);
    try{
      const result=await new Promise((resolve,reject)=>{
        timer=setTimeout(()=>reject(Error(`agent_timeout: ${output} ${stderr}`)),8000);
        child.once('error',reject);child.once('exit',(code,signal)=>reject(Error(`agent_early_exit:${code}/${signal}:${stderr}`)));
        child.stdout.on('data',chunk=>{output+=chunk;buffer+=chunk;let newline;while((newline=buffer.indexOf('\n'))!==-1){const line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);let event;try{event=JSON.parse(line);}catch{continue;}if(event.state===expected&&(!expectedCode||event.code===expectedCode))resolve(event);}});
      });
      clearTimeout(timer);child.kill('SIGTERM');
      const [code,signal]=await Promise.race([exit,new Promise((_,reject)=>{stopTimer=setTimeout(()=>reject(Error('agent_shutdown_timeout')),3000);})]);
      assert.equal(code,0);assert.equal(signal,null);assert.equal(output.includes(resident.token),false);return result;
    }finally{clearTimeout(timer);clearTimeout(stopTimer);if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exit;}}
  }
  if(scenario==='unauthenticated'){
    await runUntil('error','town_http_401');assert.equal(existsSync(callsFile),false);
  }else if(scenario==='failed-check'){
    await runUntil('error','code_check_failed');await runUntil('error','github_work_outcome_uncertain');
    assert.equal(readFileSync(callsFile,'utf8'),'selection\nedit\n');
    const store=workStore(stateFile,`${repository}:local:${resident.id}`);try{const saved=store.get(`${resident.id}:42`);assert.equal(saved.stage,'uncertain');assert.ok(existsSync(saved.worktree));}finally{store.close();}
  }else{
    const event=await runUntil('committed');await runUntil('no_issues');
    const state=workStore(stateFile,`${repository}:local:${resident.id}`);try{const saved=state.get(`${resident.id}:42`);assert.equal(saved.stage,'committed');assert.equal(saved.commit,event.commit);assert.equal(saved.patchPath,event.patchPath);}finally{state.close();}
    assert.equal(readFileSync(callsFile,'utf8'),'selection\nedit\n');assert.match(event.commit,/^[a-f0-9]{40}$/);assert.ok(existsSync(event.patchPath));
    assert.equal(git('show','-s','--format=%P',event.commit),base);assert.equal(git('show',`${event.commit}:src/unrelated.cjs`),'module.exports = 1;');
    assert.equal(git('diff-tree','--no-commit-id','--name-only','-r',event.commit),'src/clock.cjs');
    execFileSync('git',['-C',checkout,'apply','--check',event.patchPath]);
    if(process.env.TOWN_LOCAL_WORK_EVIDENCE){const evidence=resolve(process.env.TOWN_LOCAL_WORK_EVIDENCE);mkdirSync(evidence,{recursive:true,mode:0o700});copyFileSync(event.patchPath,join(evidence,'process.patch'));execFileSync('git',['-C',checkout,'bundle','create',join(evidence,'process.bundle'),'--all']);writeFileSync(join(evidence,'process-result.json'),JSON.stringify({synthetic:true,modelInvoked:false,githubPublished:false,setupConfigLoaded:true,agentProcess:true,townIdentityChecked:true,bodyClaimed:false,base,commit:event.commit,patch:join(evidence,'process.patch'),bundle:join(evidence,'process.bundle'),checksPassed:2,indexByteIdentical:true},null,2));}
  }
  assert.equal(git('rev-parse','HEAD'),base);assert.deepEqual(readFileSync(join(checkout,'.git/index')),indexBefore);
  assert.equal(f.world.body(resident.id).presence,'offline');assert.equal(f.world.db.prepare('SELECT count(*) n FROM civic_github_work_events').get().n,0);
  if(scenario!=='unauthenticated')assert.ok(requests.some(row=>row.identity===resident.id));
});
