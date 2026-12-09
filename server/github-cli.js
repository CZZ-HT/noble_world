import { execFile } from 'node:child_process';

export function createGitHubCliFetch({repository,execFileImpl=execFile}={}){
  if(!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(repository||''))throw Error('github_cli_repository_required');
  return async(input,options={})=>{
    const url=new URL(input),root=`/repos/${repository}`;
    if(url.origin!=='https://api.github.com'||url.username||url.password||url.hash||!['', 'GET'].includes(options.method||'')||options.body||![root,`${root}/issues`,`${root}/pulls`].includes(url.pathname))throw Error('github_cli_read_target_rejected');
    for(const [key,value] of url.searchParams){
      if(!['state','sort','direction','per_page','page'].includes(key)||! /^[A-Za-z0-9_]+$/.test(value))throw Error('github_cli_query_rejected');
    }
    options.signal?.throwIfAborted();
    const stdout=await new Promise((resolve,reject)=>{
      execFileImpl('gh',['api','--hostname','github.com','--method','GET',url.pathname.slice(1)+url.search],{
        encoding:'utf8',timeout:10000,maxBuffer:2*1024*1024,signal:options.signal,
        env:{PATH:process.env.PATH,HOME:process.env.HOME,...(process.env.GH_CONFIG_DIR?{GH_CONFIG_DIR:process.env.GH_CONFIG_DIR}:{}),GH_PROMPT_DISABLED:'1'}
      },(error,stdout)=>error?reject(Error('github_cli_read_failed')):resolve(stdout));
    });
    return new Response(stdout,{headers:{'Content-Type':'application/json'}});
  };
}
