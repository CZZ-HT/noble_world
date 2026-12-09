import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';

const handler=await import(pathToFileURL(workerData.handler));
if(typeof handler.onMessage!=='function')throw new Error('handler_required');
let busy=false;
const controllers=new Map();
parentPort.postMessage({type:'loaded',synthetic:handler.synthetic===true});
parentPort.on('message',async message=>{
  if(message.type==='abort'){controllers.get(message.id)?.abort();return;}
  if(busy)return;
  busy=true;
  const controller=new AbortController();controllers.set(message.id,controller);
  try{
    const result=message.type==='ready'?await handler.ready?.({signal:controller.signal})??true:message.type==='contact'?await handler.onContactRequest?.(message.contact,{signal:controller.signal})??null:await handler.onMessage(message.message,{event:message.event,signal:controller.signal,perception:message.perception,runtime:message.runtime});
    parentPort.postMessage({type:'result',id:message.id,result});
  }
  catch{parentPort.postMessage({type:'error',id:message.id});}
  finally{controllers.delete(message.id);busy=false;}
});
