import { chromium } from '@playwright/test';
import { mkdirSync,writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { civicFixture } from '../test/civic-fixture.js';

const f=await civicFixture();
const output=resolve('docs/evidence/resident-status');mkdirSync(output,{recursive:true});
let browser;
const report={synthetic:true,modelInvoked:false,checks:[],errors:[]};
try{
  const resident=await f.resident('Status fixture');
  await f.request('/body/claim',resident.token,{clientId:'fixture',runtimeState:'ready',autonomyState:'paused-uncertain'});
  browser=await chromium.launch({headless:true,...(process.env.TOWN_BROWSER_EXECUTABLE?{executablePath:process.env.TOWN_BROWSER_EXECUTABLE}:{})});
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  page.on('pageerror',error=>report.errors.push(error.message));
  await page.goto(f.url);
  const row=page.locator(`[data-person="${resident.id}"]`);
  await row.getByText('自主行动暂停 · 结果待核对',{exact:false}).waitFor();
  assert.match(await row.innerText(),/在线 · 可回应/);
  report.checks.push('ready_chat_and_paused_autonomy_visible_together');
  await page.screenshot({path:resolve(output,'desktop.png'),fullPage:true});
  await row.click();
  await page.locator('#modal').getByText('自主行动暂停 · 结果待核对',{exact:false}).waitFor();
  report.checks.push('resident_dialog_shows_paused_autonomy');
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  const status=page.locator('#modal .muted'),box=await status.boundingBox();
  assert.ok(box&&box.x>=0&&box.x+box.width<=390);
  await page.screenshot({path:resolve(output,'mobile.png'),fullPage:true});
  report.checks.push('mobile_status_fits');
  await page.keyboard.press('Escape');
  await f.request('/body/leave',resident.token,{clientId:'fixture'});
  await page.reload();
  await row.getByText('离线 · 无法即时回应',{exact:false}).waitFor();
  assert.equal((await row.innerText()).includes('自主行动暂停'),false);
  report.checks.push('offline_hides_historical_autonomy');
  assert.deepEqual(report.errors,[]);report.passed=true;
}finally{
  await browser?.close();await f.close();
  writeFileSync(resolve(output,'result.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
}
