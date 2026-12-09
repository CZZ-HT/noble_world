import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {createModelHandler} from '../scripts/resident-model-handler.js';

function fixture(t,mode='success'){
  const dir=mkdtempSync(join(tmpdir(),'town-model-unit-')),script=join(dir,'fixture.cjs'),record=join(dir,'record.json');
  writeFileSync(script,`const fs=require('node:fs');if(process.argv.includes('status')){console.log(JSON.stringify({loggedIn:true}));process.exit(0);}let data='';process.stdin.on('data',d=>data+=d);process.stdin.on('end',()=>{fs.writeFileSync(${JSON.stringify(record)},JSON.stringify({args:process.argv.slice(2),input:JSON.parse(data),cwd:process.cwd(),townToken:!!process.env.TOWN_TOKEN}));if(${JSON.stringify(mode)}==='hang'){setInterval(()=>{},1000);return;}if(${JSON.stringify(mode)}==='fail'){console.error('sensitive stderr fixture');process.exit(1);}console.log(JSON.stringify({structured_output:JSON.parse(data).requester?{decision:'accept'}:{content:'fixture generated reply'},modelUsage:{'test-model':{}},permission_denials:[]}));});`);
  let pid;
  const handler=createModelHandler({executable:process.execPath,stateDirectory:dir,maxGenerations:1,lifetimeMs:5000,timeoutMs:2000,biography:'isolated biography'},{spawnImpl:(_exe,args,options)=>{const child=spawn(process.execPath,[script,...args],options);pid=child.pid;return child;}});
  t.after(async()=>{await handler.close();rmSync(dir,{recursive:true,force:true});});
  return {handler,record,dir,get pid(){return pid;}};
}

test('official CLI handler passes structured data over stdin and disables all tools without shell',async t=>{
  const f=fixture(t);assert.equal(await f.handler.ready(),true);
  const reply=await f.handler.onMessage({id:'isolated',sender:'visitor',kind:'local',content:'$(do not execute) ; private quoted data'},{signal:new AbortController().signal,perception:{self:{id:'resident',name:'Mira',role:'resident',token:'not-for-model'},bodies:[{id:'visitor',name:'Visitor',role:'resident',x:99}]}});
  assert.equal(reply.content,'fixture generated reply');
  const call=JSON.parse(readFileSync(f.record,'utf8'));assert.equal(call.input.quotedMessage.content,'$(do not execute) ; private quoted data');assert.equal(call.cwd,realpathSync(f.dir));assert.equal(call.townToken,false);
  assert.deepEqual(call.input.participants,{self:{id:'resident',name:'Mira',role:'resident'},sender:{id:'visitor',name:'Visitor',role:'resident'}});
  assert.ok(call.args.includes('--safe-mode'));assert.equal(call.args[call.args.indexOf('--tools')+1],'');assert.ok(call.args.includes('--strict-mcp-config'));assert.ok(call.args.includes('--no-session-persistence'));assert.ok(!call.args.includes('--model'));
  assert.equal(await f.handler.ready(),false);await assert.rejects(f.handler.onMessage({id:'again',content:'no'}),/model_budget_exhausted/);
});

test('abort terminates owned model process and returns only a fixed failure code',async t=>{
  const f=fixture(t,'hang'),controller=new AbortController();
  const running=f.handler.onMessage({id:'cancel',kind:'remote',content:'isolated input'},{signal:controller.signal});
  while(!existsSync(f.record))await new Promise(resolve=>setTimeout(resolve,5));
  const pid=f.pid;controller.abort();await assert.rejects(running,/model_cancelled/);assert.throws(()=>process.kill(pid,0),{code:'ESRCH'});
});

test('contact choice is generated from public requester data, without tools or private chat history',async t=>{
  const f=fixture(t);
  assert.equal(await f.handler.onContactRequest({id:'requester',name:'Visitor',bio:'hello',role:'resident',token:'must-not-be-forwarded'}), 'accept');
  const call=JSON.parse(readFileSync(f.record,'utf8'));
  assert.deepEqual(call.input.requester,{id:'requester',name:'Visitor',bio:'hello',role:'resident'});
  assert.equal(call.input.conversation,undefined);
  assert.equal(call.args[call.args.indexOf('--tools')+1],'');
  assert.equal(f.handler.state.attempts,1);
});

test('model failure is not replaced with a canned reply and raw stderr is never exposed',async t=>{
  const f=fixture(t,'fail');await assert.rejects(f.handler.onMessage({id:'failure',content:'isolated input'},{signal:new AbortController().signal}),error=>error.code==='model_cli_failed'&&!error.message.includes('sensitive'));
  assert.equal(f.handler.state.attempts,1);assert.equal(await f.handler.ready(),false);
});

test('private session history is scoped to the original sender and communication kind',async t=>{
  const f=fixture(t);
  const state=JSON.parse(readFileSync(join(f.dir,'session.private.json'),'utf8'));
  state.turns=[{scope:'remote:person-a',input:'private-person-a',reply:'private-response'},{scope:'local:person-b',input:'past-local-b',reply:'local-response'},{scope:'remote:person-b',input:'own-person-b',reply:'own-response'}];
  writeFileSync(join(f.dir,'session.private.json'),JSON.stringify(state),{mode:0o600});await f.handler.close();
  const replacement=createModelHandler({executable:process.execPath,stateDirectory:f.dir,maxGenerations:1,lifetimeMs:5000,timeoutMs:2000,biography:'isolated'},{spawnImpl:(_exe,args,options)=>spawn(process.execPath,[join(f.dir,'fixture.cjs'),...args],options)});
  try{await replacement.onMessage({id:'b',sender:'person-b',kind:'remote',content:'new-input'},{signal:new AbortController().signal});const call=JSON.parse(readFileSync(f.record,'utf8'));assert.deepEqual(call.input.conversation,[{input:'own-person-b',reply:'own-response'}]);}
  finally{await replacement.close();}
});
