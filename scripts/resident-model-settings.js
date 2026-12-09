import { mkdirSync,writeFileSync,existsSync,lstatSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { homedir } from 'node:os';

const dir=resolve(process.env.TOWN_MODEL_STATE_DIR||join(homedir(),'.local/share/digital-town/residents/lucy-model-trial'));
mkdirSync(dir,{recursive:true,mode:0o700});if(lstatSync(dir).mode&0o077)throw Error('protected_directory_required');
const file=join(dir,'settings.private.json');if(existsSync(file))throw Error('settings_already_exist');
const executable=process.env.TOWN_MODEL_EXECUTABLE;if(!executable||!executable.startsWith('/'))throw Error('explicit_official_executable_required');
writeFileSync(file,JSON.stringify({schema:1,adapter:'claude-code-default',executable,stateDirectory:dir,maxGenerations:10,lifetimeMs:1800000,timeoutMs:90000,biography:'我是Lucy，小镇中已经获得批准的居民。这是我的独立小镇聊天环境，与Orca会话分开；我只知道本次明确提供的上下文。我愿意认真交流、尊重隐私和双方同意，不虚构已完成的行动或承诺奖励。'},null,2),{mode:0o600,flag:'wx'});
console.log(JSON.stringify({settingsCreated:true,path:file,containsCredentials:false,modelSelection:'official CLI default',maximumGenerations:10,lifetimeMinutes:30}));
