import {regressionTarget} from '../scripts/mysql/regression-target.mjs';
/** Test-only database advisory lock: held by the runner, verified by every mutating child. */
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import {loadRegressionEnvironment} from '../scripts/mysql/environment.mjs';
import {mysqlOptions} from '../db/mysql/config.ts';
export const lockName=()=>regressionTarget().database+':exclusive-regression';
async function connect(){loadRegressionEnvironment();const c=await mysql.createConnection(mysqlOptions());try{const [[r]]=await c.query('SELECT CURRENT_USER() account,DATABASE() db,@@hostname host');assert.equal(r.account,regressionTarget().account);assert.equal(r.db,regressionTarget().database);
 // Disposable run: the server must be the bound container (Docker's default hostname is the short container id).
 if(regressionTarget().disposable)assert.ok(typeof r.host==='string'&&r.host.length===12&&regressionTarget().container.startsWith(r.host),'RUN_DB_HOSTNAME: connected server is not the bound disposable container');
 return c;}catch(e){await c.end();throw e;}}
export async function acquireRegressionLease(){
 const c=await connect();try{const [[r]]=await c.execute('SELECT GET_LOCK(?,0) acquired,CONNECTION_ID() owner',[lockName()]);assert.equal(r.acquired,1,'REGRESSION_BUSY: another run owns Test resources');process.env.LIFEWOOD_TEST_LOCK_OWNER=String(r.owner);return async()=>{delete process.env.LIFEWOOD_TEST_LOCK_OWNER;await c.end();};}catch(e){await c.end();throw e;}
}
export async function assertRegressionLease(){
 loadRegressionEnvironment();assert.match(process.env.LIFEWOOD_TEST_LOCK_OWNER||'',/^\d+$/,'REGRESSION_LEASE_REQUIRED: start through run-regressions.mjs');
 const c=await connect();try{const [[r]]=await c.execute('SELECT IS_USED_LOCK(?) owner',[lockName()]);assert.equal(String(r.owner),process.env.LIFEWOOD_TEST_LOCK_OWNER,'REGRESSION_LEASE_LOST');}finally{await c.end();}
}
export async function checkPrecreatedTables(){
 const c=await connect();try{
 for(const [table,expected] of Object.entries({_lifewood_test_run:[['id','varchar(40)','NO','PRI'],['source','varchar(80)','NO','']],_lifewood_bootstrap:[['version','varchar(40)','NO','PRI'],['created_at','varchar(40)','NO','']]})){
 const [rows]=await c.query('SHOW COLUMNS FROM `'+table+'`');assert.deepEqual(rows.map(r=>[r.Field,r.Type,r.Null,r.Key]),expected,'PRECREATED_TABLE_MISMATCH: '+table);
 }
 const columns=async table=>(await c.query('SHOW COLUMNS FROM `'+table+'`'))[0];assert.deepEqual(await columns('mysql_test_rates_fixture'),await columns('security_rate_limits'),'PRECREATED_RATE_TABLE_MISMATCH');
 const index=async table=>(await c.query('SHOW INDEX FROM `'+table+'`'))[0].map(({Key_name,Non_unique,Seq_in_index,Column_name,Index_type})=>({Key_name,Non_unique,Seq_in_index,Column_name,Index_type}));assert.deepEqual(await index('mysql_test_rates_fixture'),await index('security_rate_limits'));
 }finally{await c.end();}
}
