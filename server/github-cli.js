import { execFile } from 'node:child_process';

export function createGitHubCliFetch({repository,execFileImpl=execFile}={}){
  if(!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(repository||''))throw Error('github_cli_repository_required');
  const [owner,name]=repository.split('/'),pages=new Map();
  return async(input,options={})=>{
    const url=new URL(input),root=`/repos/${repository}`;
    if(url.origin!=='https://api.github.com'||url.username||url.password||url.hash||!['', 'GET'].includes(options.method||'')||options.body||![root,`${root}/issues`,`${root}/pulls`].includes(url.pathname))throw Error('github_cli_read_target_rejected');
    for(const [key,value] of url.searchParams){
      if(!['state','sort','direction','per_page','page'].includes(key)||! /^[A-Za-z0-9_]+$/.test(value))throw Error('github_cli_query_rejected');
    }
    options.signal?.throwIfAborted();
    const kind=url.pathname===root?null:url.pathname.endsWith('/issues')?'issues':'pullRequests',page=Number(url.searchParams.get('page')||1);
    if(!Number.isSafeInteger(page)||page<1||page>10||kind&&url.searchParams.get('per_page')!=='100')throw Error('github_cli_query_rejected');
    let cursor=null;
    if(kind){
      if(page===1)pages.set(kind,new Map());
      else{
        const previous=pages.get(kind)?.get(page-1);
        if(!previous)throw Error('github_cli_page_missing');
        if(!previous.hasNextPage)return Response.json([]);
        cursor=previous.endCursor;
      }
    }
    const fields=kind==='issues'?'number title body state updatedAt url author{login} assignees(first:20){nodes{login}} labels(first:30){nodes{name}}':'number title state updatedAt url mergedAt isDraft headRefOid baseRefName author{login ... on User {databaseId}}';
    const query=`query($owner:String!,$name:String!${kind?',$cursor:String':''}){repository(owner:$owner,name:$name){nameWithOwner isPrivate${kind?` ${kind}(first:100,after:$cursor,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{${fields}} pageInfo{hasNextPage endCursor}}`:''}}}`;
    const args=['api','--hostname','github.com','graphql','-f',`query=${query}`,'-f',`owner=${owner}`,'-f',`name=${name}`];
    if(kind)args.push('-F',cursor===null?'cursor=null':`cursor=${cursor}`);
    const stdout=await new Promise((resolve,reject)=>{
      execFileImpl('gh',['api','--include',...args.slice(1)],{
        encoding:'utf8',timeout:10000,maxBuffer:2*1024*1024,signal:options.signal,
        env:{PATH:process.env.PATH,HOME:process.env.HOME,...(process.env.GH_CONFIG_DIR?{GH_CONFIG_DIR:process.env.GH_CONFIG_DIR}:{}),GH_PROMPT_DISABLED:'1'}
      },(error,stdout)=>error?reject(Error('github_cli_read_failed')):resolve(stdout));
    });
    const response=/^HTTP\/\d(?:\.\d)?\s+(\d{3})\b/m.exec(stdout);
    if(!response||Number(response[1])<200||Number(response[1])>=300||/^Location:/im.test(stdout.split('\r\n\r\n')[0]||stdout.split('\n\n')[0]))throw Error('github_cli_redirect_or_http_error');
    const headersEnd=stdout.indexOf('\r\n\r\n',response.index);
    const separator=headersEnd>=0?4:2,bodyStart=headersEnd>=0?headersEnd+separator:stdout.indexOf('\n\n',response.index)+2;
    if(bodyStart<separator)throw Error('github_cli_response_invalid');
    const body=stdout.slice(bodyStart),result=JSON.parse(body),repo=result?.data?.repository;
    if(result.errors?.length||!repo||repo.nameWithOwner?.toLowerCase()!==repository.toLowerCase()||repo.isPrivate!==false)throw Error('github_cli_repository_mismatch');
    if(!kind)return Response.json({full_name:repo.nameWithOwner,private:false});
    const connection=repo[kind],info=connection?.pageInfo;
    if(!Array.isArray(connection?.nodes)||connection.nodes.length>100||typeof info?.hasNextPage!=='boolean'||info.hasNextPage&&(connection.nodes.length!==100||typeof info.endCursor!=='string'||!info.endCursor))throw Error('github_cli_page_invalid');
    const rows=connection.nodes.map(row=>({number:row.number,title:row.title,state:row.state==='OPEN'?'open':row.state==='CLOSED'||row.state==='MERGED'?'closed':null,updated_at:row.updatedAt,html_url:row.url,user:{login:row.author?.login,id:Number.isSafeInteger(row.author?.databaseId)&&row.author.databaseId>0?row.author.databaseId:null},
      ...(kind==='issues'?{body:row.body,assignees:row.assignees?.nodes||[],labels:row.labels?.nodes||[]}:{merged_at:row.mergedAt,draft:row.isDraft,head:{sha:row.headRefOid},base:{ref:row.baseRefName}})}));
    pages.get(kind).set(page,info);
    return Response.json(rows);
  };
}
