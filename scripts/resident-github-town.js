const fail=code=>Object.assign(Error(code),{code});

export function createGitHubTownClient({baseUrl,credentials,repository,fetchImpl=fetch}={}){
  const base=new URL(baseUrl);
  if(base.username||base.password||!(base.protocol==='https:'||base.protocol==='http:'&&['127.0.0.1','localhost','[::1]'].includes(base.hostname)))throw fail('town_secure_origin_required');
  if(!credentials?.id||!credentials?.token)throw fail('town_identity_required');
  const request=async(path,method='GET',body)=>{
    const response=await fetchImpl(new URL(`/api${path}`,base),{method,headers:{Authorization:`Bearer ${credentials.token}`,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{}),redirect:'error',signal:AbortSignal.timeout(10000)});
    if(!response.ok){await response.body?.cancel();throw fail(`town_http_${response.status}`);}return response.json();
  };
  return {async verifyIdentity(expectedLogin){
    const identity=await request('/github-identity');
    if(identity.bound!==true||identity.login?.toLowerCase()!==expectedLogin.toLowerCase()||!Number.isSafeInteger(identity.github_id)||identity.github_id<1)throw fail('town_github_identity_unbound');
    return identity;
  },async openIssues(){
    const state=await request('/perception');
    if(state.self?.id!==credentials.id||state.self?.status!=='approved'||state.self?.role!=='resident')throw fail('town_identity_rejected');
    const board=state.construction;
    if(!board?.enabled||board.repository!==repository||board.sourceStatus!=='synced'||board.stale||!Array.isArray(board.issues))throw fail('town_construction_unavailable');
    return board.issues.filter(issue=>issue.state==='open');
  },listWork:()=>request('/github-work'),reportWork:payload=>request('/github-work','POST',payload)};
}
