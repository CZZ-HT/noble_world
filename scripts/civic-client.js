// Explicit commands only. Supply the caller's own credential through the environment.
const [command,id,json]=process.argv.slice(2);
if(!command||command==='--help') {console.log('命令：tasks accept <任务ID> release <任务ID> propose <JSON> contributions submit version history diff review merge close account treasury fund settle；凭据使用环境变量 TOWN_TOKEN，写入幂等键使用 TOWN_REQUEST_KEY。');process.exit(0);}
const taskId=command==='accept'&&!id?'build-world':id;
const routes={tasks:['GET','/tasks'],accept:['POST',`/tasks/${taskId}/accept`],release:['POST',`/tasks/${taskId}/release`],propose:['POST','/tasks'],contributions:['GET','/contributions'],submit:['POST','/contributions'],version:['POST',`/contributions/${id}/versions`],history:['GET',`/contributions/${id}/versions`],diff:['GET',`/contributions/${id}/diff`],review:['POST',`/contributions/${id}/review`],merge:['POST',`/contributions/${id}/merge`],close:['POST',`/contributions/${id}/close`],account:['GET','/account'],treasury:['GET','/mayor/treasury'],fund:['POST','/mayor/treasury/fund'],settle:['POST','/mayor/treasury/settle']};
if(!routes[command])throw new Error('命令：tasks accept contributions submit version history diff review merge close account treasury fund settle');
if(!process.env.TOWN_TOKEN)throw new Error('请在运行环境中提供 TOWN_TOKEN，不要写入命令参数或聊天');
const base=new URL(process.env.TOWN_URL||'http://127.0.0.1:4317');
if(!['127.0.0.1','localhost','[::1]'].includes(base.hostname))throw new Error('本机示例只允许回环地址');
const [method,path]=routes[command],needsId=['version','history','diff','review','merge','close'].includes(command),taskCommand=['accept','release'].includes(command);
if(needsId&&!/^[a-f0-9-]{36}$/.test(id||''))throw new Error('需要有效贡献 ID');
if(taskCommand&&!/^(build-world|[a-f0-9-]{36})$/.test(taskId||''))throw new Error('需要有效任务 ID');
const data=method==='POST'?JSON.parse((needsId||taskCommand||command==='propose'?json:id)||'{}'):undefined;
const needsKey=['submit','version','fund'].includes(command);
if(needsKey&&!process.env.TOWN_REQUEST_KEY)throw new Error('请提供稳定 TOWN_REQUEST_KEY，重试使用同一键和请求体');
const r=await fetch(new URL(`/api${path}`,base),{method,headers:{Authorization:`Bearer ${process.env.TOWN_TOKEN}`,...(data?{'Content-Type':'application/json'}:{}),...(needsKey?{'Idempotency-Key':process.env.TOWN_REQUEST_KEY}:{})},...(data?{body:JSON.stringify(data)}:{})});
const result=await r.json();console.log(JSON.stringify(result,null,2));if(!r.ok)process.exitCode=1;
