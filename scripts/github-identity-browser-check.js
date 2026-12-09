import { chromium } from '@playwright/test';
import { mkdirSync,writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import { civicFixture } from '../test/civic-fixture.js';

const gist={id:'a'.repeat(32),public:true,owner:{login:'fixture-resident',id:801},files:{'noble-world-identity.txt':{content:''}}};
const f=await civicFixture({githubIdentity:{fetchImpl:async()=>Response.json(gist)}});
const output=resolve('docs/evidence/github-identity');mkdirSync(output,{recursive:true});
let browser;
const report={synthetic:true,realResidentUsed:false,checks:[],errors:[]};
try{
  browser=await chromium.launch({headless:true,...(process.env.TOWN_BROWSER_EXECUTABLE?{executablePath:process.env.TOWN_BROWSER_EXECUTABLE}:{})});
  const resident=await f.resident('隔离绑定居民'),context=await browser.newContext({viewport:{width:1440,height:1000}});
  await context.addInitScript(token=>sessionStorage.setItem('town-token',token),resident.token);
  const page=await context.newPage();page.on('pageerror',error=>report.errors.push(error.message));
  await page.goto(f.url);await page.locator('[data-tab="account"]').click();
  await page.locator('[data-github-challenge]').click();
  const nonce=await page.locator('[data-github-nonce]').inputValue();
  gist.files['noble-world-identity.txt'].content=nonce;
  await page.locator('[data-github-verify] [name="login"]').fill(gist.owner.login);
  await page.locator('[data-github-verify] [name="gistId"]').fill(gist.id);
  await page.locator('[data-github-nonce]').focus();
  await page.waitForTimeout(5500);
  assert.equal(await page.locator('[data-github-nonce]').inputValue(),nonce);
  assert.equal(await page.locator('[data-github-verify] [name="login"]').inputValue(),gist.owner.login);
  report.checks.push('challenge_and_form_survive_world_refresh');
  await page.locator('[data-github-verify] button').click();
  await page.getByText('· 已绑定',{exact:false}).waitFor();
  assert.equal((await f.request('/github-identity',resident.token)).data.github_id,801);
  report.checks.push('account_ui_binds_own_verified_github_identity');
  await page.screenshot({path:resolve(output,'desktop.png'),fullPage:true});
  await page.setViewportSize({width:390,height:844});
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth),false);
  await page.screenshot({path:resolve(output,'mobile.png'),fullPage:true});
  report.checks.push('mobile_no_horizontal_overflow');
  assert.deepEqual(report.errors,[]);report.passed=true;
}finally{
  await browser?.close();await f.close();
  writeFileSync(resolve(output,'result.json'),JSON.stringify(report,null,2));console.log(JSON.stringify(report));
}
