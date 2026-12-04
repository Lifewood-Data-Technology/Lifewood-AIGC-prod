// Test-side transport observation, including direct storage downloads after an app redirect.
// Never change the request, retry it, consume a body early, or emit URLs/query strings/headers.
const methods=new Set(['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS']);
const endpoints=new Set(['session','session-cache','platform','sync','workflow','files','public-file','direct-uploads','request-documents','production-workspace','accounts','shares']);
const reasons=new Set(['TimeoutError','AbortError','TypeError']);
const causes=new Set(['ECONNRESET','ECONNREFUSED','ETIMEDOUT','EPIPE','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','UND_ERR_SOCKET']);
export function diagnosticFetch(fetch,write=line=>console.warn(line)){
 return async(input,init)=>{
  const started=performance.now();let endpoint='other',destination='other';
  try{
   const url=new URL(typeof input==='string'||input instanceof URL?input:input.url);
   if(['localhost','127.0.0.1','[::1]'].includes(url.hostname)){
    destination='application';const name=/^\/api\/([^/]+)/.exec(url.pathname)?.[1];endpoint=endpoints.has(name)?'/api/'+name:'other';
   }else if(/^(?:[a-z0-9-]+\.)?s3\.ap-southeast-1\.wasabisys\.com$/.test(url.hostname))destination='storage';
  }catch{ /* Let the original fetch decide whether the input is valid. */ }
  const method=String(init?.method||input?.method||'GET').toUpperCase();
  const failure=(phase,error,response)=>{
   const status=response?.status,length=response?.headers.get('content-length');
   let finalDestination='other';
   try{const host=new URL(response?.url).hostname;if(['localhost','127.0.0.1','[::1]'].includes(host))finalDestination='application';else if(/^(?:[a-z0-9-]+\.)?s3\.ap-southeast-1\.wasabisys\.com$/.test(host))finalDestination='storage';}catch{ /* Response may not have a URL. */ }
   try{write(JSON.stringify({event:'fixture.transport.failed',destination,endpoint,method:methods.has(method)?method:'other',phase,
    reason:reasons.has(error?.name)?error.name:'UNCLASSIFIED',durationMs:Math.round(performance.now()-started),
    ...(Number.isInteger(status)&&status>=100&&status<=599?{status}:{}),...(causes.has(error?.cause?.code)?{cause:error.cause.code}:{}),
    ...(typeof init?.signal?.aborted==='boolean'?{signalAborted:init.signal.aborted}:{}),
    ...(response?.redirected?{redirected:true,finalDestination}:{}),
    ...(typeof length==='string'&&/^\d{1,12}$/.test(length)?{contentLength:Number(length)}:{})}));}catch{ /* Retain the original failure. */ }
  };
  const observe=response=>{
   for(const name of ['arrayBuffer','blob','formData','json','text']){
    const read=response[name].bind(response);
    Object.defineProperty(response,name,{configurable:true,value:async(...args)=>{try{return await read(...args);}catch(error){failure('body',error,response);throw error;}}});
   }
   const clone=response.clone.bind(response);Object.defineProperty(response,'clone',{configurable:true,value:()=>observe(clone())});
   return response;
  };
  try{return observe(await fetch(input,init));}catch(error){failure('request',error);throw error;}
 };
}
