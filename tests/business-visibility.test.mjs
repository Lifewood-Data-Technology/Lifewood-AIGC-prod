import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import { businessFixture, email, lifecycle } from './business-deletion-fixture.mjs';
import { uiModule } from './ui-module.mjs';
const uploadPolicy=await import(await uiModule(new URL('../lib/upload-policy.ts',import.meta.url)));
const visibility=await import(await uiModule(new URL('../db/business-visibility.ts',import.meta.url)));
const integrity=await import(await uiModule(new URL('../db/file-integrity.ts',import.meta.url)));
const security=await import(await uiModule(new URL('../lib/security-controls.ts',import.meta.url)));
const production=await import(await uiModule(new URL('../db/production-file-access.ts',import.meta.url)));
const taskAccess=await import(await uiModule(new URL('../lib/task-file-access.ts',import.meta.url)));
const mutation=await import(await uiModule(new URL('../db/mutation-guard.ts',import.meta.url)));
async function extracted(path,names){const source=await readFile(new URL(path,import.meta.url),'utf8'),ast=ts.createSourceFile(path,source,ts.ScriptTarget.Latest,true);return ts.transpileModule(ast.statements.filter(n=>names.includes(ts.isFunctionDeclaration(n)?n.name?.text:ts.isVariableStatement(n)?n.declarationList.declarations[0]?.name?.text:'' )).map(n=>n.getText(ast).replace(/^export\s+/,'')).join('\n'),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.None}}).outputText;}
const functions=['liveSalesFinalSql','getPlatformData','canAccessProject','canAccessLanguage','projectScope','languageScope','clientScope','clientScopeIncludingRecycled','normalizedWorkflowStatus','aggregateWorkflowStatus','workflowStatuses','projectDirectories','projectDirectoryDefinitions','folderAreaVisible','folderArea','fileRecord','publicShareRow','directProjectRequestEditableSql'];
const code=await extracted('../db/backend.ts',functions);
const recycleCode=await extracted('../db/business-recycle.ts',['pending','requestAccess','actorFor','recycledBusiness','mutateBusiness']);
async function fixture(){const f=await businessFixture();
 const roles={client:email,project:'pm@fixture.example.test',production:'editor@fixture.example.test',quality:'qc@fixture.example.test',system:'admin@fixture.example.test'};
 for(const [access,address]of Object.entries(roles))if(access!=='client')await f.seed('accounts',{id:access,email:address,access_group:access,name:access,status:'active',must_change_password:0,management_revision:1});
 await f.db.prepare("UPDATE language_projects SET editor_email=?,reviewer_email=? WHERE id='task'").bind(roles.production,roles.quality).run();
 await f.db.prepare("UPDATE share_links SET expires_at='2099-01-01T00:00:00.000Z' WHERE id='share'").run();
 const getAccount=async address=>{const row=await f.db.prepare('SELECT * FROM accounts WHERE email=?').bind(address).first();return row?{email:address,name:row.name,access:row.access_group,mustChangePassword:false}:null;};
 const deps={...(await import("../db/deseret-brief-projection.ts")),...(await import("../db/deseret-video-aspect.ts")),...uploadPolicy,...visibility,...integrity,...security,...production,...taskAccess,...mutation,...lifecycle,database:()=>f.db,workflowSubmissionDatabase:()=>f.db,getAccount,accountCapabilities:async()=>({'customers.manage':true,'projects.manage':true}),requireCapability:async()=>{},getManagedAccounts:async()=>[],storageLocation:()=>({provider:'local-fixture'}),zhipuRuntime:()=>({models:[]})};
 const api=new Function(...Object.keys(deps),code+'\n'+recycleCode+'\nreturn {getPlatformData,canAccessProject,canAccessLanguage,fileRecord,publicShareRow,recycledBusiness,mutateBusiness};')(...Object.values(deps));
 return {...f,api,roles,getAccount};
}

test('all role platform collections exclude a customer from lock admission through final cleanup',async t=>{
 const f=await fixture();t.after(f.close);
 await f.seed('project_requests',{id:'request',client_id:'client',project_id:'project',sales_email:email,pm_email:f.roles.project,status:'accepted'});
 await f.seed('notifications',{id:'notification',recipient_account_id:'sales-account',recipient_email:email,target_type:'project',target_id:'project'});
 await f.seed('language_assignment_history',{id:'assignment',language_project_id:'task'});
 for(const role of ['client','project','production','quality']){const before=await f.api.getPlatformData(f.roles[role]);assert.equal(before.projects.length,1,role);assert.equal(before.languages.length,1,role);}
 const request=await f.request();
 // A preparing lock invalidates reads even before deleted_at is written.
 await f.seed('business_deletion_locks',{scope_id:'customer:client',job_id:'preflight'});
 for(const role of Object.keys(f.roles)){const after=await f.api.getPlatformData(f.roles[role]);for(const key of ['clients','projects','languages','videos','files','fileRecords','fileVersions','folders','projectRequests','shares','notifications','assignmentHistory'])assert.equal(after[key].length,0,`${role}.${key}`);}
 await f.db.prepare("DELETE FROM business_deletion_locks WHERE job_id='preflight'").run();
 const started=await f.service.start(email,request);
 assert.equal((await f.api.getPlatformData(email)).projects.length,0);
 await f.service.resume(email,started.id);
 assert.equal((await f.api.getPlatformData(email)).projects.length,0);
});

test('direct project, task, file and public-share reads reject a locked project while preserving sibling access',async t=>{
 const f=await fixture();t.after(f.close);
 await f.seed('projects',{id:'sibling',client_id:'client',sales_email:email,project_owner_email:f.roles.project,status:'制作中'});
 for(const role of ['client','project','production','quality'])assert.equal(await f.api.canAccessProject(await f.getAccount(f.roles[role]),'project'),true);
 assert.ok(await f.api.fileRecord('file'));assert.ok(await f.api.publicShareRow('synthetic-share'));
 await f.seed('business_deletion_locks',{scope_id:'project:project',job_id:'pending'});
 for(const role of ['client','project','production','quality']){const actor=await f.getAccount(f.roles[role]);assert.equal(await f.api.canAccessProject(actor,'project'),false);assert.equal(await f.api.canAccessLanguage(actor,'task'),false);}
 assert.equal(await f.api.fileRecord('file'),null);
 await assert.rejects(f.api.publicShareRow('synthetic-share'),/LINK_INVALID/);
 assert.equal(await f.api.canAccessProject(await f.getAccount(email),'sibling'),true);
 await f.db.prepare("DELETE FROM business_deletion_locks WHERE job_id='pending'").run();
 await f.db.prepare("UPDATE projects SET deleted_at='2026-10-15' WHERE id='project'").run();
 assert.equal(await f.api.fileRecord('file'),null);assert.equal(await f.api.canAccessLanguage(await f.getAccount(email),'task'),false);
});

test('legacy recycle lists keep historical soft deletes but never offer permanent deletion recovery',async t=>{
 const f=await fixture();t.after(f.close);
 await f.seed('clients',{id:'old-client',name:'Historical recycle',owner_email:email,deleted_at:'2026-01-01',revision:1,status:'Active'});
 await f.seed('project_requests',{id:'old-request',client_id:'old-client',sales_email:email,deleted_at:'2026-01-01',status:'submitted'});
 const started=await f.service.start(email,await f.request());
 const listed=await f.api.recycledBusiness(email);assert.deepEqual(listed.map(x=>x.id).sort(),['old-client','old-request']);
 await assert.rejects(f.api.mutateBusiness(email,{operation:'restore-customer',id:'client',revision:1}),e=>e.code==='BUSINESS_DELETED');
 assert.equal((await f.db.prepare("SELECT deleted_at FROM clients WHERE id='client'").first()).deleted_at===null,false);
 assert.equal((await f.service.status(email,started.id)).state,'pending');
});


test('ordinary notifications without a business target keep their existing visibility',async t=>{
 const f=await fixture();t.after(f.close);
 await f.seed('notifications',{id:'general',recipient_account_id:'sales-account',recipient_email:email,target_type:null,target_id:null,type:'system'});
 assert.deepEqual((await f.api.getPlatformData(email)).notifications.map(row=>row.id),['general']);
 await f.seed('business_deletion_locks',{scope_id:'customer:client',job_id:'pending'});
 assert.deepEqual((await f.api.getPlatformData(email)).notifications.map(row=>row.id),['general']);
});
