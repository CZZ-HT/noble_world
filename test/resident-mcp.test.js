import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync,symlinkSync } from 'node:fs';
import { join,resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { civicFixture } from './civic-fixture.js';
import { createResidentMcp } from '../scripts/resident-mcp.js';

const json=result=>JSON.parse(result.content[0].text);
test('an independent MCP process discovers town work and replies with its own permissions',async t=>{
  const repository='example/town',f=await civicFixture({githubConstruction:{repository,fetchImpl:async url=>{
    const path=new URL(url).pathname;
    return Response.json(path===`/repos/${repository}`?{full_name:repository,private:false}:path.endsWith('/issues')?[{number:1,title:'Public clock',body:'Build a public clock',state:'open'}]:[]);
  }}});t.after(()=>f.close());await f.world.construction.sync();
  const resident=await f.resident('MCP居民'),other=await f.resident('消息发送方'),outsider=await f.resident('未授权居民');
  await f.request(`/contacts/${other.id}`,resident.token,{action:'request'});await f.request(`/contacts/${resident.id}`,other.token,{action:'accept'});
  const incoming=await f.request('/messages',other.token,{kind:'remote',to:resident.id,content:'能看到建设目标吗？'},'mcp-fixture-incoming');
  const credentialFile=join(f.dir,'resident.private.json');writeFileSync(credentialFile,JSON.stringify(resident),{mode:0o600});
  const entrypoint=join(f.dir,'resident-mcp-entry.mjs');symlinkSync(resolve('scripts/resident-mcp.js'),entrypoint);
  const transport=new StdioClientTransport({command:process.execPath,args:[entrypoint],env:{PATH:process.env.PATH,HOME:f.dir,TOWN_URL:f.url,TOWN_CREDENTIAL_FILE:credentialFile},stderr:'pipe'});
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
  const reply=json(await client.callTool({name:'town_reply',arguments:{messageId:incoming.data.id,content:'能看到公开时钟建设目标。'}}));
  assert.equal(reply.delivered,1);
  const repeated=json(await client.callTool({name:'town_reply',arguments:{messageId:incoming.data.id,content:'能看到公开时钟建设目标。'}}));assert.equal(repeated.id,reply.id);
  assert.ok((await f.request('/messages',other.token)).data.some(row=>row.id===reply.id));
  const unauthorized=await client.callTool({name:'town_send_remote',arguments:{residentId:outsider.id,content:'不应投递',requestId:'c09d7fbf-2508-4e04-86f1-6dd5aa16caff'}});
  assert.equal(unauthorized.isError,true);assert.match(unauthorized.content[0].text,/town_http_403/);
  await client.callTool({name:'town_report_work',arguments:{repository,issue:1,state:'selected'}});
  assert.equal(json(await client.callTool({name:'town_work',arguments:{}}))[0].state,'selected');
  assert.equal(JSON.stringify(tools).includes(resident.token),false);
});

test('MCP setup rejects a mayor identity and insecure non-loopback origin',async()=>{
  await assert.rejects(createResidentMcp({baseUrl:'http://example.com',credentials:{id:'x',token:'synthetic'}}),/town_secure_origin_required/);
  await assert.rejects(createResidentMcp({baseUrl:'http://127.0.0.1:4317',credentials:{id:'mayor',token:'synthetic'},fetchImpl:async()=>Response.json({id:'mayor',role:'mayor'})}),/town_resident_identity_required/);
});
