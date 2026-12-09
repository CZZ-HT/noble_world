import { DatabaseSync } from 'node:sqlite';
import { mkdirSync,chmodSync,lstatSync } from 'node:fs';
import { dirname,resolve,join } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';

function protectedDatabase(path) {
  path=resolve(path);mkdirSync(dirname(path),{recursive:true,mode:0o700});
  try{if(!lstatSync(path).isFile())throw Error('protected_state_required');}catch(error){if(error.code!=='ENOENT')throw error;}
  const db=new DatabaseSync(path);chmodSync(path,0o600);return db;
}
export function residentLock(identity) {
  const name=createHash('sha256').update(identity).digest('hex');
  const db=protectedDatabase(join(homedir(),'.local/share/digital-town/runtime-locks',`${name}.sqlite`));
  try{db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');}catch{db.close();throw Error('resident_already_running');}
  return {close:()=>db.close()};
}
export function decisionStore(path,identity) {
  const db=protectedDatabase(path);
  db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS identity(value TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS decisions(id TEXT PRIMARY KEY,seq INTEGER,kind TEXT,content TEXT,receipt TEXT);');
  const existing=db.prepare('SELECT value FROM identity').get();
  if(existing&&existing.value!==identity){db.close();throw Error('decision_identity_mismatch');}
  db.prepare('INSERT OR IGNORE INTO identity VALUES(?)').run(identity);
  return {
    get:id=>db.prepare('SELECT * FROM decisions WHERE id=?').get(id),
    save:(id,seq,kind,content=null,receipt=null)=>db.prepare('INSERT INTO decisions VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,content=excluded.content,receipt=excluded.receipt').run(id,seq,kind,content,receipt),
    close:()=>db.close()
  };
}
