import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import ts from 'typescript';
import { crc32 } from 'node:zlib';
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
const functions=['liveSalesFinalSql','getPlatformData','readPlatformData','getWorkspaceScopeState','workspaceMembership','workspaceMembershipStatements','workspaceRequestScope','readPlatformFileDetails','getPlatformFiles','getPlatformDirectory','workspaceScopeToken','getWorkspaceSyncState','readWorkspaceSyncState','sha256','canAccessProject','canAccessLanguage','projectScope','languageScope','clientScope','clientScopeIncludingRecycled','normalizedWorkflowStatus','aggregateWorkflowStatus','workflowStatuses','projectDirectories','projectDirectoryDefinitions','folderAreaVisible','folderArea','fileRecord','publicShareRow','directProjectRequestEditableSql'];
const code=await extracted('../db/backend.ts',functions);
const recycleCode=await extracted('../db/business-recycle.ts',['pending','requestAccess','actorFor','recycledBusiness','mutateBusiness']);
async function fixture(){const f=await businessFixture();
 f.sqlite.function('CRC32', value => crc32(value));
 const roles={client:email,project:'pm@fixture.example.test',production:'editor@fixture.example.test',quality:'qc@fixture.example.test',system:'admin@fixture.example.test'};
 for(const [access,address]of Object.entries(roles))if(access!=='client')await f.seed('accounts',{id:access,email:address,access_group:access,name:access,status:'active',must_change_password:0,management_revision:1});
 await f.db.prepare("UPDATE language_projects SET editor_email=?,reviewer_email=? WHERE id='task'").bind(roles.production,roles.quality).run();
 await f.db.prepare("UPDATE share_links SET expires_at='2099-01-01T00:00:00.000Z' WHERE id='share'").run();
 const getAccount=async address=>{const row=await f.db.prepare('SELECT * FROM accounts WHERE email=?').bind(address).first();return row?{email:address,name:row.name,access:row.access_group,mustChangePassword:false}:null;};
 const deps={...(await import("../db/asset-browser.ts")),...(await import("../db/customer-access.ts")),...(await import("../db/deseret-brief-projection.ts")),...(await import("../db/deseret-video-aspect.ts")),...uploadPolicy,...visibility,...integrity,...security,...production,...taskAccess,...mutation,...lifecycle,database:()=>f.db,workflowSubmissionDatabase:()=>f.db,getAccount,accountCapabilities:async()=>({'customers.manage':true,'projects.manage':true}),requireCapability:async()=>{},getManagedAccounts:async()=>[],storageLocation:()=>({provider:'local-fixture'}),zhipuRuntime:()=>({models:[]})};
 const api=new Function(...Object.keys(deps),code+'\n'+recycleCode+'\nreturn {getPlatformData,getPlatformFiles,getPlatformDirectory,getWorkspaceSyncState,getWorkspaceScopeState,canAccessProject,canAccessLanguage,fileRecord,publicShareRow,recycledBusiness,mutateBusiness};')(...Object.values(deps));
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

test('scoped file reads preserve each role’s rows and submitted history, including the QC fallback', async t => {
  const f = await fixture();
  t.after(f.close);
  await f.db.prepare("UPDATE aigc_folders SET path_cache='/03_production' WHERE id='folder'").run();
  await f.db.prepare("UPDATE project_files SET directory='03_production' WHERE id='file'").run();
  await f.seed('aigc_file_versions', { id: 'submitted', file_id: 'logical', original_name: 'review.mp4', version_number: 2 });
  await f.seed('project_files', { id: 'submitted', project_id: 'project', language_project_id: 'task', directory: '03_production', status: 'pending_qc' });
  for (const [role, address] of Object.entries(f.roles)) {
    const legacy = await f.api.getPlatformData(address);
    const details = await f.api.getPlatformFiles(address);
    const core = await f.api.getPlatformData(address, 'core');
    const state = await f.api.getWorkspaceSyncState(address);
    assert.deepEqual(await f.api.getWorkspaceScopeState(address), {email: address, access: role, scopeToken: core.scopeToken});
    assert.equal(core.scopeToken, state.scopeToken, role);
    assert.equal(core.coreToken, state.coreToken, role);
    assert.equal(core.filesToken, state.filesToken, role);
    for (const version of details.fileVersions) assert.equal(version.project_id, 'project', role);
    for (const field of ['folders', 'fileRecords', 'fileVersions']) {
      assert.deepEqual(details[field], legacy[field], role + '.' + field);
      assert.deepEqual(core[field], []);
    }
    assert.deepEqual(core.files, legacy.files, role);
    if (role === 'quality') {
      assert.deepEqual(details.fileRecords.map(row => row.current_version_id), ['submitted']);
      assert.equal(details.fileRecords[0].original_name, 'review.mp4');
      assert.equal(details.fileRecords[0].thumbnail_object_key, null);
    }
    if (role === 'production') assert.deepEqual(details.fileVersions.map(row => row.id), ['submitted']);
    if (role === 'client' || role === 'system') assert.deepEqual(details.fileVersions, []);
  }
  await f.seed('business_deletion_locks', { scope_id: 'project:project', job_id: 'pending' });
  for (const address of Object.values(f.roles)) {
    assert.deepEqual(await f.api.getPlatformFiles(address), { folders: [], fileRecords: [], fileVersions: [] });
  }
  assert.equal(await f.api.getPlatformFiles('missing@fixture.example.test'), null);
});

test('core and file changes have independent tokens, and assignment withdrawal invalidates the previous scope', async t => {
  const f = await fixture();
  t.after(f.close);
  const sync = () => f.api.getWorkspaceSyncState(f.roles.production);
  const before = await sync();
  await f.seed('aigc_file_versions', { id: 'next', file_id: 'logical', version_number: 2 });
  const version = await sync();
  assert.equal(version.coreToken, before.coreToken);
  assert.notEqual(version.filesToken, before.filesToken);
  assert.notEqual(version.token, before.token);
  assert.equal(version.scopeToken, before.scopeToken);
  await f.seed('project_files', { id: 'next', project_id: 'project', language_project_id: 'task', status: 'pending_qc' });
  await f.db.prepare("UPDATE language_projects SET status='待质检', revision=revision+1 WHERE id='task'").run();
  const upload = await sync();
  assert.notEqual(upload.coreToken, version.coreToken);
  assert.notEqual(upload.filesToken, version.filesToken);
  assert.equal(upload.scopeToken, version.scopeToken);
  await f.db.prepare("UPDATE project_files SET status='delivered' WHERE id='next'").run();
  const delivered = await sync();
  assert.notEqual(delivered.coreToken, upload.coreToken);
  const pmBefore = await f.api.getWorkspaceSyncState(f.roles.project);
  const queries = [], prepare = f.db.prepare.bind(f.db);
  f.db.prepare = sql => { queries.push(sql); return prepare(sql); };
  const probe = await f.api.getWorkspaceScopeState(f.roles.project);
  assert.equal(probe.scopeToken, pmBefore.scopeToken);
  assert.ok(queries.every(sql => /FROM accounts WHERE email\s*=|SELECT 'request' AS kind/i.test(sql)), 'PM scope probe reads only authority and business membership');
  queries.length = 0;
  const coreOnly = await f.api.getWorkspaceSyncState(f.roles.project, 'core');
  assert.deepEqual(coreOnly, { coreToken: pmBefore.coreToken, scopeToken: pmBefore.scopeToken });
  assert.equal(queries.some(sql => /FROM aigc_file_versions version/.test(sql)), false);
  await f.db.prepare("UPDATE language_projects SET editor_email=NULL WHERE id='task'").run();
  const revoked = await sync();
  assert.notEqual(revoked.scopeToken, delivered.scopeToken);
  assert.equal(revoked.scopeToken, (await f.api.getPlatformData(f.roles.production, 'core')).scopeToken);
  assert.equal(revoked.scopeToken, (await f.api.getWorkspaceScopeState(f.roles.production)).scopeToken);
  assert.deepEqual(await f.api.getPlatformFiles(f.roles.production), { folders: [], fileRecords: [], fileVersions: [] });
  assert.equal((await f.api.getWorkspaceSyncState(f.roles.project)).scopeToken, pmBefore.scopeToken);
});

test('PM and sales scope changes track intake, customer maintenance and project ownership', async t => {
  const f = await fixture();
  t.after(f.close);
  const pm = f.roles.project, sales = f.roles.client, other = 'other@fixture.example.test';
  const read = async actor => {
    const body = await f.api.getPlatformData(actor, 'core');
    assert.equal((await f.api.getWorkspaceScopeState(actor)).scopeToken, body.scopeToken);
    assert.equal((await f.api.getWorkspaceSyncState(actor, 'core')).scopeToken, body.scopeToken);
    return body;
  };
  await f.seed('project_requests', {id:'intake', client_id:'client', sales_email:sales, pm_email:null, status:'submitted'});
  await f.seed('clients', {id:'unassigned-customer', name:'No projects', owner_email:sales, status:'Active'});
  const pmBefore = await read(pm), salesBefore = await read(sales);
  await f.db.prepare("UPDATE project_requests SET title='Ordinary change' WHERE id='intake'").run();
  await f.seed('projects', {id:'unrelated-project', client_id:'client', project_owner_email:other, sales_email:other});
  assert.equal((await read(pm)).scopeToken, pmBefore.scopeToken);
  assert.equal(pmBefore.projectRequests[0].id, 'intake');
  await f.db.prepare("UPDATE project_requests SET pm_email=? WHERE id='intake'").bind(other).run();
  const claimed = await read(pm);
  assert.deepEqual(claimed.projectRequests, []);
  assert.notEqual(claimed.scopeToken, pmBefore.scopeToken);
  assert.equal((await read(sales)).scopeToken, salesBefore.scopeToken);
  await f.db.prepare("UPDATE projects SET project_owner_email=? WHERE id='project'").bind(other).run();
  assert.notEqual((await read(pm)).scopeToken, claimed.scopeToken);
  await f.db.prepare("UPDATE clients SET created_by='project', creator_maintenance_active=1 WHERE id='client'").run();
  const maintained = await read(pm);
  assert.equal(maintained.clients.find(row => row.id === 'client').can_manage, true);
  await f.db.prepare("UPDATE clients SET creator_maintenance_active=0 WHERE id='client'").run();
  const relinquished = await read(pm);
  assert.notEqual(relinquished.scopeToken, maintained.scopeToken);
  assert.equal(relinquished.clients.find(row => row.id === 'client').can_manage, false);
  await f.db.prepare("UPDATE clients SET owner_email=? WHERE id='unassigned-customer'").bind(other).run();
  const removed = await read(sales);
  assert.notEqual(removed.scopeToken, salesBefore.scopeToken);
  assert.ok(!removed.clients.some(row => row.id === 'unassigned-customer'));
  // The sales project keeps the customer visible after customer maintenance changes hands.
  await f.db.prepare("UPDATE clients SET owner_email=? WHERE id='client'").bind(other).run();
  const readOnlyCustomer = await read(sales);
  assert.notEqual(readOnlyCustomer.scopeToken, removed.scopeToken);
  assert.equal(readOnlyCustomer.clients[0].can_manage, false);
});

test('moving a shared task folder revokes the editor’s cached core and detail file metadata', async t => {
  const f = await fixture();
  t.after(f.close);
  const editor = f.roles.production;
  for (const [id, code] of [['shared', '02'], ['working', '03']]) {
    await f.seed('aigc_folders', { id, folder_code: code, node_type: 'system', is_system: 1,
      language_project_id: 'task', project_id: 'project', parent_folder_id: null });
  }
  await f.db.prepare("UPDATE aigc_folders SET parent_folder_id='shared', path_cache='/02_shared/Folder' WHERE id='folder'").run();
  await f.db.prepare("UPDATE project_files SET directory='02_shared' WHERE id='file'").run();
  const before = await f.api.getPlatformData(editor, 'core');
  assert.deepEqual(before.files.map(row => row.id), ['file']);
  assert.deepEqual((await f.api.getPlatformFiles(editor)).fileVersions.map(row => row.id), ['file']);

  await f.db.prepare("UPDATE aigc_folders SET parent_folder_id='working', path_cache='/03_working/Folder', updated_at='2026-12-08' WHERE id='folder'").run();
  const after = await f.api.getPlatformData(editor, 'core');
  const poll = await f.api.getWorkspaceSyncState(editor, 'core');
  assert.deepEqual(after.files, []);
  assert.deepEqual((await f.api.getPlatformFiles(editor)).fileVersions, []);
  assert.equal((await f.api.getWorkspaceScopeState(editor)).scopeToken, after.scopeToken);
  assert.deepEqual(poll, { coreToken: after.coreToken, scopeToken: after.scopeToken });
  assert.notEqual(poll.scopeToken, before.scopeToken);
  assert.notEqual(poll.coreToken, before.coreToken);
  assert.notEqual(after.filesToken, before.filesToken);
});

test('bootstrap only acknowledges the token observed before the first business collection read', async t => {
  const f = await fixture();
  t.after(f.close);
  const pm = f.roles.project;
  const before = await f.api.getWorkspaceSyncState(pm);
  const prepare = f.db.prepare.bind(f.db);
  let changed = false;
  f.db.prepare = sql => {
    if (!changed && sql.startsWith('SELECT p.*, CASE')) {
      f.sqlite.prepare("UPDATE language_projects SET status='待质检', revision=revision+1 WHERE id='task'").run();
      changed = true;
    }
    return prepare(sql);
  };
  const core = await f.api.getPlatformData(pm, 'core');
  assert.equal(changed, true);
  assert.equal(core.coreToken, before.coreToken);
  assert.equal(core.filesToken, before.filesToken);
  assert.equal(core.languages[0].status, '待质检');
  assert.notEqual((await f.api.getWorkspaceSyncState(pm)).coreToken, core.coreToken);
});

test('directory pages contain only visible physical roots, a stable tie-breaker, and no file detail reads', async t => {
  const f = await fixture();
  t.after(f.close);
  for (let i = 0; i < 28; i++) {
    const id = 'project-' + String(i).padStart(2, '0');
    await f.seed('projects', { id, client_id: 'client', name: 'Same name', sales_email: email });
    await f.seed('aigc_folders', { id: 'root-' + id, project_id: id, node_type: 'project', name: 'Root' });
  }
  await f.seed('aigc_folders', { id: 'library', node_type: 'library_root', name: 'Assets' });
  await f.seed('business_deletion_locks', { scope_id: 'project:project-11', job_id: 'pending' });
  await f.db.prepare("UPDATE aigc_folders SET deleted_at='2026-01-01' WHERE project_id='project-23'").run();
  const queries = [];
  const prepare = f.db.prepare.bind(f.db);
  f.db.prepare = sql => { queries.push(sql); return prepare(sql); };
  const first = await f.api.getPlatformDirectory(f.roles.project, 0);
  const next = await f.api.getPlatformDirectory(f.roles.project, first.nextOffset);
  assert.equal(queries.length, 2, 'one authorized SQL read per page');
  assert.equal(first.folders.length, 24);
  assert.equal(first.folders[0].id, 'library');
  assert.equal(next.nextOffset, null);
  const ids = [...first.folders, ...next.folders].map(row => row.id);
  assert.equal(ids.length, 27);
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(ids.includes('root-project-11') || ids.includes('root-project-23'), false);
  assert.equal(queries.some(sql => /FROM (?:aigc_files|aigc_file_versions|project_files)/.test(sql)), false);
  for (const role of ['production', 'quality', 'client', 'system']) {
    await assert.rejects(() => f.api.getPlatformDirectory(f.roles[role], 0), e => e.status === 403);
  }
  assert.deepEqual(await f.api.getPlatformDirectory(f.roles.project, 999), { folders: [], nextOffset: null });
  assert.equal(await f.api.getPlatformDirectory('missing@fixture.example.test', 0), null);
  queries.length = 0;
  await f.api.getPlatformData(f.roles.project, 'core');
  assert.equal(queries.some(sql => /SELECT (?:af|afile|version)\.\*/.test(sql)), false);
});

test('asset links hide pending deletion and enforce the output version permission', async t => {
  const f = await fixture();
  t.after(f.close);
  await f.seed('aigc_folders', {id:'library', node_type:'library', name:'Asset Library', parent_folder_id:null});
  await f.seed('aigc_files', {id:'source', folder_id:'library', source:'internal', display_name:'Asset', file_kind:'image', status:'available', current_version_id:'source-v1'});
  await f.seed('aigc_file_versions', {id:'source-v1', file_id:'source', version_number:1, storage_object_id:'store'});
  await f.seed('asset_lineage', {id:'link', output_file_id:'logical', output_version_id:'file', source_asset_id:'source', source_version_id:'source-v1'});
  const links = async role => (await f.api.getPlatformData(f.roles[role])).assetLineage.map(row => row.id);
  assert.deepEqual(await links('project'), ['link']);
  assert.deepEqual(await links('production'), []);
  await f.db.prepare("UPDATE aigc_file_versions SET created_by=? WHERE id='file'").bind(f.roles.production).run();
  assert.deepEqual(await links('production'), ['link']);
  for (const scope of ['video:video','language:task','version:file','file:source','version:source-v1']) {
    await f.seed('business_deletion_locks', {scope_id:scope, job_id:'pending'});
    assert.deepEqual(await links('project'), [], scope);
    await f.db.prepare("DELETE FROM business_deletion_locks WHERE scope_id=?").bind(scope).run();
  }
});
