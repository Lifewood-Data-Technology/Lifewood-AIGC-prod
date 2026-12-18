import snapshot from "../../db/mysql/schema-contract.json" with {type:'json'};
import {currentSchemaVersion, migrationNames} from './migrations.mjs';
import {verifyHubSpotDefinitions, verifyHubSpotRelationships} from './verify-hubspot-schema.mjs';
import {verifyReviewDefinitions} from './verify-review-schema.mjs';
import {explorerIndexes, verifyExplorerIndexes} from './explorer-indexes.mjs';
// 0023 (round 10, Codex final review F05): one ascending, visible, non-unique key part on project_id, no prefix.
export async function verifyProjectIndex(c){
 const [rows]=await c.execute("SELECT SEQ_IN_INDEX seq,COLUMN_NAME col,NON_UNIQUE nonUnique,SUB_PART part,COLLATION coll,INDEX_TYPE kind,IS_VISIBLE visible FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='language_projects' AND INDEX_NAME='idx_language_projects_project' ORDER BY SEQ_IN_INDEX");
 if(rows.length!==1||Number(rows[0].seq)!==1||rows[0].col!=='project_id'||Number(rows[0].nonUnique)!==1||rows[0].part!==null||rows[0].coll!=='A'||rows[0].kind!=='BTREE'||rows[0].visible!=='YES')throw Error('Unexpected index shape: language_projects.idx_language_projects_project');
}
export function schemaForVersion(version=currentSchemaVersion) {
 if (!migrationNames.some(name => name.slice(0, 4) === version)) throw Error('Unknown schema version');
 const schema=structuredClone(snapshot);
 if (version < '0024') for (const name of ['rework_number', 'rework_reasons', 'rework_confirmed_email', 'rework_confirmed_at', 'rework_completed_at']) delete schema.tables.feedback.columns[name];
 // 0023 (round 10, Codex R08): the language versions of a project are read by project without a full scan.
 if (version < '0023') delete schema.tables.language_projects.indexes.idx_language_projects_project;
 if (version < '0022') delete schema.tables.hubspot_link_operations;
 if (version < '0021') {
  const checks=schema.tables.hubspot_sync_jobs.checkConstraints;
  delete checks.ck_hs_job_operation;
  checks.hubspot_sync_jobs_chk_6={name:'hubspot_sync_jobs_chk_6',value:"operation IN ('create','patch','note')"};
 }
 if (version < '0020') {
  delete schema.tables.hubspot_project_bindings;
  const projects=schema.tables.hubspot_project_links;
  for (const name of ['binding_model','baseline_ticket_ids','complete_requested_by','complete_request_json']) delete projects.columns[name];
  for (const name of ['ck_hs_project_baseline','ck_hs_project_close_req','ck_hs_project_model']) delete projects.checkConstraints[name];
 }
 if (version < '0019') delete schema.tables.language_projects.columns.production_start_date;
 if (version < '0018' && schema.tables.hubspot_project_links) {
  delete schema.tables.hubspot_company_clients;
  const projects=schema.tables.hubspot_project_links;
  for (const name of ['client_source','confirmed_company_id','planned_due_date']) delete projects.columns[name];
  delete projects.checkConstraints.ck_hs_project_confirmation;
 }
 if (version < '0017') for (const [table,name] of explorerIndexes) delete schema.tables[table].indexes[name];
 if (version < '0016' && schema.tables.hubspot_project_links) {
  const links=schema.tables.hubspot_object_links, projects=schema.tables.hubspot_project_links;
  delete links.checkConstraints.ck_hs_origin_target; delete links.checkConstraints.ck_hs_origin_owner;
  links.checkConstraints.hubspot_object_links_chk_2={name:'hubspot_object_links_chk_2',value:"external_object_id IS NOT NULL OR (binding_mode='aigc_origin' AND request_id IS NOT NULL)"};
  links.checkConstraints.hubspot_object_links_chk_6={name:'hubspot_object_links_chk_6',value:"binding_mode<>'aigc_origin' OR request_id IS NOT NULL"};
  links.mysqlGenerated.__uq_origin="IF(binding_mode='aigc_origin',UNHEX(SHA2(CAST(JSON_ARRAY(connection_id,request_id) AS CHAR CHARACTER SET utf8mb4),256)),NULL)";
  for (const name of Object.keys(projects.columns)) if (name.startsWith('op') || ['released_ticket_ids','base_request_revision','base_plan_version'].includes(name)) delete projects.columns[name];
  for (const name of Object.keys(projects.checkConstraints)) if (name.startsWith('ck_hs_project_op') || name==='ck_hs_project_released') delete projects.checkConstraints[name];
 }
 if (version < '0015' && schema.tables.hubspot_connections) {
  delete schema.tables.hubspot_project_links;
  delete schema.tables.hubspot_connections.columns.project_cursor_json;
  delete schema.tables.hubspot_connections.checkConstraints.ck_hs_project_cursor;
 }
 if (version < '0014') for (const name of Object.keys(schema.tables)) if (name.startsWith('hubspot_')) delete schema.tables[name];
 if (version < '0013') {
  for (const name of ['share_review_releases','share_review_comments','share_review_receipts']) delete schema.tables[name];
  const share = schema.tables.share_links;
  for (const name of ['scope_type','language_project_id','prefill_contact']) delete share.columns[name];
  delete share.indexes.idx_share_task;
  delete share.checkConstraints.share_review_scope;
  delete share.checkConstraints.share_review_prefill;
 }
 if(version<'0012'){
  delete schema.tables.deseret_project_links.columns.imported_video_ids;
  delete schema.tables.deseret_project_links.columns.pending_aspect_video_ids;
 }
 if(version<'0010')for(const name of ['deseret_production_archives','deseret_archive_files','deseret_package_sources','deseret_task_handovers'])delete schema.tables[name];
 if(version<'0009')for(const name of Object.keys(schema.tables))if(name.startsWith('deseret_'))delete schema.tables[name];
 if(version<'0008'&&schema.tables.direct_upload_sessions){delete schema.tables.direct_upload_sessions.columns.completion_source;delete schema.tables.direct_upload_sessions.checkConstraints.direct_upload_completion_source;}
 if(version<'0007')delete schema.tables.direct_upload_sessions;
 if(version<'0006'){delete schema.tables.admin_log_deletion_previews;delete schema.tables.admin_log_deletion_receipts;}
 if(version<'0005'){
  delete schema.tables.audit_request_metadata;
  delete schema.tables.audit_logs.columns.request_id;
  delete schema.tables.audit_logs.indexes.idx_audit_logs_request;
 }
 if(version<'0004'){
  delete schema.tables.clients.columns.created_by;
  delete schema.tables.clients.columns.creator_maintenance_active;
  delete schema.tables.projects.columns.deleted_at;
  for(const name of Object.keys(schema.tables))if(name.startsWith('business_deletion_'))delete schema.tables[name];
 }
 return schema;
}
// The DML-only Test runner has an administrator-precreated rates fixture (2026-09-29).
// It is not application data and is accepted only on the exact Test database after full shape comparison.
async function verifyKnownTestFixture(c, tables) {
 const fixture=tables.find(table=>table.TABLE_NAME==='mysql_test_rates_fixture');
 if(!fixture)return false;
 const [[identity]]=await c.query('SELECT DATABASE() AS database_name');
 if(identity.database_name!=='lifewood_aigc_test'&&!(process.env.LIFEWOOD_ENV==='audit'&&identity.database_name==='lifewood_aigc_audit'))throw Error('Test fixture is forbidden outside Test');
 const original=tables.find(table=>table.TABLE_NAME==='security_rate_limits');
 if(!original||fixture.ENGINE!=='InnoDB'||fixture.TABLE_COLLATION!=='utf8mb4_0900_bin'||fixture.ENGINE!==original.ENGINE||fixture.TABLE_COLLATION!==original.TABLE_COLLATION)throw Error('Test fixture engine or collation mismatch');
 const columns=async table=>(await c.query('SHOW FULL COLUMNS FROM `'+table+'`'))[0].map(row=>Object.fromEntries(['Field','Type','Collation','Null','Key','Default','Extra','Comment'].map(key=>[key,row[key]])));
 const indexes=async table=>(await c.query('SHOW INDEX FROM `'+table+'`'))[0].map(row=>Object.fromEntries(['Key_name','Non_unique','Seq_in_index','Column_name','Collation','Sub_part','Packed','Null','Index_type','Comment','Index_comment','Visible','Expression'].map(key=>[key,row[key]??null]))).sort((a,b)=>a.Key_name.localeCompare(b.Key_name)||a.Seq_in_index-b.Seq_in_index);
 if(JSON.stringify(await columns('mysql_test_rates_fixture'))!==JSON.stringify(await columns('security_rate_limits')))throw Error('Test fixture columns mismatch');
 if(JSON.stringify(await indexes('mysql_test_rates_fixture'))!==JSON.stringify(await indexes('security_rate_limits')))throw Error('Test fixture indexes mismatch');
 return true;
}
export async function verifySchema(c, version=currentSchemaVersion){
 const snapshot=schemaForVersion(version);
 const [tables]=await c.query('SELECT TABLE_NAME,ENGINE,TABLE_COLLATION FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()');
 const knownTestFixture=await verifyKnownTestFixture(c,tables);
 const business=tables.filter(t=>!['_lifewood_migrations','_lifewood_bootstrap','_lifewood_test_run',...(knownTestFixture?['mysql_test_rates_fixture']:[])].includes(t.TABLE_NAME));
 if(business.length!==Object.keys(snapshot.tables).length)throw Error('Unexpected business table count');
 for(const source of Object.values(snapshot.tables)){
  const actual=business.find(t=>t.TABLE_NAME===source.name);if(!actual||actual.ENGINE!=='InnoDB'||actual.TABLE_COLLATION!=='utf8mb4_0900_bin')throw Error('Table engine or collation mismatch: '+source.name);
  if(source.name.startsWith('hubspot_')) { await verifyHubSpotDefinitions(c,source); continue; }
  const [columns]=await c.execute('SELECT COLUMN_NAME,DATA_TYPE,IS_NULLABLE,COLUMN_KEY,CHARACTER_MAXIMUM_LENGTH FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?',[source.name]);
  if(columns.filter(c=>!c.COLUMN_NAME.startsWith('__uq_')).length!==Object.keys(source.columns).length)throw Error('Column count mismatch: '+source.name);
  for(const field of Object.values(source.columns)){
   const col=columns.find(c=>c.COLUMN_NAME===field.name);if(!col||col.IS_NULLABLE!==(field.notNull?'NO':'YES')||(field.primaryKey&&col.COLUMN_KEY!=='PRI'))throw Error('Column definition mismatch: '+source.name+'.'+field.name);
   const expected=field.type==='integer'?'bigint':field.type==='real'?'double':field.primaryKey||field.name==='id'||['_id','_hash','_salt','_email','_at'].some(s=>field.name.endsWith(s))||['email','key','created_by','updated_by','owner_email','due_date','production_start_date'].includes(field.name)?'varchar':'longtext';
   if(col.DATA_TYPE!==expected)throw Error('Column type mismatch: '+source.name+'.'+field.name);
   if(expected==='varchar'&&col.CHARACTER_MAXIMUM_LENGTH!==(field.name.includes('email')?254:255))throw Error('Column width mismatch');
  }
  const [indexes]=await c.execute('SELECT DISTINCT INDEX_NAME,NON_UNIQUE FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?',[source.name]);
  const expectedIndexes=[...Object.values(source.indexes),...(source.name==='aigc_folders'?[{name:'idx_aigc_folders_sibling_name',isUnique:true}]:[])];
  for(const index of expectedIndexes)if(!indexes.some(i=>i.INDEX_NAME===index.name&&Boolean(i.NON_UNIQUE)===!index.isUnique))throw Error('Missing index: '+index.name);
  if(indexes.length!==expectedIndexes.length+Number(Object.values(source.columns).some(c=>c.primaryKey)))throw Error('Unexpected indexes: '+source.name);
 }
 if (version >= '0017') await verifyExplorerIndexes(c);
 if (version >= '0023') await verifyProjectIndex(c);
 if (version >= '0014') await verifyHubSpotRelationships(c, version);
 if (version >= '0013') await verifyReviewDefinitions(c, snapshot.tables);
 const [checks]=await c.query("SELECT CONSTRAINT_NAME,ENFORCED FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA=DATABASE() AND CONSTRAINT_TYPE='CHECK'");
 for(const table of Object.values(snapshot.tables))for(const check of Object.values(table.checkConstraints))if(!checks.some(c=>c.CONSTRAINT_NAME===check.name&&c.ENFORCED==='YES'))throw Error('Missing enforced check: '+check.name);
 const [triggers]=await c.query('SELECT TRIGGER_NAME,ACTION_TIMING,EVENT_MANIPULATION FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()');
 if(!triggers.some(t=>t.TRIGGER_NAME==='trg_notifications_recipient_account'&&t.ACTION_TIMING==='BEFORE'&&t.EVENT_MANIPULATION==='INSERT'))throw Error('Administrator must install the notification trigger');
}
