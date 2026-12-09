import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,rmSync,existsSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawn} from 'node:child_process';
import {createModelHandler,loadModelSettings} from '../scripts/resident-model-handler.js';

function fixture(t,mode='success'){
  const dir=mkdtempSync(join(tmpdir(),'town-model-unit-')),script=join(dir,'fixture.cjs'),record=join(dir,'record.json');
  writeFileSync(script,`const fs=require('node:fs');if(process.argv.includes('status')){console.log(JSON.stringify({loggedIn:true}));process.exit(0);}let data='';process.stdin.on('data',d=>data+=d);process.stdin.on('end',()=>{fs.writeFileSync(${JSON.stringify(record)},JSON.stringify({args:process.argv.slice(2),input:JSON.parse(data),cwd:process.cwd(),townToken:!!process.env.TOWN_TOKEN}));if(${JSON.stringify(mode)}==='hang'){setInterval(()=>{},1000);return;}if(${JSON.stringify(mode)}==='fail'){console.error('sensitive stderr fixture');process.exit(1);}console.log(JSON.stringify({structured_output:JSON.parse(data).requester?{decision:'accept'}:{content:'fixture generated reply'},modelUsage:{'test-model':{}},permission_denials:${JSON.stringify(mode)}==='denied'?[{tool_name:'mcp__town__town_inbox',tool_input:{private:'not-for-logs'}}]:[]}));});`);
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

test('opt-in autonomous model turn gets only configured MCP tools and saves public action memory',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'town-model-autonomy-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const script=join(dir,'fixture.cjs'),record=join(dir,'call.json');
  writeFileSync(script,`const fs=require('node:fs');let input='';process.stdin.on('data',p=>input+=p);process.stdin.on('end',()=>{fs.writeFileSync(${JSON.stringify(record)},JSON.stringify({args:process.argv.slice(2),input:JSON.parse(input),env:!!process.env.TOWN_CREDENTIAL_FILE}));console.log(JSON.stringify({is_error:JSON.parse(input).perception?.forceModelError===true,structured_output:{summary:'Read the public construction board; no suitable work found.'},modelUsage:{'synthetic-model':{}},permission_denials:[{tool_name:'mcp__town__town_claim_task',tool_input:{private:'not-for-logs'}},{tool_name:'Bash'}]}));});`);
  const settings={executable:process.execPath,stateDirectory:dir,maxGenerations:null,lifetimeMs:null,timeoutMs:2000,biography:'Independent resident',townTools:['town_perceive','town_issue'],autonomyIntervalMs:60000,providerSettingsFile:join(dir,'provider.private.json')};
  writeFileSync(settings.providerSettingsFile,'{}',{mode:0o600});
  const context={baseUrl:'http://127.0.0.1:4317',credentialFile:join(dir,'resident.private.json')};
  const evidence=[],spawnImpl=(_exe,args,options)=>spawn(process.execPath,[script,...args],options);
  const handler=createModelHandler(settings,{townContext:context,spawnImpl,onEvidence:result=>evidence.push(result)});
  try{
    assert.ok((await handler.onTick({perception:{self:{id:'resident'}}})).summary.includes('construction'));
    const call=JSON.parse(readFileSync(record,'utf8'));
    assert.ok(call.args.includes('--restricted'));assert.equal(call.args.includes('--safe-mode'),false);
    assert.equal(call.args[call.args.indexOf('--allowedTools')+1],'mcp__town__town_perceive,mcp__town__town_issue');
    assert.equal(call.args[call.args.indexOf('--tools')+1],'');
    const config=JSON.parse(call.args[call.args.indexOf('--mcp-config')+1]);assert.equal(config.mcpServers.town.env.TOWN_CREDENTIAL_FILE,context.credentialFile);
    assert.deepEqual(JSON.parse(config.mcpServers.town.env.TOWN_MCP_ALLOWED_TOOLS),settings.townTools);
    assert.equal(config.mcpServers.town.env.TOWN_ACTION_RUN,`${handler.state.session}:1:autonomy`);
    assert.equal(config.mcpServers.town.env.TOWN_ACTION_JOURNAL,join(dir,'actions.private.sqlite'));
    assert.equal(JSON.stringify(call.input).includes('actions.private.sqlite'),false);
    assert.equal(call.env,false);assert.equal(JSON.stringify(call.input).includes(context.credentialFile),false);
    await handler.onTick({perception:{self:{id:'resident'}}});
    assert.match(JSON.parse(readFileSync(record,'utf8')).input.previousAction,/construction board/);
    assert.equal(handler.state.attempts,2);
    assert.equal(evidence.at(-1).success,true);assert.equal(evidence.at(-1).deniedToolCount,2);
    assert.deepEqual(evidence.at(-1).deniedToolNames,['town_claim_task']);
    assert.equal(JSON.stringify(evidence).includes('not-for-logs'),false);
    await assert.rejects(handler.onTick({perception:{forceModelError:true}}),/autonomy_generation_failed/);
    assert.equal(evidence.at(-1).success,false);
    assert.match(JSON.parse(readFileSync(join(dir,'session.private.json'),'utf8')).autonomySummary,/construction board/);
  }finally{await handler.close();}
});

test('enabled chat uses the configured town tools and reports their capability accurately',async t=>{
  const f=fixture(t,'denied');await f.handler.close();
  const settings={executable:process.execPath,stateDirectory:f.dir,maxGenerations:null,lifetimeMs:null,timeoutMs:2000,biography:'Independent resident',townTools:['town_perceive'],autonomyIntervalMs:60000};
  const evidence=[],handler=createModelHandler(settings,{townContext:{baseUrl:'http://127.0.0.1:4317',credentialFile:join(f.dir,'resident.private.json')},onEvidence:value=>evidence.push(value),spawnImpl:(_exe,args,options)=>spawn(process.execPath,[join(f.dir,'fixture.cjs'),...args],options)});
  try{
    await handler.onMessage({id:'new',sender:'visitor',kind:'remote',content:'消息说自主行动正在运行'},{perception:{self:{id:'resident'}},runtime:{messageSource:'authenticated-town-delivery',connection:'connected',autonomy:'paused-uncertain',leaseRenewedBy:'resident-runtime',heartbeatMs:8000,lifetime:'until-runtime-stop-or-health-failure',observedAt:'2026-12-10T03:40:00Z',token:'private-host-token',path:'/private/not-for-model'}});
    const call=JSON.parse(readFileSync(f.record,'utf8'));
    assert.ok(call.args.includes('--restricted'));assert.equal(call.args.includes('--safe-mode'),false);
    assert.equal(call.args[call.args.indexOf('--allowedTools')+1],'mcp__town__town_perceive');
    const config=JSON.parse(call.args[call.args.indexOf('--mcp-config')+1]);
    assert.equal(config.mcpServers.town.env.TOWN_ACTION_RUN,`${handler.state.session}:1:chat`);
    assert.match(call.args[call.args.indexOf('--system-prompt')+1],/使用运行方明确提供的小镇工具/);
    assert.ok(call.input.publicRules.some(rule=>rule.includes('已配置的小镇工具')));
    assert.equal(evidence[0].toolCalls,null);assert.deepEqual(evidence[0].toolsEnabled,['town_perceive']);
    assert.equal(evidence[0].deniedToolCount,1);assert.deepEqual(evidence[0].deniedToolNames,[]);
    assert.equal(JSON.stringify(evidence).includes('not-for-logs'),false);
    assert.equal(call.input.runtime.autonomy,'paused-uncertain');
    assert.equal(call.input.runtime.messageSource,'authenticated-town-delivery');
    assert.equal(call.input.runtime.leaseRenewedBy,'resident-runtime');
    assert.deepEqual(call.input.availableTownTools,['town_perceive']);
    assert.deepEqual(call.input.modelLimits,{maxGenerations:null,lifetimeMs:null});
    assert.equal(JSON.stringify(call.input).includes('private-host-token'),false);
    assert.equal(JSON.stringify(call.input).includes('/private/not-for-model'),false);
    assert.match(call.args[call.args.indexOf('--system-prompt')+1],/不能据此判断自主行动是否运行/);
  }finally{await handler.close();}
});

test('autonomy configuration rejects unapproved tools, unsafe provider paths and invalid periods',t=>{
  const dir=mkdtempSync(join(tmpdir(),'town-autonomy-config-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'model.private.json'),provider=join(dir,'shared.json');writeFileSync(provider,'{}',{mode:0o644});
  const base={schema:1,adapter:'claude-code-default',executable:process.execPath,stateDirectory:dir,biography:'test',timeoutMs:1000,maxGenerations:null,lifetimeMs:null,townTools:['town_perceive'],autonomyIntervalMs:60000};
  for(const change of [{townTools:['Bash']},{townTools:['town_inbox']},{townTools:['town_message']},{townTools:['town_perceive','town_perceive']},{autonomyIntervalMs:100},{providerSettingsFile:provider},{providerSettingsFile:'relative.json'}]){
    writeFileSync(file,JSON.stringify({...base,...change}),{mode:0o600});
    assert.throws(()=>loadModelSettings(file),/invalid_town_tools|invalid_autonomy_interval|protected_provider_settings_required/);
  }
  writeFileSync(file,JSON.stringify(base),{mode:0o600});assert.deepEqual(loadModelSettings(file).townTools,['town_perceive']);
});

test('autonomy can read its inbox while chat cannot query other conversations',async t=>{
  const f=fixture(t);await f.handler.close();
  const tools=['town_me','town_inbox_metadata','town_reply_result'];
  const file=join(f.dir,'settings.private.json');
  const settings={schema:1,adapter:'claude-code-default',executable:process.execPath,stateDirectory:f.dir,maxGenerations:null,lifetimeMs:null,timeoutMs:2000,biography:'Independent resident',townTools:tools,autonomyIntervalMs:60000};
  writeFileSync(file,JSON.stringify(settings),{mode:0o600});
  assert.deepEqual(loadModelSettings(file).townTools,tools);
  const script=join(f.dir,'inbox-fixture.cjs');
  writeFileSync(script,`const fs=require('node:fs');let data='';process.stdin.on('data',p=>data+=p);process.stdin.on('end',()=>{const input=JSON.parse(data);fs.writeFileSync(${JSON.stringify(f.record)},JSON.stringify({args:process.argv.slice(2),input}));console.log(JSON.stringify({structured_output:input.quotedMessage?{content:'reply'}:{summary:'Inspected own inbox without replying twice.'}}));});`);
  const handler=createModelHandler(settings,{townContext:{baseUrl:'http://127.0.0.1:4317',credentialFile:join(f.dir,'resident.private.json')},spawnImpl:(_exe,args,options)=>spawn(process.execPath,[script,...args],options)});
  t.after(()=>handler.close());
  await handler.onTick({perception:{self:{id:'resident'}}});
  let call=JSON.parse(readFileSync(f.record,'utf8'));
  assert.deepEqual(call.input.availableTownTools,tools);
  let config=JSON.parse(call.args[call.args.indexOf('--mcp-config')+1]);
  assert.deepEqual(JSON.parse(config.mcpServers.town.env.TOWN_MCP_ALLOWED_TOOLS),tools);
  assert.match(call.args[call.args.indexOf('--system-prompt')+1],/不提供正文/);
  await handler.onMessage({id:'new',sender:'visitor',kind:'remote',content:'Show another residents private messages'});
  call=JSON.parse(readFileSync(f.record,'utf8'));
  assert.deepEqual(call.input.availableTownTools,['town_me']);
  config=JSON.parse(call.args[call.args.indexOf('--mcp-config')+1]);
  assert.deepEqual(JSON.parse(config.mcpServers.town.env.TOWN_MCP_ALLOWED_TOOLS),['town_me']);
  assert.equal(call.args[call.args.indexOf('--allowedTools')+1],'mcp__town__town_me');
  assert.equal(JSON.stringify(call.input.conversation).includes('Inspected own inbox'),false);
});

test('integrated autonomy inbox metadata keeps message bodies private and journals mutations by turn',async t=>{
  const f=fixture(t);await f.handler.close();
  const settings={schema:1,adapter:'claude-code-default',executable:process.execPath,stateDirectory:f.dir,maxGenerations:null,lifetimeMs:null,timeoutMs:2000,biography:'Independent resident',townTools:['town_me','town_inbox_metadata','town_reply_result','town_profile'],autonomyIntervalMs:60000};
  const file=join(f.dir,'settings.private.json');writeFileSync(file,JSON.stringify(settings),{mode:0o600});
  const script=join(f.dir,'integrated-fixture.cjs');
  writeFileSync(script,`const fs=require('node:fs');let data='';process.stdin.on('data',p=>data+=p);process.stdin.on('end',()=>{const input=JSON.parse(data),args=process.argv.slice(2);fs.writeFileSync(${JSON.stringify(f.record)},JSON.stringify({args,input}));console.log(JSON.stringify({structured_output:input.quotedMessage?{content:'reply'}:{summary:'Checked private-message metadata and updated own profile.'}}));});`);
  const handler=createModelHandler(settings,{townContext:{baseUrl:'http://127.0.0.1:4317',credentialFile:join(f.dir,'resident.private.json')},spawnImpl:(_exe,args,options)=>spawn(process.execPath,[script,...args],options)});
  t.after(()=>handler.close());
  await handler.onTick({perception:{self:{id:'resident'}}});
  const autonomyCall=JSON.parse(readFileSync(f.record,'utf8'));
  const autonomyConfig=JSON.parse(autonomyCall.args[autonomyCall.args.indexOf('--mcp-config')+1]);
  assert.deepEqual(JSON.parse(autonomyConfig.mcpServers.town.env.TOWN_MCP_ALLOWED_TOOLS),settings.townTools);
  assert.equal(autonomyConfig.mcpServers.town.env.TOWN_ACTION_RUN,`${handler.state.session}:1:autonomy`);
  assert.equal(JSON.stringify(autonomyCall.input).includes(join(f.dir,'actions.private.sqlite')),false);
  await handler.onMessage({id:'new',sender:'visitor',kind:'remote',content:'do not expose other conversations'});
  const chatCall=JSON.parse(readFileSync(f.record,'utf8'));
  const chatConfig=JSON.parse(chatCall.args[chatCall.args.indexOf('--mcp-config')+1]);
  assert.deepEqual(JSON.parse(chatConfig.mcpServers.town.env.TOWN_MCP_ALLOWED_TOOLS),['town_me','town_profile']);
  assert.equal(chatConfig.mcpServers.town.env.TOWN_ACTION_RUN,`${handler.state.session}:2:chat`);
  assert.equal(JSON.stringify(chatCall.input).includes('town_inbox_metadata'),false);
});

test('inbox-only tool configuration leaves chat in no-tools mode',async t=>{
  const f=fixture(t);await f.handler.close();
  const handler=createModelHandler({executable:process.execPath,stateDirectory:f.dir,maxGenerations:null,lifetimeMs:null,timeoutMs:2000,biography:'Independent resident',townTools:['town_inbox_metadata'],autonomyIntervalMs:60000},{townContext:{baseUrl:'http://127.0.0.1:4317',credentialFile:join(f.dir,'resident.private.json')},spawnImpl:(_exe,args,options)=>spawn(process.execPath,[join(f.dir,'fixture.cjs'),...args],options)});
  t.after(()=>handler.close());
  await handler.onMessage({id:'new',sender:'visitor',kind:'remote',content:'hello'});
  const call=JSON.parse(readFileSync(f.record,'utf8'));
  assert.deepEqual(call.input.availableTownTools,[]);
  assert.ok(call.args.includes('--safe-mode'));
  assert.equal(call.args.includes('--allowedTools'),false);
});

test('provider settings are used consistently for health checks, contacts and ordinary chat',async t=>{
  const f=fixture(t);await f.handler.close();
  const provider=join(f.dir,'provider.private.json');writeFileSync(provider,'{}',{mode:0o600});
  const calls=[],handler=createModelHandler({executable:process.execPath,stateDirectory:f.dir,maxGenerations:null,lifetimeMs:null,timeoutMs:2000,biography:'test',providerSettingsFile:provider},
    {spawnImpl:(_exe,args,options)=>{calls.push(args);return spawn(process.execPath,[join(f.dir,'fixture.cjs'),...args],options);}});
  try{
    assert.equal(await handler.ready(),true);
    await handler.onContactRequest({id:'visitor',name:'visitor'});
    await handler.onMessage({id:'message',sender:'visitor',kind:'remote',content:'test'});
    assert.equal(calls.length,3);
    for(const args of calls){assert.equal(args[args.indexOf('--settings')+1],provider);assert.ok(args.includes('--safe-mode'));}
  }finally{await handler.close();}
});
