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
import {acknowledgeWebhookReceipts} from '../db/hubspot-webhook.ts';
import {MySqlDatabase} from '../db/mysql/driver.ts';
import {withOwnedMysql,tableSnapshot,triggers,seed,seedReview} from './share-review-restore-isolated.mjs';
import {measurePressure} from './hubspot-mysql-pressure.mjs';

const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const digest=Buffer.from(sha('owned webhook'),'hex');
const checks=async(c,table)=>Number((await c.query('SELECT COUNT(*) n FROM '+table))[0][0].n);
const linkArgs=(id,project=null,task=null)=>[id,'conn',id,'client',null,project,task,'manual_bind','synced',null,'{}','[]',digest,1,null,null];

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
  await c.query('CREATE TABLE _lifewood_migrations(version VARCHAR(40) PRIMARY KEY,sha256 CHAR(64) NOT NULL,completed BOOLEAN NOT NULL) ENGINE=InnoDB');
  await c.query('CREATE TABLE _lifewood_bootstrap(version VARCHAR(40) PRIMARY KEY,created_at VARCHAR(40) NOT NULL) ENGINE=InnoDB');
  await c.query("INSERT INTO _lifewood_bootstrap VALUES('0001','2026-12-05T00:00:00Z')");
  for(const migration of base) {
    for(const ddl of migration.statements) await c.query(ddl);
    await c.execute('INSERT INTO _lifewood_migrations VALUES(?,?,TRUE)',[migration.version,migration.digest]);
  }
  const legacy=schemaForVersion(old);
  await seed(c,legacy);await seedReview(c,legacy);
  await verifySchema(c,old);const oldTriggers=await triggers(c);
  assert.equal(oldTriggers.length,76);
  assert.equal(Object.keys(legacy.tables).length,81);
  const counts=await tableSnapshot(c);
  assert.equal(Object.keys(counts).length,83);
  // First upgrade goes through the production migration runner and its ledger.
  await c.query('ALTER TABLE _lifewood_migrations ALTER COLUMN completed SET DEFAULT FALSE');
  await runMigrations(c);await runMigrations(c);
  const now=await tableSnapshot(c);
  for(const name of Object.keys(legacy.tables)) assert.deepEqual(now[name],counts[name],name);
  assert.equal(Object.keys(now).length,92);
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
  await verifySchema(c,latest);await assertOwned(c);
  const source=await tableSnapshot(c), dump=await nativeDump(db);
  assert.ok(Buffer.isBuffer(dump)&&dump.length>1024);
  assert.doesNotMatch(dump.toString('utf8'),/^\s*(?:USE\s|CREATE DATABASE\s|DROP DATABASE\s)/im);
  await c.query('USE '+target);
  assert.deepEqual(await tableSnapshot(c),{});
  await nativeImport(target,dump);
  await verifySchema(c,latest);await verifyTriggers(c,migrations.flatMap(m=>m.statements));
  assert.deepEqual(await triggers(c),oldTriggers);
  assert.deepEqual(await tableSnapshot(c),source);
  const [history]=await c.query('SELECT version,sha256,completed FROM _lifewood_migrations ORDER BY version');
  assert.deepEqual(history.map(row=>[row.version,row.sha256,row.completed]),migrations.map(m=>[m.version,m.digest,1]));
  return {mysql:'8.4.13',from:old,to:latest,tables:91,businessTables:89,triggers:76,ddlParts:7,migrations:history,lockWaitMs:waitMs,
    pressure,plans,dumpBytes:dump.length,dumpSha256:sha(dump),sourceTargetMatched:true};
}

try {console.log(JSON.stringify(await withOwnedMysql(rehearsal)));}
catch (error) {console.error('HubSpot isolated rehearsal failed.',error.code??error.name,error.message);process.exitCode=1;}
