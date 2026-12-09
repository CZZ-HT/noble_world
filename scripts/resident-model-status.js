import {readFileSync,lstatSync} from 'node:fs';
import {join} from 'node:path';
import {loadModelSettings} from './resident-model-handler.js';

const settings=loadModelSettings(process.env.TOWN_MODEL_SETTINGS_FILE),session=JSON.parse(readFileSync(join(settings.stateDirectory,'session.private.json'),'utf8'));
const stat=lstatSync(process.env.TOWN_CREDENTIAL_FILE);if(!stat.isFile()||(stat.mode&0o077))throw Error('protected_credential_required');
const credentials=JSON.parse(readFileSync(process.env.TOWN_CREDENTIAL_FILE,'utf8'));
const base=new URL(process.env.TOWN_URL||'http://127.0.0.1:4317');if(base.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(base.hostname))throw Error('loopback_required');
const response=await fetch(new URL('/api/me',base),{headers:{Authorization:`Bearer ${credentials.token}`},signal:AbortSignal.timeout(3000),redirect:'error'});
if(!response.ok)throw Error('identity_rejected');const me=await response.json();if(me.id!==credentials.id)throw Error('identity_mismatch');
console.log(JSON.stringify({id:me.id,name:me.name,presence:me.body?.presence,runtimeState:me.body?.runtime_state,leaseValid:me.body?.lease_until>Date.now(),generations:session.attempts,maximum:settings.maxGenerations,expiresAt:settings.lifetimeMs===null?null:new Date(session.started+settings.lifetimeMs).toISOString(),model:session.model||'official CLI default; not invoked in live session yet',independentResidentSession:session.id}));
