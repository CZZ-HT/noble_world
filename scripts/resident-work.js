import { setTimeout as delay } from 'node:timers/promises';

// A resident supplies its own trusted handler and credentials. This module never reviews or merges.
export function createResidentWork({baseUrl,token,handler,store,fetchImpl=fetch,intervalMs=30000,onState=()=>{}}) {
  if(!token||typeof handler?.chooseTask!=='function'||typeof handler?.work!=='function'||!store?.get||!store?.save)throw Error('resident_work_configuration_required');
  const base=new URL(baseUrl),controller=new AbortController();
  if(base.protocol!=='http:'||!['127.0.0.1','localhost','[::1]'].includes(base.hostname)||base.username||base.password)throw Error('loopback_required');
  if(!Number.isSafeInteger(intervalMs)||intervalMs<1000)throw Error('invalid_interval');
  let busy=false;
  const request=async(path,method='GET',body,key)=>{
    const response=await fetchImpl(new URL(`/api${path}`,base),{method,headers:{Authorization:`Bearer ${token}`,...(body?{'Content-Type':'application/json'}:{}),...(key?{'Idempotency-Key':key}:{})},...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10000)]),redirect:'error'});
    if(!response.ok)throw Object.assign(Error(`http_${response.status}`),{status:response.status});return response.json();
  };
  async function step(){
    if(busy||controller.signal.aborted)return;busy=true;
    try {
      const [tasks,contributions]=await Promise.all([request('/tasks'),request('/contributions')]);
      const unpaid=contributions.find(item=>item.task!=='build-world'&&item.state==='completed'&&!item.payment_id);
      if(unpaid){onState({state:'awaiting_payment',task:unpaid.task,contribution:unpaid.id});return;}
      let task=tasks.find(item=>item.id!=='build-world'&&item.claimedByMe);
      if(task&&contributions.some(item=>item.task===task.id&&item.state==='open')){onState({state:'awaiting_review',task:task.id});return;}
      if(!task){
        let available=tasks.filter(item=>item.id!=='build-world'&&item.available);
        if(!available.length&&typeof handler.proposeTask==='function'){
          const proposal=await handler.proposeTask(tasks,{signal:controller.signal});
          if(proposal){const created=await request('/tasks','POST',proposal);available=[created];}
        }
        if(!available.length){onState({state:'no_tasks'});return;}
        const selected=await handler.chooseTask(available,{signal:controller.signal});
        if(selected===null){onState({state:'declined'});return;}
        task=available.find(item=>item.id===selected);if(!task)throw Error('invalid_task_choice');
        await request(`/tasks/${encodeURIComponent(task.id)}/accept`,'POST',{});
      }
      let saved=store.get(task.id);
      if(saved&&['working','uncertain'].includes(saved.stage)){
        onState({state:'work_outcome_uncertain',task:task.id});return;
      }
      if(saved?.stage==='paused'){onState({state:'paused',task:task.id});return;}
      if(!saved){
        store.save(task.id,{stage:'working'});onState({state:'working',task:task.id});
        let result;
        try{
          result=await handler.work(task,{signal:controller.signal});
          controller.signal.throwIfAborted();
          if(result!==null&&(!result||typeof result.title!=='string'||!result.title.trim()||! /^[a-f0-9]{40}$/.test(result.commit)||! /^[a-f0-9]{40}$/.test(result.base)))throw Error('invalid_work_result');
        }catch(error){store.save(task.id,{stage:'uncertain'});throw error;}
        if(result===null){store.save(task.id,{stage:'paused'});onState({state:'paused',task:task.id});return;}
        saved={stage:'prepared',result:{title:result.title,commit:result.commit,base:result.base}};
        store.save(task.id,saved);
      }
      if(!saved.result)throw Error('invalid_saved_work');
      const result=saved.result;
      const receipt=await request('/contributions','POST',{taskId:task.id,title:result.title,commit:result.commit,base:result.base},`resident-work:${task.id}:${result.commit}`);
      store.save(task.id,{...saved,stage:'submitted',contribution:receipt.id});
      onState({state:'submitted',task:task.id,contribution:receipt.id});
    } finally {busy=false;}
  }
  return {step,async run(){while(!controller.signal.aborted){try{await step();}catch(error){if(!controller.signal.aborted)onState({state:'error',code:Number.isInteger(error.status)?`http_${error.status}`:'work_failed'});}await delay(intervalMs,undefined,{signal:controller.signal}).catch(error=>{if(!controller.signal.aborted)throw error;});}},stop(){controller.abort();}};
}
