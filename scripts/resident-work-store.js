import { DatabaseSync } from 'node:sqlite';
import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export function workStore(path, identity) {
  path=resolve(path);
  mkdirSync(dirname(path),{recursive:true,mode:0o700});
  try {
    const stat=lstatSync(path);
    if(!stat.isFile()||(stat.mode&0o077))throw Error('protected_work_store_required');
  }catch(error){if(error.code!=='ENOENT')throw error;}
  const db=new DatabaseSync(path);chmodSync(path,0o600);
  try{
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS owner(identity TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS work(task TEXT PRIMARY KEY, state TEXT NOT NULL);');
    const owner=db.prepare('SELECT identity FROM owner').get();
    if(owner&&owner.identity!==identity)throw Error('work_identity_mismatch');
    db.prepare('INSERT OR IGNORE INTO owner VALUES(?)').run(identity);
  }catch(error){db.close();throw error;}
  return {
    get(task){const row=db.prepare('SELECT state FROM work WHERE task=?').get(task);return row?JSON.parse(row.state):null;},
    save(task,state){db.prepare('INSERT INTO work VALUES(?,?) ON CONFLICT(task) DO UPDATE SET state=excluded.state').run(task,JSON.stringify(state));},
    close(){db.close();}
  };
}
