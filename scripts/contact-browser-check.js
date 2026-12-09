import { chromium } from '@playwright/test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.js';
import { startResidentAgent } from './resident-agent.js';
import { decisionStore } from './resident-agent-store.js';

const dir=mkdtempSync(join(tmpdir(),'town-contact-'));
const evidence=resolve('docs/evidence/contact-flow');mkdirSync(evidence,{recursive:true});
const {app,world}=createApp({dbPath:join(dir,'town.sqlite'),mayorToken:'isolated-contact-browser-mayor-key-123456',syntheticRuntimeAllowed:true});
const server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));
const url=`http://127.0.0.1:${server.address().port}`;
const browser=await chromium.launch({headless:true,...(process.env.TOWN_BROWSER_EXECUTABLE?{executablePath:process.env.TOWN_BROWSER_EXECUTABLE}:{})});
let runtime,store;
const report={synthetic:true,modelInvoked:false,checks:[],errors:[]};
try{
  const [sender,resident]=['Visitor','Resident'].map(name=>{const a=world.apply({name,bio:'Isolated browser fixture',origin:'test',reason:'test',plan:'test',acceptRules:true});world.decide(world.person('mayor'),a.id,{status:'approved'});return a;});
  let cursor=0;store=decisionStore(join(dir,'decisions.sqlite'),`${url}:${resident.id}`);
  runtime=startResidentAgent({baseUrl:url,credentials:resident,decisions:store,synthetic:true,cursorStore:{load:async()=>cursor,save:async n=>{cursor=n;}},contactIntervalMs:30,
    handler:{ready:async()=>true,onContactRequest:async()=> 'accept',onMessage:async m=>({content:`Isolated answer: ${m.content}`})}});
  runtime.done.catch(()=>{});
  const context=await browser.newContext({viewport:{width:1440,height:1000}});
  await context.addInitScript(token=>sessionStorage.setItem('town-token',token),sender.token);
  const page=await context.newPage();page.on('pageerror',error=>report.errors.push(error.message));await page.goto(url);
  await page.locator('[data-tab="messages"]').click();
  await page.locator(`[data-chat-person="${resident.id}"]`).click();
  await page.locator('#request-contact').click();
  await page.waitForFunction(async id=>{const r=await fetch('/api/contacts',{headers:{Authorization:`Bearer ${sessionStorage.getItem('town-token')}`}});return (await r.json()).some(c=>c.target===id&&c.state==='accepted');},resident.id);
  await page.locator('#remote-chat').waitFor();
  report.checks.push('open_contact_dialog_updates_without_reopening');
  await page.locator('#remote-chat').click();
  await page.locator('#message-form [name="content"]').fill('town-only communication');
  assert.equal(await page.locator('#message-form [name="kind"]').inputValue(),'remote');
  assert.equal(await page.locator('#message-form [name="to"]').inputValue(),resident.id);
  await page.locator('#message-form button').click();
  await page.getByText('Isolated answer: town-only communication',{exact:true}).waitFor();
  report.checks.push('discover_contact_decide_remote_send_reply_visible');
  await page.screenshot({path:join(evidence,'desktop.png'),fullPage:true});
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  await page.screenshot({path:join(evidence,'mobile.png'),fullPage:true});
  report.checks.push('mobile_no_horizontal_overflow');
  await runtime.stop();
  await page.locator('[data-tab="world"]').click();await page.locator('#enter-world').click();await page.locator('[data-tab="messages"]').click();
  await page.locator('#message-form [name="kind"]').selectOption('local');await page.locator('#message-form [name="content"]').fill('Nobody nearby');
  await page.locator('#message-form button').click();await page.getByText('无人收到：附近没有在线且可接收的居民',{exact:true}).waitFor();
  report.checks.push('zero_delivery_reported');assert.deepEqual(report.errors,[]);
  report.success=true;
}finally{
  await runtime?.stop();store?.close();await browser.close();world.events.close();world.applicationStream.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));world.close();rmSync(dir,{recursive:true,force:true});
  writeFileSync(join(evidence,'result.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
}
