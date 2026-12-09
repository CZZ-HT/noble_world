import { randomUUID } from 'node:crypto';
import { connectMessages } from '../src/message-stream.js';
import { waitForAdmission } from './resident-admission.js';

const failure=(code,fatal=false)=>Object.assign(new Error(code),{code,fatal});
const pausableAutonomyErrors=new Set(['handler_deadline','handler_cancelled','autonomy_cancelled','autonomy_generation_failed','autonomy_result_invalid','invalid_autonomy_result','model_timeout','model_cancelled','model_cli_failed','model_output_invalid','model_generation_failed','model_reply_invalid','model_output_limit','model_error_output_limit']);

// Direct callbacks must be trusted, nonblocking and cooperate with AbortSignal.
export function startResidentAgent({baseUrl,credentials,cursorStore,decisions,handler,onState=()=>{},fetchImpl=fetch,synthetic=false,
  requestTimeoutMs=5000,handlerTimeoutMs=20000,readyTimeoutMs=3000,handlerCancellationGraceMs=1000,heartbeatMs=8000,readyTtlMs=16000,contactIntervalMs=5000,autonomyIntervalMs=300000,streamOptions={}}) {
  if(!handler||typeof handler.onMessage!=='function'||!decisions)throw failure('handler_configuration_required',true);
  for(const [value,maximum] of [[requestTimeoutMs,5000],[handlerTimeoutMs,90000],[readyTimeoutMs,3000],[heartbeatMs,8000],[readyTtlMs,16000]]){
    if(!Number.isFinite(value)||value<=0||value>maximum)throw failure('invalid_runtime_deadline',true);
  }
  if(!Number.isFinite(contactIntervalMs)||contactIntervalMs<1)throw failure('invalid_contact_interval',true);
  if(!Number.isSafeInteger(handlerCancellationGraceMs)||handlerCancellationGraceMs<1||handlerCancellationGraceMs>5000)throw failure('invalid_cancellation_grace',true);
  if(!Number.isSafeInteger(autonomyIntervalMs)||autonomyIntervalMs<1000||autonomyIntervalMs>86400000)throw failure('invalid_autonomy_interval',true);
  const base=new URL(baseUrl),{id,token}=credentials;
  if(base.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(base.hostname)||base.username||base.password)throw failure('loopback_required',true);
  const controller=new AbortController(),clientId=`resident-${randomUUID()}`;
  let connector,body=null,stopped=false,busy=false,readyUntil=0,streamOpen=false,tickTimer,tickRunning=Promise.resolve(),terminalError=null,leaving=null;
  let contactTimer,contactRunning=Promise.resolve(),autonomyRunning=false;
  let streamSignal=controller.signal;
  const autonomyState=()=>typeof handler.onTick!=='function'?'disabled':autonomyRunning?'processing':['autonomy-handling','autonomy-uncertain'].includes(decisions.get(`autonomy:${id}`)?.kind)?'paused-uncertain':'enabled';
  const runtimeFields=runtimeState=>({clientId,runtimeState,autonomyState:autonomyState()});
  const runtimeContext=()=>{
    return {
      observedAt:new Date().toISOString(),messageSource:'authenticated-town-delivery',
      connection:streamOpen?'connected':'disconnected',leaseRenewedBy:'resident-runtime',heartbeatMs,
      autonomy:autonomyState(),
      lifetime:'until-runtime-stop-or-health-failure'
    };
  };
  const state=value=>onState({layer:'resident-agent',state:value,synthetic,modelInvoked:synthetic?false:null});
  const request=async(path,method='GET',data,signal=controller.signal,headers={})=>{
    const response=await fetchImpl(new URL(`/api${path}`,base),{method,headers:{Authorization:`Bearer ${token}`,...(data===undefined?{}:{'Content-Type':'application/json'}),...headers},...(data===undefined?{}:{body:JSON.stringify(data)}),signal:AbortSignal.any([signal,AbortSignal.timeout(requestTimeoutMs)]),redirect:'error',cache:'no-store'});
    if(!response.ok)throw Object.assign(failure(`http_${response.status}`,[400,401,403,404].includes(response.status)),{status:response.status});
    return response.json();
  };
  const leave=async()=>{
    if(leaving)return leaving;
    if(!body)return;
    leaving=(async()=>{
      try{await request('/body/leave','POST',{clientId},new AbortController().signal);body=null;state('offline');}
      catch{state('lease_expiring');}
    })();
    try{await leaving;}finally{leaving=null;}
  };
  const bounded=async(fn,signal,timeoutMs)=>{
    if(signal.aborted)throw failure('handler_cancelled',true);
    const operation=new AbortController(),cancel=()=>operation.abort();
    signal.addEventListener('abort',cancel,{once:true});
    if(signal.aborted)operation.abort();
    let timeoutTimer,graceTimer,abort,settled=false;
    const running=Promise.resolve().then(()=>{if(operation.signal.aborted)throw failure('handler_cancelled',true);return fn(operation.signal);});
    running.then(()=>{settled=true;},()=>{settled=true;});
    try{
      return await Promise.race([running,new Promise((_,reject)=>{
        abort=()=>reject(failure('handler_cancelled',true));
        operation.signal.addEventListener('abort',abort,{once:true});
        if(operation.signal.aborted)abort();
        timeoutTimer=setTimeout(()=>{reject(failure('handler_deadline',true));operation.abort();},timeoutMs);
      })]);
    }catch(error){
      if(operation.signal.aborted&&!settled){
        const released=await Promise.race([running.then(()=>true,()=>true),new Promise(resolve=>{graceTimer=setTimeout(()=>resolve(false),handlerCancellationGraceMs);})]);
        if(!released)throw failure('handler_unresponsive',true);
      }
      throw error;
    }finally{clearTimeout(timeoutTimer);clearTimeout(graceTimer);signal.removeEventListener('abort',cancel);if(abort)operation.signal.removeEventListener('abort',abort);}
  };
  const checkReady=async signal=>{
    const result=await bounded(inner=>handler.ready?.({signal:inner,timeoutMs:readyTimeoutMs}),signal,readyTimeoutMs);
    if(result===false)throw failure('handler_not_ready',true);
    readyUntil=Date.now()+readyTtlMs;
  };
  const fail=async error=>{
    if(stopped)return;
    terminalError=error;stopped=true;streamOpen=false;clearTimeout(tickTimer);clearTimeout(contactTimer);controller.abort();connector?.stop();
    state('unavailable');await handler.close?.();await leave();
  };
  const tick=async()=>{
    if(stopped||!streamOpen||!body)return;
    try {
      if(!busy&&readyUntil-Date.now()<heartbeatMs)await checkReady(controller.signal);
      if(!busy&&readyUntil<=Date.now())throw failure('handler_health_expired',true);
      body=await request('/body/heartbeat','POST',runtimeFields(busy?'processing':'ready'));
    } catch(error){await fail(error);}
    finally{if(!stopped&&streamOpen)tickTimer=setTimeout(()=>{tickRunning=tick();},heartbeatMs);}
  };
  const pollContacts=async()=>{
    try {
      await tickRunning;
      if(stopped||!streamOpen||busy)return;
      const incoming=typeof handler.onContactRequest==='function'?await request('/contacts/incoming'):[];
      for(const contact of incoming){
        await tickRunning;
        if(stopped||!streamOpen||busy)break;
        const key=`contact:${contact.id}:${id}`;
        let decision=decisions.get(key);
        if(decision&&['contact-done','contact-uncertain','contact-handling'].includes(decision.kind))continue;
        busy=true;
        try {
          body=await request('/body/heartbeat','POST',runtimeFields('processing'));
          state('processing');
          if(decision?.kind==='contact-deferred'){
            await request(`/contacts/${encodeURIComponent(contact.id)}`,'POST',{action:'defer'});
            decisions.save(key,0,'contact-done');state('contact_decided');return;
          }
          if(!decision){
            decisions.save(key,0,'contact-handling');
            const answer=await bounded(signal=>handler.onContactRequest(contact,{signal,timeoutMs:handlerTimeoutMs}),controller.signal,handlerTimeoutMs);
            if(!['accept','reject',null].includes(answer))throw failure('invalid_contact_decision',true);
            decisions.save(key,0,'contact-ready',answer===null?'defer':answer);decision=decisions.get(key);
          }
          await request(`/contacts/${encodeURIComponent(contact.id)}`,'POST',{action:decision.kind==='contact-deferred'?'defer':decision.content});
          decisions.save(key,0,'contact-done');state('contact_decided');
        }catch(error){
          if(decisions.get(key)?.kind==='contact-handling')decisions.save(key,0,'contact-uncertain');
          if(error.status===404){decisions.save(key,0,'contact-done');return;}
          throw error;
        }finally{
          busy=false;
          if(!stopped&&streamOpen){
            body=await request('/body/heartbeat','POST',runtimeFields('ready'));
            state('ready');
          }
        }
        // Let queued messages run between contact decisions and autonomous turns.
        return;
      }
      if(!stopped&&streamOpen&&!busy&&typeof handler.onTick==='function'){
        const key=`autonomy:${id}`,previous=decisions.get(key);
        if(previous&&['autonomy-handling','autonomy-uncertain'].includes(previous.kind)){state('autonomy_paused');return;}
        const nextAt=previous?.kind==='autonomy-done'?Number(previous.receipt):0;
        if(nextAt>Date.now())return;
        busy=true;
        try{
          await tickRunning;
          if(stopped||!streamOpen)return;
          autonomyRunning=true;
          body=await request('/body/heartbeat','POST',runtimeFields('processing'));state('processing');
          const perception=await request('/perception','GET',undefined,streamSignal);
          if(stopped||!streamOpen||streamSignal.aborted)return;
          decisions.save(key,0,'autonomy-handling');
          const result=await bounded(signal=>handler.onTick({signal,perception,recoveryNote:previous?.kind==='autonomy-quarantined'?previous.content:null,timeoutMs:handlerTimeoutMs}),streamSignal,handlerTimeoutMs);
          if(stopped||!streamOpen||controller.signal.aborted||streamSignal.aborted)throw failure('autonomy_cancelled',true);
          if(result!==null&&(!result||typeof result.summary!=='string'||result.summary.length>2000))throw failure('invalid_autonomy_result',true);
          decisions.save(key,0,'autonomy-done',result?.summary||null,String(Date.now()+autonomyIntervalMs));state('autonomy_completed');
        }catch(error){
          if(decisions.get(key)?.kind==='autonomy-handling')decisions.save(key,0,'autonomy-uncertain');
          if(decisions.get(key)?.kind==='autonomy-uncertain'&&pausableAutonomyErrors.has(error.code)&&error.status===undefined){
            await checkReady(controller.signal);
            state('autonomy_paused');return;
          }
          throw error;
        }finally{
          autonomyRunning=false;busy=false;
          if(!stopped&&streamOpen){body=await request('/body/heartbeat','POST',runtimeFields('ready'));state('ready');}
        }
      }
    }catch(error){if(!stopped)await fail(error);}
    finally{if(!stopped&&streamOpen)contactTimer=setTimeout(()=>{contactRunning=pollContacts();},contactIntervalMs);}
  };
  const done=(async()=>{
    try {
      state('connecting');
      let me=await request('/me');
      if(me.id===id&&['pending','needs_info'].includes(me.status)){
        state('awaiting_admission');
        me=await waitForAdmission({baseUrl:base.origin,credentials,signal:controller.signal,fetchImpl,onState:event=>state(event.state==='reconnecting'?'admission_reconnecting':'awaiting_admission')});
      }
      if(me.id!==id||me.status!=='approved'||!me.body)throw failure('identity_rejected',true);
      if(synthetic){const configuration=await request('/public');if(configuration.syntheticRuntimeAllowed!==true)throw failure('synthetic_requires_isolated_server',true);}
      await checkReady(controller.signal);
      // A message may wait for one active contact/autonomous turn before its own turn.
      connector=connectMessages({...streamOptions,baseUrl:base.origin,token,cursorStore,fetchImpl,handlerTimeoutMs:handlerTimeoutMs*2+requestTimeoutMs*10+readyTimeoutMs,cancellationGraceMs:requestTimeoutMs*2+1000,
        onOpen:async({signal})=>{
          if(stopped)throw failure('stopped',true);
          streamSignal=signal;
          await checkReady(signal);streamOpen=true;
          try{body=await request('/body/claim','POST',runtimeFields('ready'),signal);}
          catch(error){
            streamOpen=false;
            // The server may have committed a claim before the connection was lost.
            if(error.status!==409){try{await request('/body/leave','POST',{clientId},new AbortController().signal);}catch{state('lease_expiring');}}
            throw failure(error.status===409?'body_owned_elsewhere':error.code,true);
          }
          state('ready');tickTimer=setTimeout(()=>{tickRunning=tick();},heartbeatMs);
          if(typeof handler.onContactRequest==='function'||typeof handler.onTick==='function')contactTimer=setTimeout(()=>{contactRunning=pollContacts();},contactIntervalMs);
        },
        onDisconnect:async()=>{streamOpen=false;clearTimeout(tickTimer);clearTimeout(contactTimer);await tickRunning;await contactRunning;await leave();if(!stopped)state('recovering');},
        onState:value=>{if(value==='retrying'&&!stopped){streamOpen=false;clearTimeout(tickTimer);state('recovering');}},
        onMessage:async(message,{event,signal})=>{
          await contactRunning;
          await tickRunning;
          if(!streamOpen||!body||stopped)throw failure('resident_not_ready',true);
          if(message.sender===id||message.replyTo)return;
          const path=`/messages/${encodeURIComponent(message.id)}`;
          let decision=decisions.get(message.id);
          const existing=await request(`${path}/reply-result`,'GET',undefined,signal);
          if(existing.id){decisions.save(message.id,event.seq,'replied',null,existing.id);return;}
          if(decision&&['no-reply','denied','replied','quarantined'].includes(decision.kind))return;
          if(decision&&['handling','uncertain'].includes(decision.kind))throw failure('handler_outcome_uncertain',true);
          try{await request(`${path}/reply-context`,'GET',undefined,signal);}
          catch(error){if([403,409].includes(error.status)){decisions.save(message.id,event.seq,'denied');return;}throw error;}
          if(!decision){
            await contactRunning;
            await tickRunning;
            if(stopped||!streamOpen||signal.aborted)throw failure('resident_not_ready',true);
            busy=true;state('processing');
            try {
              body=await request('/body/heartbeat','POST',runtimeFields('processing'),signal);
              const perception=await request('/perception','GET',undefined,signal);
              decisions.save(message.id,event.seq,'handling');
              const result=await bounded(inner=>handler.onMessage(message,{event,signal:inner,perception,runtime:runtimeContext(),timeoutMs:handlerTimeoutMs}),signal,handlerTimeoutMs);
              if(signal.aborted||stopped)throw failure('handler_cancelled',true);
              if(result===null){decisions.save(message.id,event.seq,'no-reply');return;}
              if(!result||typeof result.content!=='string'||!result.content.trim()||result.content.length>4000)throw failure('invalid_handler_result',true);
              decisions.save(message.id,event.seq,'pending-reply',result.content);decision=decisions.get(message.id);
            } catch(error) {
              // Reconcile before any possible later handler execution; never retry a failed model automatically.
              const known=await request(`${path}/reply-result`,'GET',undefined,new AbortController().signal).catch(()=>null);
              if(known?.id){decisions.save(message.id,event.seq,'replied',null,known.id);return;}
              decisions.save(message.id,event.seq,'uncertain');
              await fail(error);throw failure('handler_failed',true);
            } finally {
              busy=false;
              if(!stopped&&streamOpen&&!signal.aborted){
                try{body=await request('/body/heartbeat','POST',runtimeFields('ready'),signal);state('ready');}
                catch(error){await fail(error);}
              }
            }
          }
          try {
            const receipt=await request(`${path}/reply`,'POST',{seq:event.seq,content:decision.content},signal,{'Idempotency-Key':`town-reply:${id}:${message.id}`});
            decisions.save(message.id,event.seq,'replied',null,receipt.id);state('reply_delivered');
          } catch(error) {
            const known=await request(`${path}/reply-result`,'GET',undefined,new AbortController().signal).catch(()=>null);
            if(known?.id){decisions.save(message.id,event.seq,'replied',null,known.id);return;}
            if([403,409].includes(error.status)){decisions.save(message.id,event.seq,'denied');return;}
            throw error;
          } finally {if(!stopped&&streamOpen){state('ready');}}
        }
      });
      await connector.done;
      if(terminalError)throw terminalError;
    } catch(error){if(stopped&&!terminalError)return;if(!stopped)state('unavailable');throw error;}
    finally {stopped=true;streamOpen=false;clearTimeout(tickTimer);clearTimeout(contactTimer);controller.abort();connector?.stop();await handler.close?.();await tickRunning;await contactRunning;await leave();}
  })();
  return {
    done,clientId,
    perceive:()=>request('/perception'),
    stop:async()=>{stopped=true;streamOpen=false;clearTimeout(tickTimer);clearTimeout(contactTimer);controller.abort();connector?.stop();await handler.close?.();await tickRunning;await contactRunning;await leave();await done.catch(()=>{});}
  };
}
