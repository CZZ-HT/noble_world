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
  db.exec(`PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS identity(value TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS decisions(id TEXT PRIMARY KEY,seq INTEGER,kind TEXT,content TEXT,receipt TEXT);
    CREATE TABLE IF NOT EXISTS decision_recoveries(seq INTEGER PRIMARY KEY,id TEXT NOT NULL,original TEXT NOT NULL,note TEXT NOT NULL,created TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS decision_recoveries_no_update BEFORE UPDATE ON decision_recoveries BEGIN SELECT RAISE(ABORT,'append-only recovery'); END;
    CREATE TRIGGER IF NOT EXISTS decision_recoveries_no_delete BEFORE DELETE ON decision_recoveries BEGIN SELECT RAISE(ABORT,'append-only recovery'); END;
  `);
  const existing=db.prepare('SELECT value FROM identity').get();
  if(existing&&existing.value!==identity){db.close();throw Error('decision_identity_mismatch');}
  db.prepare('INSERT OR IGNORE INTO identity VALUES(?)').run(identity);
  return {
    get:id=>db.prepare('SELECT * FROM decisions WHERE id=?').get(id),
    save:(id,seq,kind,content=null,receipt=null)=>db.prepare('INSERT INTO decisions VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,content=excluded.content,receipt=excluded.receipt').run(id,seq,kind,content,receipt),
    quarantineAutonomy(id,note){
      if(!id.startsWith('autonomy:')||typeof note!=='string'||!note.trim()||note.length>2000)throw Error('autonomy_recovery_note_required');
      db.exec('BEGIN IMMEDIATE');
      try{
        const original=db.prepare('SELECT * FROM decisions WHERE id=?').get(id);
        if(!original||!['autonomy-handling','autonomy-uncertain'].includes(original.kind))throw Error('autonomy_recovery_state_required');
        db.prepare('INSERT INTO decision_recoveries(id,original,note,created) VALUES(?,?,?,?)').run(id,JSON.stringify(original),note,new Date().toISOString());
        db.prepare("UPDATE decisions SET kind='autonomy-quarantined',content=?,receipt=NULL WHERE id=?").run(note,id);
        db.exec('COMMIT');return {kind:'autonomy-quarantined',previousKind:original.kind};
      }catch(error){db.exec('ROLLBACK');throw error;}
    },
    close:()=>db.close()
  };
}
