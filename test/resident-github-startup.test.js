import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,writeFileSync,rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { workStore } from '../scripts/resident-work-store.js';

test('independent resident process restores receipts without GitHub credentials, then rejects new work',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'town-work-startup-')),requests=[];
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const credentials={id:'startup-resident',token:'synthetic-town-only-token'},stateFile=join(dir,'work.sqlite');
  const server=createServer(async(req,res)=>{
    let body='';for await(const part of req)body+=part;
    requests.push({method:req.method,path:req.url,authorization:req.headers.authorization,body:body?JSON.parse(body):null});
    if(req.method==='POST'&&req.url==='/api/github-work'){
      res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({state:'submitted'}));
    }else{res.writeHead(503,{'Content-Type':'application/json'});res.end(JSON.stringify({error:'construction unavailable'}));}
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const townUrl=`http://127.0.0.1:${server.address().port}`;
  const credentialFile=join(dir,'credential.private.json'),configFile=join(dir,'config.private.json'),workDirectory=join(dir,'trees');
  mkdirSync(workDirectory,{mode:0o700});
  writeFileSync(credentialFile,JSON.stringify(credentials),{mode:0o600});
  const config={schema:1,repository:'example/town',headRepository:'startup-account/town',expectedLogin:'startup-account',residentId:credentials.id,repositoryPath:process.cwd(),workDirectory,stateFile,modelExecutable:join(dir,'model-must-never-execute'),townUrl,townCredentialFile:credentialFile,intervalMs:60000};
  writeFileSync(configFile,JSON.stringify(config),{mode:0o600});
  const identity=`${config.repository}:${config.headRepository}:${config.expectedLogin}:${credentials.id}`,key=`${credentials.id}:42`;
  let store=workStore(stateFile,identity);
  store.save(key,{stage:'submitted',townReported:false,issue:{number:42,title:'Public clock'},pullRequest:{number:31,url:'https://github.com/example/town/pull/31'}});
  store.close();

  async function runUntil(expectedState){
    const env={PATH:process.env.PATH,HOME:dir,TMPDIR:dir,TOWN_GITHUB_WORK_CONFIG:configFile};
    const child=spawn(process.execPath,[resolve('scripts/resident-github-agent.js')],{cwd:process.cwd(),env,stdio:['ignore','pipe','pipe']});
    const exited=once(child,'exit');let output='',stderr='',buffer='';
    child.stderr.on('data',chunk=>{stderr+=chunk;});
    let startupTimer,stopTimer;
    try{
      const event=await new Promise((resolve,reject)=>{
        startupTimer=setTimeout(()=>reject(Error(`resident startup timeout: ${output} ${stderr}`)),5000);
        child.once('error',reject);
        child.once('exit',(code,signal)=>reject(Error(`resident exited before ${expectedState}: ${code}/${signal} ${stderr}`)));
        child.stdout.on('data',chunk=>{
          output+=chunk;buffer+=chunk;
          let newline;while((newline=buffer.indexOf('\n'))>=0){
            const line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);
            try{const value=JSON.parse(line);if(value.state===expectedState)resolve(value);}catch{}
          }
        });
      });
      clearTimeout(startupTimer);
      child.kill('SIGTERM');
      const [code,signal]=await Promise.race([exited,new Promise((_,reject)=>{stopTimer=setTimeout(()=>reject(Error('resident failed to stop')),2000);})]);
      assert.equal(code,0);assert.equal(signal,null);
      assert.equal(output.includes(credentials.token),false);assert.equal(output.includes('github_identity_verified'),false);
      return event;
    }finally{
      clearTimeout(startupTimer);clearTimeout(stopTimer);
      if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited;}
    }
  }

  await runUntil('submitted');
  assert.deepEqual(requests,[{method:'POST',path:'/api/github-work',authorization:`Bearer ${credentials.token}`,body:{repository:'example/town',issue:42,state:'submitted',pullNumber:31,pullUrl:'https://github.com/example/town/pull/31'}}]);
  store=workStore(stateFile,identity);assert.equal(store.get(key).townReported,true);assert.equal(store.generationCount(),0);store.close();
  const error=await runUntil('error');
  assert.equal(error.code,'github_credentials_required');assert.equal(requests.length,1);
  store=workStore(stateFile,identity);assert.equal(store.generationCount(),0);store.close();
});

for(const scenario of ['bound','unbound','wrong_id'])test(`independent resident process checks ${scenario} GitHub identity before discovering new work`,async t=>{
  const dir=mkdtempSync(join(tmpdir(),'town-work-auth-startup-')),requests=[];
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const credentials={id:'startup-resident',token:'synthetic-town-only-token'},githubToken='synthetic-github-startup-token';
  const server=createServer(async(req,res)=>{
    requests.push({method:req.method,path:req.url,authorization:req.headers.authorization});
    const responses={
      '/github/user':{login:'startup-account',id:113},
      '/github/repos/startup-account/town':{full_name:'startup-account/town',private:false,owner:{login:'startup-account',id:113},permissions:{push:true},fork:true,parent:{full_name:'example/town'}},
      '/github/repos/example/town':{full_name:'example/town',private:false},
      '/api/github-identity':{bound:scenario!=='unbound',login:'startup-account',github_id:scenario==='wrong_id'?999:113},
      '/github/repos/example/town/issues?state=open&per_page=100&page=1':[],
      '/api/perception':{self:{id:credentials.id,status:'approved',role:'resident'},construction:{enabled:true,repository:'example/town',sourceStatus:'synced',stale:false,issues:[]}}
    };
    res.writeHead(req.method==='GET'&&Object.hasOwn(responses,req.url)?200:503,{'Content-Type':'application/json'});
    res.end(JSON.stringify(responses[req.url]||{error:'unexpected test request'}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const townUrl=`http://127.0.0.1:${server.address().port}`;
  const credentialFile=join(dir,'credential.private.json'),configFile=join(dir,'config.private.json'),preload=join(dir,'synthetic-fetch.mjs');
  writeFileSync(credentialFile,JSON.stringify(credentials),{mode:0o600});
  writeFileSync(configFile,JSON.stringify({schema:1,repository:'example/town',headRepository:'startup-account/town',expectedLogin:'startup-account',residentId:credentials.id,repositoryPath:process.cwd(),workDirectory:join(dir,'trees'),stateFile:join(dir,'work.sqlite'),modelExecutable:join(dir,'model-must-never-execute'),townUrl,townCredentialFile:credentialFile,intervalMs:60000}),{mode:0o600});
  writeFileSync(preload,`const originalFetch=globalThis.fetch;
const origin=${JSON.stringify(townUrl)};
globalThis.fetch=(input,options)=>{
  const url=new URL(input);
  if(url.origin==='https://api.github.com')return originalFetch(origin+'/github'+url.pathname+url.search,options);
  if(url.origin===origin)return originalFetch(input,options);
  throw Error('unexpected_network_access');
};\n`,{mode:0o600});
  const child=spawn(process.execPath,['--import',preload,resolve('scripts/resident-github-agent.js')],{cwd:process.cwd(),env:{PATH:process.env.PATH,HOME:dir,TMPDIR:dir,TOWN_GITHUB_WORK_CONFIG:configFile,GITHUB_TOKEN:githubToken},stdio:['ignore','pipe','pipe']});
  const exited=once(child,'exit');let output='',stderr='',buffer='',startupTimer,stopTimer;
  child.stderr.on('data',chunk=>{stderr+=chunk;});
  try{
    await new Promise((resolve,reject)=>{
      startupTimer=setTimeout(()=>reject(Error(`authenticated resident startup timeout: ${output} ${stderr}`)),5000);
      child.once('error',reject);
      child.once('exit',(code,signal)=>reject(Error(`resident exited before discovery: ${code}/${signal} ${stderr}`)));
      child.stdout.on('data',chunk=>{
        output+=chunk;buffer+=chunk;let newline;
        while((newline=buffer.indexOf('\n'))>=0){
          const line=buffer.slice(0,newline);buffer=buffer.slice(newline+1);
          try{if(JSON.parse(line).state===(scenario==='bound'?'no_issues':'error'))resolve();}catch{}
        }
      });
    });
    clearTimeout(startupTimer);child.kill('SIGTERM');
    const [code,signal]=await Promise.race([exited,new Promise((_,reject)=>{stopTimer=setTimeout(()=>reject(Error('authenticated resident failed to stop')),2000);})]);
    assert.equal(code,0);assert.equal(signal,null);
    const states=output.trim().split('\n').map(line=>JSON.parse(line));
    if(scenario!=='bound'){
      assert.deepEqual(states.map(value=>value.state),['error']);
      assert.equal(states[0].code,scenario==='unbound'?'town_github_identity_unbound':'github_town_identity_mismatch');
      assert.deepEqual(requests.map(row=>row.path),['/github/user','/github/repos/startup-account/town','/github/repos/example/town','/api/github-identity']);
      assert.ok(requests.every(row=>row.method==='GET'));
      return;
    }
    assert.deepEqual(states.map(value=>value.state),['github_identity_verified','no_issues']);
    assert.equal(states[0].login,'startup-account');
    assert.deepEqual(requests.map(row=>row.path),['/github/user','/github/repos/startup-account/town','/github/repos/example/town','/api/github-identity','/github/repos/example/town/issues?state=open&per_page=100&page=1','/api/perception']);
    assert.ok(requests.every(row=>row.method==='GET'));
    assert.ok(requests.filter(row=>row.path.startsWith('/github/')).every(row=>row.authorization===`Bearer ${githubToken}`));
    assert.ok(requests.filter(row=>row.path.startsWith('/api/')).every(row=>row.authorization===`Bearer ${credentials.token}`));
    assert.equal(output.includes(githubToken),false);assert.equal(output.includes(credentials.token),false);
    const store=workStore(join(dir,'work.sqlite'),'example/town:startup-account/town:startup-account:startup-resident');
    try{assert.equal(store.generationCount(),0);}finally{store.close();}
  }finally{
    clearTimeout(startupTimer);clearTimeout(stopTimer);
    if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited;}
  }
});
