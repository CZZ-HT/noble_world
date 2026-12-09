import { readFileSync,lstatSync,realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { startResidentAgent } from './resident-agent.js';
import { fileCursor } from './resident-connector.js';
import { residentLock,decisionStore } from './resident-agent-store.js';
import { createModelHandler,loadModelSettings } from './resident-model-handler.js';

export async function runModelAgent(){
  const settings=loadModelSettings(process.env.TOWN_MODEL_SETTINGS_FILE);
  const credentialFile=process.env.TOWN_CREDENTIAL_FILE,meta=lstatSync(credentialFile);
  if(!meta.isFile()||(meta.mode&0o077))throw Error('protected_credential_required');
  const credentials=JSON.parse(readFileSync(credentialFile,'utf8')),baseUrl=new URL(process.env.TOWN_URL||'http://127.0.0.1:4317').origin;
  const identity=`${baseUrl}:${credentials.id}`,lock=residentLock(identity);let cursor,decisions,handler,runtime,timer;
  const stop=()=>runtime?.stop();process.once('SIGINT',stop);process.once('SIGTERM',stop);
  try{
    cursor=fileCursor(process.env.TOWN_CURSOR_FILE,identity);decisions=decisionStore(`${process.env.TOWN_CURSOR_FILE}.decisions.sqlite`,identity);
    handler=createModelHandler(settings,{townContext:{baseUrl,credentialFile:resolve(credentialFile)},onEvidence:evidence=>console.log(JSON.stringify({layer:'model',...evidence}))});
    runtime=startResidentAgent({baseUrl,credentials,cursorStore:cursor,decisions,handler,handlerTimeoutMs:settings.timeoutMs,autonomyIntervalMs:settings.autonomyIntervalMs??300000,onState:state=>{
      console.log(JSON.stringify(state));
      if(state.state==='reply_delivered'&&settings.maxGenerations!==null&&handler.state.attempts>=settings.maxGenerations)setTimeout(stop,0);
    }});
    if(handler.expiresAt!==null)timer=setTimeout(stop,Math.max(1,handler.expiresAt-Date.now()));
    console.log(JSON.stringify({layer:'trial',...handler.state}));await runtime.done;
  }finally{clearTimeout(timer);await runtime?.stop();await handler?.close();cursor?.close();decisions?.close();lock.close();process.off('SIGINT',stop);process.off('SIGTERM',stop);}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(realpathSync(resolve(process.argv[1]))).href)runModelAgent().catch(error=>{console.error(JSON.stringify({layer:'trial',state:'unavailable',code:error.code||'model_runtime_failed'}));process.exitCode=1;});
