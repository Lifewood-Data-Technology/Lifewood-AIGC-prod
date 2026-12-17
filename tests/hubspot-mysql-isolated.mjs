// Run from the repository root: node tests/hubspot-mysql-isolated.mjs --owned-docker
import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {currentSchemaVersion,readMigrations} from '../scripts/mysql/migrations.mjs';
import {runMigrations} from '../scripts/mysql-migrate.mjs';
import {PROGRESS_ENTERS_PRODUCTION_SQL} from '../db/backend.ts';
import {verifySchema,schemaForVersion} from '../scripts/mysql/verify-schema.mjs';
import {verifyHubSpotRelationships} from '../scripts/mysql/verify-hubspot-schema.mjs';
import {verifyTriggers} from '../scripts/mysql/verify-triggers.mjs';
import {hubspotSql as sql} from '../db/hubspot-sql.ts';
import {hubspotProjectSql as projectSql} from '../db/hubspot-project-sql.ts';
import {hubspotProjectScope,HubSpotScopeConflict} from '../db/hubspot-project-scope.ts';
import {applyHubSpotLifecycle,enqueueHubSpotStartDate,enqueueHubSpotCompletion,enqueueHubSpotTaskOrigin,resumeQueuedJobsAfterReview,advanceHubSpotHead,updateHubSpotLink} from '../db/hubspot-integration.ts';
import {bindProjects as bindOnce,baselineDigest,setProjectAutoTicket,unbindProject,openLinkOperation,settleLinkOperation,linkOperationOf} from '../db/hubspot-api-bindings.ts';
import {projectsDigest,linkOperationTtlMs} from '../db/hubspot-link-operations.ts';
import {hubspotProjectDetail,hubspotProjectList,ingestProjectById,projectCandidates} from '../db/hubspot-api-binding-reads.ts';
import {releaseExistingTickets} from '../db/hubspot-api-project.ts';
import {diffTicket,uncertainJobs} from '../db/hubspot-api-diff.ts';
import {reconcileLink} from '../runtime/hubspot-jobs.ts';
import {hubSpotPlatformSummary} from '../db/hubspot-platform.ts';
import {pendingProjectTickets} from '../db/hubspot-project.ts';
import {hubspotProjectStageIds,hubspotStageIds,hubspotTicketOverflowFlag} from '../lib/hubspot-contract.ts';
import {acknowledgeWebhookReceipts} from '../db/hubspot-webhook.ts';
import {MySqlDatabase} from '../db/mysql/driver.ts';
import {withOwnedMysql,tableSnapshot,triggers,seed,seedReview,insert} from './share-review-restore-isolated.mjs';
import {measurePressure} from './hubspot-mysql-pressure.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const digest=Buffer.from(sha('owned webhook'),'hex');
const checks=async(c,table)=>Number((await c.query('SELECT COUNT(*) n FROM '+table))[0][0].n);
// The link API as imported, for the checks that put an attempt in place before they send a link (design §6.5).
const bindImported=bindOnce;
const linkArgs=(id,project=null,task=null)=>[id,'conn',id,'client',null,project,task,'manual_bind','synced',null,'{}','[]',digest,1,null,null];

const actor='project@example.test', boundAt='2026-12-14T00:00:00Z';
const pendingClose={op:'project_complete',op_state:'pending',op_payload_json:'{"stage":"complete"}',op_next_ms:42};
const closeRequest={complete_requested_by:actor,complete_request_json:'{"reason":"delivered"}'};
const ledger=(id,extra={})=>({id,connection_id:'conn',external_project_id:'external-'+id,origin:'hubspot',
  sync_state:'synced',raw_snapshot_json:'{}',intake_flags_json:'[]',...extra});
const shared=(id,extra={})=>ledger(id,{binding_model:'shared',client_id:'client',confirmed_company_id:'456',...extra});
const binding=(project,link,extra={})=>({project_id:project,project_link_id:link,connection_id:'conn',client_id:'client',
  bound_by:actor,bound_at:boundAt,...extra});
const putLedger=(c,row)=>c.query('INSERT INTO hubspot_project_links SET ?',row);
const putBinding=(c,row)=>c.query('INSERT INTO hubspot_project_bindings SET ?',row);
const addProject=(c,schema,id)=>insert(c,schema,'projects',{id,client_id:'client',name:id,sales_email:'client@example.test',
  project_owner_email:actor,status:'待客户预览'});

async function installBase(c,base) {
  await c.query('CREATE TABLE _lifewood_migrations(version VARCHAR(40) PRIMARY KEY,sha256 CHAR(64) NOT NULL,completed BOOLEAN NOT NULL) ENGINE=InnoDB');
  await c.query('CREATE TABLE _lifewood_bootstrap(version VARCHAR(40) PRIMARY KEY,created_at VARCHAR(40) NOT NULL) ENGINE=InnoDB');
  await c.query("INSERT INTO _lifewood_bootstrap VALUES('0001','2026-12-05T00:00:00Z')");
  for(const migration of base) {
    for(const ddl of migration.statements) await c.query(ddl);
    await c.execute('INSERT INTO _lifewood_migrations VALUES(?,?,TRUE)',[migration.version,migration.digest]);
  }
  await c.query('ALTER TABLE _lifewood_migrations ALTER COLUMN completed SET DEFAULT FALSE');
}

async function verifyUpgradeHistory(c,migrations) {
  await verifySchema(c,currentSchemaVersion);
  const [history]=await c.query('SELECT version,sha256,completed FROM _lifewood_migrations ORDER BY version');
  assert.deepEqual(history.map(row=>[row.version,row.sha256,row.completed]),migrations.map(m=>[m.version,m.digest,1]));
}

async function rehearse0019Upgrade(c,migrations) {
  const schema=schemaForVersion('0019');
  await seed(c,schema);await seedReview(c,schema);
  await c.execute(sql.C02,['conn','fixture','pipeline','{}']);
  for(const id of ['origin-project','closing-project']) await addProject(c,schema,id);
  await putLedger(c,ledger('unlinked',{sync_state:'staging',intake_flags_json:'["missing_company"]'}));
  await putLedger(c,ledger('exclusive',{client_id:'client',project_id:'project',revision:5,inbound_sync_hash:digest}));
  await putLedger(c,ledger('origin',{origin:'aigc_origin',client_id:'client',project_id:'origin-project',
    external_project_id:null,sync_state:'outbox_pending',op:'project_create',op_state:'pending',op_payload_json:'{}'}));
  await putLedger(c,ledger('closing',{client_id:'client',project_id:'closing-project',...pendingClose}));
  await c.execute(sql.L05,linkArgs('legacy-ticket','project','task'));
  await c.execute(sql.A01,['legacy-alias','conn','legacy-ticket','legacy-ticket','primary']);
  for(const op of ['create','patch','note']) {
    const [{insertId}]=await c.execute(sql.J01,['legacy-ticket','legacy-'+op,op,JSON.stringify({op}),1,10]);
    if(op==='create') await c.execute(sql.L11,[insertId,'outbox_pending','legacy-ticket',null]);
  }
  await verifySchema(c,'0019');
  const snapshot=async()=>({
    links:(await c.query('SELECT * FROM hubspot_project_links ORDER BY id'))[0],
    jobs:(await c.query('SELECT * FROM hubspot_sync_jobs ORDER BY sequence_no'))[0],
    tickets:(await c.query('SELECT * FROM hubspot_object_links ORDER BY id'))[0],
  });
  const before=await snapshot();
  assert.equal(before.links.length,4);
  assert.deepEqual(before.jobs.map(row=>row.operation),['create','patch','note']);
  const expected={...before,links:before.links.map(row=>({...row,binding_model:'exclusive',baseline_ticket_ids:'[]',
    complete_requested_by:null,complete_request_json:null}))};
  for(let pass=0;pass<2;pass++) {
    await runMigrations(c);
    assert.deepEqual(await snapshot(),expected);
    assert.equal(await checks(c,'hubspot_project_bindings'),0);
    await verifyUpgradeHistory(c,migrations);
  }
}

async function rehearseInterrupted0020(c,migrations) {
  await verifySchema(c,'0019');
  const migration=migrations.find(m=>m.version==='0020');
  assert.equal(migration.statements.length,2);
  await c.execute('INSERT INTO _lifewood_migrations VALUES(?,?,FALSE)',[migration.version,migration.digest]);
  await c.query(migration.statements[0]);
  await assert.rejects(runMigrations(c),/Incomplete migration 0020/);
  const [pending]=await c.query("SELECT version,completed FROM _lifewood_migrations WHERE version>='0020'");
  assert.deepEqual(pending,[{version:'0020',completed:0}]);
  await c.query(migration.statements[1]);
  await runMigrations(c,true);
  await verifyUpgradeHistory(c,migrations);
}

async function rehearseUpgrades(c,migrations,suffix) {
  const base=migrations.filter(m=>m.version<='0019');
  for(const [prefix,exercise] of [['hs_upgrade_',rehearse0019Upgrade],['hs_interrupt_',rehearseInterrupted0020]]) {
    const database=prefix+suffix;
    await c.query('CREATE DATABASE '+database+' CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin');
    // Reset the session so cached prepared statements cannot target the previous schema.
    await c.changeUser({database});
    await installBase(c,base);
    await exercise(c,migrations);
  }
}

async function verifyBindingShapes(c) {
  const violation={code:'ER_CHECK_CONSTRAINT_VIOLATED'};
  await c.beginTransaction();
  try {
    await putLedger(c,shared('shared'));
    await putLedger(c,shared('manual-close',{...pendingClose,...closeRequest,baseline_ticket_ids:'["101"]'}));
    await putLedger(c,ledger('auto-close',{project_id:'project',client_id:'client',...pendingClose}));
    await putBinding(c,binding('bound','shared'));
    await c.execute(sql.J01,['ticket','new-update','update','{}',1,0]);
    for(const state of ['pending_review','paused_recycled'])
      await c.query("UPDATE hubspot_project_links SET sync_state=? WHERE id='shared'",[state]);

    for(const extra of [
      {project_id:'bound'},{request_id:'request'},{client_id:null},{confirmed_company_id:null},
      ...['staging','outbox_pending','error','history_only','paused_scope_mismatch'].map(sync_state=>({sync_state})),
      {origin:'aigc_origin'},pendingClose,{...pendingClose,...closeRequest,op:'project_create'},
      {binding_model:'unknown'},...['{}','"x"','not json'].map(baseline_ticket_ids=>({baseline_ticket_ids})),
      {complete_requested_by:actor},{complete_request_json:'{}'},
      {...closeRequest,complete_request_json:'[]'},{...closeRequest,complete_requested_by:''},
    ]) await assert.rejects(putLedger(c,shared('invalid',extra)),violation,JSON.stringify(extra));
    for(const extra of [{auto_ticket:2},{revision:0},{bound_by:''}])
      await assert.rejects(putBinding(c,binding('project','shared',extra)),violation,JSON.stringify(extra));
    await assert.rejects(putBinding(c,binding('','shared')),violation);
    for(const link of ['shared','manual-close'])
      await assert.rejects(putBinding(c,binding('bound',link)),{code:'ER_DUP_ENTRY'});
    await assert.rejects(c.execute(sql.J01,['ticket','invalid','delete','{}',1,0]),violation);
  } finally {await c.rollback();}
}

async function verifyBindingRelationships(c,latest) {
  const schema=schemaForVersion(latest);
  await c.beginTransaction();
  try {
    await addProject(c,schema,'second');
    await insert(c,schema,'clients',{id:'other',name:'Other customer',owner_email:'client@example.test',status:'Active'});
    await putLedger(c,shared('shared'));
    await putLedger(c,ledger('exclusive',{client_id:'client'}));
    await putBinding(c,binding('bound','shared'));
    await putBinding(c,binding('second','shared',{auto_ticket:1}));
    await verifyHubSpotRelationships(c,latest);

    // Each mutation starts with the same valid pair. The 0019 verifier must ignore it.
    async function reject(name,id,mutate) {
      await c.query('SAVEPOINT valid_pair');
      await mutate();
      await verifyHubSpotRelationships(c,'0019');
      await assert.rejects(verifyHubSpotRelationships(c,latest),{message:'HubSpot invariant '+name+': '+id});
      await c.query('ROLLBACK TO SAVEPOINT valid_pair');
    }
    const change=fields=>c.query("UPDATE hubspot_project_bindings SET ? WHERE project_id='second'",fields);
    await reject('binding references','missing-project',()=>change({project_id:'missing-project'}));
    for(const fields of [{project_link_id:'missing-link'},{project_link_id:'exclusive'},{connection_id:'other-connection'},
      {client_id:'missing-client'}]) await reject('binding references','second',()=>change(fields));
    // Isolate the project-side and ledger-side customer comparisons using two existing customers.
    await reject('binding references','second',()=>c.query("UPDATE projects SET client_id='other' WHERE id='second'"));
    await reject('binding references','second',async()=>{
      await c.query("UPDATE projects SET client_id='other' WHERE id='second'");
      await change({client_id:'other'});
    });
    await reject('double binding','second',()=>c.query("UPDATE hubspot_project_links SET project_id='second' WHERE id='exclusive'"));
    await reject('shared without binding','empty',()=>putLedger(c,shared('empty')));
    await reject('deseret binding','second',()=>insert(c,schema,'deseret_project_links',{
      id:'second',deseret_project_id:'external-deseret',snapshot_json:'{}',state_json:'{}',native_video_ids:'[]',
      native_task_ids:'[]',imported_video_ids:'[]',pending_aspect_video_ids:'[]',created_by:actor,
    }));
  } finally {await c.rollback();}
}

async function verifyProjectScopes(c,latest) {
  const schema=schemaForVersion(latest);
  await c.beginTransaction();
  try {
    for(const id of ['book','member','unbound','double']) await addProject(c,schema,id);
    await insert(c,schema,'deseret_project_links',{
      id:'book',deseret_project_id:'external-book',snapshot_json:'{}',state_json:'{}',native_video_ids:'[]',
      native_task_ids:'[]',imported_video_ids:'[]',pending_aspect_video_ids:'[]',created_by:actor,
    });
    await putLedger(c,ledger('book-link',{origin:'aigc_origin',client_id:'client',project_id:'book'}));
    await putLedger(c,ledger('double-link',{client_id:'client',project_id:'double'}));
    await putLedger(c,shared('many',{raw_snapshot_json:'{"ticketIds":["9001"]}'}));
    for(const id of ['member','double']) await putBinding(c,binding(id,'many'));

    for(const lock of [false,true]) {
      assert.equal(await hubspotProjectScope(c,'unbound',{lock}),null);
      const book=await hubspotProjectScope(c,'book',{lock});
      assert.deepEqual([book.projectId,book.bindingModel,book.projectLink.id,book.binding],['book','exclusive','book-link',null]);
      const member=await hubspotProjectScope(c,'member',{lock});
      assert.deepEqual([member.projectId,member.bindingModel,member.projectLink.id,member.projectLink.project_id,
        member.binding.project_id,member.binding.project_link_id],['member','shared','many',null,'member','many']);
      await assert.rejects(hubspotProjectScope(c,'double',{lock}),HubSpotScopeConflict);
    }
    assert.deepEqual((await c.execute(projectSql.P27,['conn','9001']))[0],[{id:'many'}]);
    assert.deepEqual((await c.execute(projectSql.P73,['book']))[0],[{id:'book'}]);
    assert.deepEqual((await c.execute(projectSql.P73,['member']))[0],[]);
  } finally {await c.rollback();}
}

// Many-to-one Spec §5 (round 3): the lifecycle of shared HubSpot Projects, on the real tables and their constraints.
async function verifySharedLifecycle(c,latest) {
  const schema=schemaForVersion(latest),time='2026-12-14T00:00:00.000Z';
  const row=async id=>(await c.query('SELECT * FROM hubspot_project_links WHERE id=?',[id]))[0][0];
  const members=async id=>(await c.query('SELECT project_id FROM hubspot_project_bindings WHERE project_link_id=? ORDER BY project_id',[id]))[0].map(r=>r.project_id);
  await c.beginTransaction();
  try {
    await insert(c,schema,'clients',{id:'cust2',name:'Second customer',owner_email:'client@example.test',status:'Active'});
    for(const id of ['la','lb','lc']) await addProject(c,schema,id);
    await c.query("UPDATE projects SET client_id='cust2' WHERE id='lc'");
    await putLedger(c,shared('life',{intake_flags_json:'["external_hold","ownership_changed"]',baseline_ticket_ids:'["101"]',released_ticket_ids:'["102"]',
      ...pendingClose,...closeRequest,conflict_snapshot_json:'{"companyId":"789"}'}));
    for(const id of ['la','lb']) await putBinding(c,binding(id,'life'));
    await putLedger(c,shared('theirs',{client_id:'cust2'}));
    await putBinding(c,binding('lc','theirs',{client_id:'cust2'}));
    await verifyHubSpotRelationships(c,latest);

    // P75: a shared Project has something to resume for while one linked project is live.
    assert.equal((await c.execute(projectSql.P75,['life']))[0].length,1);
    await c.query("UPDATE projects SET status='已暂停' WHERE id IN ('la','lb')");
    assert.deepEqual((await c.execute(projectSql.P75,['life']))[0],[]);
    await c.query("UPDATE projects SET status='待客户预览' WHERE id IN ('la','lb')");
    assert.deepEqual((await c.execute(projectSql.P74,['life']))[0].map(r=>r.project_id),['la','lb']);

    // One of two linked projects is deleted: its link goes, the ledger row is untouched.
    const before=await row('life');
    for(const action of ['pause','prepare_delete','delete']) await applyHubSpotLifecycle(c,{projectId:'la'},action,time);
    assert.deepEqual(await members('life'),['lb']);
    // Nothing on the row but its revision moves.
    assert.deepEqual(await row('life'),{...before,revision:Number(before.revision)+1});
    await verifyHubSpotRelationships(c,latest);

    // The last one is deleted: the ledger row is an unlinked one again, in one statement the constraints accept.
    for(const action of ['prepare_delete','delete']) await applyHubSpotLifecycle(c,{projectId:'lb'},action,time);
    const after=await row('life');
    assert.deepEqual(await members('life'),[]);
    assert.deepEqual([after.binding_model,after.sync_state,after.client_id,after.confirmed_company_id,after.project_id,after.request_id,after.external_project_id,
      after.intake_flags_json,after.baseline_ticket_ids,after.released_ticket_ids,after.op,after.op_state,after.complete_requested_by,after.complete_request_json,
      after.conflict_snapshot_json,Number(after.revision)],
      ['exclusive','staging',null,null,null,null,'external-life','["external_hold"]','[]','[]',null,null,null,null,null,Number(before.revision)+2]);
    await verifyHubSpotRelationships(c,latest);

    // A sent Project write that is not resolved blocks removing the last link, and nothing changes.
    await c.query("UPDATE hubspot_project_links SET op='project_complete',op_state='uncertain',op_dispatched_ms=1,complete_requested_by=?,complete_request_json='{}' WHERE id='theirs'",[actor]);
    for(const action of ['prepare_delete','delete']) await assert.rejects(applyHubSpotLifecycle(c,{projectId:'lc'},action,time),{status:409});
    assert.deepEqual(await members('theirs'),['lc']);
    await c.query("UPDATE hubspot_project_links SET op=NULL,op_state=NULL,op_dispatched_ms=NULL,complete_requested_by=NULL,complete_request_json=NULL WHERE id='theirs'");

    // The customer is recycled, then deleted: paused with its links kept, then unlinked. Never a tombstone.
    await applyHubSpotLifecycle(c,{clientId:'cust2'},'pause',time);
    assert.deepEqual([(await row('theirs')).sync_state,(await row('theirs')).client_id,await members('theirs')],['paused_recycled','cust2',['lc']]);
    // P80: a recycled shared Project is still read, so it can resume.
    const [known]=await c.execute(projectSql.P80,['conn','']);
    assert.ok(known.some(r=>r.id==='theirs') && known.some(r=>r.id==='life'));
    for(const action of ['prepare_delete','delete']) await applyHubSpotLifecycle(c,{clientId:'cust2'},action,time);
    const gone=await row('theirs');
    assert.deepEqual([gone.binding_model,gone.sync_state,gone.client_id,gone.external_project_id,gone.deleted_at ?? null,await members('theirs')],
      ['exclusive','staging',null,'external-theirs',null,[]]);
    await verifyHubSpotRelationships(c,latest);

    // P79 and P78: only unsent work waits.
    await c.query("UPDATE hubspot_project_links SET client_id='client',project_id='la',sync_state='synced',op='project_complete',op_state='pending',op_next_ms=1 WHERE id='life'");
    assert.equal((await c.execute(projectSql.P79,[9000,'life']))[0].affectedRows,1);
    assert.deepEqual([(await row('life')).op_result_code,Number((await row('life')).op_next_ms),(await row('life')).op_state],['FEATURE_DISABLED',9000,'pending']);
    await c.query("UPDATE hubspot_project_links SET op_dispatched_ms=5 WHERE id='life'");
    assert.equal((await c.execute(projectSql.P79,[9999,'life']))[0].affectedRows,0);
    for(const state of ['retry','running','uncertain','blocked']) {
      const lease=state==='running' ? ['claim',5000] : [null,null];
      await c.query("UPDATE hubspot_project_links SET op_dispatched_ms=?,op_state=?,op_lease_owner=?,op_lease_until_ms=?,op_result_code=NULL WHERE id='life'",[state==='uncertain'?5:null,state,...lease]);
      assert.equal((await c.execute(projectSql.P79,[9000,'life']))[0].affectedRows,state==='retry'?1:0,'P79 '+state);
    }
    // P78, on real job rows: pending and retry wait; a claim whose lease ran out before anything was sent waits as a retry;
    // a live claim, anything already sent and anything of unknown outcome are left as they are.
    const [[ticket]]=await c.query('SELECT id FROM hubspot_object_links ORDER BY id LIMIT 1');
    const job=async(key,fields)=>{
      const [{insertId}]=await c.execute(sql.J01,[ticket.id,key,'note','{}',1,10]);
      await c.query('UPDATE hubspot_sync_jobs SET ? WHERE sequence_no=?',[fields,insertId]);
      const changed=(await c.execute(projectSql.P78,[9000,'FEATURE_DISABLED',insertId,1000]))[0].affectedRows;
      const [[after]]=await c.query('SELECT state,next_ms,result_code,lease_owner,dispatched_ms FROM hubspot_sync_jobs WHERE sequence_no=?',[insertId]);
      return [changed,after.state,Number(after.next_ms),after.result_code,after.lease_owner];
    };
    assert.deepEqual(await job('park-pending',{state:'pending'}),[1,'pending',9000,'FEATURE_DISABLED',null]);
    assert.deepEqual(await job('park-retry',{state:'retry',result_code:'HTTP_429'}),[1,'retry',9000,'FEATURE_DISABLED',null]);
    assert.deepEqual(await job('park-expired',{state:'running',lease_owner:'gone',lease_until_ms:999}),[1,'retry',9000,'FEATURE_DISABLED',null]);
    assert.deepEqual(await job('park-live',{state:'running',lease_owner:'live',lease_until_ms:5000}),[0,'running',10,null,'live']);
    assert.deepEqual(await job('park-sent',{state:'running',lease_owner:'gone',lease_until_ms:999,dispatched_ms:500}),[0,'running',10,null,'gone']);
    assert.deepEqual(await job('park-unknown',{state:'uncertain',dispatched_ms:500,result_code:'REMOTE_OUTCOME_UNKNOWN'}),[0,'uncertain',10,'REMOTE_OUTCOME_UNKNOWN',null]);
    // P82: a claimed, unsent job waits for its shared Project and gets its attempt back; a sent one is not touched.
    const held=async(key,fields)=>{
      const [{insertId}]=await c.execute(sql.J01,[ticket.id,key,'note','{}',1,10]);
      await c.query('UPDATE hubspot_sync_jobs SET ? WHERE sequence_no=?',[fields,insertId]);
      const changed=(await c.execute(projectSql.P82,[9000,insertId,'claim',1000]))[0].affectedRows;
      const [[after]]=await c.query('SELECT state,next_ms,result_code,lease_owner,attempts FROM hubspot_sync_jobs WHERE sequence_no=?',[insertId]);
      return [changed,after.state,Number(after.next_ms),after.result_code,after.lease_owner,Number(after.attempts)];
    };
    assert.deepEqual(await held('hold-claimed',{state:'running',lease_owner:'claim',lease_until_ms:5000,attempts:3}),[1,'retry',9000,'PROJECT_ON_HOLD',null,2]);
    assert.deepEqual(await held('hold-first',{state:'running',lease_owner:'claim',lease_until_ms:5000,attempts:0}),[1,'retry',9000,'PROJECT_ON_HOLD',null,0]);
    assert.deepEqual(await held('hold-other',{state:'running',lease_owner:'other',lease_until_ms:5000,attempts:3}),[0,'running',10,null,'other',3]);
    assert.deepEqual(await held('hold-expired',{state:'running',lease_owner:'claim',lease_until_ms:999,attempts:3}),[0,'running',10,null,'claim',3]);
    assert.deepEqual(await held('hold-sent',{state:'running',lease_owner:'claim',lease_until_ms:5000,dispatched_ms:500,attempts:3}),[0,'running',10,null,'claim',3]);
    // The same statement with the other reason it is used for.
    const [{insertId}]=await c.execute(sql.J01,[ticket.id,'park-hold','note','{}',1,10]);
    assert.equal((await c.execute(projectSql.P78,[9000,'PROJECT_ON_HOLD',insertId,1000]))[0].affectedRows,1);
    assert.equal((await c.query('SELECT result_code FROM hubspot_sync_jobs WHERE sequence_no=?',[insertId]))[0][0].result_code,'PROJECT_ON_HOLD');
  } finally {await c.rollback();}
}

async function verifyScopeSnapshots(c,latest,options) {
  const schema=schemaForVersion(latest);
  const writer=new MySqlDatabase({...options,connectionLimit:1});
  async function readScope(id,expectedBefore,change) {
    await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await c.beginTransaction();
    try {
      // Pin session A's snapshot before session B commits its change.
      const [[before]]=await c.execute(projectSql.P69,[id]);
      assert.equal(before?.project_link_id,expectedBefore);
      if(change) await writer.transaction(change);
      return await hubspotProjectScope(c,id,{lock:true});
    } finally {await c.rollback();}
  }
  function assertShared(scope) {
    assert.deepEqual([scope.bindingModel,scope.projectLink.id,scope.binding.project_id,scope.binding.project_link_id],
      ['shared','shared','ep1','shared']);
  }
  try {
    for(const id of ['ep1','ep2']) await addProject(c,schema,id);
    await putBinding(c,binding('ep2','shared'));
    assertShared(await readScope('ep1',undefined,b=>putBinding(b,binding('ep1','shared'))));
    assert.equal(await readScope('ep2','shared',b=>b.query("DELETE FROM hubspot_project_bindings WHERE project_id='ep2'")),null);
    assertShared(await readScope('ep1','shared'));
    // The lifecycle under the same conditions (round 3): session A's snapshot has no link for ep2, session B commits one,
    // and A's deletion of ep2 still finds and removes it, moving the ledger row's revision.
    await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await c.beginTransaction();
    try {
      assert.deepEqual((await c.execute(projectSql.P69,['ep2']))[0],[]);
      const [[{revision}]]=await c.query("SELECT revision FROM hubspot_project_links WHERE id='shared'");
      await writer.transaction(b=>putBinding(b,binding('ep2','shared')));
      assert.deepEqual((await c.execute(projectSql.P69,['ep2']))[0],[],'the unlocked read is still the old snapshot');
      for(const action of ['prepare_delete','delete']) await applyHubSpotLifecycle(c,{projectId:'ep2'},action,'2026-12-14T00:00:00.000Z');
      assert.deepEqual((await c.execute(projectSql.P70,['ep2']))[0],[]);
      assert.deepEqual((await c.execute(projectSql.P74,['shared']))[0].map(r=>r.project_id),['bound','ep1']);
      assert.equal(Number((await c.execute(projectSql.P06,['shared']))[0][0].revision),Number(revision)+1);
      await c.commit();
    } catch(error) {await c.rollback();throw error;}
  } finally {
    await writer.close();
    await c.query("DELETE FROM hubspot_project_bindings WHERE project_id IN ('ep1','ep2')");
    await c.query("DELETE FROM projects WHERE id IN ('ep1','ep2')");
  }
}

// Many-to-one Spec §6/§10 (round 4): linking, taking off, the automatic-Ticket switch and the reads of the HubSpot Projects
// page, through the application's own database driver on the real tables. Two sessions stand for two PMs (or two
// application processes) acting at the same moment. Everything made here is removed again at the end.
async function verifyBindingApi(c,latest,options) {
  const schema=schemaForVersion(latest),pm={email:actor,role:'project',guards:[]};
  const a=new MySqlDatabase({...options,connectionLimit:1}),b=new MySqlDatabase({...options,connectionLimit:1});
  const [[conn]]=await c.query('SELECT * FROM hubspot_connections WHERE singleton=1');
  const config={portalId:conn.portal_id,pipelineId:conn.pipeline_id,timeZone:'Asia/Singapore',companyClients:{'456':'client','457':'api-other'},ownerEmails:{},
    intakeUnit:'project',projectPipelineId:'pp',projectIntakeMode:'ledger',sharedBindingEnabled:true};
  const remote=(external,name,tickets=[])=>({id:external,portalId:conn.portal_id,archived:false,primaryCompanyId:'456',ticketIds:tickets,
    properties:{hs_name:name,hs_pipeline:'pp',hs_pipeline_stage:hubspotProjectStageIds.Execution,hs_lastmodifieddate:'2026-12-14T00:00:00.000Z',business_line:'AIGC'}});
  const names={'880001':'Alpha Package','880002':'Beta Package','880003':'Gamma Package','880004':'Delta Package','880050':'Named By ID','880060':'With Tickets'};
  const tickets={'880001':['9101','9102'],'880060':['9601','9602','9603']};
  // Both sessions read HubSpot before either writes, so the two requests really overlap.
  const barrier=count=>{let waiting=[];return async external=>{await new Promise(resolve=>{waiting.push(resolve);if(waiting.length===count) waiting.forEach(go=>go())});return remote(external,names[external],tickets[external] ?? [])}};
  const deps=(db,readProject=async external=>remote(external,names[external],tickets[external] ?? []))=>({db,config,readProject});
  const row=async id=>(await c.query('SELECT * FROM hubspot_project_links WHERE id=?',[id]))[0][0];
  const members=async id=>(await c.query('SELECT project_id,auto_ticket,revision FROM hubspot_project_bindings WHERE project_link_id=? ORDER BY project_id',[id]))[0].map(r=>[r.project_id,r.auto_ticket,Number(r.revision)]);
  const refused=async work=>{try {await work} catch(error) {return {status:error.status,code:error.code,rejected:(error.rejected ?? []).map(r=>[r.projectId,r.code])}} throw Error('accepted')};
  // Design §6.5 (round 7A, 2026-12-16): a link is sent for an attempt the server recorded first. The checks of what a link
  // checks send it for an attempt put in place a moment before (as the page opens one when nothing stands in its way); the
  // rules of attempts themselves are checked on the real table in 3, 6b and verifyLinkOperations.
  const attemptFor=async(email,linkId,projectIds)=>{
    const id='op-'+randomBytes(8).toString('hex'),ids=[...projectIds].sort(),now=Date.now();
    await c.query("UPDATE hubspot_link_operations SET state='voided',ended_ms=? WHERE project_id IN (?) AND state='open'",[now,ids]);
    for(const project of ids) await c.query('INSERT INTO hubspot_link_operations(operation_id,project_id,project_link_id,connection_id,actor_email,project_count,projects_digest,state,opened_ms,expires_ms) VALUES(?,?,?,?,?,?,?,?,?,?)',
      [id,project,linkId,conn.id,email,ids.length,projectsDigest(ids),'open',now-1000,now+linkOperationTtlMs]);
    return id;
  };
  const bindOnce=async(who,linkId,input,d)=>bindImported(who,linkId,'operationId' in input ? input : {...input,operationId:await attemptFor(who.email,linkId,input.projectIds)},d);
  const bindProjects=async(who,linkId,input,d)=>{
    try {return await bindOnce(who,linkId,input,d)}
    catch(error) {
      if(error?.code!=='HUBSPOT_BIND_FIRST_LINK_CHANGED' || !error.firstLink || 'firstLink' in input) throw error;
      return bindOnce(who,linkId,{...input,firstLink:{baselineCount:error.firstLink.ticketCount-error.firstLink.ticketsElsewhere,digest:error.firstLink.digest}},d);
    }
  };
  /** What a page reads of the projects before it opens an attempt: the opened time of each one's latest attempt. */
  const versionsOf=async ids=>Object.fromEntries(await Promise.all(ids.map(async id=>[id,Number((await c.query('SELECT COALESCE(MAX(opened_ms),0) v FROM hubspot_link_operations WHERE project_id=?',[id]))[0][0].v)])));
  const projects=['b1','b2','b3','b5','b6','b7','b9','bd','bo','bx'],ledgers=['api-a','api-b','api-c','api-d','api-des'];
  const mode=conn.mode;
  try {
    if(mode==='off') await c.query("UPDATE hubspot_connections SET mode='readonly_poll' WHERE id=?",[conn.id]);
    await insert(c,schema,'clients',{id:'api-other',name:'Other api customer',owner_email:'client@example.test',status:'Active'});
    for(const id of projects) await addProject(c,schema,id);
    await c.query("UPDATE projects SET client_id='api-other' WHERE id='bo'");
    await c.query("UPDATE projects SET project_owner_email='system@example.test' WHERE id='bx'");
    await insert(c,schema,'deseret_project_links',{id:'bd',deseret_project_id:'external-bd',snapshot_json:'{}',state_json:'{}',native_video_ids:'[]',
      native_task_ids:'[]',imported_video_ids:'[]',pending_aspect_video_ids:'[]',created_by:actor});
    for(const [id,external] of [['api-a','880001'],['api-b','880002'],['api-c','880003'],['api-d','880004']])
      await putLedger(c,ledger(id,{external_project_id:external,sync_state:'staging',raw_snapshot_json:JSON.stringify(remote(external,names[external],tickets[external] ?? []))}));
    await putLedger(c,ledger('api-des',{external_project_id:'880009',origin:'aigc_origin',client_id:'client',project_id:'bd',raw_snapshot_json:JSON.stringify(remote('880009','Deseret Book 9'))}));

    // 1. One HubSpot Project takes three projects of one customer at once; the statements meet the table's own rules.
    const first=await bindProjects(pm,'api-a',{revision:1,projectIds:['b3','b1','b2']},deps(a));
    assert.deepEqual([first.first,first.revision,first.bound.map(x=>x.projectId),first.baselineTicketIds],[true,2,['b1','b2','b3'],['9101','9102']]);
    let ledgerRow=await row('api-a');
    assert.deepEqual([ledgerRow.binding_model,ledgerRow.sync_state,ledgerRow.client_id,ledgerRow.confirmed_company_id,ledgerRow.client_source,ledgerRow.baseline_ticket_ids,Number(ledgerRow.revision)],
      ['shared','synced','client','456','mapping','["9101","9102"]',2]);
    assert.deepEqual(await members('api-a'),[['b1',1,1],['b2',1,1],['b3',1,1]]);
    await verifyHubSpotRelationships(c,latest);
    const audits=async action=>(await c.query('SELECT subject,details FROM audit_logs WHERE action=? ORDER BY id',[action]))[0].map(r=>[r.subject,JSON.parse(r.details).projectId ?? JSON.parse(r.details).externalProjectId]);
    assert.deepEqual(await audits('hubspot.project.bind'),[['api-a','b1'],['api-a','b2'],['api-a','b3']]);

    // 2. A selection with one project that cannot be linked links nothing: Deseret's, another PM's, another customer's.
    assert.deepEqual(await refused(bindProjects(pm,'api-b',{revision:1,projectIds:['b5','bd','bx','bo']},deps(a))),
      {status:409,code:'HUBSPOT_BIND_REFUSED',rejected:[['bd','DESERET_PROJECT'],['bo','CUSTOMER_MISMATCH'],['bx','PROJECT_UNAVAILABLE']]});
    assert.deepEqual([(await row('api-b')).binding_model,Number((await row('api-b')).revision),await members('api-b')],['exclusive',1,[]]);

    // 2b. The second link row cannot be written after the ledger row was already made a shared one: all of it is undone.
    const breaking={transaction:work=>a.transaction(conn=>{
      let written=0;
      return work(new Proxy(conn,{get(target,key) {
        if(key==='execute') return (statement,args)=>{if(statement===projectSql.P87 && ++written===2) throw Object.assign(Error('injected failure'),{code:'INJECTED'});return target.execute(statement,args)};
        const value=target[key];return typeof value==='function' ? value.bind(target) : value;
      }}));
    })};
    await assert.rejects(bindProjects(pm,'api-b',{revision:1,projectIds:['b5','b6']},deps(breaking)),{code:'INJECTED'});
    assert.deepEqual([(await row('api-b')).binding_model,(await row('api-b')).sync_state,(await row('api-b')).client_id,(await row('api-b')).baseline_ticket_ids,Number((await row('api-b')).revision),await members('api-b')],
      ['exclusive','staging',null,'[]',1,[]]);
    assert.equal(Number((await c.query("SELECT COUNT(*) n FROM audit_logs WHERE action='hubspot.project.bind' AND subject='api-b'"))[0][0].n),0);
    // Design §6.5: the failure came once writing had begun, so all of it was taken back, the attempt included. It is still
    // open, for the page to settle; settled, it ends voided and holds nothing.
    const [[leftOpen]]=await c.query("SELECT operation_id FROM hubspot_link_operations WHERE project_id='b5' AND state='open'");
    assert.ok(leftOpen,'the attempt is still open');
    assert.equal((await settleLinkOperation(pm,leftOpen.operation_id,{projectId:'b5'},deps(b))).operationState,'voided');

    // 3. Two PMs try to link the same AIGC project to two different HubSpot Projects at the same moment. Design §6.5: only
    // one attempt can be opened for the project (both read it before either opened), so only one link is ever sent and
    // exactly one link exists. The other is told before anything is read from HubSpot.
    const read=await versionsOf(['b5']);
    let race=await Promise.allSettled([openLinkOperation(pm,{operationId:'op-race-b5-api-b',linkId:'api-b',projectIds:['b5'],versions:read},deps(a)),
      openLinkOperation(pm,{operationId:'op-race-b5-api-c',linkId:'api-c',projectIds:['b5'],versions:read},deps(b))]);
    assert.deepEqual(race.map(r=>r.status).sort(),['fulfilled','rejected']);
    const lost=race.find(r=>r.status==='rejected').reason;
    assert.deepEqual([lost.status,lost.code],[409,'HUBSPOT_LINK_SUPERSEDED']);
    const openedB5=race.find(r=>r.status==='fulfilled').value;
    assert.equal(Number((await c.query("SELECT COUNT(*) n FROM hubspot_link_operations WHERE project_id='b5' AND state='open'"))[0][0].n),1);
    await bindImported(pm,openedB5.linkId,{operationId:openedB5.operationId,revision:1,projectIds:['b5']},deps(a));
    assert.equal(Number((await c.query("SELECT COUNT(*) n FROM hubspot_project_bindings WHERE project_id='b5'"))[0][0].n),1);
    const [won,idle]=openedB5.linkId==='api-b' ? ['api-b','api-c'] : ['api-c','api-b'];
    assert.deepEqual([(await row(won)).binding_model,(await row(idle)).binding_model,(await row(idle)).sync_state,(await row(idle)).client_id,Number((await row(idle)).revision)],['shared','exclusive','staging',null,1]);

    // 4. Two PMs make the first link of the same HubSpot Project at the same moment: one makes it, the other is told to reload.
    let gate=barrier(2);
    race=await Promise.allSettled([bindProjects(pm,'api-d',{revision:1,projectIds:['b6']},deps(a,gate)),bindProjects(pm,'api-d',{revision:1,projectIds:['b7']},deps(b,gate))]);
    assert.deepEqual(race.map(r=>r.status).sort(),['fulfilled','rejected']);
    assert.deepEqual([race.find(r=>r.status==='rejected').reason.status,race.find(r=>r.status==='rejected').reason.code],[409,'HUBSPOT_CONFLICT']);
    assert.deepEqual([(await members('api-d')).length,Number((await row('api-d')).revision)],[1,2]);
    await verifyHubSpotRelationships(c,latest);

    // 5. The switch of one link, and Tickets: a project with a Ticket stays; a create never sent leaves with its project.
    assert.deepEqual(await setProjectAutoTicket(pm,'api-a','b2',{revision:2,autoTicket:false},deps(a)),{linkId:'api-a',revision:3,projectId:'b2',autoTicket:false,withdrawn:0,candidates:0});
    assert.deepEqual(await members('api-a'),[['b1',1,1],['b2',0,2],['b3',1,1]]);
    for(const [id,project,language,code] of [['b3-en','b3','English','en-US'],['b2-ja','b2','Japanese','ja-JP']]) {
      await insert(c,schema,'project_videos',{id:project+'-video',project_id:project,video_code:project+'-v1'});
      await insert(c,schema,'language_projects',{id,project_id:project,video_id:project+'-video',language,language_code:code,status:'制作中',editor_email:'production@example.test',reviewer_email:'quality@example.test'});
    }
    await c.execute(sql.L05,['b1-ticket','conn','9101','client',null,'b1',null,'manual_bind','synced',null,'{}','[]',digest,1,null,null]);
    await c.execute(sql.A01,['b1-alias','conn','9101','b1-ticket','primary']);
    await c.execute(sql.A01,['b1-merged','conn','9103','b1-ticket','merged']);
    await c.execute(sql.L05,['b3-create','conn',null,'client',null,'b3','b3-en','aigc_origin','outbox_pending',null,'{}','[]',null,null,null,null]);
    const [{insertId}]=await c.execute(sql.J01,['b3-create','b3-create-key','create','{}',1,10]);
    await c.execute(sql.L11,[insertId,'outbox_pending','b3-create',null]);
    assert.deepEqual(await refused(unbindProject(pm,'api-a','b1',{revision:3},deps(a))),{status:409,code:'HUBSPOT_UNBIND_HAS_TICKETS',rejected:[]});
    assert.deepEqual(await unbindProject(pm,'api-a','b3',{revision:3},deps(a)),{linkId:'api-a',revision:4,bindingModel:'shared',unlinked:false,withdrawn:1});
    assert.deepEqual([(await c.query("SELECT COUNT(*) n FROM hubspot_object_links WHERE id='b3-create'"))[0][0].n,(await c.query("SELECT COUNT(*) n FROM hubspot_sync_jobs WHERE link_id='b3-create'"))[0][0].n].map(Number),[0,0]);
    // A create that was sent and is not confirmed keeps its project where it is.
    await c.execute(sql.L05,['b2-create','conn',null,'client',null,'b2','b2-ja','aigc_origin','outbox_pending',null,'{}','[]',null,null,null,null]);
    const [sent]=await c.execute(sql.J01,['b2-create','b2-create-key','create','{}',1,10]);
    await c.query("UPDATE hubspot_sync_jobs SET state='uncertain',dispatched_ms=5,attempts=1,result_code='REMOTE_OUTCOME_UNKNOWN' WHERE sequence_no=?",[sent.insertId]);
    await c.execute(sql.L11,[sent.insertId,'outbox_pending','b2-create',null]);
    assert.deepEqual(await refused(unbindProject(pm,'api-a','b2',{revision:4},deps(a))),{status:409,code:'HUBSPOT_UNBIND_OPEN_WRITES',rejected:[]});
    // Turning its automatic Tickets off (it is off already) withdraws nothing that was sent.
    assert.equal(Number((await c.query("SELECT COUNT(*) n FROM hubspot_sync_jobs WHERE link_id='b2-create' AND state='uncertain'"))[0][0].n),1);
    await c.query("DELETE FROM hubspot_sync_jobs WHERE link_id='b2-create'");await c.query("DELETE FROM hubspot_object_links WHERE id='b2-create'");

    // 6. The reads of the page on the real statements: views, search by name, customer and Project ID, counts, pages.
    await putBinding(c,binding('bx','api-a'));
    // 9105 is the Ticket of a project that is linked to another HubSpot Project.
    const [[elsewhere]]=await c.query("SELECT project_id FROM hubspot_project_bindings WHERE project_link_id='api-d'");
    await c.execute(sql.L05,['bz-ticket','conn','9105','client',null,elsewhere.project_id,null,'manual_bind','synced',null,'{}','[]',digest,1,null,null]);
    await c.execute(sql.A01,['bz-alias','conn','9105','bz-ticket','primary']);
    await c.query("UPDATE hubspot_project_links SET raw_snapshot_json=?,revision=revision+1 WHERE id='api-a'",[JSON.stringify(remote('880001','Alpha Package',['9101','9102','9103','9104','9105']))]);
    const list=query=>hubspotProjectList(pm,query,deps(a));
    const linked=await list({view:'linked'});
    const alpha=linked.rows.find(r=>r.id==='api-a');
    assert.deepEqual([alpha.name,alpha.externalProjectId,alpha.clientName,alpha.binding,alpha.bindingCount,alpha.ownBindingCount,alpha.ticketCount,alpha.companyId],
      ['Alpha Package','880001','Restore fixture','shared',3,2,5,'456']);
    assert.equal(linked.rows.some(r=>r.id==='api-des'),false,'a Project AIGC made for Deseret is listed only on request');
    assert.equal((await list({deseret:'1'})).rows.some(r=>r.id==='api-des' && r.aigcCreated && r.binding==='exclusive'),true);
    assert.equal(linked.counts.linked,linked.rows.length);
    assert.equal((await list({deseret:'1'})).counts.linked,linked.counts.linked+1);
    for(const q of ['alpha','ALPHA pack','880001']) assert.deepEqual((await list({q})).rows.map(r=>r.id),['api-a'],q);
    assert.ok((await list({q:'restore FIX'})).rows.some(r=>r.id==='api-a'));
    assert.deepEqual((await list({q:'no such project'})).rows,[]);
    // After a change of company nobody reviewed the name is not shown, and it is not searched either; the ID still finds it.
    await c.query("UPDATE hubspot_project_links SET intake_flags_json='[\"ownership_changed\"]' WHERE id='api-a'");
    assert.deepEqual([(await list({q:'alpha'})).rows,(await list({q:'880001'})).rows.map(r=>[r.id,r.name])],[[],[['api-a',null]]]);
    await c.query("UPDATE hubspot_project_links SET intake_flags_json='[]' WHERE id='api-a'");
    assert.deepEqual((await list({page:2})).rows,[]);
    const waiting=await list({view:'unlinked'});
    assert.ok(waiting.rows.some(r=>r.id===idle && r.binding==='unlinked') && !waiting.rows.some(r=>r.id==='api-a'));
    assert.equal(waiting.counts.unlinked,waiting.rows.length);
    assert.deepEqual((await list({view:'unlinked',q:(await row(idle)).external_project_id})).rows.map(r=>r.id),[idle]);
    assert.deepEqual((await list({view:'dismissed'})).rows,[]);
    // The other PM has no editable binding or Ticket details.
    const detail=await hubspotProjectDetail(pm,'api-a',deps(a));
    // b2 has one language version in production and no Ticket: one Ticket would be due with automatic Tickets on.
    assert.deepEqual([detail.bindingCount,detail.hiddenBindingCount,detail.visibleBindings.map(x=>[x.projectId,x.autoTicket,x.ticketCount,x.ticketCandidates,x.unbindBlocked])],
      [3,1,[['b1',true,1,0,'HAS_TICKETS'],['b2',false,0,1,null]]]);
    // The Ticket of the project linked elsewhere is counted apart and not named.
    assert.deepEqual(detail.ticketSummary,{total:5,linked:2,elsewhere:1,baseline:1,added:1,released:0,unsettled:false,baselineTicketIds:['9102'],addedTicketIds:['9104']});
    assert.deepEqual(detail.tickets,[{ticketId:'9101',projectId:'b1',languageProjectId:null,syncState:'synced'}]);
    // The added Ticket is set aside by the PM of a linked project.
    const current=Number((await row('api-a')).revision);
    assert.deepEqual(await refused(releaseExistingTickets(pm,'api-a',{revision:current,ticketIds:['9105']},a)),{status:409,code:'HUBSPOT_CONFLICT',rejected:[]});
    // A create that was sent and whose Ticket is not known yet: 9104 may be that Ticket, so nothing is set aside meanwhile.
    await c.execute(sql.L05,['b2-create','conn',null,'client',null,'b2','b2-ja','aigc_origin','outbox_pending',null,'{}','[]',null,null,null,null]);
    const [unsettled]=await c.execute(sql.J01,['b2-create','b2-create-key','create','{}',1,10]);
    await c.query("UPDATE hubspot_sync_jobs SET state='uncertain',dispatched_ms=5,attempts=1,result_code='REMOTE_OUTCOME_UNKNOWN' WHERE sequence_no=?",[unsettled.insertId]);
    assert.deepEqual(await refused(releaseExistingTickets(pm,'api-a',{revision:current,ticketIds:['9104']},a)),{status:409,code:'HUBSPOT_RELEASE_OPEN_WRITES',rejected:[]});
    const waitingDetail=await hubspotProjectDetail(pm,'api-a',deps(a));
    assert.deepEqual([waitingDetail.ticketSummary.unsettled,waitingDetail.visibleBindings.map(x=>[x.projectId,x.ticketCandidates,x.unbindBlocked])],[true,[['b1',0,'HAS_TICKETS'],['b2',0,'OPEN_WRITES']]]);
    // Meanwhile the new Ticket is counted and not named: it may be another PM's.
    assert.deepEqual([waitingDetail.ticketSummary.added,waitingDetail.ticketSummary.addedTicketIds],[1,[]]);
    // HubSpot returned the Ticket's ID and the create is still being confirmed: 9104 is that project's Ticket already,
    // a linked project's here, and another Project's once its project is linked there.
    // (HubSpot answered the create with 9199; read back, the Ticket is 9104 with 9199 merged into it, and is not claimed yet.)
    await c.query("UPDATE hubspot_sync_jobs SET remote_object_id='9199' WHERE sequence_no=?",[unsettled.insertId]);
    await c.query("UPDATE hubspot_object_links SET conflict_snapshot_json=? WHERE id='b2-create'",[JSON.stringify({remote:{id:'9104',properties:{hs_merged_object_ids:'9199'}},writeResult:'REMOTE_OUTCOME_UNKNOWN'})]);
    const claimed=async()=>{const t=(await hubspotProjectDetail(pm,'api-a',deps(a))).ticketSummary;return [t.linked,t.elsewhere,t.added,t.unsettled,t.addedTicketIds]};
    assert.deepEqual(await claimed(),[3,1,0,false,[]]);
    await c.query("UPDATE hubspot_project_bindings SET project_link_id='api-d' WHERE project_id='b2'");
    assert.deepEqual(await claimed(),[2,2,0,false,[]]);
    await c.query("UPDATE hubspot_project_bindings SET project_link_id='api-a' WHERE project_id='b2'");
    await c.query("DELETE FROM hubspot_sync_jobs WHERE link_id='b2-create'");await c.query("DELETE FROM hubspot_object_links WHERE id='b2-create'");
    assert.deepEqual(await releaseExistingTickets(pm,'api-a',{revision:current,ticketIds:['9104']},a),{linkId:'api-a',revision:current+1,released:['9104']});
    assert.equal((await hubspotProjectDetail(pm,'api-a',deps(a))).ticketSummary.released,1);
    // Automatic Tickets are turned on for the number of Tickets the detail showed (b2: one language version in production).
    const shown=Number((await row('api-a')).revision);
    assert.deepEqual(await setProjectAutoTicket(pm,'api-a','b2',{revision:shown,autoTicket:true,confirmedCandidates:0},deps(a)).then(()=>null,error=>[error.status,error.code,error.candidates]),
      [409,'HUBSPOT_TICKET_PREVIEW_CHANGED',1]);
    assert.deepEqual((await members('api-a')).find(([id])=>id==='b2')[1],0);
    assert.deepEqual(await setProjectAutoTicket(pm,'api-a','b2',{revision:shown,autoTicket:true,confirmedCandidates:1},deps(a)),{linkId:'api-a',revision:shown+1,projectId:'b2',autoTicket:true,withdrawn:0,candidates:1});
    // Candidates of the customer: its shared Projects first, then the unlinked ones whose company is its own.
    const offered=await projectCandidates(pm,{clientId:'client'},deps(a));
    // The shared row of the earlier checks has no stage in its snapshot: it is not a Project in Planning, Execution or Review.
    assert.deepEqual(offered.candidates.filter(x=>x.binding==='shared').map(x=>x.id).sort(),['api-a',won,'api-d'].sort());
    assert.ok(offered.candidates.some(x=>x.id===idle && !x.needsCompanyConfirmation && x.blocked===null));
    assert.equal(offered.candidates.some(x=>x.id==='unlinked'),false,'a Project without a company is not offered');
    assert.deepEqual((await projectCandidates(pm,{clientId:'api-other'},deps(a))).candidates.map(x=>x.id),[]);
    // Taking a Project in by its ID records one unlinked row, once.
    const taken=await ingestProjectById(pm,{externalProjectId:'880050'},deps(a));
    assert.deepEqual([taken.created,taken.project.name,taken.project.binding],[true,'Named By ID','unlinked']);
    ledgers.push(taken.linkId);
    assert.deepEqual([(await ingestProjectById(pm,{externalProjectId:'880050'},deps(b))).linkId,(await row(taken.linkId)).sync_state,(await row(taken.linkId)).binding_model],[taken.linkId,'staging','exclusive']);
    // Round 7A (review 1, F08): a typed Project ID is read by one exact statement (P110), and only for its own customer.
    const byId=async(clientId,q)=>(await projectCandidates(pm,{clientId,q},deps(a))).candidates;
    assert.deepEqual((await byId('client','880050')).map(x=>[x.id,x.externalProjectId,x.binding,x.ticketIds,x.ticketsElsewhere]),[[taken.linkId,'880050','unlinked',[],0]]);
    assert.deepEqual(await byId('api-other','880050'),[]);
    assert.deepEqual(await byId('client','88005'+'0'.repeat(33)),[],'38 digits that are no Project');
    // Review 2 (N10): P110 finds the row by the unique key of (connection, Project ID), not by reading the connection's rows.
    const [plan]=await c.query('EXPLAIN '+projectSql.P110,[conn.id,'client',conn.id,'880050']);
    assert.deepEqual(plan.filter(step=>step.table==='l').map(step=>[step.type,step.key]),[['const','uq_hs_project_external']]);
    // Round 7A (review 1, F01): a Ticket that already belongs to an AIGC project is counted for the PM, never named.
    const ticketed=await ingestProjectById(pm,{externalProjectId:'880060'},deps(a));
    ledgers.push(ticketed.linkId);
    assert.deepEqual((await byId('client','880060')).map(x=>[x.ticketCount,x.ticketIds,x.ticketsElsewhere,x.baselineDigest]),[[3,['9601','9602','9603'],0,baselineDigest(['9603','9601','9602'])]]);
    // A Ticket is known as an AIGC project's by any ID it answers to: its own, and one merged into it.
    await c.execute(sql.L05,linkArgs('9602','b5'));
    await c.execute(sql.A01,['r7a-alias','conn','9602','9602','primary']);
    assert.deepEqual((await byId('client','880060')).map(x=>[x.ticketCount,x.ticketIds,x.ticketsElsewhere]),[[3,['9601','9603'],1]]);
    await c.execute(sql.A01,['r7a-merged','conn','9603','9602','merged']);
    assert.deepEqual((await byId('client','880060')).map(x=>[x.ticketCount,x.ticketIds,x.ticketsElsewhere]),[[3,['9601'],2]]);
    await c.query("DELETE FROM hubspot_object_aliases WHERE id='r7a-merged'");
    const revisionNow=async()=>Number((await row(ticketed.linkId)).revision),confirmed=ids=>({baselineCount:ids.length,digest:baselineDigest(ids)});
    // Review 2 (N01): a create that was sent and has no Ticket yet (P102), of any project. A Ticket that looks like nobody's
    // may be that one: none is named, there is nothing to confirm, the Project cannot be chosen, and a link is refused.
    await c.execute(sql.J01,['9602','r7a-create','create','{}',1,0]);
    // Before it is sent there is no Ticket it could have made: the candidates are as they were.
    assert.deepEqual((await byId('client','880060')).map(x=>[x.ticketIds,x.ticketsElsewhere,x.blocked]),[[['9601','9603'],1,null]]);
    await c.query("UPDATE hubspot_sync_jobs SET state='uncertain',attempts=1,dispatched_ms=1,result_code='REMOTE_OUTCOME_UNKNOWN' WHERE idempotency_key='r7a-create'");
    assert.deepEqual((await byId('client','880060')).map(x=>[x.ticketCount,x.ticketIds,x.ticketsElsewhere,x.baselineDigest ?? null,x.blocked]),[[3,[],0,null,'tickets_unsettled']]);
    assert.deepEqual((await byId('client','880050')).map(x=>[x.ticketIds,x.blocked]),[[[],null]],'a Project without Tickets is not held back');
    assert.deepEqual(await refused(bindOnce(pm,ticketed.linkId,{revision:await revisionNow(),projectIds:['b9'],firstLink:confirmed(['9601','9603'])},deps(a))).then(r=>[r.status,r.code]),[409,'HUBSPOT_BIND_TICKETS_UNSETTLED']);
    await c.query("DELETE FROM hubspot_sync_jobs WHERE idempotency_key='r7a-create'");
    assert.deepEqual((await byId('client','880060')).map(x=>[x.ticketIds,x.ticketsElsewhere,x.baselineDigest,x.blocked]),[[['9601','9603'],1,baselineDigest(['9601','9603']),null]]);
    // What is confirmed is what the link then takes as its baseline: the same Tickets, the other project's one left out.
    // Review 2 (N05): all of them are compared, and a request that confirms nothing links nothing.
    for(const firstLink of [undefined,null,confirmed(['9601','9602','9603']),confirmed(['9601','9604']),{baselineCount:2,digest:baselineDigest([])}])
      assert.deepEqual(await refused(bindOnce(pm,ticketed.linkId,{revision:await revisionNow(),projectIds:['b9'],...(firstLink===undefined ? {} : {firstLink})},deps(a))).then(r=>[r.status,r.code]),
        [409,'HUBSPOT_BIND_FIRST_LINK_CHANGED'],JSON.stringify(firstLink ?? String(firstLink)));
    assert.deepEqual((await members(ticketed.linkId)),[],'refused: nothing is linked');
    const firstLinked=await bindOnce(pm,ticketed.linkId,{revision:await revisionNow(),projectIds:['b9'],autoTicket:false,firstLink:confirmed(['9603','9601'])},deps(a));
    assert.deepEqual([(await row(ticketed.linkId)).binding_model,(await row(ticketed.linkId)).baseline_ticket_ids,(await members(ticketed.linkId)).map(r=>r.slice(0,2)),firstLinked.revision>0],
      ['shared','["9601","9603"]',[['b9',0]],true]);
    await c.query("DELETE FROM hubspot_object_aliases WHERE link_id='9602'");await c.query("DELETE FROM hubspot_object_links WHERE id='9602'");

    // 6b. Design §6.5 (round 7A, 2026-12-16), on real MySQL and from another connection. A link that was sent and not
    // answered is settled by its attempt while the request is between its two transactions (reading HubSpot): the request
    // ends writing nothing; the other order finds the link. Settling moves no revision.
    names['880070']='Settle Package';names['880071']='Other Package';
    for(const [id,external] of [['api-s','880070'],['api-m','880071']]) {
      await putLedger(c,ledger(id,{external_project_id:external,sync_state:'staging',raw_snapshot_json:JSON.stringify(remote(external,names[external]))}));
      ledgers.push(id);
    }
    for(const id of ['bs1','bs2']) {await addProject(c,schema,id);projects.push(id);}
    const settles=async id=>Number((await c.query("SELECT COUNT(*) n FROM audit_logs WHERE action='hubspot.project.bind_settle' AND subject=?",[id]))[0][0].n);
    const openFor=async(linkId,ids,db=a)=>openLinkOperation(pm,{operationId:'op-'+randomBytes(8).toString('hex'),linkId,projectIds:ids,versions:await versionsOf(ids)},deps(db));
    let settledAs;
    const firstSent=await openFor('api-s',['bs1']);
    const reading=async external=>{settledAs=await settleLinkOperation(pm,firstSent.operationId,{projectId:'bs1'},deps(b));return remote(external,names[external])};
    assert.deepEqual(await refused(bindImported(pm,'api-s',{operationId:firstSent.operationId,revision:1,projectIds:['bs1']},deps(a,reading))),{status:409,code:'HUBSPOT_LINK_OPERATION_ENDED',rejected:[]});
    assert.deepEqual([settledAs.operationState,settledAs.current],['voided',{status:'unlinked'}]);
    assert.deepEqual([Number((await row('api-s')).revision),await members('api-s'),await settles('api-s')],[1,[],1]);
    // Settling the same attempt again answers the same and writes nothing more; asked to open again (its answer was lost),
    // it stays as it ended: it is never open again.
    assert.equal((await settleLinkOperation(pm,firstSent.operationId,{projectId:'bs1'},deps(a))).operationState,'voided');
    assert.equal((await openLinkOperation(pm,{operationId:firstSent.operationId,linkId:'api-s',projectIds:['bs1'],versions:await versionsOf(['bs1'])},deps(a))).state,'voided');
    assert.deepEqual([Number((await row('api-s')).revision),await settles('api-s')],[1,1]);
    // The other order: written first, then settled from the other connection. Found, and nothing is written.
    const secondSent=await openFor('api-s',['bs1']);
    const made=await bindImported(pm,'api-s',{operationId:secondSent.operationId,revision:1,projectIds:['bs1']},deps(a));
    const found=await settleLinkOperation(pm,secondSent.operationId,{projectId:'bs1'},deps(b));
    assert.deepEqual([found.operationState,found.current],['linked',{status:'linked',autoTicket:true}]);
    assert.deepEqual([Number((await row('api-s')).revision),await settles('api-s')],[made.revision,1]);
    // The interleaving of Codex review 4, as it stands now: while the request for bs2 reads HubSpot, an attempt to link bs2 to
    // api-m cannot start; once the first attempt is settled, bs2 is linked to api-m and taken off again. The request still
    // writes nothing, and api-s never moves.
    const r=Number((await row('api-s')).revision);
    const thirdSent=await openFor('api-s',['bs2']);
    let blockedAs,thirdAs;
    const meanwhile=async external=>{
      blockedAs=await refused(openFor('api-m',['bs2'],b));
      thirdAs=(await settleLinkOperation(pm,thirdSent.operationId,{projectId:'bs2'},deps(b))).operationState;
      const toM=await openFor('api-m',['bs2'],b);
      await bindImported(pm,'api-m',{operationId:toM.operationId,revision:1,projectIds:['bs2']},deps(b));
      await unbindProject(pm,'api-m','bs2',{revision:2},deps(b));
      return remote(external,names[external]);
    };
    assert.deepEqual(await refused(bindImported(pm,'api-s',{operationId:thirdSent.operationId,revision:r,projectIds:['bs2']},deps(a,meanwhile))),{status:409,code:'HUBSPOT_LINK_OPERATION_ENDED',rejected:[]});
    assert.deepEqual([blockedAs.code,thirdAs],['HUBSPOT_LINK_IN_PROGRESS','voided']);
    assert.deepEqual([Number((await row('api-s')).revision),Number((await c.query("SELECT COUNT(*) n FROM hubspot_project_bindings WHERE project_id='bs2'"))[0][0].n),await settles('api-s')],[r,0,2]);
    // What the edit form reads of bs2 now: not linked, its latest attempt (to api-m) linked and ended.
    const readBs2=await linkOperationOf(pm,{projectId:'bs2'},deps(a));
    assert.deepEqual([readBs2.current,readBs2.operation.state,readBs2.operation.live,readBs2.operation.mine],[{status:'unlinked'},'linked',false,true]);

    // 7. The last projects leave: the HubSpot Project is unlinked again and keeps nothing of the link.
    await c.query("DELETE FROM hubspot_object_aliases WHERE link_id='b1-ticket'");await c.query("DELETE FROM hubspot_object_links WHERE id='b1-ticket'");
    await c.query("DELETE FROM hubspot_project_bindings WHERE project_id='bx'");
    let revision=Number((await row('api-a')).revision);
    for(const id of ['b1','b2']) revision=(await unbindProject(pm,'api-a',id,{revision},deps(a))).revision;
    ledgerRow=await row('api-a');
    assert.deepEqual([ledgerRow.binding_model,ledgerRow.sync_state,ledgerRow.client_id,ledgerRow.confirmed_company_id,ledgerRow.baseline_ticket_ids,ledgerRow.released_ticket_ids,await members('api-a')],
      ['exclusive','staging',null,null,'[]','[]',[]]);
    await verifyHubSpotRelationships(c,latest);
  } finally {
    await a.close();await b.close();
    await c.query("DELETE FROM hubspot_sync_jobs WHERE link_id IN ('b3-create','b2-create')");
    await c.query("DELETE FROM hubspot_object_aliases WHERE link_id IN ('b1-ticket','bz-ticket','9602')");
    await c.query("DELETE FROM hubspot_object_links WHERE id IN ('b1-ticket','bz-ticket','b3-create','b2-create','9602')");
    await c.query('DELETE FROM hubspot_link_operations WHERE project_id IN (?)',[projects]);
    await c.query('DELETE FROM hubspot_project_bindings WHERE project_id IN (?)',[projects]);
    await c.query('DELETE FROM hubspot_project_links WHERE id IN (?)',[ledgers]);
    await c.query("DELETE FROM language_projects WHERE id IN ('b3-en','b2-ja')");
    await c.query("DELETE FROM project_videos WHERE id IN ('b3-video','b2-video')");
    await c.query("DELETE FROM deseret_project_links WHERE id='bd'");
    await c.query('DELETE FROM projects WHERE id IN (?)',[projects]);
    await c.query("DELETE FROM clients WHERE id='api-other'");
    await c.query("DELETE FROM audit_logs WHERE action IN ('hubspot.project.bind','hubspot.project.unbind','hubspot.project.auto_ticket','hubspot.project.ingest','hubspot.project.bind_settle') OR (action='hubspot.project.release_tickets' AND subject='api-a')");
    if(mode==='off') await c.query("UPDATE hubspot_connections SET mode='off' WHERE id=?",[conn.id]);
  }
}

// Design §6.5 and migration 0022 (round 7A, 2026-12-16): the rules of link attempts on the real table, through the
// application's own driver where the application acts (Codex design review §7.4). Everything made here is removed again.
async function verifyLinkOperations(c,latest,options) {
  const schema=schemaForVersion(latest),pm={email:actor,role:'project',guards:[]};
  const a=new MySqlDatabase({...options,connectionLimit:1}),b=new MySqlDatabase({...options,connectionLimit:1});
  const [[conn]]=await c.query('SELECT * FROM hubspot_connections WHERE singleton=1');
  const config={portalId:conn.portal_id,pipelineId:conn.pipeline_id,timeZone:'Asia/Singapore',companyClients:{'456':'client'},ownerEmails:{},
    intakeUnit:'project',projectPipelineId:'pp',projectIntakeMode:'ledger',sharedBindingEnabled:true};
  const remote=external=>({id:external,portalId:conn.portal_id,archived:false,primaryCompanyId:'456',ticketIds:[],
    properties:{hs_name:'Attempt '+external,hs_pipeline:'pp',hs_pipeline_stage:hubspotProjectStageIds.Execution,hs_lastmodifieddate:'2026-12-14T00:00:00.000Z',business_line:'AIGC'}});
  const deps=(db,readProject=async external=>remote(external))=>({db,config,readProject});
  const projects=['op1','op2','op3','op4'],ledgers=['op-l1','op-l2'];
  const rows=async project=>(await c.query('SELECT operation_id,state FROM hubspot_link_operations WHERE project_id=? ORDER BY opened_ms,operation_id',[project]))[0].map(r=>[r.operation_id,r.state]);
  const versions=async ids=>Object.fromEntries(await Promise.all(ids.map(async id=>[id,Number((await c.query('SELECT COALESCE(MAX(opened_ms),0) v FROM hubspot_link_operations WHERE project_id=?',[id]))[0][0].v)])));
  const insertRow=(id,project,state,extra={})=>c.query('INSERT INTO hubspot_link_operations SET ?',{operation_id:id,project_id:project,project_link_id:'op-l1',connection_id:conn.id,actor_email:actor,
    project_count:1,projects_digest:projectsDigest([project]),state,opened_ms:1000,expires_ms:2000,ended_ms:state==='open' ? null : 1500,...extra});
  const codeOf=async work=>{try {await work} catch(error) {return error.code} throw Error('accepted')};
  const revisionOf=async id=>Number((await c.query('SELECT revision FROM hubspot_project_links WHERE id=?',[id]))[0][0].revision);
  const mode=conn.mode;
  try {
    if(mode==='off') await c.query("UPDATE hubspot_connections SET mode='readonly_poll' WHERE id=?",[conn.id]);
    for(const id of projects) await addProject(c,schema,id);
    for(const [id,external] of [['op-l1','880081'],['op-l2','880082']])
      await putLedger(c,ledger(id,{external_project_id:external,sync_state:'staging',raw_snapshot_json:JSON.stringify(remote(external))}));

    // 1. The table itself: one open row per project; ended rows of a project live side by side; voiding frees the project;
    // and what it refuses.
    await insertRow('op-raw-01','op1','open');
    await assert.rejects(insertRow('op-raw-02','op1','open'),{code:'ER_DUP_ENTRY'});
    await insertRow('op-raw-03','op1','voided',{opened_ms:900});
    await insertRow('op-raw-04','op1','refused',{opened_ms:800});
    await c.query("UPDATE hubspot_link_operations SET state='voided',ended_ms=1600 WHERE operation_id='op-raw-01'");
    await insertRow('op-raw-02','op1','open',{opened_ms:1100,expires_ms:2100});
    assert.deepEqual(await rows('op1'),[['op-raw-04','refused'],['op-raw-03','voided'],['op-raw-01','voided'],['op-raw-02','open']]);
    for(const bad of [{state:'gone'},{state:'open'},{state:'voided',ended_ms:null},{operation_id:'short'},{project_count:0},{projects_digest:'x'},{expires_ms:1000}])
      await assert.rejects(insertRow('op-raw-bad-'+randomBytes(4).toString('hex'),'op2','voided',bad),/Check constraint 'ck_hs_link_op' is violated/,JSON.stringify(bad));
    await c.query("DELETE FROM hubspot_link_operations WHERE project_id='op1'");

    // 2. Two sessions open an attempt for the same project at the same moment, both having read it before: one opens it.
    const read=await versions(['op2']);
    const race=await Promise.allSettled([openLinkOperation(pm,{operationId:'op-race-0001',linkId:'op-l1',projectIds:['op2'],versions:read},deps(a)),
      openLinkOperation(pm,{operationId:'op-race-0002',linkId:'op-l2',projectIds:['op2'],versions:read},deps(b))]);
    assert.deepEqual(race.map(r=>r.status).sort(),['fulfilled','rejected']);
    assert.equal(race.find(r=>r.status==='rejected').reason.code,'HUBSPOT_LINK_SUPERSEDED');
    assert.deepEqual((await rows('op2')).filter(([,state])=>state==='open').length,1);
    const opened=race.find(r=>r.status==='fulfilled').value;

    // 3. The same attempt sent twice at the same moment (a retry of a request that was not answered): one link is written,
    // the other request is told the attempt has ended. One binding, one revision move, one audit.
    let waiting=[];
    const gate=async external=>{await new Promise(resolve=>{waiting.push(resolve);if(waiting.length===2) waiting.forEach(go=>go())});return remote(external)};
    const twice=await Promise.allSettled([bindOnce(pm,opened.linkId,{operationId:opened.operationId,revision:1,projectIds:['op2']},deps(a,gate)),
      bindOnce(pm,opened.linkId,{operationId:opened.operationId,revision:1,projectIds:['op2']},deps(b,gate))]);
    assert.deepEqual(twice.map(r=>r.status).sort(),['fulfilled','rejected']);
    assert.equal(twice.find(r=>r.status==='rejected').reason.code,'HUBSPOT_LINK_OPERATION_ENDED');
    assert.deepEqual([Number((await c.query("SELECT COUNT(*) n FROM hubspot_project_bindings WHERE project_id='op2'"))[0][0].n),await revisionOf(opened.linkId),
      Number((await c.query("SELECT COUNT(*) n FROM audit_logs WHERE action='hubspot.project.bind' AND subject=?",[opened.linkId]))[0][0].n),
      (await rows('op2')).find(([id])=>id===opened.operationId)[1]],[1,2,1,'linked']);
    const other=opened.linkId==='op-l1' ? 'op-l2' : 'op-l1';

    // 4. An attempt whose time runs out while its request reads HubSpot: the request writes nothing, and the attempt opened
    // after it by another session is not touched.
    const late=await openLinkOperation(pm,{operationId:'op-late-0001',linkId:other,projectIds:['op3'],versions:await versions(['op3'])},deps(a));
    const expiring=async external=>{
      await c.query("UPDATE hubspot_link_operations SET expires_ms=opened_ms+1 WHERE operation_id='op-late-0001'");
      await openLinkOperation(pm,{operationId:'op-next-0001',linkId:opened.linkId,projectIds:['op3'],versions:await versions(['op3'])},deps(b));
      return remote(external);
    };
    assert.equal(await codeOf(bindOnce(pm,other,{operationId:late.operationId,revision:1,projectIds:['op3']},deps(a,expiring))),'HUBSPOT_LINK_OPERATION_ENDED');
    assert.deepEqual(await rows('op3'),[['op-late-0001','voided'],['op-next-0001','open']]);
    assert.equal(Number((await c.query("SELECT COUNT(*) n FROM hubspot_project_bindings WHERE project_id='op3'"))[0][0].n),0);
    await settleLinkOperation(pm,'op-next-0001',{projectId:'op3'},deps(b));

    // 5. Deleting for good: a project takes its attempts with it, and an open attempt it is part of is voided whole first (its
    // other project's row stays, ended, and nothing of it can be written); a customer takes its projects' attempts. Deleting a
    // language version, and pausing, leave them alone.
    const pair=await openLinkOperation(pm,{operationId:'op-pair-0001',linkId:other,projectIds:['op4','op1'],versions:await versions(['op4','op1'])},deps(a));
    const time=new Date().toISOString();
    await a.transaction(cx=>applyHubSpotLifecycle(cx,{projectId:'op4'},'pause',time));
    await a.transaction(cx=>applyHubSpotLifecycle(cx,{projectId:'op4',taskIds:new Set(['no-task'])},'delete',time));
    assert.deepEqual([await rows('op4'),await rows('op1')],[[['op-pair-0001','open']],[['op-pair-0001','open']]]);
    await a.transaction(cx=>applyHubSpotLifecycle(cx,{projectId:'op4'},'delete',time));
    assert.deepEqual([await rows('op4'),await rows('op1')],[[],[['op-pair-0001','voided']]]);
    assert.equal(await codeOf(bindOnce(pm,other,{operationId:pair.operationId,revision:await revisionOf(other),projectIds:['op1']},deps(a))),'HUBSPOT_LINK_OPERATION_ENDED');
    await insert(c,schema,'clients',{id:'op-client',name:'Attempt customer',owner_email:'client@example.test',status:'Active'});
    await insert(c,schema,'projects',{id:'op5',client_id:'op-client',name:'op5',sales_email:'client@example.test',project_owner_email:actor,status:'待客户预览'});
    await insertRow('op-client-01','op5','open',{opened_ms:Date.now(),expires_ms:Date.now()+linkOperationTtlMs});
    await a.transaction(cx=>applyHubSpotLifecycle(cx,{clientId:'op-client'},'delete',time));
    assert.deepEqual(await rows('op5'),[]);
    await verifyHubSpotRelationships(c,latest);

    // 6. A row that points at a project that is gone is reported by the schema check.
    await insertRow('op-orphan-01','gone-project','voided');
    await assert.rejects(verifyHubSpotRelationships(c,latest),/HubSpot invariant link operation references: op-orphan-01/);
    await c.query("DELETE FROM hubspot_link_operations WHERE operation_id='op-orphan-01'");
    await verifyHubSpotRelationships(c,latest);
  } finally {
    await a.close();await b.close();
    await c.query('DELETE FROM hubspot_link_operations WHERE project_id IN (?)',[[...projects,'op5','gone-project']]);
    await c.query('DELETE FROM hubspot_project_bindings WHERE project_id IN (?)',[projects]);
    await c.query('DELETE FROM hubspot_project_links WHERE id IN (?)',[ledgers]);
    await c.query('DELETE FROM projects WHERE id IN (?)',[[...projects,'op5']]);
    await c.query("DELETE FROM clients WHERE id='op-client'");
    await c.query("DELETE FROM audit_logs WHERE action IN ('hubspot.project.bind','hubspot.project.bind_settle') AND subject IN (?)",[ledgers]);
    if(mode==='off') await c.query("UPDATE hubspot_connections SET mode='off' WHERE id=?",[conn.id]);
  }
}

async function verifySharedTickets(c,latest) {
  await c.beginTransaction();
  try {
    const schema=schemaForVersion(latest),[[conn]]=await c.execute(sql.C01);
    await c.execute("UPDATE hubspot_connections SET mode='controlled_bidirectional' WHERE id=?",[conn.id]);
    const config={portalId:conn.portal_id,pipelineId:conn.pipeline_id,sharedTicketEnabled:true,createEnabled:true,uniqueRequestPropertyVerified:true};
    const snapshot={primaryCompanyId:'456',properties:{hs_pipeline_stage:hubspotProjectStageIds.Planning},ticketIds:['94001']};
    await putLedger(c,shared('round6',{external_project_id:'94000',raw_snapshot_json:JSON.stringify(snapshot)}));
    for(const project of ['r6a','r6b','r6whole']) {
      await addProject(c,schema,project);
      await putBinding(c,binding(project,'round6',{auto_ticket:1}));
      await insert(c,schema,'project_videos',{id:'video-'+project,project_id:project,video_code:'v-'+project});
    }
    const task=async(project,id,status,second)=>{
      const video='video-'+project;
      await insert(c,schema,'language_projects',{id,project_id:project,video_id:video,language_code:id,status,updated_at:boundAt});
      await insert(c,schema,'aigc_folders',{id:'folder-language-'+id,language_project_id:id,project_id:project,client_id:'client',video_id:video,
        node_type:'language',folder_code:id,path_cache:'/r6/'+id,created_at:new Date(Date.parse(boundAt)+second*1000).toISOString()});
    };
    await task('r6a','a1','待分配',2);await task('r6a','a2','制作中',3);
    await task('r6b','b1','待补充资料',1);await task('r6b','b2','待制作',2);
    for(const [i,status] of ['已暂停','已终止','已交付','已归档'].entries())await task('r6a','x'+i,status,0);
    await task('r6a','taken','待分配',0);await task('r6whole','covered','制作中',0);
    await c.execute(sql.L05,linkArgs('94002','r6a','taken'));
    await c.execute(sql.L05,linkArgs('94003','r6whole'));
    await task('r6a','closed','已终止',0);
    for(const [id,language,stage] of [['94004','x1',hubspotStageIds['In Progress']],['94005','closed',hubspotStageIds.Completed]]) {
      const args=linkArgs(id,'r6a',language);
      args[10]=JSON.stringify({properties:{hs_pipeline_stage:stage}});
      await c.execute(sql.L05,args);
    }
    const detail=async()=> (await c.execute(projectSql.P95,['round6']))[0];
    assert.deepEqual((await detail()).map(r=>[r.project_id,Number(r.ticket_count),Number(r.terminated_open_tickets),Number(r.candidate_count)]),
      [['r6a',3,1,2],['r6b',0,0,2],['r6whole',1,0,0]]);
    await c.execute("UPDATE hubspot_object_links SET raw_snapshot_json='{}' WHERE id='94005'");
    assert.equal(Number((await detail())[0].terminated_open_tickets),2,'a missing stage does not prove completion');
    // Round 7A (T7A.2): the workbench summary reads who manages and who signs off each linked project, and its deletion lock.
    const summaryRows=async()=>(await c.execute(projectSql.P109,['round6']))[0].map(r=>[r.project_id,Number(r.auto_ticket),typeof r.project_owner_email,typeof r.sales_email,Number(r.locked)]);
    const beforeLock=await summaryRows();
    assert.deepEqual(beforeLock.map(r=>r[0]),['r6a','r6b','r6whole']);
    assert.ok(beforeLock.every(r=>r[2]==='string' && r[4]===0));
    await insert(c,schema,'business_deletion_locks',{scope_id:'project:r6b',job_id:'r7a-lock'});
    assert.deepEqual((await summaryRows()).map(r=>[r[0],r[4]]),[['r6a',0],['r6b',1],['r6whole',0]]);
    await c.execute("DELETE FROM business_deletion_locks WHERE scope_id='project:r6b'");
    // Round 7A (review 1, F14): who is in the summary's rows. Another PM's and another sales account's projects are read
    // with their own names (the reader then keeps each account's own); terminated and archived projects stay; a project
    // in the recycle bin, and a row whose customer is not the HubSpot Project's, are not read at all.
    await c.execute("UPDATE projects SET project_owner_email='pm2@example.test',sales_email='sales2@example.test' WHERE id='r6b'");
    await c.execute("UPDATE projects SET status='已终止' WHERE id='r6whole'");
    await addProject(c,schema,'r6arch');await c.execute("UPDATE projects SET status='已归档' WHERE id='r6arch'");
    await putBinding(c,binding('r6arch','round6'));
    await addProject(c,schema,'r6gone');await putBinding(c,binding('r6gone','round6'));
    const people=async()=>(await c.execute(projectSql.P109,['round6']))[0].map(r=>[r.project_id,r.project_owner_email,r.sales_email]);
    assert.deepEqual(await people(),[['r6a',actor,'client@example.test'],['r6arch',actor,'client@example.test'],['r6b','pm2@example.test','sales2@example.test'],
      ['r6gone',actor,'client@example.test'],['r6whole',actor,'client@example.test']]);
    await c.execute("UPDATE projects SET deleted_at='2026-12-15T00:00:00Z' WHERE id='r6gone'");
    assert.deepEqual((await people()).map(r=>r[0]),['r6a','r6arch','r6b','r6whole']);
    await c.execute("UPDATE hubspot_project_bindings SET client_id='elsewhere' WHERE project_id='r6arch'");
    assert.deepEqual((await people()).map(r=>r[0]),['r6a','r6b','r6whole'],'a row of another customer is not this Project\'s');
    await c.execute("UPDATE hubspot_project_bindings SET client_id='client' WHERE project_id='r6arch'");
    // Review 2 (N13): what the join to the ledger row adds, one condition at a time. Each of these rows was read before it
    // was added. The detail (P95) and the number the candidates give (P110) go by the same definition of a linked project.
    const listedIn=async()=>[(await people()).map(r=>r[0]),(await detail()).map(r=>r.project_id),Number((await c.execute(projectSql.P110,[conn.id,'client',conn.id,'94000']))[0][0]?.binding_count)];
    const all=['r6a','r6arch','r6b','r6whole'],without=['r6a','r6b','r6whole'];
    assert.deepEqual(await listedIn(),[all,all,4]);
    // 1. The project and its link row agree on a customer, and it is not the HubSpot Project's customer.
    await c.execute("UPDATE projects SET client_id='elsewhere' WHERE id='r6arch'");await c.execute("UPDATE hubspot_project_bindings SET client_id='elsewhere' WHERE project_id='r6arch'");
    assert.deepEqual(await listedIn(),[without,without,3],'a project of another customer');
    await c.execute("UPDATE projects SET client_id='client' WHERE id='r6arch'");await c.execute("UPDATE hubspot_project_bindings SET client_id='client' WHERE project_id='r6arch'");
    // 2. One customer everywhere, and the link row is of another connection than the HubSpot Project.
    await c.execute("UPDATE hubspot_project_bindings SET connection_id='another' WHERE project_id='r6arch'");
    assert.deepEqual(await listedIn(),[without,without,3],'a link row of another connection');
    await c.execute("UPDATE hubspot_project_bindings SET connection_id='conn' WHERE project_id='r6arch'");
    assert.deepEqual(await listedIn(),[all,all,4]);
    // 3. Link rows that point at a ledger row which is not shared are nobody's linked projects. Review 3 (M05): the row
    // here is a valid one-to-one link of the same customer and connection, so nothing but its model tells it apart; and
    // the list (P91) counts by the same definition, for all linked projects and for the account's own.
    const counted=async id=>{const found=(await c.execute(projectSql.P91,[actor,conn.id,'1',actor,'','','','','all','all','0']))[0].find(r=>r.id===id);return found && [Number(found.binding_count),Number(found.own_count)];};
    assert.deepEqual(await counted('round6'),[4,3],'r6a, r6arch and r6whole are this PM\'s; r6b is another PM\'s');
    await addProject(c,schema,'r6plain');
    await putLedger(c,ledger('r7a-plain',{external_project_id:'94990',client_id:'client',project_id:'r6plain'}));
    await c.execute("UPDATE hubspot_project_bindings SET project_link_id='r7a-plain' WHERE project_id='r6arch'");
    assert.deepEqual([(await c.execute(projectSql.P109,['r7a-plain']))[0],(await c.execute(projectSql.P95,['r7a-plain']))[0]],[[],[]],'a ledger row that is not shared');
    assert.deepEqual([await counted('r7a-plain'),await counted('round6')],[[0,0],[3,2]],'the list counts no linked project on a one-to-one row');
    await c.execute("UPDATE hubspot_project_bindings SET project_link_id='round6' WHERE project_id='r6arch'");
    await c.execute("DELETE FROM hubspot_project_links WHERE id='r7a-plain'");
    await c.execute("DELETE FROM projects WHERE id='r6plain'");
    // The account's own count leaves out the same rows as the count of all: another customer's, another connection's.
    await c.execute("UPDATE hubspot_project_bindings SET client_id='elsewhere' WHERE project_id='r6arch'");
    assert.deepEqual(await counted('round6'),[3,2],'a link row of another customer');
    await c.execute("UPDATE hubspot_project_bindings SET client_id='client',connection_id='another' WHERE project_id='r6arch'");
    assert.deepEqual(await counted('round6'),[3,2],'a link row of another connection');
    await c.execute("UPDATE hubspot_project_bindings SET connection_id='conn' WHERE project_id='r6arch'");
    assert.deepEqual(await counted('round6'),[4,3]);
    // Round 10 (design §11.12.1–5): the new statements run on MySQL (utf8mb4_0900_bin), a view's rows page by page are
    // its count, and the "All" view chooses the rows the linked and unlinked views list.
    {
      await c.query('SAVEPOINT round10_reads');
      const pipeline='r10-pipeline',pm={email:actor,role:'project',guards:[]};
      const settings={...config,intakeUnit:'project',projectIntakeMode:'ledger',projectPipelineId:pipeline,
        sharedBindingEnabled:true,ownerEmails:{},companyClients:{}};
      const db={transaction:work=>work(c)};
      const list=(query,enabled=true)=>hubspotProjectList(pm,query,{db,config:{...settings,sharedBindingEnabled:enabled}});
      const rowsOf=async(statement,args)=>(await c.execute(statement,args))[0];
      const counts=async deseret=>(await rowsOf(projectSql.P94,[conn.id,deseret,actor,pipeline,conn.id,conn.id]))[0];
      const pages=async(query,total)=>{
        const rows=[];
        for(let page=1;page<=Math.max(1,Math.ceil(total/50));page++){
          const result=await list({...query,page});
          assert.equal(result.hasMore,page*50<total,JSON.stringify({query,page,total}));
          assert.equal(result.rows.length,Math.min(50,total-rows.length));
          rows.push(...result.rows);
        }
        assert.equal(new Set(rows.map(row=>row.id)).size,total,'no duplicates or gaps');
        return rows;
      };
      const initial=await counts('0');
      const expected=[...await pages({view:'linked'},Number(initial.linked)),...await pages({view:'unlinked'},Number(initial.unlinked))];
      const fixture=[],readyIds=[];
      // Insert backwards. Equal timestamps (including rows 50 and 51) must sort by ID across both segments.
      for(let i=103;i>=1;i--){
        const id='r10-'+String(i).padStart(3,'0'),linked=i%2===1,hidden=i===2;
        const remoteModifiedMs=i>101?null:8000000000000-Math.floor(i/2);
        const stage=linked && i%5===0?'Completed':i===4?'On Hold':'Execution';
        const raw={primaryCompanyId:linked?'456':i===6?'991006':'991000',ticketIds:[],properties:{
          hs_name:'RoundTen '+id,hs_pipeline:pipeline,hs_pipeline_stage:hubspotProjectStageIds[stage],business_line:'AIGC'}};
        await putLedger(c,(linked?shared:ledger)(id,{external_project_id:String(9910000+i),sync_state:linked?'synced':'staging',
          remote_modified_ms:remoteModifiedMs,raw_snapshot_json:JSON.stringify(raw),intake_flags_json:JSON.stringify(hidden?['ownership_changed']:[])}));
        fixture.unshift(id);expected.push({id,remoteModifiedMs,binding:linked?'shared':'unlinked'});
        if(!linked && !hidden && stage==='Execution' && i!==6)readyIds.unshift(id);
      }
      await insert(c,schema,'clients',{id:'r10-client',name:'Locked',owner_email:actor,status:'Active'});
      await c.query("INSERT INTO hubspot_company_clients(company_id,connection_id,kind,client_id,outbound_primary,source,created_by,created_at) VALUES('991006','conn','customer','r10-client',0,'settings',?,?)",[actor,boundAt]);
      await insert(c,schema,'business_deletion_locks',{scope_id:'customer:r10-client',job_id:'r10-lock'});
      await addProject(c,schema,'r10-auto');
      await putLedger(c,ledger('r10-deseret',{external_project_id:'9910999',origin:'aigc_origin',client_id:'client',project_id:'r10-auto'}));
      const n=await counts('0'),total=Number(n.linked)+Number(n.unlinked);
      expected.sort((a,b)=>(b.remoteModifiedMs??-1)-(a.remoteModifiedMs??-1) || (a.id<b.id?-1:a.id>b.id?1:0));
      assert.equal(total,expected.length);
      const allRows=await pages({view:'all'},total);
      assert.deepEqual(allRows.map(r=>r.id),expected.map(r=>r.id),'complete global order from P116 and P117/P118');
      assert.deepEqual(allRows.slice(49,51).map(r=>[r.id,r.binding]),[['r10-050','unlinked'],['r10-051','shared']]);
      assert.deepEqual(allRows.filter(r=>fixture.includes(r.id)).map(r=>r.id),fixture);
      assert.equal(allRows.find(r=>r.id==='r10-002').stage,null);
      for(const view of ['linked','unlinked','dismissed']){
        for(const stage of ['all','active','completed']){
          const key=view+(stage==='all'?'':'_'+stage);
          const rows=await pages({view,stage},Number(n[key]));
          if(view!=='dismissed' && stage==='all')assert.deepEqual(rows.map(r=>r.id),
            expected.filter(r=>(r.binding==='unlinked')===(view==='unlinked')).map(r=>r.id));
        }
      }
      for(const stage of ['active','completed']){
        const rows=await pages({view:'all',stage},Number(n['linked_'+stage])+Number(n['unlinked_'+stage]));
        assert.ok(!rows.some(r=>r.id==='r10-002'));
      }
      assert.equal(Number(n.ready),readyIds.length);assert.ok(readyIds.length>0);
      const ready={view:'unlinked',ready:'1'};
      assert.deepEqual((await pages(ready,Number(n.ready))).map(r=>r.id),readyIds);
      const off=await list(ready,false);
      assert.deepEqual([off.rows,off.hasMore,off.counts.ready],[[],false,0]);
      assert.deepEqual((await pages({view:'all',q:'RoundTen'},fixture.length-1)).map(r=>r.id),fixture.filter(id=>id!=='r10-002'));
      const withAuto=await counts('1');
      assert.ok((await pages({view:'all',deseret:'1'},Number(withAuto.linked)+Number(withAuto.unlinked))).some(r=>r.id==='r10-deseret'));
      // The expanded row lists the same linked projects as the detail; the one-project form reads one.
      assert.deepEqual((await rowsOf(projectSql.P119,['round6','round6','round6'])).map(r=>r.project_id).sort(),(await detail()).map(r=>r.project_id).sort());
      assert.deepEqual((await rowsOf(projectSql.P120,['r6a','r6a','r6a'])).map(r=>r.project_id),['r6a']);
      const raw={primaryCompanyId:'456',projectIds:['94000'],properties:{subject:'Round ten ticket',hs_pipeline_stage:hubspotStageIds['In Progress']}};
      await c.execute(sql.L05,['r10-ticket','conn','992001','client',null,null,null,'auto_intake','staging',null,JSON.stringify(raw),'[]',digest,1,null,null]);
      await c.execute(sql.A01,['r10-primary','conn','992001','r10-ticket','primary']);
      await c.execute(sql.A01,['r10-merged','conn','992002','r10-ticket','merged']);
      const meta=await rowsOf(projectSql.P121,[JSON.stringify(['992002','992099']),conn.id]);
      assert.equal(meta.length,1);
      const [t]=meta,decode=value=>typeof value==='string'?JSON.parse(value):value;
      assert.deepEqual([t.ticket_id,t.external_object_id,t.client_id,t.primary_company_id,t.sync_state,t.subject,t.stage_id,Number(t.creating)],
        ['992002','992001','client','456','staging','Round ten ticket',hubspotStageIds['In Progress'],0]);
      assert.deepEqual(decode(t.project_ids),['94000']);assert.deepEqual(decode(t.alias_ids).sort(),['992001','992002']);
      await c.query('ROLLBACK TO SAVEPOINT round10_reads');
    }
    await c.execute("DELETE FROM hubspot_project_bindings WHERE project_id IN ('r6arch','r6gone')");
    await c.execute("UPDATE projects SET project_owner_email=?,sales_email='client@example.test' WHERE id='r6b'",[actor]);
    await c.execute("UPDATE projects SET status='待客户预览' WHERE id='r6whole'");
    const eligible=async(provisional='',project='r6b',language='b1',ledger='round6')=>
      (await c.execute(projectSql.P104,[conn.id,project,language,ledger,provisional]))[0].map(r=>r.id);
    assert.deepEqual(await eligible(),['b1']);
    assert.deepEqual(await eligible('','r6b','b1','wrong-ledger'),[]);
    assert.deepEqual(await eligible('','r6whole','covered'),[]);
    assert.deepEqual(await eligible('','r6a','x0'),[]);
    const due=async(allow=[],created='',id='')=>{
      const json=JSON.stringify(allow);
      return (await c.execute(projectSql.P103,[conn.id,json,json,created,id]))[0].map(r=>r.id);
    };
    assert.deepEqual(await due(),['b1','a1','b2','a2']);
    assert.deepEqual(await due(['r6a']),['a1','a2']);
    assert.deepEqual(await due([],'2026-12-14T00:00:02.000Z','a1'),['b2','a2']);
    for(const changed of [{...snapshot,primaryCompanyId:'457'},{...snapshot,properties:{hs_pipeline_stage:hubspotProjectStageIds.Completed}},{}]) {
      await c.execute("UPDATE hubspot_project_links SET raw_snapshot_json=? WHERE id='round6'",[JSON.stringify(changed)]);
      assert.deepEqual(await due(),[]);
      assert.deepEqual(await eligible(),[]);
    }
    await c.execute("UPDATE hubspot_project_links SET raw_snapshot_json=?,sync_state='pending_review' WHERE id='round6'",[JSON.stringify(snapshot)]);
    assert.deepEqual(await due(),[]);
    await c.execute("UPDATE hubspot_project_links SET sync_state='synced',intake_flags_json=? WHERE id='round6'",[JSON.stringify([hubspotTicketOverflowFlag])]);
    assert.deepEqual(await due(),[]);
    await c.execute("UPDATE hubspot_project_links SET intake_flags_json='[]' WHERE id='round6'");
    await c.execute("UPDATE clients SET status='Disabled' WHERE id='client'");
    assert.deepEqual(await due(),[]);
    assert.deepEqual(await eligible(),[]);
    await c.execute("UPDATE clients SET status='Active',deleted_at=? WHERE id='client'",[boundAt]);
    assert.deepEqual(await due(),[]);
    await c.execute("UPDATE clients SET deleted_at=NULL WHERE id='client'");
    await c.execute("UPDATE projects SET deleted_at=? WHERE id='r6b'",[boundAt]);
    assert.deepEqual(await due(),['a1','a2']);
    assert.deepEqual(await eligible(),[]);
    assert.deepEqual((await detail()).map(r=>r.project_id),['r6a','r6whole']);
    await c.execute("UPDATE projects SET deleted_at=NULL WHERE id='r6b'");
    for(const scope_id of ['customer:client','project:r6b']){
      await insert(c,schema,'business_deletion_locks',{scope_id,job_id:'r6lock'});
      assert.deepEqual(await due(),scope_id==='customer:client'?[]:['a1','a2']);
      assert.deepEqual(await eligible(),[]);
      assert.equal(Number((await detail())[1].locked),Number(scope_id==='project:r6b'));
      await c.execute('DELETE FROM business_deletion_locks WHERE scope_id=?',[scope_id]);
    }
    for(const status of ['已暂停','已终止','已归档']){
      await c.execute("UPDATE projects SET status=? WHERE id='r6a'",[status]);
      assert.deepEqual(await due(),['b1','b2']);
    }
    await c.execute("UPDATE projects SET status='制作中' WHERE id='r6a'");
    await c.execute("UPDATE hubspot_project_bindings SET auto_ticket=0 WHERE project_id='r6b'");
    assert.deepEqual(await due(),['a1','a2']);
    assert.deepEqual(await eligible(),[]);
    await c.execute("UPDATE hubspot_project_bindings SET auto_ticket=1 WHERE project_id='r6b'");
    const enqueue=()=>enqueueHubSpotTaskOrigin(c,config,'r6b','b1','client');
    const seq=await enqueue();assert.ok(seq>0);
    assert.deepEqual(await due(),['a1','b2','a2']);
    const [[link]]=await c.execute(projectSql.P15,['b1']);
    assert.deepEqual(await eligible(),[]);
    assert.deepEqual(await eligible('wrong-link'),[]);
    assert.deepEqual(await eligible(link.id),['b1']);
    assert.equal(Number((await detail())[1].ticket_count),0,'provisional link is not a remote Ticket');
    const job=async()=>(await c.execute(sql.J02,[link.id,'create:task:b1']))[0][0];
    assert.deepEqual([(await job()).operation,Number((await job()).sequence_no)],['create',seq]);
    const delivery={receiptId:'receipt',status:'Accepted',acceptanceDate:'2026-12-15'};
    const attach=async()=> (await c.execute(projectSql.P106,[JSON.stringify(delivery),link.id,seq]))[0].affectedRows;
    assert.equal(await attach(),0);
    const now=Number((await job()).next_ms)+1,target={companyId:'456',externalProjectId:'94000'};
    const release=async(owner='worker',at=now)=>(await c.execute(projectSql.P107,[now+100,seq,owner,at]))[0].affectedRows;
    assert.equal(await release(),0);
    await c.execute(sql.J04,['worker',now+60000,seq,now,now]);
    assert.equal(await attach(),0,'a claimed create is still unsent');
    assert.equal(await release('another'),0);
    assert.equal(await release('worker',now+60000),0);
    assert.equal(await release(),1);
    const retry=await job();
    assert.deepEqual([retry.state,retry.result_code,Number(retry.next_ms),Number(retry.attempts),retry.lease_owner,retry.lease_until_ms],
      ['retry','FEATURE_DISABLED',now+100,0,null,null]);
    await c.execute(sql.J04,['worker',now+60000,seq,now+100,now+100]);
    await c.execute(projectSql.P42,[now+100,null,JSON.stringify(target),seq,'worker',now+100]);
    assert.equal(await release('worker',now+100),0);
    assert.equal(await attach(),1);
    assert.deepEqual(JSON.parse((await job()).payload_json),{requestId:'task:b1',projectId:'r6b',languageProjectId:'b1',sharedProjectLinkId:'round6',target,delivery});
    assert.equal(await enqueue(),seq,'JSON_SET order and delivery metadata leave create intent intact');
    assert.equal((await c.execute(projectSql.P106,['{}',link.id,seq+1]))[0].affectedRows,0);
    assert.equal(Number((await detail())[1].open_writes),1);
    await c.execute("UPDATE hubspot_sync_jobs SET operation='patch' WHERE sequence_no=?",[seq]);
    assert.equal(await attach(),0);
    await c.execute("UPDATE hubspot_sync_jobs SET operation='create' WHERE sequence_no=?",[seq]);
    await c.execute(sql.J09,[link.id]);
    assert.equal((await c.execute(projectSql.P106,[JSON.stringify({receiptId:'later'}),link.id,seq]))[0].affectedRows,1);
    assert.equal(JSON.parse((await job()).payload_json).delivery.receiptId,'later');
    await c.execute("UPDATE hubspot_sync_jobs SET payload_json=JSON_REMOVE(payload_json,'$.sharedProjectLinkId') WHERE sequence_no=?",[seq]);
    assert.equal(await attach(),0,'exclusive create');

    const noteKey='note:receipt',notePayload={receiptId:'receipt',before:{id:'94002'}};
    const [{insertId:noteSeq}]=await c.execute(sql.J01,['94002',noteKey,'note',JSON.stringify(notePayload),2,now]);
    const before={id:'94002',properties:{hs_pipeline_stage:hubspotStageIds.Completed}};
    const refresh=async(revision=2,key=noteKey)=>(await c.execute(projectSql.P108,[revision+1,JSON.stringify(before),'94002',noteSeq,key,revision]))[0].affectedRows;
    assert.equal(await refresh(2,'note:other'),0);
    assert.equal(await refresh(1),0);
    await c.execute("UPDATE hubspot_sync_jobs SET operation='patch' WHERE sequence_no=?",[noteSeq]);
    assert.equal(await refresh(),0);
    await c.execute("UPDATE hubspot_sync_jobs SET operation='note' WHERE sequence_no=?",[noteSeq]);
    assert.equal(await refresh(),1);
    const [[note]]=await c.execute(sql.J02,['94002',noteKey]);
    assert.deepEqual([Number(note.expected_revision),JSON.parse(note.payload_json)],[3,{...notePayload,before}]);
    assert.equal(await refresh(),0);
    await c.execute("UPDATE hubspot_sync_jobs SET state='retry' WHERE sequence_no=?",[noteSeq]);
    assert.equal(await refresh(3),1);
    await c.execute(sql.J04,['worker',now+60000,noteSeq,now,now]);
    assert.equal(await refresh(4),0);
    await c.execute(sql.J08,[now,'94002',noteSeq,'worker',now]);
    assert.equal(await refresh(4),0);

    // Round 7A, Codex review 3 (N02): the whole workbench summary on real MySQL, where HubSpot Projects linked one-to-one,
    // unlinked and shared list the same Tickets. A Ticket of a project linked many-to-one is named to that project's own
    // people only; what blocks a project (pendingProjectTickets) is as it was. (A row waiting for a request is held to the
    // same rule; that is checked in tests/hubspot-link-summary.test.ts, not here.)
    {
      const pm={email:actor,role:'project',guards:[]},signsOff={email:'client@example.test',role:'client',guards:[]};
      const on={intakeUnit:'project',projectIntakeMode:'ledger',sharedBindingEnabled:true,companyClients:{'456':'client'},ownerEmails:{},timeZone:'Asia/Singapore',projectPipelineId:'pp'};
      // Codex review 4: the create of r6b above is still being confirmed and knows nothing of its Ticket, so while it is, a
      // Ticket nobody owns may be that one. It is given the ID HubSpot answered with (one no Project here lists), so the
      // checks below start with no such create; one is made on purpose further down.
      await c.query("UPDATE hubspot_sync_jobs SET remote_object_id='94999' WHERE sequence_no=?",[seq]);
      const listing=ids=>JSON.stringify({primaryCompanyId:'456',properties:{hs_name:'N02',hs_pipeline:'pp',hs_pipeline_stage:hubspotProjectStageIds.Planning,business_line:'AIGC'},ticketIds:ids});
      await putLedger(c,shared('n02-shared',{external_project_id:'95000',raw_snapshot_json:listing(['95001','95002'])}));
      for(const project of ['n02m1','n02m2','n02one','n02two']) await addProject(c,schema,project);
      await c.execute("UPDATE projects SET project_owner_email='pm2@example.test' WHERE id IN ('n02m1','n02m2','n02two')");
      await putBinding(c,binding('n02m1','n02-shared'));await putBinding(c,binding('n02m2','n02-shared'));
      const ticketOf=async(ticketId,project)=>{await c.execute(sql.L05,linkArgs(ticketId,project));await c.execute(sql.A01,['alias-'+ticketId,'conn',ticketId,ticketId,'primary']);};
      // 95001: the Ticket of a project linked many-to-one (another PM's), with 95003 merged into it.
      await ticketOf('95001','n02m1');
      await c.execute(sql.A01,['alias-95003','conn','95003','95001','merged']);
      // 95010: the one-to-one project's own Ticket. 95011: the Ticket of another project that is linked one-to-one.
      await ticketOf('95010','n02one');await ticketOf('95011','n02two');
      // Codex review 6, decided 2026-12-15: 95013 was merged into n02one's own Ticket 95010, and n02-create below read it
      // back as merged into its Ticket too. A Ticket that is a project's own stays that project's.
      await c.execute(sql.A01,['alias-95013','conn','95013','95010','merged']);
      // A create of n02m2 that was sent and is not confirmed: HubSpot answered it with 95004, and what was read back of it
      // is 95005 with 95006 merged into it.
      await insert(c,schema,'project_videos',{id:'video-n02m2',project_id:'n02m2',video_code:'v-n02m2'});
      await task('n02m2','n02lang','制作中',0);
      await c.execute(sql.L05,['n02-create','conn',null,'client',null,'n02m2','n02lang','aigc_origin','outbox_pending',null,'{}','[]',null,null,null,null]);
      const [created]=await c.execute(sql.J01,['n02-create','n02-create-key','create','{}',1,10]);
      await c.query("UPDATE hubspot_sync_jobs SET state='uncertain',dispatched_ms=5,attempts=1,result_code='REMOTE_OUTCOME_UNKNOWN',remote_object_id='95004' WHERE sequence_no=?",[created.insertId]);
      await c.query("UPDATE hubspot_object_links SET conflict_snapshot_json=? WHERE id='n02-create'",[JSON.stringify({remote:{id:'95005',properties:{hs_merged_object_ids:'95006;95013'}}})]);
      // Codex review 5: 95041 is listed too. It is the staged Ticket that 95006 was merged into (below), so it is the create's
      // Ticket by another of its IDs, and is told as such wherever it is listed.
      const listed=['95001','95003','95004','95005','95006','95010','95011','95012','95013','95041'];
      await putLedger(c,ledger('n02-one',{external_project_id:'95100',client_id:'client',project_id:'n02one',raw_snapshot_json:listing(listed)}));
      await putLedger(c,ledger('n02-two',{external_project_id:'95101',client_id:'client',project_id:'n02two',raw_snapshot_json:listing(['95011'])}));
      await putLedger(c,ledger('n02-free',{external_project_id:'95200',sync_state:'staging',raw_snapshot_json:listing(['95001','95030','95041'])}));
      // Tickets read from HubSpot under this customer that nobody has taken, each with the aliases intake gives it: 95004 is
      // the create's own; 95041 is not, but 95006 (the create's) was merged into it; 95020 has nothing to do with it.
      for(const id of ['95004','95041','95020']) {
        await c.execute(sql.L05,['stg-'+id,'conn',id,'client',null,null,null,'auto_intake','staging',null,JSON.stringify({properties:{subject:'Subject '+id}}),'[]',digest,1,null,null]);
        await c.execute(sql.A01,['alias-stg-'+id,'conn',id,'stg-'+id,'primary']);
      }
      await c.execute(sql.A01,['alias-stg-95006','conn','95006','stg-95041','merged']);
      const read=(who,settings=on)=>hubSpotPlatformSummary(c,who,['client'],true,settings,{intake:true});
      const row=(summary,id)=>{const l=summary.projectLinks.find(x=>x.id===id);return l && [l.ticketCount,l.ticketIds,l.ticketsElsewhere ?? 0,l.pendingTicketIds,l.pendingElsewhere ?? 0];};
      const staged=summary=>summary.links.filter(l=>l.id.startsWith('stg-')).map(l=>l.ticketId);
      const mine=await read(pm);
      // The PM of the one-to-one project: its own Ticket, the other one-to-one project's (as before this round) and the one
      // that is nobody's are named; the five of the projects linked many-to-one are counted.
      assert.deepEqual(row(mine,'n02-one'),[10,['95010','95011','95012','95013'],6,['95011','95012'],6]);
      // Its own Ticket is in its Ticket links as well, for its PM and for the Sales who signs it off (delivery only).
      assert.ok(mine.links.some(l=>l.ticketId==='95010'),'the Ticket link of n02one is listed');
      const delivered=await hubSpotPlatformSummary(c,signsOff,['client'],false,on,{intake:false,delivery:true});
      assert.ok(delivered.links.some(l=>l.ticketId==='95010'),'and Sales sees it as before');
      assert.equal(row(mine,'n02-two'),undefined,'another PM\'s one-to-one Project is not in this summary');
      assert.deepEqual(row(mine,'n02-shared'),[2,[],0,[],0]);
      assert.deepEqual(row(mine,'n02-free'),[3,[],0,[],0],'while projects can be linked an unlinked Project sends no Ticket ID');
      assert.deepEqual(staged(mine),['95020']);
      const sent=JSON.stringify([mine.projectLinks.filter(l=>l.id.startsWith('n02-')),mine.links.filter(l=>l.id.startsWith('stg-'))]);
      for(const hidden of ['95001','95003','95004','95005','95006','95041','n02m1','n02m2']) assert.ok(!sent.includes(hidden),hidden);
      // What blocks the one-to-one project is unchanged: every listed Ticket that is not its own.
      const [[oneToOne]]=await c.query("SELECT * FROM hubspot_project_links WHERE id='n02-one'");
      assert.deepEqual(await pendingProjectTickets(c,oneToOne),['95001','95003','95004','95005','95006','95011','95012','95041']);
      // Sales of that project is told the same, and no more.
      assert.deepEqual(row(await read(signsOff),'n02-one'),[10,['95010','95011','95012','95013'],6,['95011','95012'],6]);
      // Linking switched off after projects were linked: the links are still there, and so is what is not named.
      const off=await read(pm,{...on,sharedBindingEnabled:false});
      assert.deepEqual(row(off,'n02-one'),[10,['95010','95011','95012','95013'],6,['95011','95012'],6]);
      assert.deepEqual(row(off,'n02-free'),[3,['95030'],2,[],0],'the unlinked Project sends its Ticket IDs as before, less those of a linked project and its create');
      assert.deepEqual(row(off,'n02-shared'),[2,[],0,[],0]);
      assert.deepEqual(staged(off),['95020']);
      // Codex review 4: releasing the one-to-one Project's Tickets. All that blocks the project is released (95004 is held by
      // the create HubSpot answered with it); the answer names only what the summary names.
      await c.query('SAVEPOINT n02_release');
      const same={transaction:work=>work(c)};
      const released=await releaseExistingTickets(pm,'n02-one',{revision:Number(oneToOne.revision)},same);
      assert.deepEqual(released,{linkId:'n02-one',revision:Number(oneToOne.revision)+1,released:['95011','95012'],releasedElsewhere:5});
      for(const hidden of ['95001','95003','95005','95006','95041','n02m1','n02m2']) assert.ok(!JSON.stringify(released).includes(hidden),hidden);
      const [[afterRelease]]=await c.query("SELECT released_ticket_ids FROM hubspot_project_links WHERE id='n02-one'");
      assert.deepEqual(JSON.parse(afterRelease.released_ticket_ids),['95001','95003','95005','95006','95011','95012','95041']);
      assert.deepEqual(row(await read(pm),'n02-one'),[10,['95010','95011','95012','95013'],6,[],1],'only 95004 still waits, counted');
      await c.query('ROLLBACK TO SAVEPOINT n02_release');
      // Codex review 4: a create of a project linked many-to-one that was sent and knows nothing of its Ticket yet. A Ticket
      // nobody in AIGC owns (95012, 95030) may be that one: counted as not settled. Owned ones are told as before.
      await insert(c,schema,'project_videos',{id:'video-n02m1',project_id:'n02m1',video_code:'v-n02m1'});
      await task('n02m1','n02lang1','制作中',1);
      await c.execute(sql.L05,['n02-unknown','conn',null,'client',null,'n02m1','n02lang1','aigc_origin','outbox_pending',null,'{}','[]',null,null,null,null]);
      const [unknownJob]=await c.execute(sql.J01,['n02-unknown','n02-unknown-key','create','{}',1,10]);
      await c.query("UPDATE hubspot_sync_jobs SET state='uncertain',dispatched_ms=5,attempts=1,result_code='REMOTE_OUTCOME_UNKNOWN' WHERE sequence_no=?",[unknownJob.insertId]);
      const settling=(summary,id)=>{const l=summary.projectLinks.find(x=>x.id===id);return [l.ticketIds,l.ticketsElsewhere ?? 0,l.ticketsUnsettled ?? 0,l.pendingTicketIds,l.pendingElsewhere ?? 0,l.pendingUnsettled ?? 0];};
      assert.deepEqual(settling(await read(pm),'n02-one'),[['95010','95011','95013'],6,1,['95011'],6,1]);
      assert.deepEqual(settling(await read(pm,{...on,sharedBindingEnabled:false}),'n02-free'),[[],2,1,[],0,0]);
      await c.query("DELETE FROM hubspot_sync_jobs WHERE link_id='n02-unknown'");await c.query("DELETE FROM hubspot_object_links WHERE id='n02-unknown'");
      assert.deepEqual(settling(await read(pm),'n02-one'),[['95010','95011','95012','95013'],6,0,['95011','95012'],6,0]);
      // Codex review 5: the candidates name none of the create's Ticket either, by any of its IDs.
      // The candidates are read only for the configured connection (its portal and Ticket pipeline), as every write is.
      const [[identity]]=await c.query('SELECT portal_id,pipeline_id FROM hubspot_connections WHERE singleton=1');
      const offeredFree=(await projectCandidates(pm,{clientId:'client',id:'95200'},{db:same,config:{...on,portalId:identity.portal_id,pipelineId:identity.pipeline_id}})).candidates;
      assert.deepEqual(offeredFree.map(x=>[x.id,x.ticketCount,x.ticketIds,x.ticketsElsewhere]),[['n02-free',3,['95030'],2]]);
      // Codex review 7 (N02-B): the create of n02m2 is to be reviewed, and the Ticket it received or read back is n02one's
      // own (decided 2026-12-15: a Ticket attached to a project stays that project's). The PM of n02m2 cannot see n02one:
      // the diff of the create and its writes in flight say that the Ticket is another project's, and give neither its
      // number nor its content. The real reconciliation claims nothing: the Ticket stays n02one's.
      {
        await c.query('SAVEPOINT n02_conflict');
        const pm2={email:'pm2@example.test',role:'project',guards:[]};
        const [[portal]]=await c.query('SELECT portal_id,pipeline_id FROM hubspot_connections WHERE singleton=1');
        const config={...on,portalId:portal.portal_id,pipelineId:portal.pipeline_id,ownerEmails:{'77':'pm2@example.test'}};
        const service={config,db:same,read:async()=>{throw Error('HubSpot is not read here');}};
        const ticket=(id,merged,extra={})=>({id,portalId:portal.portal_id,archived:false,primaryCompanyId:'456',projectIds:['95000'],
          properties:{subject:'A title',content:'A content',hs_pipeline:portal.pipeline_id,service_type:'video_generation',hs_merged_object_ids:merged,...extra}});
        const review=async snapshot=>{
          await c.query("UPDATE hubspot_object_links SET sync_state='pending_review',conflict_snapshot_json=? WHERE id='n02-create'",[JSON.stringify({remote:snapshot,writeResult:'REMOTE_OUTCOME_UNKNOWN',writeOnly:true})]);
          return diffTicket(pm2,'n02-create',service);
        };
        const said=answer=>JSON.stringify({...answer,baseHash:'',remoteHash:''});
        for(const [snapshot,how] of [[ticket('95010',''),'by its own ID'],[ticket('95013',''),'by the ID merged into it'],[ticket('95020','95013'),'only in what was read back of it']]) {
          const diff=await review(snapshot);
          assert.deepEqual([diff.heldElsewhere,diff.remote,diff.base,diff.actions],['hidden',{},{},[]],how);
          for(const hidden of ['A title','A content','95010','95013']) assert.ok(!said(diff).includes(hidden),how+': '+hidden);
        }
        // A Ticket that no project or request holds (95006 is a staged one's) is shown as before.
        const free=await review(ticket('95005','95006'));
        assert.deepEqual([free.heldElsewhere,free.remote.subject],[undefined,'A title']);
        for(const received of ['95010','95013']) {
          await c.query("UPDATE hubspot_sync_jobs SET remote_object_id=? WHERE link_id='n02-create'",[received]);
          const inFlight=await uncertainJobs(pm2,'n02-create',{config,db:same});
          assert.deepEqual([inFlight.heldElsewhere,inFlight.items.map(item=>[item.operation,item.remoteObjectId,item.heldElsewhere])],['hidden',[['create',null,'hidden']]],received);
          assert.ok(!JSON.stringify(inFlight).includes(received),received);
        }
        await c.query("UPDATE hubspot_sync_jobs SET remote_object_id='95004' WHERE link_id='n02-create'");
        assert.deepEqual((await uncertainJobs(pm2,'n02-create',{config,db:same})).items.map(item=>[item.remoteObjectId,item.heldElsewhere]),[['95004',undefined]],'a staged Ticket is not another project\'s');
        // HubSpot finds the create's Ticket by its key: it is 95010 (95013 merged into it), which n02one holds.
        await c.query("UPDATE hubspot_sync_jobs SET remote_object_id='95010',payload_json=? WHERE link_id='n02-create'",[JSON.stringify({requestId:'task:n02lang',target:{companyId:'456',externalProjectId:'95000'}})]);
        await c.query("UPDATE hubspot_object_links SET head_sequence_no=(SELECT sequence_no FROM hubspot_sync_jobs WHERE link_id='n02-create') WHERE id='n02-create'");
        const found=id=>({findByRequestId:async requestId=>[ticket(id,id==='95010'?'95013':'',{aigc_origin_key:requestId,hubspot_owner_id:'77'})]});
        assert.deepEqual(await reconcileLink({db:same,config,transport:found('95010')},'n02-create',async()=>{}),{reconciled:0});
        const [aliases]=await c.query("SELECT external_object_id,link_id FROM hubspot_object_aliases WHERE external_object_id IN ('95010','95013') ORDER BY external_object_id");
        assert.deepEqual(aliases.map(row=>[row.external_object_id,row.link_id]),[['95010','95010'],['95013','95010']],'the Ticket stays n02one\'s');
        const [[job]]=await c.query("SELECT state,result_code,remote_object_id FROM hubspot_sync_jobs WHERE link_id='n02-create'");
        assert.deepEqual([job.state,job.result_code,job.remote_object_id],['uncertain','REMOTE_OUTCOME_UNKNOWN','95010'],'the create is still not confirmed');
        const [[createLink]]=await c.query("SELECT sync_state,external_object_id FROM hubspot_object_links WHERE id='n02-create'");
        assert.deepEqual([createLink.sync_state,createLink.external_object_id],['pending_review',null]);
        const after=await uncertainJobs(pm2,'n02-create',{config,db:same});
        assert.deepEqual([after.heldElsewhere,after.items.map(item=>[item.operation,item.remoteObjectId])],['hidden',[['create',null]]],'what the PM of n02m2 reads next');
        // The same reconciliation for a Ticket nobody holds does claim it: what stopped it above is whose 95010 is.
        await c.query("UPDATE hubspot_sync_jobs SET remote_object_id='95021' WHERE link_id='n02-create'");
        assert.deepEqual(await reconcileLink({db:same,config,transport:found('95021')},'n02-create',async()=>{}),{reconciled:1});
        await c.query('ROLLBACK TO SAVEPOINT n02_conflict');
      }
      // Once the create is settled and its Ticket recorded, the Ticket is the project's by its link, and still not named.
      await c.query("DELETE FROM hubspot_sync_jobs WHERE link_id='n02-create'");
      await c.query("UPDATE hubspot_object_links SET external_object_id='95005',conflict_snapshot_json=NULL,sync_state='synced' WHERE id='n02-create'");
      await c.execute(sql.A01,['alias-95005','conn','95005','n02-create','primary']);
      const later=await read(pm);
      assert.deepEqual(row(later,'n02-one'),[10,['95004','95006','95010','95011','95012','95013','95041'],3,['95004','95006','95011','95012','95041'],3],'95004, 95006 and 95041 are nobody\'s now: the create ended on 95005');
      assert.deepEqual(staged(later),['95004','95020','95041'],'a staged Ticket is held back only while a create that knows it, by any of its IDs, is being confirmed');
    }
  } finally {await c.rollback();}
}

async function verifyTicketUpdates(c,latest) {
  await c.beginTransaction();
  try {
    const schema=schemaForVersion(latest),id='start-link',day='2026-12-14';
    const [[conn]]=await c.execute(sql.C01);
    await c.execute("UPDATE hubspot_connections SET mode='controlled_bidirectional',outbound_milestones=1 WHERE id=?",[conn.id]);
    const config={portalId:conn.portal_id,pipelineId:conn.pipeline_id,ticketUpdateEnabled:true};
    await addProject(c,schema,'start-project');
    await insert(c,schema,'project_videos',{id:'start-video',project_id:'start-project',video_code:'start-v1'});
    await insert(c,schema,'language_projects',{id:'start-task',project_id:'start-project',video_id:'start-video',language:'English',language_code:'en-US',
      status:'制作中',editor_email:'production@example.test',reviewer_email:'quality@example.test',production_start_date:day});
    const before={id:'9211',portalId:conn.portal_id,archived:false,primaryCompanyId:'456',properties:{hs_pipeline:conn.pipeline_id,
      hs_pipeline_stage:'4243065534',service_type:'video_generation',aigc_start_date:null,hs_lastmodifieddate:boundAt}};
    await c.execute(sql.L05,[id,conn.id,before.id,'client',null,'start-project','start-task','manual_bind','synced',null,JSON.stringify(before),'[]',digest,Date.parse(boundAt),null,null]);
    await c.execute(sql.A01,['start-alias',conn.id,before.id,id,'primary']);
    const link=async()=> (await c.execute(sql.L02,[id]))[0][0];
    const jobs=async()=> (await c.query('SELECT * FROM hubspot_sync_jobs WHERE link_id=? ORDER BY sequence_no',[id]))[0];
    const offered=async(exclude=[],allow=[],after='')=>{
      const allowed=JSON.stringify(allow);
      return (await c.execute(projectSql.P105,[conn.id,config.pipelineId,allowed,allowed,JSON.stringify(exclude),after]))[0].some(row=>row.id===id);
    };
    assert.equal(await offered(),true);
    assert.equal(await offered([id]),false);
    assert.equal(await offered([],['other']),false);
    assert.equal(await offered([],['start-project'],id),true,'wrap at end of scan');
    await c.execute("UPDATE language_projects SET production_start_date=NULL WHERE id='start-task'");
    assert.equal(await offered(),false);
    await c.execute("UPDATE language_projects SET production_start_date=? WHERE id='start-task'",[day]);
    await c.execute("UPDATE hubspot_object_links SET binding_mode='aigc_origin',external_object_id=NULL WHERE id=?",[id]);
    assert.equal(await offered(),false);
    await c.execute("UPDATE hubspot_object_links SET binding_mode='manual_bind',external_object_id=?,sync_state='pending_review' WHERE id=?",[before.id,id]);
    assert.equal(await offered(),false);
    await c.execute("UPDATE hubspot_object_links SET sync_state='outbox_pending' WHERE id=?",[id]);
    assert.equal(await offered(),true);
    await c.execute("UPDATE hubspot_object_links SET sync_state='synced' WHERE id=?",[id]);
    const snapshot=props=>c.execute('UPDATE hubspot_object_links SET raw_snapshot_json=? WHERE id=?',
      [JSON.stringify({...before,properties:{...before.properties,...props}}),id]);
    for(const [stage,hs_pipeline_stage] of Object.entries(hubspotStageIds)){
      await snapshot({hs_pipeline_stage});
      assert.equal(await offered(),!['Draft','Rework','On Hold','Completed'].includes(stage),stage);
    }
    for(const props of [{hs_pipeline_stage:'unknown'},{hs_pipeline:'other'},{service_type:'other'}]){
      await snapshot(props);
      assert.equal(await offered(),false);
    }
    for(const aigc_start_date of [undefined,'',null]){
      await snapshot({aigc_start_date});
      assert.equal(await offered(),true);
    }
    for(const flag of ['merged_collision','external_hold','external_rework','ownership_changed','unknown_stage','remote_ticket_missing']){
      await c.execute('UPDATE hubspot_object_links SET intake_flags_json=? WHERE id=?',[JSON.stringify([flag]),id]);
      assert.equal(await offered(),false,flag);
    }
    await c.execute("UPDATE hubspot_object_links SET intake_flags_json='[]' WHERE id=?",[id]);
    await c.execute("UPDATE hubspot_object_links SET raw_snapshot_json=JSON_SET(raw_snapshot_json,'$.properties.aigc_start_date',?) WHERE id=?",[day,id]);
    assert.equal(await offered(),false);
    await c.execute("UPDATE hubspot_object_links SET raw_snapshot_json=? WHERE id=?",[JSON.stringify(before),id]);
    const old=await enqueueHubSpotStartDate(c,config,id);
    assert.equal(await offered(),false);
    assert.ok(old.queued>0);
    assert.equal(Number((await link()).head_sequence_no),old.queued);
    await c.execute(sql.J06,[id]);
    await advanceHubSpotHead(c,await link());
    assert.equal((await link()).head_sequence_no,null);
    assert.deepEqual((await jobs()).map(j=>[Number(j.sequence_no),j.state,j.dispatched_ms]),[[old.queued,'superseded',null]]);
    const first=await enqueueHubSpotStartDate(c,config,id);
    assert.ok(first.queued>old.queued);
    assert.ok(first.queued>0);
    assert.deepEqual(await enqueueHubSpotStartDate(c,config,id),first);
    const properties={aigc_start_date:day+'T00:00:00.000Z'};
    assert.deepEqual((await jobs()).map(j=>[Number(j.sequence_no),j.operation,j.state,j.idempotency_key,JSON.parse(j.payload_json)]),
      [[first.queued,'update','pending','start:start-task:'+day,{properties,projectId:'start-project',languageProjectId:'start-task',before}]]);
    const close=await enqueueHubSpotCompletion(c,config,id,'receipt',{actualCompletionDate:day,acceptanceStatus:'Accepted'});
    assert.ok(close>first.queued);
    assert.equal(Number((await link()).head_sequence_no),first.queued);
    const after={...before,properties:{...before.properties,...properties,hs_lastmodifieddate:'2026-12-15T00:00:00.000Z'}};
    await c.query("UPDATE hubspot_sync_jobs SET state='applied',attempts=1,dispatched_ms=10,result_code='APPLIED_VERIFIED' WHERE sequence_no=?",[first.queued]);
    const original=await link();
    await updateHubSpotLink(c,original,{raw_snapshot_json:JSON.stringify(after)});
    await advanceHubSpotHead(c,original);
    const fresh=await link();
    assert.equal(Number(fresh.revision),Number(original.revision)+1);
    assert.equal(Number(fresh.head_sequence_no),close);
    await resumeQueuedJobsAfterReview(c,id,Number(fresh.revision),after);
    const [,patch]=await jobs();
    assert.deepEqual([patch.operation,patch.state,Number(patch.expected_revision),JSON.parse(patch.payload_json).before],['patch','pending',Number(fresh.revision),after]);

    const supersede=async(linkId,key,op)=>{
      const [{insertId}]=await c.execute(sql.J01,[linkId,key,op,'{}',1,10]);
      await c.execute("UPDATE hubspot_sync_jobs SET state='superseded' WHERE sequence_no=?",[insertId]);
      return insertId;
    };
    const target=await supersede(id,'withdraw','update'),otherPatch=await supersede(id,'old-close','patch'),otherLink=await supersede('ticket','other-start','update');
    const remove=async seq=>(await c.execute(sql.J15,[seq,id]))[0].affectedRows;
    for(const seq of [first.queued,otherPatch,otherLink]) assert.equal(await remove(seq),0);
    assert.equal(await remove(target),1);
    assert.equal(await remove(target),0);
    assert.deepEqual((await jobs()).map(j=>[Number(j.sequence_no),j.state]),[[first.queued,'applied'],[close,'pending'],[otherPatch,'superseded']]);
    assert.equal(Number((await c.execute(sql.J02,['ticket','other-start']))[0][0].sequence_no),otherLink);
  } finally {await c.rollback();}
}

async function rehearsal({c,assertOwned,loopback,nativeDump,nativeImport}) {
  await assertOwned(c);
  const suffix=randomBytes(8).toString('hex');
  const db='hs_src_'+suffix, target='hs_dst_'+suffix, user='hs_dml_'+suffix, password=randomBytes(32).toString('hex');
  const old='0013', latest=currentSchemaVersion;
  for(const schema of [db,target]) await c.query('CREATE DATABASE '+schema+' CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin');
  await c.query('USE '+db);
  const migrations=await readMigrations(), base=migrations.filter(m=>m.version<=old), delta=migrations.find(m=>m.version==='0014'), projectIntake=migrations.find(m=>m.version==='0015'), aigcOrigin=migrations.find(m=>m.version==='0016');
  assert.equal(projectIntake.statements.length,2);
  assert.equal(aigcOrigin.statements.length,4);
  assert.equal(base.at(-1).digest,'9b34a55fe093a0658dc88462c259509507199fea9a31fff01d62b1f2f59f1457');
  assert.equal(delta.statements.length,7);
  await installBase(c,base);
  const legacy=schemaForVersion(old);
  await seed(c,legacy);await seedReview(c,legacy);
  await verifySchema(c,old);const oldTriggers=await triggers(c);
  assert.equal(oldTriggers.length,76);
  assert.equal(Object.keys(legacy.tables).length,81);
  const counts=await tableSnapshot(c);
  assert.equal(Object.keys(counts).length,83);
  // First upgrade goes through the production migration runner and its ledger.
  await runMigrations(c);await runMigrations(c);
  const now=await tableSnapshot(c);
  for(const name of Object.keys(legacy.tables)) assert.deepEqual(now[name],counts[name],name);
  // Round 7A (design §3.6): 0022 adds hubspot_link_operations. Round 10: 0023 adds an index only.
  assert.equal(Object.keys(now).length,94);
  assert.equal(Object.keys(schemaForVersion(latest).tables).length,92);
  assert.deepEqual(await triggers(c),oldTriggers);

  await c.query("CREATE USER '"+user+"'@'%' IDENTIFIED BY ?",[password]);
  await c.query("GRANT SELECT,INSERT,UPDATE,DELETE ON "+db+".* TO '"+user+"'@'%'");
  const options={...loopback,user,password,database:db,decimalNumbers:true};
  const pressure=await measurePressure(c,options);
  await c.execute(sql.C02,['conn','fixture','pipeline','{}']);
  const app=new MySqlDatabase({...options,connectionLimit:3,maxPreparedStatements:128});
  let waitMs,plans;
  try {
    // Use the actual driver's 2-second timeout, confirm no callback can commit after timeout.
    await c.query("SELECT GET_LOCK(CONCAT(DATABASE(),':lifewood-batch'),0)");
    const registered=()=>app.transaction(raw=>raw.execute(sql.E01,['e','conn','ticket','delivery',digest,1,1]),2);
    const start=performance.now();
    try {
      const response=await acknowledgeWebhookReceipts(app,{portalId:'fixture'},'pipeline',[{key:'delivery',objectId:'ticket',hash:digest}]);
      assert.equal(response.status,503);
      assert.equal(response.headers.get('retry-after'),'2');
    }
    finally {waitMs=Math.round(performance.now()-start);await c.query("DO RELEASE_LOCK(CONCAT(DATABASE(),':lifewood-batch'))");}
    assert.ok(waitMs>=1850&&waitMs<=3200,`measured lock wait ${waitMs} ms`);
    assert.equal(await checks(c,'hubspot_webhook_events'),0);
    const outcomes=await Promise.allSettled([registered(),registered()]);
    assert.equal(outcomes.filter(item=>item.status==='fulfilled').length,1);
    assert.equal(outcomes.find(item=>item.status==='rejected').reason.code,'ER_DUP_ENTRY');
    assert.equal(await checks(c,'hubspot_webhook_events'),1);
    assert.deepEqual((await c.execute(sql.E02,['conn','delivery']))[0][0].payload_hash,digest);

    const bind=async(raw,id,project,task)=>{
      await raw.execute(sql.L05,linkArgs(id,project,task));
      await raw.execute(sql.A01,['alias-'+id,'conn',id,id,'primary']);
    };
    await app.transaction(raw=>bind(raw,'ticket','project','task'));
    // 2026-12-09 production incident: the S5 candidate queries compared a utf8mb4_bin JSON value with a literal in the app
    // connection's utf8mb4_0900_bin collation, failing every sync run while S5 was on (even with no rows). Run them through
    // the real driver.
    await app.transaction(async raw=>{await raw.query(projectSql.P26);await raw.query(projectSql.P46,['project']);});
    // Keep deliberate invariant violations in a transaction that always rolls back.
    await c.beginTransaction();
    try{
      await bind(c,'whole','project',null);
      await assert.rejects(verifyHubSpotRelationships(c),/whole-project overlap: project/);
      await assert.rejects(bind(c,'whole2','project',null),{code:'ER_DUP_ENTRY'});
    }finally{await c.rollback();}
    await c.beginTransaction();
    try {
      const [{insertId}]=await c.execute(sql.J01,['ticket','fixture','patch','{}',1,0]);
      await c.execute(sql.L11,[insertId,'synced','ticket',null]);
      await assert.rejects(verifyHubSpotRelationships(c),/synced head: ticket/);
      await c.execute(sql.L11,[null,'synced','ticket',insertId]);
      await assert.rejects(verifyHubSpotRelationships(c),/unresolved head: ticket/);
      await c.execute(sql.L11,[insertId,'outbox_pending','ticket',null]);
      await verifyHubSpotRelationships(c);
      await c.execute(sql.T02,['ticket','2026-12-05']);
      await c.execute(sql.R01,['rcpt-explain','hubspot.diff.resolve','project@example.test','r','{}','2026-12-05T00:00:00Z']);
      plans={};
      for (const [id,values] of Object.entries({L01:['conn','ticket','ticket'],J02:['ticket','fixture'],J03:['conn',1,1],E02:['conn','delivery'],R02:['hubspot.diff.resolve','project@example.test','r'],T01:['ticket']})) {
        const [rows]=await c.execute('EXPLAIN FORMAT=JSON '+sql[id],values);
        plans[id]=JSON.parse(rows[0].EXPLAIN);
        const tableNodes=[];
        const visit=node=>{
          if(!node || typeof node!=='object')return;
          if(node.table_name)tableNodes.push(node);
          for(const child of Object.values(node))visit(child);
        };
        visit(plans[id]);
        const keys={L01:'uq_hs_alias',J02:'uq_hs_job',J03:'PRIMARY',E02:'uq_hs_delivery',R02:'uq_hs_action_receipt',T01:'PRIMARY'};
        assert.ok(tableNodes.some(node=>node.key===keys[id] &&
          ['const','eq_ref','ref'].includes(node.access_type)),id+' requires an indexed point lookup');
      }
    } finally {await c.rollback();}
    // Commit one record per integration table. Both aliases and an unresolved queue head survive recovery.
    await app.transaction(async raw=>{
      await raw.execute(sql.A01,['merged','conn','merged-ticket','ticket','merged']);
      const [{insertId}]=await raw.execute(sql.J01,['ticket','real-receipt','patch','{}',1,10]);
      await raw.execute(sql.L11,[insertId,'outbox_pending','ticket',null]);
      await raw.execute(sql.T02,['retired-ticket','2026-12-05']);
      await raw.execute(sql.R01,['rcpt-committed','hubspot.diff.resolve','project@example.test','r','{}','2026-12-05T00:00:00Z']);
    });
  } finally {await app.close();}
  // 2026-12-10 deploy blocker: a shared company has no customer by design and must pass the mapping-reference invariant,
  // while a customer row pointing to a missing customer is still caught.
  await c.query("INSERT INTO hubspot_company_clients(company_id,connection_id,kind,client_id,outbound_primary,source,created_by,created_at) VALUES('341576835801','conn','shared',NULL,0,'settings','project@example.test','2026-12-09T00:00:00Z')");
  await verifyHubSpotRelationships(c,latest);
  await c.beginTransaction();
  try {
    await c.query("INSERT INTO hubspot_company_clients(company_id,connection_id,kind,client_id,outbound_primary,source,created_by,created_at) VALUES('999','conn','customer','gone-client',0,'settings','project@example.test','2026-12-09T00:00:00Z')");
    await assert.rejects(verifyHubSpotRelationships(c,latest),/company mapping references: 999/);
  } finally {await c.rollback();}
  // Iteration A (2026-12-10): MySQL evaluates SET left to right, so the progress-report fallback must read the previous status.
  await c.beginTransaction();
  try {
    const report=async(status,start)=>{
      await c.query("UPDATE language_projects SET status=?,production_start_date=? WHERE id='task'",[status,start]);
      await c.execute(PROGRESS_ENTERS_PRODUCTION_SQL,['2026-12-10','2026-12-10T08:00:00Z','task']);
      const [[row]]=await c.query("SELECT status,production_start_date d FROM language_projects WHERE id='task'");
      return [row.status,row.d];
    };
    assert.deepEqual(await report('待制作',null),['制作中','2026-12-10']);
    assert.deepEqual(await report('待制作','2026-12-01'),['制作中','2026-12-01']);
    assert.deepEqual(await report('制作中',null),['制作中',null]);
  } finally {await c.rollback();}
  // Iteration A+ (2026-12-11): the PM's HubSpot queue on real MySQL. Closed Projects are left out before the limit of 200,
  // so they never crowd out a Project that waits; the ignored list is read and counted on its own; each list is in ID order.
  await c.beginTransaction();
  try {
    const [[conn]]=await c.query('SELECT id FROM hubspot_connections LIMIT 1');
    const n=i=>String(i).padStart(3,'0'),rows=[];
    const add=(id,state,flags,raw={},extra={})=>rows.push({id,connection_id:conn.id,external_project_id:String(7001+rows.length),origin:'hubspot',
      sync_state:state,raw_snapshot_json:JSON.stringify({id:String(7001+rows.length),archived:false,...raw}),intake_flags_json:JSON.stringify(flags),...extra});
    // 210 closed rows sort before everything else: cancelled, completed, gone and archived, staged or under legacy review.
    for(let i=0;i<210;i++) add('q-a-closed-'+n(i),i%5===4?'pending_review':'staging',
      [['external_cancelled'],['external_completed'],['remote_project_missing'],[],['legacy_ticket_intake','external_cancelled']][i%5],i%5===3?{archived:true}:{});
    for(let i=0;i<205;i++) add('q-b-wait-'+n(i),'staging',i%2?['missing_company']:['missing_due_date','default_region_assumed']);
    // An open legacy review sorts into the middle of the waiting rows; a closed one right next to it does not count.
    add('q-b-wait-050-review','pending_review',['legacy_ticket_intake']);
    add('q-b-wait-050-review-closed','pending_review',['legacy_ticket_intake','external_completed']);
    for(let i=0;i<203;i++) add('q-d-aside-'+n(i),'history_only',['missing_company','dismissed_in_aigc'],{},{conflict_snapshot_json:JSON.stringify({dismissed:{reason:'r'+i,by:'pm@example.test',at:'2026-12-11T00:00:00Z'}})});
    add('q-e-legacy-history','history_only',[]);
    add('q-f-recycled','paused_recycled',[]);
    // Stored in an order unrelated to the IDs, so the order of the result is the statement's doing.
    const stored=rows.map((row,i)=>[row,(i*7919)%rows.length]).sort((a,b)=>a[1]-b[1]).map(([row])=>row);
    assert.notDeepEqual(stored.map(row=>row.id),rows.map(row=>row.id));
    for(const row of stored) await c.query('INSERT INTO hubspot_project_links SET ?',row);
    const expected=[...Array.from({length:205},(_,i)=>'q-b-wait-'+n(i)),'q-b-wait-050-review'].sort();
    const [waiting]=await c.execute(projectSql.P11,[conn.id]);
    assert.equal(waiting.length,200);
    assert.deepEqual(waiting.map(row=>row.id),expected.slice(0,200),'the first 200 that wait, in ID order, the open review among them; no closed row uses a slot');
    assert.equal(waiting[51].id,'q-b-wait-050-review');
    const [aside]=await c.execute(projectSql.P66,[conn.id]);
    assert.deepEqual(aside.map(row=>row.id),Array.from({length:200},(_,i)=>'q-d-aside-'+n(i)));
    // The ignored list continues after the last ID of a page, so the 201st to 203rd are reachable too.
    const [next]=await c.execute(projectSql.P68,[conn.id,aside.at(-1).id]);
    assert.deepEqual(next.map(row=>row.id),['q-d-aside-200','q-d-aside-201','q-d-aside-202']);
    assert.deepEqual((await c.execute(projectSql.P68,[conn.id,'q-d-aside-202']))[0],[]);
    const [[counts]]=await c.execute(projectSql.P67,[conn.id,conn.id]);
    assert.deepEqual([Number(counts.waiting),Number(counts.dismissed)],[206,203],'full counts: 205 staged + 1 open legacy review; 203 set aside');
    // A row with a customer, a request or a project is in neither list nor count, whatever its state and flags say.
    await c.query("UPDATE hubspot_project_links SET sync_state='staging',intake_flags_json='[]' WHERE id='q-e-legacy-history'");
    const [[after]]=await c.execute(projectSql.P67,[conn.id,conn.id]);
    assert.equal(Number(after.waiting),207);
    await c.query("UPDATE hubspot_project_links SET sync_state='pending_review',request_id='some-request' WHERE id='q-e-legacy-history'");
    assert.equal(Number((await c.execute(projectSql.P67,[conn.id,conn.id]))[0][0].waiting),206,'a review that has a request is not part of the unlinked queue');
    const [[other]]=await c.execute(projectSql.P67,['no-such-connection','no-such-connection']);
    assert.deepEqual([Number(other.waiting),Number(other.dismissed)],[0,0]);
  } finally {await c.rollback();}
  // The existing Ticket belongs to project/task. Use a separate project for the shared ledger.
  await addProject(c,schemaForVersion(latest),'bound');
  await verifyBindingShapes(c);
  await verifyBindingRelationships(c,latest);
  await verifyProjectScopes(c,latest);
  await verifySharedLifecycle(c,latest);
  await putLedger(c,shared('shared',{...pendingClose,...closeRequest,baseline_ticket_ids:'["101"]'}));
  await putBinding(c,binding('bound','shared',{auto_ticket:1}));
  await verifyScopeSnapshots(c,latest,options);
  await verifyBindingApi(c,latest,options);
  await verifyLinkOperations(c,latest,options);
  // The fixture normally uses utf8mb4_bin. Rehearse JSON comparisons under the application session collation.
  await c.query('SET NAMES utf8mb4 COLLATE utf8mb4_0900_bin');
  try {
    assert.equal((await c.query('SELECT @@collation_connection AS collation_name'))[0][0].collation_name,'utf8mb4_0900_bin');
    await verifySharedTickets(c,latest);
    await verifyTicketUpdates(c,latest);
  } finally {await c.query('SET NAMES utf8mb4 COLLATE utf8mb4_bin');}
  await verifySchema(c,latest);await assertOwned(c);
  const source=await tableSnapshot(c), dump=await nativeDump(db);
  assert.equal(source.hubspot_project_links[0],1);
  assert.equal(source.hubspot_project_bindings[0],1);
  assert.ok(Buffer.isBuffer(dump)&&dump.length>1024);
  assert.doesNotMatch(dump.toString('utf8'),/^\s*(?:USE\s|CREATE DATABASE\s|DROP DATABASE\s)/im);
  await c.changeUser({database:target});
  assert.deepEqual(await tableSnapshot(c),{});
  await nativeImport(target,dump);
  await verifySchema(c,latest);await verifyTriggers(c,migrations.flatMap(m=>m.statements));
  assert.deepEqual(await triggers(c),oldTriggers);
  assert.deepEqual(await tableSnapshot(c),source);
  const [history]=await c.query('SELECT version,sha256,completed FROM _lifewood_migrations ORDER BY version');
  assert.deepEqual(history.map(row=>[row.version,row.sha256,row.completed]),migrations.map(m=>[m.version,m.digest,1]));
  await rehearseUpgrades(c,migrations,suffix);
  return {mysql:'8.4.13',from:old,to:latest,tables:Object.keys(source).length,businessTables:Object.keys(schemaForVersion(latest).tables).length,
    triggers:oldTriggers.length,ddlParts:delta.statements.length,migrations:history,lockWaitMs:waitMs,
    pressure,plans,dumpBytes:dump.length,dumpSha256:sha(dump),sourceTargetMatched:true};
}

try {console.log(JSON.stringify(await withOwnedMysql(rehearsal)));}
catch (error) {console.error('HubSpot isolated rehearsal failed.',error.code??error.name,error.message);process.exitCode=1;}
