import { lstatSync,mkdirSync,readFileSync,realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createGitHubRestClient,createResidentGitHubWork } from './resident-github-work.js';
import { createResidentGitHubHandler } from './resident-github-handler.js';
import { createGitHubTownClient } from './resident-github-town.js';
import { workStore } from './resident-work-store.js';
import { DatabaseSync } from 'node:sqlite';
import { chmodSync } from 'node:fs';
import { parseArgs } from 'node:util';

function readPrivate(path){const stat=lstatSync(path);if(!stat.isFile()||(stat.mode&0o077))throw Error('protected_config_required');return JSON.parse(readFileSync(path,'utf8'));}

export async function startResidentGitHubAgent(configPath=process.env.TOWN_GITHUB_WORK_CONFIG,{once=false}={}){
  if(!configPath)throw Error('github_work_config_required');const configFile=resolve(configPath),meta=lstatSync(configFile);
  if(!meta.isFile()||(meta.mode&0o077))throw Error('protected_github_work_config_required');
  const config=JSON.parse(readFileSync(configFile,'utf8'));
  const deliveryMode=config.deliveryMode??'github';
  if(!['github','local'].includes(deliveryMode)||config.schema!==1||typeof config.repository!=='string'||deliveryMode==='github'&&(typeof config.headRepository!=='string'||typeof config.expectedLogin!=='string')||typeof config.residentId!=='string'||typeof config.repositoryPath!=='string'||typeof config.workDirectory!=='string'||typeof config.stateFile!=='string'||typeof config.modelExecutable!=='string')throw Error('invalid_github_work_config');
  const workDirectory=resolve(config.workDirectory);mkdirSync(workDirectory,{recursive:true,mode:0o700});const workStat=lstatSync(workDirectory);if(!workStat.isDirectory()||(workStat.mode&0o077))throw Error('protected_github_work_directory_required');
  if(!Number.isSafeInteger(config.intervalMs)||config.intervalMs<1000)throw Error('invalid_github_work_interval');
  config.repositoryPath=realpathSync(config.repositoryPath);config.workDirectory=workDirectory;
  const credentials=readPrivate(config.townCredentialFile);
  if(credentials.id!==config.residentId)throw Error('town_identity_mismatch');
  const town=createGitHubTownClient({baseUrl:config.townUrl||'http://127.0.0.1:4317',credentials,repository:config.repository});
  let store,lock,worker;const controller=new AbortController();
  const stop=()=>{controller.abort();worker?.stop();};process.once('SIGINT',stop);process.once('SIGTERM',stop);
  try{
    store=workStore(config.stateFile,deliveryMode==='local'?`${config.repository}:local:${config.residentId}`:`${config.repository}:${config.headRepository}:${config.expectedLogin}:${config.residentId}`);
    const lockPath=`${config.stateFile}.lock.sqlite`;try{const stat=lstatSync(lockPath);if(!stat.isFile()||(stat.mode&0o077))throw Error('protected_lock_required');}catch(error){if(error.code!=='ENOENT')throw error;}
    lock=new DatabaseSync(lockPath);chmodSync(lockPath,0o600);lock.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
    const selectionDirectory=resolve(workDirectory,'selection');mkdirSync(selectionDirectory,{recursive:true,mode:0o700});
    const handler=createResidentGitHubHandler({executable:config.modelExecutable,selectionDirectory,modelSettingsFile:config.modelSettingsFile??null,biography:config.biography||'',timeoutMs:config.timeoutMs||90000});
    const github=createGitHubRestClient({repository:config.repository,headRepository:config.headRepository||config.repository,token:deliveryMode==='github'?process.env.GITHUB_TOKEN:undefined});
    const beforeWork=deliveryMode==='github'?async()=>{
      const identity=await github.verifyAccess(config.expectedLogin);
      const bound=await town.verifyIdentity(config.expectedLogin);
      if(identity.githubId!==bound.github_id)throw Object.assign(Error('github_town_identity_mismatch'),{code:'github_town_identity_mismatch'});
      console.log(JSON.stringify({state:'github_identity_verified',...identity}));
    }:null;
    worker=createResidentGitHubWork({repositoryPath:config.repositoryPath,baseBranch:config.baseBranch||'main',workDirectory,residentId:config.residentId,github,handler,store,town,beforeWork,deliveryMode,artifactDirectory:config.artifactDirectory||workDirectory,checks:config.checks||[],dailyGenerationLimit:config.dailyGenerationLimit||10,onState:state=>console.log(JSON.stringify(state))});
    if(once)return await worker.step();
    while(!controller.signal.aborted){
      try{await worker.step();}catch(error){console.log(JSON.stringify({state:'error',code:/^[a-z0-9_]+$/.test(error.code||'')?error.code:'github_work_failed'}));}
      if(!controller.signal.aborted)await delay(config.intervalMs,undefined,{signal:controller.signal}).catch(error=>{if(!controller.signal.aborted)throw error;});
    }
  }finally{worker?.stop();lock?.close();store?.close();process.off('SIGINT',stop);process.off('SIGTERM',stop);}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
  Promise.resolve().then(()=>{
    const {values}=parseArgs({options:{once:{type:'boolean',default:false}},strict:true});
    return startResidentGitHubAgent(undefined,{once:values.once});
  }).catch(error=>{console.error(JSON.stringify({state:'stopped',code:/^[a-z0-9_]+$/.test(error.code||'')?error.code:'github_work_start_failed'}));process.exitCode=1;});
}
