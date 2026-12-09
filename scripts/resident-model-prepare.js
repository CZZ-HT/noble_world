import {loadEnvFile} from 'node:process';
import {lstatSync,readFileSync,existsSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {fileCursor} from './resident-connector.js';

try{loadEnvFile('.env');}catch(error){if(error.code!=='ENOENT')throw error;}
const credentialFile=process.env.TOWN_CREDENTIAL_FILE,cursorPath=process.env.TOWN_CURSOR_FILE;
if(!credentialFile||!cursorPath||existsSync(cursorPath))throw Error('fresh_cursor_path_required');
const stat=lstatSync(credentialFile);if(!stat.isFile()||(stat.mode&0o077))throw Error('protected_credential_required');
const credentials=JSON.parse(readFileSync(credentialFile,'utf8')),base=new URL(process.env.TOWN_URL||'http://127.0.0.1:4317');
if(base.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(base.hostname))throw Error('loopback_required');
const response=await fetch(new URL('/api/me',base),{headers:{Authorization:`Bearer ${credentials.token}`},signal:AbortSignal.timeout(3000),redirect:'error'});
if(!response.ok)throw Error('identity_rejected');const me=await response.json();
if(me.id!==credentials.id||me.status!=='approved'||!me.body||me.body.presence==='online'||me.body.lease_until>Date.now())throw Error('resident_not_idle');
const db=new DatabaseSync(process.env.TOWN_DB||'data/town.sqlite',{readOnly:true});
try{
  // Metadata only: no old message body is read, copied, or sent to the model.
  const seq=db.prepare('SELECT coalesce(max(m.seq),0) AS seq FROM messages m JOIN deliveries d ON d.message=m.id WHERE d.recipient=?').get(me.id).seq;
  const store=fileCursor(cursorPath,`${base.origin}:${me.id}`);try{await store.save(seq);}finally{store.close();}
  console.log(JSON.stringify({prepared:true,id:me.id,presence:me.body.presence,startAfter:seq,historicalBodiesRead:false}));
}finally{db.close();}
