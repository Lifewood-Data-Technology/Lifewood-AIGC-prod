import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { uiModule } from './ui-module.mjs';
export const schema = JSON.parse(await readFile(new URL('../db/mysql/schema-contract.json', import.meta.url), 'utf8'));
export const lifecycle = await import(await uiModule(new URL('../db/business-deletion.ts', import.meta.url)));
export const middleware = await import(await uiModule(new URL('../runtime/business-lifecycle-request.ts', import.meta.url)));
export const now='2026-10-15T00:00:00.000Z', email='sales@fixture.example.test';
export function sqliteDatabase() {
  const sqlite=new DatabaseSync(':memory:');
  for(const table of Object.values(schema.tables)) sqlite.exec(`CREATE TABLE ${table.name} (${Object.values(table.columns).map(c=>`${c.name} ${c.type==='integer'?'INTEGER':c.type==='real'?'REAL':'TEXT'}${c.primaryKey?' PRIMARY KEY':''}${c.autoincrement?' AUTOINCREMENT':''}${c.notNull?' NOT NULL':''}${'default' in c?` DEFAULT (${c.default})`:''}`).join(',')}${table.name==='mutation_guards'?', CONSTRAINT mutation_guard_current CHECK(satisfied=1)':''})`);
  const db={prepare(sql){return {sql,values:[],bind(...values){this.values=values;return this;},async all(){const stmt=sqlite.prepare(sql);const isRead=/^\s*(SELECT|WITH)/i.test(sql)||/\bRETURNING\b/i.test(sql);const results=isRead?stmt.all(...this.values):[];const changes=isRead?0:stmt.run(...this.values).changes;return {results,success:true,meta:{changes}};},async first(column){const r=(await this.all()).results[0];return r?(column?r[column]:r):null;},async run(){return this.all();},async raw(){return (await this.all()).results.map(Object.values);}};},async batch(statements){sqlite.exec('BEGIN');try{const result=[];for(const statement of statements)result.push(await statement.all());sqlite.exec('COMMIT');return result;}catch(error){sqlite.exec('ROLLBACK');throw error;}},async exec(sql){sqlite.exec(sql);return {count:1,duration:0};}};
  return {db,sqlite,close:()=>sqlite.close()};
}
export async function seed(db, table, values) {
  const data={...values};
  for(const col of Object.values(schema.tables[table].columns)) if(!(col.name in data)&&col.notNull&&!('default' in col)&&!col.autoincrement)data[col.name]=col.type==='integer'?1:col.type==='real'?1:col.name.endsWith('_at')?now:'';
  const keys=Object.keys(data);
  await db.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(()=>'?').join(',')})`).bind(...keys.map(key=>data[key])).run();
}
export async function businessFixture(base=sqliteDatabase(),storageOverride) {
  const {db}=base, bytes=new Map([['owned/file',Buffer.from('owned')],['owned/preview',Buffer.from('preview')],['owned/staged',Buffer.from('staged')]]), calls=[];
  const control={failKey:null,revoke:false,rev:1,ready:true,afterPurge:null};
  await seed(db,'accounts',{id:'sales-account',email,name:'Synthetic sales',access_group:'client',status:'active',must_change_password:0,management_revision:1});
  await seed(db,'clients',{id:'client',name:'Synthetic customer',owner_email:email,status:'Active',revision:1});
  await seed(db,'client_profiles',{client_id:'client',legal_name:'Synthetic company'});
  await seed(db,'projects',{id:'project',client_id:'client',name:'Synthetic project',project_owner_email:'pm@fixture.example.test',sales_email:email,revision:1,status:'制作中'});
  await seed(db,'project_videos',{id:'video',project_id:'project',video_code:'V1',name:'Video'});
  await seed(db,'language_projects',{id:'task',project_id:'project',video_id:'video',language:'English',language_code:'en',status:'制作中'});
  await seed(db,'aigc_folders',{id:'folder',language_project_id:'task',project_id:'project',client_id:'client',node_type:'custom',name:'Folder',parent_folder_id:null});
  await seed(db,'aigc_files',{id:'logical',language_project_id:'task',folder_id:'folder',display_name:'File',file_kind:'image',current_version_id:'file',source:'project',status:'available'});
  await seed(db,'aigc_storage_objects',{id:'store',object_key:'owned/file',provider:'local-fixture',bucket_name:'isolated'});
  await seed(db,'aigc_file_versions',{id:'file',file_id:'logical',storage_object_id:'store',version_number:1});
  await seed(db,'project_files',{id:'file',project_id:'project',language_project_id:'task',object_key:'owned/file',source:'project',status:'available'});
  await seed(db,'aigc_file_previews',{file_version_id:'file',object_key:'owned/preview'});
  await seed(db,'production_staged_files',{id:'staged',language_project_id:'task',actor_email:email,object_key:'owned/staged',state:'ready'});
  await seed(db,'share_links',{id:'share',project_id:'project',file_id:'file',token:'synthetic-share',enabled:1});
  await seed(db,'share_access_sessions',{token_hash:'synthetic-share-session',share_id:'share'});
  const storage=storageOverride??{async assertReady(){if(!control.ready)throw new Error('fixture storage unverified');},async purge(key){calls.push(key);if(key===control.failKey)throw new Error('synthetic failure');bytes.delete(key);await control.afterPurge?.(key);}};
  const authority=async(actor)=>{
    if(actor!==email||control.revoke)throw Object.assign(new Error('access denied'),{status:403});
    return {actor:{email,accountId:'sales-account',revision:control.rev,access:'client'},condition:"EXISTS(SELECT 1 FROM accounts WHERE id='sales-account' AND status='active' AND management_revision=?)",values:[control.rev]};
  };
  const service=lifecycle.createBusinessDeletionService({db,storage,authority});
  const request=async(kind='customer',id='client')=>{const p=await service.preview(email,{kind,id});return {kind,id,submissionId:crypto.randomUUID(),revision:p.revision,previewHash:p.previewHash,confirmationName:p.name};};
  return {...base,bytes,calls,control,service,request,seed:(table,values)=>seed(db,table,values)};
}
