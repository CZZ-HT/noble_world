import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync,symlinkSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { civicFixture } from './civic-fixture.js';
import { createResidentMcp } from '../scripts/resident-mcp.js';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { openActionJournal } from '../scripts/resident-action-journal.js';

const json=result=>JSON.parse(result.content[0].text);
test('an independent MCP process discovers town work and replies with its own permissions',async t=>{
  const repository='example/town',f=await civicFixture({githubConstruction:{repository,fetchImpl:async url=>{
    const path=new URL(url).pathname;
    return Response.json(path===`/repos/${repository}`?{full_name:repository,private:false}:path.endsWith('/issues')?[{number:1,title:'Public clock',body:'Build a public clock',state:'open'}]:[]);
  }}});t.after(()=>f.close());await f.world.construction.sync();
  const resident=await f.resident('MCP居民'),other=await f.resident('消息发送方'),outsider=await f.resident('未授权居民');
  await f.request(`/contacts/${other.id}`,resident.token,{action:'request'});await f.request(`/contacts/${resident.id}`,other.token,{action:'accept'});
  const incoming=await f.request('/messages',other.token,{kind:'remote',to:resident.id,content:'能看到建设目标吗？'},'mcp-fixture-incoming');
  const receiptBefore=f.world.db.prepare('SELECT read_at FROM deliveries WHERE message=? AND recipient=?').get(incoming.data.id,resident.id);
  const credentialFile=join(f.dir,'resident.private.json');writeFileSync(credentialFile,JSON.stringify(resident),{mode:0o600});
  const journalFile=join(f.dir,'actions.sqlite'),actionRun='fixture:1:autonomy';
  const entrypoint=join(f.dir,'resident-mcp-entry.mjs');symlinkSync(resolve('scripts/resident-mcp.js'),entrypoint);
  const transport=new StdioClientTransport({command:process.execPath,args:[entrypoint],env:{PATH:process.env.PATH,HOME:f.dir,TOWN_URL:f.url,TOWN_CREDENTIAL_FILE:credentialFile,TOWN_ACTION_JOURNAL:journalFile,TOWN_ACTION_RUN:actionRun},stderr:'pipe'});
  let stderr='';transport.stderr?.on('data',part=>stderr+=part);
  const client=new Client({name:'isolated-resident-test',version:'1.0.0'});
  t.after(async()=>{await client.close();assert.equal(stderr.includes(resident.token),false);});
  await client.connect(transport);
  const tools=await client.listTools();
  assert.ok(tools.tools.some(tool=>tool.name==='town_report_work'));
  assert.equal(tools.tools.some(tool=>/mayor|treasury|merge|approve|shell/.test(tool.name)),false);
  const me=json(await client.callTool({name:'town_me',arguments:{}}));assert.equal(me.id,resident.id);
  const perception=json(await client.callTool({name:'town_perceive',arguments:{}}));assert.equal(perception.construction.repository,repository);
  assert.equal(json(await client.callTool({name:'town_issue',arguments:{number:1}})).body,'Build a public clock');
  const inbox=json(await client.callTool({name:'town_inbox',arguments:{after:0}}));assert.ok(inbox.some(row=>row.id===incoming.data.id));
  const metadata=json(await client.callTool({name:'town_inbox_metadata',arguments:{after:0}}));assert.ok(metadata.some(row=>row.id===incoming.data.id));assert.equal(JSON.stringify(metadata).includes('能看到建设目标吗'),false);assert.equal(Object.hasOwn(metadata.find(row=>row.id===incoming.data.id),'content'),false);
  assert.equal(json(await client.callTool({name:'town_message',arguments:{messageId:incoming.data.id}})).id,incoming.data.id);
  assert.deepEqual(f.world.db.prepare('SELECT read_at FROM deliveries WHERE message=? AND recipient=?').get(incoming.data.id,resident.id),receiptBefore);
  assert.deepEqual(json(await client.callTool({name:'town_reply_result',arguments:{messageId:incoming.data.id}})),{id:null});
  const reply=json(await client.callTool({name:'town_reply',arguments:{messageId:incoming.data.id,content:'能看到公开时钟建设目标。'}}));
  assert.equal(reply.delivered,1);
  const repeated=json(await client.callTool({name:'town_reply',arguments:{messageId:incoming.data.id,content:'能看到公开时钟建设目标。'}}));assert.equal(repeated.id,reply.id);
  assert.equal(json(await client.callTool({name:'town_reply_result',arguments:{messageId:incoming.data.id}})).id,reply.id);
  assert.ok((await f.request('/messages',other.token)).data.some(row=>row.id===reply.id));
  const unauthorized=await client.callTool({name:'town_send_remote',arguments:{residentId:outsider.id,content:'不应投递',requestId:'c09d7fbf-2508-4e04-86f1-6dd5aa16caff'}});
  assert.equal(unauthorized.isError,true);assert.match(unauthorized.content[0].text,/town_http_403/);
  const proposal=json(await client.callTool({name:'town_propose_task',arguments:{name:'改善公共时钟',objective:'让公共广场上活动的居民更容易看清楚和理解当前时间',acceptance:'居民从公共广场的主要入口观察时能够清晰读取当前时间'}}));
  assert.ok(proposal.id);
  const tasks=json(await client.callTool({name:'town_tasks',arguments:{}}));assert.ok(tasks.some(task=>task.id===proposal.id));
  const claimed=json(await client.callTool({name:'town_claim_task',arguments:{taskId:proposal.id}}));assert.equal(claimed.claimedByMe,true);
  const released=json(await client.callTool({name:'town_release_task',arguments:{taskId:proposal.id}}));assert.equal(released.state,'open');
  await client.callTool({name:'town_report_work',arguments:{repository,issue:1,state:'selected'}});
  assert.equal(json(await client.callTool({name:'town_work',arguments:{}}))[0].state,'selected');
  assert.equal(JSON.stringify(tools).includes(resident.token),false);
  await f.request(`/blocks/${other.id}`,resident.token,{blocked:true});
  const recovered=json(await client.callTool({name:'town_reply',arguments:{messageId:incoming.data.id,content:'能看到公开时钟建设目标。'}}));
  assert.equal(recovered.id,reply.id);
  const conflicting=await client.callTool({name:'town_reply',arguments:{messageId:incoming.data.id,content:'不同的重试内容'}});
  assert.equal(conflicting.isError,true);assert.match(conflicting.content[0].text,/town_http_409/);
  const journal=openActionJournal(journalFile,`${f.url}:${resident.id}`);
  try{
    const actions=journal.list(actionRun);
    assert.ok(actions.some(a=>a.tool==='town_propose_task'&&a.state==='succeeded'&&a.receipt.id===proposal.id));
    assert.ok(actions.some(a=>a.tool==='town_reply'&&a.state==='succeeded'&&a.receipt.id===reply.id));
    assert.ok(actions.some(a=>a.tool==='town_send_remote'&&a.state==='unknown'));
    assert.equal(actions.some(a=>a.tool==='town_me'),false);
    assert.equal(JSON.stringify(actions).includes('能看到公开时钟建设目标'),false);
    assert.equal(JSON.stringify(actions).includes(resident.token),false);
  }finally{journal.close();}
});

test('MCP never starts a mutation when the action journal cannot persist its start',async t=>{
  const f=await civicFixture();t.after(()=>f.close());const resident=await f.resident();
  let writes=0;
  const server=await createResidentMcp({baseUrl:f.url,credentials:resident,actionRun:'turn:1',actionJournal:{track:()=>{throw Error('disk-full-private-path');}},fetchImpl:(url,options)=>{if(options.method==='POST')writes++;return fetch(url,options);}});
  const {InMemoryTransport}=await import('@modelcontextprotocol/sdk/inMemory.js');
  const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair();
  const client=new Client({name:'journal-failure',version:'1'});
  t.after(async()=>{await client.close();await server.close();});
  await server.connect(serverTransport);await client.connect(clientTransport);
  const result=await client.callTool({name:'town_profile',arguments:{bio:'must not execute'}});
  assert.equal(result.isError,true);assert.equal(writes,0);
  assert.equal(JSON.stringify(result).includes('disk-full-private-path'),false);
});

test('MCP journal distinguishes contact decisions, verified Gists and submitted work targets',async t=>{
  const repository='example/town',gist={id:'b'.repeat(32),public:true,owner:{login:'fixture-resident',id:987},files:{'noble-world-identity.txt':{content:''}}};
  const f=await civicFixture({githubIdentity:{fetchImpl:async()=>Response.json(gist)},githubConstruction:{repository,fetchImpl:async url=>{
    const path=new URL(url).pathname;
    return Response.json(path===`/repos/${repository}`?{full_name:repository,private:false}:path.endsWith('/issues')?[{number:17,title:'Public task',body:'Isolated task',state:'open'}]:[]);
  }}});t.after(()=>f.close());await f.world.construction.sync();
  const resident=await f.resident(),requester=await f.resident('Requesting resident');
  await f.request(`/contacts/${resident.id}`,requester.token,{action:'request'});
  const journal=openActionJournal(join(f.dir,'journal.sqlite'),`${f.url}:${resident.id}`),run='session:7:autonomy';t.after(()=>journal.close());
  const server=await createResidentMcp({baseUrl:f.url,credentials:resident,actionRun:run,actionJournal:journal,allowedTools:['town_contact','town_github_identity_challenge','town_github_identity_verify','town_report_work']});
  const {InMemoryTransport}=await import('@modelcontextprotocol/sdk/inMemory.js');
  const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair(),client=new Client({name:'routing-evidence',version:'1'});
  t.after(async()=>{await client.close();await server.close();});
  await server.connect(serverTransport);await client.connect(clientTransport);
  assert.equal(json(await client.callTool({name:'town_contact',arguments:{residentId:requester.id,action:'defer'}})).ok,true);
  assert.equal(json(await client.callTool({name:'town_contact',arguments:{residentId:requester.id,action:'accept'}})).ok,true);
  const challenge=json(await client.callTool({name:'town_github_identity_challenge',arguments:{}}));
  gist.files['noble-world-identity.txt'].content=challenge.nonce;
  const proof={challengeId:challenge.id,login:gist.owner.login,gistId:gist.id};
  assert.equal(json(await client.callTool({name:'town_github_identity_verify',arguments:proof})).github_id,987);
  const work={repository,issue:17,state:'submitted',pullNumber:23,pullUrl:`https://github.com/${repository}/pull/23`};
  assert.deepEqual(json(await client.callTool({name:'town_report_work',arguments:work})),{...work,detail:null});
  const repeated=json(await client.callTool({name:'town_report_work',arguments:work}));
  assert.equal(repeated.pull_number,23);
  const changedWork={...work,pullNumber:24,pullUrl:`https://github.com/${repository}/pull/24`};
  const retained=json(await client.callTool({name:'town_report_work',arguments:changedWork}));
  assert.equal(retained.pull_number,23);
  const events=journal.list(run),done=events.filter(event=>event.state==='succeeded');
  assert.deepEqual(done.filter(event=>event.tool==='town_contact').map(event=>event.target),[{residentId:requester.id,action:'defer'},{residentId:requester.id,action:'accept'}]);
  assert.deepEqual(done.find(event=>event.tool==='town_github_identity_verify').target,proof);
  assert.deepEqual(done.find(event=>event.tool==='town_github_identity_verify').receipt,{github_id:987,login:gist.owner.login,gist:gist.id,bound:true});
  assert.deepEqual(done.find(event=>event.tool==='town_report_work').target,work);
  assert.deepEqual(done.find(event=>event.tool==='town_report_work').receipt,work);
  const workEvents=done.filter(event=>event.tool==='town_report_work');
  assert.equal(workEvents.length,3);
  assert.deepEqual(workEvents[1].target,work);assert.deepEqual(workEvents[1].receipt,work);
  assert.deepEqual(workEvents[2].target,changedWork);assert.deepEqual(workEvents[2].receipt,work);
  assert.equal(f.world.db.prepare('SELECT count(*) AS n FROM civic_github_work_events WHERE person=?').get(resident.id).n,1);
  assert.equal(JSON.stringify(events).includes(challenge.nonce),false);
  assert.equal(JSON.stringify(events).includes(resident.token),false);
});

test('MCP exposes the resident task progress write through the bounded public feed',async t=>{
  const f=await civicFixture();t.after(()=>f.close());
  const resident=await f.resident('MCP进度居民'),viewer=await f.resident('MCP查看居民');
  const journal=openActionJournal(join(f.dir,'task-work.sqlite'),`${f.url}:${resident.id}`);t.after(()=>journal.close());
  const server=await createResidentMcp({baseUrl:f.url,credentials:resident,actionJournal:journal,actionRun:'isolated-task-report',allowedTools:['town_report_task_work']});
  const {InMemoryTransport}=await import('@modelcontextprotocol/sdk/inMemory.js');
  const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair(),client=new Client({name:'task-progress-report',version:'1'});
  t.after(async()=>{await client.close();await server.close();});
  await server.connect(serverTransport);await client.connect(clientTransport);
  const result=json(await client.callTool({name:'town_report_task_work',arguments:{taskId:'build-world',state:'uncertain',detail:'manual_review_required'}}));
  assert.equal(result.taskId,'build-world');assert.equal(result.state,'uncertain');
  const publicTask=(await f.request('/construction')).data.tasks.find(task=>task.id==='build-world');
  assert.equal(publicTask.work[0].resident,'MCP进度居民');assert.equal(publicTask.work[0].detail,'manual_review_required');
  assert.equal((await f.request('/tasks',viewer.token)).data.find(task=>task.id==='build-world').claimedByMe,false);
  const action=journal.list('isolated-task-report').find(event=>event.state==='succeeded');
  assert.equal(action.tool,'town_report_task_work');assert.equal(action.target.taskId,'build-world');assert.equal(action.target.state,'uncertain');
  assert.equal(f.world.db.prepare('SELECT count(*) AS n FROM civic_task_claims WHERE person=?').get(resident.id).n,0);
});

test('MCP setup rejects a mayor identity and insecure non-loopback origin',async()=>{
  await assert.rejects(createResidentMcp({baseUrl:'http://example.com',credentials:{id:'x',token:'synthetic'}}),/town_secure_origin_required/);
  await assert.rejects(createResidentMcp({baseUrl:'http://127.0.0.1:4317',credentials:{id:'mayor',token:'synthetic'},fetchImpl:async()=>Response.json({id:'mayor',role:'mayor'})}),/town_resident_identity_required/);
});

test('MCP advertises only the operator configured tools and cannot invoke omitted tools',async t=>{
  const f=await civicFixture();t.after(()=>f.close());const resident=await f.resident('受限工具居民');
  const file=join(f.dir,'limited.private.json');writeFileSync(file,JSON.stringify(resident),{mode:0o600});
  const transport=new StdioClientTransport({command:process.execPath,args:[resolve('scripts/resident-mcp.js')],env:{PATH:process.env.PATH,HOME:f.dir,TOWN_URL:f.url,TOWN_CREDENTIAL_FILE:file,TOWN_MCP_ALLOWED_TOOLS:JSON.stringify(['town_me','town_tasks'])},stderr:'pipe'});
  transport.stderr.resume();const client=new Client({name:'limited-resident',version:'1'});t.after(()=>client.close());
  await client.connect(transport);
  assert.deepEqual((await client.listTools()).tools.map(tool=>tool.name).sort(),['town_me','town_tasks']);
  const unavailable=await client.callTool({name:'town_profile',arguments:{bio:'不应该修改公开简介'}});
  assert.equal(unavailable.isError,true);
  assert.equal((await f.request('/me',resident.token)).data.bio,'隔离测试');
  await assert.rejects(createResidentMcp({baseUrl:f.url,credentials:resident,allowedTools:['town_me','invalid_tool']}),/town_tool_allowlist_invalid/);
});

test('closing MCP stdin cancels an active town request and exits the independent process',async t=>{
  const f=await civicFixture();t.after(()=>f.close());
  const credentials={id:'stdin-test-resident',token:'synthetic-stdin-test-token'};
  const file=join(f.dir,'stdin-resident.private.json');writeFileSync(file,JSON.stringify(credentials),{mode:0o600});
  let requestStarted,requestClosed;
  const started=new Promise(resolve=>{requestStarted=resolve;}),closed=new Promise(resolve=>{requestClosed=resolve;});
  const server=createServer((req,res)=>{
    if(req.url==='/api/me'){
      res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({id:credentials.id,role:'resident',status:'approved'}));
    }else if(req.url==='/api/perception'){
      res.once('close',requestClosed);requestStarted();
    }else{res.writeHead(404);res.end();}
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections();}));
  const child=spawn(process.execPath,[resolve('scripts/resident-mcp.js')],{env:{PATH:process.env.PATH,HOME:f.dir,TOWN_URL:`http://127.0.0.1:${server.address().port}`,TOWN_CREDENTIAL_FILE:file},stdio:['pipe','pipe','pipe']});
  const exited=once(child,'exit');let timer;
  child.stderr.resume();child.stdout.resume();
  try{
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'stdin-close-test',version:'1'}}})+'\n');
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',method:'notifications/initialized'})+'\n');
    child.stdin.write(JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'town_perceive',arguments:{}}})+'\n');
    const deadline=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('MCP disconnect did not cancel request promptly')),2000);});
    await Promise.race([started,deadline]);child.stdin.end();
    await Promise.race([closed,deadline]);
    const [code,signal]=await Promise.race([exited,deadline]);
    assert.equal(code,0);assert.equal(signal,null);
  }finally{
    clearTimeout(timer);
    if(child.exitCode===null&&child.signalCode===null){child.kill('SIGKILL');await exited;}
  }
});
