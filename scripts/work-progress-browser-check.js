import {chromium} from '@playwright/test';
import {mkdirSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
import {civicFixture} from '../test/civic-fixture.js';

const repository='example/town';
const f=await civicFixture({githubConstruction:{repository,fetchImpl:async url=>{
  const path=new URL(url).pathname;
  return Response.json(path===`/repos/${repository}`?{full_name:repository,private:false}:path.endsWith('/issues')?[{number:7,title:'Build a public clock',body:'An isolated public-clock target for the civic progress workflow.',state:'open',user:{login:'fixture'},assignees:[],labels:[],updated_at:'2026-12-10T00:00:00Z'}]:[]);
}}});
const output=resolve(process.env.TOWN_BROWSER_EVIDENCE_DIR||'/tmp/civic-work-progress');mkdirSync(output,{recursive:true});
let browser;const report={synthetic:true,modelInvoked:false,checks:[],errors:[]};
try{
  await f.world.construction.sync();
  const resident=await f.resident('Progress fixture'),viewer=await f.resident('Progress viewer');
  browser=await chromium.launch({headless:true,...(process.env.TOWN_BROWSER_EXECUTABLE?{executablePath:process.env.TOWN_BROWSER_EXECUTABLE}:{})});
  const page=await browser.newPage({viewport:{width:1440,height:1000}});page.on('pageerror',error=>report.errors.push(error.message));
  await page.addInitScript(token=>sessionStorage.setItem('town-token',token),resident.token);
  await page.goto(f.url);await page.locator('[data-tab="hall"]').click();
  const issue=page.locator('[data-issue="7"]');await issue.getByText('无人参与').waitFor();report.checks.push('empty_target_has_no_fabricated_participant');
  await page.locator('[data-report-task="build-world"]').click();
  let taskForm=page.locator('#work-report-form');await taskForm.locator('[name="state"]').selectOption('working');await taskForm.getByRole('button',{name:'发布本人进度'}).click();
  await page.locator('.task-work').getByText('正在做').waitFor();report.checks.push('task_report_written_without_claim');
  await issue.getByRole('button',{name:'报告本人进度'}).click();
  let form=page.locator('#work-report-form');await form.locator('[name="state"]').selectOption('uncertain');await form.locator('[name="detail"]').selectOption('manual_review_required');await form.getByRole('button',{name:'发布本人进度'}).click();
  await issue.getByText('结果待核对').waitFor();await issue.getByText('等待人工核对').waitFor();report.checks.push('resident_issue_report_visible_after_write');
  await page.screenshot({path:resolve(output,'desktop.png'),fullPage:true});
  await page.setViewportSize({width:390,height:844});assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);await page.screenshot({path:resolve(output,'mobile.png'),fullPage:true});report.checks.push('mobile_layout_no_horizontal_overflow');
  const observer=await browser.newPage({viewport:{width:390,height:844}});observer.on('pageerror',error=>report.errors.push(error.message));await observer.addInitScript(token=>sessionStorage.setItem('town-token',token),viewer.token);await observer.goto(f.url);await observer.locator('[data-tab="hall"]').click();
  const visible=observer.locator('[data-issue="7"]');await visible.getByText('结果待核对').waitFor();await visible.getByText('Progress fixture').waitFor();
  await observer.locator('.task-work').getByText('Progress fixture').waitFor();await observer.locator('.task-work').getByText('正在做').waitFor();report.checks.push('second_resident_sees_task_report');
  assert.equal(await visible.getByRole('button',{name:'报告本人进度'}).count(),1);report.checks.push('second_resident_sees_named_report_and_can_report_own');
  const formButton=visible.getByRole('button',{name:'报告本人进度'});await formButton.click();form=observer.locator('#work-report-form');await form.locator('[name="state"]').selectOption('submitted');await form.locator('[name="pullNumber"]').fill('23');await form.getByRole('button',{name:'发布本人进度'}).click();
  await visible.getByRole('link',{name:'关联 PR #23'}).waitFor();await visible.getByText('尚未独立验收 · 部署与奖励未关联').waitFor();report.checks.push('submitted_pr_not_claimed_as_accepted_or_deployed');
  await observer.screenshot({path:resolve(output,'mobile-final.png'),fullPage:true});
  await observer.setViewportSize({width:1440,height:1000});await observer.screenshot({path:resolve(output,'desktop-final.png'),fullPage:true});
  const anonymous=await browser.newPage();await anonymous.goto(f.url);await anonymous.locator('[data-tab="hall"]').click();await anonymous.locator('[data-issue="7"]').getByRole('link',{name:'关联 PR #23'}).waitFor();assert.equal(await anonymous.locator('.work-report-button').count(),0);report.checks.push('anonymous_can_read_but_has_no_write_control');
  assert.equal(f.world.db.prepare('SELECT count(*) AS n FROM civic_task_claims WHERE person=?').get(resident.id).n,0);
  assert.equal(f.world.db.prepare('SELECT count(*) AS n FROM civic_github_work_events').get().n,2);assert.deepEqual(report.errors,[]);report.passed=true;
}catch(error){report.passed=false;report.failure=error.message;throw error;}finally{await browser?.close();await f.close();writeFileSync(resolve(output,'result.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));}
