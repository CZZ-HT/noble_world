import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../server/app.js';

test('static allowlist denies secrets, database, source and encoded traversal', async t => {
  const { app, world }=createApp({mayorToken:'isolated-test-key-only-at-least-32-characters'});
  const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));
  t.after(async()=>{await new Promise(r=>server.close(r));world.close();});
  for(const path of ['/.env','/.local/civic.env','/.local/codex-resident.private.json','/data/town.sqlite','/server/world.js','/src/main.js','/package.json','/@fs/etc/passwd','/assets/%2e%2e/.env','/.git/config']){
    const r=await fetch(`http://127.0.0.1:${server.address().port}${path}`);assert.equal(r.status,404,path);
    assert.equal((await r.text()).includes('MAYOR_TOKEN'),false,path);
  }
});

test('diagnostic reports accept codes only, preserve authorized message linkage without content',()=>{
  const {world}=createApp({mayorToken:'isolated-test-key-only-at-least-32-characters'});
  const mayor=world.person('mayor');
  assert.throws(()=>world.report(mayor,{error:'private text should not enter diagnostics'}));
  const result=world.report(mayor,{error:'connection_error'});assert.ok(result.id);
  assert.equal(world.diagnostics(mayor).bodyIncluded,false);
  world.close();
});
