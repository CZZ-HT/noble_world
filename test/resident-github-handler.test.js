import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync,writeFileSync,rmSync,symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createResidentGitHubHandler } from '../scripts/resident-github-handler.js';

test('trusted model settings path reaches the CLI without entering model input or environment',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'resident-model-settings-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const settings=join(dir,'settings.private.json'),secret='synthetic-provider-secret';
  writeFileSync(settings,JSON.stringify({env:{ANTHROPIC_AUTH_TOKEN:secret}}),{mode:0o600});
  const calls=[];
  const handler=createResidentGitHubHandler({executable:'/trusted/claude',selectionDirectory:dir,modelSettingsFile:settings,spawnImpl:(exe,args,options)=>{
    const child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.stdin=new PassThrough();
    let input='';child.stdin.on('data',part=>input+=part);
    child.stdin.on('finish',()=>queueMicrotask(()=>{
      calls.push({exe,args,options,input});
      child.stdout.end(JSON.stringify({structured_output:args[args.indexOf('--tools')+1]===''?{issueNumber:1}:{title:'Build public clock',summary:'Changes the public clock in an isolated source file.'}}));
      child.emit('close',0);
    }));return child;
  }});
  assert.equal(await handler.chooseIssue([{number:1,title:'Clock'}]),1);
  await handler.work({issue:{number:1,title:'Clock'}},{workDirectory:dir});
  assert.equal(calls.length,2);
  for(const call of calls){
    assert.equal(call.args[call.args.indexOf('--settings')+1],settings);
    assert.ok(call.args.includes('--restricted'));assert.ok(call.args.includes('--safe-mode'));
    assert.equal(call.options.shell,false);
    assert.equal(call.input.includes(secret),false);assert.equal(call.input.includes(settings),false);
    assert.equal(JSON.stringify(call.options.env).includes(secret),false);
  }
});

test('model settings reject shared permissions, relative paths and symbolic links',t=>{
  const dir=mkdtempSync(join(tmpdir(),'resident-settings-boundary-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const shared=join(dir,'shared.json'),link=join(dir,'link.json');writeFileSync(shared,'{}',{mode:0o644});symlinkSync(shared,link);
  for(const modelSettingsFile of ['relative.json',shared,link,dir])assert.throws(()=>createResidentGitHubHandler({executable:'/trusted/claude',modelSettingsFile}),/protected_github_model_settings_required/);
});
