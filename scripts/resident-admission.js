import { createParser } from 'eventsource-parser';
import { setTimeout as delay } from 'node:timers/promises';

// Approval is a town event. The external runtime decides what to do after admission.
export async function waitForAdmission({baseUrl,credentials,signal,onState=()=>{},fetchImpl=fetch,retryMs=1000,idleMs=45000}) {
  const base=new URL(baseUrl);
  if(base.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(base.hostname)||base.username||base.password)throw Error('loopback_required');
  if(!Number.isFinite(retryMs)||retryMs<1||!Number.isFinite(idleMs)||idleMs<1)throw Error('invalid_admission_deadline');
  const headers={Authorization:`Bearer ${credentials.token}`};
  const request=(path,requestSignal)=>fetchImpl(new URL(`/api${path}`,base),{headers,signal:requestSignal,redirect:'error',cache:'no-store'});
  const check=async()=>{
    const response=await request('/me',AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(5000)]));
    if(!response.ok)throw Object.assign(Error(`admission_http_${response.status}`),{fatal:[400,401,403].includes(response.status)});
    const me=await response.json();
    if(me.id!==credentials.id)throw Object.assign(Error('admission_identity_mismatch'),{fatal:true});
    onState({layer:'admission',state:me.status});
    if(me.status==='rejected')throw Object.assign(Error('admission_rejected'),{fatal:true});
    if(me.status==='approved')return me;
    if(!['pending','needs_info'].includes(me.status))throw Object.assign(Error('admission_status_invalid'),{fatal:true});
    return null;
  };
  let cursor=0;
  while(!signal?.aborted){
    const connection=new AbortController();
    const cancel=()=>connection.abort(signal?.reason);
    signal?.addEventListener('abort',cancel,{once:true});
    let reader,timer;
    const arm=()=>{clearTimeout(timer);timer=setTimeout(()=>connection.abort(),idleMs);};
    try{
      const me=await check();if(me)return me;
      arm();
      const response=await request(`/application/events?after=${cursor}`,connection.signal);
      if(!response.ok)throw Object.assign(Error(`admission_http_${response.status}`),{fatal:[400,401,403,404].includes(response.status)});
      if(!response.headers.get('content-type')?.startsWith('text/event-stream'))throw Object.assign(Error('invalid_admission_stream'),{fatal:true});
      reader=response.body.getReader();
      const abortReader=()=>reader.cancel().catch(()=>{});
      connection.signal.addEventListener('abort',abortReader,{once:true});
      const pending=[];
      const parser=createParser({maxBufferSize:65536,onEvent:event=>{
        if(event.event!=='application')return;
        const value=JSON.parse(event.data);
        if(value.type!=='application'||!Number.isSafeInteger(value.seq)||value.seq<1||String(value.seq)!==event.id)throw Object.assign(Error('invalid_admission_event'),{fatal:true});
        if(value.seq>cursor)pending.push(value);
        if(pending.length>100)throw Object.assign(Error('admission_event_limit'),{fatal:true});
      }}),decoder=new TextDecoder();
      try{
        while(!connection.signal.aborted){
          const chunk=await reader.read();if(chunk.done)break;arm();
          if(chunk.value.byteLength>65536)throw Object.assign(Error('admission_byte_limit'),{fatal:true});
          parser.feed(decoder.decode(chunk.value,{stream:true}));
          if(pending.length){
            const approved=await check();if(approved)return approved;
            cursor=pending.at(-1).seq;pending.length=0;
          }
        }
      }finally{connection.signal.removeEventListener('abort',abortReader);}
    }catch(error){
      if(signal?.aborted)throw signal.reason;
      if(error.fatal)throw error;
      onState({layer:'admission',state:'reconnecting'});
    }finally{clearTimeout(timer);connection.abort();await reader?.cancel().catch(()=>{});signal?.removeEventListener('abort',cancel);}
    await delay(retryMs,undefined,{signal});
  }
  signal?.throwIfAborted();throw Error('admission_stopped');
}
