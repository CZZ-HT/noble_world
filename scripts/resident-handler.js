import { Worker } from 'node:worker_threads';
import { resolve } from 'node:path';

const fault=code=>Object.assign(new Error(code),{code,fatal:true});

// Trusted operator software, not a sandbox. Town credentials never enter the worker.
export function createModuleHandler(path,{loadTimeoutMs=3000,synthetic=false}={}) {
  const worker=new Worker(new URL('./resident-handler-worker.js',import.meta.url),{workerData:{handler:resolve(path)},stdout:true,stderr:true});
  worker.stdout.resume();worker.stderr.resume();
  let dead=false,busy=false,serial=0,activeReject;
  const terminate=async()=>{dead=true;await worker.terminate();};
  const loaded=new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>{terminate();reject(fault('handler_load_timeout'));},loadTimeoutMs);
    const receive=message=>{if(message.type==='loaded'){clearTimeout(timer);worker.off('message',receive);if(message.synthetic&&!synthetic){terminate();reject(fault('synthetic_mode_required'));}else resolve();}};
    worker.on('message',receive);
    worker.once('error',()=>{clearTimeout(timer);reject(fault('handler_load_failed'));});
    worker.once('exit',()=>{clearTimeout(timer);reject(fault('handler_exited'));});
  });
  loaded.catch(()=>{});
  worker.on('error',()=>{dead=true;activeReject?.(fault('handler_failed'));});
  worker.on('exit',()=>{dead=true;activeReject?.(fault('handler_exited'));});
  async function call(type,payload,{signal,timeoutMs=20000}={}) {
    await loaded;
    if(dead||busy||signal?.aborted)throw fault('handler_unavailable');
    busy=true;
    return new Promise((resolve,reject)=>{
      const id=++serial;
      const cleanup=()=>{clearTimeout(timer);signal?.removeEventListener('abort',abort);worker.off('message',receive);activeReject=null;busy=false;};
      const finish=(error,result)=>{cleanup();error?reject(error):resolve(result);};
      const abort=()=>{cleanup();terminate().finally(()=>reject(fault('handler_cancelled')));};
      const timer=setTimeout(abort,timeoutMs);
      const receive=message=>{if(message.id!==id)return;message.type==='result'?finish(null,message.result):finish(fault('handler_failed'));};
      activeReject=error=>finish(error);
      signal?.addEventListener('abort',abort,{once:true});worker.on('message',receive);
      worker.postMessage({type,id,...payload});
    });
  }
  return {ready:context=>call('ready',{},context),onContactRequest:(contact,context)=>call('contact',{contact},context),onMessage:(message,context)=>call('message',{message,event:context.event,perception:context.perception,runtime:context.runtime},context),close:terminate};
}
