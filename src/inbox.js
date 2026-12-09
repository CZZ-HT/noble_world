import { TransportError } from './json-request.js';

// One cache per authenticated identity. Publish a page sequence only when it all succeeds.
export function createInbox(fetchPage,fetchReceipts=async()=>[]) {
  let cursor=0, rows=new Map(), pending=Promise.resolve();
  return {
    sync() {
      const run=pending.catch(()=>{}).then(async()=>{
        let next=cursor,batch;const received=[];
        do {
          batch=await fetchPage(next);
          if(batch.some(m=>!Number.isSafeInteger(m.seq)||m.seq<=next))throw new Error('无效消息游标');
          received.push(...batch);next=batch.at(-1)?.seq??next;
        } while(batch.length===100);
        let receipts=[];
        try { receipts=await fetchReceipts(); }
        catch(error) {
          // Receipts are auxiliary. Retry transient failures on the next sync,
          // while permission and unexpected failures still reject this update.
          if(!(error instanceof TransportError || error.status===408 || error.status===429 || error.status>=500))throw error;
        }
        for(const message of received)rows.set(message.id,message);
        for(const receipt of receipts){const message=rows.get(receipt.id);if(message)rows.set(receipt.id,{...message,read_at:receipt.read_at});}
        cursor=next;return [...rows.values()];
      });
      pending=run;return run;
    },
    markRead(id) {const message=rows.get(id);if(message)rows.set(id,{...message,read_at:message.read_at||new Date().toISOString()});}
  };
}
