import { DatabaseSync } from 'node:sqlite';
import { mkdirSync,chmodSync } from 'node:fs';
import { dirname } from 'node:path';

// A real, idempotent application side effect. No body, credential, or sender is retained.
export async function onMessage(message) {
  const path=process.env.TOWN_RECEIPT_DB;
  if(!path)throw new Error('receipt_database_required');
  mkdirSync(dirname(path),{recursive:true,mode:0o700});
  const db=new DatabaseSync(path);
  try {
    chmodSync(path,0o600);
    db.exec('CREATE TABLE IF NOT EXISTS handled(id TEXT PRIMARY KEY, seq INTEGER NOT NULL, handled_at TEXT NOT NULL)');
    db.prepare('INSERT OR IGNORE INTO handled VALUES(?,?,?)').run(message.id,message.seq,new Date().toISOString());
  } finally { db.close(); }
}
