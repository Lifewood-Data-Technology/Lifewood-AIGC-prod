import {regressionTarget,assertRunMarker} from '../scripts/mysql/regression-target.mjs';
import assert from 'node:assert/strict';
import {readFileSync,realpathSync} from 'node:fs';
import {DatabaseSync as SqliteDatabaseSync,backup as sqliteBackup} from 'node:sqlite';
import {Worker} from 'node:worker_threads';
class MysqlFixture {
 constructor(path,options={}){
  if(path!==process.env.AIGC_TEST_DB||process.env.MYSQL_DATABASE!==regressionTarget().database)throw Error('MySQL fixture requires its isolated test database marker');
  this.buffer=new SharedArrayBuffer(32*1024*1024);this.state=new Int32Array(this.buffer,0,2);this.bytes=new Uint8Array(this.buffer,8);this.readOnly=!!options.readOnly;
  this.worker=new Worker(new URL('./mysql-fixture-worker.mjs',import.meta.url),{workerData:{buffer:this.buffer}});this.worker.unref();
 }
 call(operation,sql='',values=[]){
  if(this.readOnly&&operation==='run')throw Error('Read-only fixture');
  Atomics.store(this.state,0,0);this.worker.postMessage({operation,sql,values,readOnly:this.readOnly});
  if(Atomics.wait(this.state,0,0,120000)==='timed-out')throw Error('MySQL fixture operation timed out');
  const message=JSON.parse(new TextDecoder().decode(this.bytes.slice(0,Atomics.load(this.state,1))));
  if(message.error)throw Object.assign(new Error(message.error.message),{code:message.error.code});return message.result;
 }
 prepare(sql){return {all:(...values)=>this.call('all',sql,values).results,get:(...values)=>this.call('all',sql,values).results[0],run:(...values)=>{const r=this.call('run',sql,values);return {changes:r.meta.changes,lastInsertRowid:r.meta.last_row_id};}};}
 exec(sql){return this.call('exec',sql);}
 close(){try{this.call('close');}finally{void this.worker.terminate();}}
}
export class DatabaseSync {
 constructor(path,options={}){return process.env.AIGC_TEST_DATABASE==='mysql'&&path!==':memory:'?new MysqlFixture(path,options):new SqliteDatabaseSync(path,options);}
}
export const backup=(source,path)=>{if(source instanceof MysqlFixture)throw Error('Use explicit isolated MySQL fixture snapshots');return sqliteBackup(source,path);};
export function assertFixturePath(value,sqlitePattern,message){
 if(process.env.AIGC_TEST_DATABASE!=='mysql'){assert.match(value,sqlitePattern,message);return;}
 assert.equal(process.env.MYSQL_DATABASE,regressionTarget().database,'MySQL fixtures must use the dedicated test database');
 assert.equal(realpathSync(value),realpathSync(process.env.AIGC_TEST_DB),'Only this run fixture marker is allowed');
 const marker=JSON.parse(readFileSync(value,'utf8'));
 assertRunMarker(marker);assert.equal(marker.run,process.env.AIGC_TEST_RUN);assert.match(marker.run,/^[a-f0-9-]{36}$/);
}
