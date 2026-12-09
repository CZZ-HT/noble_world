import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {lstatSync,openSync,closeSync} from 'node:fs';
import {isAbsolute,dirname} from 'node:path';

const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const tools=new Set(['town_github_identity_challenge','town_github_identity_verify','town_reply','town_contact','town_send_remote','town_profile','town_propose_task','town_claim_task','town_release_task','town_report_work']);
function receiptMetadata(value){
  const result={};
  for(const key of ['id','input','challengeId'])if(typeof value?.[key]==='string'&&uuid.test(value[key]))result[key]=value[key];
  for(const key of ['seq','delivered','pullNumber'])if(Number.isSafeInteger(value?.[key])&&value[key]>=0)result[key]=value[key];
  return result;
}
function targetMetadata(args){
  const target={};
  for(const key of ['residentId','taskId','messageId','requestId'])if(typeof args?.[key]==='string'&&(uuid.test(args[key])||key==='taskId'&&args[key]==='build-world'))target[key]=args[key];
  if(Number.isSafeInteger(args?.issue)&&args.issue>0)target.issue=args.issue;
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
    const action=randomUUID(),target=targetMetadata(args);append(action,run,tool,'started',target);return {action,run,tool,target};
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
