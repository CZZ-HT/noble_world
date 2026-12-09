import { readFileSync,lstatSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { residentLock,decisionStore } from './resident-agent-store.js';

const {values}=parseArgs({options:{'quarantine-after-reconciliation':{type:'boolean'},note:{type:'string'}},strict:true});
if(!values['quarantine-after-reconciliation']||!values.note?.trim())throw Error('explicit_reconciliation_note_required');
const path=process.env.TOWN_CREDENTIAL_FILE,cursor=process.env.TOWN_CURSOR_FILE;
if(!path||!cursor)throw Error('resident_recovery_configuration_required');
const stat=lstatSync(path);if(!stat.isFile()||(stat.mode&0o077))throw Error('protected_credential_required');
const credentials=JSON.parse(readFileSync(path,'utf8'));
if(typeof credentials.id!=='string'||!credentials.id)throw Error('resident_identity_required');
const base=new URL(process.env.TOWN_URL||'http://127.0.0.1:4317');
if(base.username||base.password||base.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(base.hostname))throw Error('loopback_required');
const identity=`${base.origin}:${credentials.id}`,lock=residentLock(identity);let store;
try{
  store=decisionStore(`${cursor}.decisions.sqlite`,identity);
  console.log(JSON.stringify(store.quarantineAutonomy(`autonomy:${credentials.id}`,values.note)));
}finally{store?.close();lock.close();}
