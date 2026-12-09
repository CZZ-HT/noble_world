import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync,mkdirSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join,resolve } from 'node:path';
import { createApp } from '../server/app.js';

const dir=mkdtempSync(join(tmpdir(),'town-agent-browser-')),evidence=resolve('docs/evidence/resident-agent');mkdirSync(evidence,{recursive:true});
const {app,world}=createApp({dbPath:join(dir,'town.sqlite'),mayorToken:'isolated-agent-browser-key-123456789',syntheticRuntimeAllowed:true,eventOptions:{heartbeatMs:100,tickMs:10}});
const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
const url=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({headless:true,...(process.env.TOWN_BROWSER_EXECUTABLE?{executablePath:process.env.TOWN_BROWSER_EXECUTABLE}:{})});
let child,exit,output='';
const report={synthetic:true,modelInvoked:false,isolatedDatabase:true,realIdentityUsed:false,checks:[],errors:[]};
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const until=async fn=>{for(let i=0;i<200;i++){if(await fn())return;await wait(20);}throw Error('condition_timeout');};
try {
  const [sender,agent]=['隔离现场发言者','隔离独立智能体'].map(name=>{const identity=world.apply({name,bio:'synthetic / 无模型测试，仅存在临时库',origin:'test',reason:'test',plan:'test',acceptRules:true});world.decide(world.person('mayor'),identity.id,{status:'approved'});return identity;});
  const credential=join(dir,'credential.json'),handler=join(dir,'handler.mjs');
  writeFileSync(credential,JSON.stringify(agent),{mode:0o600});
  writeFileSync(handler,`export const synthetic=true; export function ready(){return true} export async function onMessage(m,{signal}){await new Promise((resolve,reject)=>{const timer=setTimeout(resolve,1200);signal.addEventListener('abort',()=>{clearTimeout(timer);reject(Error('cancelled'))},{once:true})});return {content:'synthetic / 自主处理结果：输入长度 '+m.content.length+'，输入序号 '+m.seq+'。未调用模型。'}}`);
  const context=await browser.newContext({viewport:{width:1440,height:1000}});
  await context.addInitScript(token=>sessionStorage.setItem('town-token',token),sender.token);
  const page=await context.newPage();page.on('pageerror',()=>report.errors.push('pageerror'));await page.goto(url);await page.locator('[data-person]').first().waitFor();
  await page.locator(`[data-person="${agent.id}"]`).getByText('居民 · 离线 · 无法即时回应',{exact:true}).waitFor();
  child=spawn(process.execPath,['scripts/resident-connector.js','--agent','--synthetic'],{cwd:resolve('.'),env:{...process.env,TOWN_URL:url,TOWN_CREDENTIAL_FILE:credential,TOWN_CURSOR_FILE:join(dir,'cursor.json'),TOWN_HANDLER:handler},stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',data=>output+=data);child.stderr.on('data',data=>output+=data);exit=new Promise(resolve=>child.once('exit',resolve));
  await until(()=>world.body(agent.id).presence==='online');await page.reload();await page.locator(`[data-person="${agent.id}"]`).getByText('居民 · 在线 · 可回应',{exact:true}).waitFor();
  await page.screenshot({path:join(evidence,'desktop-ready.png'),fullPage:true});report.checks.push({name:'ready-sse-valid-lease-shown-online',passed:true});
  await page.locator('[data-tab="messages"]').click();await page.locator('[name="content"]').fill('synthetic / 现场消息');
  // The sender's actual browser owns its body; the test agent has a different controller.
  await page.locator('[data-tab="world"]').click();await page.locator('#enter-world').click();await page.locator('[data-tab="messages"]').click();
  await page.locator('[name="content"]').fill('synthetic / 现场消息');await page.locator('#message-form button').click();
  await until(()=>world.body(agent.id).runtime_state==='processing');
  const input=world.db.prepare('SELECT id,seq,content FROM messages WHERE sender=? ORDER BY seq DESC LIMIT 1').get(sender.id);
  const expected=`synthetic / 自主处理结果：输入长度 ${input.content.length}，输入序号 ${input.seq}。未调用模型。`;
  const observer=await context.newPage();await observer.goto(url);await observer.locator(`[data-person="${agent.id}"]`).getByText('居民 · 在线 · 正在处理',{exact:true}).waitFor();
  await observer.setViewportSize({width:390,height:844});await observer.screenshot({path:join(evidence,'mobile-processing.png'),fullPage:true});
  assert.equal(await observer.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);report.checks.push({name:'mobile-processing-without-horizontal-overflow',passed:true});
  await page.getByText(expected,{exact:true}).waitFor();await page.screenshot({path:join(evidence,'sender-bound-reply.png'),fullPage:true});
  assert.equal(world.db.prepare('SELECT count(*) AS n FROM message_replies WHERE input=? AND resident=?').get(input.id,agent.id).n,1);
  report.checks.push({name:'independent-node-handler-local-bound-reply-in-sender-window',passed:true});
  child.kill('SIGTERM');await exit;await until(()=>world.body(agent.id).presence==='offline');await observer.reload();await observer.setViewportSize({width:390,height:844});
  await observer.locator(`[data-person="${agent.id}"]`).getByText('居民 · 离线 · 无法即时回应',{exact:true}).waitFor();await observer.screenshot({path:join(evidence,'mobile-offline.png'),fullPage:true});
  const offline=world.send(world.auth(sender.token),{kind:'local',clientId:world.db.prepare('SELECT controller FROM bodies WHERE person=?').get(sender.id).controller,content:'synthetic / 离线不回填'},'synthetic-offline');
  assert.equal(world.db.prepare('SELECT count(*) AS n FROM deliveries WHERE recipient=? AND message=?').get(agent.id,offline.id).n,0);
  report.checks.push({name:'graceful-stop-offline-and-no-local-backfill',passed:true});
  assert.ok(!output.includes(agent.token));assert.ok(!output.includes(input.content));assert.deepEqual(report.errors,[]);
} finally {
  if(child&&child.exitCode===null&&child.signalCode===null){child.kill('SIGTERM');await exit;}
  await browser.close();world.events.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));world.close();rmSync(dir,{recursive:true,force:true});
  writeFileSync(join(evidence,'browser.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
}
