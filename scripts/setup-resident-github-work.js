import { closeSync,existsSync,lstatSync,mkdirSync,openSync,writeFileSync } from 'node:fs';
import { dirname,resolve } from 'node:path';
import { homedir } from 'node:os';

const target=resolve(process.argv[2]||`${homedir()}/.config/noble-world/resident-github-work.private.json`);
const config={schema:1,repository:process.env.TOWN_GITHUB_REPOSITORY||'CZZ-HT/noble_world',headRepository:process.env.TOWN_GITHUB_FORK,expectedLogin:process.env.TOWN_GITHUB_LOGIN,residentId:process.env.TOWN_RESIDENT_ID,townUrl:process.env.TOWN_URL||'http://127.0.0.1:4317',townCredentialFile:process.env.TOWN_CREDENTIAL_FILE,repositoryPath:process.env.TOWN_GITHUB_CHECKOUT,workDirectory:process.env.TOWN_GITHUB_WORK_DIRECTORY,stateFile:process.env.TOWN_GITHUB_WORK_STATE,modelExecutable:process.env.TOWN_MODEL_EXECUTABLE,biography:process.env.TOWN_RESIDENT_BIOGRAPHY||'',baseBranch:'main',intervalMs:Number(process.env.TOWN_GITHUB_INTERVAL_MS||300000),timeoutMs:Number(process.env.TOWN_GITHUB_TIMEOUT_MS||90000),dailyGenerationLimit:Number(process.env.TOWN_GITHUB_DAILY_LIMIT||10)};
const missing=Object.entries(config).filter(([key,value])=>['repository','headRepository','expectedLogin','residentId','townCredentialFile','repositoryPath','workDirectory','stateFile','modelExecutable'].includes(key)&&!value).map(([key])=>key);
config.deliveryMode=process.env.TOWN_CODE_DELIVERY||'github';
if(!['github','local'].includes(config.deliveryMode))throw Error('invalid_code_delivery_mode');
if(config.deliveryMode==='local'){
  for(const key of ['headRepository','expectedLogin']){const index=missing.indexOf(key);if(index!==-1)missing.splice(index,1);delete config[key];}
}
if(process.env.TOWN_MODEL_SETTINGS_FILE)config.modelSettingsFile=resolve(process.env.TOWN_MODEL_SETTINGS_FILE);
if(missing.length)throw Error(`缺少配置项：${missing.join(', ')}`);
if(config.deliveryMode==='local')config.artifactDirectory=resolve(process.env.TOWN_CODE_ARTIFACT_DIRECTORY||config.workDirectory);
if(process.env.TOWN_CODE_CHECKS){
  config.checks=JSON.parse(process.env.TOWN_CODE_CHECKS);
  if(!Array.isArray(config.checks)||config.checks.length>10||config.checks.some(check=>typeof check?.executable!=='string'||!check.executable.startsWith('/')||!Array.isArray(check.args)||check.args.some(arg=>typeof arg!=='string')||!Number.isSafeInteger(check.timeoutMs)||check.timeoutMs<1||check.timeoutMs>90000))throw Error('invalid_code_checks');
}
if(!/^[A-Za-z0-9_-]{1,80}$/.test(config.residentId)||!Number.isSafeInteger(config.intervalMs)||config.intervalMs<1000||!Number.isSafeInteger(config.timeoutMs)||config.timeoutMs<1000||config.timeoutMs>90000||!Number.isSafeInteger(config.dailyGenerationLimit)||config.dailyGenerationLimit<1||config.dailyGenerationLimit>30)throw Error('运行上限或居民身份格式无效');
mkdirSync(dirname(target),{recursive:true,mode:0o700});for(const path of [dirname(target),dirname(config.stateFile),config.workDirectory]){mkdirSync(path,{recursive:true,mode:0o700});const stat=lstatSync(path);if(!stat.isDirectory()||(stat.mode&0o077))throw Error('运行目录必须由本人独占访问');}if(existsSync(target))throw Error('配置文件已存在，拒绝覆盖');
const fd=openSync(target,'wx',0o600);try{writeFileSync(fd,JSON.stringify(config,null,2));}finally{closeSync(fd);}console.log(`已创建受保护居民 GitHub 工作配置：${target}`);
