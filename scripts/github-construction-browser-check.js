import { chromium } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { civicFixture } from '../test/civic-fixture.js';

let unavailable=false;
const repository='example/town';
const title='<img src=x onerror=alert(1)> Public construction';
const fetchImpl=async url=>{
  if(unavailable)return new Response('upstream unavailable',{status:503});
  const path=new URL(url).pathname;
  if(path===`/repos/${repository}`)return Response.json({full_name:repository,private:false});
  if(path.endsWith('/issues'))return Response.json([{number:1,title,body:'Goal and acceptance',state:'open',user:{login:'builder'},assignees:[],labels:[],updated_at:'2026-12-01T00:00:00Z'}]);
  return Response.json([{number:2,title:'Candidate implementation',state:'closed',merged_at:'2026-12-02T00:00:00Z',user:{login:'builder'},head:{sha:'a'.repeat(40)},base:{ref:'main'},draft:false}]);
};
const evidence=resolve('docs/evidence/github-construction');mkdirSync(evidence,{recursive:true});
const f=await civicFixture({githubConstruction:{repository,fetchImpl}});
const browser=await chromium.launch({headless:true,...(process.env.TOWN_BROWSER_EXECUTABLE?{executablePath:process.env.TOWN_BROWSER_EXECUTABLE}:{})});
const report={synthetic:true,realResidentUsed:false,checks:[],pageErrors:[],success:false};
try{
  await f.world.construction.sync();
  const page=await browser.newPage({viewport:{width:1440,height:1000}});
  page.on('pageerror',error=>report.pageErrors.push(error.message));
  page.on('dialog',async dialog=>{report.pageErrors.push('unexpected dialog');await dialog.dismiss();});
  await page.goto(f.url);await page.locator('[data-tab="hall"]').click();
  await page.getByRole('heading',{name:'开源建设',exact:true}).waitFor();
  await page.getByRole('link',{name:`#1 ${title}`,exact:true}).waitFor();
  assert.equal(await page.locator('.github-construction img').count(),0);
  assert.equal(await page.getByRole('link',{name:`#1 ${title}`,exact:true}).getAttribute('href'),'https://github.com/example/town/issues/1');
  await page.getByText('builder · 已合并',{exact:true}).waitFor();
  await page.getByText('CI 与独立审查：尚未同步 · 小镇启用：尚未关联 · 奖励：尚未关联',{exact:true}).waitFor();
  await page.screenshot({path:resolve(evidence,'desktop.png'),fullPage:true});
  report.checks.push('public_issue_pr_links','untrusted_title_as_text','merged_not_deployed_or_paid');
  unavailable=true;await f.world.construction.sync();await page.reload();await page.locator('[data-tab="hall"]').click();
  await page.getByText('同步暂不可用 · github_http_503',{exact:false}).waitFor();
  await page.getByRole('link',{name:`#1 ${title}`,exact:true}).waitFor();
  report.checks.push('failure_preserves_previous_tasks');
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  await page.screenshot({path:resolve(evidence,'mobile.png'),fullPage:true});
  report.checks.push('mobile_no_horizontal_overflow');assert.deepEqual(report.pageErrors,[]);report.success=true;
}finally{
  await browser.close();f.world.applicationStream.close();f.world.events.close();await f.close();
  writeFileSync(resolve(evidence,'result.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
}
