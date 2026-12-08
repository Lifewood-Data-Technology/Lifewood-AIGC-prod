// Compare the full API contracts on two local builds using the same tab and fixture.
import assert from 'node:assert/strict';
import {randomBytes,createHash} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {isDeepStrictEqual} from 'node:util';
import {fixtureConnection,pmEmail} from './workbench-perf-seed.mjs';
import {seedFixtureCredentials} from './mysql-fixture-credentials.mjs';

const [envFile,before,after,destination]=process.argv.slice(2);
for(const origin of [before,after])assert.match(origin,/^http:\/\/(?:localhost|127\.0\.0\.1):\d+$/);
const fixture=await fixtureConnection(envFile);
const emails=[pmEmail,'sam@lifewood-aigc.demo','eva@lifewood-aigc.demo','quin@lifewood-aigc.demo'];
const results=[];
async function compare(email){
 const tab=randomBytes(32).toString('hex');
 let cookie='';
 async function request(origin,path,method='GET',body){
  const headers={origin,'x-lifewood-tab':tab,cookie};
  if(body)headers['content-type']='application/json';
  const res=await fetch(origin+path,{method,headers,body:body&&JSON.stringify(body),redirect:'error',signal:AbortSignal.timeout(30000)});
  assert.ok(res.ok,`${method} ${path}: HTTP ${res.status}`);
  return res;
 }
 const intent=await request(before,'/api/session','PUT');
 cookie=intent.headers.getSetCookie()[0].split(';')[0];
 try{
  const login=await request(before,'/api/session','POST',{email,password:'lifewood-demo'});
  assert.equal((await login.json()).account.email,email);
  const [[row]]=await fixture.query('SELECT COUNT(*) AS n FROM account_sessions WHERE account_email=? AND token_hash=SHA2(?,256) AND revoked_reason=\'\'',[email,decodeURIComponent(cookie.slice(cookie.indexOf('=')+1))]);
  assert.equal(Number(row.n),1);
  const report={email,resources:[]};
  const stamps = new Set(['coreToken','filesToken','scopeToken','token']);
  const versions = {before:{},after:{}};
  for(const path of ['/api/platform?view=core','/api/platform/files','/api/sync','/api/sync?view=core',
   ...(email===pmEmail?['/api/platform/files?view=directory&offset=0']:[])]){
   const original=await (await request(before,path)).json();
   const candidate=await (await request(after,path)).json();
   const keys=Object.keys(original);
   assert.deepEqual(Object.keys(candidate).sort(),[...keys].sort(),path+' keys');
   for (const key of keys) {
    if (!stamps.has(key)) {
     assert.ok(isDeepStrictEqual(original[key],candidate[key]),email+' '+path+' differs at '+key);
     continue;
    }
    for (const [build,payload] of [['before',original],['after',candidate]]) {
     assert.match(payload[key],/^[a-f0-9]{64}$/);
     if (key in versions[build]) assert.equal(payload[key],versions[build][key],build+' '+path+' '+key);
     versions[build][key]=payload[key];
    }
   }
   if(path==='/api/platform?view=core')report.access=candidate.account.access;
   report.resources.push({path,fields:keys.length,arrays:Object.fromEntries(keys.filter(k=>Array.isArray(original[k])).map(k=>[k,original[k].length])),
    bytes:Buffer.byteLength(JSON.stringify(original)),sha256:createHash('sha256').update(JSON.stringify(original)).digest('hex')});
  }
  const scope=await (await request(after,'/api/sync?view=scope')).json();
  assert.equal(scope.scopeToken,versions.after.scopeToken);
  assert.equal(scope.access,report.access);
  assert.equal(scope.email,email);
  report.changedStamps=Object.keys(versions.before).filter(key=>versions.before[key]!==versions.after[key]);
  results.push(report);
 }finally{await request(before,'/api/session','DELETE');}
}
try{
 await seedFixtureCredentials(fixture,emails.map(email=>({email})));
 for(const email of emails)await compare(email);
 writeFileSync(destination,JSON.stringify(results,null,2));
 console.log(JSON.stringify(results.map(row=>({email:row.email,compared:row.resources.length}))));
}finally{await fixture.end();}

