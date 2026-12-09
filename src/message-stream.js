import { createParser } from 'eventsource-parser';

const delay=(ms,signal)=>new Promise(resolve=>{
  if(signal.aborted)return resolve();
  const done=()=>{clearTimeout(timer);signal.removeEventListener('abort',done);resolve();};
  const timer=setTimeout(done,ms);signal.addEventListener('abort',done,{once:true});
});
const failure=(code,fatal=false)=>Object.assign(new Error(code),{code,fatal});

export function connectMessages({baseUrl,token,cursorStore,onMessage,onState=()=>{},onTrace=()=>{},onOpen=async()=>{},onDisconnect=async()=>{},fetchImpl=fetch,minRetryMs=1000,maxRetryMs=15000,idleMs=45000,handlerTimeoutMs=20000,cancellationGraceMs=1000,maxPending=1}) {
  if(typeof onMessage!=='function')throw new TypeError('需要明确注册消息处理函数');
  if(maxPending!==1)throw failure('pending_limit_required',true);
  const base=new URL(baseUrl);
  if(base.protocol!=='http:' || !['127.0.0.1','localhost','[::1]'].includes(base.hostname) || base.username || base.password)throw failure('loopback_required',true);
  const controller=new AbortController();
  const request=async(path,signal,options={})=>fetchImpl(new URL(path,base),{headers:{Authorization:`Bearer ${token}`,...options.headers},signal,redirect:'error',cache:'no-store',...options});
  const done=(async()=>{
    let cursor=await cursorStore.load(),retry=minRetryMs;
    if(!Number.isSafeInteger(cursor)||cursor<0)throw failure('invalid_cursor',true);
    while(!controller.signal.aborted){
      const connection=new AbortController(),pending=[],accepted=new Set();let processing=false,reader,handlerController=null,activePromise=Promise.resolve(),processingError=null,healthyOverflow=false;
      const stop=()=>connection.abort();controller.signal.addEventListener('abort',stop,{once:true});
      let overflow=false;
      try {
        onTrace({stage:'connect',after:cursor});
        onState('connecting');
        const headerTimer=setTimeout(()=>connection.abort(),idleMs);
        let response;try{response=await request(`/api/messages/events?after=${cursor}`,connection.signal);}finally{clearTimeout(headerTimer);}
        if(!response.ok)throw failure(`http_${response.status}`,[400,401,403].includes(response.status));
        if(!response.headers.get('content-type')?.startsWith('text/event-stream'))throw failure('invalid_stream',true);
        reader=response.body.getReader();
        const abortReader=()=>reader.cancel().catch(()=>{});connection.signal.addEventListener('abort',abortReader,{once:true});
        await onOpen({signal:connection.signal});onState('open');
        const process=()=>{
          if(processing)return activePromise;
          processing=true;
          activePromise=(async()=>{
            while(pending.length&&!connection.signal.aborted){
              const item=pending.shift();handlerController=new AbortController();
              if(item.seq<=cursor){accepted.delete(item.id);continue;}
              onTrace({stage:'start',seq:item.seq,inFlight:1,pending:pending.length});
              const cancel=()=>handlerController?.abort();connection.signal.addEventListener('abort',cancel,{once:true});
              const timer=setTimeout(()=>handlerController?.abort(),handlerTimeoutMs);
              let handling;
              try {
                const result=await request(`/api/messages/${encodeURIComponent(item.id)}`,AbortSignal.any([connection.signal,AbortSignal.timeout(idleMs)]));
                if(!result.ok)throw failure(`message_http_${result.status}`,[401,403,404].includes(result.status));
                const message=await result.json();
                if(message.id!==item.id||message.seq!==item.seq)throw failure('message_mismatch',true);
                handling=Promise.resolve(onMessage(message,{event:{...item,type:'message'},signal:handlerController.signal}));
                await Promise.race([handling,new Promise((_,reject)=>{
                  const timeout=setTimeout(()=>reject(failure('handler_timeout')),handlerTimeoutMs);
                  const abort=()=>{clearTimeout(timeout);reject(failure('handler_aborted'));};
                  handlerController.signal.addEventListener('abort',abort,{once:true});
                  handling.finally(()=>{clearTimeout(timeout);handlerController.signal.removeEventListener('abort',abort);}).catch(()=>{});
                })]);
                if(handlerController.signal.aborted)throw failure('handler_timeout');
                await cursorStore.save(item.seq);cursor=item.seq;retry=minRetryMs;
                onTrace({stage:'saved',seq:cursor});
              } catch(error) {
                handlerController?.abort();
                if(handling){
                  let graceTimer;
                  const settled=await Promise.race([handling.then(()=>true,()=>true),new Promise(resolve=>{graceTimer=setTimeout(()=>resolve(false),cancellationGraceMs);})]);
                  clearTimeout(graceTimer);
                  if(!settled){controller.abort();throw failure('handler_unresponsive',true);}
                }
                if(error.fatal){processingError=error;connection.abort();return;}
                if(!connection.signal.aborted){onState('retrying');connection.abort();}
              } finally {clearTimeout(timer);connection.signal.removeEventListener('abort',cancel);handlerController=null;accepted.delete(item.id);}
            }
          })().catch(error=>{processingError=error;connection.abort();}).finally(()=>{processing=false;if(overflow&&!connection.signal.aborted){healthyOverflow=true;onTrace({stage:'abort',reason:'healthy_overflow',cursor});connection.abort();}});
          return activePromise;
        };
        const decoder=new TextDecoder();let eventCount=0,eventBytes=0;
        const parser=createParser({onEvent:raw=>{
          eventCount++;eventBytes+=raw.data.length;
          if(eventCount>100||eventBytes>65536)throw failure('event_limit');
          if(raw.event!=='message')return;
          const event=JSON.parse(raw.data);
          if(event.type!=='message'||typeof event.id!=='string'||event.id.length>100||!Number.isSafeInteger(event.seq)||event.seq<1||String(event.seq)!==raw.id)throw failure('invalid_event');
          if(event.seq<=cursor||accepted.has(event.id)||overflow)return;
          if(pending.length>=maxPending){onTrace({stage:'overflow',seq:event.seq,pending:pending.length});overflow=true;return;}
          pending.push({id:event.id,seq:event.seq});accepted.add(event.id);process();
        },onError:()=>{throw failure('invalid_stream');},maxBufferSize:65536});
        while(!controller.signal.aborted&&!connection.signal.aborted){
          const timeout=setTimeout(()=>connection.abort(),idleMs);
          let chunk;try{chunk=await reader.read();}finally{clearTimeout(timeout);}
          if(chunk.done)throw failure('disconnected');
          if(chunk.value.byteLength>65536)throw failure('byte_limit');
          for(let offset=0;offset<chunk.value.byteLength;offset+=4096){
            eventCount=0;eventBytes=0;
            parser.feed(decoder.decode(chunk.value.subarray(offset,offset+4096),{stream:true}));
          }
        }
        if(connection.signal.aborted&&handlerController)handlerController.abort();
      } catch(error) {
        if(!controller.signal.aborted){onState(error.fatal?'rejected':'retrying');if(error.fatal)throw error;}
      } finally {
        connection.abort();if(handlerController)handlerController.abort();await reader?.cancel().catch(()=>{});await activePromise.catch(()=>{});await onDisconnect({reason:healthyOverflow?'healthy_overflow':'disconnected'});controller.signal.removeEventListener('abort',stop);
      }
      if(processingError)throw processingError;
      if(!controller.signal.aborted&&!healthyOverflow){await delay(retry,controller.signal);retry=Math.min(maxRetryMs,retry*2);}
    }
    onState('closed');
  })();
  return {done,stop:()=>controller.abort()};
}
