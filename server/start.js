import { loadEnvFile } from 'node:process';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createApp } from './app.js';
import { loadTechnicalReviews } from './technical-reviews.js';
import { createGitHubCliFetch } from './github-cli.js';
try { loadEnvFile('.env'); } catch(e) { if(e.code!=='ENOENT')throw e; }
try { loadEnvFile('.local/civic.env'); } catch(e) { if(e.code!=='ENOENT')throw e; }
const dbPath=resolve(process.env.TOWN_DB||'data/town.sqlite');
mkdirSync(dirname(dbPath),{recursive:true,mode:0o700});
const hours=process.env.FREE_STAY_HOURS ? Number(process.env.FREE_STAY_HOURS) : null;
if(hours!==null && (!Number.isFinite(hours)||hours!==168)) throw new Error('Configured free week must be 168 hours');
const transport=process.env.TOWN_GITHUB_TRANSPORT||'https';
if(!['https','gh'].includes(transport))throw Error('invalid_github_transport');
const githubConstruction=process.env.TOWN_GITHUB_REPOSITORY?{repository:process.env.TOWN_GITHUB_REPOSITORY,...(transport==='gh'?{fetchImpl:createGitHubCliFetch({repository:process.env.TOWN_GITHUB_REPOSITORY})}:{token:process.env.TOWN_GITHUB_TOKEN||undefined})}:null;
const {app,world}=createApp({dbPath,mayorToken:process.env.MAYOR_TOKEN,lucyToken:process.env.LUCY_REVIEW_TOKEN||null,repoPath:process.env.WORLD_REPO_PATH||process.cwd(),targetBranch:process.env.WORLD_TARGET_BRANCH||'main',freeStayHours:hours,technicalReviews:loadTechnicalReviews(process.env.TOWN_TECHNICAL_REVIEWS),githubConstruction});
const host=process.env.HOST||'127.0.0.1';
if(!['127.0.0.1','localhost','::1'].includes(host)) throw new Error('First-life service must bind to loopback');
const server=app.listen(Number(process.env.PORT||4317),host,()=>{world.construction?.start();console.log(`小镇已启动 http://${host}:${server.address().port} (local only)`);});
for(const sig of ['SIGINT','SIGTERM']) process.on(sig,()=>{world.construction?.close();world.events.close();world.applicationStream.close();server.close(()=>{world.close();process.exit(0);});server.closeIdleConnections();setTimeout(()=>process.exit(1),5000).unref();});
