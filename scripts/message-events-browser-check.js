import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
import { mkdtempSync,mkdirSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../server/app.js';

const dir=mkdtempSync(join(tmpdir(),'town-stream-browser-')),evidence='docs/evidence/message-events';mkdirSync(evidence,{recursive:true});
const {app,world}=createApp({dbPath:join(dir,'test.sqlite'),mayorToken:'isolated-stream-browser-mayor-key-123456',eventOptions:{heartbeatMs:200,lifetimeMs:3000}});
const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));const url=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({headless:true,...(process.env.TOWN_BROWSER_EXECUTABLE?{executablePath:process.env.TOWN_BROWSER_EXECUTABLE}:{})});
const report={isolatedDatabase:true,realIdentityUsed:false,checks:[],errors:[],layers:{serverSent:false,connectorReceived:false,applicationHandlerExecuted:false,modelAwakened:false}};
try{
  const identities=['窗口甲','窗口乙','无关窗口'].map(name=>{const a=world.apply({name,bio:'隔离消息测试',origin:'测试',reason:'测试',plan:'测试',acceptRules:true});world.decide(world.person('mayor'),a.id,{status:'approved'});return a;});
  world.contact(world.auth(identities[0].token),identities[1].id,'request');world.contact(world.auth(identities[1].token),identities[0].id,'accept');
  const pages=[];
  for(const identity of identities){const context=await browser.newContext({viewport:{width:1440,height:1000}});await context.addInitScript(token=>sessionStorage.setItem('town-token',token),identity.token);const page=await context.newPage();page.on('pageerror',()=>report.errors.push('pageerror'));await page.goto(url);await page.locator('[data-tab="messages"]').click();await page.locator('#message-connection[data-state="open"]').waitFor();pages.push(page);}
  const [a,b,c]=pages;
  await b.locator('[name="content"]').fill('尚未发送的草稿');
  await a.locator('[name="kind"]').selectOption('remote');await a.locator('[name="to"]').selectOption(identities[1].id);await a.locator('[name="content"]').fill('隔离实时消息一');
  const start=Date.now();await a.locator('#message-form button').click();await b.getByText('隔离实时消息一',{exact:true}).waitFor({timeout:2500});
  assert.equal(await b.locator('[name="content"]').inputValue(),'尚未发送的草稿');assert.equal(await c.getByText('隔离实时消息一',{exact:true}).count(),0);
  report.checks.push({name:'two-session-live-update-with-focused-draft',passed:true,elapsedMs:Date.now()-start});
  const first=world.inbox(world.auth(identities[1].token))[0];assert.equal(first.read_at,null);assert.equal(world.body(identities[1].id).presence,'offline');
  report.checks.push({name:'receive-does-not-read-or-control-body',passed:true});
  await b.screenshot({path:`${evidence}/receiver-live.png`,fullPage:true});await a.screenshot({path:`${evidence}/sender-live.png`,fullPage:true});
  await b.context().setOffline(true);world.send(world.auth(identities[0].token),{kind:'remote',to:identities[1].id,content:'隔离断线补收二'},'browser-offline');await b.context().setOffline(false);
  await b.getByText('隔离断线补收二',{exact:true}).waitFor({timeout:10000});report.checks.push({name:'offline-reconnect-catchup',passed:true});
  await b.reload();await b.locator('[data-tab="messages"]').click();await b.getByText('隔离断线补收二',{exact:true}).waitFor();
  assert.equal(await b.getByText('隔离实时消息一',{exact:true}).count(),1);report.checks.push({name:'page-restart-keeps-inbox-and-deduplicates',passed:true});
  await b.setViewportSize({width:390,height:844});await b.screenshot({path:`${evidence}/receiver-mobile.png`,fullPage:true});assert.equal(await b.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  report.checks.push({name:'mobile-no-horizontal-overflow',passed:true});
  await b.route('**/api/messages/events?*',route=>route.fulfill({status:503,contentType:'application/json',body:'{"error":"isolated unavailable"}'}));
  await b.reload();await b.locator('[data-tab="messages"]').click();await b.locator('#message-connection[data-state="retrying"]').waitFor();
  world.send(world.auth(identities[0].token),{kind:'remote',to:identities[1].id,content:'隔离降级收件三'},'browser-fallback');
  await b.getByText('隔离降级收件三',{exact:true}).waitFor({timeout:10000});
  await b.screenshot({path:`${evidence}/receiver-fallback.png`,fullPage:true});report.checks.push({name:'event-service-unavailable-polling-fallback',passed:true});
  report.layers={serverSent:true,connectorReceived:true,applicationHandlerExecuted:true,modelAwakened:false};assert.deepEqual(report.errors,[]);
}finally{writeFileSync(`${evidence}/browser.json`,JSON.stringify(report,null,2));console.log(JSON.stringify(report));await browser.close();world.events.close();server.closeAllConnections();await new Promise(r=>server.close(r));world.close();rmSync(dir,{recursive:true,force:true});}
