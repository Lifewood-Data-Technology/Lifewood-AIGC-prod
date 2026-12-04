// Dedicated disposable Docker MySQL with tmpfs storage and a loopback-only connection.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, sep } from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import mysql from 'mysql2/promise';
import { MySqlDatabase } from '../db/mysql/driver.ts';
import { readMigrations } from '../scripts/mysql/migrations.mjs';
import { verifySchema } from '../scripts/mysql/verify-schema.mjs';
import { verifyTriggers } from '../scripts/mysql/verify-triggers.mjs';
import { uiModule } from './ui-module.mjs';
const visibility=await import(await uiModule(new URL('../db/business-visibility.ts',import.meta.url)));
import { businessFixture, seed, schema, lifecycle, email, middleware } from './business-deletion-fixture.mjs';

const folder=await mkdtemp(join(tmpdir(),'lifewood-lifecycle-isolated-'));
await writeFile(join(folder,'owner.json'),JSON.stringify({purpose:'synthetic-business-deletion',pid:process.pid}),{mode:0o600});
let migrations;
const forbidden=Object.keys(process.env).filter(k=>/^(MYSQL_|AIGC_TEST_|LIFEWOOD_ENV|DATABASE_URL|WASABI_|AWS_)/.test(k));
assert.deepEqual(forbidden,[],'Business configuration is forbidden in this isolated integration');
const exec=promisify(execFile),owner=randomUUID(),name='lifewood-lifecycle-'+owner;
const image='container-registry.oracle.com/mysql/community-server:8.4.13';
const password=randomUUID();
let container,db,connection,options;
const docker=async args=>(await exec('docker',args,{windowsHide:true,maxBuffer:1024*1024})).stdout.trim();
test.before(async()=>{
 await docker(['image','inspect',image]); // Never implicitly fetch a different version.
 container=await docker(['run','--detach','--rm','--name',name,'--label','lifewood.synthetic-owner='+owner,
  '--publish','127.0.0.1::3306','--tmpfs','/var/lib/mysql:rw','--env','MYSQL_ROOT_PASSWORD='+password,
  '--env','MYSQL_ROOT_HOST=%',image,'--innodb-buffer-pool-size=67108864','--performance-schema=OFF','--mysqlx=OFF']);
 const [info]=JSON.parse(await docker(['inspect',container]));
 assert.equal(info.Config.Labels['lifewood.synthetic-owner'],owner);
 assert.ok(info.Mounts.every(m=>m.Type==='tmpfs'),'No persistent volumes or host mounts');
 const binding=info.NetworkSettings.Ports['3306/tcp'][0];assert.equal(binding.HostIp,'127.0.0.1');
 options={host:'127.0.0.1',port:Number(binding.HostPort),user:'root',password,connectTimeout:1000};
 for(let i=0;i<180;i++){try{connection=await mysql.createConnection(options);break;}catch{await new Promise(r=>setTimeout(r,1000));}}
 assert.ok(connection,'Owned MySQL must start');
 const [[v]]=await connection.query('SELECT VERSION() version');assert.equal(v.version,'8.4.13');

const database='lifecycle_synthetic';
await connection.query(`CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`);
await connection.query(`USE ${database}`);
migrations=await readMigrations();
for(const migration of migrations){
 for(const statement of migration.statements)await connection.query(statement);
 await verifySchema(connection,migration.version);
 await verifyTriggers(connection,migrations.filter(m=>m.version<=migration.version).flatMap(m=>m.statements));
}
db=new MySqlDatabase({...options,database,connectionLimit:4});
});
test.after(async()=>{
 await db?.close();await connection?.end();
 if(container){const [info]=JSON.parse(await docker(['inspect',container]));assert.equal(info.Config.Labels['lifewood.synthetic-owner'],owner);await docker(['stop','--time','20',container]);}
 const marker=JSON.parse(await readFile(join(folder,'owner.json'),'utf8'));
 assert.equal(marker.pid,process.pid);
 assert.equal(marker.purpose,'synthetic-business-deletion');
 assert.equal(dirname(await realpath(folder)),await realpath(tmpdir()));
 await rm(folder,{recursive:true});
});
async function fixture() {
 for(const table of Object.keys(schema.tables))await connection.query('DELETE FROM `'+table+'`');
 return businessFixture({db,close:()=>{}},{async assertReady(){},async purge(key){const path=resolve(folder,'objects',key);assert.ok(path.startsWith(resolve(folder,'objects')+sep));await rm(path,{force:true});}});
}

test('all migration versions validate in order; unknown schema remains rejected',async()=>{
 await verifySchema(connection);await assert.rejects(verifySchema(connection,'0003'),/table count|Column count/);
 await connection.query('CREATE TABLE unexpected(id INT)');await assert.rejects(verifySchema(connection),/table count/);await connection.query('DROP TABLE unexpected');
});
test('only exact Test permits the known rates fixture; malformed shapes and unknown tables remain rejected',async()=>{
 await connection.query('CREATE TABLE mysql_test_rates_fixture LIKE security_rate_limits');
 await assert.rejects(verifySchema(connection),/forbidden outside Test/);
 await connection.query('DROP TABLE mysql_test_rates_fixture');
 await connection.query('CREATE DATABASE lifewood_aigc_test CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin');
 await connection.query('USE lifewood_aigc_test');
 try {
  for(const migration of migrations)for(const statement of migration.statements)await connection.query(statement);
  await connection.query('CREATE TABLE mysql_test_rates_fixture LIKE security_rate_limits');
  await verifySchema(connection);
  await connection.query('ALTER TABLE mysql_test_rates_fixture ADD unauthorized TEXT');
  await assert.rejects(verifySchema(connection),/fixture columns mismatch/);
  await connection.query('ALTER TABLE mysql_test_rates_fixture DROP COLUMN unauthorized');
  await connection.query('ALTER TABLE mysql_test_rates_fixture RENAME INDEX idx_security_rate_limits_expiry TO unexpected_fixture_index');
  await assert.rejects(verifySchema(connection),/fixture indexes mismatch/);
  await connection.query('DROP TABLE mysql_test_rates_fixture');
  await connection.query('CREATE TABLE mysql_test_rates_fixture LIKE security_rate_limits');
  await connection.query('ALTER TABLE mysql_test_rates_fixture MODIFY `key` VARCHAR(191) NOT NULL');
  await connection.query('ALTER TABLE mysql_test_rates_fixture ENGINE=MyISAM');
  await assert.rejects(verifySchema(connection),/fixture engine or collation mismatch/);
  await connection.query('DROP TABLE mysql_test_rates_fixture');
  await connection.query('CREATE TABLE mysql_test_rates_fixture LIKE security_rate_limits');
  await connection.query('ALTER TABLE mysql_test_rates_fixture CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
  await assert.rejects(verifySchema(connection),/fixture engine or collation mismatch/);
  await connection.query('DROP TABLE mysql_test_rates_fixture');
  await connection.query('CREATE TABLE mysql_test_rates_fixture LIKE security_rate_limits');
  await connection.query('CREATE TABLE unknown_test_fixture(id INT)');
  await assert.rejects(verifySchema(connection),/Unexpected business table count/);
  await connection.query('DROP TABLE unknown_test_fixture');
  await verifySchema(connection);
 }finally{await connection.query('USE lifecycle_synthetic');await connection.query('DROP DATABASE lifewood_aigc_test');}
});
test('MySQL transfer trigger revokes creator maintenance permanently without rewriting history',async()=>{
 await fixture();await db.prepare("UPDATE clients SET created_by='pm-original',creator_maintenance_active=1 WHERE id='client'").run();
 await db.prepare("UPDATE clients SET owner_email='new@fixture.example.test' WHERE id='client'").run();
 assert.deepEqual(await db.prepare("SELECT created_by,creator_maintenance_active FROM clients WHERE id='client'").first(),{created_by:'pm-original',creator_maintenance_active:0});
});
test('real MySQL guarded deletion and physical local object cleanup complete atomically',async()=>{
 const f=await fixture();
 for(const key of ['owned/file','owned/preview','owned/staged']){await mkdir(dirname(join(folder,'objects',key)),{recursive:true});await writeFile(join(folder,'objects',key),'synthetic');}
 await seed(db,'production_checkpoints',{id:'report',language_project_id:'task',status:'submitted'});
 await seed(db,'quality_rounds',{id:'quality',project_id:'project',language_project_id:'task',result:'approved'});
 const start=await f.service.start(email,await f.request());
 assert.equal(start.state,'pending');
 const result=await f.service.resume(email,start.id);assert.equal(result.state,'complete');
 await assert.rejects(readFile(join(folder,'objects/owned/file')),e=>e.code==='ENOENT');
 assert.equal(await db.prepare('SELECT COUNT(*) n FROM clients').first('n'),0);assert.equal(await db.prepare('SELECT COUNT(*) n FROM quality_rounds').first('n'),0);
 assert.equal(await db.prepare('SELECT COUNT(*) n FROM audit_logs').first('n'),2);
});
test('real MySQL rejects in-flight delete races and releases no lease prematurely',async()=>{
 const f=await fixture(), request=await f.request();
 await lifecycle.withBusinessOperation(db,['customer:client','project:project'],email,async()=>{await assert.rejects(f.service.start(email,request),e=>e.code==='STALE_RECORD');});
 assert.equal(await db.prepare('SELECT COUNT(*) n FROM business_deletion_jobs').first('n'),0);
 await f.service.start(email,request);
 const response=await middleware.businessLifecycleResponse(new Request('http://localhost:3003/api/files?id=file'),db,async()=>Response.json({unexpected:true}));assert.equal(response.status,404);
});
test('real MySQL tombstones reject late physical-key reuse and new project membership',async()=>{
 const f=await fixture();await f.service.start(email,await f.request());
 await assert.rejects(seed(db,'project_files',{id:'race-file',project_id:'other',object_key:'owned/file'}),/Business deletion has locked/);
 await assert.rejects(seed(db,'projects',{id:'race-project',client_id:'client',name:'late'}),/Business deletion has locked/);
 await assert.rejects(seed(db,'task_material_links',{id:'race-link',language_project_id:'outside-task',material_version_id:'file'}),/Business deletion has locked/);
 await assert.rejects(seed(db,'asset_collections',{id:'race-collection',final_file_id:'logical'}),/Business deletion has locked/);
 await assert.rejects(seed(db,'publish_records',{id:'race-publish',project_id:'outside-project',file_id:'file'}),/Business deletion has locked/);
 assert.equal(await db.prepare(`SELECT COUNT(*) n FROM projects p WHERE ${visibility.visibleProjectSql('p')}`).first('n'),0);
 assert.equal(await db.prepare("SELECT COUNT(*) n FROM project_files WHERE id='race-file'").first('n'),0);
});
test('real MySQL shared physical keys survive another project deletion',async()=>{
 const f=await fixture();await seed(db,'project_files',{id:'outside',project_id:'outside-project',object_key:'owned/file'});
 await mkdir(dirname(join(folder,'objects/owned/file')),{recursive:true});await writeFile(join(folder,'objects/owned/file'),'shared-synthetic');
 const start=await f.service.start(email,await f.request());assert.equal(start.summary.retainedObjects,1);
 await f.service.resume(email,start.id);assert.equal(await readFile(join(folder,'objects/owned/file'),'utf8'),'shared-synthetic');assert.ok(await db.prepare("SELECT id FROM project_files WHERE id='outside'").first());
});
test('persisted failure recovers after a new service instance without duplicate completed purge',async()=>{
 const f=await fixture(),called=[];
 const authority=async()=>({actor:{email,accountId:'sales-account',revision:1,access:'client'},condition:'1=1',values:[]});
 const first=lifecycle.createBusinessDeletionService({db,authority,storage:{async assertReady(){},async purge(key){called.push(key);if(key==='owned/preview')throw Error('synthetic loss');}}});
 const request=await f.request(),start=await first.start(email,request);await assert.rejects(first.resume(email,start.id),/synthetic loss/);
 const second=lifecycle.createBusinessDeletionService({db,authority,storage:{async assertReady(){},async purge(key){called.push(key);}}});
 assert.equal((await second.resume(email,start.id)).state,'complete');assert.equal(called.filter(k=>k==='owned/file').length,1);
});
