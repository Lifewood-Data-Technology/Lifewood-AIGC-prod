import {regressionTarget} from '../scripts/mysql/regression-target.mjs';
import {assertRegressionLease} from './regression-lease.mjs';
await assertRegressionLease();
import {parentPort,workerData} from 'node:worker_threads';
import {MySqlDatabase} from '../db/mysql/driver.ts';
import {lex,split,word} from '../db/mysql/sql.ts';
import {loadRegressionEnvironment as loadEnvironment} from '../scripts/mysql/environment.mjs';
const state=new Int32Array(workerData.buffer,0,2),bytes=new Uint8Array(workerData.buffer,8);
let db,connection,transactionState={changes:0};
function respond(value){let data=new TextEncoder().encode(JSON.stringify(value));if(data.length>bytes.length)data=new TextEncoder().encode(JSON.stringify({error:{message:'Fixture response exceeds bounded buffer'}}));bytes.set(data);Atomics.store(state,1,data.length);Atomics.store(state,0,1);Atomics.notify(state,0);}
try{loadEnvironment();if(process.env.MYSQL_DATABASE!==regressionTarget().database)throw Error('Unsafe fixture database');db=new MySqlDatabase();}catch(error){respond({error:{message:error.message}});}
parentPort.on('message',async({operation,sql,values,readOnly})=>{
 try{
  if(!db)throw Error('Fixture is unavailable');
  if(operation==='close'){if(connection){await connection.rollback();await db.releaseBatchLock(connection);connection.release();connection=undefined;}await db.close();respond({result:null});return;}
  if(readOnly&&!/^\s*(SELECT|SHOW|PRAGMA)\b/i.test(sql))throw Error('Read-only fixture');
  if(operation==='exec'){
   for(const tokens of split(lex(sql),';').filter(t=>t.length)){
    if(word(tokens[0],'PRAGMA')&&word(tokens[1],'busy_timeout'))continue; // SQLite busy timeout has no SQL meaning; MySQL uses its transaction lock timeout.
    if(word(tokens[0],'BEGIN')){if(connection)throw Error('Nested transaction');connection=await db.pool.getConnection();await db.acquireBatchLock(connection);await connection.query("SET SESSION sql_mode='STRICT_TRANS_TABLES,NO_BACKSLASH_ESCAPES,PIPES_AS_CONCAT'");await connection.query('SET NAMES utf8mb4 COLLATE utf8mb4_0900_bin');await connection.beginTransaction();transactionState={changes:0};continue;}
    if(word(tokens[0],'COMMIT')||word(tokens[0],'ROLLBACK')){if(!connection)throw Error('No active transaction');await connection[word(tokens[0],'COMMIT')?'commit':'rollback']();await db.releaseBatchLock(connection);connection.release();connection=undefined;continue;}
    const statement=db.prepare(tokens.map(t=>t.text).join(' '));if(connection)await db.execute(connection,statement,transactionState);else await statement.run();
   }
   respond({result:null});return;
  }
  const statement=db.prepare(sql).bind(...values);
  const result=connection?await db.execute(connection,statement,transactionState):await statement.all();respond({result});
 }catch(error){respond({error:{code:error.code,message:error.code==='ER_DUP_ENTRY'?'UNIQUE constraint failed':error.code==='ER_CHECK_CONSTRAINT_VIOLATED'?'CHECK constraint failed: mutation_guard_current':error.code||error.message}});}
});
