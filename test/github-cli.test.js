import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGitHubCliFetch } from '../server/github-cli.js';
import { civicFixture } from './civic-fixture.js';

const issue={number:1,title:'Clock',body:'Build a public clock',state:'OPEN',url:'https://github.com/example/town/issues/1'};
function reply(args,{repository='example/town',privateRepository=false,issues=[issue],pulls=[],hasNextPage=false,endCursor=null}={}){
  const query=args.find(arg=>arg.startsWith('query='));
  const connection={nodes:query.includes(' issues(')?issues:pulls,pageInfo:{hasNextPage,endCursor}};
  return JSON.stringify({data:{repository:{nameWithOwner:repository,isPrivate:privateRepository,...(query.includes(' issues(')?{issues:connection}:query.includes(' pullRequests(')?{pullRequests:connection}:{})}}});
}
const httpResponse=(body,status=200,location='')=>`HTTP/2.0 ${status} ${status===200?'OK':'Response'}\r\n${location?`Location: ${location}\r\n`:''}Content-Type: application/json\r\n\r\n${body}`;

test('CLI sync uses fixed GraphQL read queries without exporting credentials',async()=>{
  const calls=[],fetchImpl=createGitHubCliFetch({repository:'example/town',execFileImpl:(file,args,options,callback)=>{
    calls.push({file,args,options});callback(null,httpResponse(reply(args)));
  }});
  assert.equal((await (await fetchImpl('https://api.github.com/repos/example/town',{signal:new AbortController().signal})).json()).private,false);
  assert.equal(calls[0].args[0],'api');assert.ok(calls[0].args.includes('--hostname'));assert.ok(calls[0].args.includes('github.com'));assert.ok(calls[0].args.includes('graphql'));
  assert.ok(calls[0].args.includes('--include'));
  assert.ok(calls[0].args.includes('owner=example'));assert.ok(calls[0].args.includes('name=town'));
  assert.match(calls[0].args.find(arg=>arg.startsWith('query=')),/^query=query\(/);
  assert.equal(calls[0].file,'gh');assert.equal(calls[0].options.maxBuffer,2*1024*1024);
  assert.equal(calls[0].options.env.GITHUB_TOKEN,undefined);assert.equal(calls[0].options.env.GH_TOKEN,undefined);
  for(const [url,options] of [
    ['https://api.github.com/repos/other/town',{}],['https://api.github.com/repos/example/town/git/refs',{}],
    ['https://api.github.com/repos/example/town',{method:'POST'}],['https://api.github.com/repos/example/town/issues?unknown=x',{}],
    ['https://api.github.com/repos/example/town/issues?page=1%3Bsecret',{}],['https://evil.invalid/repos/example/town',{}]
  ])await assert.rejects(fetchImpl(url,options),/github_cli_(read_target|query)_rejected/);
  assert.equal(calls.length,1);
});

test('CLI PR author maps immutable database ID and leaves missing or invalid IDs unavailable',async()=>{
  const pulls=[
    {number:19,title:'Clock',state:'OPEN',updatedAt:'2026-12-10T00:00:00Z',url:'https://github.com/example/town/pull/19',mergedAt:null,isDraft:false,headRefOid:'a'.repeat(40),baseRefName:'main',author:{login:'renamed-login',databaseId:731}},
    {number:20,title:'No ID',state:'OPEN',updatedAt:'2026-12-10T00:00:00Z',url:'https://github.com/example/town/pull/20',mergedAt:null,isDraft:false,headRefOid:'b'.repeat(40),baseRefName:'main',author:{login:'account-without-id',databaseId:null}},
    {number:21,title:'Invalid ID',state:'OPEN',updatedAt:'2026-12-10T00:00:00Z',url:'https://github.com/example/town/pull/21',mergedAt:null,isDraft:false,headRefOid:'c'.repeat(40),baseRefName:'main',author:{login:'account-with-invalid-id',databaseId:0}}
  ];
  const fetchImpl=createGitHubCliFetch({repository:'example/town',execFileImpl:(_file,args,_options,callback)=>{
    const query=args.find(value=>value.startsWith('query='));
    if(query.includes(' pullRequests(')){
      assert.match(query,/author\{login \.\.\. on User \{databaseId\}\}/);
      assert.doesNotMatch(query,/author\{login databaseId\}/);
    }
    callback(null,httpResponse(reply(args,{pulls})));
  }});
  const response=await fetchImpl('https://api.github.com/repos/example/town/pulls?per_page=100&page=1');
  const rows=await response.json();
  assert.deepEqual(rows.map(row=>row.user),[
    {login:'renamed-login',id:731},
    {login:'account-without-id',id:null},
    {login:'account-with-invalid-id',id:null}
  ]);
});

test('CLI failure, wrong repository and incomplete output preserve last complete town snapshot',async t=>{
  let failure=null;const calls=[];
  const fetchImpl=createGitHubCliFetch({repository:'example/town',execFileImpl:(_file,args,options,callback)=>{
    calls.push(args);assert.ok(options.signal);
    if(failure==='exit')return callback(Error('private CLI error output and secret'));
    if(failure==='json')return callback(null,httpResponse('{"truncated":'));
    const body=reply(args,{repository:failure==='repository'?'other/town':'example/town',privateRepository:failure==='private',hasNextPage:failure==='page',endCursor:'next'});
    const status=failure==='redirect'?'302 Found':failure==='http'?'403 Forbidden':'200 OK';
    callback(null,httpResponse(body,status==='200 OK'?200:Number(status.slice(0,3)),failure==='redirect'?'https://api.github.com/repos/other/town/issues':''));
  }});
  const f=await civicFixture({githubConstruction:{repository:'example/town',fetchImpl}});t.after(()=>f.close());
  const good=await f.world.construction.sync();assert.equal(good.sourceStatus,'synced');
  for(const mode of ['exit','json','repository','private','page','redirect','http']){
    failure=mode;const bad=await f.world.construction.sync();
    assert.equal(bad.sourceStatus,'unavailable');assert.deepEqual(bad.issues,good.issues);
    assert.equal(bad.error,mode==='exit'?'github_cli_read_failed':mode==='json'?'github_sync_failed':mode==='page'?'github_cli_page_invalid':['redirect','http'].includes(mode)?'github_cli_redirect_or_http_error':'github_cli_repository_mismatch');
    assert.equal(JSON.stringify(bad).includes('secret'),false);
  }
  assert.ok(calls.length>=5);
});

test('CLI cursor pagination is ordered, bounded and resets for each sync',async()=>{
  const calls=[],fetchImpl=createGitHubCliFetch({repository:'example/town',execFileImpl:(_file,args,_options,callback)=>{
    calls.push(args);const first=args.includes('cursor=null');
    callback(null,httpResponse(reply(args,{issues:first?Array.from({length:100},(_,i)=>({...issue,number:i+1})):[{...issue,number:101}],hasNextPage:first,endCursor:first?'cursor-first':null})));
  }});
  const endpoint='https://api.github.com/repos/example/town/issues?per_page=100&page=';
  await assert.rejects(fetchImpl(endpoint+'2'),/github_cli_page_missing/);
  assert.equal((await (await fetchImpl(endpoint+'1')).json()).length,100);
  assert.equal((await (await fetchImpl(endpoint+'2')).json())[0].number,101);
  assert.ok(calls[1].includes('cursor=cursor-first'));
  assert.deepEqual(await (await fetchImpl(endpoint+'3')).json(),[]);
  await fetchImpl(endpoint+'1');assert.ok(calls[2].includes('cursor=null'));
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
