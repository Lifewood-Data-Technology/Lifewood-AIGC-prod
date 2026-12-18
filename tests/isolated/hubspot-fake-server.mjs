// Test-only HTTP transport. No database/state-machine substitution and no upstream forwarding.
import {createServer} from 'node:http';
import {createHash, randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';
import {createFakeCrm,isWrite,selectedObject} from './hubspot-fake-crm.mjs';

export const fixtureIdentity = {portal:'700', pipeline:'31', app:'900', company:'22', owner:'91', source:'isolated-transport'};
export function syntheticTicket(id='910000001') {
 // The Ticket seeded at start is a minute old. One added while a suite runs is five seconds old: recent enough to fall inside
 // the next poll window even when the database clock runs slightly ahead of this process.
 const stamp=new Date(Date.now()-(id==='910000001'?60000:5000)).toISOString();
 const ticket={id,archived:false,properties:{subject:id==='910000001'?'Aurora product film':'Aurora film '+id,content:'Create one product film for the agreed brief.',
  hs_pipeline:'31',hs_pipeline_stage:'4243065534',hubspot_owner_id:'91',service_type:'video_generation',aigc_language:'English',
  aigc_video_duration:'30 seconds',aigc_video_style:'Product Showcase',planned_video_quantity:'1',
  target_completion_date:new Date(Date.now()+30*86400000).toISOString().slice(0,10),createdate:stamp,hs_lastmodifieddate:stamp,hs_merged_object_ids:''},propertiesWithHistory:{}};
 ticket.propertiesWithHistory=Object.fromEntries(Object.entries(ticket.properties).map(([key,value])=>[key,[{value,timestamp:stamp,sourceType:'CRM_UI',sourceId:'isolated-seed'}]]));
 return ticket;
}
export function storageHost(url) {
 return url.protocol==='https:' && url.hostname==='lifewood-isolated-offline.s3.ap-southeast-1.wasabisys.com';
}
export async function startFakeServices() {
 const tickets=new Map([['910000001',syntheticTicket()]]), writes=[], calls=[], objects=new Map(), uploads=new Map();
 let fault=null,unreadable=null;
 // Projects, created Tickets, Notes and their associations; the seeded-Ticket routes below keep their earlier answers.
 const crm=createFakeCrm({tickets,writes,identity:fixtureIdentity});
 const digest=bytes=>createHash('sha256').update(bytes).digest('base64');
 const object=(bytes,extra={})=>({bytes,ETag:'"'+createHash('md5').update(bytes).digest('hex')+'"',ContentLength:bytes.length,
  ChecksumSHA256:digest(bytes),ChecksumType:'FULL_OBJECT',ContentType:'application/octet-stream',...extra});
 const missing=()=>{throw Object.assign(Error('Missing fixture resource'),{status:404});};
 const read=(key)=>objects.get(key)||missing();
 function storage(command,input) {
  assert.equal(input.Bucket,'lifewood-isolated-offline');
  if(input.Key) assert.match(input.Key,/^lifewood-audit\/runs\/[a-f0-9-]{36}\//);
  const key=input.Key;
  switch(command) {
   case 'GetBucketVersioningCommand': return {};
   case 'ListMultipartUploadsCommand': return {Uploads:[...uploads].filter(([,u])=>u.Key.startsWith(input.Prefix)).map(([UploadId,u])=>({UploadId,Key:u.Key})),IsTruncated:false};
   case 'CreateMultipartUploadCommand': {const UploadId=randomUUID();uploads.set(UploadId,{...input,parts:new Map()});return {UploadId};}
   case 'ListPartsCommand': {const u=uploads.get(input.UploadId)||missing();return {Parts:[...u.parts].sort(([a],[b])=>a-b).map(([PartNumber,p])=>({PartNumber,ETag:p.ETag,ChecksumSHA256:p.ChecksumSHA256,Size:p.bytes.length})),IsTruncated:false};}
   case 'UploadPartCopyCommand': {
    const u=uploads.get(input.UploadId)||missing(),source=read(decodeURIComponent(input.CopySource).replace(/^\/?lifewood-isolated-offline\//,''));
    assert.equal(source.ETag,input.CopySourceIfMatch);
    const match=/^bytes=(\d+)-(\d+)$/.exec(input.CopySourceRange||'');
    const part=object(match?source.bytes.subarray(+match[1],+match[2]+1):source.bytes);
    u.parts.set(input.PartNumber,part);return {CopyPartResult:{ETag:part.ETag,ChecksumSHA256:part.ChecksumSHA256}};
   }
   case 'CompleteMultipartUploadCommand': {
    if(input.IfNoneMatch==='*'&&objects.has(key))throw Object.assign(Error('Already exists'),{status:412});
    const u=uploads.get(input.UploadId)||missing();assert.equal(u.Key,key);
    const parts=input.MultipartUpload.Parts.map(p=>{const part=u.parts.get(p.PartNumber)||missing();assert.equal(p.ETag,part.ETag);if(p.ChecksumSHA256)assert.equal(p.ChecksumSHA256,part.ChecksumSHA256);return part;});
    // Real S3/Wasabi multipart SHA-256 is COMPOSITE: sha256 over the concatenated part digests,
    // suffixed with the part count (runtime/direct-upload-integrity.ts verifies exactly this).
    const composite=createHash('sha256').update(Buffer.concat(parts.map(p=>Buffer.from(p.ChecksumSHA256,'base64')))).digest('base64')+'-'+parts.length;
    const result=object(Buffer.concat(parts.map(p=>p.bytes)),{Metadata:u.Metadata,ContentType:u.ContentType,ChecksumSHA256:composite,ChecksumType:'COMPOSITE'});
    objects.set(key,result);uploads.delete(input.UploadId);return {ETag:result.ETag};
   }
   case 'HeadObjectCommand': {const {bytes:_,...head}=read(key);void _;return head;}
   case 'GetObjectCommand': {const result=read(key),match=/^bytes=(\d+)-(\d+)$/.exec(input.Range||'');return {...result,bytes:undefined,bodyBase64:(match?result.bytes.subarray(+match[1],+match[2]+1):result.bytes).toString('base64')};}
   case 'PutObjectCommand': {const result=object(Buffer.from(input.bodyBase64,'base64'),{ContentType:input.ContentType,Metadata:input.Metadata});objects.set(key,result);return {ETag:result.ETag};}
   case 'DeleteObjectCommand': objects.delete(key);return {};
   case 'AbortMultipartUploadCommand': uploads.delete(input.UploadId);return {};
   default: throw Error('Unsupported fixture storage command');
  }
 }
 const server=createServer(async(req,res)=>{
  // A HubSpot write that fails before its route records it (unknown object, unreadable body) is still a write that was sent.
  let attempt=null;
  try {
   const url=new URL(req.url,'http://localhost');let bytes=Buffer.alloc(0);
   // A write whose body never arrives whole was still sent. The CRM may hold a write after reading the body.
   // Track this request's write independently of other requests released while it waits.
   const sent=url.pathname.startsWith('/hubspot/')&&isWrite(req.method,url.pathname.slice('/hubspot'.length))?{method:req.method,path:url.pathname.slice('/hubspot'.length)}:null;
   try{for await(const chunk of req){bytes=Buffer.concat([bytes,chunk]);if(bytes.length>32*1024*1024)throw Error('Fixture body too large');}}
   catch(error){if(sent)writes.push({...sent,outcome:'refused'});throw error;}
   if(sent)attempt={...sent,recorded:false};
   const json=()=>JSON.parse(bytes.toString()||'{}');
   const reply=(value,status=200)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));};
   if(url.pathname==='/storage/command') {const {command,input}=json();calls.push({kind:'storage',command});return reply(storage(command,input));}
   if(url.pathname==='/storage/browser') {
    const source=new URL(url.searchParams.get('url'));assert.ok(storageHost(source));assert.equal(req.headers.cookie,undefined);assert.equal(req.headers.authorization,undefined);
    if(req.method==='PUT') {
     const u=uploads.get(source.searchParams.get('uploadId'))||missing();assert.equal(decodeURIComponent(source.pathname.slice(1)),u.Key);
     const result=object(bytes);assert.equal(req.headers['x-amz-checksum-sha256'],result.ChecksumSHA256);
     u.parts.set(Number(source.searchParams.get('partNumber')),result);res.writeHead(200,{etag:result.ETag});return res.end();
    }
    const o=read(decodeURIComponent(source.pathname.slice(1)));res.writeHead(200,{'content-type':o.ContentType,'content-length':o.bytes.length});return res.end(req.method==='HEAD'?undefined:o.bytes);
   }
   if(!url.pathname.startsWith('/hubspot/'))return reply({error:'Unknown fixture route'},404);
   const path=url.pathname.slice('/hubspot'.length), method=req.method;
   const call={kind:'hubspot',method,path,search:url.search};
   calls.push(call);
   if(await crm.handle({method,path,url,json,req,res,onRecord:()=>{if(attempt)attempt.recorded=true;}}))return;
   if(method==='GET'&&path==='/account-info/v3/details')return reply({portalId:700});
   if(method==='POST'&&path==='/crm/v3/objects/tickets/search') {
    // The pipeline, the change window, the order and the page size the transport asks for are all honoured.
    const body=json(),origin=body.filterGroups?.[0]?.filters?.find(f=>f.propertyName==='aigc_origin_key'&&f.operator==='EQ');
    if(origin)call.originKey=origin.value;
    return reply(crm.search(tickets,body));
   }
   const association=/^\/crm\/v4\/objects\/tickets\/\d+\/associations\/companies$/.test(path);
   if(method==='GET'&&association)return reply({results:[{toObjectId:22,associationTypes:[{category:'HUBSPOT_DEFINED',label:'Primary'}]}]});
   const match=/^\/crm\/v3\/objects\/tickets\/(\d+)$/.exec(path);
   if(match&&method==='GET'){
    if(unreadable===match[1])return reply({category:'TEMPORARILY_UNAVAILABLE'},503);
    const ticket=tickets.get(match[1]);
    if(!ticket||ticket.archived!==(url.searchParams.get('archived')==='true'))return missing();
    return reply(selectedObject(ticket,url,'createdate'));
   }
   if(match&&method==='PATCH') {
    const ticket=tickets.get(match[1])||missing(),body=json();writes.push({method,ticketId:ticket.id,properties:body.properties});
    if(fault==='reject429'){fault=null;return reply({category:'RATE_LIMITS'},429);}
    const stamp=crm.stamp();
    for(const [key,value] of Object.entries(body.properties)) {
     ticket.properties[key]=value;(ticket.propertiesWithHistory[key]??=[]).push({value,timestamp:stamp,sourceType:'INTEGRATION',sourceId:fixtureIdentity.source});
    }
    ticket.properties.hs_lastmodifieddate=stamp;
    if(fault==='response-lost'){fault=null;unreadable=ticket.id;return req.socket.destroy();}
    return reply(ticket);
   }
   // Create, Note and Project writes are answered by the CRM model above and recorded in `writes`; any other write fails the suite.
   if(!['GET','HEAD'].includes(method)){writes.push({method,path});return reply({category:'UNEXPECTED_WRITE'},500);}
   return reply({category:'NOT_FOUND'},404);
  } catch(error) {
   if(attempt&&!attempt.recorded)writes.push({method:attempt.method,path:attempt.path,outcome:'refused'});
   if(res.headersSent)return res.end();
   res.writeHead(error.status||500,{'content-type':'application/json'});res.end(JSON.stringify({error:'Fixture contract rejected'}));
  }
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 return {origin:`http://127.0.0.1:${server.address().port}`,tickets,writes,calls,objects,crm,setFault(value){fault=value;if(value===null)unreadable=null;},
  // Pause each write before applying it. Await either arrival independently, including races where only one may send.
  holdCloseRace(){return {create:crm.holdNext('ticket.create','before'),patch:crm.holdNext('project.patch','before')};},
  async close(){server.closeAllConnections();await new Promise(resolve=>server.close(resolve));}};
}
