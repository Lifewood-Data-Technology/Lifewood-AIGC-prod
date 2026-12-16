// Explicit standalone integration: creates its own disposable Docker MySQL (tmpfs, loopback only).
// Never loads app configuration, mounts a host directory, or uses an existing database.
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {randomUUID} from 'node:crypto';
import mysql from 'mysql2/promise';
import {MySqlDatabase} from '../db/mysql/driver.ts';
import {readMigrations} from '../scripts/mysql/migrations.mjs';
import {businessFixture,email,lifecycle} from './business-deletion-fixture.mjs';
import {uiModule} from './ui-module.mjs';
const guard=await import(await uiModule(new URL('../db/file-deletion-guard.ts',import.meta.url)));
const forbidden=Object.keys(process.env).filter(k=>/^(MYSQL_|AIGC_TEST_|LIFEWOOD_ENV|DATABASE_URL|WASABI_|AWS_)/.test(k));
assert.deepEqual(forbidden,[],'Business configuration is forbidden in this isolated integration');
const exec=promisify(execFile),owner=randomUUID(),name='lifewood-delete-rule-'+owner;
const image='container-registry.oracle.com/mysql/community-server:8.4.13';
const password=randomUUID(),minute=60000,iso=ms=>new Date(ms).toISOString(),uploader='editor@fixture.example.test';
let container,db,connection,serial=0;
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
 const options={host:'127.0.0.1',port:Number(binding.HostPort),user:'root',password,connectTimeout:1000};
 for(let i=0;i<180;i++){try{connection=await mysql.createConnection(options);break;}catch{await new Promise(r=>setTimeout(r,1000));}}
 assert.ok(connection,'Owned MySQL must start');
 const [[v]]=await connection.query('SELECT VERSION() version');assert.equal(v.version,'8.4.13');
 globalThis.__options=options;
});
test.after(async()=>{
 await db?.close();await connection?.end();
 if(container){const [info]=JSON.parse(await docker(['inspect',container]));assert.equal(info.Config.Labels['lifewood.synthetic-owner'],owner);await docker(['stop','--time','20',container]);}
});
// Each case gets its own synthetic database so fixture identities never collide.
async function fixture(){
 const database=`delete_rule_${++serial}`;
 await connection.query(`CREATE DATABASE ${database} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`);await connection.query(`USE ${database}`);
 for(const m of await readMigrations())for(const s of m.statements)await connection.query(s);
 await db?.close();db=new MySqlDatabase({...globalThis.__options,database,connectionLimit:2});
 return businessFixture({db,close:()=>{}});
}
const upload=(f,values={})=>{const id=values.id??randomUUID(),now=Date.now();return f.seed('direct_upload_sessions',{actor_email:uploader,state:'uploading',registration_id:randomUUID(),scopes_json:JSON.stringify(['project:project','customer:client']),payload_json:JSON.stringify({file:{name:'script-large.txt'}}),assets_json:'[]',created_at:iso(now-180*minute),updated_at:iso(now-120*minute),lease_expires_at:iso(now-105*minute),expires_at:iso(now+6*1440*minute),cleaned_at:null,claim_id:null,...values,id}).then(()=>id);};

test('MySQL: formal records alone do not protect an undelivered project; delivery does',async()=>{
 const f=await fixture();
 await f.seed('production_checkpoints',{id:'report',language_project_id:'task',status:'submitted',version_number:3});
 await f.seed('quality_rounds',{id:'qc-2',project_id:'project',language_project_id:'task',file_id:'file',round_number:2,reviewer_email:email,result:'rejected',comments:''});
 const review=await f.service.preview(email,{kind:'project',id:'project'});
 assert.ok(review.disclosure.files.items.find(item=>item.id==='file').references.some(item=>item.kind==='quality'&&item.number===2));
 await db.prepare("UPDATE language_projects SET status='已交付' WHERE id='task'").run();
 await assert.rejects(f.service.preview(email,{kind:'project',id:'project'}),e=>e.code==='PROJECT_HISTORY_PROTECTED'&&e.blockers[0].action==='archive_instead');
});

test('MySQL: blockers are listed and the owner cancellation notifies only an existing uploader',async()=>{
 const f=await fixture();
 await f.seed('accounts',{id:'editor-account',email:uploader,password_hash:'synthetic',name:'Synthetic editor',initials:'SE',access_group:'production',status:'active',must_change_password:0,management_revision:1});
 const idle=await upload(f),gone=await upload(f,{actor_email:'removed@fixture.example.test'});
 await assert.rejects(f.service.preview(email,{kind:'project',id:'project'}),e=>e.code==='BUSINESS_OPERATION_IN_PROGRESS'&&e.blockers.filter(item=>item.action==='cancel_upload').length===2);
 const calls=[],authority=async()=>({actor:{email,accountId:'sales-account',revision:1,access:'client'},condition:"EXISTS(SELECT 1 FROM accounts WHERE id='sales-account' AND status='active' AND management_revision=?)",values:[1]});
 const service=lifecycle.createBusinessDeletionService({db,storage:{async assertReady(){},async purge(){}},authority,uploads:{async cancel(actor,id){calls.push([actor,id]);await db.prepare("UPDATE direct_upload_sessions SET state='cancelled' WHERE id=?").bind(id).run();}}});
 const reviewed=async id=>(await db.prepare('SELECT updated_at FROM direct_upload_sessions WHERE id=?').bind(id).first()).updated_at;
 assert.equal((await service.cancelUpload(email,{projectId:'project',uploadId:idle,reviewedUpdatedAt:await reviewed(idle)})).ok,true);
 assert.equal((await service.cancelUpload(email,{projectId:'project',uploadId:gone,reviewedUpdatedAt:await reviewed(gone)})).ok,true);
 assert.deepEqual(calls.map(call=>call[0]),[uploader,'removed@fixture.example.test']);
 assert.equal((await db.prepare("SELECT COUNT(*) n FROM notifications WHERE type='upload_cancelled'").first()).n,1);
 assert.equal((await db.prepare("SELECT COUNT(*) n FROM audit_logs WHERE action='direct_upload.cancelled_by_project_owner'").first()).n,2);
});

test('MySQL: file deletion guard names the exact referenced version; the transaction recheck agrees',async()=>{
 const f=await fixture();
 await f.seed('aigc_file_versions',{id:'file-v2',file_id:'logical',storage_object_id:'store',version_number:2});
 await assert.rejects(guard.assertFileDeletable(db,{logicalFileId:'logical'}),e=>e.code==='FILE_VERSION_REFERENCED'&&/Version 1 is referenced by a share link/.test(e.message));
 await guard.assertFileDeletable(db,{versionId:'file-v2'});
 await db.prepare('DELETE FROM share_access_sessions').run();await db.prepare('DELETE FROM share_links').run();await guard.assertFileDeletable(db,{logicalFileId:'logical'});
 await f.seed('quality_rounds',{id:'qc-2',project_id:'project',language_project_id:'task',file_id:'file',round_number:2,reviewer_email:email,result:'rejected',comments:''});
 await assert.rejects(guard.assertFileDeletable(db,{versionId:'file'}),e=>/Version 1 is referenced by QC round 2\./.test(e.message));
 const free=async(sql,value)=>{const check=guard.versionsUnreferenced(sql==='?'?{versionId:value}:{logicalFileId:value});return (await db.prepare(`SELECT CASE WHEN ${check.sql} THEN 1 ELSE 0 END AS ok`).bind(...check.values).first()).ok;};
 assert.equal(Number(await free('?','file')),0);assert.equal(Number(await free('?','file-v2')),1);assert.equal(Number(await free('SELECT id FROM aigc_file_versions WHERE file_id=?','logical')),0);
});

test('MySQL: the owner cancel refuses a delivered project before touching the upload',async()=>{
 const f=await fixture();const id=await upload(f),calls=[];
 await db.prepare("UPDATE language_projects SET status='已交付' WHERE id='task'").run();
 const authority=async()=>({actor:{email,accountId:'sales-account',revision:1,access:'client'},condition:'1=1',values:[]});
 const service=lifecycle.createBusinessDeletionService({db,storage:{async assertReady(){},async purge(){}},authority,uploads:{async cancel(...args){calls.push(args);}}});
 const reviewed=(await db.prepare('SELECT updated_at FROM direct_upload_sessions WHERE id=?').bind(id).first()).updated_at;
 await assert.rejects(service.cancelUpload(email,{projectId:'project',uploadId:id,reviewedUpdatedAt:reviewed}),e=>e.code==='PROJECT_HISTORY_PROTECTED');assert.deepEqual(calls,[]);
});

// Review gap 2026-10-29: the real discard function on real MySQL. Only `./backend` (this disposable database, the
// already-authorized task context, a recording staging bucket) and `waitUntil` are replaced.
async function productionWorkspaceWithStubbedBackend(){
 const {readFile}=await import('node:fs/promises'),{createRequire,isBuiltin}=await import('node:module'),{pathToFileURL}=await import('node:url'),ts=(await import('typescript')).default;
 const require=createRequire(import.meta.url),dataUrl=text=>`data:text/javascript;base64,${Buffer.from(text).toString('base64')}`;
 const stubs={
  'db/backend.ts':dataUrl(`const f=()=>globalThis.__discardFixture;export async function productionWorkspaceContext(email,taskId){const x=f();if(email!==x.actor||taskId!==x.task)throw Error('unexpected context');return {db:x.db,actor:{email,access:'production'},task:{id:taskId,revision:1},access:{sql:'1=1',values:[]}};}export const deseretArchiveClosedStatuses=globalThis.__closedArchiveStatuses;export const productionBusinessDay=globalThis.__productionBusinessDay;export const workflowSubmissionDatabase=()=>f().db;export const productionStagingBucket=()=>({async delete(key){f().deleted.push(key);}});export const readableStorageFolders=()=>{throw Error('unused')};export const detectedUploadFile=readableStorageFolders,streamStoredObject=readableStorageFolders,ensureProductionWorkspaceFolders=readableStorageFolders,projectSummaryUpdateStatement=readableStorageFolders;`),
  // The real module would load the MySQL/Wasabi environment, which this test must not touch.
  'runtime/node-environment.ts':dataUrl('export const env={};export function waitUntil(promise){void promise.catch(()=>{});}'),
 };
 const cache=new Map();
 const load=async url=>{
  const stub=Object.entries(stubs).find(([suffix])=>url.pathname.endsWith('/'+suffix));if(stub)return stub[1];
  if(cache.has(url.href))return cache.get(url.href);
  const pending=(async()=>{
   let source=ts.transpileModule(await readFile(url,'utf8'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ES2022,jsx:ts.JsxEmit.ReactJSX}}).outputText.replace(/import\((["'])\.\/backend\1\)/g,`import(${JSON.stringify(stubs['db/backend.ts'])})`);
   for(const match of [...source.matchAll(/\bfrom\s+(["'])([^"']+)\1/g)]){
    let dependency;
    if(match[2].startsWith('.')){for(const ext of /\.tsx?$/.test(match[2])?['']:['.ts','.tsx']){const candidate=new URL(match[2]+ext,url);try{await readFile(candidate);dependency=await load(candidate);break;}catch(error){if(error.code!=='ENOENT')throw error;}}if(!dependency)throw Error(`Missing module ${match[2]}`);}
    else dependency=isBuiltin(match[2])?match[2]:pathToFileURL(require.resolve(match[2])).href;
    source=source.replace(match[0],`from ${JSON.stringify(dependency)}`);
   }
   return dataUrl(source);
  })();
  cache.set(url.href,pending);return pending;
 };
 return import(await load(new URL('../db/production-workspace.ts',import.meta.url)));
}

test('MySQL: a wrong-file discard is rejected and leaves the target and unrelated temporary files intact',async()=>{
 // 2026-12-14: production-workspace.ts has imported productionBusinessDay from ./backend since 6ca2dff (2026-12-10); the stub passes the real one through.
 const backend=await import("../db/backend.ts");
 globalThis.__closedArchiveStatuses=backend.deseretArchiveClosedStatuses;globalThis.__productionBusinessDay=backend.productionBusinessDay;
 const f=await fixture(),workspace=await productionWorkspaceWithStubbedBackend(),future=iso(Date.now()+6*1440*minute),deleted=[];
 globalThis.__discardFixture={db,actor:uploader,task:'task',deleted};
 await f.seed('language_projects',{id:'other-task',project_id:'project',video_id:'video',language:'French',language_code:'fr',status:'制作中'});
 const staged=(id,values)=>f.seed('production_staged_files',{id,language_project_id:'task',actor_email:uploader,original_name:`${id}.mp4`,object_key:`owned/${id}`,state:'ready',expires_at:future,...values});
 await staged('mine');await staged('mine-unrelated');await staged('someone-else',{actor_email:'other@fixture.example.test'});
 await staged('other-task',{language_project_id:'other-task'});await staged('committed',{state:'committed'});
 const snapshot=async()=>(await db.prepare("SELECT id,state,object_key,actor_email,language_project_id FROM production_staged_files WHERE id IN ('mine','mine-unrelated','someone-else','other-task','committed','staged') ORDER BY id").all()).results;
 const before=await snapshot();
 for(const id of ['someone-else','other-task','committed','missing-id'])
  await assert.rejects(workspace.discardStagedProductionFile(uploader,'task',id),e=>e.code==='STAGED_FILE_UNAVAILABLE'&&e.status===409,id);
 assert.deepEqual(await snapshot(),before,'no row changed on rejection');assert.deepEqual(deleted,[],'no storage object touched on rejection');
 // Positive control: the uploader's own ready file in this task is discarded, and only that one.
 assert.deepEqual(await workspace.discardStagedProductionFile(uploader,'task','mine'),{ok:true});
 const after=Object.fromEntries((await snapshot()).map(row=>[row.id,row]));
 assert.equal(after.mine.state,'expired');assert.deepEqual(deleted,['owned/mine']);
 for(const row of before.filter(row=>row.id!=='mine'))assert.deepEqual(after[row.id],row,row.id);
 delete globalThis.__discardFixture;
});

// Review 2026-10-29: the commit-time authority guards evaluated by MySQL itself. Real backend.ts
// functions are compiled from source against this disposable database; storage is a recording fake.
test('MySQL: the version delete rechecks account and task access in the write; the shared capability guard sees role changes',async()=>{
 const f=await fixture(),{compileBackend,backendRuntime}=await import('./real-path-harness.mjs'),runtime=await backendRuntime();
 const pm='pm@fixture.example.test',directory=permissions=>{const value=runtime.initialDirectory();value.memberships.push({email:pm,roleId:'project',departmentId:null,positionId:null});if(permissions)value.roles.find(role=>role.id==='project').permissions=permissions;return JSON.stringify(value);};
 await f.seed('accounts',{id:'editor-account',email:uploader,password_hash:'synthetic',name:'Synthetic editor',initials:'SE',access_group:'production',status:'active',must_change_password:0,management_revision:1});
 await f.seed('accounts',{id:'pm-account',email:pm,password_hash:'synthetic',name:'Synthetic PM',initials:'SP',access_group:'project',status:'active',must_change_password:0,management_revision:1});
 await db.prepare('UPDATE language_projects SET editor_email=? WHERE id=?').bind(uploader,'task').run();
 await f.seed('aigc_file_versions',{id:'old',file_id:'logical',storage_object_id:'store',version_number:2,created_by:uploader});
 await f.seed('project_files',{id:'old',project_id:'project',language_project_id:'task',directory:'03_项目制作',object_key:'owned/old',uploader_email:uploader,source:'project',status:'available'});
 const backend=compileBackend(['getAccount','publicAccount','accountDisplayName','requireCapability','accountCapabilities','accountCapabilitySnapshot','permissionKeys','rolePermissionDefaults','mutationAuthority','canAccessLanguage','languageScope','languageAccessGuard','folderArea','folderAreaAllowed','fileRecord','unreferencedProductionFileSql','assertManagedFileCanBeDeleted','softDeleteProjectFile'],{...runtime,database:()=>db,ensureBackend:async()=>{},fileBucket:()=>({})});
 const live=async()=>!(await db.prepare("SELECT deleted_at FROM project_files WHERE id='old'").first()).deleted_at;
 const batch=db.batch.bind(db);
 for(const [label,change,undo] of [
  ['disabled account',"UPDATE accounts SET status='disabled' WHERE email=?","UPDATE accounts SET status='active' WHERE email=?"],
  ['reassigned task',"UPDATE language_projects SET editor_email='someone-else@fixture.example.test' WHERE editor_email=?","UPDATE language_projects SET editor_email=? WHERE id='task'"],
 ]){
  let raced=false;db.batch=async statements=>{if(!raced&&statements.some(s=>/mutation_guards/.test(s.sql))){raced=true;await db.prepare(change).bind(uploader).run();}return batch(statements);};
  await assert.rejects(backend.softDeleteProjectFile(uploader,'old'),e=>e.code==='STALE_RECORD',label);
  db.batch=batch;assert.equal(raced,true,label);assert.equal(await live(),true,label);
  await db.prepare(undo).bind(uploader).run();
 }
 assert.deepEqual(await backend.softDeleteProjectFile(uploader,'old'),{ok:true},'positive control on MySQL');assert.equal(await live(),false);
 // Capability guard: true for the current directory, false once the PM's role loses projects.manage.
 await db.prepare("INSERT INTO settings(`key`,value,updated_at) VALUES('admin.directory.v1',?,?)").bind(directory(),new Date().toISOString()).run();
 const account=await backend.getAccount(pm),guarded=await backend.mutationAuthority(db,account,'projects.manage');
 const holds=async()=>Number((await db.prepare(`SELECT CASE WHEN ${guarded.sql} THEN 1 ELSE 0 END AS ok`).bind(...guarded.values).first()).ok);
 assert.equal(await holds(),1);
 await db.prepare("UPDATE settings SET value=? WHERE `key`='admin.directory.v1'").bind(directory(runtime.initialDirectory().roles.find(role=>role.id==='project').permissions.filter(item=>item!=='projects.write'))).run();
 assert.equal(await holds(),0);
});
test('MySQL: a failed project purge hides neither the customer nor a sibling; the customer waits and both complete',async()=>{
 const f=await fixture();
 await f.seed('projects',{id:'sibling',client_id:'client',name:'Synthetic sibling',project_owner_email:'pm@fixture.example.test',sales_email:email,revision:1,status:'制作中'});
 const visibility=await import(await uiModule(new URL('../db/business-visibility.ts',import.meta.url)));
 const visible=async()=>[(await f.db.prepare(`SELECT id FROM clients c WHERE ${visibility.visibleCustomerSql('c')}`).all()).results.map(r=>r.id),(await f.db.prepare(`SELECT id FROM projects p WHERE ${visibility.visibleProjectSql('p')} ORDER BY id`).all()).results.map(r=>r.id)];
 f.control.failKey='owned/file';
 const started=await f.service.start(email,await f.request('project','project'));
 await assert.rejects(f.service.resume(email,started.id),/synthetic failure/);
 assert.deepEqual(await visible(),[['client'],['sibling']]);
 await assert.rejects(f.service.preview(email,{kind:'customer',id:'client'}),e=>e.code==='PROJECT_DELETION_UNFINISHED'&&e.blockers[0].id===started.id&&e.blockers[0].state==='failed');
 f.control.failKey=null;
 assert.equal((await f.service.resume(email,started.id)).state,'complete');
 const customer=await f.service.start(email,await f.request('customer','client'));
 assert.equal((await f.service.resume(email,customer.id)).state,'complete');
 assert.deepEqual(await visible(),[[],[]]);
});

test('MySQL: migrate populated 0012, detect partial DDL, check native review guards and deletion lock',async()=>{
 const {verifySchema}=await import('../scripts/mysql/verify-schema.mjs');
 const {verifyTriggers}=await import('../scripts/mysql/verify-triggers.mjs');
 const migrations=await readMigrations(),older=migrations.filter(m=>m.version<'0013'),delta=migrations.find(m=>m.version==='0013');
 const name='delete_rule_'+(++serial);
 await connection.query('CREATE DATABASE '+name+' CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin');
 await connection.query('USE '+name);
 for(const m of older)for(const statement of m.statements)await connection.query(statement);
 await verifySchema(connection,'0012');await verifyTriggers(connection,older.flatMap(m=>m.statements));
 await db?.close();db=new MySqlDatabase({...globalThis.__options,database:name,connectionLimit:2});
 const f=await businessFixture({db,close:()=>{}});
 const [before]=await connection.query("SELECT * FROM share_links WHERE id='share'");
 await connection.query(delta.statements[0]);
 await assert.rejects(verifySchema(connection,'0013'),/table count/);
 // Resume only the known remaining statements in our own disposable database.
 for(const statement of delta.statements.slice(1))await connection.query(statement);
 await verifySchema(connection,'0013');await verifyTriggers(connection,migrations.flatMap(m=>m.statements));
 const [after]=await connection.query("SELECT * FROM share_links WHERE id='share'");
 const {scope_type,language_project_id,prefill_contact,...old}=after[0];
 assert.deepEqual(old,before[0]);assert.deepEqual([scope_type,language_project_id,Number(prefill_contact)],['file',null,0]);
 const link={project_id:'project',language_project_id:'task',scope_type:'language_task',file_id:'file',expires_at:'2099-01-01T00:00:00.000Z'};
 await f.seed('share_links',{...link,id:'task-link',token:'task-link-token'});
 await assert.rejects(f.seed('share_links',{...link,id:'different-scope',project_id:'other',token:'wrong-scope'}),/Task review is unavailable/);
 const record={project_id:'project',language_project_id:'task',file_version_id:'file'};
 const writeBlockedNote=()=>f.seed('share_review_releases',{...record,client_release_notes:'Blocked',revision:1});
 await db.prepare("UPDATE aigc_files SET status='deleted' WHERE id='logical'").run();
 await assert.rejects(writeBlockedNote(),/Review version is unavailable/);
 await db.prepare("UPDATE aigc_files SET status='available' WHERE id='logical'").run();
 await db.prepare("UPDATE project_files SET status='deleted' WHERE id='file'").run();
 await assert.rejects(writeBlockedNote(),/Review version is unavailable/);
 await db.prepare("UPDATE project_files SET status='available' WHERE id='file'").run();
 await f.seed('aigc_folders',{id:'parent-dir',project_id:'project',client_id:'client',language_project_id:'task',name:'Parent',node_type:'custom'});
 await db.prepare("UPDATE aigc_folders SET parent_folder_id='parent-dir' WHERE id='folder'").run();
 await db.prepare("UPDATE aigc_folders SET deleted_at=? WHERE id='parent-dir'").bind(new Date().toISOString()).run();
 await assert.rejects(writeBlockedNote(),/Review version is unavailable/);
 await db.prepare("DELETE FROM aigc_folders WHERE id='parent-dir'").run();
 await assert.rejects(writeBlockedNote(),/Review version is unavailable/);
 await db.prepare("UPDATE aigc_folders SET parent_folder_id=NULL WHERE id='folder'").run();
 await f.seed('share_review_releases',{...record,client_release_notes:'Notes',revision:1});
 const post={...record,share_link_id:'task-link',author_type:'customer',author_display_name:'Reader',body:'Comment'};
 await f.seed('share_review_comments',{...post,id:'parent'});
 await f.seed('share_review_comments',{...post,id:'reply',parent_comment_id:'parent'});
 await assert.rejects(f.seed('share_review_comments',{...post,id:'nested',parent_comment_id:'reply'}),/Review parent is unavailable/);
 await assert.rejects(f.seed('share_review_comments',{...post,id:'private-reply',parent_comment_id:'parent',visibility:'internal',author_type:'pm',author_account_email:email,share_link_id:null}),/Review parent is unavailable/);
 await assert.rejects(db.prepare("UPDATE share_review_comments SET body='different' WHERE id='reply'").run(),/identity cannot be changed/);
 await assert.rejects(db.prepare("UPDATE share_review_comments SET timecode_seconds=1 WHERE id='reply'").run(),/identity cannot be changed/);
 await assert.rejects(db.prepare("UPDATE share_review_comments SET author_display_name='changed' WHERE id='parent'").run(),/identity cannot be changed/);
 const receipt={...record,id:randomUUID(),action:'comment.create',actor_hash:'actor',request_hash:'request',result_id:'parent',share_link_id:'task-link'};
 await f.seed('share_review_receipts',receipt);
 await assert.rejects(f.seed('share_review_receipts',receipt),/Duplicate entry/);
 await assert.rejects(db.prepare('UPDATE share_review_receipts SET request_hash=? WHERE id=?').bind('changed',receipt.id).run(),/identity cannot be changed/);
 await assert.rejects(db.prepare("UPDATE share_review_receipts SET result_id='different' WHERE id=?").bind(receipt.id).run(),/identity cannot be changed/);
 await assert.rejects(db.prepare("UPDATE share_review_receipts SET result_revision=5 WHERE id=?").bind(receipt.id).run(),/identity cannot be changed/);
 await db.prepare("UPDATE share_review_comments SET deleted_at=?,updated_at=? WHERE id='reply'").bind(iso(Date.now()),iso(Date.now())).run();
 await db.prepare("UPDATE share_links SET enabled=0 WHERE id='task-link'").run();
 await assert.rejects(f.seed('share_review_comments',{...post,id:'revoked'}),/Source share is unavailable/);
 const job=await f.service.start(email,await f.request('project','project'));
 await assert.rejects(f.seed('share_review_receipts',{...receipt,id:randomUUID()}),/Task review is unavailable/);
 assert.equal((await f.service.resume(email,job.id)).state,'complete');
 for(const table of ['share_review_releases','share_review_comments','share_review_receipts'])assert.equal(Number((await connection.query('SELECT COUNT(*) AS n FROM '+table))[0][0].n),0);
 const trigger=delta.statements.find(s=>s.startsWith('CREATE TRIGGER trg_share_review_comments_review_insert '));
 await connection.query('DROP TRIGGER trg_share_review_comments_review_insert');
 await connection.query('CREATE TRIGGER trg_share_review_comments_review_insert BEFORE INSERT ON share_review_comments FOR EACH ROW SET NEW.body=NEW.body');
 await assert.rejects(verifyTriggers(connection,migrations.flatMap(m=>m.statements)),/Missing or changed/);
 await connection.query('DROP TRIGGER trg_share_review_comments_review_insert');await connection.query(trigger);
 await connection.query('ALTER TABLE share_review_comments DROP INDEX idx_review_task_visibility, ADD INDEX idx_review_task_visibility(language_project_id,visibility(100),created_at)');
 await assert.rejects(verifySchema(connection,'0013'),/Review index definition mismatch/);
});
