// Local, sequential core reads with selected concurrent sync probes. The observer uses text SQL.
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {readFileSync,writeFileSync} from 'node:fs';
import {dirname,resolve} from 'node:path';
import {parseEnv} from 'node:util';
import mysql from 'mysql2/promise';
import {mysqlOptions} from '../db/mysql/config.ts';
import {readSecrets,runPaths} from './isolated/manager.mjs';
import {fixtureConnection,pmEmail} from './workbench-perf-seed.mjs';

const [envFile,address,destination]=process.argv.slice(2);
const origin=new URL(address).origin;
assert.match(origin,/^http:\/\/(localhost|127\.0\.0\.1):\d+$/);
const fixture=await fixtureConnection(envFile);
const env=parseEnv(readFileSync(envFile,'utf8'));
const paths=runPaths(dirname(dirname(resolve(envFile))),env.LIFEWOOD_AUDIT_RUN);
const options=mysqlOptions(env);
let monitor;
const result={run:env.LIFEWOOD_AUDIT_RUN,rows:[],budget:[],errors:[]};
const headers={origin,'content-type':'application/json','x-workbench-budget':'1','x-lifewood-tab':randomBytes(32).toString('hex')};
async function api(path,opts={}) {
 const response=await fetch(origin+path,{...opts,headers,redirect:'error',signal:AbortSignal.timeout(30000)});
 if(!response.ok)throw Error(path+' returned '+response.status);
 return response;
}
async function stats(label) {
 const [status]=await monitor.query("SHOW GLOBAL STATUS WHERE Variable_name IN ('Prepared_stmt_count','Com_stmt_prepare','Com_stmt_close','Com_stmt_execute','Com_stmt_reprepare')");
 const [[current]]=await monitor.query('SELECT COUNT(*) AS connections, MAX(n) AS maxPerConnection FROM (SELECT COUNT(*) n FROM performance_schema.prepared_statements_instances GROUP BY OWNER_THREAD_ID) counts');
 const [[fail]]=await monitor.query("SELECT SUM_ERROR_RAISED AS errors FROM performance_schema.events_errors_summary_global_by_error WHERE ERROR_NUMBER=1461");
 const point={label,...Object.fromEntries(status.map(s=>[s.Variable_name,Number(s.Value)])),connectionsWithHandles:Number(current.connections),maxPerConnection:Number(current.maxPerConnection||0),errors1461:Number(fail.errors)};
 result.budget.push(point);
 return point;
}
// Retain only digests and table names when late handles appear on the same fixture.
async function handles(){
 const [rows]=await monitor.query('SELECT OWNER_THREAD_ID AS threadId, STATEMENT_ID AS handleId, SHA2(SQL_TEXT,256) AS digest, SQL_TEXT AS sqlText FROM performance_schema.prepared_statements_instances');
 return rows.map(r=>({id:r.threadId+'/'+r.handleId,digest:r.digest,
  table:r.sqlText.match(/\b(?:FROM|UPDATE|INTO)\s+`?([a-z0-9_]+)/i)?.[1]||'unknown'}));
}
async function read(path){
 const res=await api(path);
 const data=await res.json();
 if(path.includes('platform')) assert.equal(data.account.email,pmEmail);
 else assert.ok(data.coreToken);
 const timing=res.headers.get('server-timing')||'';
 const metrics=Object.fromEntries([...timing.matchAll(/([a-zA-Z]+);dur=([\d.]+)(?:;desc="(\d+)")?/g)].map(m=>[m[1],{ms:Number(m[2]),count:m[3]?Number(m[3]):undefined}]));
 assert.ok(metrics.sql?.count > 0 && metrics.dbWork?.count > 0,'Start an instrumented benchmark server');
 const fingerprint=res.headers.get('x-workbench-templates');
 assert.match(fingerprint||'',/^[a-f0-9]{64}$/);
 return {...metrics,templates:{fingerprint,count:Number(res.headers.get('x-workbench-template-count'))}};
}
try {
 monitor=await mysql.createConnection({...options,user:'root',password:readSecrets(paths).root});
 const [[limits]]=await monitor.query('SELECT @@global.max_prepared_stmt_count AS globalLimit, @@performance_schema AS enabled');
 assert.ok(limits.enabled);
 // One benchmark process loads the launcher's pool and the RSC pool.
 const poolBudget=2*options.connectionLimit*options.maxPreparedStatements;
 result.limits={globalLimit:limits.globalLimit,poolBudget,cachePerConnection:options.maxPreparedStatements,connectionsPerPool:options.connectionLimit};
 assert.ok(poolBudget<limits.globalLimit,'Two application pools leave no global headroom');
 const first=await stats('before-login');
 const prepared=await api('/api/session',{method:'PUT'});
 headers.cookie=prepared.headers.getSetCookie()[0].split(';')[0];
 await (await api('/api/session',{method:'POST',body:JSON.stringify({email:pmEmail,password:'lifewood-demo'})})).json();
 // Verify the live server authenticated against the owned database.
 const [[session]]=await fixture.query("SELECT COUNT(*) AS n FROM account_sessions WHERE account_email=? AND token_hash=SHA2(?,256) AND revoked_reason=''",[pmEmail,decodeURIComponent(headers.cookie.split('=').slice(1).join('='))]);
 assert.equal(Number(session.n),1);
 // The first core read on a new backend also validates schema readiness once.
 // Keep its full timing and SQL fingerprint as a separate cold observation.
 result.firstCore=await read('/api/platform?view=core');
 await stats('after-first-core');
 let previousHandles=[];
 result.lateHandles=[];
 for(let i=1;i<=100;i++){
  const concurrent=i%2===0;
  const calls=[read('/api/platform?view=core')];
  if(concurrent)calls.push(read('/api/sync?view=core'));
  const [core,sync]=await Promise.all(calls);
  result.rows.push({i,concurrent,core,sync});
  const observed=await stats(i);
  if(i===50 || (i>50 && observed.Prepared_stmt_count!==result.budget.at(-2).Prepared_stmt_count)){
   const currentHandles=await handles();
   if(i>50){
    const ids=new Set(previousHandles.map(h=>h.id)),digests=new Set(previousHandles.map(h=>h.digest));
    for(const h of currentHandles)if(!ids.has(h.id))result.lateHandles.push({iteration:i,...h,textAlreadyResident:digests.has(h.digest)});
   }
   previousHandles=currentHandles;
  }
  // Stop early with headroom, before another read can add templates.
  assert.ok(observed.Prepared_stmt_count<=poolBudget,'Global statement count exceeded the two-pool budget');
  assert.ok(observed.maxPerConnection<=112,'Working set exceeded the project budget of 112 templates per connection');
  assert.equal(observed.errors1461,first.errors1461);
 }
 for(const key of ['core','sync']){
  const shapes=result.rows.flatMap(row=>row[key]?[row[key].templates.fingerprint]:[]);
  assert.equal(new Set(shapes).size,1,'Fixed dataset produced changing '+key+' prepared SQL text');
 }
 const stable=result.budget.filter(s=>Number.isInteger(s.label)&&s.label>=50);
 result.steadyRange=[Math.min(...stable.map(s=>s.Prepared_stmt_count)),Math.max(...stable.map(s=>s.Prepared_stmt_count))];
 // A fresh prepared statement on every equivalent request must not be hidden by LRU eviction.
 const windowStart=stable[0],windowEnd=stable.at(-1);
 result.steadyChurn={prepared:windowEnd.Com_stmt_prepare-windowStart.Com_stmt_prepare,closed:windowEnd.Com_stmt_close-windowStart.Com_stmt_close};
} catch(error){
 result.errors.push(error.message);
 throw error;
} finally {
 if(headers.cookie)await api('/api/session',{method:'DELETE'}).catch(()=>{});
 await monitor?.end();
 await fixture.end();
 writeFileSync(destination,JSON.stringify(result,null,2));
}
console.log(JSON.stringify({reads:result.rows.length,steadyRange:result.steadyRange,churn:result.steadyChurn}));
