// Test-only preload. Time the production driver's actual SQL round trips per HTTP request.
import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash} from 'node:crypto';
import {Server} from 'node:http';
import {createRequire,registerHooks} from 'node:module';
import {resolve} from 'node:path';
const require=createRequire(resolve('package.json'));
const mysql=require('mysql2/promise');
const trace=new AsyncLocalStorage();
const seen=new WeakSet();
// Stage timings are cumulative driver wall time, including transport and scheduling.
function stage(name,sql) {
 if(name==='beginTransaction')return 'dbBegin';
 if(name==='commit')return 'dbCommit';
 if(name==='rollback')return 'dbRollback';
 if(name==='query'){
  if(sql.startsWith('START TRANSACTION'))return 'dbBegin';
  if(sql.startsWith('SELECT GET_LOCK('))return 'dbLock';
  if(sql.startsWith('DO RELEASE_LOCK('))return 'dbUnlock';
  if(sql.startsWith('SET NAMES '))return 'dbCharset';
  if(sql.startsWith('SET SESSION sql_mode'))return 'dbMode';
  if(sql.startsWith('SET TRANSACTION '))return 'dbIsolation';
 }
 return 'dbWork';
}
function fingerprint(current,name,sql){
 if(current.templates && name==='execute')current.templates.add(String(sql));
}
function record(current,key,elapsed){
 const item=current.stages[key]??={ms:0,count:0};
 item.ms+=elapsed;
 item.count++;
}
function tracePool(pool){
 if(seen.has(pool))return pool;
 seen.add(pool);
 // Direct autocommit methods on PromisePool use mysql2's callback pool internally,
 // bypassing PromisePool.getConnection. Count them once at their public boundary.
 for(const name of ['query','execute']){
  const original=pool[name];
  pool[name]=async function(...args){
   const current=trace.getStore();
   if(!current)return original.apply(this,args);
   fingerprint(current,name,args[0]);
   const start=performance.now();
   try{return await original.apply(this,args);}
   finally{
    const ms=performance.now()-start;
    record(current,stage(name,String(args[0])),ms);
    current.sqlMs+=ms;current.sqlCount++;
    current.readMs+=ms;current.readCount++;
   }
  };
 }
 const get=pool.getConnection;
 pool.getConnection=async function(...values){
  const request=trace.getStore(), acquireAt=performance.now();
  const conn=await get.apply(this,values);
  if(request)record(request,'dbPoolAcquire',performance.now()-acquireAt);
  for(const name of ['query','execute','beginTransaction','commit','rollback']){
   const original=conn[name];
   conn[name]=async function(...params){
    const current=trace.getStore();
    if(!current)return original.apply(this,params);
    fingerprint(current,name,params[0]);
    const start=performance.now();
    const data=name==='execute'||(name==='query'&&/^\s*(SELECT|WITH)\b/i.test(String(params[0]))&&!String(params[0]).includes('GET_LOCK('));
    try {return await original.apply(this,params);}
    finally{
     const ms=performance.now()-start;
     record(current,stage(name,String(params[0])),ms);
     current.sqlMs+=ms;current.sqlCount++;
     if(data){current.readMs+=ms;current.readCount++;}
    }
   };
  }
  return conn;
 };
 return pool;
}
// The production RSC bundle embeds a separate mysql2 copy. Wrap its pool at the
// driver's constructor as the build loads, leaving SQL, bytes and files intact.
globalThis.__workbenchPerfPool=tracePool;
const createPool=mysql.createPool;
mysql.createPool=function(...args){return tracePool(createPool.apply(this,args));};
registerHooks({load(url,context,next){
 const loaded=next(url,context);
 if(!url.includes('/dist-mysql/server/')||!url.endsWith('.js')||!loaded.source)return loaded;
 const source=typeof loaded.source==='string'?loaded.source:Buffer.from(loaded.source).toString('utf8');
 if(!source.includes('acquireBatchLock('))return loaded;
 const pattern=/this\.pool=([\w$]+\.createPool\([\w$]+\))(?=\}prepare\()/g;
 const patched=source.replace(pattern,'this.pool=globalThis.__workbenchPerfPool($1)');
 if(source.includes('async acquireBatchLock(')&&patched===source)throw Error('RSC driver changed: verify its pool timing probe');
 return {...loaded,source:patched};
}});
const emit=Server.prototype.emit;
Server.prototype.emit=function(event,...args){
 if(event!=='request'||!args[0].url?.startsWith('/api/'))return emit.call(this,event,...args);
 const [,response]=args;
 const start=performance.now(),current={templates:args[0].headers['x-workbench-budget']==='1'?new Set():null,stages:{},sqlMs:0,sqlCount:0,readMs:0,readCount:0};
 const writeHead=response.writeHead;
 response.writeHead=function(...values){
  if(current.templates){
   const texts=[...current.templates].sort();
   this.setHeader('X-Workbench-Templates',createHash('sha256').update(JSON.stringify(texts)).digest('hex'));
   this.setHeader('X-Workbench-Template-Count',String(texts.length));
  }
  this.setHeader('Server-Timing',[
   'app;dur='+(performance.now()-start).toFixed(2),
   'sql;dur='+current.sqlMs.toFixed(2)+';desc="'+current.sqlCount+'"',
   'queries;dur='+current.readMs.toFixed(2)+';desc="'+current.readCount+'"',
   ...Object.entries(current.stages).map(([name,item])=>name+';dur='+item.ms.toFixed(2)+';desc="'+item.count+'"'),
  ].join(', '));
  return writeHead.apply(this,values);
 };
 return trace.run(current,()=>emit.call(this,event,...args));
};
