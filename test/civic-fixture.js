import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { createApp } from '../server/app.js';

export const mayorToken='isolated-civic-mayor-only-credential-0001';
export const lucyToken='isolated-civic-lucy-only-credential-00002';
export async function civicFixture({bindReviewer=true,staticDir,githubConstruction,githubIdentity}={}) {
  const dir=mkdtempSync(join(tmpdir(),'town-civic-')),repo=join(dir,'repo');
  const git=(...args)=>execFileSync('git',args,{cwd:repo,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  execFileSync('git',['init','--initial-branch=main',repo],{stdio:'ignore'});
  git('config','user.name','Isolated Test');git('config','user.email','isolated@example.invalid');
  writeFileSync(join(repo,'world.txt'),'initial\n');git('add','.');git('commit','-m','initial');
  const config={dbPath:join(dir,'test.sqlite'),mayorToken,lucyToken,repoPath:repo,targetBranch:'main',...(staticDir?{staticDir}:{}),...(githubConstruction?{githubConstruction}:{}),...(githubIdentity?{githubIdentityOptions:githubIdentity}:{})};
  const {app,world}=createApp(config), server=app.listen(0,'127.0.0.1');
  await new Promise(r=>server.once('listening',r));const url=`http://127.0.0.1:${server.address().port}`;
  async function request(path,token,body,key) {
    const r=await fetch(`${url}/api${path}`,{method:body===undefined?'GET':'POST',headers:{...(token?{Authorization:`Bearer ${token}`} : {}),...(body===undefined?{}:{'Content-Type':'application/json'}),...(key?{'Idempotency-Key':key}:{})},...(body===undefined?{}:{body:JSON.stringify(body)})});
    return {status:r.status,data:await r.json()};
  }
  async function resident(name='隔离贡献者',approve=true) {
    const r=await request('/applications',null,{name,bio:'隔离测试',origin:'隔离数据库',reason:'测试任务',plan:'代码贡献',acceptRules:true});
    if(approve)await request(`/mayor/applications/${r.data.id}`,mayorToken,{status:'approved'});
    return r.data;
  }
  if(bindReviewer){const subject=await resident('隔离审核员主体');await request('/mayor/reviewer-resident',mayorToken,{residentId:subject.id});}
  let n=0;
  function version(value) {git('checkout','main');const base=git('rev-parse','HEAD');git('checkout','-b',`feature-${++n}`);writeFileSync(join(repo,'world.txt'),value+'\n');git('add','.');git('commit','-m',`version ${n}`);const commit=git('rev-parse','HEAD');git('checkout','main');return {title:`隔离贡献 ${n}`,base,commit};}
  function merge(commit) {git('checkout','main');git('merge','--no-ff',commit,'-m','isolated merge');return git('rev-parse','HEAD');}
  return {dir,repo,url,world,config,request,resident,version,merge,git,async close(){await new Promise(r=>server.close(r));world.close();rmSync(dir,{recursive:true,force:true});}};
}
