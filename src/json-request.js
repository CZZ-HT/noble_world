export class TransportError extends Error {
  constructor(cause) { super('网络请求失败',{cause});this.name='TransportError'; }
}

export async function requestJSON(url,options={},fetchImpl=fetch) {
  let response;
  try { response=await fetchImpl(url,options); }
  catch(error) {
    if(error instanceof TypeError)throw new TransportError(error);
    throw error;
  }
  if(!response.ok){
    const error=Object.assign(new Error(`请求失败（HTTP ${response.status}）`),{status:response.status});
    try {const data=await response.json();if(typeof data?.error==='string')error.message=data.error;}catch{}
    throw error;
  }
  return response.json();
}
