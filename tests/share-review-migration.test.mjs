import test from 'node:test';
import assert from 'node:assert/strict';
import {readMigrations, currentSchemaVersion} from '../scripts/mysql/migrations.mjs';
import {schemaForVersion} from '../scripts/mysql/verify-schema.mjs';
import {businessFixture,email} from './business-deletion-fixture.mjs';

const reviewTables = ['share_review_receipts','share_review_comments','share_review_releases'];
const scope = {project_id:'project',language_project_id:'task',file_version_id:'file'};
async function seedDiscussion(f) {
  await f.seed('share_links',{id:'task-link',project_id:'project',language_project_id:'task',scope_type:'language_task',file_id:'file',token:'link-token',expires_at:'2099-01-01T00:00:00.000Z'});
  await f.seed('share_review_releases',{...scope,client_release_notes:'Published',revision:1});
  await f.seed('share_review_comments',{...scope,id:'parent',author_type:'customer',author_display_name:'Synthetic',share_link_id:'task-link',body:'Discussion'});
  await f.seed('share_review_comments',{...scope,id:'reply',author_type:'pm',author_account_email:'pm@fixture.example.test',parent_comment_id:'parent',body:'Reply'});
  await f.seed('share_review_receipts',{...scope,id:crypto.randomUUID(),share_link_id:'task-link',action:'comment.create',result_id:'parent'});
}

test('0013 preserves legacy projections and adds eight separately verifiable review guards',async()=>{
  const migrations=await readMigrations(),change=migrations.find(m=>m.version==='0013');
  assert.equal(currentSchemaVersion,'0013');
  for(const m of migrations.filter(m=>m.version<'0013')){
    const {tables}=schemaForVersion(m.version);
    for(const name of reviewTables)assert.equal(tables[name],undefined);
    for(const name of ['scope_type','prefill_contact','language_project_id'])assert.equal(tables.share_links.columns[name],undefined);
    assert.equal(tables.share_links.indexes.idx_share_task,undefined);
    assert.deepEqual(tables.share_links.checkConstraints,{});
  }
  const current=schemaForVersion();
  assert.equal(current.tables.share_review_receipts.columns.id.primaryKey,true);
  assert.deepEqual(current.tables.share_review_comments.indexes.idx_review_task_visibility.columns,['language_project_id','visibility','created_at']);
  for(const t of [...reviewTables,'share_links'])for(const event of ['INSERT','UPDATE']){
    assert.equal(change.statements.filter(s=>s.startsWith(`CREATE TRIGGER trg_${t}_review_${event.toLowerCase()} BEFORE ${event} ON ${t} `)).length,1);
  }
});

test('deletion preview fingerprints review content, persists child-first records, and resumes after storage failure',async t=>{
  const f=await businessFixture();t.after(f.close);
  await seedDiscussion(f);
  const original=await f.request('project','project');
  await f.db.prepare("UPDATE share_review_releases SET client_release_notes='Revised',revision=2 WHERE file_version_id='file'").run();
  await assert.rejects(f.service.start(email,original),e=>e.code==='STALE_DELETION_PREVIEW');
  const neighbor={project_id:'other-project',language_project_id:'other-task',file_version_id:'other-file'};
  await f.seed('share_review_releases',{...neighbor,client_release_notes:'Keep',revision:1});
  const snapshot=()=>f.db.prepare("SELECT * FROM share_review_releases WHERE file_version_id='other-file'").first();
  const before=await snapshot();
  const job=await f.service.start(email,await f.request('project','project'));
  const manifest=(await f.db.prepare("SELECT table_name,selector_json FROM business_deletion_records WHERE job_id=? ORDER BY position").bind(job.id).all()).results;
  const comments=manifest.filter(row=>row.table_name==='share_review_comments').map(row=>JSON.parse(row.selector_json).id);
  assert.deepEqual(comments,['reply','parent']);
  assert.ok(manifest.findIndex(row=>row.table_name==='share_review_receipts')<manifest.findIndex(row=>row.table_name==='share_review_comments'));
  f.control.failKey='owned/file';
  await assert.rejects(f.service.resume(email,job.id),/synthetic failure/);
  f.control.failKey=null;
  assert.equal((await f.service.resume(email,job.id)).state,'complete');
  for(const table of reviewTables)assert.equal(await f.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id='project'`).first('n'),0);
  assert.deepEqual(await snapshot(),before);
});

test('deletion rejects foreign rows referencing a scoped parent, version or share',async t=>{
  const f=await businessFixture();t.after(f.close);await seedDiscussion(f);
  for(const reference of [{parent_comment_id:'parent'},{file_version_id:'file'},{share_link_id:'task-link'}]){
    await f.seed('share_review_comments',{id:'foreign',project_id:'other-project',language_project_id:'other-task',file_version_id:'other-version',...reference});
    await assert.rejects(f.request('project','project'),e=>e.code==='SHARED_FILE_RECORD');
    await f.db.prepare("DELETE FROM share_review_comments WHERE id='foreign'").run();
  }
  for (const [action,result_id] of [['comment.create','parent'],['share.create','task-link'],['notes.update','file']]) {
    await f.seed('share_review_receipts',{id:'foreign-receipt',project_id:'other-project',language_project_id:'other-task',file_version_id:'other-version',action,result_id});
    await assert.rejects(f.request('project','project'),e=>e.code==='SHARED_FILE_RECORD');
    await f.db.prepare("DELETE FROM share_review_receipts WHERE id='foreign-receipt'").run();
  }
});
