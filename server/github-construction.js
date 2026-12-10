import { randomUUID } from 'node:crypto';
import { Fault } from './world.js';

const repositoryPattern=/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const validNumber=value=>Number.isSafeInteger(value)&&value>0;
const string=(value,max)=>typeof value==='string'?value.slice(0,max):'';
const retryCapMs=6*60*60*1000;

function retryDelay(response,now=Date.now()) {
  const retryAfter=response.headers.get('retry-after');
  const reset=response.headers.get('x-ratelimit-reset');
  const candidates=[];
  if(retryAfter!==null){
    const seconds=Number(retryAfter),date=Date.parse(retryAfter);
    if(Number.isFinite(seconds)&&seconds>=0)candidates.push(seconds*1000);
    else if(Number.isFinite(date))candidates.push(Math.max(0,date-now));
  }
  if(reset!==null){const epoch=Number(reset);if(Number.isFinite(epoch))candidates.push(Math.max(0,epoch*1000-now));}
  return candidates.length?Math.min(retryCapMs,Math.max(60_000,...candidates)):null;
}

// GitHub is the source of code collaboration, not evidence of town deployment or payment.
export class GitHubConstruction {
  constructor(world,{repository,token,fetchImpl=fetch,intervalMs=300000,timeoutMs=10000,maxPages=10}={}) {
    if(!repositoryPattern.test(repository||''))throw new Fault(500,'无效 GitHub 仓库配置');
    if(!Number.isSafeInteger(intervalMs)||intervalMs<60000||!Number.isSafeInteger(timeoutMs)||timeoutMs<1||timeoutMs>30000||!Number.isSafeInteger(maxPages)||maxPages<1||maxPages>10)throw new Fault(500,'无效 GitHub 同步配置');
    this.db=world.db;this.repository=repository;this.token=token;this.fetchImpl=fetchImpl;
    this.intervalMs=intervalMs;this.timeoutMs=timeoutMs;this.maxPages=maxPages;
    this.lockMs=Math.min(retryCapMs,timeoutMs*(1+2*maxPages)+60000);
    this.inFlight=null;this.controller=new AbortController();this.timer=null;this.closed=false;
    this.db.exec(`CREATE TABLE IF NOT EXISTS github_construction_snapshots(
      repository TEXT PRIMARY KEY,payload TEXT,checked_at TEXT,synced_at TEXT,error TEXT,
      retry_at TEXT,retry_count INTEGER NOT NULL DEFAULT 0,lock_owner TEXT,lock_until TEXT);
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try{
      const columns=new Set(this.db.prepare('PRAGMA table_info(github_construction_snapshots)').all().map(column=>column.name));
      for(const [name,type] of [['retry_at','TEXT'],['retry_count','INTEGER NOT NULL DEFAULT 0'],['lock_owner','TEXT'],['lock_until','TEXT']])if(!columns.has(name))this.db.exec(`ALTER TABLE github_construction_snapshots ADD COLUMN ${name} ${type}`);
      this.db.prepare('INSERT OR IGNORE INTO github_construction_snapshots(repository) VALUES(?)').run(repository);
      this.db.exec('COMMIT');
    }catch(error){this.db.exec('ROLLBACK');throw error;}
  }
  snapshot() {
    const row=this.db.prepare('SELECT * FROM github_construction_snapshots WHERE repository=?').get(this.repository);
    const data=row.payload?JSON.parse(row.payload):{issues:[],pullRequests:[]};
    return {enabled:true,repository:this.repository,url:`https://github.com/${this.repository}`,
      sourceStatus:row.error?'unavailable':row.synced_at?'synced':'pending',
      stale:!!row.error||!!row.synced_at&&Date.now()-Date.parse(row.synced_at)>this.intervalMs*2,
      checkedAt:row.checked_at,syncedAt:row.synced_at,error:row.error,retryAt:row.retry_at,...data,
      deploymentStatus:'not_tracked',rewardStatus:'not_linked'};
  }
  issueDetail(number) {
    if(!validNumber(number))throw new Fault(400,'无效 Issue 编号');
    const issue=this.snapshot().issues.find(item=>item.number===number);
    if(!issue)throw new Fault(404,'尚未同步此 Issue');
    return issue;
  }
  summary() {
    const state=this.snapshot();
    return {...state,issues:state.issues.map(({body,...issue})=>issue)};
  }
  async request(path,owner) {
    if(this.closed)throw Error('github_sync_closed');
    if(owner&&!this.db.prepare('SELECT 1 FROM github_construction_snapshots WHERE repository=? AND lock_owner=? AND lock_until>?').get(this.repository,owner,new Date().toISOString()))throw Error('github_sync_lease_lost');
    const endpoint=`https://api.github.com/repos/${this.repository}${path?`/${path}`:''}`;
    const response=await this.fetchImpl(endpoint,{
      headers:{Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28',
        'User-Agent':'noble-world-construction',...(this.token?{Authorization:`Bearer ${this.token}`}:{})},
      redirect:'error',signal:AbortSignal.any([this.controller.signal,AbortSignal.timeout(this.timeoutMs)])});
    if(!response.ok){
      const limited=response.status===429||response.status===403&&(response.headers.get('x-ratelimit-remaining')==='0'||response.headers.has('retry-after'));
      const delay=limited?retryDelay(response):null;
      await response.body?.cancel().catch(()=>{});
      const error=Error(`github_http_${response.status}`);
      if(limited){error.rateLimited=true;error.retryDelayMs=delay;}
      throw error;
    }
    if(!response.body)throw Error('github_empty_response');
    const reader=response.body.getReader(),chunks=[];let bytes=0;
    try{
      for(;;){const chunk=await reader.read();if(chunk.done)break;bytes+=chunk.value.byteLength;if(bytes>2*1024*1024)throw Error('github_response_limit');chunks.push(chunk.value);}
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }finally{await reader.cancel().catch(()=>{});}
  }
  async list(path,owner) {
    const rows=[];
    for(let page=1;page<=this.maxPages;page++){
      const batch=await this.request(`${path}&per_page=100&page=${page}`,owner);
      if(!Array.isArray(batch)||batch.length>100)throw Error('github_invalid_list');
      rows.push(...batch);
      if(batch.length<100)return rows;
    }
    throw Error('github_page_limit');
  }
  issue(row) {
    if(!validNumber(row.number)||!['open','closed'].includes(row.state)||typeof row.title!=='string'||!row.title.trim())throw Error('github_invalid_issue');
    return {number:row.number,title:string(row.title,300),body:string(row.body,20000),state:row.state,
      url:`https://github.com/${this.repository}/issues/${row.number}`,
      author:string(row.user?.login,100),assignees:(row.assignees||[]).map(p=>string(p.login,100)).slice(0,20),
      labels:(row.labels||[]).map(label=>string(typeof label==='string'?label:label.name,100)).slice(0,30),
      updatedAt:string(row.updated_at,40)};
  }
  pullRequest(row) {
    if(!validNumber(row.number)||!['open','closed'].includes(row.state)||typeof row.title!=='string'||!row.title.trim()||typeof row.head?.sha!=='string'||!/^[a-f0-9]{40}$/.test(row.head.sha)||typeof row.base?.ref!=='string')throw Error('github_invalid_pull_request');
    return {number:row.number,title:string(row.title,300),state:row.merged_at?'merged':row.state,
      url:`https://github.com/${this.repository}/pull/${row.number}`,author:string(row.user?.login,100),
      headSha:row.head.sha,baseBranch:string(row.base.ref,200),draft:row.draft===true,
      mergedAt:row.merged_at?string(row.merged_at,40):null,updatedAt:string(row.updated_at,40),
      checksStatus:'not_loaded',reviewStatus:'not_loaded',deploymentStatus:'not_tracked',rewardStatus:'not_linked'};
  }
  sync() {
    if(this.closed)return Promise.reject(Error('github_sync_closed'));
    if(this.inFlight)return this.inFlight;
    let owner=null;
    this.inFlight=(async()=>{
      owner=randomUUID();const now=Date.now(),nowIso=new Date(now).toISOString();
      const state=this.db.prepare('SELECT retry_at,lock_until FROM github_construction_snapshots WHERE repository=?').get(this.repository);
      if(state.retry_at&&Date.parse(state.retry_at)>now)return this.snapshot();
      const acquired=this.db.prepare(`UPDATE github_construction_snapshots SET lock_owner=?,lock_until=?
        WHERE repository=? AND (lock_until IS NULL OR lock_until<=?) AND (retry_at IS NULL OR retry_at<=?)`).run(owner,new Date(now+this.lockMs).toISOString(),this.repository,nowIso,nowIso);
      if(!acquired.changes)return this.snapshot();
      const checkedAt=new Date().toISOString();
      try{
        const repository=await this.request('',owner);
        if(repository.private!==false||repository.full_name?.toLowerCase()!==this.repository.toLowerCase())throw Error('github_public_repository_required');
        // Stop the whole read chain on a limit; no sibling pagination may outlive the lease.
        const issues=await this.list('issues?state=all&sort=updated&direction=desc',owner);
        const pulls=await this.list('pulls?state=all&sort=updated&direction=desc',owner);
        const dedupe=rows=>[...new Map(rows.map(row=>[row.number,row])).values()];
        const payload={issues:dedupe(issues.filter(row=>!row.pull_request).map(row=>this.issue(row))),pullRequests:dedupe(pulls.map(row=>this.pullRequest(row)))};
        if(this.closed)return;
        this.db.prepare(`UPDATE github_construction_snapshots SET payload=?,checked_at=?,synced_at=?,error=NULL,
          retry_at=NULL,retry_count=0,lock_owner=NULL,lock_until=NULL WHERE repository=? AND lock_owner=? AND lock_until>?`).run(JSON.stringify(payload),checkedAt,new Date().toISOString(),this.repository,owner,new Date().toISOString());
      }catch(error){
        if(this.closed)return;
        const code=/^github_[a-z0-9_]+$/.test(error.message)?error.message:'github_sync_failed';
        const row=this.db.prepare('SELECT retry_count FROM github_construction_snapshots WHERE repository=? AND lock_owner=? AND lock_until>?').get(this.repository,owner,new Date().toISOString());
        if(!row)return this.snapshot();
        const retryCount=error.rateLimited?Math.min(row.retry_count+1,10):0;
        const delay=error.rateLimited?(error.retryDelayMs??Math.min(retryCapMs,60_000*2**(retryCount-1))):null;
        this.db.prepare(`UPDATE github_construction_snapshots SET checked_at=?,error=?,retry_at=?,retry_count=?,
          lock_owner=NULL,lock_until=NULL WHERE repository=? AND lock_owner=? AND lock_until>?`).run(checkedAt,code,delay===null?null:new Date(Date.now()+delay).toISOString(),retryCount,this.repository,owner,new Date().toISOString());
      }
      return this.snapshot();
    })().finally(()=>{
      if(owner&&!this.closed)this.db.prepare('UPDATE github_construction_snapshots SET lock_owner=NULL,lock_until=NULL WHERE repository=? AND lock_owner=?').run(this.repository,owner);
      this.inFlight=null;
    });
    return this.inFlight;
  }
  start() {
    if(this.timer||this.closed)return;
    this.sync();this.timer=setInterval(()=>this.sync(),this.intervalMs);this.timer.unref();
  }
  close() {this.closed=true;clearInterval(this.timer);this.timer=null;this.controller.abort();}
}
