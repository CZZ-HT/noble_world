import { Fault } from './world.js';

// One shared timer tails committed deliveries, including writes by another process.
export function messageEvents(world, { tickMs=250, heartbeatMs=15000, lifetimeMs=300000, maxConnections=64, perPerson=3, maxBufferedBytes=65536,channel='message' }={}) {
  if(!['message','application'].includes(channel))throw new Fault(500,'无效事件通道');
  const application=channel==='application';
  const clients=new Set();
  let timer=null, closed=false;
  const remove=client=>{
    clients.delete(client);
    client.res.off('close',client.cleanup);
    if(!clients.size && timer){clearInterval(timer);timer=null;}
  };
  const end=client=>{remove(client);client.res.end();};
  const write=(client,value)=>{
    if(client.res.destroyed || client.res.writableLength>maxBufferedBytes){remove(client);client.res.destroy();return false;}
    client.blocked=!client.res.write(value);
    client.lastProgress=Date.now();
    if(client.res.writableLength>maxBufferedBytes){remove(client);client.res.destroy();return false;}
    return !client.blocked;
  };
  const pump=client=>{
    if(!clients.has(client))return;
    const now=Date.now();
    if(now-client.started>=lifetimeMs || (client.blocked && now-client.lastProgress>=heartbeatMs*2)){end(client);return;}
    if(client.blocked)return;
    try {
      const person=world.person(client.personId);
      if(!person || (application?person.role!=='resident':person.status!=='approved')){end(client);return;}
      for(const event of (application?world.applicationEvents(person,client.cursor):world.messageEvents(person,client.cursor))){
        const ready=write(client,`id: ${event.seq}\nevent: ${channel}\ndata: ${JSON.stringify(event)}\n\n`);
        client.cursor=event.seq;
        if(!ready)return;
      }
      if(now-client.lastHeartbeat>=heartbeatMs){write(client,': heartbeat\n\n');client.lastHeartbeat=now;}
    } catch { end(client); }
  };
  return {
    get size(){return clients.size;},
    connect(req,res){
      if(application){if(req.person.role!=='resident')throw new Fault(403,'仅申请者本人可读取审批事件');}
      else world.approved(req.person);
      const raw=req.query.after??req.get('last-event-id')??'0';
      if(typeof raw!=='string'||!/^\d+$/.test(raw)||!Number.isSafeInteger(Number(raw)))throw new Fault(400,'无效恢复游标');
      if(closed)throw new Fault(503,'事件服务正在关闭');
      if(clients.size>=maxConnections || [...clients].filter(c=>c.personId===req.person.id).length>=perPerson){res.set('Retry-After','5');throw new Fault(429,'事件连接数已达上限');}
      res.status(200).set({'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store, no-transform','X-Accel-Buffering':'no'});
      res.flushHeaders();
      const client={res,personId:req.person.id,cursor:Number(raw),started:Date.now(),lastProgress:Date.now(),lastHeartbeat:Date.now(),blocked:false};
      client.cleanup=()=>remove(client);
      clients.add(client);res.on('close',client.cleanup);
      res.on('drain',()=>{client.blocked=false;client.lastProgress=Date.now();pump(client);});
      write(client,': connected\nretry: 1000\n\n');pump(client);
      if(clients.size&&!timer){timer=setInterval(()=>{for(const c of clients)pump(c);},tickMs);timer.unref();}
    },
    close(){closed=true;for(const client of [...clients])end(client);if(timer)clearInterval(timer);timer=null;}
  };
}
