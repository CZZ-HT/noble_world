import {chromium} from '@playwright/test';
import assert from 'node:assert/strict';
import {mkdirSync,writeFileSync} from 'node:fs';
import {civicFixture,mayorToken,lucyToken} from '../test/civic-fixture.js';
const f=await civicFixture({bindReviewer:false}),browser=await chromium.launch({headless:true,...(process.env.TOWN_BROWSER_EXECUTABLE?{executablePath:process.env.TOWN_BROWSER_EXECUTABLE}:{})});
const out='docs/evidence/civic';mkdirSync(out,{recursive:true});
const errors=[],checks=[];
async function login(token,viewport={width:1440,height:1000}) {
  const p=await browser.newPage({viewport});p.on('pageerror',e=>errors.push(e.message));
  await p.goto(f.url);await p.locator('#identity').click();await p.locator('[name="token"]').fill(token);await p.locator('#login-form button').click();await p.locator('#modal').waitFor({state:'hidden'});return p;
}
try {
  const subject=await f.resident('隔离审核员主体'),owner=await login(mayorToken);
  await owner.locator('[data-tab="account"]').click();await owner.locator('#reviewer-bind input').fill(subject.id);await owner.locator('#reviewer-bind button').click();
  await owner.locator('#reviewer-bind').waitFor({state:'detached'});checks.push({name:'mayor-ui-reviewer-subject-binding',passed:true});await owner.close();
  const a=await f.resident('隔离测试贡献者'),v=f.version('browser contribution');
  const resident=await login(a.token);await resident.locator('[data-tab="hall"]').click();await resident.locator('#task-action').click();
  await resident.getByRole('button',{name:'提交新贡献',exact:true}).waitFor();await resident.locator('#task-action').click();
  for(const [name,value] of Object.entries(v))await resident.locator(`#contribution-form [name="${name}"]`).fill(value);
  await resident.locator('#contribution-form button').click();await resident.locator('#modal').waitFor({state:'hidden'});await resident.getByText('待 Lucy 审核',{exact:false}).waitFor();
  const id=(await f.request('/contributions',a.token)).data[0].id;
  await resident.screenshot({path:`${out}/resident-submitted.png`,fullPage:true});
  checks.push({name:'resident-ui-accept-submit',passed:true});
  const lucy=await login(lucyToken);await lucy.locator('[data-tab="hall"]').click();await lucy.locator('[data-diff]').click();
  await lucy.locator('.code-diff').waitFor();assert.ok((await lucy.locator('.code-diff').innerText()).includes('browser contribution'));
  await lucy.locator('.close-modal').click();await lucy.locator('[data-review]').click();await lucy.locator('#review-form [name="note"]').fill('仅隔离临时仓库测试：代码身份和差异已核对');await lucy.locator('#review-form button').click();await lucy.locator('#modal').waitFor({state:'hidden'});await lucy.locator('[data-merge]').waitFor();
  await lucy.screenshot({path:`${out}/lucy-reviewed.png`,fullPage:true});
  assert.equal((await f.request('/account',a.token)).data.balance,0);
  const mergeCommit=f.merge(v.commit);await lucy.locator('[data-merge]').click();await lucy.locator('#merge-form input').fill(mergeCommit);await lucy.locator('#merge-form button').click();await lucy.locator('#modal').waitFor({state:'hidden'});await lucy.getByText('10 金币待支付',{exact:false}).waitFor();
  await lucy.screenshot({path:`${out}/merged-pending.png`,fullPage:true});checks.push({name:'lucy-ui-review-real-merge-pending',passed:true});
  const mayor=await login(mayorToken);await mayor.locator('[data-tab="account"]').click();
  for(const [name,value] of Object.entries({amount:'10',reference:'browser-fund-1',note:'仅隔离数据库的测试注资'}))await mayor.locator(`#fund-form [name="${name}"]`).fill(value);
  await mayor.locator('#fund-form button').click();await mayor.getByText('市政金库 · 0 份待支付',{exact:true}).waitFor();
  await mayor.screenshot({path:`${out}/mayor-ledger.png`,fullPage:true});
  await resident.locator('[data-tab="account"]').click();await resident.locator('.ledger-row').waitFor();assert.equal((await f.request('/account',a.token)).data.balance,10);
  await resident.screenshot({path:`${out}/resident-paid.png`,fullPage:true});checks.push({name:'mayor-ui-funding-and-resident-ledger',passed:true});
  for(const [name,viewport] of [['desktop',{width:1440,height:1000}],['mobile',{width:390,height:844}]]) {
    await resident.setViewportSize(viewport);await resident.locator('[data-tab="hall"]').click();await resident.locator('.contribution').waitFor();await resident.waitForTimeout(150);
    const visual=await resident.evaluate(()=>{const c=document.querySelector('canvas'),g=c.getContext('webgl2'),a=new Uint8Array(c.width*c.height*4);g.readPixels(0,0,c.width,c.height,g.RGBA,g.UNSIGNED_BYTE,a);const colors=new Set();for(let i=0;i<a.length;i+=160)colors.add(`${a[i]},${a[i+1]},${a[i+2]}`);return {width:c.width,height:c.height,colors:colors.size,frames:Number(c.dataset.frames),asset:JSON.parse(c.dataset.asset),overflow:document.documentElement.scrollWidth>innerWidth};});
    assert.equal(visual.overflow,false);assert.ok(visual.colors>100);assert.ok(visual.frames>0);assert.equal(visual.asset.loaded,true);
    await resident.screenshot({path:`${out}/${name}.png`,fullPage:true});checks.push({name,...visual});
  }
  assert.deepEqual(errors,[]);
  const result={isolatedDatabase:true,temporaryGitRepository:true,liveWorldMutations:0,contribution:id,mergeCommit,checks,errors};
  writeFileSync(`${out}/browser-check.json`,JSON.stringify(result,null,2));console.log(JSON.stringify(result,null,2));
} finally {await browser.close();await f.close();}
