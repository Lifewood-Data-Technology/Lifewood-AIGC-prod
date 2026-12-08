import {request} from 'node:http';
import {gunzipSync,brotliDecompressSync} from 'node:zlib';
import {randomBytes,createHash} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {fixtureConnection,pmEmail} from './workbench-perf-seed.mjs';
const [envFile,address,identity,out]=process.argv.slice(2);
const origin=new URL(address).origin;
assert.match(origin,/^http:\/\/(localhost|127\.0\.0\.1):\d+$/);
const db=await fixtureConnection(envFile);
const headers={origin,'content-type':'application/json','accept-encoding':'gzip','x-lifewood-tab':randomBytes(32).toString('hex'),'x-workbench-budget':'1'};
const sha=x=>createHash('sha256').update(x).digest('hex');
function call(path,method='GET',body){
 return new Promise((resolve,reject)=>{
  const req=request(origin+path,{method,headers},res=>{
   const parts=[];res.on('data',p=>parts.push(p));res.once('error',reject);
   res.on('end',()=>{try{
    const encoded=Buffer.concat(parts),encoding=res.headers['content-encoding'],raw=encoding==='gzip'?gunzipSync(encoded):encoding==='br'?brotliDecompressSync(encoded):encoded;
    if(res.statusCode>=400)throw Error(path+' '+res.statusCode);
    resolve({headers:res.headers,data:raw.length?JSON.parse(raw):null,encoded:encoded.length,decoded:raw.length,sha256:sha(raw)});
   }catch(e){reject(e);}});
  });req.once('error',reject);req.end(body?JSON.stringify(body):undefined);
 });
}
try{
 await db.execute('DELETE FROM account_sessions WHERE account_email=?',[pmEmail]);
 const pre=await call('/api/session','PUT');
 headers.cookie=pre.headers['set-cookie'][0].split(';')[0];
 await call('/api/session','POST',{email:pmEmail,password:'lifewood-demo'});
 const [[owned]]=await db.execute("SELECT COUNT(*) n FROM account_sessions WHERE account_email=? AND token_hash=SHA2(?,256) AND revoked_reason=''",[pmEmail,decodeURIComponent(headers.cookie.split('=').slice(1).join('='))]);
 assert.equal(owned.n,1);
 const [[counts]]=await db.query("SELECT (SELECT COUNT(*) FROM projects) projects,(SELECT COUNT(*) FROM aigc_files) files,(SELECT COUNT(*) FROM aigc_file_versions) versions,(SELECT COUNT(*) FROM aigc_files WHERE folder_id='perf-video-0-0-en-media') denseFolderFiles");
 const probes=identity==='baseline'?[['full','/api/platform/files']]:[
  ['dense','/api/platform/files?view=children&folder=perf-video-0-0-en-media'],['sparse','/api/platform/files?view=children&folder=perf-video-4-0-en-media'],
  ['search-one','/api/platform/files?view=children&folder=perf-video-4-0-en-media&q=dd94149d4bd1'],
  ['cards','/api/platform/assets?view=cards'],['members','/api/platform/assets?view=members&id=nav-collection']];
 const rows=[];
 for(const [name,path] of probes){
  const response=await call(path);
  const {data,headers:h}=response;
  const fields=Object.fromEntries(Object.entries(data).filter(([,v])=>Array.isArray(v)).map(([k,v])=>[k,v.length]));
  const ids=(data.fileRecords||data.items||[]).map(x=>x.id);
  const timing=Object.fromEntries([...(h['server-timing']||'').matchAll(/([A-Za-z]+);dur=([\d.]+)(?:;desc="(\d+)")?/g)].map(m=>[m[1],{ms:Number(m[2]),count:Number(m[3]||0)}]));
  assert.ok(timing.sql.count>0&&timing.queries.count>0,'Server SQL probe missing');
  rows.push({name,path,encodedBytes:response.encoded,decodedBytes:response.decoded,bodyHash:response.sha256,idsHash:sha(JSON.stringify(ids)),fields,nextOffset:data.nextOffset,encoding:h['content-encoding']||'identity',sql:timing.sql,queries:timing.queries,templates:Number(h['x-workbench-template-count'])});
 }
 writeFileSync(out,JSON.stringify({identity,counts,rows},null,2)+'\n',{flag:'wx'});
 console.log(JSON.stringify({out,counts,rows:rows.map(x=>[x.name,x.fields,x.decodedBytes,x.queries.count])}));
}finally{await db.end();}

