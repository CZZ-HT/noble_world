import { openSync,closeSync,readFileSync,writeFileSync,renameSync,mkdirSync,fsyncSync,lstatSync,chmodSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { dirname,resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { connectMessages } from '../src/message-stream.js';
import { startResidentAgent } from './resident-agent.js';
import { createModuleHandler } from './resident-handler.js';
import { decisionStore,residentLock } from './resident-agent-store.js';

export function fileCursor(path,identity) {
  path=resolve(path);mkdirSync(dirname(path),{recursive:true,mode:0o700});
  // An OS-backed SQLite transaction releases the consumer lock even on SIGKILL.
  const lock=new DatabaseSync(`${path}.lock.sqlite`);chmodSync(`${path}.lock.sqlite`,0o600);
  try{lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');}catch(e){lock.close();throw e;}
  return {
    async load(){
      let data;try{data=JSON.parse(readFileSync(path,'utf8'));}catch(e){if(e.code==='ENOENT')return 0;throw e;}
      if(data.identity!==identity||!Number.isSafeInteger(data.seq)||data.seq<0)throw new Error('cursor_identity_mismatch');
      return data.seq;
    },
    async save(seq){
      const temp=`${path}.${process.pid}.tmp`,out=openSync(temp,'w',0o600);
      try{writeFileSync(out,JSON.stringify({identity,seq}));fsyncSync(out);}finally{closeSync(out);}
      renameSync(temp,path);const dir=openSync(dirname(path),'r');try{fsyncSync(dir);}finally{closeSync(dir);}
    },
    close(){lock.exec('ROLLBACK');lock.close();}
  };
}

async function main(){
  if(process.argv.includes('--help')){console.log('本机居民运行时：TOWN_CREDENTIAL_FILE、TOWN_CURSOR_FILE、TOWN_HANDLER 为必填；TOWN_URL 默认 http://127.0.0.1:4317。使用 --agent 运行本人处理器并控制身体；处理器模块须显式导出 ready?(context)、onMessage(message, context)，仅受信任操作者注册。');return;}
  const {TOWN_CREDENTIAL_FILE,TOWN_CURSOR_FILE,TOWN_HANDLER}=process.env;
  if(!TOWN_CREDENTIAL_FILE||!TOWN_CURSOR_FILE||!TOWN_HANDLER)throw new Error('configuration_required');
  const meta=lstatSync(TOWN_CREDENTIAL_FILE);
  if(!meta.isFile()||(meta.mode&0o077))throw new Error('protected_credential_required');
  const {token,id}=JSON.parse(readFileSync(TOWN_CREDENTIAL_FILE,'utf8'));
  const base=new URL(process.env.TOWN_URL||'http://127.0.0.1:4317');
  if(base.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(base.hostname)||base.username||base.password)throw new Error('loopback_required');
  const response=await fetch(new URL('/api/me',base),{headers:{Authorization:`Bearer ${token}`},redirect:'error',signal:AbortSignal.timeout(10000)});
  if(!response.ok)throw new Error('identity_rejected');
  const me=await response.json();if(me.id!==id)throw new Error('identity_rejected');
  const handlerPath=resolve(TOWN_HANDLER),agent=process.argv.includes('--agent');
  if(!agent&&me.status!=='approved')throw new Error('identity_not_approved');
  if(agent){
    const identity=`${base.origin}:${id}`,lock=residentLock(identity);
    let store,decisions,handler,runtime;
    const stop=()=>runtime?.stop();process.once('SIGINT',stop);process.once('SIGTERM',stop);
    try {
      store=fileCursor(TOWN_CURSOR_FILE,identity);decisions=decisionStore(`${TOWN_CURSOR_FILE}.decisions.sqlite`,identity);handler=createModuleHandler(handlerPath,{synthetic:process.argv.includes('--synthetic')});
      runtime=startResidentAgent({baseUrl:base.origin,credentials:{id,token},cursorStore:store,decisions,handler,synthetic:process.argv.includes('--synthetic'),handlerTimeoutMs:Number(process.env.TOWN_HANDLER_TIMEOUT_MS||20000),onState:state=>console.log(JSON.stringify(state))});
      await runtime.done;
    } finally {await runtime?.stop();await handler?.close();decisions?.close();store?.close();lock.close();process.off('SIGINT',stop);process.off('SIGTERM',stop);}
    return;
  }
  const {onMessage}=await import(pathToFileURL(handlerPath));
  if(typeof onMessage!=='function')throw new Error('handler_required');
  const store=fileCursor(TOWN_CURSOR_FILE,`${base.origin}:${me.id}`);
  const connector=connectMessages({baseUrl:base.origin,token,cursorStore:store,onMessage,onState:state=>console.log(JSON.stringify({layer:'connector',state}))});
  const stop=()=>connector.stop();process.once('SIGINT',stop);process.once('SIGTERM',stop);
  try{await connector.done;}finally{store.close();process.off('SIGINT',stop);process.off('SIGTERM',stop);}
}
if(process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href)main().catch(()=>{console.error('居民连接器停止：请检查凭据权限、身份、游标锁及受信任处理器配置。');process.exitCode=1;});
