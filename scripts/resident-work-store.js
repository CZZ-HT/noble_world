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
    db.exec('PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS owner(identity TEXT PRIMARY KEY); CREATE TABLE IF NOT EXISTS work(task TEXT PRIMARY KEY, state TEXT NOT NULL); CREATE TABLE IF NOT EXISTS daily_generations(day TEXT PRIMARY KEY,count INTEGER NOT NULL CHECK(count>=0));');
    const owner=db.prepare('SELECT identity FROM owner').get();
    if(owner&&owner.identity!==identity)throw Error('work_identity_mismatch');
    db.prepare('INSERT OR IGNORE INTO owner VALUES(?)').run(identity);
  }catch(error){db.close();throw error;}
  return {
    get(task){const row=db.prepare('SELECT state FROM work WHERE task=?').get(task);return row?JSON.parse(row.state):null;},
    entries(){return db.prepare('SELECT task,state FROM work ORDER BY task').all().map(row=>[row.task,JSON.parse(row.state)]);},
    save(task,state){db.prepare('INSERT INTO work VALUES(?,?) ON CONFLICT(task) DO UPDATE SET state=excluded.state').run(task,JSON.stringify(state));},
    saveMany(entries){
      db.exec('BEGIN IMMEDIATE');
      try{
        const statement=db.prepare('INSERT INTO work VALUES(?,?) ON CONFLICT(task) DO UPDATE SET state=excluded.state');
        for(const [task,state] of entries)statement.run(task,JSON.stringify(state));
        db.exec('COMMIT');
      }catch(error){db.exec('ROLLBACK');throw error;}
    },
    reserveDailyGeneration(limit=10,day=new Date().toISOString().slice(0,10)){
      db.exec('BEGIN IMMEDIATE');try{const row=db.prepare('SELECT count FROM daily_generations WHERE day=?').get(day);if((row?.count||0)>=limit){db.exec('ROLLBACK');return false;}db.prepare('INSERT INTO daily_generations(day,count) VALUES(?,1) ON CONFLICT(day) DO UPDATE SET count=count+1').run(day);db.exec('COMMIT');return true;}catch(error){db.exec('ROLLBACK');throw error;}
    },
    generationCount(day=new Date().toISOString().slice(0,10)){return db.prepare('SELECT count FROM daily_generations WHERE day=?').get(day)?.count||0;},
    close(){db.close();}
  };
}
