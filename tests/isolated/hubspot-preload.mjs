// Explicit test-process preload only. Never imported by runtime application code.
import {S3Client} from '@aws-sdk/client-s3';
import {Readable} from 'node:stream';
const target=new URL(process.env.LIFEWOOD_HUBSPOT_FIXTURE_ORIGIN||'about:blank');
if(target.protocol!=='http:'||target.hostname!=='127.0.0.1'||!process.env.LIFEWOOD_AUDIT_RUN)throw Error('Owned loopback fixture is required');
const wire=globalThis.fetch;
globalThis.fetch=(input,init={})=>{
 const url=new URL(input instanceof Request?input.url:String(input));
 if(url.hostname==='api.hubapi.com'){
  if(url.protocol!=='https:')throw Error('Invalid fixture HubSpot origin');
  const headers=new Headers(init.headers);headers.delete('authorization');
  return wire(target.origin+'/hubspot'+url.pathname+url.search,{...init,headers,redirect:'error'});
 }
 if(!['localhost','127.0.0.1','[::1]'].includes(url.hostname))throw Error('External fixture fetch refused');
 return wire(input,init);
};
// The actual direct-upload service and WasabiBucket keep their checks and DB writes.
// Only SDK transport is replaced; storage bytes stay in the local test service.
S3Client.prototype.send=async function(command,options={}){
 const input={...command.input};
 if(input.Body!==undefined){input.bodyBase64=Buffer.from(input.Body).toString('base64');delete input.Body;}
 const response=await wire(target.origin+'/storage/command',{method:'POST',headers:{'content-type':'application/json'},
  body:JSON.stringify({command:command.constructor.name,input}),signal:options.abortSignal,redirect:'error'});
 if(!response.ok)throw Object.assign(Error('Fixture storage rejected'),{$metadata:{httpStatusCode:response.status}});
 const result=await response.json();
 if(result.bodyBase64!==undefined){
  const bytes=Buffer.from(result.bodyBase64,'base64'),body=Readable.from(bytes);
  body.transformToByteArray=async()=>new Uint8Array(bytes);
  body.transformToWebStream=()=>Readable.toWeb(body);
  body.transformToString=async()=>bytes.toString();
  result.Body=body;delete result.bodyBase64;
 }
 return result;
};
