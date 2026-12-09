import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGitHubCliFetch } from '../server/github-cli.js';
import { civicFixture } from './civic-fixture.js';

test('CLI sync uses fixed GitHub GET targets without exporting credentials',async()=>{
  const calls=[],fetchImpl=createGitHubCliFetch({repository:'example/town',execFileImpl:(file,args,options,callback)=>{
    calls.push({file,args,options});callback(null,'{"full_name":"example/town","private":false}');
  }});
  assert.equal((await (await fetchImpl('https://api.github.com/repos/example/town',{signal:new AbortController().signal})).json()).private,false);
  assert.deepEqual(calls[0].args,['api','--hostname','github.com','--method','GET','repos/example/town']);
  assert.equal(calls[0].file,'gh');assert.equal(calls[0].options.maxBuffer,2*1024*1024);
  assert.equal(calls[0].options.env.GITHUB_TOKEN,undefined);assert.equal(calls[0].options.env.GH_TOKEN,undefined);
  for(const [url,options] of [
    ['https://api.github.com/repos/other/town',{}],['https://api.github.com/repos/example/town/git/refs',{}],
    ['https://api.github.com/repos/example/town',{method:'POST'}],['https://api.github.com/repos/example/town/issues?unknown=x',{}],
    ['https://api.github.com/repos/example/town/issues?page=1%3Bsecret',{}],['https://evil.invalid/repos/example/town',{}]
  ])await assert.rejects(fetchImpl(url,options),/github_cli_(read_target|query)_rejected/);
  assert.equal(calls.length,1);
});

test('CLI failure and truncated output preserve last complete town snapshot',async t=>{
  let failure=null;const calls=[];
  const fetchImpl=createGitHubCliFetch({repository:'example/town',execFileImpl:(_file,args,options,callback)=>{
    calls.push(args.at(-1));assert.ok(options.signal);
    if(failure==='exit')return callback(Error('private CLI error output and secret'));
    if(failure==='json')return callback(null,'{"truncated":');
    const endpoint=args.at(-1);
    callback(null,JSON.stringify(endpoint==='repos/example/town'?{full_name:'example/town',private:false}:endpoint.includes('/issues?')?[{number:1,title:'Clock',state:'open'}]:[]));
  }});
  const f=await civicFixture({githubConstruction:{repository:'example/town',fetchImpl}});t.after(()=>f.close());
  const good=await f.world.construction.sync();assert.equal(good.sourceStatus,'synced');
  for(const mode of ['exit','json']){
    failure=mode;const bad=await f.world.construction.sync();
    assert.equal(bad.sourceStatus,'unavailable');assert.deepEqual(bad.issues,good.issues);
    assert.equal(bad.error,mode==='exit'?'github_cli_read_failed':'github_sync_failed');
    assert.equal(JSON.stringify(bad).includes('secret'),false);
  }
  assert.ok(calls.length>=5);
});

test('CLI sync cancellation is forwarded and an already aborted call never starts a process',async()=>{
  let count=0;const controller=new AbortController();
  const fetchImpl=createGitHubCliFetch({repository:'example/town',execFileImpl:(_file,_args,options,callback)=>{
    count++;options.signal.addEventListener('abort',()=>callback(Error('aborted')),{once:true});controller.abort();
  }});
  await assert.rejects(fetchImpl('https://api.github.com/repos/example/town',{signal:controller.signal}),/github_cli_read_failed/);
  await assert.rejects(fetchImpl('https://api.github.com/repos/example/town',{signal:controller.signal}));
  assert.equal(count,1);
});
