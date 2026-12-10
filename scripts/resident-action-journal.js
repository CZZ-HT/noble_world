import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {lstatSync,openSync,closeSync} from 'node:fs';
import {isAbsolute,dirname} from 'node:path';

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const tools=new Set(['town_github_identity_challenge','town_github_identity_verify','town_reply','town_contact','town_send_remote','town_profile','town_propose_task','town_claim_task','town_release_task','town_report_work','town_report_task_work']);
const actionEnums={town_contact:new Set(['request','accept','reject','defer']),town_report_work:new Set(['selected','working','uncertain','submitted','paused'])};
const repositoryName=value=>typeof value==='string'&&/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value)?value:null;
function receiptMetadata(value){
  const result={};
  for(const key of ['id','input','challengeId'])if(typeof value?.[key]==='string'&&uuid.test(value[key]))result[key]=value[key];
  for(const key of ['seq','delivered'])if(Number.isSafeInteger(value?.[key])&&value[key]>=0)result[key]=value[key];
  if(Number.isSafeInteger(value?.github_id)&&value.github_id>0)result.github_id=value.github_id;
  if(typeof value?.login==='string'&&/^[A-Za-z0-9-]{1,39}$/.test(value.login))result.login=value.login;
  if(typeof value?.gist==='string'&&/^[a-f0-9]{32}$/.test(value.gist))result.gist=value.gist;
  if(typeof value?.bound==='boolean')result.bound=value.bound;
  const repository=repositoryName(value?.repository);
  if(repository)result.repository=repository;
  if(Number.isSafeInteger(value?.issue)&&value.issue>0)result.issue=value.issue;
  if(actionEnums.town_report_work.has(value?.state))result.state=value.state;
  const pullNumber=value?.pullNumber??value?.pull_number,pullUrl=value?.pullUrl??value?.pull_url;
  if(Number.isSafeInteger(pullNumber)&&pullNumber>0)result.pullNumber=pullNumber;
  if(typeof pullUrl==='string'&&/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*$/.test(pullUrl))result.pullUrl=pullUrl;
  return result;
}
function targetMetadata(tool,args){
  const target={};
  for(const key of ['residentId','taskId','messageId','requestId'])if(typeof args?.[key]==='string'&&(uuid.test(args[key])||key==='taskId'&&args[key]==='build-world'))target[key]=args[key];
  if(tool==='town_contact'&&actionEnums.town_contact.has(args?.action))target.action=args.action;
  if(typeof args?.challengeId==='string'&&uuid.test(args.challengeId))target.challengeId=args.challengeId;
  if(typeof args?.gistId==='string'&&/^[a-f0-9]{32}$/.test(args.gistId))target.gistId=args.gistId;
  if(typeof args?.login==='string'&&/^[A-Za-z0-9-]{1,39}$/.test(args.login))target.login=args.login;
  const repository=repositoryName(args?.repository);
  if(repository)target.repository=repository;
  if(Number.isSafeInteger(args?.issue)&&args.issue>0)target.issue=args.issue;
  if(actionEnums.town_report_work.has(args?.state))target.state=args.state;
  if(Number.isSafeInteger(args?.pullNumber)&&args.pullNumber>0)target.pullNumber=args.pullNumber;
  if(typeof args?.pullUrl==='string'&&/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9]\d*$/.test(args.pullUrl))target.pullUrl=args.pullUrl;
  return target;
}

export function openActionJournal(path,identity){
  if(!isAbsolute(path)||typeof identity!=='string'||!identity)throw Error('protected_action_journal_required');
  const parent=lstatSync(dirname(path));
  if(!parent.isDirectory()||(parent.mode&0o077))throw Error('protected_action_journal_required');
  try{const stat=lstatSync(path);if(!stat.isFile()||(stat.mode&0o077))throw Error('protected_action_journal_required');}
  catch(error){if(error.code!=='ENOENT')throw error;closeSync(openSync(path,'wx',0o600));}
  const db=new DatabaseSync(path);
  try{
    db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS action_identity(value TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS action_events(seq INTEGER PRIMARY KEY,action TEXT NOT NULL,run TEXT NOT NULL,tool TEXT NOT NULL,state TEXT NOT NULL,target TEXT NOT NULL,receipt TEXT,created TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS action_events_run ON action_events(run,seq);
      CREATE TRIGGER IF NOT EXISTS action_events_no_update BEFORE UPDATE ON action_events BEGIN SELECT RAISE(ABORT,'append-only action events'); END;
      CREATE TRIGGER IF NOT EXISTS action_events_no_delete BEFORE DELETE ON action_events BEGIN SELECT RAISE(ABORT,'append-only action events'); END;`);
    db.exec('BEGIN IMMEDIATE');
    const existing=db.prepare('SELECT value FROM action_identity').get();
    if(existing&&existing.value!==identity)throw Error('action_identity_mismatch');
    db.prepare('INSERT OR IGNORE INTO action_identity VALUES(?)').run(identity);
    db.exec('COMMIT');
  }catch(error){db.close();throw error;}
  let pending=0,closing=false,closed=false;
  const finishClose=()=>{if(closing&&!pending&&!closed){closed=true;db.close();}};
  const append=(action,run,tool,state,target,receipt=null)=>db.prepare('INSERT INTO action_events(action,run,tool,state,target,receipt,created) VALUES(?,?,?,?,?,?,?)').run(action,run,tool,state,JSON.stringify(target),receipt===null?null:JSON.stringify(receipt),new Date().toISOString());
  const begin=(run,tool,args)=>{
    if(closing)throw Error('action_journal_closed');
    if(typeof run!=='string'||!run||run.length>200||!tools.has(tool))throw Error('invalid_action_context');
    const action=randomUUID(),target=targetMetadata(tool,args);append(action,run,tool,'started',target);return {action,run,tool,target};
  };
  return {
    begin,
    list:run=>db.prepare('SELECT * FROM action_events WHERE run=? ORDER BY seq').all(run).map(row=>({...row,target:JSON.parse(row.target),receipt:row.receipt===null?null:JSON.parse(row.receipt)})),
    async track(run,tool,args,operation){
      const entry=begin(run,tool,args);
      pending++;
      try{
        let result;
        try{result=await operation();}
        catch(error){append(entry.action,run,tool,'unknown',entry.target);throw error;}
        // Failure to persist a successful HTTP response still leaves a started marker.
        append(entry.action,run,tool,'succeeded',entry.target,receiptMetadata(result));
        return result;
      }finally{pending--;finishClose();}
    },
    close:()=>{closing=true;finishClose();}
  };
}
