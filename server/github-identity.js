import { randomBytes,randomUUID } from 'node:crypto';
import { Fault } from './world.js';

const ensure=(ok,status,message)=>{if(!ok)throw new Fault(status,message);};
const loginPattern=/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const gistPattern=/^[a-f0-9]{32}$/;

export class GitHubIdentity {
  constructor(world,{fetchImpl=fetch,clock=()=>Date.now(),ttlMs=600000}={}){
    ensure(Number.isSafeInteger(ttlMs)&&ttlMs>0&&ttlMs<=600000,500,'身份挑战时限无效');
    this.world=world;this.db=world.db;this.fetchImpl=fetchImpl;this.clock=clock;this.ttlMs=ttlMs;
    this.controller=new AbortController();this.inFlight=new Set();
    this.db.exec(`CREATE TABLE IF NOT EXISTS github_identity_challenges(id TEXT PRIMARY KEY,person TEXT NOT NULL REFERENCES people(id),nonce TEXT NOT NULL UNIQUE,expires INTEGER NOT NULL,created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS github_resident_identity(person TEXT PRIMARY KEY REFERENCES people(id),login TEXT NOT NULL UNIQUE,github_id INTEGER NOT NULL UNIQUE,gist TEXT NOT NULL UNIQUE,bound TEXT NOT NULL);`);
    const columns=new Set(this.db.prepare('PRAGMA table_info(github_identity_challenges)').all().map(column=>column.name));
    for(const [name,type] of [['used_gist','TEXT'],['used_login','TEXT'],['used_github_id','INTEGER']])if(!columns.has(name))this.db.exec(`ALTER TABLE github_identity_challenges ADD COLUMN ${name} ${type}`);
  }
  current(person){
    this.world.approved(person);ensure(person.role==='resident',403,'仅居民本人可查看GitHub账户绑定');
    const row=this.db.prepare('SELECT login,github_id,gist,bound FROM github_resident_identity WHERE person=?').get(person.id);
    return row?{login:row.login,github_id:row.github_id,gist:row.gist,boundAt:row.bound,bound:true}:{login:null,github_id:null,gist:null,boundAt:null,bound:false};
  }
  challenge(person){
    this.world.approved(person);ensure(person.role==='resident',403,'仅已批准居民可绑定GitHub账户');
    const since=new Date(this.clock()-this.ttlMs).toISOString();
    const recent=this.db.prepare('SELECT count(*) n FROM github_identity_challenges WHERE person=? AND created>?').get(person.id,since).n;
    ensure(recent<3,429,'身份绑定挑战过于频繁');
    const nonce=`noble-world:${randomBytes(32).toString('base64url')}`,id=randomUUID(),now=this.clock();
    this.db.prepare('INSERT INTO github_identity_challenges(id,person,nonce,expires,created) VALUES(?,?,?,?,?)').run(id,person.id,nonce,now+this.ttlMs,new Date(now).toISOString());
    return {id,nonce,expiresAt:now+this.ttlMs,instructions:'在你本人GitHub账户创建公开Gist，文件名必须为 noble-world-identity.txt，文件内容只写此随机值；然后提交Gist编号进行验证。不要把镇内凭据放入Gist。'};
  }
  async verify(person,data){
    this.world.approved(person);ensure(person.role==='resident',403,'仅已批准居民可绑定GitHub账户');
    ensure(data&&Object.keys(data).length===3&&typeof data.challengeId==='string'&&typeof data.login==='string'&&typeof data.gistId==='string',400,'需要挑战编号、GitHub用户名和Gist编号');
    ensure(loginPattern.test(data.login)&&gistPattern.test(data.gistId),400,'GitHub身份格式无效');
    const challenge=this.db.prepare('SELECT * FROM github_identity_challenges WHERE id=? AND person=?').get(data.challengeId,person.id);
    if(challenge?.used_gist){
      const bound=this.current(person);
      ensure(challenge.used_gist===data.gistId&&(challenge.used_login||bound.login)?.toLowerCase()===data.login.toLowerCase()&&(!challenge.used_github_id||challenge.used_github_id===bound.github_id),409,'身份挑战已用于其他绑定');
      return bound;
    }
    ensure(challenge&&challenge.expires>this.clock(),409,'身份挑战不存在或已过期');
    ensure(!this.inFlight.has(person.id),429,'本人身份验证正在进行');
    this.inFlight.add(person.id);
    let gist;
    try{
      const response=await this.fetchImpl(`https://api.github.com/gists/${data.gistId}`,{headers:{Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'noble-world-github-identity'},redirect:'error',signal:AbortSignal.any([this.controller.signal,AbortSignal.timeout(8000)])});
      if(!response.ok){await response.body?.cancel();if(response.status===404)throw new Fault(400,'公开身份Gist不存在');throw new Fault(503,'GitHub身份验证暂不可用');}
      ensure(response.body,503,'GitHub身份验证响应缺失');
      const reader=response.body.getReader(),chunks=[];let bytes=0;
      try{for(;;){const part=await reader.read();if(part.done)break;bytes+=part.value.byteLength;ensure(bytes<=1024*1024,503,'GitHub身份验证响应过大');chunks.push(part.value);}}
      finally{await reader.cancel().catch(()=>{});}
      gist=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    }catch(error){if(error instanceof Fault)throw error;throw new Fault(503,'GitHub身份验证暂不可用');}
    finally{this.inFlight.delete(person.id);}
    ensure(!this.controller.signal.aborted,503,'GitHub身份验证已停止');
    ensure(gist?.id===data.gistId&&gist.public===true&&gist.owner?.login?.toLowerCase()===data.login.toLowerCase()&&Number.isSafeInteger(gist.owner?.id)&&gist.owner.id>0,403,'Gist必须由声明的GitHub账户公开发布');
    ensure(gist.files?.['noble-world-identity.txt']?.truncated!==true&&gist.files?.['noble-world-identity.txt']?.content===challenge.nonce,403,'Gist挑战内容不匹配');
    try{return this.world.transaction(()=>{
      const currentPerson=this.world.person(person.id);
      ensure(currentPerson?.role==='resident'&&currentPerson.status==='approved',403,'居民身份不可用');
      const currentChallenge=this.db.prepare('SELECT * FROM github_identity_challenges WHERE id=? AND person=?').get(data.challengeId,person.id);
      ensure(currentChallenge&&!currentChallenge.used_gist&&currentChallenge.expires>this.clock()&&currentChallenge.nonce===challenge.nonce,409,'身份挑战不存在或已过期');
      const existing=this.db.prepare('SELECT login,github_id,gist,bound FROM github_resident_identity WHERE person=?').get(person.id);
      ensure(!existing||existing.github_id===gist.owner.id,409,'居民已绑定另一个GitHub账户，不能更换身份');
      ensure(!this.db.prepare('SELECT 1 FROM github_resident_identity WHERE person<>? AND (github_id=? OR lower(login)=lower(?) OR gist=?)').get(person.id,gist.owner.id,gist.owner.login,data.gistId),409,'GitHub账户已绑定其他居民');
      if(!existing)this.db.prepare('INSERT INTO github_resident_identity VALUES(?,?,?,?,?)').run(person.id,gist.owner.login,gist.owner.id,data.gistId,new Date(this.clock()).toISOString());
      else this.db.prepare('UPDATE github_resident_identity SET login=?,gist=? WHERE person=?').run(gist.owner.login,data.gistId,person.id);
      this.db.prepare('UPDATE github_identity_challenges SET used_gist=?,used_login=?,used_github_id=? WHERE id=? AND person=?').run(data.gistId,data.login,gist.owner.id,challenge.id,person.id);
      this.db.prepare('DELETE FROM github_identity_challenges WHERE person=? AND expires<=? AND used_gist IS NULL').run(person.id,this.clock());
      if(!existing)this.world.log(person.id,'github.identity.bound');return this.current(person);
    });}catch(error){if(error instanceof Fault)throw error;throw new Fault(409,'GitHub账户可能已绑定到其他居民');}
  }
  close(){this.controller.abort();}
}
